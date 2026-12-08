const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Logic = require('../src/feed-logic');
const Pre = require('../src/direct-prebuffer');

test('connection and eligibility', () => {
    assert.equal(Logic.connectionConstrained(null), false);
    assert.equal(Logic.connectionConstrained({ effectiveType: '4g' }), false);
    assert.equal(Logic.connectionConstrained({ saveData: true, effectiveType: '4g' }), true);
    assert.equal(Logic.connectionConstrained({ effectiveType: '2g' }), true);
    assert.equal(Logic.connectionConstrained({ effectiveType: 'slow-2g' }), true);
    assert.equal(Logic.connectionConstrained({ effectiveType: '3g' }), true);
    assert.equal(Logic.parseClock('1:02'), 62);
    assert.equal(Logic.parseClock('1:02:03'), 3723);
    const file = { kind: 'file', url: 'https://cdn.example/a.mp4' };
    assert.equal(Logic.directPrebufferEligible({ sourceId: '85po', playback: file, hls: false, needsProxy: false }), true);
    assert.equal(Logic.directPrebufferEligible({ sourceId: 'pornhub', playback: file, hls: false, needsProxy: false }), false);
    assert.equal(Logic.directPrebufferEligible({ sourceId: '85po', playback: file, hls: true, needsProxy: false }), false);
    assert.equal(Logic.directPrebufferEligible({ sourceId: '85po', playback: file, hls: false, needsProxy: true }), false);
    assert.equal(Logic.directPrebufferEligible({ sourceId: '85po', playback: { kind: 'embed', url: 'https://example/e' }, hls: false, needsProxy: false }), false);
});

test('mp4PrefixDecodable: moov before mdat is playable; mdat-first is not', () => {
    const u32 = (n) => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
    const box = (type, payload = new Uint8Array(0)) => {
        const out = new Uint8Array(8 + payload.byteLength);
        out.set(u32(out.byteLength), 0);
        for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
        out.set(payload, 8);
        return out;
    };
    const join = (...parts) => {
        const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
        let at = 0;
        for (const part of parts) {
            out.set(part, at);
            at += part.byteLength;
        }
        return out;
    };
    const mdatHead = (size) => {
        const out = new Uint8Array(8);
        out.set(u32(size), 0);
        out.set([0x6d, 0x64, 0x61, 0x74], 4);
        return out;
    };
    const ftyp = box('ftyp', Uint8Array.of(0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0));
    const moov = box('moov', new Uint8Array(32));
    const free = box('free');
    assert.equal(Pre.mp4PrefixDecodable(join(ftyp, free, mdatHead(109226253))), false);
    assert.equal(Pre.mp4PrefixDecodable(join(ftyp, moov, mdatHead(1_000_000))), true);
    assert.equal(Pre.mp4PrefixDecodable(join(ftyp, box('mdat', new Uint8Array(16)), moov)), true);
    assert.equal(Pre.mp4PrefixDecodable(new Uint8Array(64)), null);
    assert.equal(Pre.mp4PrefixDecodable(new Uint8Array(0)), null);
    assert.equal(Pre.mp4PrefixDecodable(null), null);
});

test('byte budget uses bitrate when known, otherwise the default', () => {
    assert.equal(Logic.byteBudgetForSeconds({ capSeconds: 0 }), 0);
    assert.equal(
        Logic.byteBudgetForSeconds({ capSeconds: 10 }),
        Math.ceil((Logic.DIRECT_PREBUFFER_BITRATE / 8) * 10) + Logic.DIRECT_PREBUFFER_HEADER_BYTES
    );
    // 10_000_000 bytes over 100s = 800 kbps. 10s of media is 1_000_000 bytes, plus the header.
    assert.equal(Logic.byteBudgetForSeconds({
        durationSec: 100,
        contentLength: 10_000_000,
        capSeconds: 10,
    }), 1_000_000 + Logic.DIRECT_PREBUFFER_HEADER_BYTES);
});

test('cap is reached from buffered ranges and the dwell threshold is 3s', () => {
    const full = { length: 1, start: () => 0, end: () => 10 };
    assert.equal(Logic.capReached(full, 0, 10), true);
    assert.equal(Logic.capReached(full, 2, 10), false);
    assert.equal(Logic.bufferedAheadSeconds([[0, 9.9]], 0), 9.9);
    assert.equal(Logic.capReached([[0, 9.9]], 0, 10), false);
    const normal = Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 0, constrained: false });
    assert.equal(normal.ahead, 5);
    assert.equal(normal.capSeconds, 10);
    assert.deepEqual(normal.actions.map((action) => action.action), ['cap', 'cap', 'cap', 'cap', 'cap', 'cap']);
    const stayed = Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 2999, constrained: false });
    assert.equal(stayed.actions[0].action, 'cap');
    const promoted = Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 3000, constrained: false });
    assert.deepEqual(promoted.actions[0], { index: 0, action: 'full' });
    assert.ok(promoted.actions.slice(1).every((action) => action.action === 'cap'));
    assert.equal(Logic.DIRECT_PREBUFFER_DWELL_MS, 3000);
    assert.equal(Logic.DIRECT_PREBUFFER_AHEAD, 5);
    assert.equal(Logic.DIRECT_PREBUFFER_AHEAD, Logic.PRELOAD_NEXT);
});

test('save-data keeps a single metadata prefetch and a swipe cancels the card that was left', () => {
    const slow = Logic.directPrebufferDecision({ currentIndex: 2, total: 8, dwellMs: 5000, constrained: true });
    assert.equal(slow.metadataOnly, true);
    assert.equal(slow.capSeconds, 0);
    assert.deepEqual(slow.actions, [
        { index: 2, action: 'full' },
        { index: 3, action: 'metadata' },
    ]);
    const swipe = Logic.directPrebufferDecision({
        currentIndex: 1, total: 8, dwellMs: 0, constrained: false, previousIndex: 0,
    });
    assert.deepEqual(swipe.actions[0], { index: 0, action: 'cancel' });
    assert.deepEqual(swipe.actions.map((action) => action.index), [0, 1, 2, 3, 4, 5, 6]);
    assert.ok(swipe.actions.slice(1).every((action) => action.action === 'cap'));
    // Swiping back onto a card that is still in the next-5 window limits it, it does not cancel it.
    const back = Logic.directPrebufferDecision({
        currentIndex: 2, total: 8, dwellMs: 0, constrained: false, previousIndex: 3,
    });
    assert.equal(back.actions.some((action) => action.action === 'cancel'), false);
    assert.equal(back.actions.find((action) => action.index === 3).action, 'cap');
});

function endlessStream(state) {
    return new ReadableStream({
        pull(controller) {
            state.pulls += 1;
            controller.enqueue(new Uint8Array(8000));
        },
        cancel() { state.cancelled = true; },
    });
}

test('capFetch aborts the body once the budget is reached', async () => {
    // A 206 that sends more than the Range asked for is cut at the budget.
    const state = { pulls: 0, cancelled: false };
    const bytes = await Pre.capFetch('https://cdn.example/a.mp4', {
        budget: 10000,
        fetch: async () => new Response(endlessStream(state), {
            status: 206,
            headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-9999/8000000' },
        }),
    });
    assert.equal(bytes.byteLength, 10000);
    assert.equal(bytes.contentLength, 8000000);
    assert.equal(state.cancelled, true);
    assert.ok(state.pulls <= 3, `read ${state.pulls} chunks`);
    assert.equal(Pre.contentLengthFromHeaders({ get: (name) => (name === 'content-range' ? 'bytes 0-0/4242' : '') }, 206), 4242);
});

test('a server that ignores Range (200) is not prebuffered and its body is cancelled', async () => {
    const state = { pulls: 0, cancelled: false };
    const bytes = await Pre.capFetch('https://cdn.example/a.mp4', {
        budget: 10000,
        fetch: async () => new Response(endlessStream(state), {
            status: 200,
            headers: { 'content-type': 'video/mp4', 'content-length': '8000000' },
        }),
    });
    assert.equal(bytes, null);
    assert.equal(state.cancelled, true);
    assert.ok(state.pulls <= 2, `read ${state.pulls} chunks`);
    const probe = await Pre.probeRange('https://cdn.example/a.mp4', {
        fetch: async () => new Response(endlessStream({ pulls: 0 }), { status: 200, headers: { 'content-length': '8000000' } }),
    });
    assert.deepEqual(probe, { total: 8000000, ranged: false });
});

function fakeMedia() {
    const listeners = new Map();
    return {
        src: '',
        preload: 'none',
        currentTime: 0,
        readyState: 2,
        paused: false,
        error: null,
        dataset: {},
        played: 0,
        pauseCalls: 0,
        loaded: 0,
        getAttribute(name) { return name === 'src' ? this.src : null; },
        removeAttribute(name) { if (name === 'src') this.src = ''; },
        load() { this.loaded += 1; this.src = ''; },
        pause() { this.paused = true; this.pauseCalls += 1; },
        play() { this.paused = false; this.played += 1; return Promise.resolve(); },
        addEventListener(type, fn, options = {}) {
            listeners.set(type, fn);
            this.once = options.once;
        },
        emit(type) {
            const fn = listeners.get(type);
            if (fn) fn();
        },
    };
}

function harness(durationSec = 0) {
    const calls = [];
    const revoked = [];
    let blobs = 0;
    const medias = Array.from({ length: 10 }, () => fakeMedia());
    const session = Pre.createSession({
        fetch: async (url, init) => {
            calls.push({ url: String(url), range: init.headers.Range, signal: init.signal });
            // A CDN that honors the Range it is asked for.
            const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
            return new Response(new Uint8Array(to - from + 1), {
                status: 206,
                headers: { 'content-range': `bytes ${from}-${to}/9000000`, 'content-type': 'video/mp4' },
            });
        },
        createObjectURL: () => `blob:${blobs += 1}`,
        revokeObjectURL: (url) => { revoked.push(url); },
    });
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`,
        durationSec,
        eligible: true,
    });
    return {
        calls,
        revoked,
        medias,
        session,
        async sync(decision, currentIndex) {
            await session.sync({
                decision,
                currentIndex,
                describe,
                mediaAt: (index) => medias[index],
                onSlot: () => {},
            });
        },
    };
}

test('the next 5 cards are capped and the current card is not fetched', async () => {
    const { calls, medias, sync } = harness(0);
    const decision = Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 0, constrained: false });
    await sync(decision, 0);
    assert.equal(calls.length, 5);
    assert.deepEqual(calls.map((call) => call.url), [
        'https://cdn.example/1.mp4',
        'https://cdn.example/2.mp4',
        'https://cdn.example/3.mp4',
        'https://cdn.example/4.mp4',
        'https://cdn.example/5.mp4',
    ]);
    const budget = Logic.byteBudgetForSeconds({ capSeconds: 10 });
    for (const call of calls) assert.equal(call.range, `bytes=0-${budget - 1}`);
    for (const index of [1, 2, 3, 4, 5]) {
        assert.match(medias[index].src, /^blob:/);
        assert.equal(medias[index].preload, 'auto');
        assert.equal(Logic.warmDirectSrc({ blobUrl: medias[index].src, promoted: false }, medias[index].src), medias[index].src);
    }
    assert.equal(medias[0].src, '');
});

test('staying 3s promotes the current blob to the full URL and leaves the others capped', async () => {
    const { calls, medias, revoked, sync } = harness(0);
    await sync(Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 0, constrained: false }), 0);
    const before = calls.length;
    medias[1].currentTime = 4;
    medias[1].paused = false;
    const blob = medias[1].src;
    await sync(Logic.directPrebufferDecision({
        currentIndex: 1, total: 8, dwellMs: 3000, constrained: false, previousIndex: 0,
    }), 1);
    assert.equal(medias[1].src, 'https://cdn.example/1.mp4');
    assert.equal(medias[1].preload, 'auto');
    assert.equal(medias[1].dataset.prebufferFull, '1');
    medias[1].emit('loadedmetadata');
    assert.equal(medias[1].currentTime, 4);
    assert.equal(medias[1].played, 1);
    assert.equal(medias[1].paused, false);
    assert.deepEqual(revoked, [blob]);
    // Cards 2 and 3 were already capped and stay that way: no second full-file fetch.
    assert.ok(calls.slice(before).every((call) => !call.url.endsWith('/2.mp4') && !call.url.endsWith('/3.mp4')));
    assert.match(medias[2].src, /^blob:/);
    assert.match(medias[3].src, /^blob:/);
});

test('a paused card stays paused when its blob is promoted to the full URL', async () => {
    const { medias, sync } = harness(0);
    await sync(Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 0, constrained: false }), 0);
    medias[1].paused = true;
    medias[1].currentTime = 4;
    await sync(Logic.directPrebufferDecision({
        currentIndex: 1, total: 8, dwellMs: 3000, constrained: false, previousIndex: 0,
    }), 1);
    medias[1].emit('loadedmetadata');
    assert.equal(medias[1].src, 'https://cdn.example/1.mp4');
    assert.equal(medias[1].currentTime, 4);
    assert.equal(medias[1].played, 0);
    assert.equal(medias[1].paused, true);
});

test('swiping back pauses the card that was playing and keeps its buffer', async () => {
    const { medias, sync } = harness(0);
    await sync(Logic.directPrebufferDecision({ currentIndex: 1, total: 8, dwellMs: 0, constrained: false }), 1);
    const blob = medias[2].src;
    medias[2].paused = false;
    medias[2].pauseCalls = 0;
    await sync(Logic.directPrebufferDecision({
        currentIndex: 1, total: 8, dwellMs: 0, constrained: false, previousIndex: 2,
    }), 1);
    assert.equal(medias[2].paused, true);
    assert.equal(medias[2].pauseCalls, 1);
    assert.equal(medias[2].src, blob);
});

test('swiping away aborts the capped download of the card that was left', async () => {
    const { calls, medias, revoked, sync } = harness(0);
    await sync(Logic.directPrebufferDecision({ currentIndex: 0, total: 10, dwellMs: 0, constrained: false }), 0);
    const left = calls.filter((call) => call.url.endsWith('/1.mp4'));
    assert.equal(left.length, 1);
    const blobs = [1, 2, 3].map((index) => medias[index].src);
    await sync(Logic.directPrebufferDecision({
        currentIndex: 5, total: 10, dwellMs: 0, constrained: false, previousIndex: 0,
    }), 5);
    assert.equal(left[0].signal.aborted, true);
    for (const url of blobs) assert.equal(revoked.includes(url), true);
    assert.equal(calls.some((call) => call.url.endsWith('/6.mp4')), true);
    assert.equal(calls.some((call) => call.url.endsWith('/7.mp4')), true);
    assert.equal(calls.some((call) => call.url.endsWith('/8.mp4')), true);
});

test('save-data fetches nothing and only sets metadata on the next card', async () => {
    const { calls, medias, sync } = harness(0);
    await sync(Logic.directPrebufferDecision({ currentIndex: 0, total: 8, dwellMs: 0, constrained: true }), 0);
    assert.equal(calls.length, 0);
    assert.equal(medias[1].preload, 'metadata');
    assert.equal(medias[1].src, 'https://cdn.example/1.mp4');
    assert.equal(medias[2].src, '');
    assert.equal(medias[0].src, '');
});

test('a playing element stops extra buffering at the cap until it is promoted', () => {
    const media = fakeMedia();
    media.buffered = { length: 1, start: () => 0, end: () => 10 };
    media.currentTime = 0;
    assert.equal(Logic.suspendIfOverCap(media, 10), true);
    assert.equal(media.preload, 'none');
    Logic.resumeFullBuffer(media);
    assert.equal(media.preload, 'auto');
    assert.equal(media.dataset.prebufferFull, '1');
    media.preload = 'auto';
    assert.equal(Logic.suspendIfOverCap(media, 10), false, 'a promoted video is not capped again');
});

test('main.js starts the direct cap with the feed and keeps the Pornhub offset', () => {
    // The git index is LF; a Windows working tree may be CRLF. Match the
    // committed text so the \n in the patterns below holds on both.
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /primeDirectPrebuffer\(0\)/);
    assert.match(main, /primeDirectPrebuffer\(index, Logic\.DIRECT_PREBUFFER_DWELL_MS\)/);
    // Ranking feeds: only the capped prebuffer (no uncapped iframe ahead).
    assert.match(main, /if \(prebufferFeedActive\(\)\) \{\n\s+primeDirectPrebuffer\(index\);\n\s+return;\n\s+\}/);
    // Ahead preloads wait for the card on screen to start.
    assert.match(main, /afterCurrentStarts\(card, index, \(\) => preloadAhead\(index\)\)/);
    assert.match(main, /sourceId === 'pornhub' && offset > 0/);
    assert.match(main, /holdsWarmMedia\(card, mode, playback\)/);
    assert.match(main, /else pauseRetainedCard\(other\)/);
    const page = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.match(page, /\/src\/direct-prebuffer\.js/);
});
