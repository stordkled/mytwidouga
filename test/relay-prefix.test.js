// Ahead-card prefixes through the relay (/proxy/media?...&prefix=1) use
// their own pool: they never take or wait for one of the viewer's stream
// slots, never queue, and are always one bounded Range read.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Logic = require('../src/feed-logic');
const Pre = require('../src/direct-prebuffer');
const {
    proxyMedia, createStreamLimiter, PREFIX_MAX_BYTES, boundPrefixRange, prefixSlice, playlistCacheable,
} = require('../lib/proxy');

function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    if (options && options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
    else callback(null, '127.0.0.1', 4);
}

const SOURCE = { id: 'test', mediaHosts: ['cdn.test'], mediaReferer: 'https://site.test/' };

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function shutdown(server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
}

async function startPair(t, upstreamHandler, proxyOptions) {
    const upstream = http.createServer(upstreamHandler);
    const upstreamPort = await listen(upstream);
    const app = http.createServer((req, res) => {
        const params = new URL(req.url, 'http://app.local').searchParams;
        proxyMedia(params.get('url'), SOURCE, req, res, {
            lookup,
            prefix: params.get('prefix') === '1',
            // As server.js: X-Preload: 1 marks an HLS warm-up segment.
            warm: req.headers['x-preload'] === '1',
            ...proxyOptions,
        });
    });
    const appPort = await listen(app);
    t.after(async () => {
        await shutdown(app);
        await shutdown(upstream);
    });
    const get = (path, { prefix = true, range, warm = false } = {}) => new Promise((resolve, reject) => {
        const target = encodeURIComponent(`http://cdn.test:${upstreamPort}${path}`);
        const headers = range ? { Range: range } : {};
        if (warm) headers['X-Preload'] = '1';
        const req = http.get({
            host: '127.0.0.1',
            port: appPort,
            path: `/proxy/media?source=test&url=${target}${prefix ? '&prefix=1' : ''}`,
            headers,
            agent: false,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            res.on('error', reject);
        });
        req.on('error', reject);
    });
    return { get, origin: `http://127.0.0.1:${appPort}`, upstreamPort };
}

function rangedUpstream(seen) {
    return (req, res) => {
        seen.push(req.headers.range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        const end = match ? Math.min(Number(match[2]), 1999) : 1999;
        const start = match ? Number(match[1]) : 0;
        res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/90000000`,
        });
        res.end(Buffer.alloc(end - start + 1));
    };
}

test('a prefix is served while every stream slot of the viewer is taken, and takes none of them', async (t) => {
    const limiter = createStreamLimiter({ max: 1, perClient: 1 });
    const prefixLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    const held = await limiter.acquire('127.0.0.1');
    assert.equal(typeof held, 'function', 'the playing video holds the only slot');
    const seen = [];
    const { get } = await startPair(t, rangedUpstream(seen), { limiter, prefixLimiter, queueMs: 50 });
    const res = await get('/v/a.mp4', { range: 'bytes=0-999' });
    assert.equal(res.status, 206);
    assert.equal(res.body.length, 1000);
    assert.equal(res.headers['access-control-allow-origin'], '*');
    assert.match(res.headers['access-control-expose-headers'], /Content-Range/);
    assert.deepEqual(seen, ['bytes=0-999']);
    assert.equal(limiter.status().active, 1, 'the stream limiter is untouched');
    assert.equal(limiter.status().waiting, 0, 'nothing queued behind the playing video');
    assert.equal(prefixLimiter.status().active, 0, 'the prefix slot is given back');
    // A normal relay request from the same viewer still waits for the slot.
    const normal = await get('/v/a.mp4', { prefix: false, range: 'bytes=0-999' });
    assert.equal(normal.status, 429);
    held();
});

test('a prefix Range is bounded, and a CDN that ignores Range is refused', async (t) => {
    const seen = [];
    let ignoreRange = false;
    const prefixLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    const { get } = await startPair(t, (req, res) => {
        if (!ignoreRange) {
            rangedUpstream(seen)(req, res);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '5000' });
        res.end(Buffer.alloc(5000));
    }, { prefixLimiter });
    await get('/v/b.mp4', { range: 'bytes=0-' });
    await get('/v/b.mp4', { range: `bytes=0-${PREFIX_MAX_BYTES * 4}` });
    assert.deepEqual(seen, [`bytes=0-${PREFIX_MAX_BYTES - 1}`, `bytes=0-${PREFIX_MAX_BYTES - 1}`]);
    ignoreRange = true;
    const refused = await get('/v/b.mp4', { range: 'bytes=0-999' });
    assert.equal(refused.status, 416);
    assert.equal(prefixLimiter.status().active, 0);
});

test('a second prefix from the same viewer gets 429 at once instead of queuing', async (t) => {
    const prefixLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    let release;
    const { get } = await startPair(t, (req, res) => {
        if (req.url.includes('hold')) {
            res.writeHead(206, {
                'Content-Type': 'video/mp4',
                'Content-Length': '1000',
                'Content-Range': 'bytes 0-999/90000000',
            });
            res.write(Buffer.alloc(10));
            release = () => res.end(Buffer.alloc(990));
            return;
        }
        rangedUpstream([])(req, res);
    }, { prefixLimiter, queueMs: 5000 });
    const first = get('/v/hold.mp4', { range: 'bytes=0-999' });
    const started = Date.now();
    while (prefixLimiter.status().active === 0) {
        if (Date.now() - started > 3000) throw new Error('first prefix never started');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const at = Date.now();
    const second = await get('/v/c.mp4', { range: 'bytes=0-999' });
    assert.equal(second.status, 429);
    assert.ok(Date.now() - at < 2000, 'no queue wait');
    assert.equal(prefixLimiter.status().waiting, 0);
    release();
    assert.equal((await first).status, 206);
});

test('HLS warm-up segments (X-Preload) never take a stream slot: the playing video\'s Range goes upstream at once', async (t) => {
    const limiter = createStreamLimiter({ max: 3, perClient: 2 });
    const warmLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    const seen = [];
    const releases = [];
    const { get } = await startPair(t, (req, res) => {
        seen.push(req.url);
        if (req.url.includes('seg')) {
            // A warm-up segment the CDN is slow to finish.
            res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '1000' });
            res.write(Buffer.alloc(10));
            releases.push(() => res.end(Buffer.alloc(990)));
            return;
        }
        rangedUpstream([])(req, res);
    }, { limiter, warmLimiter, queueMs: 5000 });
    const first = get('/v/seg0.ts', { prefix: false, warm: true });
    const started = Date.now();
    while (warmLimiter.status().active === 0) {
        if (Date.now() - started > 3000) throw new Error('warm-up never started');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // A second warm-up from the same viewer: 429 at once, no queue.
    const second = await get('/v/seg1.ts', { prefix: false, warm: true });
    assert.equal(second.status, 429);
    assert.equal(limiter.status().active, 0, 'no stream slot taken by warm-ups');
    // The playing video's own Range request is relayed right away.
    const at = Date.now();
    const current = await get('/v/current.mp4', { prefix: false, range: 'bytes=0-999' });
    assert.equal(current.status, 206);
    assert.ok(Date.now() - at < 2000, 'not queued behind a warm-up');
    assert.equal(limiter.status().waiting, 0);
    assert.ok(seen.some((url) => url.includes('current.mp4')));
    releases.forEach((release) => release());
    const done = await first;
    assert.equal(done.status, 200);
    assert.equal(done.body.length, 1000);
    assert.equal(warmLimiter.status().active, 0, 'the warm-up slot is given back');
});

test('a warm-up body larger than the prefix bound is cut off', async (t) => {
    const warmLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    const { get } = await startPair(t, (req, res) => {
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(Buffer.alloc(5000));
    }, { warmLimiter, prefixMaxBytes: 1000 });
    const res = await get('/v/huge.ts', { prefix: false, warm: true }).catch((err) => ({ error: err }));
    assert.ok(res.error || res.body.length <= 1000, 'never more than the bound reaches the viewer');
    const started = Date.now();
    while (warmLimiter.status().active !== 0) {
        if (Date.now() - started > 3000) throw new Error('warm-up slot never released');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
});

test('five relay-only HLS cards warm their playback URLs while the stream pool is full', async (t) => {
    const limiter = createStreamLimiter({ max: 1, perClient: 1 });
    const warmLimiter = createStreamLimiter({ max: 1, perClient: 1 });
    const release = await limiter.acquire('playing', 0);
    t.after(release);
    const { origin, upstreamPort } = await startPair(t, (req, res) => {
        if (req.url.endsWith('/master')) {
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8\n');
        } else if (req.url.endsWith('/low.m3u8')) {
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.end('#EXTM3U\n#EXTINF:5,\ns0.ts\n#EXTINF:5,\ns1.ts\n#EXTINF:5,\ns2.ts\n#EXT-X-ENDLIST\n');
        } else {
            res.setHeader('Content-Type', 'video/mp2t');
            res.end(Buffer.alloc(1000));
        }
    }, { limiter, warmLimiter, queueMs: 0 });
    const base = `http://cdn.test:${upstreamPort}`;
    const relayUrl = (path) => Logic.relayUrl(origin, 'media', SOURCE.id, `${base}${path}`);
    const calls = [];
    const session = Pre.createSession({
        fetch: async (url, init) => {
            calls.push([url, init.headers?.[Pre.PRELOAD_HEADER]]);
            const response = await fetch(url, init);
            assert.match(response.headers.get('cache-control') || '', /private, max-age=/);
            return response;
        },
    });
    t.after(() => session.cancelAll());
    await session.sync({
        decision: {
            capSeconds: 10,
            concurrency: 2,
            actions: Array.from({ length: 5 }, (_, n) => ({ index: n + 1, action: 'cap' })),
        },
        describe: (index) => ({
            ...Logic.preloadTarget({
                mode: 'proxy', playback: { kind: 'hls', url: `${base}/v${index}/master` },
                sourceId: SOURCE.id, hls: true, needsProxy: true, origin,
            }),
            startSec: 5, nativeHls: index % 2 === 0, eligible: true,
        }),
        mediaAt: () => null,
        currentIndex: 0,
    });
    const expected = [];
    for (let index = 1; index <= 5; index += 1) {
        const slot = session.get(index);
        assert.equal(slot.warmed, true, `video ${index} has its opening segments`);
        assert.equal(slot.url, relayUrl(`/v${index}/master`));
        assert.equal(slot.playUrl, '', 'native playback uses the same full relay playlist');
        for (const path of ['master', 'low.m3u8', 's0.ts', 's1.ts']) {
            expected.push([relayUrl(`/v${index}/${path}`), '1']);
        }
    }
    assert.deepEqual(calls, expected);
    assert.equal(limiter.status().active, 1);
    assert.equal(warmLimiter.status().active, 0);
});

test('prefix Range forms: only bytes=S- / bytes=S-E, bounded; suffix and multi-range are refused', () => {
    assert.deepEqual(boundPrefixRange('', 1024), { start: 0, end: 1023, header: 'bytes=0-1023' });
    assert.deepEqual(boundPrefixRange('bytes=0-', 1024), { start: 0, end: 1023, header: 'bytes=0-1023' });
    assert.deepEqual(boundPrefixRange('bytes=0-99999', 1024), { start: 0, end: 1023, header: 'bytes=0-1023' });
    assert.deepEqual(boundPrefixRange('bytes=10-20', 1024), { start: 10, end: 20, header: 'bytes=10-20' });
    assert.equal(boundPrefixRange('bytes=-1024', 1024), null);
    assert.equal(boundPrefixRange('bytes=0-10,20-30', 1024), null);
    assert.equal(boundPrefixRange('bytes=20-10', 1024), null);
    assert.equal(boundPrefixRange('items=0-10', 1024), null);
    const range = boundPrefixRange('bytes=0-1023', 1024);
    assert.deepEqual(prefixSlice(range, 'bytes 0-32767/90000'), { length: 1024, contentRange: 'bytes 0-1023/90000' });
    assert.deepEqual(prefixSlice(range, 'bytes 0-499/500'), { length: 500, contentRange: 'bytes 0-499/500' });
    assert.equal(prefixSlice(range, 'bytes 100-1123/90000'), null, 'another slice');
    assert.equal(prefixSlice(range, ''), null, 'no Content-Range');
});

test('a prefix forwards only the requested bytes even when the CDN sends more, and frees its slot', async (t) => {
    const prefixLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    const seen = [];
    const { get } = await startPair(t, (req, res) => {
        seen.push(req.headers.range);
        // Ignores the Range end: 32 KiB for a 1 KiB request, then holds
        // the connection open.
        res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Length': String(32 * 1024),
            'Content-Range': `bytes 0-${32 * 1024 - 1}/90000000`,
        });
        res.write(Buffer.alloc(32 * 1024, 7));
    }, { prefixLimiter });
    const first = await get('/v/big.mp4', { range: 'bytes=0-1023' });
    assert.equal(first.status, 206);
    assert.equal(first.body.length, 1024);
    assert.equal(first.headers['content-length'], '1024');
    assert.equal(first.headers['content-range'], 'bytes 0-1023/90000000');
    assert.equal(prefixLimiter.status().active, 0, 'slot freed when the slice is out');
    // The next card's prefix right after it is not refused (no 429).
    const second = await get('/v/big2.mp4', { range: 'bytes=0-1023' });
    assert.equal(second.status, 206);
    assert.equal(second.body.length, 1024);
    // Suffix / multi-range never reach the CDN.
    const suffix = await get('/v/big.mp4', { range: 'bytes=-1024' });
    assert.equal(suffix.status, 416);
    const multi = await get('/v/big.mp4', { range: 'bytes=0-10,20-30' });
    assert.equal(multi.status, 416);
    assert.deepEqual(seen, ['bytes=0-1023', 'bytes=0-1023']);
    assert.equal(prefixLimiter.status().active, 0);
});

test('a prefix answered with another slice is refused', async (t) => {
    const prefixLimiter = createStreamLimiter({ max: 3, perClient: 1 });
    const { get } = await startPair(t, (req, res) => {
        res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': '1000', 'Content-Range': 'bytes 5000-5999/90000000' });
        res.end(Buffer.alloc(1000));
    }, { prefixLimiter });
    const res = await get('/v/x.mp4', { range: 'bytes=0-999' });
    assert.equal(res.status, 416);
    assert.equal(prefixLimiter.status().active, 0);
});

test('a VOD or master playlist is briefly cacheable for the preload; a live window is not', async (t) => {
    assert.equal(playlistCacheable('#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n'), true);
    assert.equal(playlistCacheable('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\na.ts\n'), true);
    assert.equal(playlistCacheable('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n'), true);
    assert.equal(playlistCacheable('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:4,\na.ts\n'), false);
    let live = false;
    const { get } = await startPair(t, (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(`#EXTM3U\n#EXTINF:4,\na.ts\n${live ? '' : '#EXT-X-ENDLIST\n'}`);
    }, { playlistOnly: true });
    const vod = await get('/v/index.m3u8', { prefix: false });
    assert.equal(vod.status, 200);
    assert.equal(vod.headers['cache-control'], 'private, max-age=60');
    live = true;
    const liveRes = await get('/v/index.m3u8', { prefix: false });
    assert.equal(liveRes.headers['cache-control'], 'no-store');
});
