const http = require('http');
const fs = require('fs');
const path = require('path');
const sources = require('./sources');
const { proxyMedia, proxyStatus } = require('./lib/proxy');
const mirrors = require('./lib/mirrors');
const { closeBrowser, status: browserStatus } = require('./lib/browser');
const { staticPath } = require('./lib/static');
const { createAccessControl } = require('./lib/auth');
const { createTimingLog } = require('./src/feed-logic');
const { servePornhubEmbed } = require('./lib/pornhub-embed');
const { createContactService } = require('./lib/contact');
const pages = require('./lib/pages');
const seo = require('./lib/seo');
const ads = require('./src/ads');
const { mediaOriginFor } = require('./lib/media-origin');

const contact = createContactService();

const PORT = process.env.PORT || 3000;
const access = createAccessControl();

// Relayed video can live on its own (DNS-only) host so the page's CDN proxy
// never carries video bytes. Off unless MEDIA_ORIGIN is a valid origin, and
// always off with a shared login (see lib/media-origin.js).
const MEDIA_ORIGIN = mediaOriginFor(process.env, { accessEnabled: access.enabled });
const MEDIA_HOST = MEDIA_ORIGIN ? new URL(MEDIA_ORIGIN).host : '';
if (process.env.MEDIA_ORIGIN && !MEDIA_ORIGIN) {
    console.warn('[Media] MEDIA_ORIGIN ignored (invalid, or a login is enabled); relaying on the page origin');
}

const RELAY_CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
// X-Preload marks an ahead-card HLS relay request (lib/proxy.js `warm`).
    'Access-Control-Allow-Headers': 'Range, X-Preload',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'Access-Control-Max-Age': '86400',
};

// Rolling server-side timings per source and stage, read from /api/status.
// Only registered source ids are recorded, so a request cannot add labels.
const timings = createTimingLog();

function noteTiming(sourceId, stage, startedAt) {
    if (sources.get(sourceId)) timings.add(`${sourceId}:${stage}`, Date.now() - startedAt);
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.webmanifest': 'application/manifest+json',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
};

function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
    });
    res.end(payload);
}

function serveStatic(req, res) {
    const absPath = staticPath(req.url, __dirname);
    if (!absPath) {
        res.writeHead(404);
        res.end('Not Found');
        return;
    }
    const ext = path.extname(absPath);
    fs.readFile(absPath, (err, data) => {
        if (err) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
        });
        res.end(data);
    });
}

// A rejected promise from this handler would be an unhandled rejection and
// take the whole server down for every viewer, so it is caught here.
const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
        console.error('[Server]', req.method, req.url && req.url.slice(0, 120), err && err.message);
        if (!res.headersSent) {
            sendJson(res, 500, { ok: false, error: 'Internal error' });
        } else if (!res.destroyed) {
            res.destroy();
        }
    });
});

async function handle(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (!access.guard(req, res)) return;
    let url;
    try {
        url = new URL(req.url, `http://localhost:${PORT}`);
    } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
    }

    if (url.pathname === '/embed/pornhub') {
        await servePornhubEmbed(req, res, url, { mediaOrigin: MEDIA_ORIGIN });
        return;
    }

    if (url.pathname === '/api/status') {
        sendJson(res, 200, {
            browser: browserStatus(),
            sources: sources.list(),
            disabledSources: sources.disabledIds(),
            domains: sources.domainStatus(),
            playback: sources.playbackConfig(),
            proxy: proxyStatus(),
            timings: timings.summary(),
            timestamp: new Date().toISOString(),
        });
        return;
    }

    if (url.pathname === '/api/sources') {
        sendJson(res, 200, { sources: sources.publicList(), playback: { ...sources.playbackConfig(), mediaOrigin: MEDIA_ORIGIN } });
        return;
    }

    // Merged ad config (file + ADS_* env). The feed renders from this; a
    // failure here is an empty placement, not a failed video request.
    if (url.pathname === '/api/ads') {
        sendJson(res, 200, ads.clientPayload());
        return;
    }

    if (url.pathname === '/api/videos') {
        const sourceId = url.searchParams.get('source') || 'twivideo';
        const period = url.searchParams.get('period') || url.searchParams.get('sort') || '';
        const metric = (url.searchParams.get('metric') || '').slice(0, 20);
        // The client's startup request is sent before it knows what is hidden.
        if (url.searchParams.get('boot') === '1' && sources.sourceHidden(sourceId)) {
            sendJson(res, 200, { ok: false, bootSkipped: true, videos: [] });
            return;
        }
        try {
            const startedAt = Date.now();
            const page = url.searchParams.get('page');
            const board = await sources.fetchRanking(sourceId, period, { metric, page });
            noteTiming(sourceId, board.cached ? 'ranking-cached' : 'ranking', startedAt);
            // ?page=2,3,... is the next upstream page (85po from=, Pornhub page=)
            // or, for a single-board source, the next slice of that board.
            const result = sources.pageRanking(board, url.searchParams.get('page'));
            const count = result.videos.length;
            console.log(`[API] ${sourceId} ${result.period && result.period.id}${result.metric ? ` ${result.metric}` : ''} page=${result.page || 1} ok=${result.ok} videos=${count}${result.cached ? ' cached' : ''}${result.fallback ? ' fallback' : ''}`);
            sendJson(res, 200, result);
        } catch (err) {
            sendJson(res, err.status || 500, { ok: false, error: err.message, videos: [] });
        }
        return;
    }

    if (url.pathname === '/api/resolve') {
        const sourceId = url.searchParams.get('source') || '';
        const id = url.searchParams.get('id') || '';
        try {
            const startedAt = Date.now();
            const result = await sources.resolvePlayback(sourceId, id, { fresh: url.searchParams.get('fresh') === '1' });
            noteTiming(sourceId, result.cached ? 'resolve-cached' : 'resolve', startedAt);
            // "unavailable" is a definite answer (media deleted), not a relay error.
            sendJson(res, result.ok || result.unavailable ? 200 : 502, result);
        } catch (err) {
            sendJson(res, err.status || 500, { ok: false, error: err.message, playback: null });
        }
        return;
    }

    if (url.pathname === '/api/external') {
        const sourceId = url.searchParams.get('source') || '';
        const id = url.searchParams.get('id') || '';
        try {
            const target = await sources.lookupExternal(sourceId, id);
            sendJson(res, 200, { ok: true, url: target });
        } catch (err) {
            sendJson(res, err.status || 502, { ok: false, error: err.message });
        }
        return;
    }

    if (url.pathname === '/robots.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-cache',
        });
        res.end(req.method === 'HEAD' ? '' : seo.ROBOTS_TXT);
        return;
    }

    if (url.pathname === '/sitemap.xml' && (req.method === 'GET' || req.method === 'HEAD')) {
        const videos = await seo.collectSitemapVideos(sources);
        const xml = seo.sitemapXml(seo.publicPages().concat(videos));
        res.writeHead(200, {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'no-cache',
        });
        res.end(req.method === 'HEAD' ? '' : xml);
        return;
    }

    const videoRoute = seo.parseVideoPath(url.pathname);
    if (videoRoute && (req.method === 'GET' || req.method === 'HEAD')) {
        let found;
        try {
            found = await seo.findPublicVideo(sources, videoRoute.sourceId, videoRoute.videoId);
        } catch (err) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(req.method === 'HEAD' ? '' : 'Upstream unavailable');
            console.error(`[video] ${videoRoute.sourceId}/${videoRoute.videoId}:`, err.message);
            return;
        }
        if (!found) {
            contact.sendHtml(res, 404, req.method === 'HEAD' ? '' : seo.notFoundPage());
            return;
        }
        const shell = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
        contact.sendHtml(res, 200, req.method === 'HEAD' ? '' : seo.videoDocument(shell, found.source, found.video));
        return;
    }
    if (videoRoute) {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Method Not Allowed');
        return;
    }

    if ((url.pathname === '/legal' || url.pathname === '/contact') && (req.method === 'GET' || req.method === 'HEAD')) {
        const html = url.pathname === '/legal'
            ? pages.legalPage()
            : pages.contactPage({ sent: url.searchParams.get('sent') === '1' });
        contact.sendHtml(res, 200, req.method === 'HEAD' ? '' : html);
        return;
    }

    if (req.method === 'POST' && (url.pathname === '/contact' || url.pathname === '/api/contact')) {
        await contact.handlePost(req, res, { html: url.pathname === '/contact' });
        return;
    }

    if (url.pathname === '/legal' || url.pathname === '/contact' || url.pathname === '/api/contact') {
        const allow = url.pathname === '/legal' ? 'GET, HEAD' : (url.pathname === '/api/contact' ? 'POST' : 'GET, HEAD, POST');
        res.writeHead(405, {
            Allow: allow,
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
        });
        res.end('Method Not Allowed');
        return;
    }

    if (url.pathname === '/favicon.ico') {
        res.writeHead(302, { Location: '/icons/icon-192.png' });
        res.end();
        return;
    }

    if (url.pathname === '/proxy/media' || url.pathname === '/proxy/playlist') {
        // Cross-origin preflight from the page to the media host (hls.js with
        // a Range header). Nothing is relayed for it.
        if (req.method === 'OPTIONS') {
            res.writeHead(204, { ...RELAY_CORS, 'Cache-Control': 'no-store' });
            res.end();
            return;
        }
        // A page loaded before the split (old main.js / service worker) still
        // asks the page origin. Send it to the media host so video bytes do not
        // go through the page's CDN proxy. 307 keeps the method and Range.
        if (MEDIA_HOST && String(req.headers.host || '').toLowerCase() !== MEDIA_HOST.toLowerCase()) {
            res.writeHead(307, {
                Location: `${MEDIA_ORIGIN}${url.pathname}${url.search}`,
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*',
            });
            res.end();
            return;
        }
        const sourceId = url.searchParams.get('source') || '';
        const targetUrl = url.searchParams.get('url') || '';
        const source = sources.proxyView(sourceId);
        const playlistOnly = url.pathname === '/proxy/playlist';
        if (!source || !targetUrl) {
            res.writeHead(400);
            res.end('Bad Request');
            return;
        }
        if (!playlistOnly && !mirrors.settings().fullProxyEnabled) {
            res.writeHead(403);
            res.end('Full proxy disabled');
            return;
        }
        const forwarded = req.headers['x-forwarded-proto'];
        const proto = forwarded ? String(forwarded).split(',')[0].trim() : 'http';
        const origin = MEDIA_ORIGIN || (req.headers.host ? `${proto}://${req.headers.host}` : '');
        await proxyMedia(targetUrl, source, req, res, {
            playlistOnly,
            // `head=<s>` on a playlist: its opening segments go through the
            // relay (see rewritePlaylist), only while the relay may serve
            // media at all. Otherwise the playlist stays all-direct.
            headSeconds: playlistOnly && mirrors.settings().fullProxyEnabled
                ? Number(url.searchParams.get('head')) || 0
                : 0,
            // Ahead-card prefix preload: its own pool, never a stream slot.
            prefix: !playlistOnly && url.searchParams.get('prefix') === '1',
            // Ahead-card HLS requests warm the URLs the player reads later
            // using the HLS preload pool (X-Preload: 1).
            warm: !playlistOnly && req.headers['x-preload'] === '1',
            origin,
            onFirstByte: (ms) => timings.add(`${sourceId}:proxy-first-byte`, ms),
        });
        return;
    }

    serveStatic(req, res);
}

server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  TWIVIDEO Shorts`);
    console.log(`  Local:   http://localhost:${PORT}/`);
    console.log(`  Sources: ${sources.list().filter((source) => source.enabled).map((source) => source.id).join(', ')}`);
    console.log(`  Access:  ${access.enabled ? 'password required' : 'open (BASIC_AUTH_PASS is not set)'}`);
    console.log('  Browser launches on demand.\n');
});

let shuttingDown = false;

async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[Shutdown] Closing browser...');
    server.close();
    // Open relays would otherwise keep close() waiting.
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await closeBrowser();
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
