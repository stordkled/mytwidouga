const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const seo = require('../lib/seo');
const pages = require('../lib/pages');

const ROOT = path.join(__dirname, '..');

function video(sourceId, id, title) {
    return {
        sourceId,
        id,
        title: title || id,
        thumbUrl: `https://cdn.example/${id}.jpg`,
        pageUrl: `https://example.com/${id}`,
        playback: { kind: 'resolve', url: null },
    };
}

test('robots.txt allows the public site and points at the sitemap', () => {
    assert.match(seo.ROBOTS_TXT, /User-agent: \*/);
    assert.match(seo.ROBOTS_TXT, /Allow: \//);
    assert.match(seo.ROBOTS_TXT, /Disallow: \/api\//);
    assert.match(seo.ROBOTS_TXT, /Disallow: \/proxy\//);
    assert.match(seo.ROBOTS_TXT, /Disallow: \/embed\//);
    assert.match(seo.ROBOTS_TXT, /Sitemap: https:\/\/twishorts\.stream\/sitemap\.xml/);
    assert.doesNotMatch(seo.ROBOTS_TXT, /Disallow: \/$/);
});

test('sitemap lists only real public pages and capped video urls', () => {
    const many = [];
    for (let i = 0; i < 60; i += 1) many.push(video('pornhub', `ph${i}`));
    const urls = seo.videoEntries([
        many,
        [video('85po', '101'), video('pornhub', 'ph0'), video('nope!', '1'), video('85po', '')],
    ]);
    assert.equal(urls.length, seo.SITEMAP_URL_CAP);
    assert.equal(urls[0].loc, 'https://twishorts.stream/v/pornhub/ph0');
    assert.equal(urls.filter((item) => item.loc.endsWith('/ph0')).length, 1);
    assert.equal(urls.some((item) => item.loc.includes('nope')), false);
    const xml = seo.sitemapXml(seo.publicPages().concat(urls.slice(0, 1)));
    assert.match(xml, /<loc>https:\/\/twishorts\.stream\/<\/loc>/);
    assert.match(xml, /<loc>https:\/\/twishorts\.stream\/legal<\/loc>/);
    assert.match(xml, /<loc>https:\/\/twishorts\.stream\/contact<\/loc>/);
    assert.match(xml, /<loc>https:\/\/twishorts\.stream\/v\/pornhub\/ph0<\/loc>/);
    assert.doesNotMatch(xml, /terms|privacy/);
    assert.doesNotThrow(() => {
        // Well-formed enough for a sitemap: one urlset, balanced url tags.
        assert.equal((xml.match(/<url>/g) || []).length, (xml.match(/<\/url>/g) || []).length);
    });
});

test('a video page is indexable HTML and an unknown id is not a path', () => {
    assert.deepEqual(seo.parseVideoPath('/v/pornhub/ph%2Fbad'), null);
    assert.deepEqual(seo.parseVideoPath('/v/pornhub'), null);
    assert.deepEqual(seo.parseVideoPath('/v/Pornhub/abc'), null);
    assert.deepEqual(seo.parseVideoPath('/v/pornhub/ph123'), { sourceId: 'pornhub', videoId: 'ph123' });
    const shell = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const html = seo.videoDocument(shell, { id: '85po', name: '85po' }, {
        id: '55',
        title: 'サンプル<title>',
        thumbUrl: 'https://cdn.example/55.jpg',
        playback: { kind: 'resolve', url: null },
    });
    assert.match(html, /<title>サンプル&lt;title&gt;｜TWIVIDEO Shorts<\/title>/);
    assert.match(html, /<meta name="description" content="TWIVIDEO Shortsで視聴: サンプル&lt;title&gt;"/);
    assert.match(html, /<link rel="canonical" href="https:\/\/twishorts\.stream\/v\/85po\/55"/);
    assert.match(html, /<meta property="og:type" content="video\.other"/);
    assert.match(html, /<meta property="og:title" content="サンプル&lt;title&gt;｜TWIVIDEO Shorts"/);
    assert.match(html, /<meta property="og:url" content="https:\/\/twishorts\.stream\/v\/85po\/55"/);
    assert.match(html, /<meta property="og:image" content="https:\/\/cdn\.example\/55\.jpg"/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image"/);
    assert.match(html, /<meta name="twitter:image" content="https:\/\/cdn\.example\/55\.jpg"/);
    assert.match(html, /<meta name="rating" content="adult"/);
    assert.match(html, /<meta name="robots" content="index, follow/);
    assert.doesNotMatch(html, /noindex/);
    assert.match(html, /G-11RVCML8E3/);
    assert.match(html, /id="shorts-open"/);
    assert.match(html, /"source":"85po"/);
    assert.match(html, /"id":"55"/);
    const missing = seo.notFoundPage();
    assert.match(missing, /noindex/);
    assert.match(missing, /ページが見つかりません/);
});

test('public pages stay indexable in Japanese and keep the analytics tag', () => {
    for (const html of [pages.legalPage(), pages.contactPage(), fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')]) {
        assert.match(html, /<meta name="rating" content="adult"/);
        assert.match(html, /<meta name="robots" content="index, follow/);
        assert.doesNotMatch(html, /noindex/);
        assert.match(html, /<link rel="canonical" href="https:\/\/twishorts\.stream\//);
        assert.match(html, /property="og:title"/);
        assert.match(html, /property="og:description"/);
        assert.match(html, /property="og:url"/);
        assert.match(html, /property="og:image"/);
        assert.match(html, /name="twitter:card" content="summary_large_image"/);
        assert.match(html, /G-11RVCML8E3/);
    }
    assert.match(pages.legalPage(), /<title>2257とDMCA｜TWIVIDEO Shorts<\/title>/);
    assert.match(pages.contactPage(), /<title>お問い合わせ｜TWIVIDEO Shorts<\/title>/);
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
    assert.match(main, /\/v\/\$\{encodeURIComponent\(sourceOf\(video\)\)\}\/\$\{encodeURIComponent\(video\.id\)\}/);
    assert.match(main, /shorts-open/);
});

test('watch-page cards keep the title and thumbnail and reject a removed page', () => {
    const pornhub = require('../sources/pornhub');
    const po = require('../sources/85po');
    const ph = pornhub.shareCard(
        '<meta property="og:image" content="https://cdn.example/a.jpg"><meta property="og:title" content="Hello - Pornhub.com"><body>viewkey=phabc</body>',
        'phabc',
        'https://www.pornhub.com/view_video.php?viewkey=phabc',
        'https://www.pornhub.com/'
    );
    assert.equal(ph.title, 'Hello');
    assert.equal(ph.thumbUrl, 'https://cdn.example/a.jpg');
    assert.equal(ph.playback.kind, 'resolve');
    assert.equal(pornhub.shareCard('<title>Video has been removed</title>phabc', 'phabc', 'https://x', 'https://x/'), null);
    const card = po.shareCard(
        '<meta property="og:title" content="サンプル | 85po"><meta property="og:image" content="https://cdn.example/1.jpg"><a href="/ja/v/55.html">',
        '55',
        'https://www.85po.net/ja/v/55.html',
        'https://www.85po.net/ja/v/55.html'
    );
    assert.equal(card.title, 'サンプル');
    assert.equal(card.thumbUrl, 'https://cdn.example/1.jpg');
    assert.equal(po.shareCard('<title>ページが見つかりません</title>/ja/v/55.html', '55', 'https://x', 'https://x'), null);
});

test('a video past the first board page is loaded from its own page', async () => {
    let described = 0;
    const api = {
        publicList: () => [{ id: 'pornhub', name: 'Pornhub' }],
        async fetchRanking() {
            return {
                ok: true,
                hasMore: true,
                source: { id: 'pornhub', name: 'Pornhub' },
                videos: [{ id: 'other', title: 'Other' }],
            };
        },
        async describeVideo(sourceId, videoId) {
            described += 1;
            assert.equal(sourceId, 'pornhub');
            return videoId === 'deep1'
                ? { id: 'deep1', title: 'Deep', thumbUrl: 'https://cdn.example/d.jpg', playback: { kind: 'resolve' } }
                : null;
        },
    };
    const found = await seo.findPublicVideo(api, 'pornhub', 'deep1');
    assert.equal(found.video.title, 'Deep');
    assert.equal(described, 1);
    assert.equal(await seo.findPublicVideo(api, 'pornhub', 'gone'), null);
});

test('findPublicVideo only returns a video on an offered board', async () => {
    const api = {
        publicList: () => [{ id: 'pornhub' }],
        async fetchRanking(sourceId, period, options) {
            assert.equal(sourceId, 'pornhub');
            assert.equal(options.page, 1);
            return {
                ok: true,
                hasMore: false,
                source: { id: 'pornhub', name: 'Pornhub' },
                videos: [{ id: 'ph1', title: 'One', thumbUrl: 'https://cdn.example/1.jpg', playback: { kind: 'resolve' } }],
            };
        },
    };
    const found = await seo.findPublicVideo(api, 'pornhub', 'ph1');
    assert.equal(found.video.title, 'One');
    assert.equal(await seo.findPublicVideo(api, 'pornhub', 'missing'), null);
    assert.equal(await seo.findPublicVideo(api, '85po', 'ph1'), null);
});

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

function request(port, urlPath) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        }).on('error', reject);
    });
}

test('the server serves robots, a real 404, and noindex only on the 404', async (t) => {
    const port = await freePort();
    const env = { ...process.env, PORT: String(port) };
    for (const key of ['BASIC_AUTH_USER', 'BASIC_AUTH_PASS', 'TRUST_PROXY']) delete env[key];
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
        child.stdout.on('data', (chunk) => {
            if (String(chunk).includes('Local:')) {
                clearTimeout(timer);
                resolve();
            }
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`server exited with ${code}`));
        });
    });

    const robots = await request(port, '/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(robots.body, /Sitemap: https:\/\/twishorts\.stream\/sitemap\.xml/);
    assert.match(robots.body, /Disallow: \/api\//);

    const home = await request(port, '/');
    assert.equal(home.status, 200);
    assert.match(home.body, /<meta name="robots" content="index, follow/);
    assert.doesNotMatch(home.body, /noindex/);
    assert.match(home.body, /<meta name="rating" content="adult"/);

    const missing = await request(port, '/this-page-does-not-exist');
    assert.equal(missing.status, 404);

    const unknown = await request(port, '/v/not-a-source/abc');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body, /noindex/);
    assert.match(unknown.body, /ページが見つかりません/);
});
