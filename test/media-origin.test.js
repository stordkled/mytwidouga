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
        assert.match(res.headers['access-control-expose-headers'], /Content-Range/);
    });
});

describe('server without MEDIA_ORIGIN (default)', () => {
    let server;
    before(async () => { server = await startServer({}); });
    after(() => { if (server) { server.child.removeAllListeners('exit'); server.child.kill(); } });

    test('relay stays on the page origin', async () => {
        const sourcesRes = await request(server.port, { path: '/api/sources' });
        assert.equal(JSON.parse(sourcesRes.body).playback.mediaOrigin, '');
        const res = await request(server.port, { path: '/proxy/media?source=85po', host: 'twishorts.example' });
        assert.equal(res.status, 400);
        assert.equal(res.headers.location, undefined);
    });
});
