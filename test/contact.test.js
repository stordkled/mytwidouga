const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const pages = require('../lib/pages');
const {
    TYPES,
    RATE_LIMIT_MAX,
    MAX_BODY_BYTES,
    MAX_MESSAGE,
    DEFAULT_FORWARD_TO,
    DEFAULT_FROM,
    RESEND_URL,
    createContactService,
} = require('../lib/contact');

const ROOT = path.join(__dirname, '..');

function tempStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-contact-'));
    return { dir, file: path.join(dir, 'submissions.jsonl') };
}

function readLines(file) {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').map((line) => JSON.parse(line));
}

function fields(extra = {}) {
    return {
        name: 'Ada Lovelace',
        email: 'Ada@Example.com',
        type: 'dmca',
        url: 'https://example.com/watch/1',
        message: 'Please remove this embedded video.',
        hp_field: '',
        ...extra,
    };
}

function client(ip = '203.0.113.8') {
    return { headers: {}, socket: { remoteAddress: ip } };
}

function service(extra = {}) {
    const store = tempStore();
    const calls = [];
    const fetch = extra.fetch || (async (url, init) => {
        calls.push({ url, init });
        throw new Error('Resend should not be called');
    });
    const svc = createContactService({
        env: extra.env || {},
        storePath: store.file,
        fetch,
        now: extra.now || (() => Date.parse('2026-12-01T00:00:00Z')),
        maxPerWindow: extra.maxPerWindow,
        windowMs: extra.windowMs,
    });
    return { svc, store, calls };
}

function fakeRes() {
    return {
        statusCode: 0,
        headers: {},
        body: '',
        writeHead(status, headers) {
            this.statusCode = status;
            this.headers = headers || {};
        },
        end(payload) {
            this.body = payload == null ? '' : String(payload);
        },
    };
}

function postReq(body, headers, ip = '203.0.113.20') {
    const req = Readable.from([Buffer.from(body)]);
    req.headers = headers;
    req.socket = { remoteAddress: ip };
    req.method = 'POST';
    return req;
}

test('legal and contact pages cover the required policy and hide the inbox', () => {
    const legal = pages.legalPage();
    const contact = pages.contactPage();
    const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
    for (const html of [legal, contact, index]) {
        assert.equal(html.includes(DEFAULT_FORWARD_TO), false);
        assert.match(html, /<meta name="6a97888e-site-verification" content="219cc01e9737172a570d4f1197a8f818">/);
        assert.match(html, /<meta name="juicyads-site-verification" content="be7dd67d0cb72775930e8af5f7e5462f">/);
        assert.match(html, /https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-11RVCML8E3/);
        assert.match(html, /gtag\('config', 'G-11RVCML8E3'\)/);
    }
    assert.match(legal, /does not produce/);
    assert.match(legal, /embedded from third-party platforms/);
    assert.match(legal, /Pornhub/);
    assert.match(legal, /age-verified/);
    assert.match(legal, /[Cc]ustodian-of-records/);
    assert.match(legal, /zero tolerance/i);
    assert.match(legal, /minors/);
    assert.match(legal, /DMCA/);
    assert.match(legal, /good-faith belief/);
    assert.match(legal, /penalty of perjury/);
    assert.match(legal, /Counter-notice/);
    assert.match(legal, /repeated valid notices/);
    assert.match(legal, /contact form/);
    assert.match(legal, /removing or blocking the embedded item/);
    assert.match(legal, /href="\/contact"/);
    assert.equal(legal.includes('@'), false);
    assert.equal(contact.includes('@'), false);
    for (const type of TYPES) assert.match(contact, new RegExp(`value="${type.id}"`));
    assert.match(contact, /name="name"/);
    assert.match(contact, /name="email"/);
    assert.match(contact, /name="type"/);
    assert.match(contact, /name="url"/);
    assert.match(contact, /name="message"/);
    assert.match(contact, /name="hp_field"/);
    assert.match(contact, /action="\/contact"/);
    const echoed = pages.contactPage({ error: '<script>', values: { name: 'A&B', email: 'a@b.co', message: '</textarea>' } });
    assert.match(echoed, /&lt;script&gt;/);
    assert.match(echoed, /A&amp;B/);
    assert.match(echoed, /&lt;\/textarea&gt;/);
    assert.equal(echoed.includes(DEFAULT_FORWARD_TO), false);
    const bar = index.slice(index.indexOf('id="sourceBar"'), index.indexOf('id="videoFeed"'));
    assert.match(bar, /class="legal-menu"/);
    assert.match(bar, /href="\/legal"/);
    assert.match(bar, /href="\/contact"/);
    assert.match(main, /querySelector\('\.legal-menu'\)/);
    assert.match(main, /tools\.appendChild\(legalMenu\)/);
    assert.match(main, /sourceBar\.appendChild\(tools\)/);
});

test('validation rejects a bad form and stores nothing', async () => {
    const { svc, store, calls } = service();
    const cases = [
        fields({ name: '' }),
        fields({ email: 'not-an-email' }),
        fields({ type: 'spam' }),
        fields({ url: 'javascript:alert(1)' }),
        fields({ message: '   ' }),
        fields({ name: 12 }),
    ];
    for (const input of cases) {
        const result = await svc.submit(input, client());
        assert.equal(result.status, 400, JSON.stringify(input));
        assert.equal(result.body.ok, false);
    }
    assert.equal(fs.existsSync(store.file), false);
    assert.equal(calls.length, 0);
});

test('a filled honeypot is acknowledged and not stored or mailed', async () => {
    const { svc, store, calls } = service({ env: { RESEND_API_KEY: 're_test_key' } });
    const result = await svc.submit(fields({ hp_field: 'http://spam.example' }), client());
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.emailed, false);
    assert.equal(fs.existsSync(store.file), false);
    assert.equal(calls.length, 0);
});

test('submissions are rate limited per IP and the window expires', async () => {
    let clock = 1_000_000;
    const { svc, store } = service({ now: () => clock, maxPerWindow: 2, windowMs: 1000 });
    assert.equal((await svc.submit(fields(), client('203.0.113.1'))).status, 200);
    assert.equal((await svc.submit(fields(), client('203.0.113.1'))).status, 200);
    const blocked = await svc.submit(fields(), client('203.0.113.1'));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.ok, false);
    assert.ok(blocked.retryAfterS >= 1);
    assert.equal((await svc.submit(fields({ email: 'other@example.com' }), client('203.0.113.2'))).status, 200);
    assert.equal(readLines(store.file).length, 3);
    clock += 1000;
    assert.equal((await svc.submit(fields(), client('203.0.113.1'))).status, 200);
    assert.equal(readLines(store.file).length, 4);
});

test('without an API key the form stores the submission and does not call Resend', async () => {
    const { svc, store, calls } = service();
    const result = await svc.submit(fields({ name: 'Line\nName', message: 'first line\nsecond line' }), client());
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.emailed, false);
    assert.equal(calls.length, 0);
    const lines = fs.readFileSync(store.file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const saved = JSON.parse(lines[0]);
    assert.equal(saved.name, 'Line Name');
    assert.equal(saved.email, 'ada@example.com');
    assert.equal(saved.type, 'dmca');
    assert.equal(saved.url, 'https://example.com/watch/1');
    assert.equal(saved.message, 'first line\nsecond line');
    assert.equal(saved.ip, '203.0.113.8');
    assert.equal(saved.emailed, false);
    assert.equal(Object.hasOwn(saved, 'hp_field'), false);
});

test('with an API key the stored submission is mailed through Resend', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, text: async () => '' };
    };
    const { svc, store } = service({ env: { RESEND_API_KEY: 're_test_key' }, fetch });
    const result = await svc.submit(fields(), client());
    assert.equal(result.body.emailed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, RESEND_URL);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer re_test_key');
    const payload = JSON.parse(calls[0].init.body);
    assert.equal(payload.from, DEFAULT_FROM);
    assert.deepEqual(payload.to, [DEFAULT_FORWARD_TO]);
    assert.equal(payload.reply_to, 'ada@example.com');
    assert.match(payload.subject, /DMCA/);
    assert.match(payload.text, /Please remove this embedded video/);
    assert.doesNotMatch(JSON.stringify(payload), /re_test_key/);
    const saved = readLines(store.file);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].message, 'Please remove this embedded video.');
    assert.equal(fs.readFileSync(store.file, 'utf8').includes('re_test_key'), false);
    assert.equal(result.body && JSON.stringify(result.body).includes(DEFAULT_FORWARD_TO), false);
});

test('a Resend failure still keeps the stored submission', async () => {
    const fetch = async () => ({ ok: false, status: 502, text: async () => 're_test_key failed' });
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
        const { svc, store } = service({ env: { RESEND_API_KEY: 're_test_key' }, fetch });
        const result = await svc.submit(fields(), client());
        assert.equal(result.status, 200);
        assert.equal(result.body.emailed, false);
        assert.equal(readLines(store.file).length, 1);
        assert.equal(errors.some((line) => line.includes('re_test_key')), false);
        assert.equal(errors.some((line) => line.includes('[redacted]')), true);
    } finally {
        console.error = original;
    }
});

test('custom From and inbox are used, and a network error does not drop the store', async () => {
    const calls = [];
    const { svc, store } = service({
        env: {
            RESEND_API_KEY: 're_other',
            CONTACT_FORWARD_TO: 'desk@example.com',
            CONTACT_FROM: 'Notices <notices@example.com>',
        },
        fetch: async (url, init) => {
            calls.push(JSON.parse(init.body));
            throw new Error('socket hang up');
        },
    });
    const result = await svc.submit(fields({ type: '2257', url: '' }), client());
    assert.equal(result.status, 200);
    assert.equal(result.body.emailed, false);
    assert.equal(calls[0].from, 'Notices <notices@example.com>');
    assert.deepEqual(calls[0].to, ['desk@example.com']);
    assert.equal(calls[0].reply_to, 'ada@example.com');
    assert.equal(readLines(store.file)[0].type, '2257');
    assert.equal(readLines(store.file)[0].url, '');
});

test('parallel writes stay one JSON object per line', async () => {
    const { svc, store } = service();
    await Promise.all(Array.from({ length: 5 }, (_, i) => svc.submit(fields({
        email: `user${i}@example.com`,
        message: `message ${i}`,
    }), client(`203.0.113.${i + 1}`))));
    const saved = readLines(store.file);
    assert.equal(saved.length, 5);
    assert.deepEqual(saved.map((row) => row.message).sort(), ['message 0', 'message 1', 'message 2', 'message 3', 'message 4']);
});

test('a store failure is an error and does not send mail', async () => {
    const store = tempStore();
    const blocker = path.join(store.dir, 'not-a-directory');
    fs.writeFileSync(blocker, 'x');
    const calls = [];
    const svc = createContactService({
        env: { RESEND_API_KEY: 're_test_key' },
        storePath: path.join(blocker, 'out.jsonl'),
        fetch: async () => {
            calls.push(1);
            return { ok: true, text: async () => '' };
        },
    });
    const result = await svc.submit(fields(), client());
    assert.equal(result.status, 500);
    assert.equal(result.body.ok, false);
    assert.equal(calls.length, 0);
});

test('the post handler validates content type and renders the HTML form', async () => {
    const { svc } = service();
    const bad = fakeRes();
    await svc.handlePost(postReq('name=Ada', { 'content-type': 'text/plain' }), bad, { html: false });
    assert.equal(bad.statusCode, 415);

    const invalid = fakeRes();
    await svc.handlePost(postReq(JSON.stringify({ name: 1 }), { 'content-type': 'application/json' }), invalid, { html: false });
    assert.equal(invalid.statusCode, 400);
    assert.equal(JSON.parse(invalid.body).ok, false);

    const html = fakeRes();
    const body = new URLSearchParams(fields()).toString();
    await svc.handlePost(postReq(body, { 'content-type': 'application/x-www-form-urlencoded' }), html, { html: true });
    assert.equal(html.statusCode, 303);
    assert.equal(html.headers.Location, '/contact?sent=1');

    const rejected = fakeRes();
    const badBody = new URLSearchParams(fields({ email: 'nope' })).toString();
    await svc.handlePost(postReq(badBody, { 'content-type': 'application/x-www-form-urlencoded' }), rejected, { html: true });
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.body, /valid email/i);
    assert.match(rejected.body, /name="message"/);
});

test('a long URL-encoded message within the field limit is stored', async () => {
    const message = 'あ'.repeat(4000);
    const body = new URLSearchParams(fields({ message, type: 'other', email: 'long@example.com' })).toString();
    assert.ok(Buffer.byteLength(body) > 32 * 1024);
    assert.ok(Buffer.byteLength(body) <= MAX_BODY_BYTES);
    const { svc, store } = service();
    const res = fakeRes();
    await svc.handlePost(postReq(body, { 'content-type': 'application/x-www-form-urlencoded' }), res, { html: true });
    assert.equal(res.statusCode, 303, res.body);
    assert.equal(readLines(store.file)[0].message, message);
    assert.equal(message.length <= MAX_MESSAGE, true);
});

test('a body past the encoded-field cap returns 413 without dropping the response', async () => {
    const { svc } = service();
    const body = `message=${'a'.repeat(MAX_BODY_BYTES + 1024)}`;
    const res = fakeRes();
    await svc.handlePost(postReq(body, { 'content-type': 'application/x-www-form-urlencoded' }), res, { html: true });
    assert.equal(res.statusCode, 413);
    assert.match(res.body, /too large/i);
    assert.match(res.body, /name="message"/);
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

function request(port, method, urlPath, { headers = {}, body = '' } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers,
            agent: false,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('the HTTP endpoints render the pages and enforce the form rules', async (t) => {
    const store = tempStore();
    const port = await freePort();
    const env = { ...process.env, PORT: String(port), CONTACT_STORE: store.file };
    for (const key of ['BASIC_AUTH_USER', 'BASIC_AUTH_PASS', 'TRUST_PROXY', 'RESEND_API_KEY', 'CONTACT_FORWARD_TO', 'CONTACT_FROM']) {
        delete env[key];
    }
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

    const verification = [
        '<meta name="6a97888e-site-verification" content="219cc01e9737172a570d4f1197a8f818">',
        '<meta name="juicyads-site-verification" content="be7dd67d0cb72775930e8af5f7e5462f">',
    ];
    const home = await request(port, 'GET', '/');
    assert.equal(home.status, 200);
    for (const tag of verification) assert.match(home.body, new RegExp(tag));
    assert.match(home.body, /gtag\/js\?id=G-11RVCML8E3/);
    assert.match(home.body, /gtag\('config', 'G-11RVCML8E3'\)/);
    assert.match(home.body, /href="\/legal"/);
    assert.match(home.body, /href="\/contact"/);
    assert.equal(home.body.includes(DEFAULT_FORWARD_TO), false);

    const legal = await request(port, 'GET', '/legal');
    assert.equal(legal.status, 200);
    assert.match(legal.body, /<h1>2257 and DMCA<\/h1>/);
    assert.match(legal.body, /href="\/contact"/);
    for (const tag of verification) assert.match(legal.body, new RegExp(tag));
    assert.match(legal.body, /gtag\/js\?id=G-11RVCML8E3/);
    assert.equal(legal.body.includes(DEFAULT_FORWARD_TO), false);

    const form = await request(port, 'GET', '/contact');
    assert.equal(form.status, 200);
    assert.match(form.body, /<form method="post" action="\/contact"/);
    for (const tag of verification) assert.match(form.body, new RegExp(tag));
    assert.match(form.body, /gtag\/js\?id=G-11RVCML8E3/);
    assert.equal(form.body.includes(DEFAULT_FORWARD_TO), false);

    assert.equal((await request(port, 'GET', '/api/contact')).status, 405);
    assert.equal((await request(port, 'POST', '/legal')).status, 405);

    const missing = await request(port, 'POST', '/api/contact', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Ada', type: 'dmca' }),
    });
    assert.equal(missing.status, 400);
    assert.equal(JSON.parse(missing.body).ok, false);
    assert.equal(fs.existsSync(store.file), false);

    const honeypot = await request(port, 'POST', '/api/contact', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields({ hp_field: 'bot' })),
    });
    assert.equal(honeypot.status, 200);
    assert.equal(JSON.parse(honeypot.body).ok, true);
    assert.equal(fs.existsSync(store.file), false);

    const formBody = new URLSearchParams(fields({ name: 'Form User', email: 'form@example.com' })).toString();
    const posted = await request(port, 'POST', '/contact', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody,
    });
    assert.equal(posted.status, 303);
    assert.equal(posted.headers.location, '/contact?sent=1');
    const thanks = await request(port, 'GET', '/contact?sent=1');
    assert.match(thanks.body, /Your message has been received/);
    assert.equal(thanks.body.includes(DEFAULT_FORWARD_TO), false);

    for (let i = 0; i < RATE_LIMIT_MAX - 1; i += 1) {
        const ok = await request(port, 'POST', '/api/contact', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fields({ email: `n${i}@example.com`, message: `report ${i}` })),
        });
        assert.equal(ok.status, 200, i);
        assert.equal(JSON.parse(ok.body).emailed, false);
    }
    const limited = await request(port, 'POST', '/api/contact', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields({ email: 'over@example.com' })),
    });
    assert.equal(limited.status, 429);
    assert.equal(JSON.parse(limited.body).ok, false);
    assert.ok(Number(limited.headers['retry-after']) >= 1);

    const saved = readLines(store.file);
    assert.equal(saved.length, RATE_LIMIT_MAX);
    assert.equal(saved[0].name, 'Form User');
    assert.equal(saved[0].email, 'form@example.com');
    assert.equal(saved.some((row) => row.email === 'over@example.com'), false);
    assert.equal(fs.readFileSync(store.file, 'utf8').includes(DEFAULT_FORWARD_TO), false);
});

test('the live form accepts a long encoded message and answers 413 for a larger body', async (t) => {
    const store = tempStore();
    const port = await freePort();
    const env = { ...process.env, PORT: String(port), CONTACT_STORE: store.file };
    for (const key of ['BASIC_AUTH_USER', 'BASIC_AUTH_PASS', 'TRUST_PROXY', 'RESEND_API_KEY', 'CONTACT_FORWARD_TO', 'CONTACT_FROM']) {
        delete env[key];
    }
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

    const message = 'あ'.repeat(4000);
    const encoded = new URLSearchParams(fields({ message, type: 'dmca', email: 'long@example.com' })).toString();
    assert.ok(Buffer.byteLength(encoded) > 32 * 1024);
    const posted = await request(port, 'POST', '/contact', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: encoded,
    });
    assert.equal(posted.status, 303);
    assert.equal(readLines(store.file)[0].message, message);

    const tooBig = await request(port, 'POST', '/contact', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `message=${'a'.repeat(MAX_BODY_BYTES)}`,
    });
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.body, /too large/i);
    assert.equal(readLines(store.file).length, 1);
});
