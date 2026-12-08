const http = require('http');
const https = require('https');
const { UA } = require('./http');

const MAX_REDIRECTS = 5;
const PLAYLIST_LIMIT = 2 * 1024 * 1024;
const PLAYLIST_TTL_MS = 60_000;
const MAX_CACHED_PLAYLISTS = 200;
const playlistCache = new Map();
const UPSTREAM_IDLE_MS = 30000;

function proxySettings() {
    try {
        return require('./mirrors').settings();
    } catch {
        return {};
    }
}

function maxStreams() {
    return proxySettings().maxProxyStreams || 3;
}

function maxStreamsPerClient() {
    return proxySettings().maxProxyStreamsPerClient || 2;
}

function queueMs() {
    return proxySettings().proxyQueueMs || 8000;
}

// Counts open full relays, globally and per viewer. A viewer over its share
// waits in a short queue instead of getting an instant 429, and one viewer
// cannot take every slot from the others.
function createStreamLimiter(options = {}) {
    const read = (value, fallback) => {
        const raw = typeof value === 'function' ? value() : value;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const maxOf = () => read(options.max, 3);
    const perClientOf = () => read(options.perClient, Infinity);
    let active = 0;
    const byClient = new Map();
    const queue = [];

    function canTake(key) {
        return active < maxOf() && (byClient.get(key) || 0) < perClientOf();
    }

    function take(key) {
        active += 1;
        byClient.set(key, (byClient.get(key) || 0) + 1);
        let done = false;
        return function release() {
            if (done) return;
            done = true;
            active = Math.max(0, active - 1);
            const left = (byClient.get(key) || 1) - 1;
            if (left <= 0) byClient.delete(key);
            else byClient.set(key, left);
            pump();
        };
    }

    function pump() {
        for (let i = 0; i < queue.length;) {
            const waiter = queue[i];
            if (!canTake(waiter.key)) {
                i += 1;
                continue;
            }
            queue.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(take(waiter.key));
        }
    }

    function drop(waiter) {
        const at = queue.indexOf(waiter);
        if (at < 0) return;
        queue.splice(at, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(null);
    }

    // Resolves to a release function, or null when no slot opened in time.
    // The promise has cancel() so a viewer that hangs up leaves the queue.
    function acquire(key, waitMs = 0) {
        const id = String(key || '');
        if (canTake(id)) {
            const ready = Promise.resolve(take(id));
            ready.cancel = () => {};
            return ready;
        }
        let waiter = null;
        const pending = new Promise((resolve) => {
            if (!(waitMs > 0)) {
                resolve(null);
                return;
            }
            waiter = { key: id, resolve, timer: null };
            waiter.timer = setTimeout(() => drop(waiter), waitMs);
            queue.push(waiter);
        });
        pending.cancel = () => {
            if (waiter) drop(waiter);
        };
        return pending;
    }

    function status() {
        return { active, waiting: queue.length, clients: byClient.size };
    }

    return { acquire, status };
}

const streamLimiter = createStreamLimiter({ max: maxStreams, perClient: maxStreamsPerClient });

// Ahead-card prefix preloads (/proxy/media?...&prefix=1) never take a slot
// from the stream limiter above, so they cannot delay the playing video or
// its seeks. They have their own small pool: one per viewer, no queue (a
// busy pool answers 429 at once and the page skips that preload), and each
// one is a single bounded Range read.
const PREFIX_MAX_BYTES = 8 * 1024 * 1024;
const prefixLimiter = createStreamLimiter({ max: maxStreams, perClient: 1 });
// HLS warm-ups through the relay (request header X-Preload: 1, see
// server.js) get a pool of their own as well: one per viewer, no queue.
// The player's own request for the same URL (no header) still uses the
// stream limiter, so a warm-up never holds a slot the playing video waits
// for.
const warmLimiter = createStreamLimiter({ max: maxStreams, perClient: 1 });

function proxyStatus() {
    const state = streamLimiter.status();
    return {
        activeStreams: state.active,
        waiting: state.waiting,
        clients: state.clients,
        maxStreams: maxStreams(),
        maxStreamsPerClient: maxStreamsPerClient(),
    };
}

function clientKey(req) {
    if (/^(1|true|yes)$/i.test(process.env.TRUST_PROXY || '')) {
        const forwarded = req.headers && req.headers['x-forwarded-for'];
        if (forwarded) return String(forwarded).split(',')[0].trim();
    }
    return (req.socket && req.socket.remoteAddress) || '';
}

function hostAllowed(hostname, patterns) {
    const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
    return (patterns || []).some((pattern) => {
        const needle = String(pattern || '').toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
        return host === needle || host.endsWith('.' + needle);
    });
}

function isPublicHttpUrl(raw) {
    let url;
    try {
        url = new URL(raw);
    } catch {
        return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
    if (host === '0.0.0.0' || host === '::1' || host === '[::1]') return false;
    const match = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (match) {
        const a = Number(match[1]);
        const b = Number(match[2]);
        if (a === 10 || a === 127 || a === 0) return false;
        if (a === 169 && b === 254) return false;
        if (a === 172 && b >= 16 && b <= 31) return false;
        if (a === 192 && b === 168) return false;
        if (a === 100 && b >= 64 && b <= 127) return false;
    }
    return true;
}

function isPlaylistUri(uri) {
    try {
        return /\.m3u8(\?|$)/i.test(new URL(uri, 'https://cdn.example/').pathname);
    } catch {
        return /\.m3u8(\?|$)/i.test(String(uri || ''));
    }
}

// The most a `head` playlist may relay (seconds): the ahead-card preload
// asks for about 10.
const PLAYLIST_HEAD_MAX_SECONDS = 30;

// Rewrites, in place, each "#EXT-X-BYTERANGE:<length>" (no offset) as
// "<length>@<offset>": the byte after the previous slice of the same
// (absolute) segment URI. A length with no earlier slice of its URI is left
// as it was.
function explicitByteRanges(lines, base) {
    const nextOffset = new Map();
    let rangeAt = -1;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        if (/^#EXT-X-BYTERANGE:/i.test(line)) {
            rangeAt = i;
            continue;
        }
        if (line.startsWith('#')) continue;
        if (rangeAt < 0) continue;
        const match = /^#EXT-X-BYTERANGE:\s*(\d+)(?:@(\d+))?\s*$/i.exec(lines[rangeAt].trim());
        let key = line;
        try { key = new URL(line, base).href; } catch { /* keep the raw URI */ }
        if (match) {
            const length = Number(match[1]);
            const offset = match[2] != null ? Number(match[2]) : nextOffset.get(key);
            if (match[2] == null && offset != null) lines[rangeAt] = `#EXT-X-BYTERANGE:${length}@${offset}`;
            if (offset != null) nextOffset.set(key, offset + length);
            else nextOffset.delete(key);
        }
        rangeAt = -1;
    }
}

// `headSeconds` (direct segment mode only): the segments that start within
// the first headSeconds of a media playlist (and its init segment) go
// through the relay (/proxy/media, cacheable for a short while) instead of
// straight to the CDN. A browser that plays HLS natively and has no
// fragment loader (old iOS) can then be preloaded even when the CDN marks
// its segments no-store: it warms and later plays these same relay URLs.
// Variant playlists keep the head option. Everything after the head stays
// direct.
function rewritePlaylist(body, playlistUrl, sourceId, options = {}) {
    const segmentMode = options.segmentMode === 'direct' ? 'direct' : 'proxy';
    const origin = options.origin || '';
    const rawHead = Number(options.headSeconds);
    const headSeconds = segmentMode === 'direct' && rawHead > 0 ? Math.min(rawHead, PLAYLIST_HEAD_MAX_SECONDS) : 0;
    const base = new URL(playlistUrl);
    const mapUri = (uri, viaRelay = false) => {
        const absolute = new URL(uri, base).href;
        const playlist = isPlaylistUri(absolute);
        if (segmentMode === 'direct' && !playlist && !viaRelay) return absolute;
        const path = segmentMode === 'direct' && playlist ? '/proxy/playlist' : '/proxy/media';
        const head = headSeconds && playlist ? `&head=${headSeconds}` : '';
        const proxied = `${path}?source=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(absolute)}${head}`;
        return origin ? `${origin}${proxied}` : proxied;
    };
    const lines = String(body).split(/\r?\n/);
    // A head moves some slices of a file to a relay URL and leaves the rest
    // direct. An EXT-X-BYTERANGE without "@offset" continues the previous
    // slice of the same URI, which then no longer matches: every implicit
    // offset is written out first, so each slice still names its bytes.
    if (headSeconds > 0) explicitByteRanges(lines, base);
    // Start time of the next media segment (sum of the #EXTINF before it).
    let elapsed = 0;
    let pending = 0;
    return lines.map((line) => {
        if (!line) return line;
        if (line.startsWith('#')) {
            const extinf = /^#EXTINF:\s*([\d.]+)/i.exec(line);
            if (extinf) pending = Number(extinf[1]) || 0;
            // The init segment is needed before the first media segment.
            const relayMap = headSeconds > 0 && /^#EXT-X-MAP:/i.test(line);
            return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${mapUri(uri, relayMap)}"`);
        }
        const trimmed = line.trim();
        if (!trimmed) return line;
        const inHead = headSeconds > 0 && elapsed < headSeconds;
        elapsed += pending;
        pending = 0;
        return mapUri(trimmed, inHead);
    }).join('\n');
}

function originOf(referer) {
    try {
        return new URL(referer).origin;
    } catch {
        return '';
    }
}

function storeCookies(jar, requestHost, setCookie) {
    const list = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
    for (const cookie of list) {
        const [pair] = String(cookie).split(';');
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        const domainMatch = /;\s*domain=([^;]+)/i.exec(cookie);
        const domain = (domainMatch ? domainMatch[1] : requestHost).trim().replace(/^\./, '').toLowerCase();
        jar.set(name + '@' + domain, { name, value, domain });
    }
}

function cookieHeader(jar, hostname) {
    const host = hostname.toLowerCase();
    const parts = [];
    for (const cookie of jar.values()) {
        if (host === cookie.domain || host.endsWith('.' + cookie.domain)) {
            parts.push(`${cookie.name}=${cookie.value}`);
        }
    }
    return parts.join('; ');
}

const MEDIA_CHUNK = 8 * 1024 * 1024;
const INITIAL_MEDIA_CHUNK = 2 * 1024 * 1024;

function isProgressiveMediaPath(pathname) {
    return /\.mp4\/?$/i.test(pathname) || /\/(?:vsrc|get_file)\//i.test(pathname);
}

// Chrome asks for `bytes=N-` and then keeps that response open. On a
// rate-limited file it drops the socket and asks for the same tail again,
// so an open-ended answer is re-downloaded for the rest of the movie.
// A bounded 206 lets the element ask for the next slice when it needs it.
function boundMediaRange(header, chunkSize = MEDIA_CHUNK) {
    const chunk = Math.max(1, chunkSize);
    if (!header) return `bytes=0-${chunk - 1}`;
    const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
    if (!match || match[1] === '') return header;
    const start = Number(match[1]);
    if (!Number.isFinite(start) || start < 0) return header;
    const requestedEnd = match[2] === '' ? start + chunk - 1 : Number(match[2]);
    const end = Math.min(requestedEnd, start + chunk - 1);
    if (!Number.isFinite(end) || end < start) return header;
    return `bytes=${start}-${end}`;
}

function boundMediaRangeForRequest(header) {
    const range = String(header || '').trim();
    const initial = !range || /^bytes=0-$/i.test(range);
    return boundMediaRange(range ? header : undefined, initial ? INITIAL_MEDIA_CHUNK : MEDIA_CHUNK);
}

// The only Range a prefix read (&prefix=1) accepts: `bytes=S-` or
// `bytes=S-E`, cut to at most `max` bytes. No header means the first `max`
// bytes. Suffix ranges (`bytes=-N`), multi-ranges and anything else are
// null: the relay refuses them rather than forwarding an unbounded read.
function boundPrefixRange(header, max = PREFIX_MAX_BYTES) {
    const limit = Math.max(1, Math.floor(Number(max) || PREFIX_MAX_BYTES));
    if (!header) return { start: 0, end: limit - 1, header: `bytes=0-${limit - 1}` };
    const match = /^bytes=(\d+)-(\d*)$/i.exec(String(header).trim());
    if (!match) return null;
    const start = Number(match[1]);
    const requestedEnd = match[2] === '' ? Infinity : Number(match[2]);
    if (!Number.isSafeInteger(start) || !(requestedEnd >= start)) return null;
    const end = Math.min(requestedEnd, start + limit - 1);
    return { start, end, header: `bytes=${start}-${end}` };
}

// A prefix answer must be the slice that was asked for: a 206 whose
// Content-Range starts at the requested byte. Returns the bytes the relay
// may forward (never past `range.end`) and the Content-Range to send, or
// null when the upstream answered something else.
function prefixSlice(range, contentRange) {
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(String(contentRange || ''));
    if (!range || !match) return null;
    const start = Number(match[1]);
    const upstreamEnd = Number(match[2]);
    if (start !== range.start || !(upstreamEnd >= start)) return null;
    const end = Math.min(upstreamEnd, range.end);
    const total = match[3];
    return { length: end - start + 1, contentRange: `bytes ${start}-${end}/${total}` };
}

// A playlist that will not change (VOD: ENDLIST or PLAYLIST-TYPE:VOD) or a
// master playlist may be kept briefly, so the ahead-card preload's fetch
// is the one hls.js uses. A live window stays no-store.
function playlistCacheable(body) {
    return /^#EXT-X-ENDLIST\b/im.test(body)
        || /^#EXT-X-PLAYLIST-TYPE:\s*VOD\b/im.test(body)
        || /^#EXT-X-STREAM-INF\b/im.test(body);
}
const PLAYLIST_CACHE = 'private, max-age=60';

function cachePlaylistText(url, body, finalUrl = url) {
    const resolvedUrl = finalUrl || url;
    if (!isPublicHttpUrl(url) || !isPublicHttpUrl(resolvedUrl)
        || typeof body !== 'string' || !/^#EXTM3U(?:\r?\n|$)/.test(body)
        || Buffer.byteLength(body) > PLAYLIST_LIMIT || !playlistCacheable(body)) return;

    playlistCache.delete(url);
    if (playlistCache.size >= MAX_CACHED_PLAYLISTS) {
        playlistCache.delete(playlistCache.keys().next().value);
    }
    playlistCache.set(url, { body, finalUrl: resolvedUrl, expiresAt: Date.now() + PLAYLIST_TTL_MS });
}

function getCachedPlaylist(url) {
    const cached = playlistCache.get(url);
    if (!cached) return null;
    if (cached.expiresAt <= Date.now()) {
        playlistCache.delete(url);
        return null;
    }
    return { body: cached.body, finalUrl: cached.finalUrl };
}

function clearPlaylistCache() {
    playlistCache.clear();
}

function sendPlaylist(ctx, status, body, finalUrl) {
    const { clientRes, source, options } = ctx;
    const rewritten = rewritePlaylist(body, finalUrl, source.id, {
        segmentMode: options.playlistOnly ? 'direct' : 'proxy',
        origin: options.origin || '',
        headSeconds: options.playlistOnly && playlistCacheable(body) ? options.headSeconds : 0,
    });
    const cache = status === 200 && playlistCacheable(body) ? { 'Cache-Control': PLAYLIST_CACHE } : null;
    sendText(clientRes, status, rewritten, 'application/vnd.apple.mpegurl', cache);
}

// The timeout is a socket idle timeout, so it also ends a relay whose viewer
// stopped reading (paused tab) and frees that slot.
//
// Upstream sockets are kept alive: a seek, the next 8MB slice and every HLS
// segment would otherwise pay a new TCP + TLS handshake to the same CDN host.
// A pooled socket the CDN already closed fails with ECONNRESET before any
// response; that one case is retried on a new socket.
const AGENT_OPTIONS = {
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxFreeSockets: 16,
    timeout: UPSTREAM_IDLE_MS,
};
const upstreamAgents = {
    'http:': new http.Agent(AGENT_OPTIONS),
    'https:': new https.Agent(AGENT_OPTIONS),
};

function requestOnce(targetUrl, headers, timeout, onRequest, lookup, connection = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const lib = parsed.protocol === 'http:' ? http : https;
        // An injected resolver gets its own connection unless the caller
        // also supplies the pool it belongs to.
        const agent = connection.agent || (lookup ? false : upstreamAgents[parsed.protocol]);
        const req = lib.request({
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || undefined,
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers,
            agent,
            ...(lookup ? { lookup } : {}),
        }, resolve);
        req.on('error', (err) => {
            const staleSocket = req.reusedSocket && err && err.code === 'ECONNRESET';
            if (staleSocket && !connection.retried && !(connection.isClosed && connection.isClosed())) {
                resolve(requestOnce(targetUrl, headers, timeout, onRequest, lookup, { ...connection, retried: true }));
                return;
            }
            reject(err);
        });
        req.setTimeout(timeout, () => req.destroy(new Error('Upstream timeout')));
        if (onRequest) onRequest(req);
        req.end();
    });
}

function readBody(response, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                response.destroy();
                reject(new Error('Playlist too large'));
                return;
            }
            chunks.push(chunk);
        });
        response.on('end', () => resolve(Buffer.concat(chunks)));
        response.on('error', reject);
        // destroy() without an error emits only 'close'; settle so nothing waits forever.
        response.on('close', () => reject(new Error('Upstream closed')));
    });
}

function sendText(clientRes, status, body, contentType, extraHeaders) {
    if (clientRes.headersSent || clientRes.destroyed) return;
    clientRes.writeHead(status, {
        'Content-Type': contentType || 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        ...(extraHeaders || {}),
    });
    clientRes.end(body);
}

// Once the status line is out, the only honest failure is a reset. Ending
// normally would leave the browser waiting for the rest of Content-Length.
function failClient(clientRes, status, body) {
    if (!clientRes.headersSent) {
        sendText(clientRes, status, body);
        return;
    }
    if (!clientRes.destroyed) clientRes.destroy();
}

function releaseSlot(ctx) {
    const release = ctx.release;
    ctx.release = null;
    if (release) release();
}

const IMAGE_PATH = /\.(jpe?g|png|gif|webp|avif)$/i;

async function proxyMedia(targetUrl, source, clientReq, clientRes, options = {}) {
    if (clientRes.destroyed || (clientReq.socket && clientReq.socket.destroyed)) return;
    const ctx = {
        source,
        clientReq,
        clientRes,
        options,
        jar: new Map(),
        closed: false,
        upstreamReq: null,
        upstream: null,
        waiting: null,
        release: null,
        startedAt: Date.now(),
    };
    // Registered before any await, so a viewer that hangs up at any point
    // (queued, waiting for headers, or mid-body) tears down the upstream
    // request and gives the slot back.
    clientRes.once('close', () => {
        ctx.closed = true;
        if (ctx.waiting) ctx.waiting.cancel();
        // With an error, so the pending requestOnce() promise always settles.
        if (ctx.upstreamReq) ctx.upstreamReq.destroy(new Error('Viewer closed'));
        if (ctx.upstream) ctx.upstream.destroy();
        releaseSlot(ctx);
    });
    try {
        await relay(targetUrl, ctx, MAX_REDIRECTS);
    } catch {
        if (ctx.upstream) ctx.upstream.destroy();
        releaseSlot(ctx);
        failClient(clientRes, 502, 'Proxy error');
    }
}

async function relay(targetUrl, ctx, redirectsLeft, progressiveRedirect = false) {
    const { source, clientReq, clientRes, options, jar } = ctx;
    if (ctx.closed) return;
    if (!isPublicHttpUrl(targetUrl) || !hostAllowed(new URL(targetUrl).hostname, source.mediaHosts)) {
        releaseSlot(ctx);
        sendText(clientRes, 400, 'Media host is not allowed for this source');
        return;
    }
    if (redirectsLeft < 0) {
        releaseSlot(ctx);
        sendText(clientRes, 502, 'Too many redirects');
        return;
    }

    const prefix = Boolean(options.prefix) && !options.playlistOnly;
    const cached = !prefix && getCachedPlaylist(targetUrl);
    if (cached && hostAllowed(new URL(cached.finalUrl).hostname, source.mediaHosts)) {
        releaseSlot(ctx);
        sendPlaylist(ctx, 200, cached.body, cached.finalUrl);
        return;
    }

    const parsed = new URL(targetUrl);
    const headers = {
        'User-Agent': UA,
        Accept: '*/*',
        Referer: source.mediaReferer || originOf(targetUrl) + '/',
        ...(source.mediaHeaders || {}),
    };
    const origin = originOf(source.mediaReferer || '');
    if (origin) headers.Origin = origin;
    const pathLooksPlaylist = /\.m3u8$/i.test(parsed.pathname);
    const progressiveFile = !pathLooksPlaylist && (progressiveRedirect || isProgressiveMediaPath(parsed.pathname));
    let prefixRange = null;
    if (prefix) {
        prefixRange = boundPrefixRange(clientReq.headers.range, options.prefixMaxBytes || PREFIX_MAX_BYTES);
        if (!prefixRange) {
            releaseSlot(ctx);
            sendText(clientRes, 416, 'Range not allowed for a prefix');
            return;
        }
        headers.Range = prefixRange.header;
    } else if (progressiveFile) headers.Range = boundMediaRangeForRequest(clientReq.headers.range);
    else if (clientReq.headers.range) headers.Range = clientReq.headers.range;
    const cookie = cookieHeader(jar, parsed.hostname);
    if (cookie) headers.Cookie = cookie;

    // Playlists and thumbnails are short reads and do not hold a relay slot.
    // Everything else waits for one before the upstream is contacted, so a
    // refused viewer never opens a CDN connection.
    const needsSlot = !options.playlistOnly && !pathLooksPlaylist && !IMAGE_PATH.test(parsed.pathname);
    if (needsSlot && !ctx.release) {
        const warm = !prefix && Boolean(options.warm);
        let limiter = options.limiter || streamLimiter;
        if (prefix) limiter = options.prefixLimiter || prefixLimiter;
        else if (warm) limiter = options.warmLimiter || warmLimiter;
        const waitMs = prefix || warm ? 0 : (options.queueMs != null ? options.queueMs : queueMs());
        const waiting = limiter.acquire(clientKey(clientReq), waitMs);
        ctx.waiting = waiting;
        const release = await waiting;
        ctx.waiting = null;
        if (ctx.closed) {
            if (release) release();
            return;
        }
        if (!release) {
            sendText(clientRes, 429, 'Too many proxied streams', null, { 'Retry-After': '2' });
            return;
        }
        ctx.release = release;
    }

    let upstream;
    try {
        upstream = await requestOnce(
            targetUrl,
            headers,
            options.upstreamIdleMs || UPSTREAM_IDLE_MS,
            (req) => { ctx.upstreamReq = req; },
            options.lookup,
            { agent: options.agent, isClosed: () => ctx.closed }
        );
    } catch (err) {
        ctx.upstreamReq = null;
        releaseSlot(ctx);
        if (ctx.closed) return;
        sendText(clientRes, err.message === 'Upstream timeout' ? 504 : 502, 'Proxy error');
        return;
    }
    ctx.upstreamReq = null;
    if (ctx.closed) {
        upstream.destroy();
        releaseSlot(ctx);
        return;
    }
    ctx.upstream = upstream;

    storeCookies(jar, parsed.hostname, upstream.headers['set-cookie']);

    if (upstream.statusCode >= 300 && upstream.statusCode < 400 && upstream.headers.location) {
        const next = new URL(upstream.headers.location, targetUrl).href;
        // Drop the redirect hop outright: draining its body with resume()
        // would keep that socket open after the viewer leaves.
        upstream.destroy();
        ctx.upstream = null;
        await relay(next, ctx, redirectsLeft - 1, progressiveFile);
        return;
    }

    const contentType = upstream.headers['content-type'] || '';
    const typeLooksPlaylist = /mpegurl/i.test(contentType);
    if (pathLooksPlaylist || typeLooksPlaylist) {
        releaseSlot(ctx);
        try {
            const body = (await readBody(upstream, PLAYLIST_LIMIT)).toString('utf8');
            if (body.startsWith('#EXTM3U')) {
                const status = upstream.statusCode || 200;
                if (status === 200) cachePlaylistText(targetUrl, body, targetUrl);
                sendPlaylist(ctx, status, body, targetUrl);
                return;
            }
            sendText(clientRes, upstream.statusCode || 200, body, contentType || 'text/plain');
        } catch (err) {
            sendText(clientRes, 502, err.message || 'Playlist error');
        }
        return;
    }

    if (options.playlistOnly) {
        upstream.destroy();
        sendText(clientRes, 415, 'Not a playlist');
        return;
    }

    // A prefix is only ever a bounded slice. A CDN that ignored Range would
    // stream the whole file through the prefix pool: refuse it instead (the
    // page skips the preload and the card plays through the normal ladder).
    // A 206 for some other slice than the one asked for is refused too.
    const slice = prefix ? prefixSlice(prefixRange, upstream.headers['content-range']) : null;
    if (prefix && (upstream.statusCode !== 206 || !slice)) {
        upstream.destroy();
        ctx.upstream = null;
        releaseSlot(ctx);
        sendText(clientRes, 416, 'Range not honored');
        return;
    }

    const isImage = /^image\//i.test(contentType);
    if (isImage) releaseSlot(ctx);
    const ok2xx = upstream.statusCode >= 200 && upstream.statusCode < 300;
    const out = {
        'Content-Type': contentType || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        Vary: 'Range',
        'Access-Control-Allow-Origin': '*',
        // The page may sit on another origin than the relay (MEDIA_ORIGIN).
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
        // A proxied thumbnail is the same for everyone; let the browser keep it.
        'Cache-Control': !ok2xx ? 'no-store' : (isImage ? 'public, max-age=86400' : 'private, max-age=120'),
    };
    const contentRange = upstream.headers['content-range'];
    const upstreamLength = Number(upstream.headers['content-length']);
    if (contentRange) out['Content-Range'] = contentRange;
    if (upstream.headers['content-length'] != null && Number.isFinite(upstreamLength)) {
        out['Content-Length'] = String(upstreamLength);
    }
    // A prefix forwards exactly the bounded slice, whatever the upstream
    // sends past it (a CDN that ignores the Range end).
    if (slice) {
        out['Content-Range'] = slice.contentRange;
        out['Content-Length'] = String(slice.length);
    }
    if (options.onFirstByte && !isImage) options.onFirstByte(Date.now() - ctx.startedAt);
    clientRes.writeHead(upstream.statusCode || 200, out);
    // Send the status line now instead of holding it for the first chunk, so
    // the player learns the length and range support a round trip sooner.
    clientRes.flushHeaders();

    let received = 0;
    const warmCap = !prefix && options.warm && !isImage ? (options.prefixMaxBytes || PREFIX_MAX_BYTES) : 0;
    let expected = out['Content-Length'] != null ? upstreamLength : Infinity;
    if (slice) expected = slice.length;
    upstream.on('data', (chunk) => {
        if (ctx.closed || clientRes.writableEnded) return;
        if (slice) {
            const room = expected - received;
            const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
            received += part.length;
            if (received >= expected) {
                // The whole slice is out: free the prefix slot before the
                // viewer even reads the last byte, end the answer, and drop
                // whatever the upstream still has.
                releaseSlot(ctx);
                clientRes.end(part);
                upstream.destroy();
                return;
            }
            if (!clientRes.write(part)) upstream.pause();
            return;
        }
        received += chunk.length;
        // Cap each warm-up segment so the preload pool stays bounded.
        if (warmCap && received > warmCap) {
            upstream.destroy();
            clientRes.destroy();
            return;
        }
        if (!clientRes.write(chunk)) upstream.pause();
    });
    clientRes.on('drain', () => {
        if (!upstream.destroyed) upstream.resume();
    });
    upstream.on('end', () => {
        releaseSlot(ctx);
        if (clientRes.writableEnded || clientRes.destroyed) return;
        // Only a known, finite length can be "short". A chunked or
        // close-delimited body has no declared length and ends normally.
        if (Number.isFinite(expected) && received < expected) {
            clientRes.destroy();
            return;
        }
        clientRes.end();
    });
    upstream.on('error', () => {
        releaseSlot(ctx);
        failClient(clientRes, 502, 'Upstream error');
    });
    upstream.on('close', () => {
        releaseSlot(ctx);
        if (!clientRes.writableEnded && !clientRes.destroyed) clientRes.destroy();
    });
}

module.exports = {
    PLAYLIST_HEAD_MAX_SECONDS,
    hostAllowed,
    isPublicHttpUrl,
    rewritePlaylist,
    boundMediaRange,
    boundMediaRangeForRequest,
    isProgressiveMediaPath,
    boundPrefixRange,
    prefixSlice,
    playlistCacheable,
    cachePlaylistText,
    getCachedPlaylist,
    clearPlaylistCache,
    proxyMedia,
    proxyStatus,
    isPlaylistUri,
    createStreamLimiter,
    clientKey,
    PREFIX_MAX_BYTES,
};
