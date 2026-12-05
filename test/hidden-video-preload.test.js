// 85po ahead cards cannot use fetch() (the CDN has no CORS). The next two
// are warmed with hidden <video preload="auto"> elements instead; other
// sources keep the capped Range fetch of the next five.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Logic = require('../src/feed-logic');
const Pre = require('../src/direct-prebuffer');

const ROOT = path.join(__dirname, '..');

function fakeDocument() {
    const videos = [];
    const body = {
        children: [],
        appendChild(el) {
            if (el.parentNode && el.parentNode !== this) el.parentNode.removeChild(el);
            if (!this.children.includes(el)) this.children.push(el);
            el.parentNode = this;
            return el;
        },
        removeChild(el) {
            this.children = this.children.filter((child) => child !== el);
            if (el.parentNode === this) el.parentNode = null;
            return el;
        },
    };
    return {
        videos,
        body,
        createElement(tag) {
            const attrs = {};
            const el = {
                tagName: String(tag).toUpperCase(),
                muted: false,
                defaultMuted: false,
                autoplay: false,
                controls: false,
                playsInline: false,
                preload: '',
                tabIndex: 0,
                paused: true,
                src: '',
                referrerPolicy: '',
                disablePictureInPicture: false,
                style: { cssText: '' },
                parentNode: null,
                playCalls: 0,
                setAttribute(name, value) {
                    attrs[name] = String(value);
                    if (name === 'src') this.src = String(value);
                    if (name === 'preload') this.preload = String(value);
                    if (name === 'tabindex') this.tabIndex = Number(value);
                },
                getAttribute(name) {
                    if (name === 'src') return this.src || null;
                    return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
                },
                removeAttribute(name) {
                    delete attrs[name];
                    if (name === 'src') this.src = '';
                },
                pause() { this.paused = true; },
                play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); },
                load() {},
            };
            videos.push(el);
            return el;
        },
    };
}

function rangeResponse(init) {
    const range = init && init.headers && init.headers.Range;
    const match = /^bytes=0-(\d+)$/.exec(range || '');
    const length = match ? Number(match[1]) + 1 : 4000;
    return Promise.resolve(new Response(new Uint8Array(length), {
        status: 206,
        headers: { 'content-range': 'bytes 0-0/90000000', 'content-type': 'video/mp4' },
    }));
}

function harness({ describe, cards = 12, fetchImpl } = {}) {
    const calls = [];
    const doc = fakeDocument();
    const medias = Array.from({ length: cards }, () => ({
        src: '',
        preload: 'none',
        paused: true,
        dataset: {},
        getAttribute(name) { return name === 'src' ? this.src : null; },
        removeAttribute(name) { if (name === 'src') this.src = ''; },
        load() {},
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); },
    }));
    const slots = new Map();
    const session = Pre.createSession({
        document: doc,
        fetch: (url, init = {}) => {
            calls.push({ url: String(url), range: init.headers && init.headers.Range });
            if (typeof fetchImpl === 'function') return fetchImpl(url, init);
            throw new Error(`fetch should not run for hidden-video preloads: ${url}`);
        },
        createObjectURL: () => 'blob:unexpected',
        revokeObjectURL() {},
    });
    const describeCard = describe || (async (index) => Logic.hiddenVideoTarget({
        url: `https://www.85po.net/get_file/${index}_720p.mp4/`,
        kind: 'file',
    }));
    return {
        calls,
        doc,
        medias,
        slots,
        session,
        sync(decision, currentIndex) {
            return session.sync({
                decision,
                currentIndex,
                describe: describeCard,
                mediaAt: (index) => medias[index],
                onSlot: (index, slot) => { slots.set(index, slot); },
            });
        },
        attached() {
            return doc.body.children.slice();
        },
    };
}

const decide = (currentIndex, options = {}) => Logic.directPrebufferDecision({
    currentIndex, total: 12, dwellMs: 0, ...options,
});

test('85po hidden-video window is the next 2 cards, never the media relay', () => {
    assert.equal(Logic.HIDDEN_VIDEO_PRELOAD_AHEAD, 2);
    assert.equal(Logic.hiddenVideoPreloadDistance(1, 0), true);
    assert.equal(Logic.hiddenVideoPreloadDistance(2, 0), true);
    assert.equal(Logic.hiddenVideoPreloadDistance(3, 0), false);
    assert.equal(Logic.hiddenVideoPreloadDistance(0, 0), false);
    const file = { kind: 'file', url: 'https://www.85po.net/get_file/1_720p.mp4/' };
    assert.equal(Logic.directPrebufferEligible({ sourceId: '85po', playback: file, hls: false, needsProxy: false }), true);
    const target = Logic.hiddenVideoTarget(file, { durationSec: 60, startSec: 0 });
    assert.equal(target.strategy, 'element');
    assert.equal(target.kind, 'file');
    assert.equal(target.relaySlot, false);
    assert.equal(target.eligible, true);
    assert.equal(target.fetchUrl, file.url);
    assert.equal(target.url, file.url);
    assert.doesNotMatch(target.url, /\/proxy\//);
    assert.doesNotMatch(target.fetchUrl, /\/proxy\//);
    assert.equal(Logic.usesHiddenVideoPreload(target), true);
    assert.equal(Logic.usesHiddenVideoPreload({ url: file.url, kind: 'file' }), false);
    assert.equal(Logic.hiddenVideoTarget(null), null);
});

test('85po ahead cards use at most two hidden videos and never fetch()', async () => {
    const h = harness();
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, 0, 'hidden-video preload must not call fetch()');
    const attached = h.attached();
    assert.equal(attached.length, 2);
    assert.deepEqual(attached.map((el) => el.src), [
        'https://www.85po.net/get_file/1_720p.mp4/',
        'https://www.85po.net/get_file/2_720p.mp4/',
    ]);
    for (const el of attached) {
        assert.equal(el.muted, true);
        assert.equal(el.defaultMuted, true);
        assert.equal(el.autoplay, false);
        assert.equal(el.controls, false);
        assert.equal(el.playsInline, true);
        assert.equal(el.preload, 'auto');
        assert.equal(el.tabIndex, -1);
        assert.equal(el.getAttribute('aria-hidden'), 'true');
        assert.equal(el.getAttribute('referrerpolicy'), 'no-referrer');
        assert.equal(el.playCalls, 0, 'hidden videos must not play()');
        assert.equal(el.paused, true);
        assert.match(el.style.cssText, /opacity:\s*0/);
        assert.match(el.style.cssText, /pointer-events:\s*none/);
    }
    assert.equal(h.slots.get(1) && h.slots.get(1).strategy, 'element');
    assert.equal(h.slots.get(2) && h.slots.get(2).strategy, 'element');
    assert.equal(h.slots.get(3), null);
    assert.equal(h.slots.get(4), null);
    assert.equal(h.slots.get(5), null);
    assert.ok(h.medias.slice(1, 6).every((media) => !media.src), 'card videos stay untouched');
});

test('advancing recycles hidden videos so only the new next two stay attached', async () => {
    const h = harness();
    await h.sync(decide(0), 0);
    const first = h.attached().slice();
    assert.equal(first.length, 2);
    const kept = first[1];
    await h.sync(decide(1, { previousIndex: 0 }), 1);
    assert.equal(h.calls.length, 0);
    const attached = h.attached();
    assert.equal(attached.length, 2);
    assert.deepEqual([...attached].map((el) => el.src).sort(), [
        'https://www.85po.net/get_file/2_720p.mp4/',
        'https://www.85po.net/get_file/3_720p.mp4/',
    ].sort());
    assert.equal(kept.parentNode, h.doc.body);
    assert.equal(kept.src, 'https://www.85po.net/get_file/2_720p.mp4/');
    assert.ok(!attached.some((el) => /\/1_720p/.test(el.src)), 'the current card keeps no hidden video');
    assert.equal(h.doc.videos.length, 2, 'a released element is reused for the new card');
    assert.equal(h.slots.get(1), null);
});

test('a mixed feed hides videos only for nearby 85po cards; others still Range-fetch', async () => {
    const h = harness({
        fetchImpl: rangeResponse,
        describe: async (index) => {
            if (index === 1 || index === 3 || index === 5) {
                return Logic.hiddenVideoTarget({
                    url: `https://www.85po.net/get_file/${index}_720p.mp4/`,
                    kind: 'file',
                });
            }
            return {
                url: `https://cdn.example/${index}.mp4`,
                kind: 'file',
                durationSec: 0,
                startSec: 0,
                eligible: true,
            };
        },
    });
    await h.sync(decide(0), 0);
    const attached = h.attached();
    assert.equal(attached.length, 1);
    assert.equal(attached[0].src, 'https://www.85po.net/get_file/1_720p.mp4/');
    assert.ok(!attached.some((el) => /\/3_720p|\/5_720p/.test(el.src)));
    assert.deepEqual([...new Set(h.calls.map((call) => call.url))].sort(), [
        'https://cdn.example/2.mp4',
        'https://cdn.example/4.mp4',
    ]);
    assert.ok(h.calls.every((call) => !call.range || /^bytes=/.test(call.range)));
    assert.ok(!h.calls.some((call) => /85po|\/proxy\//.test(call.url)));
});

test('cancelPending and cancelAll release hidden videos so they stop loading', async () => {
    const h = harness();
    await h.sync(decide(0), 0);
    assert.equal(h.attached().length, 2);
    h.session.cancelPending();
    assert.equal(h.attached().length, 0);
    assert.ok(h.doc.videos.every((el) => !el.src && el.paused));
    await h.sync(decide(0), 0);
    assert.equal(h.attached().length, 2);
    h.session.cancelAll();
    assert.equal(h.attached().length, 0);
    assert.ok(h.doc.videos.every((el) => !el.src && el.paused));
});

test('a 2g metadata preload uses one hidden video, not the card element or fetch()', async () => {
    const h = harness();
    const slow = Logic.directPrebufferDecision({
        currentIndex: 0, total: 12, dwellMs: 5000, constrained: true,
    });
    await h.sync(slow, 0);
    assert.equal(h.calls.length, 0);
    const attached = h.attached();
    assert.equal(attached.length, 1);
    assert.equal(attached[0].src, 'https://www.85po.net/get_file/1_720p.mp4/');
    assert.equal(attached[0].preload, 'metadata');
    assert.equal(attached[0].playCalls, 0);
    assert.equal(h.medias[1].src, '');
});

test('main.js describes eligible 85po cards as hidden-video targets, never a relay URL', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const describe = /async function describeDirectCard\(index, signal\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(describe, /Logic\.directPrebufferEligible\(\{ sourceId, playback, hls, needsProxy \}\)/);
    assert.match(describe, /return Logic\.hiddenVideoTarget\(playback,/);
    assert.doesNotMatch(describe, /relayUrl\([^)]*85po/);
    assert.doesNotMatch(describe, /mediaProxy\([^)]*85po/);
});
