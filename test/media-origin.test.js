// The video relay can live on a separate, DNS-only media host (MEDIA_ORIGIN)
// so the page's CDN proxy never carries video bytes. Off by default.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { parseMediaOrigin, mediaOriginFor } = require('../lib/media-origin');
const { rewritePlaylist } = require('../lib/proxy');
const { embedPlayerHtml } = require('../lib/pornhub-embed');

const ROOT = path.join(__dirname, '..');

test('MEDIA_ORIGIN accepts only a bare https origin (or localhost http)', () => {
    assert.equal(parseMediaOrigin('https://media.twishorts.stream'), 'https://media.twishorts.stream');
    assert.equal(parseMediaOrigin(' https://media.twishorts.stream/ '), 'https://media.twishorts.stream');
    assert.equal(parseMediaOrigin('http://localhost:3000'), 'http://localhost:3000');
    for (const bad of ['', undefined, 'nope', 'http://media.twishorts.stream', 'https://m.example/path',
        'https://m.example/?q=1', 'https://u:p@m.example', 'javascript:alert(1)', 'ftp://m.example']) {
        assert.equal(parseMediaOrigin(bad), '', String(bad));
    }
});

test('a shared login keeps the relay on the page origin', () => {
    const env = { MEDIA_ORIGIN: 'https://media.example' };
    assert.equal(mediaOriginFor(env, { accessEnabled: false }), 'https://media.example');
    assert.equal(mediaOriginFor(env, { accessEnabled: true }), '');
    assert.equal(mediaOriginFor({}, { accessEnabled: false }), '');
});

test('playlists rewritten with the media origin point every segment at the media host', () => {
    const body = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="key.key"', 'seg-1.ts'].join('\n');
    const out = rewritePlaylist(body, 'https://cdn.example/hls/index.m3u8', 'pornhub', {
        segmentMode: 'proxy',
        origin: 'https://media.example',
    });
    assert.match(out, /URI="https:\/\/media\.example\/proxy\/media\?source=pornhub&url=[^"]+key\.key"/);
    assert.match(out, /^https:\/\/media\.example\/proxy\/media\?source=pornhub&url=[^\n]+seg-1\.ts$/m);
});

test('a head playlist relays only its opening ~10 s of segments through the media origin', () => {
    const relay = (name) => `https://media.example/proxy/media?source=twivideo&url=${encodeURIComponent(`https://cdn.example/hls/${name}`)}`;
    const body = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:4,', 's0.m4s', '#EXTINF:4,', 's1.m4s', '#EXTINF:4,', 's2.m4s', '#EXTINF:4,', 's3.m4s', '#EXT-X-ENDLIST'].join('\n');
    const out = rewritePlaylist(body, 'https://cdn.example/hls/index.m3u8', 'twivideo', {
        segmentMode: 'direct', origin: 'https://media.example', headSeconds: 10,
    }).split('\n');
    assert.equal(out[2], `#EXT-X-MAP:URI="${relay('init.mp4')}"`, 'the init segment comes first');
    // Segments starting at 0, 4 and 8 s cover the first 10 s; 12 s stays direct.
    assert.equal(out[4], relay('s0.m4s'));
    assert.equal(out[6], relay('s1.m4s'));
    assert.equal(out[8], relay('s2.m4s'));
    assert.equal(out[10], 'https://cdn.example/hls/s3.m4s');
    // Without headSeconds the playlist is unchanged: every segment direct.
    const plain = rewritePlaylist(body, 'https://cdn.example/hls/index.m3u8', 'twivideo', { segmentMode: 'direct', origin: 'https://media.example' });
    assert.doesNotMatch(plain, /proxy\/media/);
    // A master playlist passes head on to its variants.
    const master = rewritePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8', 'https://cdn.example/hls/master.m3u8', 'twivideo', {
        segmentMode: 'direct', origin: 'https://media.example', headSeconds: 10,
    });
    assert.match(master, /\/proxy\/playlist\?source=twivideo&url=[^\n]+low%2Findex\.m3u8&head=10$/m);
    // Capped, and meaningless in full-proxy mode (everything relays anyway).
    const huge = rewritePlaylist(['#EXTM3U', ...Array.from({ length: 20 }, (_, i) => `#EXTINF:4,\ns${i}.ts`)].join('\n'),
        'https://cdn.example/hls/index.m3u8', 'twivideo', { segmentMode: 'direct', origin: 'https://media.example', headSeconds: 9999 });
    assert.equal((huge.match(/proxy\/media/g) || []).length, 8, '30 s at most');
    const proxied = rewritePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8', 'https://cdn.example/hls/master.m3u8', 'twivideo', {
        segmentMode: 'proxy', origin: 'https://media.example', headSeconds: 10,
    });
    assert.doesNotMatch(proxied, /head=/);
});

test('server.js honours head= only on /proxy/playlist and only while the relay is on', () => {
    const fs = require('fs');
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(server, /headSeconds: playlistOnly && mirrors\.settings\(\)\.fullProxyEnabled\n\s+\? Number\(url\.searchParams\.get\('head'\)\) \|\| 0\n\s+: 0,/);
    const proxy = fs.readFileSync(path.join(ROOT, 'lib', 'proxy.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(proxy, /headSeconds: options\.playlistOnly && playlistCacheable\(body\) \? options\.headSeconds : 0,/,
        'a live window is never given a relayed head');
});

test('the Pornhub embed player relays through the media origin when one is set', () => {
    const playback = { kind: 'file', url: 'https://ev.phncdn.com/v.mp4' };
    assert.match(embedPlayerHtml(playback, 0, { mediaOrigin: 'https://media.example' }),
        /"url":"https:\/\/media\.example\/proxy\/media\?source=pornhub&url=/);
    assert.match(embedPlayerHtml(playback, 0), /"url":"\/proxy\/media\?source=pornhub&url=/);
    // Relay off: the CDN URL is used as is, never the media host.
    assert.doesNotMatch(embedPlayerHtml(playback, 0, { fullProxyEnabled: false, mediaOrigin: 'https://media.example' }),
        /media\.example/);
});

function startServer(env) {
    return new Promise((resolve, reject) => {
        const port = 30000 + Math.floor(Math.random() * 20000);
        const child = spawn(process.execPath, ['server.js'], {
            cwd: ROOT,
            env: { PATH: process.env.PATH, PORT: String(port), TRUST_PROXY: '1', ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        const timer = setTimeout(() => { child.kill(); reject(new Error(`server did not start: ${out}`)); }, 10000);
        const onData = (chunk) => {
            out += chunk;
            if (out.includes('Local:')) { clearTimeout(timer); resolve({ child, port }); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out}`)); });
    });
}

function request(port, { method = 'GET', path: p = '/', host } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ port, method, path: p, headers: host ? { Host: host } : {} }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('server with MEDIA_ORIGIN', () => {
    let server;
    before(async () => { server = await startServer({ MEDIA_ORIGIN: 'https://media.example' }); });
    after(() => { if (server) { server.child.removeAllListeners('exit'); server.child.kill(); } });

    test('/api/sources hands the media origin to the page', async () => {
        const res = await request(server.port, { path: '/api/sources' });
        assert.equal(res.status, 200);
        assert.equal(JSON.parse(res.body).playback.mediaOrigin, 'https://media.example');
    });

    test('the page host sends relay requests to the media host with 307', async () => {
        const target = '/proxy/media?source=85po&url=https%3A%2F%2Fcdn.example%2Fv.mp4';
        const res = await request(server.port, { path: target, host: 'twishorts.example' });
        assert.equal(res.status, 307);
        assert.equal(res.headers.location, `https://media.example${target}`);
        // A prefix preload keeps its marker across the redirect.
        const prefix = await request(server.port, { path: `${target}&prefix=1`, host: 'twishorts.example' });
        assert.equal(prefix.status, 307);
        assert.equal(prefix.headers.location, `https://media.example${target}&prefix=1`);
        const playlist = await request(server.port, { path: '/proxy/playlist?source=85po&url=x', host: 'twishorts.example' });
        assert.equal(playlist.status, 307);
        assert.match(playlist.headers.location, /^https:\/\/media\.example\/proxy\/playlist\?/);
    });

    test('the media host relays itself (no redirect loop)', async () => {
        const res = await request(server.port, { path: '/proxy/media?source=85po', host: 'media.example' });
        assert.equal(res.status, 400);
        assert.equal(res.headers.location, undefined);
    });

    test('a cross-origin preflight is answered without relaying', async () => {
        const res = await request(server.port, { method: 'OPTIONS', path: '/proxy/media?source=85po&url=x', host: 'media.example' });
        assert.equal(res.status, 204);
        assert.equal(res.headers['access-control-allow-origin'], '*');
        assert.match(res.headers['access-control-allow-headers'], /Range/);
        // The HLS warm-up mark on relay head segments.
        assert.match(res.headers['access-control-allow-headers'], /X-Preload/);
        assert.match(res.headers['access-control-expose-headers'], /Content-Range/);
        assert.match(res.headers['access-control-allow-methods'], /GET/);
    });

    test('ahead-card preloads can read relay answers cross-origin, failures included', async () => {
        // fetch() from the page to the media host must see the status of a
        // refused request so the preload skips quietly instead of retrying.
        const res = await request(server.port, { path: '/proxy/media?source=85po', host: 'media.example' });
        assert.equal(res.status, 400);
        assert.equal(res.headers['access-control-allow-origin'], '*');
        const playlist = await request(server.port, { path: '/proxy/playlist?source=85po', host: 'media.example' });
        assert.equal(playlist.headers['access-control-allow-origin'], '*');
    });
});

test('ahead-card preloads use the player\'s relay URL builder on the media origin', () => {
    const Logic = require('../src/feed-logic');
    const origin = Logic.relayOriginFrom({ mediaOrigin: 'https://media.twishorts.stream' });
    const target = Logic.preloadTarget({
        mode: 'proxy',
        playback: { kind: 'file', url: 'https://cdn.example/v.mp4' },
        sourceId: 'tokyomotion',
        origin,
        maxProxyStreams: 3,
        maxProxyStreamsPerClient: 3,
    });
    assert.match(target.url, /^https:\/\/media\.twishorts\.stream\/proxy\/media\?source=tokyomotion&url=/);
    // The preload asks the media origin directly, marked as a prefix so the
    // relay serves it from its own pool (never a playback stream slot).
    assert.equal(target.fetchUrl, `${target.url}&prefix=1`);
    assert.match(target.fetchUrl, /^https:\/\/media\.twishorts\.stream\/proxy\/media\?/);
    assert.equal(Logic.relayUrl('', 'media', 'x', 'https://cdn.example/v.mp4').startsWith('/proxy/media?'), true, 'no MEDIA_ORIGIN: same origin, as before');
});

describe('server without MEDIA_ORIGIN (default)', () => {
    let server;
    before(async () => { server = await startServer({}); });
    after(() => { if (server) { server.child.removeAllListeners('exit'); server.child.kill(); } });

    test('relay stays on the page origin', async () => {
        const sourcesRes = await request(server.port, { path: '/api/sources' });
        assert.equal(JSON.parse(sourcesRes.body).playback.mediaOrigin, '');
        // Ahead-card relay preloads check the per-viewer relay limit.
        assert.ok(JSON.parse(sourcesRes.body).playback.maxProxyStreamsPerClient >= 1);
        const res = await request(server.port, { path: '/proxy/media?source=85po', host: 'twishorts.example' });
        assert.equal(res.status, 400);
        assert.equal(res.headers.location, undefined);
    });
});
