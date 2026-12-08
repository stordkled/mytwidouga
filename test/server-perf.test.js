const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setImmediate: nextTurn } = require('node:timers/promises');
const {
    proxyMedia, isProgressiveMediaPath, boundMediaRangeForRequest,
    cachePlaylistText, getCachedPlaylist, clearPlaylistCache,
} = require('../lib/proxy');
const pornhub = require('../sources/pornhub');
const twihozon = require('../sources/twihozon');

const source = { id: 'fixture', mediaHosts: ['cdn.test'] };
const playlist = '#EXTM3U\n#EXTINF:4,\nsegment.ts\n';

async function serve(t, handler) {
    const server = http.createServer(handler);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return server.address().port;
}

async function proxyClient(t, view, options) {
    const port = await serve(t, (req, res) => {
        const target = new URL(req.url, 'http://app.test').searchParams.get('url');
        proxyMedia(target, view, req, res, options);
    });
    return (target, headers) => fetch(
        `http://127.0.0.1:${port}/proxy/media?url=${encodeURIComponent(target)}`,
        { headers }
    );
}

function proxied(url, sourceId = source.id) {
    return `/proxy/media?source=${sourceId}&url=${encodeURIComponent(url)}`;
}

test('progressive paths include MP4 and redirect endpoints', () => {
    for (const path of ['/movie.mp4', '/movie.MP4/', '/vsrc/token', '/a/GET_FILE/token']) {
        assert.equal(isProgressiveMediaPath(path), true, path);
    }
    for (const path of ['/clip.m3u8', '/clip.mp4.jpg', '/get_file', '/notvsrc/token']) {
        assert.equal(isProgressiveMediaPath(path), false, path);
    }
});

test('initial requests use 2 MiB and later open-ended requests use 8 MiB', () => {
    for (const header of [undefined, '', 'bytes=0-', ' BYTES=0-  ']) {
        assert.equal(boundMediaRangeForRequest(header), 'bytes=0-2097151');
    }
    assert.equal(boundMediaRangeForRequest('bytes=2097152-'), 'bytes=2097152-10485759');
    assert.equal(boundMediaRangeForRequest('bytes=0-100'), 'bytes=0-100');
});

test('playlist cache normalizes keys, rejects invalid or oversized bodies, evicts and expires', (t) => {
    t.after(clearPlaylistCache);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const url = 'https://cdn.test/master?token=one';
    cachePlaylistText(url, '#EXTM3UX\n');
    cachePlaylistText(url, playlist + 'é'.repeat(1024 * 1024));
    assert.equal(getCachedPlaylist(url), null);
    cachePlaylistText('https://CDN.test:443/master?token=one#tag', playlist);
    assert.deepEqual(getCachedPlaylist(url), { body: playlist, finalUrl: url });
    assert.equal(getCachedPlaylist('https://cdn.test/master?token=two'), null);
    for (let index = 0; index < 200; index++) {
        cachePlaylistText(`https://cdn.test/${index}`, playlist);
    }
    assert.equal(getCachedPlaylist(url), null);
    now += 59_999;
    assert.ok(getCachedPlaylist('https://cdn.test/199'));
    now++;
    assert.equal(getCachedPlaylist('https://cdn.test/199'), null);
});

test('proxy caches upstream playlists and rewrites hits without acquiring a slot', async (t) => {
    t.after(clearPlaylistCache);
    let requests = 0;
    let lookups = 0;
    const port = await serve(t, (req, res) => {
        requests++;
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(playlist);
    });
    const get = await proxyClient(t, source, {
        lookup(host, options, callback) {
            lookups++;
            callback(null, [{ address: '127.0.0.1', family: 4 }]);
        },
        limiter: { acquire() { assert.fail('playlist hit acquired a slot'); } },
    });
    const target = `http://cdn.test:${port}/hls/clip.m3u8`;
    for (let index = 0; index < 2; index++) {
        const response = await get(target);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'application/vnd.apple.mpegurl');
        assert.ok((await response.text()).includes(proxied(`http://cdn.test:${port}/hls/segment.ts`)));
    }
    const extensionless = `http://cdn.test:${port}/manifest`;
    cachePlaylistText(extensionless, playlist, target);
    const hit = await get(extensionless);
    assert.equal(hit.status, 200);
    assert.ok((await hit.text()).includes(proxied(`http://cdn.test:${port}/hls/segment.ts`)));
    assert.equal(requests, 1);
    assert.equal(lookups, 1);
});

test('proxy bounds trailing-slash MP4 and extensionless redirects and sends Vary', async (t) => {
    const ranges = [];
    const port = await serve(t, (req, res) => {
        ranges.push([req.url, req.headers.range]);
        if (req.url === '/vsrc/token') {
            res.writeHead(302, { Location: '/media/token' });
            res.end();
            return;
        }
        res.writeHead(206, { 'Content-Type': 'video/mp4' });
        res.end('media');
    });
    const get = await proxyClient(t, source, {
        lookup(host, options, callback) {
            callback(null, [{ address: '127.0.0.1', family: 4 }]);
        },
    });
    for (const [path, range] of [['/vsrc/token', 'bytes=0-'], ['/movie.mp4/', 'bytes=2097152-']]) {
        const response = await get(`http://cdn.test:${port}${path}`, { Range: range });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('vary'), 'Range');
        assert.equal(await response.text(), 'media');
    }
    assert.deepEqual(ranges, [
        ['/vsrc/token', 'bytes=0-2097151'],
        ['/media/token', 'bytes=0-2097151'],
        ['/movie.mp4/', 'bytes=2097152-10485759'],
    ]);
});

test('Pornhub resolve warms master and variant playlists with redirected bases', async (t) => {
    t.after(clearPlaylistCache);
    const get = await proxyClient(t, pornhub, {
        lookup() { assert.fail('cached playlist attempted upstream lookup'); },
    });
    const fetch = global.fetch;
    const master = 'https://edge.phncdn.com/master.m3u8';
    const variant = 'https://edge.phncdn.com/hls/variant.m3u8';
    const segment = 'https://edge.phncdn.com/media/segment.ts';
    const responses = new Map([
        [master, ['#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvariant.m3u8\n', 'https://edge.phncdn.com/hls/master.m3u8']],
        [variant, [playlist, 'https://edge.phncdn.com/media/variant.m3u8']],
        [segment, [new Uint8Array([0x47]), segment]],
    ]);
    const media = [{ format: 'hls', videoUrl: master, quality: '720' }];
    const probes = [];
    t.mock.method(global, 'fetch', async (url, options) => {
        if (url.startsWith('http://127.0.0.1:')) return fetch(url, options);
        if (new URL(url).pathname === '/view_video.php') {
            return new Response(`<script>var flashvars = {"mediaDefinitions":${JSON.stringify(media)}};</script>`);
        }
        probes.push(url);
        assert.ok(responses.has(url), url);
        const [body, finalUrl] = responses.get(url);
        const response = new Response(body);
        Object.defineProperty(response, 'url', { value: finalUrl });
        return response;
    });
    const playback = await pornhub.resolvePlayback('fixture');
    assert.equal(playback.kind, 'hls');
    assert.equal(playback.url, master);
    for (const [target, child] of [[master, variant], [variant, segment]]) {
        const response = await get(target);
        assert.equal(response.status, 200);
        assert.ok((await response.text()).includes(proxied(child, pornhub.id)));
    }
    assert.deepEqual(probes, [master, variant, segment]);
});

test('Twihozon probes its top two variants in order, then probes the remaining variants concurrently', async (t) => {
    const urls = ['1920x1080', '1280x720', '640x360', '480x270', '320x180', '240x135'].map(
        (size) => `https://video.twimg.com/ext_tw_video/123/pu/vid/${size}/clip.mp4`
    );
    const pending = new Map();
    t.mock.method(global, 'fetch', async (url) => {
        if (new URL(url).pathname === '/play-123-video.html') {
            return new Response(urls.map((media) => `<source src="${media}">`).join(''));
        }
        return new Promise((resolve) => pending.set(url, resolve));
    });
    const resolvePlayback = twihozon.resolvePlayback('123');
    await nextTurn();
    assert.deepEqual([...pending.keys()], urls.slice(0, 1));
    pending.get(urls[0])(new Response(null, { status: 403 }));
    await nextTurn();
    assert.deepEqual([...pending.keys()], urls.slice(0, 2));
    pending.get(urls[1])(new Response(null, { status: 404 }));
    await nextTurn();
    assert.deepEqual([...pending.keys()], urls, 'all fallback probes start before any finishes');
    for (const url of urls.slice(3)) pending.get(url)(new Response(null, { status: 206 }));
    await nextTurn();
    pending.get(urls[2])(new Response(null, { status: 206 }));
    assert.deepEqual(await resolvePlayback, { kind: 'file', url: urls[2] });
});
