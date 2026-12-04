const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pages = require('../lib/pages');

const ROOT = path.join(__dirname, '..');
const TWITTERBOT = { 'user-agent': 'Twitterbot/1.0' };

function pngSize(buf) {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.ok(buf.subarray(0, 8).equals(signature), 'og image must be a PNG');
    assert.equal(buf.toString('ascii', 12, 16), 'IHDR');
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertLargeImageCard(html, { title, description, url }) {
    assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
    assert.doesNotMatch(html, /twitter:card" content="player"/);
    const tag = (attr, value, name = 'property') => new RegExp(
        `<meta ${name}="${attr}" content="${escapeRegExp(value)}" />`,
    );
    assert.match(html, tag('og:title', title));
    assert.match(html, tag('og:description', description));
    assert.match(html, tag('og:url', url));
    assert.match(html, tag('og:image', pages.CARD_IMAGE));
    assert.match(html, tag('og:image:width', String(pages.CARD_IMAGE_WIDTH)));
    assert.match(html, tag('og:image:height', String(pages.CARD_IMAGE_HEIGHT)));
    assert.match(html, tag('og:image:alt', 'TWIVIDEO Shorts'));
    assert.match(html, tag('twitter:title', title, 'name'));
    assert.match(html, tag('twitter:description', description, 'name'));
    assert.match(html, tag('twitter:image', pages.CARD_IMAGE, 'name'));
    assert.match(html, tag('twitter:image:alt', 'TWIVIDEO Shorts', 'name'));
    assert.match(pages.CARD_IMAGE, /^https:\/\/twishorts\.stream\//);
}

function listenPort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close((err) => (err ? reject(err) : resolve(port)));
        });
        server.on('error', reject);
    });
}

function startServer(t, port) {
    const env = { ...process.env, PORT: String(port) };
    for (const key of ['BASIC_AUTH_USER', 'BASIC_AUTH_PASS', 'TRUST_PROXY']) delete env[key];
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => child.kill());
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
        child.stdout.on('data', (chunk) => {
            if (String(chunk).includes('Local:')) {
                clearTimeout(timer);
                resolve(child);
            }
        });
        child.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`server exited with ${code}`));
        });
    });
}

function request(port, pathname, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: pathname,
            method: 'GET',
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

describe('X large-image cards', () => {
    test('default og.png is a 1200x630 PNG', () => {
        const buf = fs.readFileSync(path.join(ROOT, 'icons', 'og.png'));
        const size = pngSize(buf);
        assert.equal(size.width, 1200);
        assert.equal(size.height, 630);
    });

    test('the homepage already has a site-wide summary_large_image card', () => {
        const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
        assertLargeImageCard(html, {
            title: pages.HOME_TITLE,
            description: pages.HOME_DESCRIPTION,
            url: `${pages.SITE_ORIGIN}/`,
        });
    });

    test('legal and contact pages use the same large-image card, with their own title and URL', () => {
        const legal = pages.legalPage();
        const contact = pages.contactPage();
        assertLargeImageCard(legal, {
            title: '2257 &amp; DMCA | TWIVIDEO Shorts',
            description: '18 U.S.C. 2257 exemption statement and DMCA policy for TWIVIDEO Shorts.',
            url: 'https://twishorts.stream/legal',
        });
        assertLargeImageCard(contact, {
            title: 'Contact | TWIVIDEO Shorts',
            description: 'Send a DMCA notice, 2257 report, or other complaint to TWIVIDEO Shorts.',
            url: 'https://twishorts.stream/contact',
        });
        // These pages must not include an email address.
        assert.equal(legal.includes('@'), false);
        assert.equal(contact.includes('@'), false);
    });

    test('Twitterbot can read the card tags and the public card image', async (t) => {
        const port = await listenPort();
        await startServer(t, port);
        const home = await request(port, '/', TWITTERBOT);
        assert.equal(home.status, 200);
        assertLargeImageCard(home.body.toString('utf8'), {
            title: pages.HOME_TITLE,
            description: pages.HOME_DESCRIPTION,
            url: `${pages.SITE_ORIGIN}/`,
        });

        const legal = await request(port, '/legal', TWITTERBOT);
        assert.equal(legal.status, 200);
        assert.match(legal.body.toString('utf8'), /twitter:card" content="summary_large_image"/);

        const image = await request(port, '/icons/og.png', TWITTERBOT);
        assert.equal(image.status, 200);
        assert.match(image.headers['content-type'], /image\/png/);
        const size = pngSize(image.body);
        assert.equal(size.width, 1200);
        assert.equal(size.height, 630);

        const robots = await request(port, '/robots.txt', TWITTERBOT);
        assert.equal(robots.status, 200);
        const robotsText = robots.body.toString('utf8');
        assert.doesNotMatch(robotsText, /Disallow: \/icons/);
        assert.match(robotsText, /Allow: \//);
    });
});
