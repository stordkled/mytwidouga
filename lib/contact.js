const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { clientKey } = require('./proxy');
const pages = require('./pages');

const DEFAULT_FORWARD_TO = 'ss2@mail.grokbot.com';
const DEFAULT_FROM = 'TWIVIDEO Shorts <contact@twishorts.stream>';
const RESEND_URL = 'https://api.resend.com/emails';
const RATE_LIMIT_MAX = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_KEYS = 10000;
// The form's maxlength is in characters. The POST body is URL-encoded, and
// one character can become 12 bytes (a 4-byte UTF-8 sequence written as
// %XX three times). This cap fits every field at its advertised maximum, so
// a valid form is stored instead of refused as too large.
const MAX_NAME = 200;
const MAX_EMAIL = 254;
const MAX_URL = 2000;
const MAX_MESSAGE = 8000;
const MAX_ENCODED_BYTES_PER_CHAR = 12;
const MAX_BODY_BYTES = (MAX_NAME + MAX_EMAIL + MAX_URL + MAX_MESSAGE) * MAX_ENCODED_BYTES_PER_CHAR + 256;

const TYPES = [
    { id: 'dmca', label: 'DMCA' },
    { id: '2257', label: '2257' },
    { id: 'abuse', label: 'Abuse' },
    { id: 'other', label: 'Other' },
];

const TYPE_IDS = new Set(TYPES.map((type) => type.id));

function defaultStorePath() {
    return path.join(__dirname, '..', 'data', 'contact-submissions.jsonl');
}

function readBody(req, limit = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            // Drop the rest of the body without closing the socket. Destroying
            // it here resets the connection before the 413 page can be sent.
            if (typeof req.resume === 'function') req.resume();
            reject(error);
        };
        req.on('data', (chunk) => {
            if (settled) return;
            size += chunk.length;
            if (size > limit) {
                const error = new Error('Payload too large');
                error.status = 413;
                fail(error);
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        });
    });
}

function contentKind(header) {
    const value = String(header || '').toLowerCase();
    if (value.includes('application/json')) return 'json';
    if (value.includes('application/x-www-form-urlencoded')) return 'form';
    return '';
}

function asText(value) {
    if (value == null) return '';
    if (typeof value !== 'string') return null;
    return value.replace(/\0/g, '');
}

function parseFields(raw, contentType) {
    const kind = contentKind(contentType);
    if (!kind) return { error: 'Unsupported content type', status: 415 };
    let data;
    if (kind === 'json') {
        try {
            data = JSON.parse(raw || '');
        } catch {
            return { error: 'Invalid JSON', status: 400 };
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return { error: 'Invalid JSON', status: 400 };
        }
    } else {
        data = Object.fromEntries(new URLSearchParams(raw || ''));
    }
    const fields = {};
    for (const key of ['name', 'email', 'type', 'url', 'message', 'hp_field']) {
        const text = asText(data[key]);
        if (text == null) return { error: 'Invalid form', status: 400 };
        fields[key] = text;
    }
    return { fields };
}

function text(value) {
    return typeof value === 'string' ? value : '';
}

function oneLine(value) {
    return text(value).replace(/[\r\n]+/g, ' ').trim();
}

function validEmail(value) {
    return value.length <= 254 && /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value);
}

function validHttpUrl(value) {
    if (!value) return true;
    if (value.length > 2000) return false;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
        return false;
    }
}

function validate(fields) {
    const name = oneLine(fields.name);
    const email = oneLine(fields.email).toLowerCase();
    const type = oneLine(fields.type);
    const url = text(fields.url).trim();
    const message = text(fields.message).replace(/\0/g, '').trim();
    if (!name || name.length > 200 || /[\u0000-\u001F\u007F]/.test(name)) {
        return { error: 'Enter your name.' };
    }
    if (!validEmail(email)) return { error: 'Enter a valid email address.' };
    if (!TYPE_IDS.has(type)) return { error: 'Choose a message type.' };
    if (!validHttpUrl(url)) return { error: 'The URL must be an http or https link.' };
    if (!message || message.length > 8000) return { error: 'Enter a message.' };
    return {
        value: { name, email, type, url, message },
    };
}

function typeLabel(id) {
    const found = TYPES.find((type) => type.id === id);
    return found ? found.label : id;
}

function createRateLimit(options) {
    const now = options.now;
    const max = options.max;
    const windowMs = options.windowMs;
    const hits = new Map();
    return function allow(key) {
        const at = now();
        let list = (hits.get(key) || []).filter((stamp) => at - stamp < windowMs);
        if (list.length >= max) {
            hits.set(key, list);
            const retryMs = windowMs - (at - list[0]);
            return { limited: true, retryAfterS: Math.max(1, Math.ceil(retryMs / 1000)) };
        }
        list.push(at);
        if (!hits.has(key) && hits.size >= MAX_KEYS) hits.delete(hits.keys().next().value);
        hits.set(key, list);
        return { limited: false };
    };
}

function createContactService(options = {}) {
    const env = options.env || process.env;
    const fetchImpl = options.fetch || globalThis.fetch;
    const now = options.now || Date.now;
    const storePath = options.storePath || env.CONTACT_STORE || defaultStorePath();
    const allow = createRateLimit({
        now,
        max: options.maxPerWindow || RATE_LIMIT_MAX,
        windowMs: options.windowMs || RATE_WINDOW_MS,
    });
    const keyOf = options.clientKey || clientKey;
    let chain = Promise.resolve();

    function appendLine(line) {
        const run = chain.then(async () => {
            await fs.promises.mkdir(path.dirname(storePath), { recursive: true });
            await fs.promises.appendFile(storePath, line, 'utf8');
        });
        chain = run.catch(() => {});
        return run;
    }

    async function sendEmail(record) {
        const apiKey = (env.RESEND_API_KEY || '').trim();
        if (!apiKey) return false;
        const forwardTo = (env.CONTACT_FORWARD_TO || DEFAULT_FORWARD_TO).trim();
        const from = (env.CONTACT_FROM || DEFAULT_FROM).trim();
        const text = [
            'TWIVIDEO Shorts contact form',
            '',
            `Type: ${typeLabel(record.type)}`,
            `Name: ${record.name}`,
            `Email: ${record.email}`,
            `URL: ${record.url || '(none)'}`,
            `IP: ${record.ip || '(unknown)'}`,
            `Time: ${record.at}`,
            '',
            record.message,
        ].join('\n');
        const response = await fetchImpl(RESEND_URL, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify({
                from,
                to: [forwardTo],
                reply_to: record.email,
                subject: `[TWIVIDEO Shorts] ${typeLabel(record.type)}`,
                text,
            }),
            signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            console.error('[contact] forward failed', response.status, detail.replace(apiKey, '[redacted]').slice(0, 300));
            return false;
        }
        console.log('[contact] forwarded', record.id);
        return true;
    }

    async function submit(fields, req) {
        // A filled honeypot is a bot. Pretend the form worked and keep nothing.
        if ((fields.hp_field || '').trim()) return { status: 200, body: { ok: true, emailed: false } };
        const validated = validate(fields);
        if (validated.error) return { status: 400, body: { ok: false, error: validated.error } };

        const limit = allow(keyOf(req) || 'unknown');
        if (limit.limited) {
            return {
                status: 429,
                retryAfterS: limit.retryAfterS,
                body: { ok: false, error: 'Too many messages from this network. Please wait and try again.' },
            };
        }

        const value = validated.value;
        const record = {
            id: crypto.randomUUID(),
            at: new Date(now()).toISOString(),
            ip: keyOf(req) || '',
            name: value.name,
            email: value.email,
            type: value.type,
            url: value.url,
            message: value.message,
            emailed: false,
        };
        try {
            await appendLine(`${JSON.stringify(record)}\n`);
        } catch (err) {
            console.error('[contact] store failed', err && err.message);
            return { status: 500, body: { ok: false, error: 'Could not save your message. Please try again.' } };
        }
        console.log('[contact] stored', record.id, record.type);
        let emailed = false;
        if ((env.RESEND_API_KEY || '').trim()) {
            try {
                emailed = await sendEmail(record);
            } catch (err) {
                console.error('[contact] forward failed', err && err.message);
            }
        }
        return { status: 200, body: { ok: true, emailed } };
    }

    function sendHtml(res, status, html, extraHeaders) {
        res.writeHead(status, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...(extraHeaders || {}),
        });
        res.end(html);
    }

    function sendJson(res, status, body, extraHeaders) {
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...(extraHeaders || {}),
        });
        res.end(JSON.stringify(body));
    }

    async function handlePost(req, res, handleOptions = {}) {
        const html = Boolean(handleOptions.html);
        let raw;
        try {
            raw = await readBody(req);
        } catch (err) {
            const status = err.status || 400;
            const body = { ok: false, error: status === 413 ? 'That message is too large.' : 'Could not read the form.' };
            if (html) sendHtml(res, status, pages.contactPage({ error: body.error }));
            else sendJson(res, status, body);
            return;
        }
        const parsed = parseFields(raw, req.headers && req.headers['content-type']);
        if (parsed.error) {
            if (html) sendHtml(res, parsed.status, pages.contactPage({ error: parsed.error }));
            else sendJson(res, parsed.status, { ok: false, error: parsed.error });
            return;
        }
        const result = await submit(parsed.fields, req);
        const extra = result.retryAfterS ? { 'Retry-After': String(result.retryAfterS) } : undefined;
        if (html && result.status === 200 && result.body.ok) {
            res.writeHead(303, { Location: '/contact?sent=1', 'Cache-Control': 'no-store' });
            res.end();
            return;
        }
        if (html) {
            sendHtml(res, result.status, pages.contactPage({
                error: result.body.ok ? '' : result.body.error,
                values: parsed.fields,
            }), extra);
            return;
        }
        sendJson(res, result.status, result.body, extra);
    }

    return { submit, handlePost, sendHtml, storePath, TYPES };
}

module.exports = {
    TYPES,
    RATE_LIMIT_MAX,
    RATE_WINDOW_MS,
    MAX_BODY_BYTES,
    MAX_MESSAGE,
    DEFAULT_FORWARD_TO,
    DEFAULT_FROM,
    RESEND_URL,
    createContactService,
    validate,
    parseFields,
};
