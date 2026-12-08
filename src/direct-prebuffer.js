/* Ahead-card prebuffer: the next 5 cards, about 10 seconds each.
 *
 * Browsers will not stop an <video preload="auto"> download at 10 seconds.
 * Ahead cards therefore do not use the media element to fetch the file.
 * A Range request reads about ten seconds of bytes (budget from bitrate, or
 * a 1.5 Mbps default) and is aborted after that many bytes even when the
 * CDN ignores Range or drops it on a redirect. Those bytes become a blob
 * URL on the card. Swiping to the card plays that blob, so startup uses
 * the buffer already in memory. This works on mobile Safari and Chrome
 * Android because neither is asked to fetch the tail, and it does not use
 * Media Source Extensions (iOS will not append an arbitrary progressive
 * MP4 without a transmuxer).
 *
 * HLS cards fetch only the playlist and the first segments that cover
 * about ten seconds (FeedLogic.hlsPreloadPlan; byte-range playlists only
 * their slices). Segments the HTTP cache will hand back as they are
 * (reusableFromCache) warm that cache for the same URLs hls.js asks for
 * when the card plays. Any other segment (no-store, no-cache, max-age=0,
 * no freshness information) is held in memory (counted in the memory cap)
 * and hls.js gets it through cachedLoaderClass (its fLoader) instead of
 * fetching it again. A no-store playlist (a live window) is not warmed at
 * all. A byte-range slice is read only up to its own length. Safari with
 * Media Source plays a card that holds segments through hls.js, so it gets
 * them too; only a browser with native HLS and no hls.js support warms the
 * HTTP cache alone (info.nativeHls -> cacheOnly). When that browser's CDN
 * segments are no-store, the relay head playlist (info.headUrl, the same
 * relay playlist with `&head=10`) is warmed instead: the relay serves its
 * opening ~10 s of segments itself, cacheable, and the card then plays that
 * URL (slot.playUrl), so the native player reads them from the HTTP cache.
 * Full-relay HLS warms the same relay URLs used for playback via the HLS
 * preload pool, including playlists whose paths do not end in .m3u8.
 *
 * The URL is the one the card's first ladder step will play
 * (FeedLogic.preloadTarget): the CDN URL for a direct step, the media
 * origin relay (MEDIA_ORIGIN) for a relay step, never the page host.
 * A relayed file is requested with `&prefix=1` (info.fetchUrl): the relay
 * serves that from its own one-per-viewer pool, so a preload never takes a
 * stream slot from the playing video. The blob is still matched against
 * the URL the player plays (info.url). A file prefix is about the first
 * ~10 s from byte 0; the start offset (Pornhub 5 s) is applied on play and
 * does not widen it.
 * A blob that has no decodable frame within a few seconds of play is not
 * counted as started: the same ladder step plays the full URL instead.
 *
 * Scheduling:
 * - Nothing new is fetched until the card on screen has started
 *   ('hold' actions). Its own requests never wait behind a preload.
 * - Fetches run through a small queue (decision.concurrency, nearest card
 *   first). Relay-backed files additionally go one at a time, with no
 *   probe: a 64 KB head, then only the rest of the bitrate budget, one
 *   after the other. A busy relay (429) is retried later.
 * - A swipe, a source/period switch, or a card leaving the window aborts
 *   its fetch (AbortController) and revokes its blob. All blobs together
 *   stay under FeedLogic.PRELOAD_MAX_BYTES.
 * - fetch() needs CORS and Range (a 206). Without them (or on a 200 that
 *   ignored Range) the card is marked failed, skipped quietly, and plays
 *   through the normal ladder.
 * - 85po progressive MP4s are the exception: the CDN does not allow
 *   fetch(), so the next FeedLogic.HIDDEN_VIDEO_PRELOAD_AHEAD (2) cards
 *   are warmed with a hidden <video preload="auto"> using the same CDN
 *   URL playback uses. Those elements are muted, never played, and
 *   recycled when the viewer advances. This path never uses the media
 *   relay. Cards further ahead (3-5) are left alone rather than fetch()'d.
 * - describe() (which may call /api/resolve) gets its own AbortSignal, so
 *   a swipe or feed switch frees its queue place too.
 * - cancelPending() (an in-feed ad on screen) aborts what is still running
 *   and keeps finished prefixes. Hidden 85po videos are released too.
 *
 * Tradeoffs:
 * - The blob is only a prefix. After the viewer stays 3 seconds, that one
 *   card is pointed at the full URL so playback can continue. The swap
 *   cannot keep the blob's buffer (one element, one resource), so there
 *   can be a short rebuffer at the handoff. The other cards stay capped.
 * - A prefix only decodes when the MP4 is faststart (moov before mdat).
 *   KVS get_file MP4s usually are. If the blob errors, the card drops it
 *   and the normal ladder plays the full URL. After the first part (the
 *   64 KB relay head, or the first capped read) a prefix whose boxes
 *   show mdat before moov is skipped: no continuation, no blob, and the
 *   URL is remembered so a later sync does not fetch it again.
 * - The video that is already playing the full URL is only asked to stop
 *   via preload="none" once ~10s is buffered, until the 3s dwell. WebKit
 *   usually honors that. Chrome often keeps the request it already started;
 *   leaving the card (releaseMedia + load()) is what actually aborts it.
 * - Save-Data fetches nothing; 2g loads metadata for the next card only;
 *   3g caps the next 2 cards one at a time (FeedLogic.preloadPolicy).
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.DirectPrebuffer = api;
}(typeof self !== 'undefined' ? self : this, () => {
    function feedLogic() {
        if (typeof module === 'object' && module.exports) return require('./feed-logic');
        return window.FeedLogic;
    }

    const PLAYLIST_BYTES = 512 * 1024;
    // The first read of a relayed prefix with a known duration: enough for
    // the size (Content-Range) and usually the moov box. The rest is asked
    // for only up to the bitrate budget that size gives.
    const RELAY_HEAD_BYTES = 64 * 1024;
    // Continuation requests after the first part when the server answers
    // with shorter 206 parts than asked (each part must bring new bytes).
    // Enough for a ~2 MB budget in 16 KB parts.
    const RELAY_CONTINUE_MAX = 128;
    // The prefix-to-full-URL handoff gives the full file this long to
    // deliver its metadata before the card goes back to its ladder.
    const HANDOFF_TIMEOUT_MS = 6000;
    // A card whose preload met a busy server (429/503, the relay's
    // Retry-After is 2 s) is asked again this much later, at most
    // BUSY_RETRY_MAX times per card.
    const BUSY_RETRY_MS = 2500;
    const BUSY_RETRY_MAX = 3;

    // A timer that does not keep a Node test process alive.
    function defaultSetTimer(fn, ms) {
        const id = setTimeout(fn, ms);
        if (id && typeof id.unref === 'function') id.unref();
        return id;
    }

    function headerGet(headers, name) {
        if (!headers) return '';
        if (typeof headers.get === 'function') return headers.get(name) || '';
        const value = headers[name] || headers[name.toLowerCase()] || '';
        return value == null ? '' : String(value);
    }

    // Total object size from a Range response. A 206 Content-Length is the
    // slice, not the file, so only a Content-Range total counts there.
    function contentLengthFromHeaders(headers, status) {
        const range = headerGet(headers, 'content-range');
        const match = /\/(\d+)\s*$/.exec(range);
        if (match) return Number(match[1]);
        if (status === 200) {
            const length = Number(headerGet(headers, 'content-length'));
            if (Number.isFinite(length) && length > 0) return length;
        }
        return 0;
    }

    async function readAtMost(response, budget) {
        const limit = budget > 0 ? budget : 0;
        if (!response || limit === 0) return new Uint8Array(0);
        if (!response.body || typeof response.body.getReader !== 'function') {
            const all = new Uint8Array(await response.arrayBuffer());
            return all.subarray(0, limit);
        }
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        try {
            while (received < limit) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.byteLength) continue;
                const room = limit - received;
                if (value.byteLength > room) {
                    chunks.push(value.subarray(0, room));
                    received += room;
                    break;
                }
                chunks.push(value);
                received += value.byteLength;
            }
        } finally {
            try { await reader.cancel(); } catch { /* closed already */ }
        }
        const out = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out;
    }

    // A prefix of `length` bytes is the entire file of `total` bytes (known
    // from Content-Range). An unknown total never counts as whole.
    function holdsWholeFile(length, total) {
        return Number(total) > 0 && Number(length) >= Number(total);
    }

    // A capped prefix can start playback only when the MP4 index (moov)
    // is inside it. If the first complete boxes show an mdat that runs
    // past the bytes we have, and no moov has appeared yet, the index
    // sits after the media data (the usual Pornhub layout). A blob of
    // this prefix cannot be decoded, so the rest of the byte budget is
    // not worth fetching. true: playable, false: skip, null: unknown
    // (keep the existing path).
    function mp4PrefixDecodable(bytes) {
        if (!bytes || bytes.byteLength < 8) return null;
        const view = bytes instanceof Uint8Array
            ? bytes
            : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const u32 = (at) => (
            (view[at] << 24) | (view[at + 1] << 16) | (view[at + 2] << 8) | view[at + 3]
        ) >>> 0;
        const typeAt = (at) => String.fromCharCode(view[at], view[at + 1], view[at + 2], view[at + 3]);
        let offset = 0;
        let seenMoov = false;
        while (offset + 8 <= view.byteLength) {
            const size32 = u32(offset);
            const type = typeAt(offset + 4);
            let header = 8;
            let size = size32;
            if (size32 === 1) {
                if (offset + 16 > view.byteLength) return seenMoov ? true : null;
                const high = u32(offset + 8);
                const low = u32(offset + 12);
                size = high > 0x1fffff ? Number.MAX_SAFE_INTEGER : (high * 0x100000000) + low;
                header = 16;
            } else if (size32 === 0) {
                if (type === 'moov') return true;
                if (type === 'mdat' && !seenMoov) return false;
                break;
            }
            if (!(size >= header)) return null;
            if (type === 'moov') seenMoov = true;
            if (type === 'mdat' && !seenMoov && offset + size > view.byteLength) return false;
            if (seenMoov) return true;
            offset += size;
        }
        return seenMoov ? true : null;
    }


    async function discardBody(response) {
        if (response && response.body && typeof response.body.cancel === 'function') {
            try { await response.body.cancel(); } catch { /* ignore */ }
        }
    }

    // The relay's prefix pool (or a CDN) is busy right now: not a property
    // of the file, so the card is tried again on a later sync.
    const CAP_BUSY = 'busy';
    // The request header that marks relay HLS requests made by a
    // warm-up (allowed by the relay's CORS preflight, see server.js).
    const PRELOAD_HEADER = 'X-Preload';
    const RELAY_MEDIA = /\/proxy\/media\?/;
    const BUSY_STATUSES = [429, 503];
    // After a permanent preload failure, wait this long before one retry
    // of the same URL (then the later value). Not used for a busy server.
    const FAIL_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000];
    const FAIL_MEMORY_MAX = 200;

    // A response the browser will not keep (Cache-Control: no-store). The
    // player would download it again, so warming it only wastes bytes.
    // Cache-Control is a CORS-safelisted response header, so it is readable.
    function uncacheable(response) {
        return /(?:^|,)\s*no-store\s*(?:,|$)/i.test(headerGet(response && response.headers, 'cache-control'));
    }

    // Will the browser's HTTP cache hand this response back later without
    // going to the network again? Only then does reading it ahead warm
    // anything for the player. No: no-store, no-cache (always revalidated;
    // ETag is not readable cross-origin, so a validator cannot be assumed),
    // max-age=0, Pragma: no-cache, an Expires already past, or no freshness
    // information and no Last-Modified to base heuristic freshness on.
    // Cache-Control, Pragma, Expires and Last-Modified are CORS-safelisted
    // response headers, so all of them are readable here.
    function reusableFromCache(response, now) {
        const headers = response && response.headers;
        const control = headerGet(headers, 'cache-control').toLowerCase();
        if (/(?:^|,)\s*(?:no-store|no-cache)\s*(?:[,=]|$)/.test(control)) return false;
        const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/.exec(control);
        if (maxAge) return Number(maxAge[1]) > 0;
        if (!control && /no-cache/i.test(headerGet(headers, 'pragma'))) return false;
        const expires = headerGet(headers, 'expires');
        if (expires) {
            const at = Date.parse(expires);
            return Number.isFinite(at) && at > (Number.isFinite(now) ? now : Date.now());
        }
        return Boolean(headerGet(headers, 'last-modified'));
    }

    // Only a 206 counts. A 200 means the server ignored Range: the body is
    // the whole file, so it is cancelled and the card is not prebuffered
    // (the normal ladder plays it). A 206 that sends more than asked is
    // still cut off at the budget. 429/503 return CAP_BUSY.
    // `refine(total)` (optional) gets the file size from Content-Range and
    // returns the real budget; the body is read only that far (never past
    // `budget`). A relayed file uses it: one request, no probe.
    // `start` (optional, default 0) asks for `budget` bytes from that byte
    // on; a 206 that starts anywhere else is refused.
    async function capFetch(url, { budget, fetch: fetchImpl, signal, refine, start = 0 } = {}) {
        if (!url || !(budget > 0)) return null;
        const first = Number(start) > 0 ? Math.floor(Number(start)) : 0;
        const response = await fetchImpl(url, {
            headers: { Range: `bytes=${first}-${first + budget - 1}` },
            signal,
            referrerPolicy: 'no-referrer',
        });
        if (response && BUSY_STATUSES.includes(response.status)) {
            await discardBody(response);
            return CAP_BUSY;
        }
        if (!response || response.status !== 206) {
            await discardBody(response);
            return null;
        }
        if (first > 0 && responseStart(response) !== first) {
            await discardBody(response);
            return null;
        }
        const total = contentLengthFromHeaders(response.headers, response.status);
        let limit = budget;
        if (typeof refine === 'function') {
            const refined = Number(refine(total));
            if (refined > 0) limit = Math.min(budget, Math.floor(refined));
        }
        const bytes = await readAtMost(response, limit);
        bytes.contentLength = total;
        return bytes;
    }

    // { total, ranged }: the file size from a one-byte Range probe, and
    // whether the server honored Range at all (206). Errors are { 0, true }
    // so the capped fetch itself decides.
    async function probeRange(url, { fetch: fetchImpl, signal } = {}) {
        try {
            const response = await fetchImpl(url, {
                headers: { Range: 'bytes=0-0' },
                signal,
                referrerPolicy: 'no-referrer',
            });
            const status = response && response.status;
            const total = contentLengthFromHeaders(response && response.headers, status);
            await discardBody(response);
            return { total, ranged: status !== 200 };
        } catch {
            return { total: 0, ranged: true };
        }
    }

    async function probeContentLength(url, options = {}) {
        return (await probeRange(url, options)).total;
    }

    function decodeText(bytes) {
        if (typeof TextDecoder === 'function') return new TextDecoder('utf-8').decode(bytes);
        let out = '';
        for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
        return out;
    }

    // { text, url }: the playlist body and the URL it really came from (after
    // redirects), which its relative segment URIs resolve against. An
    // uncacheable playlist (a live window) is not worth warming: '' text.
    async function fetchPlaylist(url, { fetch: fetchImpl, signal, markRelay } = {}) {
        const init = { signal, referrerPolicy: 'no-referrer' };
        if (markRelay && RELAY_MEDIA.test(url)) init.headers = { [PRELOAD_HEADER]: '1' };
        const response = await fetchImpl(url, init);
        if (!response || !response.ok || uncacheable(response)) {
            const busy = Boolean(response && BUSY_STATUSES.includes(response.status));
            await discardBody(response);
            return { text: '', url, busy };
        }
        const finalUrl = typeof response.url === 'string' && /^https?:\/\//i.test(response.url) ? response.url : url;
        return { text: decodeText(await readAtMost(response, PLAYLIST_BYTES)), url: finalUrl };
    }

    // "bytes=<first>-<last>" -> { offset, length }, or null.
    function requestedSlice(range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(String(range || ''));
        if (!match) return null;
        const offset = Number(match[1]);
        const last = Number(match[2]);
        return last >= offset ? { offset, length: last - offset + 1 } : null;
    }

    // Where a 206 body really starts (Content-Range), or null when absent.
    function responseStart(response) {
        const match = /^\s*bytes\s+(\d+)-\d+/i.exec(headerGet(response && response.headers, 'content-range'));
        return match ? Number(match[1]) : null;
    }

    // Playlist, at most one variant hop, then the first segments for
    // `seconds` from `startSec` (byte-range segments as their Range slice).
    // A segment the HTTP cache would not hand back (reusableFromCache:
    // no-store, no-cache, ...) is still read and returned in `held`
    // ({ url, range, bytes }) so the page can give it to hls.js from memory.
    // A byte-range slice is read only up to its own length, even when a CDN
    // answers 206 with more, and a 206 that starts somewhere else is not
    // those bytes at all.
    // Returns { urls, bytes, skipped, held } or null.
    // `cacheOnly`: the page has no fragment loader at all (an old iOS with
    // native HLS and no Media Source for hls.js), so only the HTTP cache can
    // hand the player warmed bytes. A segment that cache cannot reuse is
    // cancelled unread and warming stops there; with no reusable segment at
    // all the result is null (the card is not warmed, report.uncached; see
    // fillHls for the relay head playlist tried next). Safari
    // with Media Source is not cacheOnly: a card with held segments plays
    // through hls.js (see mountHls in main.js).
    // `report` (optional object): report.uncached is set when a cacheOnly
    // warm-up found its very first segment unusable from the HTTP cache
    // (the native player would download it again), so the caller can try a
    // relay head playlist instead (fillHls, info.headUrl).
    async function warmHls(url, {
        seconds, startSec, fetch: fetchImpl, signal, maxBytes, alive, cacheOnly = false, report = null,
        markRelay = false,
    } = {}) {
        const Logic = feedLogic();
        let playlistUrl = url;
        let plan = null;
        for (let hop = 0; hop < 2; hop += 1) {
            const playlist = await fetchPlaylist(playlistUrl, { fetch: fetchImpl, signal, markRelay });
            if (alive && !alive()) return null;
            if (playlist.busy) {
                if (report) report.busy = true;
                return null;
            }
            playlistUrl = playlist.url;
            plan = Logic.hlsPreloadPlan(playlist.text, playlistUrl, { seconds, startSec });
            if (!plan) return null;
            if (!plan.variant) break;
            playlistUrl = plan.variant;
            plan = null;
        }
        if (!plan || !plan.urls || plan.urls.length === 0) return null;
        const requests = Array.isArray(plan.requests) && plan.requests.length
            ? plan.requests
            : plan.urls.map((segmentUrl) => ({ url: segmentUrl, range: '' }));
        const cap = maxBytes > 0 ? maxBytes : Logic.PRELOAD_MAX_CARD_BYTES;
        let bytes = 0;
        let skipped = 0;
        const fetched = [];
        const held = [];
        // Media segments fetched (init segments excluded).
        let media = 0;
        for (const request of requests) {
            if (alive && !alive()) return null;
            if (bytes >= cap) break;
            const slice = request.range ? requestedSlice(request.range) : null;
            if (request.range && !slice) break;
            const init = { signal, referrerPolicy: 'no-referrer' };
            const headers = {};
            if (request.range) headers.Range = request.range;
            // A relay segment fetched ahead is marked as a warm-up:
            // the relay serves it from its own preload pool, never from the
            // stream slots the playing video uses (lib/proxy.js). The mark
            // is a request header, so the URL (the HTTP cache key the native
            // player later reads) stays the same.
            if (markRelay && RELAY_MEDIA.test(request.url)) headers[PRELOAD_HEADER] = '1';
            if (Object.keys(headers).length) init.headers = headers;
            const response = await fetchImpl(request.url, init);
            const okStatus = response && (request.range ? response.status === 206 : response.ok);
            // An error (or a 200 for a slice: the whole file) ends warming;
            // the player fetches the rest itself. A busy relay or CDN
            // (429/503) before any media segment is not a failure of this
            // stream: report.busy lets the caller ask again later.
            if (!okStatus) {
                if (report && media === 0 && response && BUSY_STATUSES.includes(response.status)) report.busy = true;
                await discardBody(response);
                break;
            }
            if (slice) {
                const start = responseStart(response);
                if (start != null && start !== slice.offset) {
                    await discardBody(response);
                    break;
                }
            }
            // A segment the HTTP cache cannot hand back without the
            // network (no-store, no-cache without a usable validator, ...)
            // is kept here instead and handed to hls.js by the fragment
            // loader (cachedLoaderClass). A body that ends before its
            // slice is complete is not kept.
            const reusable = reusableFromCache(response);
            // A native-only player has no fragment loader to hand a held
            // segment to, and its HTTP cache will not hand this one back
            // (no-store, ...): the native player would download it again.
            // Cancel the body unread and stop warming (the segments of one
            // stream share their cache headers); the card is not counted
            // as warmed unless an earlier segment was reusable.
            // An init segment alone is no media: until a media segment is
            // warmed, the stream counts as uncached (report.uncached), so a
            // cached init followed by no-store segments still falls back to
            // the relay head playlist.
            if (!reusable && cacheOnly) {
                await discardBody(response);
                skipped += 1;
                if (report && media === 0) report.uncached = true;
                break;
            }
            const keep = !reusable;
            const room = cap - bytes;
            const want = slice ? Math.min(slice.length, room) : room;
            const body = await readAtMost(response, want);
            bytes += body.byteLength;
            fetched.push(request.url);
            if (!request.init) media += 1;
            if (keep) {
                const complete = slice ? body.byteLength === slice.length : body.byteLength < want;
                if (complete && body.byteLength > 0) held.push({ url: request.url, range: request.range || '', bytes: body });
                else skipped += 1;
            }
            // A segment cut off at the byte cap is incomplete: stop here.
            if (body.byteLength >= room) break;
        }
        // Nothing playable warmed (no media segment): not a warm-up.
        if (media === 0) return null;
        return { urls: fetched, bytes, skipped, held, playlist: playlistUrl };
    }

    // The key a kept HLS segment is found by: its URL plus the Range hls.js
    // sends for it ('' for a whole segment).
    function segmentKey(url, range) {
        return `${url} ${range || ''}`;
    }

    // hls.js gives a fragment loader context.rangeStart / rangeEnd (end
    // exclusive) and sends `bytes=start-(end-1)`. Same form as the plan.
    function contextRange(context) {
        if (!context) return '';
        const start = Number(context.rangeStart);
        const end = Number(context.rangeEnd);
        if (!(end > 0) || !(end > start)) return '';
        return `bytes=${start > 0 ? start : 0}-${end - 1}`;
    }

    // An hls.js fragment loader (config.fLoader) that answers from the
    // segments a preload kept in memory (no-store responses) and falls back
    // to the normal loader for everything else. `take(url, range)` returns
    // an ArrayBuffer once, or null.
    function cachedLoaderClass(Base, take) {
        if (typeof Base !== 'function' || typeof take !== 'function') return Base;
        return class CachedSegmentLoader extends Base {
            load(context, config, callbacks) {
                let data = null;
                try { data = take(context && context.url, contextRange(context)); } catch { data = null; }
                if (!data) {
                    super.load(context, config, callbacks);
                    return;
                }
                this.cachedPending = true;
                const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
                const stats = this.stats || (this.stats = {});
                stats.loading = stats.loading || {};
                stats.loading.start = now;
                stats.loading.first = now;
                stats.loading.end = now;
                stats.loaded = data.byteLength;
                stats.total = data.byteLength;
                setTimeout(() => {
                    if (!this.cachedPending || stats.aborted) return;
                    this.cachedPending = false;
                    callbacks.onSuccess({ url: context.url, data, code: 200 }, stats, context, null);
                }, 0);
            }

            abort() {
                this.cachedPending = false;
                if (super.abort) super.abort();
            }

            destroy() {
                this.cachedPending = false;
                if (super.destroy) super.destroy();
            }
        };
    }

    // A tiny priority queue: at most `limit` tasks at once, lowest priority
    // number first (the card nearest to the one on screen).
    function createLimiter(limit) {
        let max = limit > 0 ? limit : 1;
        let active = 0;
        let seq = 0;
        const queue = [];
        function pump() {
            while (active < max && queue.length > 0) {
                queue.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
                const job = queue.shift();
                active += 1;
                Promise.resolve()
                    .then(job.task)
                    .then(job.resolve, job.reject)
                    .finally(() => {
                        active -= 1;
                        pump();
                    });
            }
        }
        return {
            run(task, priority = 0) {
                return new Promise((resolve, reject) => {
                    queue.push({ task, priority: Number(priority) || 0, seq: seq += 1, resolve, reject });
                    pump();
                });
            },
            setLimit(next) {
                max = next > 0 ? next : 1;
                pump();
            },
            get limit() { return max; },
            get active() { return active; },
            get pending() { return queue.length; },
        };
    }

    // An element still pointed at a blob this session made: drop that
    // resource so the decoder lets go of its buffer too.
    function clearBlobMedia(media) {
        if (!media || !media.dataset || !media.dataset.prebufferBlob) return;
        if (media.getAttribute && media.getAttribute('src') === media.dataset.prebufferBlob) {
            media.removeAttribute('src');
            media.preload = 'none';
            if (typeof media.load === 'function') media.load();
        }
        media.dataset.prebufferBlob = '';
    }

    // Everything a slot put on its element: a blob, or the full URL a
    // metadata slot assigned (2g). Without this a Save-Data switch would
    // leave that metadata request open.
    function clearSlotMedia(media, slot) {
        clearBlobMedia(media);
        if (!media || !slot || slot.action !== 'metadata' || !slot.url) return;
        if (media.getAttribute && media.getAttribute('src') === slot.url) {
            media.removeAttribute('src');
            media.preload = 'none';
            if (typeof media.load === 'function') media.load();
        }
    }

    // Puts a finished prefix on its element, unless the element already has
    // another source (a full URL the ladder started). Returns true when the
    // element now plays the blob.
    function usesHiddenVideoPreload(info) {
        return feedLogic().usesHiddenVideoPreload(info);
    }

    function styleHiddenVideo(el, preload) {
        if (!el) return;
        if (el.style) {
            el.style.cssText = 'position:fixed;width:1px;height:1px;left:-9999px;bottom:0;opacity:0;pointer-events:none;';
        }
        if (typeof el.setAttribute === 'function') {
            el.setAttribute('muted', '');
            el.setAttribute('playsinline', '');
            el.setAttribute('webkit-playsinline', '');
            el.setAttribute('aria-hidden', 'true');
            el.setAttribute('tabindex', '-1');
            el.setAttribute('referrerpolicy', 'no-referrer');
            el.setAttribute('preload', preload || 'auto');
        }
        el.muted = true;
        el.defaultMuted = true;
        el.autoplay = false;
        el.controls = false;
        el.playsInline = true;
        el.preload = preload || 'auto';
        el.tabIndex = -1;
        if ('referrerPolicy' in el) el.referrerPolicy = 'no-referrer';
        el.disablePictureInPicture = true;
    }

    // Pause, drop the resource, and detach. Never leaves audio running.
    function releaseHiddenVideo(el) {
        if (!el) return;
        try {
            if (!el.paused && typeof el.pause === 'function') el.pause();
        } catch { /* already idle */ }
        if (typeof el.removeAttribute === 'function') el.removeAttribute('src');
        else if ('src' in el) el.src = '';
        el.preload = 'none';
        try {
            if (typeof el.load === 'function') el.load();
        } catch { /* nothing to abort */ }
        const parent = el.parentNode;
        if (parent && typeof parent.removeChild === 'function') {
            try { parent.removeChild(el); } catch { /* already detached */ }
        }
    }

    function attachBlob(media, slot) {
        if (!media || !slot || !slot.blobUrl) return false;
        const currentSrc = media.getAttribute('src');
        if (currentSrc && currentSrc !== slot.blobUrl) return false;
        if (currentSrc !== slot.blobUrl) {
            media.preload = 'auto';
            media.src = slot.blobUrl;
        }
        if (media.dataset) media.dataset.prebufferBlob = slot.blobUrl;
        return true;
    }

    function createSession(deps) {
        const fetchImpl = deps && deps.fetch;
        const createObjectURL = deps && deps.createObjectURL;
        const revokeObjectURL = deps && deps.revokeObjectURL;
        // May the card at `index` start playing again after the handoff to
        // its full URL? The page says no while something else holds the
        // screen (an in-feed ad), which the card index and URL cannot show.
        const canResume = deps && typeof deps.canResume === 'function' ? deps.canResume : null;
        // The full URL failed before its metadata arrived (an expired CDN
        // URL, a relay error). The slot is already gone; the page puts the
        // card back on its playback ladder from the same position.
        const onHandoffError = deps && typeof deps.onHandoffError === 'function' ? deps.onHandoffError : null;
        // The handoff watchdog (injectable for tests).
        const handoffTimeoutMs = deps && deps.handoffTimeoutMs > 0 ? deps.handoffTimeoutMs : HANDOFF_TIMEOUT_MS;
        const setTimer = deps && typeof deps.setTimeout === 'function' ? deps.setTimeout : defaultSetTimer;
        const clearTimer = deps && typeof deps.clearTimeout === 'function' ? deps.clearTimeout : (id) => clearTimeout(id);
        const maxBytes = deps && deps.maxBytes > 0 ? deps.maxBytes : feedLogic().PRELOAD_MAX_BYTES;
        const limiter = createLimiter((deps && deps.concurrency) || feedLogic().PRELOAD_CONCURRENCY);
        const relayLimiter = createLimiter(feedLogic().PRELOAD_RELAY_CONCURRENCY);
        // Full-relay HLS and relay head warm-ups share one slot per viewer.
        const warmLimiter = createLimiter(1);
        const documentImpl = (deps && deps.document)
            || (typeof document !== 'undefined' ? document : null);
        // Released hidden <video> elements, reused for the next 85po cards.
        const hiddenPool = [];

        function acquireHiddenVideo(url, preload) {
            if (!documentImpl || typeof documentImpl.createElement !== 'function' || !url) return null;
            let el = hiddenPool.pop() || documentImpl.createElement('video');
            styleHiddenVideo(el, preload || 'auto');
            el.src = url;
            if (typeof el.setAttribute === 'function') el.setAttribute('src', url);
            const host = documentImpl.body || documentImpl.documentElement;
            if (host && typeof host.appendChild === 'function' && el.parentNode !== host) {
                host.appendChild(el);
            }
            // Never play(): preload="auto" is enough, and play() could
            // become audible or take audio focus.
            return el;
        }

        function recycleHiddenVideo(el) {
            if (!el) return;
            releaseHiddenVideo(el);
            const limit = feedLogic().HIDDEN_VIDEO_PRELOAD_AHEAD;
            if (hiddenPool.length < limit) hiddenPool.push(el);
        }

        function clearHiddenPool() {
            while (hiddenPool.length) releaseHiddenVideo(hiddenPool.pop());
        }
        // A busy server (429/503) drops the slot; this many later syncs are
        // scheduled by the session itself (BUSY_RETRY_MS apart) so the card
        // does not wait for the viewer to swipe before it is asked again.
        const busyRetryMs = deps && deps.busyRetryMs > 0 ? deps.busyRetryMs : BUSY_RETRY_MS;
        const busyRetries = new Map();
        let busyTimer = null;
        // The arguments of the latest sync(), replayed by a busy retry and
        // when the foreground hold ends.
        let lastSync = null;
        // While the card on screen moves from its prefix blob to its full
        // URL, that request must not queue behind ahead fetches on a shared
        // connection: { index } until the full URL has a frame (or fails).
        let foreground = null;
        const slots = new Map();
        const epoch = new Map();
        // describe() calls in flight (/api/resolve for "resolve" videos), each
        // with its own AbortController so a swipe or feed switch frees the
        // preload slot they hold.
        const lookups = new Set();
        let generation = 0;
        let primedIndex = null;

        // URLs whose last preload failed (no Range, CORS, or a prefix
        // that cannot start playback). drop() forgets the slot, but the
        // same item must not be asked again on every sync. After the
        // backoff a single retry is allowed; a second failure waits longer.
        const failedUrls = new Map();
        const nowFn = deps && typeof deps.now === 'function' ? deps.now : () => Date.now();

        function rememberFailure(url) {
            if (!url) return;
            if (failedUrls.size >= FAIL_MEMORY_MAX && !failedUrls.has(url)) {
                failedUrls.delete(failedUrls.keys().next().value);
            }
            const prev = failedUrls.get(url);
            const tries = prev ? prev.tries : 0;
            const delay = FAIL_BACKOFF_MS[Math.min(tries, FAIL_BACKOFF_MS.length - 1)];
            failedUrls.set(url, { until: nowFn() + delay, tries: tries + 1 });
        }

        function rememberFailureOf(info) {
            rememberFailure(info && info.url);
            if (info && info.fetchUrl && info.fetchUrl !== info.url) rememberFailure(info.fetchUrl);
        }

        function stillFailed(url) {
            const rec = url && failedUrls.get(url);
            return Boolean(rec && nowFn() < rec.until);
        }

        function infoStillFailed(info) {
            return stillFailed(info && info.url) || stillFailed(info && info.fetchUrl);
        }


        function stampOf(index) {
            return epoch.get(index) || 0;
        }

        function abortLookups(match) {
            for (const entry of lookups) {
                if (!match || match(entry.index)) entry.controller.abort();
            }
        }

        async function lookup(describe, index) {
            const entry = { index, controller: new AbortController() };
            lookups.add(entry);
            try {
                return await describe(index, entry.controller.signal);
            } catch {
                return null;
            } finally {
                lookups.delete(entry);
            }
        }

        function drop(index) {
            epoch.set(index, stampOf(index) + 1);
            abortLookups((at) => at === index);
            const slot = slots.get(index);
            if (!slot) return;
            if (slot.controller) slot.controller.abort();
            if (slot.blobUrl && revokeObjectURL) {
                revokeObjectURL(slot.blobUrl);
                slot.blobUrl = null;
            }
            // Held HLS segments are freed, not just uncounted: a card that
            // still references this slot must not keep them alive.
            if (slot.held && typeof slot.held.clear === 'function') slot.held.clear();
            if (slot.hiddenVideo) {
                recycleHiddenVideo(slot.hiddenVideo);
                slot.hiddenVideo = null;
            }
            slot.bytes = 0;
            slot.reserved = 0;
            slots.delete(index);
        }

        // Blob bytes held plus bytes promised to fetches in flight.
        function usedBytes() {
            let total = 0;
            for (const slot of slots.values()) total += (slot.bytes || 0) + (slot.reserved || 0);
            return total;
        }

        function ready(slot) {
            return Boolean(slot && (slot.blobUrl || slot.warmed));
        }

        // A busy server: replay the latest sync a little later (one timer
        // for all cards), at most BUSY_RETRY_MAX times per card.
        function scheduleBusyRetry(index) {
            const count = busyRetries.get(index) || 0;
            if (count >= BUSY_RETRY_MAX) return;
            busyRetries.set(index, count + 1);
            if (busyTimer != null) return;
            busyTimer = setTimer(() => {
                busyTimer = null;
                if (lastSync) session.sync(lastSync).catch(() => {});
            }, busyRetryMs);
        }

        function stopBusyRetry() {
            if (busyTimer != null) clearTimer(busyTimer);
            busyTimer = null;
            busyRetries.clear();
        }

        // The card on screen is about to open its full URL: abort every
        // ahead fetch and lookup still running (finished prefixes stay),
        // let queued work fall through, and start nothing new until
        // releaseForeground. On a shared connection (HTTP/1.1 per-host
        // limits, one FIFO socket) the full URL would otherwise wait for
        // those fetches while the prefix runs out.
        function holdForeground(index) {
            const hold = { index };
            foreground = hold;
            generation += 1;
            abortLookups((at) => at !== index);
            for (const [at, slot] of [...slots]) {
                if (at === index) continue;
                // A metadata load still waiting for its metadata is a
                // request too, and so is one that has its metadata but
                // still reports an active download (networkState 2,
                // NETWORK_LOADING): unload it (the replayed sync restarts it).
                const slotMedia = slot.media;
                const loadingMetadata = slot.action === 'metadata'
                    && (!((Number(slotMedia && slotMedia.readyState) || 0) >= 1)
                        || Number(slotMedia && slotMedia.networkState) === 2);
                if (loadingMetadata) {
                    clearSlotMedia(slot.media, slot);
                } else if (slot.action !== 'cap' || ready(slot) || slot.failed) {
                    continue;
                }
                drop(at);
                if (lastSync && lastSync.onSlot) lastSync.onSlot(at, null);
            }
            return hold;
        }

        // The full URL has a frame (or failed, or the card was left): the
        // ahead cards may fetch again. The latest sync is replayed so they
        // restart, nearest first.
        function releaseForeground(hold) {
            if (!hold || foreground !== hold) return;
            foreground = null;
            if (lastSync && primedIndex === hold.index) session.sync(lastSync).catch(() => {});
        }

        // The rest of a prefix after its first part: from that part's last
        // byte up to the bitrate budget for the file size it named. Used
        // after a relay head, and after any 206 shorter than asked (a relay
        // or CDN that caps its parts) while the file has more bytes.
        // A busy server or a failed continuation keeps what arrived (a
        // shorter prefix; the handoff to the full URL covers the rest).
        // A 206 whose Content-Range total is unknown ("*") still gets the
        // rest of the default-bitrate budget; a file shorter than that just
        // ends the continuation early (or answers 416: the head alone).
        async function relayRest(fetchUrl, head, budgetFor, signal, slot, alive) {
            const total = Number(head.contentLength) > 0 ? Number(head.contentLength) : 0;
            const want = Number(budgetFor(total)) || 0;
            if ((total > 0 && total <= head.byteLength) || want <= head.byteLength) {
                const cut = want > 0 && want < head.byteLength ? head.subarray(0, want) : head;
                cut.contentLength = head.contentLength;
                return cut;
            }
            const target = total > 0 ? Math.min(want, total) : want;
            slot.reserved = target;
            // A relay may answer a continuation with a shorter 206 than asked
            // (its Content-Range still names more of the file). Keep asking
            // from where the last part ended until the budget is held, the
            // file ends, or a part fails / brings nothing.
            const parts = [head];
            let offset = head.byteLength;
            let knownTotal = total;
            for (let round = 0; round < RELAY_CONTINUE_MAX && offset < target; round += 1) {
                if (alive && !alive()) break;
                let rest = null;
                try {
                    rest = await capFetch(fetchUrl, {
                        budget: target - offset,
                        start: offset,
                        fetch: fetchImpl,
                        signal,
                    });
                } catch (err) {
                    if (signal && signal.aborted) throw err;
                    rest = null;
                }
                if (!rest || rest === CAP_BUSY || !rest.byteLength) break;
                if (!knownTotal && Number(rest.contentLength) > 0) knownTotal = Number(rest.contentLength);
                parts.push(rest);
                offset += rest.byteLength;
                if (knownTotal > 0 && offset >= knownTotal) break;
            }
            if (parts.length === 1) return head;
            const out = new Uint8Array(offset);
            let at = 0;
            for (const part of parts) {
                out.set(part, at);
                at += part.byteLength;
            }
            out.contentLength = knownTotal;
            return out;
        }

        async function fillFile(slot, info, capSeconds, alive) {
            const signal = slot.controller.signal;
            // The relay prefix URL for a relayed file (its own server pool);
            // otherwise the same URL the player plays.
            const fetchUrl = info.fetchUrl || info.url;
            let contentLength = 0;
            // A relayed prefix never probes. The relay gives each viewer a
            // single prefix slot; a cancelled probe frees it only once the
            // server sees the socket close, so a probe would race the capped
            // request for that slot (429). With a known duration the relay
            // is first asked for a small head (RELAY_HEAD_BYTES), read to
            // its end (the relay frees the slot as soon as the slice is out).
            // Its Content-Range names the file size, so the bitrate budget is
            // exact, and only the rest of that budget is asked for next. The
            // relay is never asked for more than the budget plus the head.
            const relayRefine = Boolean(info.relaySlot && info.durationSec > 0);
            if (info.durationSec > 0 && !info.relaySlot) {
                const probe = await probeRange(fetchUrl, { fetch: fetchImpl, signal });
                // No Range support: skip before pulling any real bytes.
                if (!probe.ranged) return false;
                contentLength = probe.total;
            }
            if (!alive()) return false;
            // About the first capSeconds from byte 0. The start offset
            // (Pornhub 5 s) is applied on play and does not widen this.
            const budgetFor = (length) => feedLogic().preloadByteBudget({
                durationSec: info.durationSec,
                contentLength: length,
                capSeconds,
                usedBytes: usedBytes() - (slot.reserved || 0),
                maxBytes,
            });
            let budget = 0;
            if (relayRefine) {
                const ceiling = feedLogic().preloadByteCeiling({ usedBytes: usedBytes(), maxBytes });
                budget = ceiling ? Math.min(ceiling, RELAY_HEAD_BYTES) : 0;
            } else {
                budget = budgetFor(contentLength);
            }
            // Memory cap reached: not a failure, try again once room frees up.
            if (!budget) return null;
            slot.reserved = budget;
            let bytes = null;
            try {
                bytes = await capFetch(fetchUrl, { budget, fetch: fetchImpl, signal });
                // A file continues to its bitrate budget after a relay head,
                // and after any first part shorter than asked, relayed or
                // straight from the CDN: either may cap its 206 parts.
                // relayRest stops at the file end (Content-Range total) and
                // asks for nothing past the budget.
                const got = bytes && bytes !== CAP_BUSY ? bytes.byteLength : 0;
                // moov sits after mdat: the head (and any longer prefix
                // we could still ask for) cannot start playback.
                if (got > 0 && mp4PrefixDecodable(bytes) === false) return false;
                if (got > 0 && (relayRefine || got < budget) && alive()) {
                    bytes = await relayRest(fetchUrl, bytes, budgetFor, signal, slot, alive);
                }
            } finally {
                slot.reserved = 0;
            }
            // Busy (429/503): not a failure of this file. null drops the
            // slot so a later sync asks again instead of skipping the card.
            if (bytes === CAP_BUSY) return null;
            if (!bytes || !bytes.byteLength || !alive()) return false;
            slot.blobUrl = createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
            slot.bytes = bytes.byteLength;
            // The prefix is the whole file (a short clip): the handoff to the
            // full URL would only interrupt it and download it again.
            slot.complete = holdsWholeFile(bytes.byteLength, bytes.contentLength || contentLength);
            return true;
        }

        async function fillHls(slot, info, capSeconds, alive) {
            // Kept no-store segments use memory: stay inside what is left.
            const room = feedLogic().preloadByteCeiling({ usedBytes: usedBytes(), maxBytes });
            if (!room) return null;
            slot.reserved = room;
            let warmed = null;
            let playUrl = '';
            let busy = false;
            try {
                // The first ~10 s of the stream, from 0. A start offset
                // (Pornhub 5 s) is applied when the card plays and never
                // moves the preload window past the opening segments.
                const options = {
                    seconds: capSeconds,
                    startSec: 0,
                    fetch: fetchImpl,
                    signal: slot.controller.signal,
                    maxBytes: room,
                    alive,
                    cacheOnly: Boolean(info.nativeHls),
                };
                const warmRelay = (url, report) => warmLimiter.run(() => (alive()
                    ? warmHls(url, { ...options, markRelay: true, report })
                    : null), 0);
                const report = {};
                warmed = info.relaySlot
                    ? await warmRelay(info.url, report)
                    : await warmHls(info.url, { ...options, report });
                busy = Boolean(!warmed && report.busy);
                // A native-only player cannot reuse the CDN's no-store
                // segments. The relay head playlist (info.headUrl) serves
                // the same opening segments from the media origin,
                // cacheable: warm those, and the card plays that URL.
                if (!warmed && report.uncached && info.nativeHls && info.headUrl && alive()) {
                    const headReport = {};
                    warmed = await warmRelay(info.headUrl, headReport);
                    if (warmed) playUrl = info.headUrl;
                    else busy = Boolean(headReport.busy);
                }
            } finally {
                slot.reserved = 0;
            }
            if (!alive()) return false;
            if (!warmed) return busy ? null : false;
            slot.warmed = true;
            // The URL the native player must play to use the warmed bytes
            // ('' = info.url itself).
            slot.playUrl = playUrl;
            slot.segments = warmed.urls.length;
            slot.transferred = warmed.bytes;
            // No-store segments live here until hls.js takes them.
            slot.held = new Map();
            let heldBytes = 0;
            for (const item of warmed.held || []) {
                slot.held.set(segmentKey(item.url, item.range), item.bytes);
                heldBytes += item.bytes.byteLength;
            }
            slot.bytes = heldBytes;
            return true;
        }

        // A kept no-store segment for hls.js, as an ArrayBuffer, handed out
        // once (its memory is released from the cap at the same time).
        function takeSegment(url, range) {
            if (!url) return null;
            const key = segmentKey(url, range);
            for (const slot of slots.values()) {
                if (!slot.held || !slot.held.has(key)) continue;
                const bytes = slot.held.get(key);
                slot.held.delete(key);
                slot.bytes = Math.max(0, (slot.bytes || 0) - bytes.byteLength);
                return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            }
            return null;
        }

        const session = {
            currentIndex() {
                return primedIndex;
            },
            note(index) {
                primedIndex = index;
            },
            get(index) {
                return slots.get(index) || null;
            },
            stats() {
                return {
                    bytes: usedBytes(),
                    slots: slots.size,
                    active: limiter.active,
                    queued: limiter.pending,
                    concurrency: limiter.limit,
                    maxBytes,
                    foreground: foreground ? foreground.index : null,
                };
            },
            release(slot) {
                if (!slot) return;
                for (const [index, current] of slots) {
                    if (current === slot) drop(index);
                }
            },
            releaseIndex(index) {
                drop(index);
            },
            // The page swaps the card on screen to its full URL itself (a
            // prefix that failed to decode): same hold as the session's own
            // handoff, released once that URL has a frame or failed.
            holdForeground(index) {
                return holdForeground(index);
            },
            releaseForeground(hold) {
                releaseForeground(hold);
            },
            // A new feed (source, period, metric, いいね一覧): abort every
            // fetch and let queued work from the old feed fall through.
            cancelAll() {
                generation += 1;
                primedIndex = null;
                foreground = null;
                lastSync = null;
                stopBusyRetry();
                abortLookups();
                for (const index of [...slots.keys()]) drop(index);
                clearHiddenPool();
            },
            // Something else took the screen (an in-feed ad): abort every
            // fetch and lookup still running and let queued work fall
            // through, but keep the prefixes that already finished.
            // No busy retry or foreground release may replay the old plan
            // while the ad is up: the page syncs again when it closes.
            cancelPending() {
                generation += 1;
                lastSync = null;
                stopBusyRetry();
                abortLookups();
                for (const [index, slot] of [...slots]) {
                    // Hidden 85po videos keep loading until they are released.
                    if (slot.strategy === 'element' || slot.hiddenVideo) {
                        drop(index);
                        continue;
                    }
                    // A 2g metadata load is a fetch still running too.
                    if (slot.action === 'metadata') {
                        clearSlotMedia(slot.media, slot);
                        drop(index);
                        continue;
                    }
                    if (slot.action === 'cap' && !ready(slot) && !slot.failed) drop(index);
                }
            },
            takeSegment(url, range) {
                return takeSegment(url, range);
            },
            lookups() {
                return lookups.size;
            },
            // decision comes from FeedLogic.directPrebufferDecision. describe()
            // resolves one card to { url, kind, relaySlot, durationSec,
            // startSec, eligible }.
            async sync({ decision, mediaAt, describe, onSlot, currentIndex }) {
                const token = ++generation;
                this.note(currentIndex);
                lastSync = { decision, mediaAt, describe, onSlot, currentIndex };
                // The viewer left the card whose handoff held the network.
                if (foreground && foreground.index !== currentIndex) foreground = null;
                // Lookups from an older sync are discarded when they return
                // (token check), so stop them now: they hold limiter places.
                abortLookups();
                if (decision.concurrency > 0) limiter.setLimit(decision.concurrency);
                const live = new Set();
                for (const action of decision.actions) {
                    if (action.action !== 'cancel') live.add(action.index);
                }
                for (const index of [...slots.keys()]) {
                    if (live.has(index)) continue;
                    clearSlotMedia(mediaAt(index), slots.get(index));
                    drop(index);
                    if (onSlot) onSlot(index, null);
                }
                const context = {
                    token,
                    mediaAt,
                    describe,
                    onSlot,
                    currentIndex,
                    capSeconds: decision.capSeconds,
                };
                const tasks = decision.actions.map((action) => {
                    // A metadata load on an ahead card is a request too: it
                    // waits for the foreground hold like a capped fetch.
                    if (action.action === 'metadata' && action.index !== currentIndex && foreground) return undefined;
                    if (action.action === 'cap' && action.index !== currentIndex && decision.capSeconds > 0) {
                        // The card on screen is opening its full URL: no
                        // ahead fetch starts until that is done.
                        if (foreground) return undefined;
                        const distance = Math.abs(action.index - currentIndex);
                        return limiter.run(() => (token === generation ? this.apply(action, context) : undefined), distance);
                    }
                    return this.apply(action, context);
                });
                await Promise.all(tasks);
            },
            async apply(action, { token, mediaAt, describe, onSlot, currentIndex, capSeconds }) {
                const finish = (slot) => {
                    if (token !== generation) return;
                    if (onSlot) onSlot(action.index, slot || null);
                };
                if (action.action === 'hold') {
                    // Keep a finished prefix; stop a fetch still running so
                    // the card that just came on screen has the network.
                    const existing = slots.get(action.index);
                    if (existing && existing.action === 'cap' && !ready(existing) && !existing.failed) drop(action.index);
                    return;
                }
                if (action.action === 'cancel') {
                    clearSlotMedia(mediaAt(action.index), slots.get(action.index));
                    drop(action.index);
                    finish(null);
                    return;
                }
                if (action.action === 'metadata') {
                    const previous = slots.get(action.index);
                    // A prefix from a faster link is aborted and dropped with
                    // its blob; a metadata slot is kept until we know its URL.
                    if (previous && previous.action !== 'metadata') {
                        clearSlotMedia(mediaAt(action.index), previous);
                        drop(action.index);
                    }
                    if (action.index === currentIndex) {
                        drop(action.index);
                        finish(null);
                        return;
                    }
                    const info = await lookup(describe, action.index);
                    if (token !== generation) return;
                    // hls.js owns HLS elements, and a relayed file would hold
                    // a relay slot just for metadata.
                    if (!info || !info.eligible || !info.url || info.kind === 'hls' || info.relaySlot) {
                        clearSlotMedia(mediaAt(action.index), slots.get(action.index));
                        drop(action.index);
                        finish(null);
                        return;
                    }
                    if (usesHiddenVideoPreload(info)) {
                        const previous = slots.get(action.index);
                        if (previous && previous.url !== info.url) {
                            drop(action.index);
                        }
                        const keptElement = slots.get(action.index);
                        if (keptElement && keptElement.hiddenVideo && keptElement.url === info.url) {
                            keptElement.action = 'metadata';
                            if (keptElement.hiddenVideo.preload !== 'metadata') {
                                keptElement.hiddenVideo.preload = 'metadata';
                            }
                            finish(keptElement);
                            return;
                        }
                        if (keptElement) drop(action.index);
                        const slot = {
                            url: info.url,
                            kind: 'file',
                            strategy: 'element',
                            action: 'metadata',
                            hiddenVideo: acquireHiddenVideo(info.url, 'metadata'),
                            blobUrl: null,
                            promoted: false,
                            warmed: false,
                            failed: false,
                            bytes: 0,
                            reserved: 0,
                            pending: null,
                            token,
                            controller: null,
                        };
                        if (!slot.hiddenVideo) {
                            finish(null);
                            return;
                        }
                        slots.set(action.index, slot);
                        finish(slot);
                        return;
                    }
                    const kept = slots.get(action.index);
                    if (kept && kept.url !== info.url) {
                        clearSlotMedia(mediaAt(action.index), kept);
                        drop(action.index);
                    }
                    const media = mediaAt(action.index);
                    if (media) {
                        media.preload = 'metadata';
                        if (media.getAttribute('src') !== info.url) media.src = info.url;
                    }
                    const slot = { url: info.url, action: 'metadata', media };
                    slots.set(action.index, slot);
                    finish(slot);
                    return;
                }
                if (action.action === 'full') {
                    const existingHidden = slots.get(action.index);
                    // Playback uses the card's own <video>. Drop a hidden
                    // preloader so it cannot keep loading or play audio.
                    if (existingHidden && (existingHidden.strategy === 'element' || existingHidden.hiddenVideo)) {
                        drop(action.index);
                    }
                    const media = mediaAt(action.index);
                    const existing = slots.get(action.index);
                    if (media) {
                        if (media.dataset) media.dataset.prebufferFull = '1';
                        media.preload = 'auto';
                    }
                    // A blob that already holds the whole clip stays: the
                    // full URL has nothing more to give.
                    if (existing && existing.complete && existing.blobUrl && media
                        && media.getAttribute('src') === existing.blobUrl) return;
                    if (existing && existing.blobUrl && media && media.getAttribute('src') === existing.blobUrl && !existing.promoted) {
                        const info = await lookup(describe, action.index);
                        if (token !== generation || !info || !info.url) return;
                        if (slots.get(action.index) !== existing || media.getAttribute('src') !== existing.blobUrl) return;
                        const resumeAt = Number(media.currentTime) || 0;
                        // Captured before src changes. An explicit pause must
                        // survive the handoff to the full file.
                        const wasPaused = Boolean(media.paused);
                        existing.promoted = true;
                        existing.action = 'full';
                        const blobUrl = existing.blobUrl;
                        // Ahead fetches stop before the full URL is asked
                        // for, and restart once it has a frame (or failed).
                        const hold = holdForeground(action.index);
                        media.preload = 'auto';
                        media.src = info.url;
                        const releaseBlob = () => {
                            if (revokeObjectURL && existing.blobUrl) {
                                revokeObjectURL(existing.blobUrl);
                                existing.blobUrl = null;
                                existing.bytes = 0;
                            }
                        };
                        let loaded = false;
                        let failedOnce = false;
                        let timer = null;
                        const off = (type, fn) => {
                            if (typeof media.removeEventListener === 'function') media.removeEventListener(type, fn);
                        };
                        // Neither loadedmetadata nor error may never come (a
                        // stalled relay, a CDN that holds the socket open).
                        // A 'stalled' with no metadata yet, or no metadata
                        // within HANDOFF_TIMEOUT_MS, counts as a failure.
                        // Metadata alone is not enough either: the prefix
                        // was already playing, so the full URL must also
                        // deliver a frame (readyState >= 2) within another
                        // HANDOFF_TIMEOUT_MS, or the card goes back to its
                        // ladder instead of sitting at readyState 1.
                        const disarm = () => {
                            if (timer != null) clearTimer(timer);
                            timer = null;
                            off('stalled', stalledBeforeMetadata);
                            off('loadeddata', frameArrived);
                            off('canplay', frameArrived);
                            off('seeked', frameArrived);
                            off('playing', frameArrived);
                        };
                        function stalledBeforeMetadata() {
                            if (loaded || failedOnce) return;
                            if ((Number(media.readyState) || 0) >= 1) return;
                            failed();
                        }
                        // A frame counts only once a pending seek is done: the
                        // frame at the opening position says nothing about
                        // the resume position the card is seeking to.
                        function frameReady() {
                            return (Number(media.readyState) || 0) >= 2 && !media.seeking;
                        }
                        function frameArrived() {
                            if (failedOnce) return;
                            if (!frameReady()) return;
                            disarm();
                            releaseForeground(hold);
                        }
                        // afterSeek: a resume seek was just issued, so a frame
                        // already decoded at the opening position does not
                        // skip the watchdog.
                        function armFrameWatch(afterSeek) {
                            if ((!afterSeek && frameReady()) || typeof media.addEventListener !== 'function') {
                                releaseForeground(hold);
                                return;
                            }
                            media.addEventListener('loadeddata', frameArrived);
                            media.addEventListener('canplay', frameArrived);
                            media.addEventListener('seeked', frameArrived);
                            media.addEventListener('playing', frameArrived);
                            timer = setTimer(() => {
                                timer = null;
                                if (failedOnce) return;
                                if (frameReady()) {
                                    disarm();
                                    releaseForeground(hold);
                                    return;
                                }
                                failed();
                            }, handoffTimeoutMs);
                        }
                        function restore() {
                            if (loaded || failedOnce) return;
                            loaded = true;
                            disarm();
                            off('loadedmetadata', restore);
                            releaseBlob();
                            // Only the card still on screen, still on this
                            // full URL, resumes. A card the viewer left (its
                            // slot dropped or another card primed) stays put.
                            if (slots.get(action.index) !== existing || primedIndex !== action.index) {
                                off('error', failed);
                                releaseForeground(hold);
                                return;
                            }
                            if (media.getAttribute('src') !== info.url) {
                                off('error', failed);
                                releaseForeground(hold);
                                return;
                            }
                            // The error listener stays: the full URL can
                            // still fail after its metadata (a relay or CDN
                            // error mid-file), and then the card must go
                            // back to its ladder too.
                            // Every position is restored, 0 included: the
                            // new resource just applied the start offset
                            // (Pornhub 5 s), and a manual seek back to the
                            // start must survive the handoff.
                            const now = Number(media.currentTime) || 0;
                            let seeked = false;
                            if (Math.abs(now - resumeAt) >= 0.05) {
                                try {
                                    media.currentTime = resumeAt;
                                    seeked = true;
                                } catch { /* not seekable yet */ }
                            }
                            // Armed after the seek: the frame that matters is
                            // the one at the resume position.
                            armFrameWatch(seeked);
                            // A manual pause stays a pause. Checked before
                            // canResume, which marks the card for resuming
                            // after an ad.
                            if (wasPaused) return;
                            // An ad on screen: stay paused at the same spot.
                            if (canResume && !canResume(action.index, media)) return;
                            if (typeof media.play === 'function') {
                                const pending = media.play();
                                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
                            }
                        }
                        // The full URL failed, before or after its metadata:
                        // the card must not sit paused on a dead source.
                        // Free the prefix, drop the slot and hand the card
                        // back to the page (onHandoffError), which runs the
                        // ladder from the same position.
                        function failed() {
                            if (failedOnce) return;
                            failedOnce = true;
                            disarm();
                            off('loadedmetadata', restore);
                            off('error', failed);
                            releaseBlob();
                            if (slots.get(action.index) !== existing || media.getAttribute('src') !== info.url) {
                                releaseForeground(hold);
                                return;
                            }
                            const position = Number(media.currentTime);
                            const at = loaded && Number.isFinite(position) ? position : resumeAt;
                            // After the full file loaded, the viewer may have
                            // paused (or resumed) it since: report that state,
                            // not the one from before the handoff.
                            const pausedNow = loaded ? Boolean(media.paused) : wasPaused;
                            drop(action.index);
                            // The page's retry takes its own hold (a
                            // synchronous holdForeground) before this one
                            // ends, so ahead fetches cannot slip in between
                            // and delay it; a throwing handler still frees it.
                            try {
                                if (onHandoffError) {
                                    onHandoffError(action.index, media, { url: info.url, resumeAt: at, wasPaused: pausedNow });
                                }
                            } finally {
                                releaseForeground(hold);
                            }
                        }
                        if (typeof media.addEventListener === 'function') {
                            media.addEventListener('loadedmetadata', restore, { once: true });
                            media.addEventListener('error', failed, { once: true });
                            media.addEventListener('stalled', stalledBeforeMetadata);
                            timer = setTimer(() => {
                                timer = null;
                                if (loaded || failedOnce) return;
                                // Metadata is there but its event was missed:
                                // carry on as if it had arrived.
                                if ((Number(media.readyState) || 0) >= 1) restore();
                                else failed();
                            }, handoffTimeoutMs);
                        } else {
                            restore();
                        }
                        if (media.dataset) media.dataset.prebufferBlob = '';
                        // holdForeground moved the generation on: report
                        // this card directly, still the session's slot.
                        if (onSlot && slots.get(action.index) === existing) onSlot(action.index, existing);
                        // The blob URL is still the element's resource until
                        // loadedmetadata. Keep it revocable from restore()
                        // (unless restore already ran and revoked it).
                        if (!loaded && !failedOnce) existing.blobUrl = blobUrl;
                        return;
                    }
                    finish(existing || { action: 'full', promoted: true });
                    return;
                }
                if (action.action !== 'cap' || !(capSeconds > 0)) return;
                // The card on screen is played by the ladder. Capping it here
                // would open a second download of the file it is already
                // playing, and a prefix still in flight would compete with it.
                if (action.index === currentIndex) {
                    const existing = slots.get(action.index);
                    if (existing && (existing.strategy === 'element' || existing.hiddenVideo)) {
                        drop(action.index);
                        finish(null);
                        return;
                    }
                    if (existing && existing.blobUrl) finish(existing);
                    else if (existing && existing.action === 'cap' && !ready(existing) && !existing.failed) drop(action.index);
                    return;
                }
                // This card is off screen but its buffer stays. If it was the
                // one just playing (a backward swipe), pause it so it does
                // not keep running beside the new card.
                const held = mediaAt(action.index);
                if (held && !held.paused && typeof held.pause === 'function') held.pause();
                const stamp = stampOf(action.index);
                // The lookup is abortable (drop, a newer sync, cancelAll), so a
                // stale /api/resolve never keeps this limiter place.
                const info = await lookup(describe, action.index);
                if (token !== generation || stamp !== stampOf(action.index)) return;
                if (!info || !info.eligible || !info.url) {
                    finish(null);
                    return;
                }
                if (usesHiddenVideoPreload(info)) {
                    if (!feedLogic().hiddenVideoPreloadDistance(action.index, currentIndex)) {
                        if (slots.get(action.index)) drop(action.index);
                        finish(null);
                        return;
                    }
                    const previous = slots.get(action.index);
                    if (previous && previous.strategy === 'element' && previous.url === info.url && previous.hiddenVideo) {
                        previous.action = 'cap';
                        if (previous.hiddenVideo.preload !== 'auto') previous.hiddenVideo.preload = 'auto';
                        finish(previous);
                        return;
                    }
                    if (previous) drop(action.index);
                    const slot = {
                        url: info.url,
                        kind: 'file',
                        strategy: 'element',
                        action: 'cap',
                        hiddenVideo: acquireHiddenVideo(info.url, 'auto'),
                        blobUrl: null,
                        promoted: false,
                        warmed: false,
                        failed: false,
                        bytes: 0,
                        reserved: 0,
                        pending: null,
                        token,
                        controller: null,
                    };
                    if (!slot.hiddenVideo) {
                        finish(null);
                        return;
                    }
                    slots.set(action.index, slot);
                    finish(slot);
                    return;
                }
                const existing = slots.get(action.index);
                if (existing && existing.url === info.url && existing.action === 'cap' && !existing.promoted) {
                    if (ready(existing)) {
                        // The card may not have existed when the prefix
                        // finished (cards are rendered in batches): attach now.
                        if (existing.kind === 'file' && !attachBlob(mediaAt(action.index), existing)) {
                            const media = mediaAt(action.index);
                            // Another source took the element: the prefix is useless.
                            if (media && media.getAttribute('src')) {
                                drop(action.index);
                                finish(null);
                                return;
                            }
                        }
                        finish(existing);
                        return;
                    }
                    // No CORS / no Range / an error: do not retry on every sync.
                    if (existing.failed) {
                        finish(null);
                        return;
                    }
                    if (existing.pending) {
                        await existing.pending;
                        if (slots.get(action.index) === existing && ready(existing)) {
                            if (existing.kind === 'file') attachBlob(mediaAt(action.index), existing);
                            finish(existing);
                        }
                        return;
                    }
                }
                // The slot may have been dropped (the card left the window).
                // The URL is still the same unplayable or unreadable file.
                if (infoStillFailed(info)) {
                    finish(null);
                    return;
                }
                if (existing) {
                    // A metadata slot (2g -> 4g) leaves its URL on the
                    // element; clear it so the new prefix can attach.
                    clearSlotMedia(mediaAt(action.index), existing);
                    drop(action.index);
                }
                // drop() bumps the epoch. This slot belongs to the new one.
                const owned = stampOf(action.index);
                const controller = new AbortController();
                const slot = {
                    url: info.url,
                    kind: info.kind === 'hls' ? 'hls' : 'file',
                    action: 'cap',
                    controller,
                    blobUrl: null,
                    promoted: false,
                    warmed: false,
                    failed: false,
                    bytes: 0,
                    reserved: 0,
                    pending: null,
                    token,
                };
                slots.set(action.index, slot);
                const alive = () => slots.get(action.index) === slot
                    && owned === stampOf(action.index)
                    && !controller.signal.aborted;
                const work = () => (slot.kind === 'hls'
                    ? fillHls(slot, info, capSeconds, alive)
                    : fillFile(slot, info, capSeconds, alive));
                const relayFile = slot.kind === 'file' && info.relaySlot;
                slot.pending = (relayFile ? relayLimiter.run(work, 0) : work()).catch(() => false);
                const ok = await slot.pending;
                slot.pending = null;
                if (!alive()) return;
                if (ok === null) {
                    // Busy server or no memory room yet: not a failure.
                    // The slot goes, and a later sync (the session's own
                    // retry if nothing else syncs) asks again.
                    drop(action.index);
                    finish(null);
                    scheduleBusyRetry(action.index);
                    return;
                }
                busyRetries.delete(action.index);
                if (!ok) {
                    slot.failed = true;
                    slot.controller = null;
                    rememberFailureOf(info);
                    finish(null);
                    return;
                }
                // Don't replace a full URL the ladder already started. A card
                // not rendered yet gets the blob on a later sync.
                if (slot.kind === 'file') attachBlob(mediaAt(action.index), slot);
                // A newer sync waiting on `pending` reports this slot itself.
                if (token === generation) finish(slot);
            },
        };
        return session;
    }

    return {
        contentLengthFromHeaders,
        readAtMost,
        CAP_BUSY,
        uncacheable,
        reusableFromCache,
        capFetch,
        holdsWholeFile,
        mp4PrefixDecodable,
        FAIL_BACKOFF_MS,
        probeContentLength,
        probeRange,
        warmHls,
        PRELOAD_HEADER,
        segmentKey,
        contextRange,
        cachedLoaderClass,
        HANDOFF_TIMEOUT_MS,
        RELAY_HEAD_BYTES,
        createLimiter,
        clearBlobMedia,
        clearSlotMedia,
        attachBlob,
        createSession,
    };
}));
