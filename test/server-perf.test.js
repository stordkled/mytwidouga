const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
const {
    proxyMedia, boundMediaRangeForRequest, isProgressiveMediaPath,
    cachePlaylistText, getCachedPlaylist, clearPlaylistCache,
} = require('../lib/proxy');
const pornhub = require('../sources/pornhub');
const twihozon = require('../sources/twihozon');

const source = { id: 'fixture', mediaHosts: ['cdn.test'] };
const vod = '#EXTM3U\n#EXTINF:4,\none.ts\n#EXTINF:4,\ntwo.ts\n#EXT-X-ENDLIST\n';
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nvariant.m3u8\n';

async function relay(url, { range, mediaSource = source, ...options } = {}) {
    const res = new EventEmitter();
    res.writeHead = (status, headers) => Object.assign(res, { status, headers, headersSent: true });
    res.flushHeaders = () => {};
    res.write = (chunk) => { res.body = (res.body || '') + chunk; return true; };
    res.end = (body) => {
        if (body) res.write(body);
        res.writableEnded = true;
        res.emit('finish');
    };
    res.destroy = () => {
        res.destroyed = true;
        res.emit('close');
    };
    const finished = Promise.race([
        once(res, 'finish'),
        once(res, 'close').then(() => { throw new Error('Relay closed before finishing'); }),
    ]);
    await proxyMedia(url, mediaSource, { headers: { range } }, res, options);
    await finished;
    return res;
}

async function upstream(t, handler) {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return `http://cdn.test:${server.address().port}`;
}

const localLookup = (_host, options, callback) => {
    if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
    else callback(null, '127.0.0.1', 4);
};
const noUpstream = (_host, _options, callback) => {
    callback(new Error('unexpected upstream lookup'));
};

test('progressive patterns and adaptive initial ranges', () => {
    for (const path of ['/v/movie.mp4', '/v/37398_720p.MP4/', '/vsrc/123', '/base/GET_FILE/abc']) {
        assert.equal(isProgressiveMediaPath(path), true, path);
    }
    for (const path of ['/v/test.mp4x', '/video', '/vsrc', '/get_files/abc', '/playlist.m3u8']) {
        assert.equal(isProgressiveMediaPath(path), false, path);
    }
    for (const range of [undefined, '', '  ', 'bytes=0-', ' BYTES=0- ']) {
        assert.equal(boundMediaRangeForRequest(range), 'bytes=0-2097151');
    }
    assert.equal(boundMediaRangeForRequest('bytes=0-99999999'), 'bytes=0-8388607');
    assert.equal(boundMediaRangeForRequest('bytes=2097152-'), 'bytes=2097152-10485759');
    assert.equal(boundMediaRangeForRequest('bytes=100-200'), 'bytes=100-200');
    assert.equal(boundMediaRangeForRequest('bytes=-64'), 'bytes=-64');
});

test('playlist cache validates entries, expires them, and caps the entry count', (t) => {
    t.after(clearPlaylistCache);
    const url = 'https://cdn.test/playlist.m3u8';
    cachePlaylistText('http://127.0.0.1/playlist.m3u8', vod);
    assert.equal(getCachedPlaylist('http://127.0.0.1/playlist.m3u8'), null);
    cachePlaylistText(url, vod, 'file:///playlist.m3u8');
    cachePlaylistText(url, vod.replace('#EXTM3U', '#EXTM3Ujunk'));
    cachePlaylistText(url, vod + 'あ'.repeat(700000));
    assert.equal(getCachedPlaylist(url), null);

    const clock = t.mock.method(Date, 'now', () => 1000);
    cachePlaylistText(url, vod);
    clock.mock.mockImplementation(() => 60999);
    assert.deepEqual(getCachedPlaylist(url), { body: vod, finalUrl: url });
    clock.mock.mockImplementation(() => 61000);
    assert.equal(getCachedPlaylist(url), null);
    for (let i = 0; i <= 200; i++) cachePlaylistText(`${url}?n=${i}`, vod);
    assert.equal(getCachedPlaylist(`${url}?n=0`), null);
    assert.ok(getCachedPlaylist(`${url}?n=1`));
    assert.ok(getCachedPlaylist(`${url}?n=200`));
});

test('playlist cache rewrites per request and skips live windows', { timeout: 5000 }, async (t) => {
    t.after(clearPlaylistCache);
    const seen = [];
    const base = await upstream(t, (req, res) => {
        seen.push(req.url);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.end(req.url === '/variant.m3u8' ? vod : `#EXTM3U\n#EXTINF:4,\nlive-${seen.length}.ts\n`);
    });
    const masterUrl = `${base}/master`;
    cachePlaylistText(masterUrl, master, `${base}/master.m3u8`);
    const headOptions = { playlistOnly: true, origin: 'https://relay.test', headSeconds: 4, lookup: localLookup };
    const cachedMaster = await relay(masterUrl, headOptions);
    assert.equal(cachedMaster.status, 200);
    assert.equal(cachedMaster.headers['Cache-Control'], 'private, max-age=60');
    assert.ok(cachedMaster.body.includes(`https://relay.test/proxy/playlist?source=fixture&url=${encodeURIComponent(`${base}/variant.m3u8`)}&head=4`));
    assert.deepEqual(seen, []);

    const variantUrl = `${base}/variant.m3u8`;
    await relay(variantUrl, { lookup: localLookup });
    assert.equal(getCachedPlaylist(variantUrl).body, vod);
    const cachedVod = await relay(variantUrl, headOptions);
    assert.equal(cachedVod.headers['Content-Type'], 'application/vnd.apple.mpegurl');
    assert.ok(cachedVod.body.includes(`https://relay.test/proxy/media?source=fixture&url=${encodeURIComponent(`${base}/one.ts`)}`));
    assert.ok(cachedVod.body.includes(`\n${base}/two.ts\n`));
    assert.deepEqual(seen, ['/variant.m3u8']);

    const liveUrl = `${base}/live.m3u8`;
    const first = await relay(liveUrl, headOptions);
    const second = await relay(liveUrl, headOptions);
    assert.equal(first.headers['Cache-Control'], 'no-store');
    assert.ok(first.body.includes(`\n${base}/live-2.ts\n`));
    assert.ok(second.body.includes(`\n${base}/live-3.ts\n`));
    assert.equal(getCachedPlaylist(liveUrl), null);
    assert.deepEqual(seen, ['/variant.m3u8', '/live.m3u8', '/live.m3u8']);

    cachePlaylistText(liveUrl, vod, 'https://other-cdn.test/vod.m3u8');
    const disallowed = await relay(liveUrl, headOptions);
    assert.ok(disallowed.body.includes(`\n${base}/live-4.ts\n`));
});

test('relay bounds trailing-slash MP4 and extensionless redirect hops', { timeout: 5000 }, async (t) => {
    const seen = [];
    const base = await upstream(t, (req, res) => {
        seen.push([req.url, req.headers.range]);
        if (req.url === '/vsrc/123') {
            res.writeHead(302, { Location: '/opaque' });
            return res.end();
        }
        res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-0/9000000', 'Content-Length': '1' });
        res.end('x');
    });
    for (const [path, range] of [['/video.mp4/', undefined], ['/vsrc/123', 'bytes=0-']]) {
        const response = await relay(base + path, { range, lookup: localLookup });
        assert.equal(response.status, 206);
        assert.equal(response.headers.Vary, 'Range');
        assert.match(response.headers['Access-Control-Expose-Headers'], /Content-Range/);
        assert.equal(response.body, 'x');
    }
    assert.deepEqual(seen, ['/video.mp4/', '/vsrc/123', '/opaque'].map((path) => [path, 'bytes=0-2097151']));
});

test('Pornhub playback probe warms master and variant for the relay', { timeout: 5000 }, async (t) => {
    t.after(clearPlaylistCache);
    const url = 'https://ev-h.phncdn.com/hls/master.m3u8';
    const redirected = 'https://edge.phncdn.com/redirected/master.m3u8';
    const variant = new URL('variant.m3u8', redirected).href;
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (input) => {
        const request = String(input);
        if (request.includes('view_video.php')) {
            const definitions = [{ format: 'hls', quality: '720', videoUrl: url }];
            return new Response(`<script>var flashvars = {"mediaDefinitions":${JSON.stringify(definitions)}};</script>`);
        }
        calls.push(request);
        if (request === url) return Object.defineProperty(new Response(master), 'url', { value: redirected });
        if (request === variant) return new Response(vod);
        return new Response(new Uint8Array([0x47]), { status: 206 });
    });
    const playback = await pornhub.resolvePlayback('abc123');
    assert.equal(playback.url, url);
    assert.deepEqual(calls, [url, variant, new URL('one.ts', variant).href]);
    const options = { mediaSource: pornhub, lookup: noUpstream };
    const masterResult = await relay(url, options);
    const variantResult = await relay(variant, options);
    assert.equal(masterResult.status, 200);
    assert.ok(masterResult.body.includes(`/proxy/media?source=pornhub&url=${encodeURIComponent(variant)}`));
    assert.equal(variantResult.status, 200);
    assert.ok(variantResult.body.includes(encodeURIComponent(new URL('one.ts', variant).href)));
});

test('Twihozon stages the first two probes and selects parallel fallbacks in candidate order', { timeout: 5000 }, async (t) => {
    const variants = Array.from({ length: 4 }, (_, i) => `https://video.twimg.com/video-${i}.mp4`);
    const started = [];
    const pending = new Map();
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url).includes('play-')) return new Response(variants.map((v) => `<source src="${v}">`).join(''));
        assert.equal(init.headers.Range, 'bytes=0-0');
        started.push(url);
        return new Promise((resolve) => pending.set(url, resolve));
    });
    const settle = (index, status) => pending.get(variants[index])(new Response(null, { status }));
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const playback = twihozon.resolvePlayback('987');
    await turn();
    assert.deepEqual(started, variants.slice(0, 1));
    settle(0, 403);
    await turn();
    assert.deepEqual(started, variants.slice(0, 2));
    settle(1, 404);
    await turn();
    assert.deepEqual(started, variants);
    settle(3, 206);
    settle(2, 206);
    assert.deepEqual(await playback, { kind: 'file', url: variants[2] });
});
