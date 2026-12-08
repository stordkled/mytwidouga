// Ahead-card preloads: the next 5 cards, about the first 10 seconds each,
// never ahead of the card on screen, reduced on slow connections, and aimed
// at the same URLs (CDN or media origin) the player will ask for.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Logic = require('../src/feed-logic');
const Pre = require('../src/direct-prebuffer');

const ROOT = path.join(__dirname, '..');
const MEDIA = 'https://media.twishorts.stream';
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeMedia() {
    return {
        src: '',
        preload: 'none',
        currentTime: 0,
        paused: true,
        dataset: {},
        getAttribute(name) { return name === 'src' ? this.src : null; },
        removeAttribute(name) { if (name === 'src') this.src = ''; },
        load() { this.src = ''; },
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); },
        addEventListener() {},
    };
}

function abortError() {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
}

function rangeLength(init) {
    const range = init && init.headers && init.headers.Range;
    const match = /^bytes=0-(\d+)$/.exec(range || '');
    return match ? Number(match[1]) + 1 : 4000;
}

// fetchMode: 'fast' answers with the requested Range length, 'slow' waits a
// few ms first, 'hang' never answers until aborted, 'cors' fails like a
// cross-origin fetch without CORS headers, 'norange' answers 200 (Range
// ignored).
function harness({ fetchMode = 'fast', describe, maxBytes, cards = 30, canResume, onHandoffError, timers } = {}) {
    const calls = [];
    const revoked = [];
    const slots = new Map();
    let blobs = 0;
    let active = 0;
    let peak = 0;
    const medias = Array.from({ length: cards }, () => fakeMedia());
    const session = Pre.createSession({
        fetch: (url, init = {}) => {
            calls.push({ url: String(url), range: init.headers && init.headers.Range, signal: init.signal });
            if (fetchMode === 'cors') return Promise.reject(new TypeError('Failed to fetch'));
            if (fetchMode === 'norange') {
                return Promise.resolve(new Response(new Uint8Array(rangeLength(init)), { status: 200 }));
            }
            if (fetchMode === 'hang') {
                return new Promise((resolve, reject) => {
                    if (init.signal) init.signal.addEventListener('abort', () => reject(abortError()));
                });
            }
            active += 1;
            peak = Math.max(peak, active);
            const answer = () => {
                active -= 1;
                if (init.signal && init.signal.aborted) throw abortError();
                const text = typeof describe === 'function' && describe.respond ? describe.respond(String(url)) : null;
                if (text != null) return new Response(text, { status: 200 });
                return new Response(new Uint8Array(rangeLength(init)), {
                    status: 206,
                    headers: { 'content-range': `bytes 0-0/90000000`, 'content-type': 'video/mp4' },
                });
            };
            return fetchMode === 'slow' ? tick(5).then(answer) : Promise.resolve().then(answer);
        },
        createObjectURL: () => `blob:${blobs += 1}`,
        revokeObjectURL: (url) => { revoked.push(url); },
        maxBytes,
        canResume,
        onHandoffError,
        ...(timers || {}),
    });
    const describeCard = describe || (async (index) => ({
        url: `https://cdn.example/${index}.mp4`,
        kind: 'file',
        durationSec: 0,
        startSec: 0,
        eligible: true,
    }));
    return {
        calls,
        revoked,
        medias,
        slots,
        session,
        peak: () => peak,
        sync(decision, currentIndex) {
            return session.sync({
                decision,
                currentIndex,
                describe: describeCard,
                mediaAt: (index) => medias[index],
                onSlot: (index, slot) => { slots.set(index, slot); },
            });
        },
    };
}

const decide = (currentIndex, options = {}) => Logic.directPrebufferDecision({
    currentIndex, total: 30, dwellMs: 0, ...options,
});

test('look-ahead depth is 5 cards and exported', () => {
    assert.equal(Logic.PRELOAD_NEXT, 5);
    assert.equal(Logic.preloadPolicy(null).ahead, 5);
    const decision = decide(3, { policy: Logic.preloadPolicy({ effectiveType: '4g' }) });
    assert.equal(decision.ahead, 5);
    assert.deepEqual(decision.actions.filter((a) => a.action === 'cap' && a.index !== 3).map((a) => a.index), [4, 5, 6, 7, 8]);
    // Near the end of the feed only the cards that exist.
    assert.equal(Logic.directPrebufferDecision({ currentIndex: 0, total: 3 }).ahead, 2);
    // A policy can never ask for more than PRELOAD_NEXT.
    assert.equal(decide(0, { policy: { mode: 'cap', ahead: 50, concurrency: 2 } }).ahead, 5);
});

test('about 10 seconds: byte budget from bitrate, default bitrate, start offset, per-card and total caps', () => {
    const header = Logic.DIRECT_PREBUFFER_HEADER_BYTES;
    // Unknown bitrate: 1.5 Mbps default for 10 s.
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10 }), Math.ceil((1500000 / 8) * 10) + header);
    // 60 MB over 300 s = 1.6 Mbps -> 2 MB for 10 s.
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, durationSec: 300, contentLength: 60_000_000 }), 2_000_000 + header);
    // The start offset (Pornhub 5 s) is applied on play; it is not part of
    // the preload limit, so the budget stays the first ~10 s.
    assert.equal(
        Logic.preloadByteBudget({ capSeconds: 10, startSec: 5 }),
        Logic.byteBudgetForSeconds({ capSeconds: 10 })
    );
    assert.equal(
        Logic.preloadByteBudget({ capSeconds: 10, startSec: 5, durationSec: 300, contentLength: 60_000_000 }),
        2_000_000 + header
    );
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, startSec: 0 }), Logic.preloadByteBudget({ capSeconds: 10 }));
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, startSec: -3 }), Logic.preloadByteBudget({ capSeconds: 10 }));
    // A very high bitrate is held to one card's share.
    assert.equal(
        Logic.preloadByteBudget({ capSeconds: 10, durationSec: 10, contentLength: 500_000_000 }),
        Logic.PRELOAD_MAX_CARD_BYTES
    );
    // Only what is left of the total, and nothing when that is too small.
    const want = Logic.preloadByteBudget({ capSeconds: 10 });
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, usedBytes: Logic.PRELOAD_MAX_BYTES - 300_000 }), 300_000);
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, usedBytes: Logic.PRELOAD_MAX_BYTES - 1000 }), 0);
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, usedBytes: 0, maxBytes: want }), want);
    assert.equal(Logic.preloadByteBudget({ capSeconds: 0 }), 0);
});

test('slow connections reduce preloading (pure policy)', () => {
    assert.deepEqual(Logic.preloadPolicy({ saveData: true, effectiveType: '4g' }), { mode: 'none', ahead: 0, concurrency: 0, reason: 'save-data' });
    assert.deepEqual(Logic.preloadPolicy({ effectiveType: '2g' }), { mode: 'metadata', ahead: 1, concurrency: 1, reason: '2g' });
    assert.deepEqual(Logic.preloadPolicy({ effectiveType: 'slow-2g' }), { mode: 'metadata', ahead: 1, concurrency: 1, reason: 'slow-2g' });
    assert.deepEqual(Logic.preloadPolicy({ effectiveType: '3g' }), { mode: 'cap', ahead: 2, concurrency: 1, reason: '3g' });
    assert.equal(Logic.preloadPolicy({ effectiveType: '4g' }).ahead, 5);
    assert.equal(Logic.preloadPolicy({}).ahead, 5);
    assert.equal(Logic.preloadPolicy('nope').ahead, 5);
    assert.notEqual(Logic.preloadPolicyKey(Logic.preloadPolicy({ effectiveType: '3g' })), Logic.preloadPolicyKey(Logic.preloadPolicy(null)));

    const saveData = decide(4, { policy: Logic.preloadPolicy({ saveData: true }) });
    assert.deepEqual(saveData.actions, [{ index: 4, action: 'full' }], 'save-data: nothing ahead, not even metadata');
    assert.equal(saveData.capSeconds, 0);
    const twoG = decide(4, { policy: Logic.preloadPolicy({ effectiveType: '2g' }) });
    assert.deepEqual(twoG.actions, [{ index: 4, action: 'full' }, { index: 5, action: 'metadata' }]);
    const threeG = decide(4, { policy: Logic.preloadPolicy({ effectiveType: '3g' }) });
    assert.deepEqual(threeG.actions.slice(1), [{ index: 5, action: 'cap' }, { index: 6, action: 'cap' }]);
    assert.equal(threeG.concurrency, 1);
});

test('save-data fetches nothing and a connection change re-plans the window', async () => {
    const h = harness();
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, 5);
    const blobs = [1, 2, 3, 4, 5].map((index) => h.medias[index].src);
    await h.sync(decide(0, { policy: Logic.preloadPolicy({ saveData: true }) }), 0);
    assert.equal(h.calls.length, 5, 'no new request');
    for (const url of blobs) assert.ok(h.revoked.includes(url));
    for (const index of [1, 2, 3, 4, 5]) assert.equal(h.medias[index].src, '');
    assert.equal(h.session.stats().bytes, 0);
    // 3g keeps the next 2 only.
    const g = harness();
    await g.sync(decide(0), 0);
    await g.sync(decide(0, { policy: Logic.preloadPolicy({ effectiveType: '3g' }) }), 0);
    assert.match(g.medias[1].src, /^blob:/);
    assert.match(g.medias[2].src, /^blob:/);
    assert.equal(g.medias[3].src, '');
    assert.equal(g.session.stats().slots, 2);
});

test('nothing new is fetched until the current card has started, and in-flight prefixes yield to it', async () => {
    const h = harness({ fetchMode: 'hang' });
    // Feed rendered, first card not playing yet: hold.
    await h.sync(decide(0, { started: false }), 0);
    assert.equal(h.calls.length, 0);
    // Card 0 plays: prefixes start (2 at a time).
    const running = h.sync(decide(0), 0);
    await tick();
    assert.deepEqual(h.calls.map((call) => call.url), ['https://cdn.example/1.mp4', 'https://cdn.example/2.mp4']);
    // Swipe to card 1 before they finish: card 1's own prefix and card 2's
    // are aborted so card 1's ladder has the network to itself.
    await h.sync(decide(1, { started: false, previousIndex: 0 }), 1);
    assert.equal(h.calls[0].signal.aborted, true);
    assert.equal(h.calls[1].signal.aborted, true);
    await running;
    await tick();
    assert.equal(h.calls.length, 2, 'queued prefixes for the old window never start');
});

test('swiping away cancels the in-flight prefetches (AbortController)', async () => {
    const h = harness({ fetchMode: 'hang' });
    const first = h.sync(decide(0), 0);
    await tick();
    const started = h.calls.slice();
    assert.equal(started.length, 2);
    const second = h.sync(decide(10, { previousIndex: 0 }), 10);
    await tick();
    for (const call of started) assert.equal(call.signal.aborted, true);
    assert.ok(h.calls.slice(2).every((call) => /\/1[1-5]\.mp4$/.test(call.url)), 'only the new window is fetched');
    h.session.cancelAll();
    await Promise.all([first, second]);
    for (const call of h.calls) assert.equal(call.signal.aborted, true);
});

test('at most 2 prefetches run at once, nearest card first; relay files one at a time', async () => {
    const h = harness({ fetchMode: 'slow' });
    await h.sync(decide(0), 0);
    assert.equal(h.peak(), 2);
    assert.deepEqual(new Set(h.calls.slice(0, 2).map((call) => call.url)), new Set(['https://cdn.example/1.mp4', 'https://cdn.example/2.mp4']));
    assert.equal(h.calls[h.calls.length - 1].url, 'https://cdn.example/5.mp4');
    assert.equal(h.calls.length, 5);

    const slow = harness({ fetchMode: 'slow' });
    await slow.sync(decide(0, { policy: Logic.preloadPolicy({ effectiveType: '3g' }) }), 0);
    assert.equal(slow.peak(), 1);
    assert.equal(slow.calls.length, 2);

    const relay = harness({
        fetchMode: 'slow',
        describe: async (index) => ({
            url: Logic.relayUrl(MEDIA, 'media', 'tokyomotion', `https://cdn.example/${index}.mp4`),
            kind: 'file',
            relaySlot: true,
            durationSec: 0,
            eligible: true,
        }),
    });
    await relay.sync(decide(0), 0);
    assert.equal(relay.peak(), 1);
    assert.equal(relay.calls.length, 5);
});

test('the limiter runs lowest priority first and never more than its limit', async () => {
    const limiter = Pre.createLimiter(2);
    const order = [];
    let running = 0;
    let peak = 0;
    const job = (name) => async () => {
        running += 1;
        peak = Math.max(peak, running);
        order.push(name);
        await tick(2);
        running -= 1;
    };
    await Promise.all([5, 1, 4, 2, 3].map((priority) => limiter.run(job(priority), priority)));
    assert.equal(peak, 2);
    // 5 and 1 take the two free places at once; the queued rest go in priority order.
    assert.deepEqual(order, [5, 1, 2, 3, 4]);
});

test('HLS: only the playlist and the first segments covering ~10 s', () => {
    const media = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MAP:URI="init.mp4"']
        .concat(...Array.from({ length: 8 }, (_, i) => ['#EXTINF:4.0,', `seg-${i}.m4s`]))
        .concat('#EXT-X-ENDLIST').join('\n');
    const base = `${MEDIA}/hls/index.m3u8`;
    const plan = Logic.hlsPreloadPlan(media, base, { seconds: 10 });
    assert.deepEqual(plan.urls, [`${MEDIA}/hls/init.mp4`, `${MEDIA}/hls/seg-0.m4s`, `${MEDIA}/hls/seg-1.m4s`, `${MEDIA}/hls/seg-2.m4s`]);
    assert.equal(plan.segments, 3);
    assert.equal(plan.seconds, 12);
    // A 5 s start offset moves the window to 5..15 s.
    const late = Logic.hlsPreloadPlan(media, base, { seconds: 10, startSec: 5 });
    assert.deepEqual(late.urls.slice(1), [`${MEDIA}/hls/seg-1.m4s`, `${MEDIA}/hls/seg-2.m4s`, `${MEDIA}/hls/seg-3.m4s`]);
    // Long segments: one is enough; a segment cap holds for tiny ones.
    const long = '#EXTM3U\n#EXTINF:12,\na.ts\n#EXTINF:12,\nb.ts\n';
    assert.deepEqual(Logic.hlsPreloadPlan(long, 'https://cdn.example/x/p.m3u8', { seconds: 10 }).urls, ['https://cdn.example/x/a.ts']);
    // Half-second segments still cover the whole 10 s (20 segments).
    const tiny = `#EXTM3U\n${Array.from({ length: 40 }, (_, i) => `#EXTINF:0.5,\nt${i}.ts`).join('\n')}`;
    const tinyPlan = Logic.hlsPreloadPlan(tiny, 'https://cdn.example/p.m3u8', { seconds: 10 });
    assert.equal(tinyPlan.segments, 20);
    assert.equal(tinyPlan.seconds, 10);
    // The segment cap is only a safety net for near-zero EXTINF values.
    const dust = `#EXTM3U\n${Array.from({ length: 200 }, (_, i) => `#EXTINF:0.01,\nd${i}.ts`).join('\n')}`;
    assert.equal(Logic.hlsPreloadPlan(dust, 'https://cdn.example/p.m3u8', { seconds: 10 }).urls.length, Logic.HLS_PRELOAD_MAX_SEGMENTS);
    assert.ok(Logic.HLS_PRELOAD_MAX_SEGMENTS >= 20);
    // Master playlist: follow the first variant (where hls.js starts).
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\nhigh/index.m3u8\n';
    assert.deepEqual(Logic.hlsPreloadPlan(master, 'https://cdn.example/v/master.m3u8'), { variant: 'https://cdn.example/v/low/index.m3u8' });
    // Byte-range playlists: only the slices covering ~10 s, never the file.
    const ranged = [
        '#EXTM3U', '#EXT-X-MAP:URI="all.mp4",BYTERANGE="800@0"',
        '#EXTINF:4,', '#EXT-X-BYTERANGE:1000@800', 'all.mp4',
        '#EXTINF:4,', '#EXT-X-BYTERANGE:1200', 'all.mp4',
        '#EXTINF:4,', '#EXT-X-BYTERANGE:900', 'all.mp4',
        '#EXTINF:4,', '#EXT-X-BYTERANGE:1100', 'all.mp4',
        '#EXT-X-ENDLIST',
    ].join('\n');
    const slices = Logic.hlsPreloadPlan(ranged, 'https://cdn.example/v/p.m3u8', { seconds: 10 });
    assert.deepEqual(slices.requests, [
        { url: 'https://cdn.example/v/all.mp4', range: 'bytes=0-799', init: true },
        { url: 'https://cdn.example/v/all.mp4', range: 'bytes=800-1799' },
        { url: 'https://cdn.example/v/all.mp4', range: 'bytes=1800-2999' },
        { url: 'https://cdn.example/v/all.mp4', range: 'bytes=3000-3899' },
    ]);
    assert.equal(slices.segments, 3);
    // From the 5 s offset the implicit offsets still follow every slice.
    const lateSlices = Logic.hlsPreloadPlan(ranged, 'https://cdn.example/v/p.m3u8', { seconds: 4, startSec: 5 });
    assert.deepEqual(lateSlices.requests.map((r) => r.range), ['bytes=0-799', 'bytes=1800-2999', 'bytes=3000-3899']);
    // A length with no offset and no previous slice of that file: unusable.
    assert.equal(Logic.hlsPreloadPlan('#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000\nall.ts\n', 'https://cdn.example/p.m3u8'), null);
    assert.deepEqual(Logic.hlsByteRange('1000@0'), { offset: 0, length: 1000, header: 'bytes=0-999' });
    assert.equal(Logic.hlsByteRange('0@0'), null);
    // Plain playlists carry an empty Range per request.
    assert.deepEqual(plan.requests[1], { url: `${MEDIA}/hls/seg-0.m4s`, range: '' });
    assert.equal(Logic.hlsPreloadPlan('<html>', 'https://cdn.example/p.m3u8'), null);
});

test('HLS: one-second segments get the full 10 s, and init segments only for picked segments', () => {
    const oneSec = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n${Array.from({ length: 30 }, (_, i) => `#EXTINF:1.0,\ns${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const plan = Logic.hlsPreloadPlan(oneSec, 'https://cdn.example/v/p.m3u8', { seconds: 10 });
    assert.equal(plan.segments, 10);
    assert.equal(plan.seconds, 10);
    assert.deepEqual(plan.urls, Array.from({ length: 10 }, (_, i) => `https://cdn.example/v/s${i}.ts`));
    // From the Pornhub 5 s offset: 5..15 s, still 10 segments.
    const late = Logic.hlsPreloadPlan(oneSec, 'https://cdn.example/v/p.m3u8', { seconds: 10, startSec: 5 });
    assert.equal(late.urls[0], 'https://cdn.example/v/s5.ts');
    assert.equal(late.segments, 10);

    // Two 5 s segments, then a discontinuity with its own init file: the
    // third segment is outside the 10 s window, so is its init.
    const switched = [
        '#EXTM3U', '#EXT-X-MAP:URI="init-a.mp4"',
        '#EXTINF:5,', 'a0.m4s', '#EXTINF:5,', 'a1.m4s',
        '#EXT-X-DISCONTINUITY', '#EXT-X-MAP:URI="init-b.mp4"',
        '#EXTINF:5,', 'b0.m4s', '#EXT-X-ENDLIST',
    ].join('\n');
    assert.deepEqual(Logic.hlsPreloadPlan(switched, 'https://cdn.example/v/p.m3u8', { seconds: 10 }).urls, [
        'https://cdn.example/v/init-a.mp4', 'https://cdn.example/v/a0.m4s', 'https://cdn.example/v/a1.m4s',
    ]);
    // A window that spans the discontinuity takes each init once, before
    // the first segment that uses it.
    assert.deepEqual(Logic.hlsPreloadPlan(switched, 'https://cdn.example/v/p.m3u8', { seconds: 10, startSec: 6 }).urls, [
        'https://cdn.example/v/init-a.mp4', 'https://cdn.example/v/a1.m4s',
        'https://cdn.example/v/init-b.mp4', 'https://cdn.example/v/b0.m4s',
    ]);
    // An unusable init that no picked segment needs does not void the plan;
    // one that a picked segment needs does.
    const badLater = '#EXTM3U\n#EXTINF:12,\na.ts\n#EXT-X-MAP:URI="x.mp4",BYTERANGE="bad"\n#EXTINF:4,\nb.ts\n';
    assert.deepEqual(Logic.hlsPreloadPlan(badLater, 'https://cdn.example/p.m3u8', { seconds: 10 }).urls, ['https://cdn.example/a.ts']);
    const badFirst = '#EXTM3U\n#EXT-X-MAP:URI="x.mp4",BYTERANGE="bad"\n#EXTINF:4,\nb.ts\n';
    assert.equal(Logic.hlsPreloadPlan(badFirst, 'https://cdn.example/p.m3u8', { seconds: 10 }), null);
});

test('HLS warming: byte-range slices with Range, no-store segments held in memory, relative URIs follow a redirect', async () => {
    const calls = [];
    const ranged = '#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@0\nall.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000\nall.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000\nall.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000\nall.ts\n#EXT-X-ENDLIST\n';
    const sliceOf = (range) => {
        const [first, last] = /^bytes=(\d+)-(\d+)$/.exec(range).slice(1).map(Number);
        return { first, last };
    };
    const fetchRanged = async (url, init = {}) => {
        const range = init.headers && init.headers.Range;
        calls.push({ url, range });
        if (/\.m3u8$/.test(url)) return new Response(ranged, { status: 200 });
        const { first, last } = sliceOf(range);
        return new Response(new Uint8Array(last - first + 1), { status: 206, headers: { 'content-range': `bytes ${first}-${last}/4000` } });
    };
    const warmed = await Pre.warmHls('https://cdn.example/v/p.m3u8', { seconds: 10, fetch: fetchRanged });
    assert.equal(warmed.urls.length, 3);
    assert.equal(warmed.bytes, 3000);
    assert.deepEqual(calls.slice(1).map((call) => call.range), ['bytes=0-999', 'bytes=1000-1999', 'bytes=2000-2999']);

    // A CDN that answers 206 but ignores the range end (sends the rest of
    // the file): each slice is still read only up to its own length.
    let streamed = 0;
    const overlong = await Pre.warmHls('https://cdn.example/v/p.m3u8', {
        seconds: 10,
        fetch: async (url, init = {}) => {
            if (/\.m3u8$/.test(url)) return new Response(ranged, { status: 200 });
            const { first } = sliceOf(init.headers.Range);
            const total = 5000;
            let sent = 0;
            const body = new ReadableStream({
                pull(controller) {
                    if (sent >= total - first) { controller.close(); return; }
                    const chunk = Math.min(250, total - first - sent);
                    sent += chunk;
                    streamed += chunk;
                    controller.enqueue(new Uint8Array(chunk));
                },
            });
            return new Response(body, { status: 206, headers: { 'content-range': `bytes ${first}-${total - 1}/${total}` } });
        },
    });
    assert.equal(overlong.urls.length, 3);
    assert.equal(overlong.bytes, 3000, 'three 1,000-byte slices, not the tail of the file');
    assert.ok(streamed <= 3000 + 3 * 250 * 2, `read stops at each slice end (${streamed} bytes pulled)`);
    // A 206 that starts somewhere else is not that slice: warming stops.
    const shifted = await Pre.warmHls('https://cdn.example/v/p.m3u8', {
        seconds: 10,
        fetch: async (url) => {
            if (/\.m3u8$/.test(url)) return new Response(ranged, { status: 200 });
            return new Response(new Uint8Array(1000), { status: 206, headers: { 'content-range': 'bytes 0-999/4000' } });
        },
    });
    assert.equal(shifted.urls.length, 1);

    // A no-store segment is read and kept in memory (`held`): the HTTP
    // cache would not keep it, so the page hands these bytes to hls.js.
    // Cacheable segments only warm the HTTP cache.
    const noStore = [];
    const plain = `#EXTM3U\n${Array.from({ length: 5 }, (_, i) => `#EXTINF:4,\ns${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const partly = await Pre.warmHls('https://cdn.example/v/q.m3u8', {
        seconds: 10,
        fetch: async (url) => {
            noStore.push(url);
            if (/\.m3u8$/.test(url)) return new Response(plain, { status: 200 });
            const headers = /s1\.ts$/.test(url) ? { 'cache-control': 'private, no-store' } : { 'cache-control': 'max-age=600' };
            return new Response(new Uint8Array(10), { status: 200, headers });
        },
    });
    assert.deepEqual(partly.urls, ['https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts', 'https://cdn.example/v/s2.ts']);
    assert.equal(partly.skipped, 0);
    assert.equal(partly.bytes, 30);
    assert.deepEqual(partly.held.map((item) => item.url), ['https://cdn.example/v/s1.ts'], 'only the no-store segment is held');
    assert.equal(partly.held[0].bytes.byteLength, 10);
    assert.deepEqual(noStore, [
        'https://cdn.example/v/q.m3u8', 'https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts', 'https://cdn.example/v/s2.ts',
    ], 'the ~10 s window and nothing more');
    // A playlist-proxy VOD whose segments are all no-store: the opening
    // segments are warmed into memory, not cancelled.
    const allNoStore = [];
    const all = await Pre.warmHls('https://media.twishorts.stream/proxy/playlist?source=x&url=p.m3u8', {
        seconds: 10,
        fetch: async (url) => {
            allNoStore.push(url);
            if (/playlist/.test(url)) return new Response(plain.replace(/s(\d)\.ts/g, 'https://cdn.example/v/s$1.ts'), { status: 200 });
            return new Response(new Uint8Array(10), { status: 200, headers: { 'cache-control': 'no-store' } });
        },
    });
    assert.equal(allNoStore.length, 4, 'the playlist and the first three segments');
    assert.equal(all.held.length, 3);
    assert.equal(all.bytes, 30);
    // A no-store (live) playlist: no segments at all.
    const live = [];
    assert.equal(await Pre.warmHls('https://cdn.example/v/live.m3u8', {
        seconds: 10,
        fetch: async (url) => {
            live.push(url);
            return new Response(plain, { status: 200, headers: { 'cache-control': 'no-store' } });
        },
    }), null);
    assert.equal(live.length, 1);

    // The playlist moved (redirect): its relative URIs resolve against
    // where it really came from.
    const moved = [];
    await Pre.warmHls('https://old.example/a/p.m3u8', {
        seconds: 4,
        fetch: async (url) => {
            moved.push(url);
            if (/\.m3u8$/.test(url)) {
                const res = new Response(plain, { status: 200 });
                Object.defineProperty(res, 'url', { value: 'https://new.example/b/p.m3u8' });
                return res;
            }
            return new Response(new Uint8Array(10), { status: 200 });
        },
    });
    assert.equal(moved[1], 'https://new.example/b/s0.ts');
});

test('an HLS card fetches the relay playlist, its variant and the first segments, nothing more', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/master.m3u8');
    const describe = async (index) => (index === 1 ? {
        url: playlistUrl, kind: 'hls', relaySlot: false, durationSec: 60, startSec: 0, eligible: true,
    } : null);
    describe.respond = (url) => {
        if (url === playlistUrl) return '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://cdn.example/v/low.m3u8\n';
        if (url === 'https://cdn.example/v/low.m3u8') {
            return `#EXTM3U\n${Array.from({ length: 10 }, (_, i) => `#EXTINF:4,\nhttps://cdn.example/v/s${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
        }
        return null;
    };
    const h = harness({ describe });
    await h.sync(decide(0), 0);
    assert.deepEqual(h.calls.map((call) => call.url), [
        playlistUrl,
        'https://cdn.example/v/low.m3u8',
        'https://cdn.example/v/s0.ts',
        'https://cdn.example/v/s1.ts',
        'https://cdn.example/v/s2.ts',
    ]);
    const slot = h.session.get(1);
    assert.equal(slot.warmed, true);
    assert.equal(slot.blobUrl, null, 'HLS warms the HTTP cache, it does not hold a blob');
    assert.equal(h.medias[1].src, '', 'hls.js still owns the element');
});

test('preload URLs target the media origin with the player\'s own URL builder', () => {
    assert.equal(Logic.relayOriginFrom({ mediaOrigin: MEDIA }), MEDIA);
    assert.equal(Logic.relayOriginFrom({ mediaOrigin: `${MEDIA}/x` }), '');
    assert.equal(Logic.relayOriginFrom({}), '');
    const file = { kind: 'file', url: 'https://cdn.example/v.mp4' };
    const hls = { kind: 'hls', url: 'https://cdn.example/v.m3u8' };
    const proxied = Logic.preloadTarget({ mode: 'proxy', playback: file, sourceId: 'tokyomotion', origin: MEDIA });
    assert.equal(proxied.url, `${MEDIA}/proxy/media?source=tokyomotion&url=${encodeURIComponent(file.url)}`);
    assert.equal(proxied.relaySlot, true);
    assert.equal(proxied.url, Logic.relayUrl(MEDIA, 'media', 'tokyomotion', file.url));
    // The bytes come from the relay's separate prefix pool (lib/proxy.js),
    // so the default two-stream per-viewer limit still allows it and the
    // playing video's slots are never taken.
    assert.equal(proxied.fetchUrl, `${proxied.url}&prefix=1`);
    assert.equal(proxied.fetchUrl, Logic.relayPrefixUrl(proxied.url));
    assert.ok(proxied.fetchUrl.startsWith(`${MEDIA}/proxy/media?`), 'media origin, not the page host');
    const playlist = Logic.preloadTarget({ mode: 'playlist-proxy', playback: hls, sourceId: 'twivideo', hls: true, origin: MEDIA });
    assert.equal(playlist.url, `${MEDIA}/proxy/playlist?source=twivideo&url=${encodeURIComponent(hls.url)}`);
    assert.equal(playlist.fetchUrl, playlist.url);
    assert.equal(playlist.kind, 'hls');
    // Direct steps fetch the CDN URL itself (no relay, no page host).
    assert.deepEqual(
        Logic.preloadTarget({ mode: 'direct', playback: file, sourceId: '85po', origin: MEDIA }),
        { url: file.url, fetchUrl: file.url, kind: 'file', relaySlot: false }
    );
    const relayHls = Logic.relayUrl(MEDIA, 'media', 'pornhub', hls.url);
    assert.deepEqual(
        Logic.preloadTarget({ mode: 'proxy', playback: hls, sourceId: 'pornhub', hls: true, needsProxy: true, origin: MEDIA }),
        { url: relayHls, fetchUrl: relayHls, kind: 'hls', relaySlot: true }
    );
    // Embeds and IP-bound direct steps cannot preload.
    assert.equal(Logic.preloadTarget({ mode: 'embed', playback: file, origin: MEDIA }), null);
    assert.equal(Logic.relayStreamsPerViewer({ maxProxyStreams: 3 }), Logic.DEFAULT_PROXY_STREAMS_PER_CLIENT);
    assert.equal(Logic.relayStreamsPerViewer({ maxProxyStreams: 3, maxProxyStreamsPerClient: 5 }), 3);
    assert.equal(Logic.relayStreamsPerViewer({ maxProxyStreams: 5, maxProxyStreamsPerClient: 4 }), 4);
    assert.equal(Logic.preloadTarget({ mode: 'direct', playback: file, needsProxy: true }), null);
    assert.equal(Logic.preloadTarget({ mode: 'direct', playback: { kind: 'embed', url: 'https://e.example/' } }), null);
    // main.js builds the player's relay URLs with the same helper.
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
    assert.match(main, /Logic\.relayUrl\(relayOrigin\(\), 'media', sourceId, url\)/);
    assert.match(main, /Logic\.relayUrl\(relayOrigin\(\), 'playlist', sourceId, url\)/);
    assert.match(main, /Logic\.preloadTarget\(\{/);
});

test('blob URLs are revoked and elements emptied for cards left behind; total memory is capped', async () => {
    const h = harness();
    await h.sync(decide(0), 0);
    const blobs = [1, 2, 3, 4, 5].map((index) => h.medias[index].src);
    for (const url of blobs) assert.match(url, /^blob:/);
    assert.equal(h.session.stats().bytes, 5 * Logic.preloadByteBudget({ capSeconds: 10 }));
    await h.sync(decide(12, { previousIndex: 0 }), 12);
    for (const url of blobs) assert.ok(h.revoked.includes(url), `${url} revoked`);
    for (const index of [1, 2, 3, 4, 5]) {
        assert.equal(h.medias[index].src, '');
        assert.equal(h.slots.get(index), null);
    }
    h.session.cancelAll();
    assert.equal(h.session.stats().bytes, 0);
    assert.equal(h.session.stats().slots, 0);

    const budget = Logic.preloadByteBudget({ capSeconds: 10 });
    const maxBytes = 2 * budget + 300_000;
    const capped = harness({ maxBytes });
    await capped.sync(decide(0), 0);
    assert.equal(capped.calls.length, 3, 'cards 4 and 5 wait for room');
    assert.equal(capped.calls[2].range, 'bytes=0-299999');
    assert.ok(capped.session.stats().bytes <= maxBytes);
});

test('no CORS (or no Range) skips quietly and is not retried on every sync', async () => {
    const h = harness({ fetchMode: 'cors' });
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, 5);
    for (const index of [1, 2, 3, 4, 5]) {
        assert.equal(h.medias[index].src, '', 'the element is left for the normal ladder');
        assert.equal(h.slots.get(index), null);
    }
    await h.sync(decide(0, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS }), 0);
    assert.equal(h.calls.length, 5);
});

test('the gate opens once the current card plays or has buffered enough', () => {
    assert.equal(Logic.preloadGateOpen({ paused: true, currentTime: 0, readyState: 1, bufferedAhead: 0 }), false);
    assert.equal(Logic.preloadGateOpen({ paused: false, currentTime: 0, readyState: 2, bufferedAhead: 1 }), false);
    assert.equal(Logic.preloadGateOpen({ paused: false, currentTime: 0.3, readyState: 3, bufferedAhead: 0.5 }), true);
    assert.equal(Logic.preloadGateOpen({ paused: true, currentTime: 0, readyState: 3, bufferedAhead: Logic.PRELOAD_GATE_SECONDS }), true);
    assert.equal(Logic.preloadGateOpen({ paused: true, currentTime: 0, readyState: 4, bufferedAhead: 0 }), true);
    // The start-offset seek (Pornhub 5 s) moves currentTime before any
    // media arrived: unpaused, readyState 1, nothing buffered stays shut.
    assert.equal(Logic.preloadGateOpen({ paused: false, currentTime: 5, readyState: 1, bufferedAhead: 0 }), false);
    assert.equal(Logic.preloadGateOpen({ paused: false, seeking: true, currentTime: 5, readyState: 3, bufferedAhead: 0 }), false);
    assert.equal(Logic.preloadGateOpen({ paused: false, seeking: false, currentTime: 5, readyState: 3, bufferedAhead: 0.2 }), true);
    // Buffered seconds without decodable data do not count.
    assert.equal(Logic.preloadGateOpen({ paused: true, readyState: 1, bufferedAhead: 10 }), false);
    // An embed: never before its iframe has loaded.
    assert.equal(Logic.preloadGateOpen({ embedded: true }), false);
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: false }), false);
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: false, embedMedia: { readyState: 4 } }), false);
    // A load alone is not proof the embedded video is ready.
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: true }), false);
    // Same-origin player: its own <video> decides, with zero buffered media shut.
    const empty = { paused: false, seeking: false, readyState: 0, bufferedAhead: 0 };
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: true, embedMedia: empty, embedLoadedMs: 60_000 }), false);
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: true, embedMedia: { ...empty, readyState: 3 } }), true);
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: true, embedMedia: { ...empty, readyState: 2, bufferedAhead: Logic.PRELOAD_GATE_SECONDS } }), true);
    // Cross-origin player (cannot be seen): the gate stays shut, however
    // long ago its document loaded. No timer stands in for playback.
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: true, embedMedia: null }), false);
    assert.equal(Logic.preloadGateOpen({ embedded: true, embedLoaded: true, embedMedia: null, embedLoadedMs: 600_000 }), false);
    assert.equal(Logic.EMBED_GATE_FALLBACK_MS, undefined);
});

test('main.js: the embed gate reads the embedded video, waits for each iframe load, and the video gate sees seeking', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const gate = /function afterCurrentStarts\(card, index, run\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(gate, /embedLoaded: Boolean\(frame && frame\._embedLoaded\)/);
    assert.match(gate, /embedMedia: frame && frame\._embedLoaded \? embedMediaState\(frame\) : null/);
    assert.doesNotMatch(gate, /embedLoadedMs/);
    assert.match(gate, /seeking: Boolean\(media && media\.seeking\)/);
    assert.match(gate, /frame\.addEventListener\('load', check\)/);
    assert.match(gate, /poll = setInterval\(check, EMBED_GATE_POLL_MS\)/);
    assert.match(gate, /clearInterval\(poll\)/);
    // A card detached by a feed replacement at the same index stops polling.
    assert.match(gate, /if \(cardAt\(index\) !== card\) return true;/);
    assert.doesNotMatch(gate, /currentTime: media/);
    const mount = /function mountEmbed\(card, embedUrl\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(mount, /frame\._embedLoaded = false;\n\s+frame\.src = embedUrl;/);
    assert.match(mount, /frame\._embedLoaded = true;/);
    assert.doesNotMatch(main, /_embedLoadedAt/);
    // The ad hold clears the load flag, and the restored iframe must load again.
    const suspend = /function suspendPlaybackForAd\(\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(suspend, /frame\._embedLoaded = false;\n\s+frame\.removeAttribute\('src'\);/);
    const resume = /function resumePlaybackAfterAd\(index\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(resume, /frame\._embedLoaded = false;\n\s+frame\.src = held;/);

    // embedMediaState: a same-origin player is read; a cross-origin one is null.
    const source = /function embedMediaState\(frame\) \{[\s\S]*?\n\}/.exec(main)[0];
    // eslint-disable-next-line no-new-func
    const embedMediaState = new Function('Logic', `${source}\nreturn embedMediaState;`)(Logic);
    const player = { paused: false, seeking: false, readyState: 0, currentTime: 5, buffered: { length: 0 } };
    const sameOrigin = { contentDocument: { getElementById: (id) => (id === 'player' ? player : null), querySelector: () => null } };
    assert.deepEqual(embedMediaState(sameOrigin), { paused: false, seeking: false, readyState: 0, bufferedAhead: 0 });
    const crossOrigin = {};
    Object.defineProperty(crossOrigin, 'contentDocument', { get() { throw new Error('SecurityError'); } });
    assert.equal(embedMediaState(crossOrigin), null);
    assert.equal(embedMediaState({ contentDocument: null }), null);
});

test('a server that ignores Range (200) is skipped: no blob, element left to the ladder', async () => {
    const h = harness({ fetchMode: 'norange' });
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, 5);
    for (const index of [1, 2, 3, 4, 5]) {
        assert.equal(h.medias[index].src, '');
        assert.equal(h.slots.get(index), null);
        assert.equal(h.session.get(index).failed, true);
        assert.equal(h.session.get(index).blobUrl, null);
    }
    assert.equal(h.session.stats().bytes, 0);
    await h.sync(decide(0, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS }), 0);
    assert.equal(h.calls.length, 5, 'not retried');
});

function mp4Box(type, payload = new Uint8Array(0)) {
    const size = 8 + payload.byteLength;
    const out = new Uint8Array(size);
    out[0] = (size >>> 24) & 255;
    out[1] = (size >>> 16) & 255;
    out[2] = (size >>> 8) & 255;
    out[3] = size & 255;
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
}

function joinBytes(...parts) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.byteLength;
    }
    return out;
}

function mdatHead(size) {
    const out = new Uint8Array(8);
    out[0] = (size >>> 24) & 255;
    out[1] = (size >>> 16) & 255;
    out[2] = (size >>> 8) & 255;
    out[3] = size & 255;
    out.set([0x6d, 0x64, 0x61, 0x74], 4);
    return out;
}

function moovAtEndHead() {
    return joinBytes(
        mp4Box('ftyp', Uint8Array.of(0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0)),
        mp4Box('free'),
        mdatHead(109226253),
    );
}

test('a head with mdat before moov is not preloaded, and the rest of the file is never asked for', async () => {
    const head = moovAtEndHead();
    const calls = [];
    const media = fakeMedia();
    const session = Pre.createSession({
        fetch: (url, init = {}) => {
            calls.push(init.headers && init.headers.Range);
            const range = (init.headers && init.headers.Range) || '';
            if (!/^bytes=0-/.test(range)) {
                return Promise.resolve(new Response(new Uint8Array(1_000_000), {
                    status: 206,
                    headers: { 'content-range': 'bytes 65536-1065535/109704686', 'content-type': 'video/mp4' },
                }));
            }
            return Promise.resolve(new Response(head, {
                status: 206,
                headers: { 'content-range': `bytes 0-${head.byteLength - 1}/109704686`, 'content-type': 'video/mp4' },
            }));
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    const describe = async () => ({
        url: 'https://ev.phncdn.com/v.mp4',
        fetchUrl: 'https://media.twishorts.stream/proxy/media?source=pornhub&url=https%3A%2F%2Fev.phncdn.com%2Fv.mp4',
        kind: 'file',
        relaySlot: true,
        durationSec: 600,
        startSec: 5,
        eligible: true,
    });
    const run = () => session.sync({
        decision: { capSeconds: 10, concurrency: 2, actions: [{ index: 1, action: 'cap' }] },
        currentIndex: 0,
        describe,
        mediaAt: () => media,
        onSlot: () => {},
    });
    await run();
    assert.equal(session.get(1).failed, true);
    assert.equal(session.get(1).blobUrl, null);
    assert.equal(media.src, '');
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^bytes=0-/);
    await run();
    assert.equal(calls.length, 1, 'the same unplayable head is not fetched again');
});

test('a failed preload is not fetched again after its slot is dropped, until backoff expires', async () => {
    let now = 0;
    const h = harness({ fetchMode: 'cors', timers: { now: () => now } });
    await h.sync(decide(0), 0);
    const first = h.calls.length;
    assert.ok(first > 0);
    assert.equal(h.session.get(1).failed, true);
    await h.sync(decide(20), 20);
    for (let i = 1; i <= 5; i += 1) assert.equal(h.session.get(i), null, `slot ${i} left the window`);
    const afterSwipe = h.calls.length;
    assert.ok(afterSwipe > first, 'new cards ahead of 20 are fetched once');
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, afterSwipe, 'still inside the backoff');
    now = Pre.FAIL_BACKOFF_MS[0];
    await h.sync(decide(0), 0);
    assert.ok(h.calls.length > first, 'one retry after the backoff');
    const mid = h.calls.length;
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, mid, 'a second failure is not retried in a loop');
});

test('a stale /api/resolve lookup is aborted and frees its preload place', async () => {
    const lookups = [];
    let hang = true;
    const describe = (index, signal) => {
        if (!hang) {
            return Promise.resolve({ url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true });
        }
        lookups.push({ index, signal });
        return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(abortError()));
        });
    };
    const h = harness({ describe });
    const first = h.sync(decide(0), 0);
    await tick();
    assert.deepEqual(lookups.map((entry) => entry.index), [1, 2], 'two lookups hold both places');
    assert.equal(h.session.lookups(), 2);
    // Feed switch (source / period): both lookups are aborted.
    h.session.cancelAll();
    for (const entry of lookups) assert.equal(entry.signal.aborted, true);
    await first;
    assert.equal(h.session.lookups(), 0);
    hang = false;
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, 5, 'the new feed gets the places at once');

    // A swipe aborts the lookups of the old window too.
    hang = true;
    lookups.length = 0;
    const s = harness({ describe });
    const old = s.sync(decide(0), 0);
    await tick();
    assert.equal(lookups.length, 2);
    await s.sync(decide(1, { started: false, previousIndex: 0 }), 1);
    for (const entry of lookups) assert.equal(entry.signal.aborted, true);
    await old;
    assert.equal(s.session.lookups(), 0);
    assert.equal(s.calls.length, 0);
});

test('a prefix that finished before its card existed is attached once the card is rendered', async () => {
    const h = harness();
    const rendered = new Set([0, 1, 2, 3]);
    const run = () => h.session.sync({
        decision: decide(0),
        currentIndex: 0,
        describe: async (index) => ({ url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, eligible: true }),
        mediaAt: (index) => (rendered.has(index) ? h.medias[index] : null),
        onSlot: (index, slot) => { h.slots.set(index, slot); },
    });
    await run();
    assert.equal(h.calls.length, 5);
    assert.equal(h.medias[4].src, '', 'card 5 was not rendered yet');
    rendered.add(4);
    rendered.add(5);
    await run();
    assert.equal(h.calls.length, 5, 'no second fetch');
    for (const index of [4, 5]) {
        const slot = h.session.get(index);
        assert.match(h.medias[index].src, /^blob:/);
        assert.equal(h.medias[index].src, slot.blobUrl);
        assert.equal(h.medias[index].dataset.prebufferBlob, slot.blobUrl);
        assert.equal(h.slots.get(index), slot);
        assert.equal(Logic.warmDirectSrc(slot, h.medias[index].src), slot.blobUrl, 'the swipe plays the prefix');
    }
});

test('2g metadata sources are cleared on Save-Data and replaced by a prefix on a faster link', async () => {
    const twoG = Logic.preloadPolicy({ effectiveType: '2g' });
    const h = harness();
    await h.sync(decide(0, { policy: twoG }), 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.medias[1].src, 'https://cdn.example/1.mp4');
    assert.equal(h.medias[1].preload, 'metadata');
    await h.sync(decide(0, { policy: Logic.preloadPolicy({ saveData: true }) }), 0);
    assert.equal(h.medias[1].src, '', 'the metadata request is released');
    assert.equal(h.medias[1].preload, 'none');
    assert.equal(h.session.stats().slots, 0);

    const g = harness();
    await g.sync(decide(0, { policy: twoG }), 0);
    await g.sync(decide(0), 0);
    assert.match(g.medias[1].src, /^blob:/);
    assert.equal(g.calls.length, 5);
});

test('a promotion whose card was left does not resume it offscreen', async () => {
    const h = harness();
    await h.sync(decide(0), 0);
    const media = h.medias[1];
    const listeners = {};
    let plays = 0;
    media.addEventListener = (type, fn) => { listeners[type] = fn; };
    media.play = () => { plays += 1; media.paused = false; return Promise.resolve(); };
    media.paused = false;
    media.currentTime = 4;
    await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    assert.equal(media.src, 'https://cdn.example/1.mp4');
    assert.equal(typeof listeners.loadedmetadata, 'function');
    // Backward swipe to card 0 before the full file's metadata arrives.
    media.paused = true;
    await h.sync(decide(0, { started: false, previousIndex: 1 }), 0);
    listeners.loadedmetadata();
    assert.equal(plays, 0);
    assert.equal(media.paused, true);
});

test('the warm embed iframe follows the connection policy', () => {
    assert.equal(Logic.embedPreloadAllowed(Logic.preloadPolicy(null)), true);
    assert.equal(Logic.embedPreloadAllowed(Logic.preloadPolicy({ effectiveType: '3g' })), true);
    assert.equal(Logic.embedPreloadAllowed(Logic.preloadPolicy({ effectiveType: '2g' })), false);
    assert.equal(Logic.embedPreloadAllowed(Logic.preloadPolicy({ effectiveType: 'slow-2g' })), false);
    assert.equal(Logic.embedPreloadAllowed(Logic.preloadPolicy({ saveData: true })), false);
});

test('main.js: left card stopped, blob fallback decided before mounting, abortable resolves, late cards attached', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /if \(leftIndex !== index\) stopCard\(cardAt\(leftIndex\)\);/);
    assert.match(main, /const fromBlob = !hls && playsPrefixBlob\(card, playback\.url\);/);
    assert.match(main, /const fromBlob = !hls && playsPrefixBlob\(card, proxied\);/);
    assert.equal((main.match(/if \(!played && fromBlob\) \{/g) || []).length, 2);
    assert.doesNotMatch(main, /if \(!played && !hls && card\._prebuffer && card\._prebuffer\.blobUrl\)/);
    assert.match(main, /async function describeDirectCard\(index, signal\)/);
    assert.match(main, /playback = await preloadPlayback\(video, signal\);/);
    assert.match(main, /describe: \(i, signal\) => describeDirectCard\(i, signal\)/);
    assert.match(main, /fetch\(Logic\.resolveUrl\(sourceOf\(video\), video\.id, fresh\), signal \? \{ signal \} : undefined\)/);
    assert.match(main, /fetchUrl: target\.kind === 'hls' \? url : \(target\.fetchUrl \|\| url\)/);
    assert.match(main, /if \(preloadStartedIndex === currentVideoIndex\) primeDirectPrebuffer\(currentVideoIndex\);/);
    assert.match(main, /dropWarmEmbeds\(\)/);
    const sourcesIndex = fs.readFileSync(path.join(ROOT, 'sources', 'index.js'), 'utf8');
    assert.match(sourcesIndex, /maxProxyStreamsPerClient: global\.maxProxyStreamsPerClient/);
});

test('main.js: a stale attempt never retries the full URL, and the session slot is never mutated', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    // Both prefix fallbacks check that the attempt is still on screen first.
    assert.equal((main.match(/if \(!played && fromBlob\) \{\n\s+if \(!stillCurrent\(\)\) return false;\n\s+clearMedia\(card\);/g) || []).length, 2);
    assert.match(main, /let ok = await tryMode\(mode, playback, card, index, current\);/);
    // card._prebuffer may be the session's slot: its action is never overwritten.
    assert.doesNotMatch(main, /card\._prebuffer\.action\s*=/);
    assert.match(main, /if \(!card \|\| card\._prebuffer\) return;\n\s+card\._prebuffer = \{ pending: true \};/);
});

test('main.js: no ahead iframe on ranking feeds; ahead resolves are abortable and policy-checked', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const ahead = /function preloadAhead\(index\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(ahead, /if \(prebufferFeedActive\(\)\) \{\n\s+primeDirectPrebuffer\(index\);\n\s+return;\n\s+\}/);
    const card = /function preloadCard\(index, offset\) \{([\s\S]*?)\n\}\n/.exec(main)[1];
    // Never the shared player resolve: an abortable one of its own.
    assert.doesNotMatch(card, /resolvePlayback\(/);
    assert.match(card, /preloadPlayback\(video, signal\)/);
    assert.match(card, /aheadResolves\.add\(controller\)/);
    // A connection change during the resolve is honoured before mounting.
    assert.match(card, /if \(!Logic\.embedPreloadAllowed\(Logic\.preloadPolicy\(browserConnection\(\)\)\)\) return;\n\s+if \(forced === 'embed'/);
    // The player's in-flight resolve is shared but abortable for the preload.
    assert.match(main, /if \(video\._resolving\) return untilAborted\(video\._resolving, signal\);/);
    // Save-Data / 2g: ahead resolves aborted, embeds and whole-file preloads released.
    const watch = /function watchConnection\(\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(watch, /abortAheadResolves\(\);/);
    assert.match(watch, /dropWarmEmbeds\(\);/);
    assert.match(watch, /dropWarmMedia\(\);/);
    // An in-feed ad aborts what is in flight and closes the gate.
    assert.match(main, /function suspendPlaybackForAd\(\) \{\n\s+holdPreloadsForAd\(\);/);
    assert.match(main, /if \(directSession\) directSession\.cancelPending\(\);/);
    assert.match(main, /if \(preloadsHeldForAd \|\| !open\(\)\) return false;/);
});

test('untilAborted frees the waiter at once while the shared promise keeps running', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['abortedError', 'untilAborted']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const untilAborted = new Function(`${source}\nreturn untilAborted;`)();
    let finish;
    const shared = new Promise((resolve) => { finish = resolve; });
    const controller = new AbortController();
    const waiting = untilAborted(shared, controller.signal);
    controller.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    finish('ok');
    assert.equal(await shared, 'ok');
    assert.equal(await untilAborted(Promise.resolve(7), new AbortController().signal), 7);
    assert.equal(await untilAborted(Promise.resolve(8)), 8);
});

test('4g -> 2g -> 4g: the blob is revoked, the metadata URL replaced, and memory accounted', async () => {
    const twoG = Logic.preloadPolicy({ effectiveType: '2g' });
    const h = harness();
    await h.sync(decide(0), 0);
    const blob = h.medias[1].src;
    assert.match(blob, /^blob:/);
    await h.sync(decide(0, { policy: twoG }), 0);
    assert.ok(h.revoked.includes(blob), 'the 4g prefix is revoked on 2g');
    assert.equal(h.medias[1].src, 'https://cdn.example/1.mp4');
    assert.equal(h.session.stats().bytes, 0);
    await h.sync(decide(0), 0);
    assert.match(h.medias[1].src, /^blob:/, 'the new prefix replaces the metadata URL');
    assert.notEqual(h.medias[1].src, blob);
    assert.equal(h.session.stats().bytes, 5 * Logic.preloadByteBudget({ capSeconds: 10 }));
    h.session.cancelAll();
    assert.equal(h.session.stats().bytes, 0);
    assert.equal(h.revoked.filter((url) => /^blob:/.test(url)).length, 10, 'every blob made was revoked');
});

test('cancelPending (an ad on screen) aborts running prefixes and lookups but keeps finished ones', async () => {
    let hang = false;
    const lookups = [];
    const describe = (index, signal) => {
        if (index >= 3 && hang) {
            lookups.push(signal);
            return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(abortError())));
        }
        return Promise.resolve({ url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, eligible: true });
    };
    const h = harness({ describe });
    await h.sync(decide(0, { policy: { mode: 'cap', ahead: 2, concurrency: 2 } }), 0);
    const kept = [h.medias[1].src, h.medias[2].src];
    hang = true;
    const running = h.sync(decide(0), 0);
    await tick();
    assert.ok(lookups.length >= 1);
    h.session.cancelPending();
    for (const signal of lookups) assert.equal(signal.aborted, true);
    await running;
    assert.equal(h.session.lookups(), 0);
    assert.deepEqual([h.medias[1].src, h.medias[2].src], kept, 'finished prefixes stay');
    assert.equal(h.revoked.length, 0);

    const f = harness({ fetchMode: 'hang' });
    const pending = f.sync(decide(0), 0);
    await tick();
    assert.equal(f.calls.length, 2);
    f.session.cancelPending();
    for (const call of f.calls) assert.equal(call.signal.aborted, true);
    await pending;
    await tick();
    assert.equal(f.calls.length, 2, 'queued prefixes never start');
    assert.equal(f.session.stats().slots, 0);
});

test('a relayed file prefix is requested from the relay prefix pool and played from its blob', async () => {
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/r.mp4');
    const h = harness({
        describe: async (index) => (index === 1 ? {
            url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec: 0, eligible: true,
        } : null),
    });
    await h.sync(decide(0), 0);
    assert.deepEqual(h.calls.map((call) => call.url), [`${playUrl}&prefix=1`]);
    const slot = h.session.get(1);
    assert.equal(slot.url, playUrl, 'matched against what the player plays');
    assert.equal(Logic.warmDirectSrc(slot, h.medias[1].src), slot.blobUrl);
});

test('a relayed prefix is one request (no probe), and a busy relay (429) is retried on the next sync', async () => {
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/r.mp4');
    const calls = [];
    let busy = true;
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            calls.push({ url: String(url), range: init.headers && init.headers.Range });
            if (busy) return new Response('Too many proxied streams', { status: 429 });
            return new Response(new Uint8Array(1000), { status: 206, headers: { 'content-range': 'bytes 0-999/90000000' } });
        },
        createObjectURL: () => 'blob:relay',
        revokeObjectURL: () => {},
    });
    const medias = [fakeMedia(), fakeMedia()];
    const run = () => session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async () => ({
            url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec: 120, eligible: true,
        }),
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    await run();
    assert.equal(calls.length, 1, 'no one-byte probe ahead of the capped read');
    assert.equal(calls[0].url, `${playUrl}&prefix=1`);
    // Known duration: only a small head is asked for first; the rest of the
    // bitrate budget is asked for once Content-Range names the size.
    assert.equal(calls[0].range, `bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`);
    assert.equal(session.get(1), null, 'busy is not a failure: no failed slot is kept');
    busy = false;
    await run();
    assert.equal(calls[1].range, `bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`, 'the next sync asks again');
    // The 1000-byte head is shorter than asked and Content-Range names a
    // 90 MB file: the rest is asked for from byte 1000. This fake answers
    // that with the wrong start, so the head alone is kept.
    assert.equal(calls.length, 3);
    assert.match(calls[2].range, /^bytes=1000-\d+$/);
    assert.equal(medias[1].src, 'blob:relay');
    assert.equal(session.get(1).bytes, 1000);
    assert.equal(await Pre.capFetch('https://x.example/a', { budget: 10, fetch: async () => new Response('', { status: 503 }) }), Pre.CAP_BUSY);
});

test('a relayed prefix with a known duration never asks the relay for more than its bitrate budget', async () => {
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/r.mp4');
    // A low-bitrate file: 120 s, 2,000,000 bytes.
    const total = 2000000;
    const durationSec = 120;
    const file = new Uint8Array(total);
    for (let i = 0; i < total; i += 1) file[i] = i % 251;
    const calls = [];
    let served = 0;
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            const range = init.headers && init.headers.Range;
            calls.push(range);
            const match = /^bytes=(\d+)-(\d+)$/.exec(range || '');
            const start = Number(match[1]);
            const end = Math.min(Number(match[2]), total - 1);
            served += end - start + 1;
            return new Response(file.slice(start, end + 1), {
                status: 206,
                headers: { 'content-range': `bytes ${start}-${end}/${total}` },
            });
        },
        createObjectURL: () => 'blob:relay',
        revokeObjectURL: () => {},
    });
    const medias = [fakeMedia(), fakeMedia()];
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec, startSec: 0, eligible: true,
        } : null),
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    const budget = Logic.preloadByteBudget({ durationSec, contentLength: total, capSeconds: Logic.DIRECT_PREBUFFER_SECONDS, startSec: 0 });
    assert.ok(budget > Pre.RELAY_HEAD_BYTES && budget < Logic.PRELOAD_MAX_CARD_BYTES);
    assert.deepEqual(calls, [
        `bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`,
        `bytes=${Pre.RELAY_HEAD_BYTES}-${budget - 1}`,
    ], 'a head, then only the rest of the budget');
    assert.equal(served, budget, 'the relay is asked for exactly the budget');
    assert.equal(session.get(1).bytes, budget);
    assert.equal(medias[1].src, 'blob:relay');

    // A file smaller than the head: one request, nothing more.
    const small = [];
    const tiny = Pre.createSession({
        fetch: async (url, init = {}) => {
            small.push(init.headers.Range);
            return new Response(new Uint8Array(40000), {
                status: 206,
                headers: { 'content-range': 'bytes 0-39999/40000' },
            });
        },
        createObjectURL: () => 'blob:tiny',
        revokeObjectURL: () => {},
    });
    await tiny.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec: 600, startSec: 0, eligible: true,
        } : null),
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    assert.deepEqual(small, [`bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`]);
    assert.equal(tiny.get(1).bytes, 40000);

    // A continuation answered for the wrong start is not those bytes.
    const wrong = await Pre.capFetch('https://x.example/a', {
        budget: 10,
        start: 100,
        fetch: async () => new Response(new Uint8Array(10), { status: 206, headers: { 'content-range': 'bytes 0-9/1000' } }),
    });
    assert.equal(wrong, null);
});

test('a relayed prefix keeps asking after a short 206 continuation until the budget is held', async () => {
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/short206.mp4');
    const total = 20_000_000;
    const durationSec = 120;
    const file = new Uint8Array(total);
    for (let i = 0; i < total; i += 1) file[i] = i % 253;
    // The relay sends at most 128 KiB per continuation, but its
    // Content-Range names the whole file.
    const PART = 128 * 1024;
    const run = async ({ failAfter = Infinity } = {}) => {
        const calls = [];
        let blob = null;
        const session = Pre.createSession({
            fetch: async (url, init = {}) => {
                const range = init.headers && init.headers.Range;
                calls.push(range);
                if (calls.length > failAfter) return new Response('', { status: 503 });
                const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
                const end = Math.min(to, total - 1, from === 0 ? to : from + PART - 1);
                return new Response(file.slice(from, end + 1), {
                    status: 206,
                    headers: { 'content-range': `bytes ${from}-${end}/${total}` },
                });
            },
            createObjectURL: (b) => { blob = b; return 'blob:short'; },
            revokeObjectURL: () => {},
        });
        const medias = [fakeMedia(), fakeMedia()];
        await session.sync({
            decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
            currentIndex: 0,
            describe: async (index) => (index === 1 ? {
                url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec, startSec: 0, eligible: true,
            } : null),
            mediaAt: (index) => medias[index],
            onSlot: () => {},
        });
        return { calls, session, blob };
    };
    const budget = Logic.preloadByteBudget({ durationSec, contentLength: total, capSeconds: Logic.DIRECT_PREBUFFER_SECONDS, startSec: 0 });
    assert.ok(budget > Pre.RELAY_HEAD_BYTES + 2 * PART, 'the budget needs several short parts');
    const { calls, session, blob } = await run();
    assert.equal(session.get(1).bytes, budget, 'the whole budget is held');
    assert.equal(calls[0], `bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`);
    // Every continuation starts where the last part ended and never asks past the budget.
    let expect = Pre.RELAY_HEAD_BYTES;
    for (const range of calls.slice(1)) {
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
        assert.equal(from, expect);
        assert.equal(to, budget - 1);
        expect = Math.min(from + PART, budget);
    }
    assert.equal(expect, budget);
    const held = new Uint8Array(await blob.arrayBuffer());
    assert.equal(held.byteLength, budget);
    assert.deepEqual(held.subarray(budget - 10), file.subarray(budget - 10, budget), 'the parts are in order');

    // A failed continuation keeps what arrived so far (a shorter prefix).
    const partial = await run({ failAfter: 3 });
    assert.equal(partial.calls.length, 4);
    assert.equal(partial.session.get(1).bytes, Pre.RELAY_HEAD_BYTES + 2 * PART);
});

test('a relayed prefix continues after a short first 206, with or without a listed duration', async () => {
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/capped.mp4');
    const total = 30_000_000;
    const run = async ({ durationSec, part }) => {
        const calls = [];
        let blob = null;
        const session = Pre.createSession({
            fetch: async (url, init = {}) => {
                const range = init.headers && init.headers.Range;
                calls.push(range);
                const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
                // Every answer, the first one included, is at most `part` bytes.
                const end = Math.min(to, total - 1, from + part - 1);
                const bytes = new Uint8Array(end - from + 1);
                for (let i = 0; i < bytes.length; i += 1) bytes[i] = (from + i) % 251;
                return new Response(bytes, { status: 206, headers: { 'content-range': `bytes ${from}-${end}/${total}` } });
            },
            createObjectURL: (b) => { blob = b; return 'blob:capped'; },
            revokeObjectURL: () => {},
        });
        const medias = [fakeMedia(), fakeMedia()];
        await session.sync({
            decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
            currentIndex: 0,
            describe: async (index) => (index === 1 ? {
                url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec, startSec: 0, eligible: true,
            } : null),
            mediaAt: (index) => medias[index],
            onSlot: () => {},
        });
        return { calls, session, blob, medias };
    };
    // Listed duration: a 32 KiB head (shorter than RELAY_HEAD_BYTES) still
    // continues to the whole bitrate budget.
    const listed = await run({ durationSec: 120, part: 32 * 1024 });
    const listedBudget = Logic.preloadByteBudget({ durationSec: 120, contentLength: total, capSeconds: Logic.DIRECT_PREBUFFER_SECONDS, startSec: 0 });
    assert.ok(listedBudget > 32 * 1024 * 10, 'the budget needs many short parts');
    assert.equal(listed.session.get(1).bytes, listedBudget);
    assert.equal(listed.medias[1].src, 'blob:capped');
    const listedHeld = new Uint8Array(await listed.blob.arrayBuffer());
    assert.equal(listedHeld[listedBudget - 1], (listedBudget - 1) % 251, 'the parts are in order');
    // No listed duration: the default-bitrate budget is asked for at once;
    // a 128 KiB answer continues until that budget is held.
    const unlisted = await run({ durationSec: 0, part: 128 * 1024 });
    const unlistedBudget = Logic.preloadByteBudget({ durationSec: 0, contentLength: total, capSeconds: Logic.DIRECT_PREBUFFER_SECONDS, startSec: 0 });
    assert.equal(unlisted.calls[0], `bytes=0-${unlistedBudget - 1}`);
    assert.equal(unlisted.session.get(1).bytes, unlistedBudget);
    let expect = 0;
    for (const range of unlisted.calls) {
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
        assert.equal(from, expect, 'each part starts where the last one ended');
        assert.equal(to, unlistedBudget - 1, 'never past the budget');
        expect = Math.min(from + 128 * 1024, unlistedBudget);
    }
    // A short file ends the continuation at its Content-Range total.
    const short = await (async () => {
        const calls = [];
        const session = Pre.createSession({
            fetch: async (url, init = {}) => {
                const range = init.headers.Range;
                calls.push(range);
                const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
                const end = Math.min(to, 99_999, from + 32 * 1024 - 1);
                return new Response(new Uint8Array(end - from + 1), { status: 206, headers: { 'content-range': `bytes ${from}-${end}/100000` } });
            },
            createObjectURL: () => 'blob:s',
            revokeObjectURL: () => {},
        });
        await session.sync({
            decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
            currentIndex: 0,
            describe: async (index) => (index === 1 ? {
                url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec: 0, startSec: 0, eligible: true,
            } : null),
            mediaAt: () => fakeMedia(),
            onSlot: () => {},
        });
        return { calls, session };
    })();
    assert.equal(short.session.get(1).bytes, 100000);
    assert.equal(short.session.get(1).complete, true);
    assert.equal(short.calls.length, 4, '32 KiB parts up to the 100,000-byte end, nothing after it');
});

test('Safari native HLS warms only cacheable segments and holds nothing in memory', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/p.m3u8');
    const body = `#EXTM3U\n${Array.from({ length: 6 }, (_, i) => `#EXTINF:4,\nhttps://cdn.example/v/s${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const run = async (noStoreFrom) => {
        const fetched = [];
        const session = Pre.createSession({
            fetch: async (url) => {
                fetched.push(String(url));
                if (url === playlistUrl) return new Response(body, { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
                const n = Number(/s(\d+)\.ts$/.exec(String(url))[1]);
                const cache = n >= noStoreFrom ? 'no-store' : 'public, max-age=600';
                return new Response(new Uint8Array(100), { status: 200, headers: { 'cache-control': cache } });
            },
            createObjectURL: () => 'blob:x',
            revokeObjectURL: () => {},
        });
        await session.sync({
            decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
            currentIndex: 0,
            describe: async (index) => (index === 1 ? {
                url: playlistUrl, kind: 'hls', relaySlot: false, nativeHls: true, durationSec: 60, startSec: 0, eligible: true,
            } : null),
            mediaAt: () => fakeMedia(),
            onSlot: () => {},
        });
        return { fetched, session };
    };
    const cacheable = await run(99);
    assert.deepEqual(cacheable.fetched, [playlistUrl, 'https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts', 'https://cdn.example/v/s2.ts'],
        'the playlist and the first ~10 s of segments, like hls.js browsers');
    assert.equal(cacheable.session.get(1).warmed, true);
    assert.equal(cacheable.session.stats().bytes, 0, 'nothing held: the HTTP cache serves the native player');
    const noStore = await run(1);
    assert.deepEqual(noStore.fetched, [playlistUrl, 'https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts'],
        'a no-store segment ends the warm-up: nothing after it is requested');
    assert.equal(noStore.session.get(1).warmed, true, 's0 is in the HTTP cache');
    assert.equal(noStore.session.get(1).transferred, 100, 'the no-store body is cancelled unread');
    assert.equal(noStore.session.get(1).held.size, 0);
    assert.equal(noStore.session.stats().bytes, 0);
    // No reusable segment at all: the card is not counted as warmed.
    const allNoStore = await run(0);
    assert.deepEqual(allNoStore.fetched, [playlistUrl, 'https://cdn.example/v/s0.ts']);
    assert.notEqual(allNoStore.session.get(1) && allNoStore.session.get(1).warmed, true);
});

test('Safari native-only: two no-store 5 s playlist-proxy segments are not downloaded just to be thrown away', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/p.m3u8');
    const body = `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n${Array.from({ length: 4 }, (_, i) => `#EXTINF:5,\nhttps://cdn.example/v/s${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const fetched = [];
    let bodiesRead = 0;
    let bodiesCancelled = 0;
    const session = Pre.createSession({
        fetch: async (url) => {
            fetched.push(String(url));
            if (url === playlistUrl) return new Response(body, { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
            const stream = new ReadableStream({
                pull(controller) {
                    bodiesRead += 1;
                    controller.enqueue(new Uint8Array(500000));
                    controller.close();
                },
                cancel() { bodiesCancelled += 1; },
            }, { highWaterMark: 0 });
            return new Response(stream, { status: 200, headers: { 'cache-control': 'no-store' } });
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playlistUrl, kind: 'hls', relaySlot: false, nativeHls: true, durationSec: 60, startSec: 0, eligible: true,
        } : null),
        mediaAt: () => fakeMedia(),
        onSlot: () => {},
    });
    assert.deepEqual(fetched, [playlistUrl, 'https://cdn.example/v/s0.ts'], 'the second segment is never requested');
    assert.equal(bodiesRead, 0, 'the no-store body is not read');
    assert.equal(bodiesCancelled, 1);
    const slot = session.get(1);
    assert.notEqual(slot && slot.warmed, true, 'not marked warmed with zero reusable bytes');
    assert.equal(session.stats().bytes, 0);
});

test('Safari native-only: no-store CDN segments are preloaded through the relay head playlist instead', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/p.m3u8');
    const headUrl = Logic.relayHeadPlaylistUrl(playlistUrl, Logic.DIRECT_PREBUFFER_SECONDS);
    assert.equal(headUrl, `${playlistUrl}&head=10`);
    // What lib/proxy.js serves for each: the plain playlist names the CDN
    // segments, the head playlist names the opening ~10 s via the relay.
    const { rewritePlaylist } = require('../lib/proxy');
    const upstream = `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n${Array.from({ length: 4 }, (_, i) => `#EXTINF:5,\ns${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const plainBody = rewritePlaylist(upstream, 'https://cdn.example/v/p.m3u8', 'twivideo', { segmentMode: 'direct', origin: MEDIA });
    const headBody = rewritePlaylist(upstream, 'https://cdn.example/v/p.m3u8', 'twivideo', { segmentMode: 'direct', origin: MEDIA, headSeconds: 10 });
    const relaySeg = (i) => Logic.relayUrl(MEDIA, 'media', 'twivideo', `https://cdn.example/v/s${i}.ts`);
    const fetched = [];
    let cancelled = 0;
    const session = Pre.createSession({
        fetch: async (url) => {
            fetched.push(String(url));
            const vod = { 'cache-control': 'private, max-age=60' };
            if (url === playlistUrl) return new Response(plainBody, { status: 200, headers: vod });
            if (url === headUrl) return new Response(headBody, { status: 200, headers: vod });
            if (String(url).startsWith(`${MEDIA}/proxy/media?`)) {
                return new Response(new Uint8Array(300000), { status: 200, headers: { 'cache-control': 'private, max-age=120' } });
            }
            const stream = new ReadableStream({
                pull(controller) { controller.enqueue(new Uint8Array(300000)); controller.close(); },
                cancel() { cancelled += 1; },
            }, { highWaterMark: 0 });
            return new Response(stream, { status: 200, headers: { 'cache-control': 'no-store' } });
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    const describe = async (index) => (index === 1 ? {
        url: playlistUrl, headUrl, kind: 'hls', relaySlot: false, nativeHls: true, durationSec: 20, startSec: 5, eligible: true,
    } : null);
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe,
        mediaAt: () => fakeMedia(),
        onSlot: () => {},
    });
    assert.deepEqual(fetched, [
        playlistUrl,
        'https://cdn.example/v/s0.ts',
        headUrl,
        relaySeg(0),
        relaySeg(1),
    ], 'the no-store CDN segment is dropped unread, then the two 5 s relay segments (~10 s) and nothing more');
    assert.equal(cancelled, 1);
    const slot = session.get(1);
    assert.equal(slot.warmed, true);
    assert.equal(slot.playUrl, headUrl, 'the native player must play the head playlist');
    assert.equal(slot.transferred, 600000, 'two opening segments are in the HTTP cache');
    assert.equal(session.stats().bytes, 0, 'nothing held in memory');

    // Without a head URL (not a relay playlist), nothing changes.
    assert.equal(Logic.relayHeadPlaylistUrl('https://cdn.example/v/p.m3u8', 10), '');
    assert.equal(Logic.relayHeadPlaylistUrl(headUrl, 10), '', 'never twice');
    assert.equal(Logic.relayHeadPlaylistUrl(playlistUrl, 0), '');
});

test('Safari native-only: a cached init segment alone is not a warm-up; the relay head is used, marked X-Preload', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/p.m3u8');
    const headUrl = Logic.relayHeadPlaylistUrl(playlistUrl, Logic.DIRECT_PREBUFFER_SECONDS);
    const { rewritePlaylist } = require('../lib/proxy');
    const upstream = [
        '#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:5,', 's0.m4s', '#EXTINF:5,', 's1.m4s', '#EXTINF:5,', 's2.m4s', '#EXT-X-ENDLIST',
    ].join('\n');
    const base = 'https://cdn.example/v/p.m3u8';
    const plainBody = rewritePlaylist(upstream, base, 'twivideo', { segmentMode: 'direct', origin: MEDIA });
    const headBody = rewritePlaylist(upstream, base, 'twivideo', { segmentMode: 'direct', origin: MEDIA, headSeconds: 10 });
    const relay = (name) => Logic.relayUrl(MEDIA, 'media', 'twivideo', `https://cdn.example/v/${name}`);
    const fetched = [];
    const marked = [];
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            fetched.push(String(url));
            if (init.headers && init.headers[Pre.PRELOAD_HEADER] === '1') marked.push(String(url));
            const vod = { 'cache-control': 'private, max-age=60' };
            if (url === playlistUrl) return new Response(plainBody, { status: 200, headers: vod });
            if (url === headUrl) return new Response(headBody, { status: 200, headers: vod });
            if (String(url).startsWith(`${MEDIA}/proxy/media?`)) {
                return new Response(new Uint8Array(1000), { status: 200, headers: { 'cache-control': 'private, max-age=120' } });
            }
            // The CDN: a cacheable init segment, no-store media segments.
            const cache = /init\.mp4$/.test(String(url)) ? 'public, max-age=600' : 'no-store';
            return new Response(new Uint8Array(1000), { status: 200, headers: { 'cache-control': cache } });
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playlistUrl, headUrl, kind: 'hls', relaySlot: false, nativeHls: true, durationSec: 15, startSec: 0, eligible: true,
        } : null),
        mediaAt: () => fakeMedia(),
        onSlot: () => {},
    });
    assert.deepEqual(fetched, [
        playlistUrl, 'https://cdn.example/v/init.mp4', 'https://cdn.example/v/s0.m4s',
        headUrl, relay('init.mp4'), relay('s0.m4s'), relay('s1.m4s'),
    ]);
    const slot = session.get(1);
    assert.equal(slot.warmed, true);
    assert.equal(slot.playUrl, headUrl, 'the media segments came from the relay head');
    assert.equal(slot.segments, 3);
    assert.deepEqual(marked, [relay('init.mp4'), relay('s0.m4s'), relay('s1.m4s')],
        'only relay segment fetches carry the warm-up header (the CDN and playlists do not)');

    // warmHls itself: an init segment with no media segment after it is null.
    const lone = await Pre.warmHls('https://cdn.example/v/p.m3u8', {
        seconds: 10,
        cacheOnly: true,
        report: {},
        fetch: async (url) => {
            if (/p\.m3u8$/.test(url)) return new Response(upstream, { status: 200, headers: { 'cache-control': 'max-age=60' } });
            const cache = /init\.mp4$/.test(url) ? 'max-age=600' : 'no-store';
            return new Response(new Uint8Array(10), { status: 200, headers: { 'cache-control': cache } });
        },
    });
    assert.equal(lone, null);
});

test('a direct CDN prefix keeps asking after a short 206 until the ~10 s budget is held', async () => {
    const playUrl = 'https://cdn.example/direct/capped.mp4';
    const total = 30_000_000;
    const durationSec = 120;
    const calls = [];
    let blob = null;
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            const range = init.headers && init.headers.Range;
            calls.push(range);
            const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
            const end = Math.min(to, total - 1, from + 32768 - 1);
            const bytes = new Uint8Array(end - from + 1);
            for (let i = 0; i < bytes.length; i += 1) bytes[i] = (from + i) % 251;
            return new Response(bytes, { status: 206, headers: { 'content-range': `bytes ${from}-${end}/${total}` } });
        },
        createObjectURL: (b) => { blob = b; return 'blob:direct'; },
        revokeObjectURL: () => {},
    });
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playUrl, fetchUrl: playUrl, kind: 'file', relaySlot: false, durationSec, startSec: 0, eligible: true,
        } : null),
        mediaAt: () => fakeMedia(),
        onSlot: () => {},
    });
    const budget = Logic.preloadByteBudget({ durationSec, contentLength: total, capSeconds: Logic.DIRECT_PREBUFFER_SECONDS, startSec: 0 });
    assert.ok(budget > 32768 * 10);
    assert.equal(session.get(1).bytes, budget, 'not just the first 32 KiB part');
    const held = new Uint8Array(await blob.arrayBuffer());
    assert.equal(held[budget - 1], (budget - 1) % 251, 'the parts are in order');
    for (const range of calls.slice(1)) {
        const [, , to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
        assert.ok(to <= budget - 1, 'never past the budget');
    }
});

test('a head playlist writes implicit byte-range offsets out, so the preload plan still resolves', () => {
    const { rewritePlaylist } = require('../lib/proxy');
    const base = 'https://cdn.example/v/p.m3u8';
    const upstream = [
        '#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:5,', '#EXT-X-BYTERANGE:1000@0', 'all.ts',
        '#EXTINF:5,', '#EXT-X-BYTERANGE:1200', 'all.ts',
        '#EXTINF:5,', '#EXT-X-BYTERANGE:900', 'all.ts',
        '#EXT-X-ENDLIST',
    ].join('\n');
    const plain = rewritePlaylist(upstream, base, 'twivideo', { segmentMode: 'direct', origin: MEDIA });
    assert.match(plain, /#EXT-X-BYTERANGE:1200\n/, 'without a head the playlist is untouched');
    const head = rewritePlaylist(upstream, base, 'twivideo', { segmentMode: 'direct', origin: MEDIA, headSeconds: 10 });
    assert.match(head, /#EXT-X-BYTERANGE:1200@1000\n/);
    assert.match(head, /#EXT-X-BYTERANGE:900@2200\n/);
    const plainPlan = Logic.hlsPreloadPlan(plain, base, { seconds: 10 });
    const headPlan = Logic.hlsPreloadPlan(head, base, { seconds: 10 });
    assert.ok(headPlan, 'the rewritten playlist still has a plan');
    assert.deepEqual(headPlan.requests.map((r) => r.range), plainPlan.requests.map((r) => r.range));
    assert.deepEqual(headPlan.requests.map((r) => r.range), ['bytes=0-999', 'bytes=1000-2199']);
    const relayAll = Logic.relayUrl(MEDIA, 'media', 'twivideo', 'https://cdn.example/v/all.ts');
    assert.deepEqual(headPlan.urls, [relayAll, relayAll]);
});

test('a relayed MP4 whose 206 has an unknown Content-Range total still gets the rest of its ~10 s budget', async () => {
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/u.mp4');
    const durationSec = 300;
    const calls = [];
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            const range = init.headers && init.headers.Range;
            calls.push(range);
            const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
            return new Response(new Uint8Array(to - from + 1), {
                status: 206,
                headers: { 'content-range': `bytes ${from}-${to}/*` },
            });
        },
        createObjectURL: () => 'blob:unknown-total',
        revokeObjectURL: () => {},
    });
    const medias = [fakeMedia(), fakeMedia()];
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playUrl, fetchUrl: Logic.relayPrefixUrl(playUrl), kind: 'file', relaySlot: true, durationSec, startSec: 0, eligible: true,
        } : null),
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    const budget = Logic.preloadByteBudget({ durationSec, contentLength: 0, capSeconds: Logic.DIRECT_PREBUFFER_SECONDS });
    assert.ok(budget > Pre.RELAY_HEAD_BYTES);
    assert.deepEqual(calls, [
        `bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`,
        `bytes=${Pre.RELAY_HEAD_BYTES}-${budget - 1}`,
    ], 'the continuation runs to the default-bitrate budget');
    assert.equal(session.get(1).bytes, budget);
    assert.equal(session.get(1).complete, false, 'an unknown total is never the whole file');
    assert.equal(medias[1].src, 'blob:unknown-total');
});

test('main.js: a recovered card whose resume seek never lands fails that ladder step instead of stalling', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['resumeLanded', 'recoverFromHandoff', 'runHandoffLadder']
        .map((name) => new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    const makeMedia = (behaviour) => {
        const listeners = {};
        return {
            readyState: 2,
            seeking: false,
            paused: false,
            currentTime: 0,
            error: null,
            dataset: {},
            behaviour,
            addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
            removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
            emit(type) { (listeners[type] || []).slice().forEach((fn) => fn()); },
            listening() { return Object.values(listeners).reduce((n, list) => n + list.length, 0); },
            pause() { this.paused = true; },
        };
    };
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let preloadsHeldForAd = false;
        let pausedForAd = false;
        let playToken = 1;
        let activePlay = 2;
        const MAX_LADDER_STEPS = 8;
        const RESUME_SEEK_TIMEOUT_MS = 20;
        const videos = { 2: { playback: { kind: 'file', url: 'https://cdn.example/a.mp4' } } };
        const Logic = { playbackCurrent: () => true, orderModes: (modes) => modes };
        const ladderMemory = { get: () => null };
        function cardAt() { return state.card; }
        function cardOnScreen() { return true; }
        function sourceOf() { return 'tokyomotion'; }
        function playbackState() { return {}; }
        function forcedModeFor() { return 'auto'; }
        function setCardLoading(card, on) { state.loading.push(on); }
        async function resolvePlayback(video) { return video.playback; }
        function isHls() { return false; }
        function playbackNeedsProxy() { return false; }
        function modesFor() { return ['direct', 'proxy', 'embed']; }
        async function tryMode(mode) {
            state.steps.push(mode);
            state.media = mode === 'embed' ? null : state.makeMedia(state.behaviour[mode]);
            return true;
        }
        function clearMedia() { state.cleared += 1; }
        function restorePosition(media, at) {
            media.currentTime = at;
            // 'stuck': the seek starts and never completes (readyState 1).
            if (media.behaviour === 'stuck') { media.seeking = true; media.readyState = 1; }
            if (media.behaviour === 'lands') {
                media.seeking = true;
                setTimeout(() => { media.seeking = false; media.readyState = 3; media.emit('seeked'); }, 2);
            }
        }
        function showPlayIcon() {}
        function suspendPlaybackForAd() {}
        function skipAfter() { state.skipped += 1; }
        function deferHandoffRecovery() {}
        ${source}
        return { recoverFromHandoff, resumeLanded };
    `);
    const fresh = (behaviour) => {
        const state = { behaviour, makeMedia, steps: [], cleared: 0, skipped: 0, loading: [], media: null };
        state.card = { querySelector: () => state.media };
        return state;
    };
    // resumeLanded unref()s its timer so it never holds a Node process
    // open. In the 'stuck' cases that timer is the only thing pending, so
    // keep the event loop alive here until it fires (cleared at the end).
    const keepAlive = setInterval(() => {}, 1000);
    try {
    // The resume seek on 'direct' never lands: the step fails, 'proxy' lands.
    const stuck = fresh({ direct: 'stuck', proxy: 'lands' });
    await build(stuck).recoverFromHandoff(2, { resumeAt: 7, wasPaused: false });
    assert.deepEqual(stuck.steps, ['direct', 'proxy']);
    assert.equal(stuck.cleared, 1, 'the stuck step is released');
    assert.equal(stuck.media.currentTime, 7);
    assert.equal(stuck.media.listening(), 0, 'no listeners left behind');
    assert.equal(stuck.loading[stuck.loading.length - 1], false);
    assert.equal(stuck.skipped, 0);
    // Every file step stuck: the ladder reaches the embed, never sits still.
    const allStuck = fresh({ direct: 'stuck', proxy: 'stuck' });
    await build(allStuck).recoverFromHandoff(2, { resumeAt: 7, wasPaused: false });
    assert.deepEqual(allStuck.steps, ['direct', 'proxy', 'embed']);
    assert.equal(allStuck.cleared, 2);
    // An error during the seek fails at once.
    const api = build(fresh({}));
    const erroring = makeMedia('stuck');
    erroring.seeking = true;
    erroring.readyState = 1;
    const pending = api.resumeLanded(erroring, 10000);
    erroring.emit('error');
    assert.equal(await pending, false);
    // Already at a frame with no seek pending: at once.
    assert.equal(await api.resumeLanded(makeMedia('none'), 10000), true);
    } finally {
        clearInterval(keepAlive);
    }
});

test('the 3 s handoff to the full URL never resumes a card behind an in-feed ad', async () => {
    for (const adOnScreen of [true, false]) {
        const h = harness({ canResume: () => !adOnScreen });
        await h.sync(decide(0), 0);
        const media = h.medias[1];
        const listeners = {};
        let plays = 0;
        media.addEventListener = (type, fn) => { listeners[type] = fn; };
        media.play = () => { plays += 1; media.paused = false; return Promise.resolve(); };
        media.paused = false;
        media.currentTime = 4;
        await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
        assert.equal(media.src, 'https://cdn.example/1.mp4');
        // The full file's metadata arrives (the ad is on screen or not).
        media.paused = true;
        listeners.loadedmetadata();
        assert.equal(media.currentTime, 4, 'the position is kept either way');
        assert.equal(plays, adOnScreen ? 0 : 1);
    }
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /canResume: \(index\) => \{\n\s+if \(index !== currentVideoIndex \|\| activePlay !== index\) return false;\n\s+if \(preloadsHeldForAd\) \{\n\s+pausedForAd = true;/);
});

test('main.js: a failed prefix on the watched card continues on the full URL instead of going blank', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['cardOnScreen', 'prefixFailedOnScreen', 'continueFromPrefix', 'restorePosition']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let currentVideoIndex = state.current;
        let activePlay = state.active;
        let preloadsHeldForAd = state.held;
        let pausedForAd = false;
        let isMuted = true;
        let playToken = 1;
        let directSession = state.session || null;
        // Watchdogs are covered by their own test; none fire here.
        function setTimeout() { return 0; }
        function clearTimeout() {}
        if (!state.recovered) state.recovered = [];
        function releasePrebuffer(card) { state.released += 1; card._prebuffer = null; }
        function recoverFromHandoff(index, options) {
            state.recovered.push({ index, ...options });
            return Promise.resolve();
        }
        ${source}
        return {
            prefixFailedOnScreen,
            continueFromPrefix,
            pausedForAd: () => pausedForAd,
            newAttempt: () => { playToken += 1; },
        };
    `);
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/r.mp4');
    const makeCard = (loading) => ({
        dataset: { index: '2' },
        classList: { contains: (name) => name === 'is-loading' && loading },
        _prebuffer: { url: playUrl, blobUrl: 'blob:9' },
    });
    const makeMedia = () => {
        const listeners = {};
        const media = fakeMedia();
        media.src = 'blob:9';
        media.currentTime = 7.5;
        media.paused = false;
        media.plays = 0;
        media.play = () => { media.plays += 1; media.paused = false; return Promise.resolve(); };
        media.addEventListener = (type, fn) => { listeners[type] = fn; };
        media.fire = (type) => listeners[type] && listeners[type]();
        return media;
    };

    // Watched, ladder done: swapped to the full relay URL at the same spot.
    const state = { current: 2, active: 2, held: false, released: 0 };
    const api = build(state);
    const card = makeCard(false);
    const media = makeMedia();
    assert.equal(api.prefixFailedOnScreen(card, media), true);
    api.continueFromPrefix(card, media);
    assert.equal(media.src, playUrl);
    assert.equal(media.preload, 'auto');
    assert.equal(media.dataset.prebufferFull, '1');
    assert.equal(state.released, 1, 'the blob is released');
    media.currentTime = 0;
    media.fire('loadedmetadata');
    assert.equal(media.currentTime, 7.5);
    assert.equal(media.plays, 1);

    // Still mounting: tryMode's own blob fallback handles it.
    assert.equal(build({ current: 2, active: 2, held: false, released: 0 }).prefixFailedOnScreen(makeCard(true), makeMedia()), false);
    // Off screen: a background preload failure as before.
    assert.equal(build({ current: 0, active: 0, held: false, released: 0 }).prefixFailedOnScreen(makeCard(false), makeMedia()), false);
    // Behind an ad: switched, but not played; scrolling back resumes it.
    const heldState = { current: 2, active: 2, held: true, released: 0 };
    const held = build(heldState);
    const heldMedia = makeMedia();
    held.continueFromPrefix(makeCard(false), heldMedia);
    heldMedia.fire('loadedmetadata');
    assert.equal(heldMedia.plays, 0);
    assert.equal(held.pausedForAd(), true);

    // The full URL fails before its metadata: the card goes back to its
    // ladder from the same spot instead of sitting on a dead source.
    const failState = { current: 2, active: 2, held: false, released: 0 };
    const failing = build(failState);
    const failMedia = makeMedia();
    failing.continueFromPrefix(makeCard(false), failMedia);
    failMedia.fire('error');
    assert.deepEqual(failState.recovered, [{ index: 2, resumeAt: 7.5, wasPaused: false }]);
    // ...and after its metadata, from where playback had got to.
    const lateState = { current: 2, active: 2, held: false, released: 0 };
    const late = build(lateState);
    const lateMedia = makeMedia();
    late.continueFromPrefix(makeCard(false), lateMedia);
    lateMedia.currentTime = 0;
    lateMedia.fire('loadedmetadata');
    assert.equal(lateMedia.currentTime, 7.5);
    lateMedia.currentTime = 9;
    lateMedia.fire('error');
    assert.deepEqual(lateState.recovered, [{ index: 2, resumeAt: 9, wasPaused: false }]);
    // A newer play attempt (swiped away and back) owns its own errors.
    const staleState = { current: 2, active: 2, held: false, released: 0 };
    const stale = build(staleState);
    const staleMedia = makeMedia();
    stale.continueFromPrefix(makeCard(false), staleMedia);
    stale.newAttempt();
    staleMedia.fire('error');
    assert.deepEqual(staleState.recovered, []);
    // A seek to 0 is a position like any other.
    const zeroState = { current: 2, active: 2, held: false, released: 0 };
    const zero = build(zeroState);
    const zeroMedia = makeMedia();
    zeroMedia.currentTime = 0;
    zero.continueFromPrefix(makeCard(false), zeroMedia);
    zeroMedia.currentTime = 5; // the start offset the new resource applied
    zeroMedia.fire('loadedmetadata');
    assert.equal(zeroMedia.currentTime, 0);
    // The viewer had paused the prefix when it failed: the full URL takes
    // over at the same spot but stays paused, before and after recovery.
    const pausedState = { current: 2, active: 2, held: false, released: 0 };
    const pausedApi = build(pausedState);
    const pausedMedia = makeMedia();
    pausedMedia.paused = true;
    pausedApi.continueFromPrefix(makeCard(false), pausedMedia);
    pausedMedia.currentTime = 0;
    pausedMedia.fire('loadedmetadata');
    assert.equal(pausedMedia.currentTime, 7.5);
    assert.equal(pausedMedia.plays, 0, 'a paused card is not resumed');
    const pausedFail = { current: 2, active: 2, held: false, released: 0 };
    const pausedFailApi = build(pausedFail);
    const pausedFailMedia = makeMedia();
    pausedFailMedia.paused = true;
    pausedFailApi.continueFromPrefix(makeCard(false), pausedFailMedia);
    pausedFailMedia.fire('error');
    assert.deepEqual(pausedFail.recovered, [{ index: 2, resumeAt: 7.5, wasPaused: true }]);

    const handler =/media\.addEventListener\('error', \(\) => \{([\s\S]*?)\n {4}\}\);/.exec(main)[1];
    assert.match(handler, /if \(prefixFailedOnScreen\(card, media\)\) \{\n\s+continueFromPrefix\(card, media\);\n\s+return;\n\s+\}/);
    assert.match(handler, /if \(!cardOnScreen\(card\) && \(card\._warmUrl \|\| \(card\._prebuffer && card\._prebuffer\.blobUrl\)\)\) \{/);
});

test('main.js: the いいね一覧 (list and random play) uses the capped scheduler, never preload=auto ahead', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const active = /function prebufferFeedActive\(\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(active, /return Boolean\(directSession\) && \(bookmarkMode \|\| Boolean\(currentSource\)\);/);
    assert.doesNotMatch(active, /!bookmarkMode/);
    // preloadAhead goes to the session whenever it exists.
    const ahead = /function preloadAhead\(index\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(ahead, /^\s+if \(prebufferFeedActive\(\)\) \{\n\s+primeDirectPrebuffer\(index\);\n\s+return;/);
    // Ahead cards are described by their own source (mixed-source likes).
    const describe = /async function describeDirectCard\(index, signal\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(describe, /const sourceId = sourceOf\(video\);/);
});

test('main.js wires the gate, the connection change and the Pornhub offset', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /Logic\.preloadPolicy\(browserConnection\(\)\)/);
    assert.match(main, /connection\.addEventListener\('change'/);
    assert.match(main, /preloadStartedIndex = index;/);
    assert.match(main, /directSession\.cancelAll\(\)/);
    assert.match(main, /startSec: Logic\.startPosition\(Logic\.startOffsetFor\(playbackConfig, sourceId\), durationSec\)/);
    assert.match(main, /sourceId === 'pornhub' && offset > 0/);
});

test('a start-offset card (Pornhub 5 s) still preloads only the first ~10 s; the offset applies on play', async () => {
    const h = harness({
        describe: async (index) => (index === 1 ? {
            url: 'https://cdn.example/ph.mp4', kind: 'file', durationSec: 0, startSec: 5, eligible: true,
        } : null),
    });
    await h.sync(decide(0), 0);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].range, `bytes=0-${Logic.preloadByteBudget({ capSeconds: 10 }) - 1}`);
    assert.equal(Logic.preloadByteBudget({ capSeconds: 10, startSec: 5 }), Logic.preloadByteBudget({ capSeconds: 10 }));
    // Constant bitrate: the same Range with or without the offset.
    // 120 MB over 300 s = 400 kB/s, so 10 s is 4 MB plus the header bytes.
    const cbr = { durationSec: 300, contentLength: 120_000_000, capSeconds: 10 };
    assert.equal(Logic.preloadByteBudget({ ...cbr, startSec: 5 }), 4_000_000 + Logic.DIRECT_PREBUFFER_HEADER_BYTES);
    assert.equal(Logic.preloadByteBudget({ ...cbr, startSec: 5 }), Logic.preloadByteBudget(cbr));
    // The offset itself is still applied when the card plays.
    assert.equal(Logic.startPosition(Logic.startOffsetFor({ startOffsets: { pornhub: 5 } }, 'pornhub'), 300), 5);
});

test('the handoff keeps a seek to 0, and a full URL failing after its metadata still returns the card to the ladder', async () => {
    const errors = [];
    const h = harness({ onHandoffError: (index, media, state) => errors.push({ index, state }) });
    await h.sync(decide(0), 0);
    const media = h.medias[1];
    const listeners = {};
    media.addEventListener = (type, fn) => { listeners[type] = fn; };
    media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
    let plays = 0;
    media.play = () => { plays += 1; media.paused = false; return Promise.resolve(); };
    // The viewer sought the prefix back to 0 and paused it.
    media.paused = true;
    media.currentTime = 0;
    await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    assert.equal(media.src, 'https://cdn.example/1.mp4');
    // The new resource applies the 5 s start offset first (durationchange).
    media.currentTime = 5;
    listeners.loadedmetadata();
    assert.equal(media.currentTime, 0, 'the manual seek to 0 survives the handoff');
    assert.equal(plays, 0, 'and so does the pause');
    assert.equal(listeners.loadedmetadata, undefined);
    assert.equal(typeof listeners.error, 'function', 'errors after the metadata are still handled');
    // The full file then fails mid-stream.
    media.currentTime = 3;
    listeners.error();
    assert.deepEqual(errors, [{ index: 1, state: { url: 'https://cdn.example/1.mp4', resumeAt: 3, wasPaused: true } }]);
    assert.equal(h.session.get(1), null, 'the slot is dropped');
    assert.equal(listeners.error, undefined);

    // Before its metadata: the position from the prefix.
    const early = [];
    const e = harness({ onHandoffError: (index, m, state) => early.push({ index, state }) });
    await e.sync(decide(0), 0);
    const em = e.medias[1];
    const elisteners = {};
    em.addEventListener = (type, fn) => { elisteners[type] = fn; };
    em.removeEventListener = (type, fn) => { if (elisteners[type] === fn) delete elisteners[type]; };
    em.paused = false;
    em.currentTime = 6;
    await e.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    em.currentTime = 0;
    elisteners.error();
    assert.deepEqual(early, [{ index: 1, state: { url: 'https://cdn.example/1.mp4', resumeAt: 6, wasPaused: false } }]);
    assert.equal(elisteners.loadedmetadata, undefined);
});

test('main.js: a prefix blob with metadata only is not counted as started', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = /function waitUntilPlaying\([^)]*\) \{[\s\S]*?\n\}/.exec(main)[0];
    // eslint-disable-next-line no-new-func
    const waitUntilPlaying = new Function('Logic', `${source}\nreturn waitUntilPlaying;`)(Logic);
    const makeMedia = () => ({
        error: null,
        readyState: 1,
        networkState: 2,
        currentTime: 0,
        listeners: {},
        addEventListener(type, fn) { this.listeners[type] = fn; },
        removeEventListener(type) { delete this.listeners[type]; },
    });
    // The start-offset seek moves currentTime, but no frame was decoded.
    const blob = makeMedia();
    const pending = waitUntilPlaying(blob, 60000, { timeout: 30, needFrames: true });
    blob.currentTime = 5;
    blob.listeners.timeupdate();
    assert.equal(await pending, false, 'metadata only: the full URL takes over');
    // A decodable frame counts.
    const framed = makeMedia();
    const ok = waitUntilPlaying(framed, 60000, { timeout: 1000, needFrames: true });
    framed.readyState = 2;
    framed.listeners.loadeddata();
    assert.equal(await ok, true);
    // The full URL keeps its own rule.
    const full = makeMedia();
    assert.equal(await waitUntilPlaying(full, 60000, { timeout: 30 }), true);
    assert.match(main, /const PREFIX_START_TIMEOUT_MS = 4000;/);
    assert.match(main, /\{ timeout: PREFIX_START_TIMEOUT_MS, needFrames: true \}/);
    // A blob fully read that ends before the start offset (4.6 s of a 5 s
    // offset) fails at once: the full URL is not held for the timeout.
    const short = makeMedia();
    short.networkState = 1;
    short.buffered = { length: 1, start: () => 0, end: () => 4.6 };
    const startedAt = Date.now();
    const shortPending = waitUntilPlaying(short, 60000, { timeout: 4000, needFrames: true });
    short.currentTime = 5;
    short.listeners.seeked();
    assert.equal(await shortPending, false);
    assert.ok(Date.now() - startedAt < 1000, 'well before the 4 s prefix timeout');
});

test('pure helpers: the byte ceiling before a size is known, and a prefix that ends before its start offset', () => {
    assert.equal(Logic.preloadByteCeiling({}), Logic.PRELOAD_MAX_CARD_BYTES);
    assert.equal(Logic.preloadByteCeiling({ usedBytes: Logic.PRELOAD_MAX_BYTES - 1000000 }), 1000000);
    assert.equal(Logic.preloadByteCeiling({ usedBytes: Logic.PRELOAD_MAX_BYTES - 1000 }), 0, 'too little room left');
    assert.equal(Logic.prefixShort({ readyState: 1, networkState: 1, currentTime: 5, bufferedEnd: 4.6 }), true);
    assert.equal(Logic.prefixShort({ readyState: 1, networkState: 2, currentTime: 5, bufferedEnd: 4.6 }), false, 'still loading');
    assert.equal(Logic.prefixShort({ readyState: 2, networkState: 1, currentTime: 5, bufferedEnd: 4.6 }), false, 'has a frame');
    assert.equal(Logic.prefixShort({ readyState: 1, networkState: 1, currentTime: 5, bufferedEnd: 15 }), false, 'covers the offset');
    assert.equal(Logic.prefixShort({ readyState: 0, networkState: 1, currentTime: 5, bufferedEnd: 0 }), false, 'no metadata yet');
});

test('a relayed file with a known duration covers the start offset plus ~10 s at its real bitrate', async () => {
    const CHUNK = 64 * 1024;
    async function relayPrefix(bitsPerSecond) {
        const playUrl = Logic.relayUrl(MEDIA, 'media', 'pornhub', 'https://cdn.example/ph.mp4');
        const durationSec = 600;
        const total = Math.round((bitsPerSecond / 8) * durationSec);
        const calls = [];
        let served = 0;
        const session = Pre.createSession({
            fetch: async (url, init = {}) => {
                calls.push({ url: String(url), range: init.headers && init.headers.Range });
                const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
                const last = Math.min(to, total - 1);
                let sent = from;
                const body = new ReadableStream({
                    pull(controller) {
                        if (sent > last) { controller.close(); return; }
                        const size = Math.min(CHUNK, last + 1 - sent);
                        sent += size;
                        served += size;
                        controller.enqueue(new Uint8Array(size));
                    },
                });
                return new Response(body, { status: 206, headers: { 'content-range': `bytes ${from}-${last}/${total}` } });
            },
            createObjectURL: () => 'blob:ph',
            revokeObjectURL: () => {},
        });
        const medias = [fakeMedia(), fakeMedia()];
        await session.sync({
            decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
            currentIndex: 0,
            describe: async (index) => (index === 1 ? {
                url: playUrl,
                fetchUrl: Logic.relayPrefixUrl(playUrl),
                kind: 'file',
                relaySlot: true,
                durationSec,
                startSec: 5,
                eligible: true,
            } : null),
            mediaAt: (index) => medias[index],
            onSlot: () => {},
        });
        const expected = Logic.preloadByteBudget({ durationSec, contentLength: total, capSeconds: 10 });
        return { calls, slot: session.get(1), expected, served, media: medias[1] };
    }
    // 3 Mbps: a small head names the size, then only the rest of the
    // bitrate budget is asked for (no probe, never more than the budget).
    const mid = await relayPrefix(3e6);
    assert.deepEqual(mid.calls.map((c) => c.range), [
        `bytes=0-${Pre.RELAY_HEAD_BYTES - 1}`,
        `bytes=${Pre.RELAY_HEAD_BYTES}-${mid.expected - 1}`,
    ], 'a head, then the rest of the budget; no probe');
    assert.equal(mid.slot.bytes, mid.expected);
    assert.ok(mid.expected < Logic.PRELOAD_MAX_CARD_BYTES);
    const midSeconds = ((mid.slot.bytes - Logic.DIRECT_PREBUFFER_HEADER_BYTES) * 8) / 3e6;
    assert.ok(midSeconds >= 9.99 && midSeconds <= 10.01, `about 10 s, not offset + 10 s (${midSeconds})`);
    assert.equal(mid.served, mid.expected, `the relay serves exactly the budget (${mid.served} bytes pulled)`);
    assert.equal(mid.media.src, 'blob:ph');
    // 5 Mbps: the default 1.5 Mbps guess would cover ~4.6 s. The real
    // bitrate from the head's Content-Range gives the full ~10 s.
    const high = await relayPrefix(5e6);
    assert.equal(high.slot.bytes, high.expected);
    assert.ok(high.slot.bytes > Logic.preloadByteBudget({ capSeconds: 10 }));
    const highSeconds = ((high.slot.bytes - Logic.DIRECT_PREBUFFER_HEADER_BYTES) * 8) / 5e6;
    assert.ok(highSeconds >= 9.99 && highSeconds <= 10.01, `about 10 s (${highSeconds})`);
});

test('the 3 s handoff never waits forever: a stall or no metadata in time returns the card to its ladder', async () => {
    function setup() {
        const errors = [];
        const timers = [];
        const h = harness({
            onHandoffError: (index, media, state) => errors.push({ index, state }),
            timers: {
                setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
                clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
            },
        });
        return { h, errors, timers };
    }
    async function handOff({ h }) {
        await h.sync(decide(0), 0);
        const media = h.medias[1];
        const listeners = {};
        media.addEventListener = (type, fn) => { listeners[type] = fn; };
        media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
        media.play = () => { media.paused = false; return Promise.resolve(); };
        media.paused = false;
        media.currentTime = 4;
        media.readyState = 0;
        await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
        assert.equal(media.src, 'https://cdn.example/1.mp4');
        return { media, listeners };
    }
    for (const trigger of ['stalled', 'timeout']) {
        const ctx = setup();
        const { listeners } = await handOff(ctx);
        assert.equal(ctx.timers.length, 1);
        assert.equal(ctx.timers[0].ms, Pre.HANDOFF_TIMEOUT_MS);
        // 'suspend' alone is not a failure; nothing is listening for it.
        assert.equal(listeners.suspend, undefined);
        if (trigger === 'stalled') listeners.stalled();
        else ctx.timers[0].fn();
        assert.deepEqual(ctx.errors, [{ index: 1, state: { url: 'https://cdn.example/1.mp4', resumeAt: 4, wasPaused: false } }], trigger);
        assert.equal(ctx.h.session.get(1), null, 'the slot is dropped');
        assert.equal(listeners.stalled, undefined);
        assert.equal(listeners.error, undefined);
    }
    // After the metadata a second watchdog waits for a playable frame. Once
    // a frame arrives, a stall is ordinary buffering and the watchdog is
    // off. If the viewer then pauses and the file fails, the pause is what
    // is reported (recovery must not resume a paused card).
    const ctx = setup();
    const { media, listeners } = await handOff(ctx);
    media.readyState = 1;
    listeners.loadedmetadata();
    assert.equal(media.paused, false, 'resumed after the handoff');
    assert.equal(ctx.timers[0].fn, null, 'metadata watchdog cleared');
    assert.equal(ctx.timers.length, 2, 'a frame watchdog is armed');
    assert.equal(ctx.timers[1].ms, Pre.HANDOFF_TIMEOUT_MS);
    assert.equal(listeners.stalled, undefined);
    media.readyState = 2;
    listeners.loadeddata();
    assert.equal(ctx.timers[1].fn, null, 'frame watchdog cleared by the first frame');
    assert.equal(listeners.loadeddata, undefined);
    assert.equal(listeners.canplay, undefined);
    assert.deepEqual(ctx.errors, []);
    media.pause();
    media.currentTime = 8;
    listeners.error();
    assert.deepEqual(ctx.errors, [{ index: 1, state: { url: 'https://cdn.example/1.mp4', resumeAt: 8, wasPaused: true } }]);
});

test('the 3 s handoff: a full URL that stalls after its metadata (no frame) returns the card to its ladder', async () => {
    const errors = [];
    const timers = [];
    const h = harness({
        onHandoffError: (index, media, state) => errors.push({ index, state }),
        timers: {
            setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
            clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
        },
    });
    await h.sync(decide(0), 0);
    const media = h.medias[1];
    const listeners = {};
    media.addEventListener = (type, fn) => { listeners[type] = fn; };
    media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
    media.play = () => { media.paused = false; return Promise.resolve(); };
    media.paused = false;
    media.currentTime = 4;
    media.readyState = 0;
    await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    // The relay answers the metadata, then holds the socket: readyState 1.
    media.readyState = 1;
    listeners.loadedmetadata();
    assert.equal(timers.length, 2);
    // A canplay that still has no frame does not disarm the watchdog.
    listeners.canplay();
    assert.equal(typeof timers[1].fn, 'function');
    timers[1].fn();
    assert.deepEqual(errors, [{ index: 1, state: { url: 'https://cdn.example/1.mp4', resumeAt: 4, wasPaused: false } }]);
    assert.equal(h.session.get(1), null, 'the slot is dropped');
    assert.equal(listeners.loadeddata, undefined);
    assert.equal(listeners.canplay, undefined);
    assert.equal(listeners.error, undefined);

    // Metadata missed but present when the first watchdog fires: the frame
    // watchdog still follows.
    const later = [];
    const t2 = [];
    const h2 = harness({
        onHandoffError: (index, m, state) => later.push({ index, state }),
        timers: {
            setTimeout: (fn, ms) => { t2.push({ fn, ms }); return t2.length; },
            clearTimeout: (id) => { if (t2[id - 1]) t2[id - 1].fn = null; },
        },
    });
    await h2.sync(decide(0), 0);
    const m2 = h2.medias[1];
    const l2 = {};
    m2.addEventListener = (type, fn) => { l2[type] = fn; };
    m2.removeEventListener = (type, fn) => { if (l2[type] === fn) delete l2[type]; };
    m2.paused = false;
    m2.currentTime = 2;
    m2.readyState = 0;
    await h2.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    m2.readyState = 1;
    t2[0].fn();
    assert.equal(t2.length, 2, 'frame watchdog armed after a late metadata');
    t2[1].fn();
    assert.equal(later.length, 1);
    assert.equal(later[0].index, 1);
});

test('the 3 s handoff: a frame at the opening position does not skip the watchdog for the resume seek', async () => {
    async function handOff() {
        const errors = [];
        const timers = [];
        const h = harness({
            onHandoffError: (index, m, state) => errors.push({ index, state }),
            timers: {
                setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
                clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
            },
        });
        await h.sync(decide(0), 0);
        const media = h.medias[1];
        const listeners = {};
        media.addEventListener = (type, fn) => { listeners[type] = fn; };
        media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
        media.play = () => { media.paused = false; return Promise.resolve(); };
        media.paused = false;
        media.currentTime = 4;
        media.readyState = 0;
        await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
        // The full file opens at 0 with a frame already decoded there.
        media.currentTime = 0;
        media.readyState = 2;
        listeners.loadedmetadata();
        assert.equal(media.currentTime, 4, 'seeks back to the resume position');
        assert.equal(timers.length, 2, 'the frame watchdog is armed after the seek');
        assert.equal(typeof timers[1].fn, 'function');
        // The seek is pending and the resume position has no data yet.
        media.seeking = true;
        media.readyState = 1;
        listeners.canplay();
        listeners.loadeddata();
        assert.equal(typeof timers[1].fn, 'function', 'no frame at the resume position yet');
        return { h, media, listeners, timers, errors };
    }
    // The relay never delivers the resume position: back to the ladder.
    const stuck = await handOff();
    stuck.timers[1].fn();
    assert.deepEqual(stuck.errors, [{ index: 1, state: { url: 'https://cdn.example/1.mp4', resumeAt: 4, wasPaused: false } }]);
    assert.equal(stuck.h.session.get(1), null, 'the slot is dropped');
    assert.equal(stuck.listeners.seeked, undefined);
    assert.equal(stuck.listeners.playing, undefined);
    // The seek completes with a frame: the watchdog is off.
    const ok = await handOff();
    ok.media.seeking = false;
    ok.media.readyState = 3;
    ok.listeners.seeked();
    assert.equal(ok.timers[1].fn, null, 'frame watchdog cleared once the seek lands');
    assert.equal(ok.listeners.seeked, undefined);
    assert.deepEqual(ok.errors, []);
});

test('main.js: the prefix fallback keeps a frame watchdog after the metadata and the resume seek', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['cardOnScreen', 'continueFromPrefix', 'restorePosition']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let currentVideoIndex = 2;
        let activePlay = 2;
        let preloadsHeldForAd = false;
        let pausedForAd = false;
        let isMuted = true;
        let playToken = 1;
        let directSession = state.session || null;
        const timers = state.timers;
        function setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; }
        function clearTimeout(id) { if (timers[id - 1]) timers[id - 1].fn = null; }
        function releasePrebuffer(card) { card._prebuffer = null; }
        function recoverFromHandoff(index, options) {
            state.recovered.push({ index, ...options });
            return Promise.resolve();
        }
        ${source}
        return { continueFromPrefix };
    `);
    const playUrl = Logic.relayUrl(MEDIA, 'media', 'tokyomotion', 'https://cdn.example/r.mp4');
    function start() {
        const state = { timers: [], recovered: [] };
        const api = build(state);
        const card = {
            dataset: { index: '2' },
            classList: { contains: () => false },
            _prebuffer: { url: playUrl, blobUrl: 'blob:9' },
        };
        const listeners = {};
        const media = fakeMedia();
        media.src = 'blob:9';
        media.currentTime = 7.5;
        media.paused = false;
        media.addEventListener = (type, fn) => { listeners[type] = fn; };
        media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
        api.continueFromPrefix(card, media);
        // The new resource opens at 0 with a frame there, then seeks.
        media.currentTime = 0;
        media.readyState = 2;
        listeners.loadedmetadata();
        assert.equal(media.currentTime, 7.5);
        assert.equal(state.timers.length, 2, 'a frame watchdog follows the metadata');
        assert.equal(state.timers[0].fn, null, 'metadata watchdog cleared');
        media.seeking = true;
        media.readyState = 1;
        listeners.canplay();
        assert.equal(typeof state.timers[1].fn, 'function');
        return { state, media, listeners };
    }
    const stuck = start();
    stuck.state.timers[1].fn();
    assert.deepEqual(stuck.state.recovered, [{ index: 2, resumeAt: 7.5, wasPaused: false }]);
    const ok = start();
    ok.media.seeking = false;
    ok.media.readyState = 3;
    ok.listeners.seeked();
    assert.equal(ok.state.timers[1].fn, null);
    assert.equal(ok.listeners.seeked, undefined);
    assert.deepEqual(ok.state.recovered, []);
});

test('kept no-store HLS segments reach hls.js through the fragment loader, once, inside the memory cap', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/p.m3u8');
    const body = `#EXTM3U\n${Array.from({ length: 6 }, (_, i) => `#EXTINF:4,\nhttps://cdn.example/v/s${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const fetched = [];
    const session = Pre.createSession({
        fetch: async (url) => {
            fetched.push(String(url));
            if (url === playlistUrl) return new Response(body, { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
            return new Response(new Uint8Array(100).fill(7), { status: 200, headers: { 'cache-control': 'no-store' } });
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    const medias = [fakeMedia(), fakeMedia()];
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playlistUrl, kind: 'hls', relaySlot: false, durationSec: 60, startSec: 0, eligible: true,
        } : null),
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    assert.deepEqual(fetched, [playlistUrl, 'https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts', 'https://cdn.example/v/s2.ts']);
    assert.equal(session.stats().bytes, 300, 'held bytes count toward the memory cap');

    class BaseLoader {
        constructor() {
            this.stats = { loading: { start: 0, first: 0, end: 0 }, loaded: 0, total: 0, aborted: false };
            this.network = [];
        }

        load(context) { this.network.push(context.url); }

        abort() { this.stats.aborted = true; }

        destroy() {}
    }
    const Loader = Pre.cachedLoaderClass(BaseLoader, (url, range) => session.takeSegment(url, range));
    const hit = new Loader({});
    const response = await new Promise((resolve) => {
        hit.load({ url: 'https://cdn.example/v/s0.ts' }, {}, { onSuccess: (res) => resolve(res) });
    });
    assert.ok(response.data instanceof ArrayBuffer);
    assert.equal(response.data.byteLength, 100);
    assert.equal(new Uint8Array(response.data)[0], 7);
    assert.deepEqual(hit.network, [], 'served from memory, no request');
    assert.equal(hit.stats.loaded, 100);
    assert.equal(session.stats().bytes, 200, 'handed over: no longer held');
    // Handed out once; a segment never preloaded goes to the network.
    const again = new Loader({});
    again.load({ url: 'https://cdn.example/v/s0.ts' }, {}, { onSuccess: () => assert.fail('served twice') });
    assert.deepEqual(again.network, ['https://cdn.example/v/s0.ts']);
    const far = new Loader({});
    far.load({ url: 'https://cdn.example/v/s5.ts' }, {}, { onSuccess: () => assert.fail('never preloaded') });
    assert.deepEqual(far.network, ['https://cdn.example/v/s5.ts']);
    // An aborted cached load never calls back.
    const aborted = new Loader({});
    let called = false;
    aborted.load({ url: 'https://cdn.example/v/s1.ts' }, {}, { onSuccess: () => { called = true; } });
    aborted.abort();
    await tick();
    assert.equal(called, false);
    assert.equal(Pre.contextRange({ rangeStart: 1000, rangeEnd: 2000 }), 'bytes=1000-1999');
    assert.equal(Pre.contextRange({ rangeStart: 0, rangeEnd: 0 }), '');
    assert.equal(Pre.segmentKey('u', 'bytes=0-9'), 'u bytes=0-9');
    // A feed switch frees whatever is still held, also for a card that
    // still references the dropped slot.
    const kept = session.get(1);
    assert.ok(kept.held.size > 0);
    session.cancelAll();
    assert.equal(kept.held.size, 0, 'the segments themselves are released, not only uncounted');
    assert.equal(session.stats().bytes, 0);
    assert.equal(session.takeSegment('https://cdn.example/v/s2.ts', ''), null);
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /hlsConfig\.fLoader = DirectPrebuffer\.cachedLoaderClass\(/);
});

test('main.js: an HLS step keeps the preload slot so hls.js gets the held segments instead of refetching them', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['isHls', 'clearMedia', 'holdsHlsPrefix']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        function releasePrebuffer(card) { state.released += 1; card._prebuffer = null; }
        function releaseMedia() { state.media += 1; }
        function nativeHlsPlayer() { return Boolean(state.native); }
        function hlsJsAvailable() { return Boolean(state.hlsJs); }
        ${source}
        return { clearMedia, holdsHlsPrefix };
    `);
    const state = { released: 0, media: 0 };
    const api = build(state);
    const hlsPlayback = { kind: 'hls', url: 'https://cdn.example/v/p.m3u8' };
    const filePlayback = { kind: 'file', url: 'https://cdn.example/a.mp4' };
    const hlsSlot = () => ({ kind: 'hls', url: 'x', held: new Map([['s0 ', new ArrayBuffer(4)]]) });
    const makeCard = (slot) => {
        let destroyed = 0;
        return {
            _prebuffer: slot,
            _warmUrl: 'w',
            _hls: { destroy() { destroyed += 1; } },
            destroyed: () => destroyed,
            querySelector: () => ({}),
        };
    };
    for (const mode of ['direct', 'playlist-proxy', 'proxy']) {
        assert.equal(api.holdsHlsPrefix(makeCard(hlsSlot()), mode, hlsPlayback), true, mode);
    }
    assert.equal(api.holdsHlsPrefix(makeCard(hlsSlot()), 'embed', hlsPlayback), false);
    assert.equal(api.holdsHlsPrefix(makeCard(hlsSlot()), 'direct', filePlayback), false, 'files use holdsWarmMedia');
    assert.equal(api.holdsHlsPrefix(makeCard({ kind: 'hls', held: new Map() }), 'direct', hlsPlayback), false, 'nothing held');
    assert.equal(api.holdsHlsPrefix(makeCard({ kind: 'file', blobUrl: 'blob:1' }), 'direct', hlsPlayback), false);
    assert.equal(api.holdsHlsPrefix(makeCard(null), 'direct', hlsPlayback), false);

    // The element and any old hls.js are reset, the slot is not.
    const slot = hlsSlot();
    const card = makeCard(slot);
    api.clearMedia(card, api.holdsHlsPrefix(card, 'playlist-proxy', hlsPlayback));
    assert.equal(card._prebuffer, slot, 'held segments survive until hls.js takes them');
    assert.equal(state.released, 0);
    assert.equal(card._hls, null);
    assert.equal(card.destroyed(), 1);
    assert.equal(card._warmUrl, null);
    // Any other reset still releases it.
    api.clearMedia(card);
    assert.equal(state.released, 1);
    assert.equal(card._prebuffer, null);
    assert.match(main, /else clearMedia\(card, holdsHlsPrefix\(card, mode, playback\)\);/);

    // Safari with hls.js support (Media Source): the held segments are kept
    // and the card mounts hls.js, so the preloaded bytes reach the player.
    const safariMse = build({ released: 0, media: 0, native: true, hlsJs: true });
    for (const mode of ['direct', 'playlist-proxy', 'proxy']) {
        assert.equal(safariMse.holdsHlsPrefix(makeCard(hlsSlot()), mode, hlsPlayback), true, `safari+mse ${mode}`);
    }

    // A native-only player (no hls.js): no fragment loader can take held
    // segments, so the slot is never kept, an HLS card is warmed through the
    // HTTP cache only (nativeHls -> cacheOnly), and the native mount frees
    // whatever the card still holds.
    const nativeState = { released: 0, media: 0, native: true };
    const native = build(nativeState);
    for (const mode of ['direct', 'playlist-proxy', 'proxy']) {
        assert.equal(native.holdsHlsPrefix(makeCard(hlsSlot()), mode, hlsPlayback), false, mode);
    }
    const nativeCard = makeCard(hlsSlot());
    native.clearMedia(nativeCard, native.holdsHlsPrefix(nativeCard, 'playlist-proxy', hlsPlayback));
    assert.equal(nativeState.released, 1, 'held segments are freed before the native player mounts');
    assert.equal(nativeCard._prebuffer, null);
    const describe = /async function describeDirectCard\(index, signal\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.doesNotMatch(describe, /nativeHlsPlayer\(\)\) return \{ url: '', eligible: false \}/, 'native HLS stays eligible');
    assert.match(describe, /const nativeHls = target\.kind === 'hls' && nativeHlsPlayer\(\) && !hlsJsAvailable\(\);/);
    assert.match(describe, /\n\s+nativeHls,\n/);
    const mount = /function mountHls\(card, index, url, stallMs\) \{([\s\S]*?)\n\}/.exec(main)[1];
    assert.match(mount, /const nativeCapable = useNativeHls\(media\);\n\s+if \(nativeCapable && !\(hlsJsAvailable\(\) && cardHoldsHlsSegments\(card\)\)\) \{\n\s+const headUrl = warmedHeadPlaylist\(card, url\);\n\s+\/\/[^\n]*\n\s+releasePrebuffer\(card\);\n\s+if \(headUrl\) return mountNativeHead\(card, index, url, headUrl, stallMs\);\n\s+return mountFile\(card, index, url, stallMs\);/);

    // ...except a warmed relay head playlist (slot.playUrl): the native
    // player plays that URL, so its slot survives the step's reset.
    const headSlot = { kind: 'hls', url: 'x', warmed: true, playUrl: 'x&head=10', held: new Map() };
    const headCard = makeCard(headSlot);
    assert.equal(native.holdsHlsPrefix(headCard, 'playlist-proxy', hlsPlayback), true);
    native.clearMedia(headCard, native.holdsHlsPrefix(headCard, 'playlist-proxy', hlsPlayback));
    assert.equal(headCard._prebuffer, headSlot);
    assert.match(describe, /headUrl: nativeHls \? Logic\.relayHeadPlaylistUrl\(url, Logic\.DIRECT_PREBUFFER_SECONDS\) : '',/);
});

test('main.js: a native-only card plays its warmed head playlist, and the plain playlist if that fails', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['warmedHeadPlaylist', 'mountNativeHead']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', 'window', `
        let playToken = 1;
        function cardOnScreen() { return state.onScreen; }
        function clearMedia() { state.cleared += 1; }
        function mountFile(card, index, url) { state.mounts.push(url); return Promise.resolve(state.ok(url)); }
        ${source}
        return { warmedHeadPlaylist, mountNativeHead, swipe: () => { playToken += 1; } };
    `);
    const win = { location: { href: 'https://shorts.example/' } };
    const plain = 'https://media.example/proxy/playlist?source=twivideo&url=p.m3u8';
    const head = `${plain}&head=10`;
    const api = build({}, win);
    const slot = { kind: 'hls', url: plain, warmed: true, playUrl: head };
    assert.equal(api.warmedHeadPlaylist({ _prebuffer: slot }, plain), head);
    assert.equal(api.warmedHeadPlaylist({ _prebuffer: slot }, 'https://media.example/other.m3u8'), '', 'another URL');
    assert.equal(api.warmedHeadPlaylist({ _prebuffer: { ...slot, playUrl: '' } }, plain), '', 'warmed through the plain URL');
    assert.equal(api.warmedHeadPlaylist({ _prebuffer: { ...slot, warmed: false } }, plain), '');
    assert.equal(api.warmedHeadPlaylist({ _prebuffer: null }, plain), '');

    const run = async (ok, onScreen = true) => {
        const state = { onScreen, cleared: 0, mounts: [], ok };
        const played = await build(state, win).mountNativeHead({}, 2, plain, head, 8000);
        return { played, ...state };
    };
    const good = await run(() => true);
    assert.deepEqual(good.mounts, [head], 'the warmed head playlist plays');
    assert.equal(good.played, true);
    const fallback = await run((url) => url === plain);
    assert.deepEqual(fallback.mounts, [head, plain], 'then the plain playlist once');
    assert.equal(fallback.played, true);
    assert.equal(fallback.cleared, 1);
    const gone = await run(() => false, false);
    assert.deepEqual(gone.mounts, [head], 'nothing more on a card the viewer left');
});

test('Safari with Media Source plays a card holding preloaded segments through hls.js', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['hlsJsAvailable', 'cardHoldsHlsSegments']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('window', `${source}\nreturn { hlsJsAvailable, cardHoldsHlsSegments };`);
    const withHls = build({ Hls: { isSupported: () => true, DefaultConfig: { loader: function Loader() {} } } });
    assert.equal(withHls.hlsJsAvailable(), true);
    assert.equal(build({ Hls: { isSupported: () => false, DefaultConfig: { loader() {} } } }).hlsJsAvailable(), false);
    assert.equal(build({}).hlsJsAvailable(), false);
    assert.equal(build({ Hls: { isSupported() { throw new Error('x'); } } }).hlsJsAvailable(), false);
    assert.equal(withHls.cardHoldsHlsSegments({ _prebuffer: { kind: 'hls', held: new Map([['a ', new Uint8Array(1)]]) } }), true);
    assert.equal(withHls.cardHoldsHlsSegments({ _prebuffer: { kind: 'hls', held: new Map() } }), false);
    assert.equal(withHls.cardHoldsHlsSegments({ _prebuffer: null }), false);
});

test('an in-feed ad also stops a 2g metadata load', async () => {
    const h = harness();
    await h.sync(decide(0, { policy: Logic.preloadPolicy({ effectiveType: '2g' }) }), 0);
    assert.equal(h.medias[1].src, 'https://cdn.example/1.mp4');
    assert.equal(h.medias[1].preload, 'metadata');
    h.session.cancelPending();
    assert.equal(h.medias[1].src, '');
    assert.equal(h.medias[1].preload, 'none');
    assert.equal(h.session.get(1), null);
});

test('main.js: a failed handoff never runs the ladder (or mounts an embed) behind an in-feed ad', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['deferHandoffRecovery', 'resumeHandoffRecovery', 'recoverFromHandoff', 'runHandoffLadder']
        .map((name) => new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let preloadsHeldForAd = state.held;
        let pausedForAd = false;
        let playToken = 1;
        let currentVideoIndex = 2;
        let activePlay = 2;
        const MAX_LADDER_STEPS = 8;
        const videos = { 2: { playback: { kind: 'file', url: 'https://cdn.example/a.mp4' } } };
        const Logic = { playbackCurrent: () => true, orderModes: (modes) => modes };
        const ladderMemory = { get: () => null };
        function cardAt() { return state.card; }
        function cardOnScreen() { return true; }
        function sourceOf() { return 'tokyomotion'; }
        function playbackState() { return {}; }
        function forcedModeFor() { return 'auto'; }
        function setCardLoading() {}
        async function resolvePlayback(video) { return video.playback; }
        function isHls() { return false; }
        function playbackNeedsProxy() { return false; }
        function modesFor() { return ['direct', 'proxy', 'embed']; }
        async function tryMode(mode) {
            state.steps.push(mode);
            if (state.adDuring) preloadsHeldForAd = true;
            return mode === 'embed';
        }
        function clearMedia() { state.cleared += 1; }
        function restorePosition() {}
        function showPlayIcon() {}
        function suspendPlaybackForAd() { state.suspended += 1; }
        function skipAfter() { state.skipped += 1; }
        ${source}
        return {
            recoverFromHandoff,
            resumeHandoffRecovery,
            endAd: () => { preloadsHeldForAd = false; state.adDuring = false; },
            pausedForAd: () => pausedForAd,
        };
    `);
    // The ad is already on screen: nothing mounts, the recovery waits.
    const card = { querySelector: () => null };
    const held = { held: true, card, steps: [], cleared: 0, suspended: 0, skipped: 0 };
    const api = build(held);
    await api.recoverFromHandoff(2, { resumeAt: 7, wasPaused: false });
    assert.deepEqual(held.steps, [], 'nothing mounts behind the ad');
    assert.equal(held.cleared, 1, 'the failed source is released');
    assert.deepEqual(card._handoffRecovery, { resumeAt: 7, wasPaused: false, token: 1 });
    assert.equal(api.pausedForAd(), true, 'scrolling back resumes it');
    // Back on the card: the ladder runs from the same spot.
    api.endAd();
    assert.equal(api.resumeHandoffRecovery(2), true);
    await tick();
    assert.deepEqual(held.steps, ['direct', 'proxy', 'embed']);
    assert.equal(card._handoffRecovery, null);
    assert.equal(held.suspended, 0);

    // The ad comes on screen while a file step runs: the ladder stops
    // there, the embed step never mounts, nothing is skipped underneath.
    const card2 = { querySelector: () => null };
    const during = { held: false, adDuring: true, card: card2, steps: [], cleared: 0, suspended: 0, skipped: 0 };
    await build(during).recoverFromHandoff(2, { resumeAt: 3, wasPaused: true });
    assert.deepEqual(during.steps, ['direct']);
    assert.equal(during.skipped, 0);
    assert.equal(card2._handoffRecovery.resumeAt, 3);
    assert.equal(card2._handoffRecovery.wasPaused, true);
    // The observer runs the waiting recovery when the card comes back.
    assert.match(main, /function reopenPreloads\(index\) \{\n\s+preloadsHeldForAd = false;\n[\s\S]*?resumeHandoffRecovery\(index\);/);
    assert.match(main, /card\._handoffRecovery = null;\n\s+releasePrebuffer\(card\);/, 'leaving the card forgets it');
});

test('reusableFromCache: only responses the HTTP cache hands back without the network count as warmed', () => {
    const res = (headers) => new Response('x', { status: 200, headers });
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 'public, max-age=600' }), now), true);
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 'private, max-age=60' }), now), true);
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 'no-store' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 'no-cache' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 'public, no-cache, max-age=600' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 'max-age=0' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ 'cache-control': 's-maxage=600' }), now), false, 'no browser freshness, no validator');
    assert.equal(Pre.reusableFromCache(res({ pragma: 'no-cache' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ expires: 'Thu, 01 Jan 2026 01:00:00 GMT' }), now), true);
    assert.equal(Pre.reusableFromCache(res({ expires: 'Wed, 31 Dec 2025 23:00:00 GMT' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ expires: '0' }), now), false);
    assert.equal(Pre.reusableFromCache(res({ 'last-modified': 'Wed, 31 Dec 2025 00:00:00 GMT' }), now), true, 'heuristic freshness');
    assert.equal(Pre.reusableFromCache(res({}), now), false, 'no freshness information and no validator');
    // A playlist is skipped only when it is no-store (a live window).
    assert.equal(Pre.uncacheable(res({ 'cache-control': 'no-cache' })), false);
    assert.equal(Pre.uncacheable(res({ 'cache-control': 'no-store' })), true);
});

test('no-cache HLS segments without validators are held for hls.js, not downloaded twice', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'twivideo', 'https://cdn.example/v/p.m3u8');
    const body = `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n${Array.from({ length: 6 }, (_, i) => `#EXTINF:4,\nhttps://cdn.example/v/s${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const run = async (nativeHls) => {
        const fetched = [];
        const session = Pre.createSession({
            fetch: async (url) => {
                fetched.push(String(url));
                if (url === playlistUrl) return new Response(body, { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
                return new Response(new Uint8Array(100).fill(3), { status: 200, headers: { 'cache-control': 'no-cache' } });
            },
            createObjectURL: () => 'blob:x',
            revokeObjectURL: () => {},
        });
        await session.sync({
            decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
            currentIndex: 0,
            describe: async (index) => (index === 1 ? {
                url: playlistUrl, kind: 'hls', relaySlot: false, nativeHls, durationSec: 60, startSec: 0, eligible: true,
            } : null),
            mediaAt: () => fakeMedia(),
            onSlot: () => {},
        });
        return { fetched, session };
    };
    // hls.js (Chrome, Firefox, and Safari with Media Source): all three
    // opening segments are kept and handed to the fragment loader.
    const hlsJs = await run(false);
    assert.deepEqual(hlsJs.fetched, [playlistUrl, 'https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts', 'https://cdn.example/v/s2.ts']);
    assert.equal(hlsJs.session.get(1).held.size, 3);
    assert.equal(hlsJs.session.stats().bytes, 300);
    for (let i = 0; i < 3; i += 1) {
        const data = hlsJs.session.takeSegment(`https://cdn.example/v/s${i}.ts`, '');
        assert.ok(data instanceof ArrayBuffer && data.byteLength === 100, `s${i} served from memory`);
    }
    assert.equal(hlsJs.session.stats().bytes, 0);
    // A native-only player (no hls.js) cannot take them and its HTTP cache
    // would not hand them back: the first one is cancelled unread, nothing
    // more is requested, and the card is not counted as warmed.
    const nativeOnly = await run(true);
    assert.deepEqual(nativeOnly.fetched, [playlistUrl, 'https://cdn.example/v/s0.ts']);
    assert.notEqual(nativeOnly.session.get(1) && nativeOnly.session.get(1).warmed, true);
    assert.equal(nativeOnly.session.stats().bytes, 0);
});

test('the memory cap leaves room for all five ahead cards at a full per-card share', async () => {
    assert.ok(Logic.PRELOAD_MAX_BYTES >= (Logic.PRELOAD_NEXT + 1) * Logic.PRELOAD_MAX_CARD_BYTES,
        'every ahead card plus the card on screen');
    // Five 6.4 Mbps MP4s, each ~10 s under the per-card limit.
    const durationSec = 600;
    const total = Math.round((6.4e6 / 8) * durationSec);
    const budget = Logic.preloadByteBudget({ durationSec, contentLength: total, capSeconds: 10 });
    assert.equal(budget, 8_000_000 + Logic.DIRECT_PREBUFFER_HEADER_BYTES);
    assert.ok(budget < Logic.PRELOAD_MAX_CARD_BYTES);
    const ranges = [];
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            const range = init.headers.Range;
            ranges.push({ url: String(url), range });
            const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
            return new Response(new Uint8Array(to - from + 1), {
                status: 206,
                headers: { 'content-range': `bytes ${from}-${to}/${total}` },
            });
        },
        createObjectURL: (blob) => `blob:${blob.size}`,
        revokeObjectURL: () => {},
    });
    const medias = Array.from({ length: 8 }, () => fakeMedia());
    await session.sync({
        decision: decide(0),
        currentIndex: 0,
        describe: async (index) => ({
            url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec, startSec: 0, eligible: true,
        }),
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    for (const index of [1, 2, 3, 4, 5]) {
        assert.equal(session.get(index).bytes, budget, `card ${index} keeps its full ~10 s`);
        assert.equal(medias[index].src, `blob:${budget}`);
    }
    assert.equal(session.stats().bytes, 5 * budget);
    assert.ok(session.stats().bytes <= Logic.PRELOAD_MAX_BYTES);
    // One probe and one capped read per card, nothing else.
    assert.equal(ranges.filter((call) => call.range === 'bytes=0-0').length, 5);
    assert.equal(ranges.filter((call) => call.range === `bytes=0-${budget - 1}`).length, 5);
});

test('the look-ahead window stays 5 cards across a page boundary while the board has more', () => {
    const PAGE = 24;
    assert.equal(Logic.LOAD_MORE_AHEAD > Logic.PRELOAD_NEXT, true);
    // The first card whose window would run past the end of a page.
    const firstShort = PAGE - Logic.PRELOAD_NEXT;
    assert.equal(Logic.directPrebufferDecision({ currentIndex: firstShort, total: PAGE }).ahead, Logic.PRELOAD_NEXT - 1);
    // The next page is asked for a few swipes before that.
    const trigger = Array.from({ length: PAGE }, (_, index) => index)
        .find((index) => Logic.shouldLoadMore({ index, total: PAGE, hasMore: true, loading: false }));
    assert.ok(trigger <= firstShort - 2, `next page requested at card ${trigger}, window shrinks at ${firstShort}`);
    assert.equal(Logic.shouldLoadMore({ index: trigger - 1, total: PAGE, hasMore: true, loading: false }), false);
    // With the next page in, cards 19..23 keep a full window.
    for (let index = firstShort; index < PAGE; index += 1) {
        assert.equal(Logic.directPrebufferDecision({ currentIndex: index, total: 2 * PAGE }).ahead, Logic.PRELOAD_NEXT, `card ${index}`);
    }
    // A board with nothing more still ends where it ends.
    assert.equal(Logic.shouldLoadMore({ index: 23, total: PAGE, hasMore: false, loading: false }), false);
    // main.js re-plans the window once the page is appended.
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /videos = Logic\.appendFeed\(videos, pageVideos, feedOrder\);\n\s+appendCards\(\);\n\s+primeDirectPrebuffer\(currentVideoIndex\);/);
});

test('an HLS card with a start offset (Pornhub 5 s) still warms the 0-10 s segments; the offset applies on play', async () => {
    const playlistUrl = Logic.relayUrl(MEDIA, 'playlist', 'pornhub', 'https://cdn.example/v/p.m3u8');
    const body = `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n${Array.from({ length: 6 }, (_, i) => `#EXTINF:5,\nhttps://cdn.example/v/s${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const fetched = [];
    const session = Pre.createSession({
        fetch: async (url) => {
            fetched.push(String(url));
            if (url === playlistUrl) return new Response(body, { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
            return new Response(new Uint8Array(100), { status: 200, headers: { 'cache-control': 'public, max-age=600' } });
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    await session.sync({
        decision: decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }),
        currentIndex: 0,
        describe: async (index) => (index === 1 ? {
            url: playlistUrl, kind: 'hls', relaySlot: false, durationSec: 60, startSec: 5, eligible: true,
        } : null),
        mediaAt: () => fakeMedia(),
        onSlot: () => {},
    });
    assert.deepEqual(fetched, [playlistUrl, 'https://cdn.example/v/s0.ts', 'https://cdn.example/v/s1.ts'],
        'the 0-5 s and 5-10 s segments, not 10-15 s');
    assert.equal(session.get(1).warmed, true);
});

test('main.js: hls.js failing on a held prefix in Safari retries the same URL in the native player', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = /async function mountHlsStep\([^)]*\) \{[\s\S]*?\n\}/.exec(main)[0];
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        function useNativeHls() { return state.native; }
        function hlsJsAvailable() { return state.hlsJs; }
        function cardHoldsHlsSegments(card) { return Boolean(card._prebuffer); }
        function clearMedia(card) { state.cleared += 1; card._prebuffer = null; }
        async function mountHls(card, index, url) {
            const via = state.native && !(state.hlsJs && card._prebuffer) ? 'native' : 'hls.js';
            state.mounts.push({ via, url });
            return via === 'native' ? state.nativeOk : state.hlsJsOk;
        }
        ${source}
        return mountHlsStep;
    `);
    const run = async (state, current = true) => {
        const s = { cleared: 0, mounts: [], ...state };
        const card = { _prebuffer: { kind: 'hls' }, querySelector: () => ({}) };
        const played = await build(s)(card, 3, 'https://m/p.m3u8', 8000, () => current);
        return { played, ...s };
    };
    const safari = await run({ native: true, hlsJs: true, hlsJsOk: false, nativeOk: true });
    assert.equal(safari.played, true, 'the native player rescues the step');
    assert.deepEqual(safari.mounts.map((m) => m.via), ['hls.js', 'native']);
    assert.equal(safari.mounts[1].url, 'https://m/p.m3u8', 'same URL');
    assert.equal(safari.cleared, 1);
    // hls.js worked: no second mount.
    const ok = await run({ native: true, hlsJs: true, hlsJsOk: true, nativeOk: true });
    assert.deepEqual(ok.mounts.map((m) => m.via), ['hls.js']);
    // Not Safari: hls.js is the only player; the step fails as before.
    const chrome = await run({ native: false, hlsJs: true, hlsJsOk: false, nativeOk: true });
    assert.equal(chrome.played, false);
    assert.equal(chrome.mounts.length, 1);
    // A swipe during the step: nothing is mounted on the old card.
    const stale = await run({ native: true, hlsJs: true, hlsJsOk: false, nativeOk: true }, false);
    assert.equal(stale.played, false);
    assert.equal(stale.mounts.length, 1);
    for (const call of ['playback.url', 'playlistProxy(sourceId, playback.url)', 'proxied']) {
        assert.ok(main.includes(`mountHlsStep(card, index, ${call}, stallMs, stillCurrent)`), call);
    }
});

test('main.js: a fatal hls.js error after the first frame on a Safari held-prefix card switches to the native player', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['fallBackToNativeHls', 'mountHls', 'restorePosition', 'resumeLanded']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', 'window', `
        let playToken = 1;
        let preloadsHeldForAd = false;
        let pausedForAd = false;
        let isMuted = true;
        const RESUME_SEEK_TIMEOUT_MS = 6000;
        const NATIVE_HLS_FALLBACK_TIMEOUT_MS = 30;
        const directSession = null;
        const DirectPrebuffer = {};
        const Logic = { hlsFrameReady: ({ readyState, videoWidth }) => readyState >= 2 && videoWidth > 0, HLS_FIRST_FRAME_GRACE_MS: 1 };
        function prepareVideo() {}
        function showPlayIcon() {}
        function useNativeHls() { return state.native; }
        function hlsJsAvailable() { return true; }
        function cardHoldsHlsSegments(card) { return Boolean(card._prebuffer); }
        function releasePrebuffer(card) { state.released += 1; card._prebuffer = null; }
        function mountFile(card, index, url) { state.nativeMounts.push(url); return Promise.resolve(true); }
        function cardOnScreen() { return state.onScreen; }
        function recoverFromHandoff(index, options) { state.recovered.push({ index, ...options }); return Promise.resolve(); }
        ${source}
        return { mountHls, newAttempt: () => { playToken += 1; } };
    `);
    const makeEnv = (state) => {
        const handlers = {};
        const hlsInstances = [];
        class FakeHls {
            constructor() { this.destroyed = false; hlsInstances.push(this); }
            static isSupported() { return true; }
            on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); }
            loadSource(url) { this.url = url; }
            attachMedia() {}
            destroy() { this.destroyed = true; }
        }
        FakeHls.Events = { ERROR: 'error', FRAG_LOADED: 'frag', MANIFEST_PARSED: 'parsed' };
        FakeHls.DefaultConfig = { loader: class {} };
        const fire = (event, data) => (handlers[event] || []).forEach((fn) => fn(event, data));
        const listeners = {};
        const media = fakeMedia();
        Object.assign(media, {
            style: {}, readyState: 0, videoWidth: 0, paused: false, plays: 0,
            play() { media.plays += 1; media.paused = false; return Promise.resolve(); },
            addEventListener(type, fn) { (listeners[type] = listeners[type] || new Set()).add(fn); },
            removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn); },
        });
        media.fire = (type) => [...(listeners[type] || [])].forEach((fn) => fn());
        const card = { _prebuffer: { kind: 'hls' }, _hls: null, dataset: { index: '3' }, querySelector: () => media };
        const api = build(state, { Hls: FakeHls });
        return { api, card, media, fire, hlsInstances };
    };
    const url = 'https://media.example/playlist/twivideo?u=p.m3u8';
    const start = async (env) => {
        const pending = env.api.mountHls(env.card, 3, url, 8000);
        env.media.readyState = 3;
        env.media.videoWidth = 720;
        env.media.fire('playing');
        assert.equal(await pending, true, 'hls.js showed a frame');
        assert.equal(env.card._hls, env.hlsInstances[0]);
    };

    // Safari, watching at 12 s: hls.js dies, the native player takes the same URL.
    const state = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const env = makeEnv(state);
    await start(env);
    env.media.currentTime = 12;
    env.fire('error', { fatal: false });
    assert.equal(env.card._hls, env.hlsInstances[0], 'a non-fatal error changes nothing');
    env.fire('error', { fatal: true, details: 'bufferAppendError' });
    assert.equal(env.hlsInstances[0].destroyed, true);
    assert.equal(env.card._hls, null);
    assert.equal(env.media.src, url, 'same URL in the native player');
    assert.equal(state.released, 1);
    env.media.currentTime = 0;
    env.media.fire('loadedmetadata');
    assert.equal(env.media.currentTime, 12, 'from the same position');
    assert.equal(env.media.plays, 1);
    // ...and a native failure too goes back to the ladder from there.
    env.media.fire('error');
    assert.deepEqual(state.recovered, [], 'listeners are gone after metadata');

    const failState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const failEnv = makeEnv(failState);
    await start(failEnv);
    failEnv.media.currentTime = 20;
    failEnv.media.paused = true;
    failEnv.fire('error', { fatal: true });
    failEnv.media.fire('error');
    assert.deepEqual(failState.recovered, [{ index: 3, resumeAt: 20, wasPaused: true }]);

    // Metadata arrives but the resume seek is still pending when the native
    // player errors: the card goes back to the ladder instead of sitting at
    // readyState 1.
    const seekState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const seekEnv = makeEnv(seekState);
    await start(seekEnv);
    seekEnv.media.currentTime = 15;
    seekEnv.fire('error', { fatal: true });
    seekEnv.media.readyState = 1;
    seekEnv.media.seeking = true;
    seekEnv.media.currentTime = 0;
    seekEnv.media.fire('loadedmetadata');
    assert.equal(seekEnv.media.currentTime, 15);
    assert.deepEqual(seekState.recovered, [], 'nothing yet: the seek is pending');
    seekEnv.media.fire('error');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seekState.recovered, [{ index: 3, resumeAt: 15, wasPaused: false }]);

    // The same, but the seek lands: no recovery, and a later error is not ours.
    const landState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const landEnv = makeEnv(landState);
    await start(landEnv);
    landEnv.media.currentTime = 15;
    landEnv.fire('error', { fatal: true });
    landEnv.media.readyState = 1;
    landEnv.media.seeking = true;
    landEnv.media.fire('loadedmetadata');
    landEnv.media.readyState = 3;
    landEnv.media.seeking = false;
    landEnv.media.fire('seeked');
    await new Promise((resolve) => setImmediate(resolve));
    landEnv.media.fire('error');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(landState.recovered, []);

    // Paused by the viewer: switched but not resumed.
    const pausedState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const pausedEnv = makeEnv(pausedState);
    await start(pausedEnv);
    pausedEnv.media.paused = true;
    pausedEnv.fire('error', { fatal: true });
    pausedEnv.media.fire('loadedmetadata');
    assert.equal(pausedEnv.media.plays, 0);

    // Not Safari: hls.js is the only player; nothing is switched.
    const chromeState = { native: false, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const chrome = makeEnv(chromeState);
    await start(chrome);
    chrome.fire('error', { fatal: true });
    assert.equal(chrome.card._hls, chrome.hlsInstances[0]);
    assert.notEqual(chrome.media.src, url);

    // Swiped away: hls.js is torn down but nothing is mounted off screen.
    const offState = { native: true, onScreen: false, released: 0, nativeMounts: [], recovered: [] };
    const off = makeEnv(offState);
    await start(off);
    off.fire('error', { fatal: true });
    assert.equal(off.card._hls, null);
    assert.notEqual(off.media.src, url);

    // The native player stalls before any metadata: no loadedmetadata and
    // no error ever come. The watchdog sends the card back to its ladder
    // instead of leaving it paused at readyState 0.
    const silentState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const silent = makeEnv(silentState);
    await start(silent);
    silent.media.currentTime = 9;
    silent.fire('error', { fatal: true });
    silent.media.readyState = 0;
    assert.equal(silent.media.src, url);
    assert.deepEqual(silentState.recovered, [], 'not before the timeout');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(silentState.recovered, [{ index: 3, resumeAt: 9, wasPaused: false }]);
    silent.media.fire('loadedmetadata');
    silent.media.fire('error');
    assert.equal(silentState.recovered.length, 1, 'listeners are gone after the timeout');

    // A 'stalled' event with no metadata yet counts as a failure right away.
    const stallState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const stall = makeEnv(stallState);
    await start(stall);
    stall.media.currentTime = 4;
    stall.fire('error', { fatal: true });
    stall.media.readyState = 0;
    stall.media.fire('stalled');
    assert.deepEqual(stallState.recovered, [{ index: 3, resumeAt: 4, wasPaused: false }]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(stallState.recovered.length, 1, 'the timer was cleared');

    // Metadata arrived but its event was missed: the timeout carries on with
    // the resume instead of failing.
    const missState = { native: true, onScreen: true, released: 0, nativeMounts: [], recovered: [] };
    const miss = makeEnv(missState);
    await start(miss);
    miss.media.currentTime = 7;
    miss.fire('error', { fatal: true });
    miss.media.readyState = 1;
    miss.media.currentTime = 0;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(miss.media.currentTime, 7, 'resumed at the same position');
    assert.deepEqual(missState.recovered, []);
});

test('the 3 s handoff keeps a blob that already holds the whole clip', async () => {
    const total = 600_000; // an 8 s clip
    const calls = [];
    const revoked = [];
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            const range = init.headers && init.headers.Range;
            calls.push({ url: String(url), range });
            const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
            const last = Math.min(to, total - 1);
            return new Response(new Uint8Array(last - from + 1), {
                status: 206,
                headers: { 'content-range': `bytes ${from}-${last}/${total}` },
            });
        },
        createObjectURL: () => 'blob:whole',
        revokeObjectURL: (url) => revoked.push(url),
    });
    const medias = [fakeMedia(), fakeMedia(), fakeMedia()];
    const describe = async (index) => (index === 1 ? {
        url: 'https://cdn.example/short.mp4', kind: 'file', durationSec: 8, startSec: 0, eligible: true,
    } : null);
    const sync = (decision, currentIndex) => session.sync({
        decision, currentIndex, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    await sync(decide(0, { policy: { mode: 'cap', ahead: 1, concurrency: 1 } }), 0);
    const slot = session.get(1);
    assert.equal(slot.bytes, total);
    assert.equal(slot.complete, true);
    assert.equal(medias[1].src, 'blob:whole');
    const before = calls.length;
    medias[1].paused = false;
    medias[1].currentTime = 4;
    await sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0, policy: { mode: 'cap', ahead: 1, concurrency: 1 } }), 1);
    assert.equal(medias[1].src, 'blob:whole', 'still playing the in-memory clip');
    assert.equal(medias[1].currentTime, 4);
    assert.equal(calls.length, before, 'the full URL is not downloaded again');
    assert.deepEqual(revoked, []);
    assert.equal(session.get(1), slot);
    // A partial prefix (unknown or larger total) is not whole.
    assert.equal(Pre.holdsWholeFile(total, total), true);
    assert.equal(Pre.holdsWholeFile(1000, total), false);
    assert.equal(Pre.holdsWholeFile(1000, 0), false);
});

test('preloads yield to the card on screen while it seeks or rebuffers', () => {
    // Playing normally, or paused: nothing to give back.
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: false, readyState: 4, bufferedAhead: 20 }), false);
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: false, readyState: 3, bufferedAhead: 1 }), false);
    assert.equal(Logic.preloadMustYield({ paused: true, seeking: false, readyState: 1, bufferedAhead: 0 }), false);
    // Rebuffering: meant to play but below HAVE_FUTURE_DATA.
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: false, readyState: 2, bufferedAhead: 0 }), true);
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: false, readyState: 1, bufferedAhead: 0 }), true);
    // A seek to an unbuffered spot, playing or paused (the seekbar).
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: true, readyState: 1, bufferedAhead: 0 }), true);
    assert.equal(Logic.preloadMustYield({ paused: true, seeking: true, readyState: 1, bufferedAhead: 0 }), true);
    // A seek inside what is already buffered needs no network.
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: true, readyState: 4, bufferedAhead: Logic.PRELOAD_GATE_SECONDS }), false);
    assert.equal(Logic.preloadMustYield(), false);
});

test('main.js: a seek or rebuffer after the gate opened aborts ahead fetches and closes the gate until it plays again', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = /function yieldPreloadsWhenNeeded\([^)]*\) \{[\s\S]*?\n\}/.exec(main)[0];
    assert.match(main, /preloadStartedIndex = index;\n\s+run\(\);\n\s+yieldPreloadsWhenNeeded\(card, index, run\);/,
        'armed every time the gate opens');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', 'Logic', `
        let currentVideoIndex = 4;
        let activePlay = 4;
        let preloadStartedIndex = 4;
        const directSession = { cancelPending() { state.log.push('cancelPending'); } };
        function cardAt(i) { return i === 4 ? state.card : null; }
        function abortAheadResolves() { state.log.push('abortAheadResolves'); }
        function resetDirectPrime() { state.log.push('resetDirectPrime'); }
        function primeDirectPrebuffer(i) { state.log.push('prime:' + i + ':' + preloadStartedIndex); }
        function afterCurrentStarts(card, i, run) { state.log.push('reopen:' + i); state.reopen = run; }
        ${source}
        return {
            arm: (run) => yieldPreloadsWhenNeeded(state.card, 4, run),
            started: () => preloadStartedIndex,
            reopen: () => { preloadStartedIndex = 4; },
            swipe: () => { currentVideoIndex = 5; activePlay = 5; },
        };
    `);
    const element = (extra = {}) => {
        const listeners = {};
        return {
            paused: false,
            seeking: false,
            readyState: 4,
            currentTime: 30,
            buffered: { length: 1, start: () => 0, end: () => 60 },
            addEventListener(type, fn) { (listeners[type] = listeners[type] || new Set()).add(fn); },
            removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn); },
            fire(type) { [...(listeners[type] || [])].forEach((fn) => fn()); },
            count: () => Object.values(listeners).reduce((n, set) => n + set.size, 0),
            ...extra,
        };
    };
    const make = (frame = null) => {
        const media = element({ paused: true });
        if (!frame) media.paused = false;
        const state = {
            log: [],
            card: { querySelector: (selector) => (selector === 'video' ? media : (/iframe/.test(selector) ? frame : null)) },
        };
        const api = build(state, Logic);
        return { media, state, api };
    };
    const run = () => {};

    // A seek inside the buffer: nothing happens.
    const inside = make();
    inside.api.arm(run);
    inside.media.seeking = true;
    inside.media.fire('seeking');
    assert.deepEqual(inside.state.log, []);
    assert.equal(inside.api.started(), 4);

    // A seek past the buffer: running ahead fetches are aborted, the card on
    // screen is re-synced with ahead cards on hold, and the gate re-arms.
    const far = make();
    far.api.arm(run);
    far.media.seeking = true;
    far.media.readyState = 1;
    far.media.currentTime = 200;
    far.media.fire('seeking');
    assert.deepEqual(far.state.log, ['abortAheadResolves', 'cancelPending', 'resetDirectPrime', 'prime:4:-1', 'reopen:4']);
    assert.equal(far.api.started(), -1, 'the gate is shut');
    assert.equal(far.state.reopen, run, 'the same preloads run once it plays again');
    assert.equal(far.media.count(), 0, 'one yield per gate opening');

    // Rebuffering while playing ('waiting'), then again after the gate reopened.
    const stall = make();
    stall.api.arm(run);
    stall.media.readyState = 2;
    stall.media.fire('waiting');
    assert.equal(stall.api.started(), -1);
    stall.api.reopen();
    stall.media.readyState = 4;
    stall.api.arm(run);
    stall.media.readyState = 1;
    stall.media.fire('stalled');
    assert.equal(stall.state.log.filter((entry) => entry === 'cancelPending').length, 2);

    // Paused and waiting: the viewer is not waiting on the network.
    const paused = make();
    paused.api.arm(run);
    paused.media.paused = true;
    paused.media.readyState = 1;
    paused.media.fire('waiting');
    assert.deepEqual(paused.state.log, []);

    // Swiped away: the old card's listeners go and touch nothing.
    const left = make();
    left.api.arm(run);
    left.api.swipe();
    left.media.readyState = 1;
    left.media.fire('waiting');
    assert.deepEqual(left.state.log, []);
    assert.equal(left.media.count(), 0);

    // Re-arming replaces the previous listeners instead of stacking them.
    const twice = make();
    twice.api.arm(run);
    twice.api.arm(run);
    assert.equal(twice.media.count(), 3);

    // A seek past a gap: 0-10 s and 20-40 s buffered, seeking to 15 s has
    // nothing buffered at the playhead, so the preloads yield.
    const gap = make();
    gap.api.arm(run);
    gap.media.buffered = { length: 2, start: (i) => [0, 20][i], end: (i) => [10, 40][i] };
    gap.media.seeking = true;
    gap.media.readyState = 1;
    gap.media.currentTime = 15;
    gap.media.fire('seeking');
    assert.equal(gap.api.started(), -1, 'buffer past a gap does not count');

    // An embed card: the same-origin iframe's own player is watched, not
    // the hidden outer <video>; a reloaded iframe's new player is followed.
    let inner = element();
    const frame = element({
        get contentDocument() { return { getElementById: (id) => (id === 'player' ? inner : null), querySelector: () => inner }; },
    });
    const embed = make(frame);
    embed.api.arm(run);
    assert.equal(embed.media.count(), 0, 'the hidden outer video is not watched');
    assert.equal(inner.count(), 3);
    assert.equal(frame.count(), 1, 'iframe reloads are followed');
    const first = inner;
    inner = element();
    frame.fire('load');
    assert.equal(first.count(), 0);
    assert.equal(inner.count(), 3);
    assert.equal(embed.api.started(), 4, 'a playing reloaded player does not yield');
    inner.seeking = true;
    inner.readyState = 1;
    inner.currentTime = 200;
    inner.fire('seeking');
    assert.deepEqual(embed.state.log, ['abortAheadResolves', 'cancelPending', 'resetDirectPrime', 'prime:4:-1', 'reopen:4']);
    assert.equal(inner.count() + frame.count(), 0);
});

test('bufferedAheadSeconds counts only the range playback is in', () => {
    const ranges = [[0, 10], [20, 40]];
    assert.equal(Logic.bufferedAheadSeconds(ranges, 15), 0);
    assert.equal(Logic.bufferedAheadSeconds(ranges, 5), 5);
    assert.equal(Logic.bufferedAheadSeconds(ranges, 25), 15);
    assert.equal(Logic.bufferedAheadSeconds([[0.25, 8]], 0.2), 7.75);
    assert.equal(Logic.preloadMustYield({ paused: false, seeking: true, readyState: 1,
        bufferedAhead: Logic.bufferedAheadSeconds(ranges, 15) }), true);
});

test('a yield aborts in-flight prefix fetches on a shared FIFO connection so the seek goes first', async () => {
    // One connection, first come first served: a request starts only once
    // every earlier one has finished or been aborted.
    const queue = [];
    const order = [];
    const pump = () => {
        while (queue.length && queue[0].done) queue.shift();
        if (queue.length && !queue[0].started) {
            queue[0].started = true;
            queue[0].start();
        }
    };
    const connection = (label, signal, serve) => new Promise((resolve, reject) => {
        const entry = { started: false, done: false };
        entry.start = () => {
            order.push(label);
            serve((response) => {
                entry.done = true;
                resolve(response);
                pump();
            });
        };
        if (signal) {
            signal.addEventListener('abort', () => {
                entry.done = true;
                reject(abortError());
                pump();
            });
        }
        queue.push(entry);
        pump();
    });
    // Preload responses never arrive on their own (a slow CDN).
    const session = Pre.createSession({
        fetch: (url, init = {}) => connection(`preload:${url}`, init.signal, () => {}),
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
    });
    const medias = Array.from({ length: 4 }, () => fakeMedia());
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const syncing = session.sync({
        decision: decide(0, { started: true, policy: { mode: 'cap', ahead: 3, concurrency: 1 } }),
        currentIndex: 0,
        describe,
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    await tick();
    assert.equal(session.stats().active, 1, 'one preload holds the connection');
    // The card on screen seeks: its range request joins the same connection.
    let seekDone = false;
    const seek = connection('seek', null, (finish) => finish('ok')).then(() => { seekDone = true; });
    await tick();
    assert.equal(seekDone, false, 'without a yield the seek waits behind the preload');
    // What yieldPreloadsWhenNeeded does: cancelPending, then a sync with the
    // ahead cards on hold.
    session.cancelPending();
    await session.sync({
        decision: decide(0, { started: false, policy: { mode: 'cap', ahead: 3, concurrency: 1 } }),
        currentIndex: 0,
        describe,
        mediaAt: (index) => medias[index],
        onSlot: () => {},
    });
    await seek;
    await syncing;
    assert.equal(seekDone, true);
    assert.deepEqual(order, ['preload:https://cdn.example/1.mp4', 'seek'], 'no other preload started before the seek');
    assert.equal(session.stats().active, 0);
    assert.equal(session.stats().bytes, 0);
});

test('Safari native-only: relay head warm-ups run one at a time, and a busy relay (429) is retried, not failed', async () => {
    const { rewritePlaylist } = require('../lib/proxy');
    const upstream = `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n${Array.from({ length: 4 }, (_, i) => `#EXTINF:5,\ns${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const cardOf = (url) => (/\/v(\d+)\//.exec(decodeURIComponent(String(url))) || [])[1];
    const playlistFor = (i) => Logic.relayUrl(MEDIA, 'playlist', 'twivideo', `https://cdn.example/v${i}/p.m3u8`);
    const headFor = (i) => Logic.relayHeadPlaylistUrl(playlistFor(i), Logic.DIRECT_PREBUFFER_SECONDS);
    // The relay's warm-up pool: one marked segment per viewer at a time
    // (lib/proxy.js warmLimiter, perClient 1); a second one gets 429.
    function relayFixture({ busyFirst = new Set() } = {}) {
        let warming = 0;
        const rejected = [];
        const fetch = async (url, init = {}) => {
            const u = String(url);
            const vod = { 'cache-control': 'private, max-age=60' };
            for (let i = 1; i <= 5; i += 1) {
                const base = `https://cdn.example/v${i}/p.m3u8`;
                if (u === playlistFor(i)) {
                    return new Response(rewritePlaylist(upstream, base, 'twivideo', { segmentMode: 'direct', origin: MEDIA }), { status: 200, headers: vod });
                }
                if (u === headFor(i)) {
                    return new Response(rewritePlaylist(upstream, base, 'twivideo', { segmentMode: 'direct', origin: MEDIA, headSeconds: 10 }), { status: 200, headers: vod });
                }
            }
            if (u.startsWith(`${MEDIA}/proxy/media?`)) {
                assert.equal(init.headers && init.headers[Pre.PRELOAD_HEADER], '1');
                const card = cardOf(u);
                if (warming > 0 || busyFirst.has(card)) {
                    busyFirst.delete(card);
                    rejected.push(card);
                    return new Response('busy', { status: 429, headers: { 'retry-after': '2' } });
                }
                warming += 1;
                await tick(2);
                warming -= 1;
                return new Response(new Uint8Array(1000), { status: 200, headers: { 'cache-control': 'private, max-age=120' } });
            }
            return new Response(new Uint8Array(1000), { status: 200, headers: { 'cache-control': 'no-store' } });
        };
        return { fetch, rejected };
    }
    const describe = async (index) => (index >= 1 && index <= 5 ? {
        url: playlistFor(index), headUrl: headFor(index), kind: 'hls', relaySlot: false, nativeHls: true, durationSec: 20, startSec: 0, eligible: true,
    } : null);
    const decision = decide(0, { policy: { mode: 'cap', ahead: 5, concurrency: 2 } });

    // Two cards warm at once, but their relay head warm-ups never overlap.
    const relay = relayFixture();
    const session = Pre.createSession({ fetch: relay.fetch, createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
    await session.sync({ decision, currentIndex: 0, describe, mediaAt: () => fakeMedia(), onSlot: () => {} });
    assert.deepEqual(relay.rejected, [], 'no warm-up was refused by the relay');
    for (let i = 1; i <= 5; i += 1) {
        assert.equal(session.get(i).warmed, true, `card ${i} warmed`);
        assert.equal(session.get(i).playUrl, headFor(i));
    }

    // A relay that is still busy (a socket it has not seen close yet) is not
    // a failure: the slot is dropped and the session asks again by itself.
    const busy = relayFixture({ busyFirst: new Set(['2', '3', '4', '5']) });
    const timers = [];
    const retrying = Pre.createSession({
        fetch: busy.fetch,
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        busyRetryMs: 1234,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    });
    await retrying.sync({ decision, currentIndex: 0, describe, mediaAt: () => fakeMedia(), onSlot: () => {} });
    assert.deepEqual([...busy.rejected].sort(), ['2', '3', '4', '5']);
    assert.equal(retrying.get(1).warmed, true);
    for (let i = 2; i <= 5; i += 1) assert.equal(retrying.get(i), null, `busy card ${i} is not marked failed`);
    assert.equal(timers.length, 1, 'one retry timer for every busy card');
    assert.equal(timers[0].ms, 1234);
    timers[0].fn();
    const allWarm = () => [2, 3, 4, 5].every((n) => retrying.get(n) && retrying.get(n).warmed);
    for (let i = 0; i < 100 && !allWarm(); i += 1) await tick(5);
    for (let i = 2; i <= 5; i += 1) assert.equal(retrying.get(i).warmed, true, `card ${i} warmed on the retry`);

    // warmHls reports a busy playlist as busy (not a failure).
    const report = {};
    const none = await Pre.warmHls('https://cdn.example/p.m3u8', {
        seconds: 10,
        report,
        fetch: async () => new Response('busy', { status: 503 }),
    });
    assert.equal(none, null);
    assert.equal(report.busy, true);
});

test('the 3 s handoff stops ahead fetches first, so the full URL never queues behind them on a shared FIFO connection', async () => {
    const queue = [];
    const order = [];
    const pump = () => {
        while (queue.length && queue[0].done) queue.shift();
        if (queue.length && !queue[0].started) {
            queue[0].started = true;
            queue[0].start();
        }
    };
    const connection = (label, signal, serve) => new Promise((resolve, reject) => {
        const entry = { started: false, done: false };
        entry.start = () => {
            order.push(label);
            serve((response) => {
                entry.done = true;
                resolve(response);
                pump();
            });
        };
        if (signal) {
            signal.addEventListener('abort', () => {
                if (entry.done) return;
                entry.done = true;
                reject(abortError());
                pump();
            });
        }
        queue.push(entry);
        pump();
    });
    // Card 1's prefix arrives; every other preload hangs (a slow CDN).
    const session = Pre.createSession({
        fetch: (url, init = {}) => connection(`preload:${url}`, init.signal, (finish) => {
            if (!/\/1\.mp4$/.test(String(url))) return;
            finish(new Response(new Uint8Array(rangeLength(init)), {
                status: 206, headers: { 'content-range': 'bytes 0-0/90000000', 'content-type': 'video/mp4' },
            }));
        }),
        createObjectURL: () => 'blob:1',
        revokeObjectURL: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const medias = Array.from({ length: 8 }, () => fakeMedia());
    const listeners = {};
    const media = medias[1];
    media.addEventListener = (type, fn) => { listeners[type] = fn; };
    media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const policy = { mode: 'cap', ahead: 5, concurrency: 1 };
    const run = (decision, currentIndex) => session.sync({
        decision, currentIndex, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    const first = run(decide(0, { policy }), 0);
    for (let i = 0; i < 50 && media.src !== 'blob:1'; i += 1) await tick();
    assert.equal(media.src, 'blob:1', 'card 1 holds its prefix');
    await tick();
    assert.deepEqual(order, ['preload:https://cdn.example/1.mp4', 'preload:https://cdn.example/2.mp4']);

    // Swipe to card 1; it plays its blob, then the dwell hands it to the full URL.
    const swiped = run(decide(1, { policy, previousIndex: 0 }), 1);
    media.paused = false;
    await tick();
    const handoff = run(decide(1, { policy, dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS }), 1);
    for (let i = 0; i < 50 && media.src !== 'https://cdn.example/1.mp4'; i += 1) await tick();
    assert.equal(media.src, 'https://cdn.example/1.mp4');
    assert.equal(session.stats().foreground, 1, 'ahead cards hold off while the full URL opens');
    // The element now asks for the full file on the same connection.
    let fullServed = false;
    const full = connection('full', null, (finish) => finish('ok')).then(() => { fullServed = true; });
    await tick();
    assert.equal(fullServed, true, 'the full URL did not wait for a preload');
    assert.equal(order[order.length - 1], 'full');
    const beforeFrame = order.length;
    await tick(20);
    assert.equal(order.length, beforeFrame, 'no ahead fetch starts before the full URL has a frame');
    await full;

    // Metadata and a frame: the ahead cards fetch again, nearest first.
    media.readyState = 2;
    listeners.loadedmetadata();
    for (let i = 0; i < 50 && order.length === beforeFrame; i += 1) await tick();
    assert.equal(session.stats().foreground, null);
    assert.equal(order[beforeFrame], 'preload:https://cdn.example/2.mp4', 'ahead fetches restart after the frame');
    session.cancelAll();
    await Promise.allSettled([first, swiped, handoff]);
});

test('main.js: the prefix-decode fallback holds ahead fetches, so its full URL never queues behind them on a shared FIFO connection', async () => {
    const queue = [];
    const order = [];
    const pump = () => {
        while (queue.length && queue[0].done) queue.shift();
        if (queue.length && !queue[0].started) {
            queue[0].started = true;
            queue[0].start();
        }
    };
    const connection = (label, signal, serve) => new Promise((resolve, reject) => {
        const entry = { started: false, done: false };
        entry.start = () => {
            order.push(label);
            serve((response) => {
                entry.done = true;
                resolve(response);
                pump();
            });
        };
        if (signal) {
            signal.addEventListener('abort', () => {
                if (entry.done) return;
                entry.done = true;
                reject(abortError());
                pump();
            });
        }
        queue.push(entry);
        pump();
    });
    // Card 1's prefix arrives; every other preload hangs (a slow CDN).
    const session = Pre.createSession({
        fetch: (url, init = {}) => connection(`preload:${url}`, init.signal, (finish) => {
            if (!/\/1\.mp4$/.test(String(url))) return;
            finish(new Response(new Uint8Array(rangeLength(init)), {
                status: 206, headers: { 'content-range': 'bytes 0-0/90000000', 'content-type': 'video/mp4' },
            }));
        }),
        createObjectURL: () => 'blob:1',
        revokeObjectURL: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const medias = Array.from({ length: 8 }, () => fakeMedia());
    const listeners = {};
    const media = medias[1];
    media.addEventListener = (type, fn) => { listeners[type] = fn; };
    media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const policy = { mode: 'cap', ahead: 5, concurrency: 1 };
    const run = (decision, currentIndex) => session.sync({
        decision, currentIndex, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    const first = run(decide(0, { policy }), 0);
    for (let i = 0; i < 50 && media.src !== 'blob:1'; i += 1) await tick();
    assert.equal(media.src, 'blob:1');
    // Swipe to card 1: it plays its blob while card 2's preload hangs.
    const swiped = run(decide(1, { policy, previousIndex: 0 }), 1);
    media.paused = false;
    media.currentTime = 4;
    await tick();
    assert.equal(order[order.length - 1], 'preload:https://cdn.example/2.mp4');

    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['cardOnScreen', 'continueFromPrefix', 'restorePosition']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let currentVideoIndex = 1;
        let activePlay = 1;
        let preloadsHeldForAd = false;
        let pausedForAd = false;
        let isMuted = true;
        let playToken = 1;
        let directSession = state.session;
        function setTimeout() { return 0; }
        function clearTimeout() {}
        function releasePrebuffer(card) { card._prebuffer = null; }
        function recoverFromHandoff(index, options) {
            state.recovered.push({ index, ...options });
            return Promise.resolve();
        }
        ${source}
        return { continueFromPrefix };
    `);
    const state = { session, recovered: [] };
    const card = {
        dataset: { index: '1' },
        classList: { contains: () => false },
        _prebuffer: { url: 'https://cdn.example/1.mp4', blobUrl: 'blob:1' },
    };
    // The playing prefix fails to decode: the page swaps to the full URL.
    build(state).continueFromPrefix(card, media);
    assert.equal(media.src, 'https://cdn.example/1.mp4');
    assert.equal(session.stats().foreground, 1, 'ahead cards hold off while the full URL opens');
    let fullServed = false;
    const full = connection('full', null, (finish) => finish('ok')).then(() => { fullServed = true; });
    await tick();
    assert.equal(fullServed, true, 'the full URL did not wait for a preload');
    const beforeFrame = order.length;
    await tick(20);
    assert.equal(order.length, beforeFrame, 'no ahead fetch starts before the full URL has a frame');
    await full;

    // Metadata, then a frame at the resume position: ahead fetches restart.
    media.currentTime = 0;
    media.readyState = 1;
    listeners.loadedmetadata();
    assert.equal(media.currentTime, 4);
    assert.equal(session.stats().foreground, 1, 'metadata alone does not release the hold');
    media.readyState = 2;
    media.seeking = false;
    listeners.canplay();
    for (let i = 0; i < 50 && order.length === beforeFrame; i += 1) await tick();
    assert.equal(session.stats().foreground, null);
    assert.equal(order[beforeFrame], 'preload:https://cdn.example/2.mp4', 'ahead fetches restart after the frame');
    assert.deepEqual(state.recovered, []);

    // A failing full URL also releases the hold before the ladder runs.
    media.src = 'blob:1';
    const failCard = { ...card, _prebuffer: { url: 'https://cdn.example/1.mp4', blobUrl: 'blob:1' } };
    build(state).continueFromPrefix(failCard, media);
    assert.equal(session.stats().foreground, 1);
    listeners.error();
    assert.equal(session.stats().foreground, null);
    assert.equal(state.recovered.length, 1);
    session.cancelAll();
    await Promise.allSettled([first, swiped]);
});

test('main.js: the Safari native-HLS fallback holds ahead fetches, so its playlist never queues behind them on a shared FIFO connection', async () => {
    const queue = [];
    const order = [];
    const pump = () => {
        while (queue.length && queue[0].done) queue.shift();
        if (queue.length && !queue[0].started) {
            queue[0].started = true;
            queue[0].start();
        }
    };
    const connection = (label, signal, serve) => new Promise((resolve, reject) => {
        const entry = { started: false, done: false };
        entry.start = () => {
            order.push(label);
            serve((response) => {
                entry.done = true;
                resolve(response);
                pump();
            });
        };
        if (signal) {
            signal.addEventListener('abort', () => {
                if (entry.done) return;
                entry.done = true;
                reject(abortError());
                pump();
            });
        }
        queue.push(entry);
        pump();
    });
    // Every ahead preload hangs (a slow CDN) and holds the one connection.
    const session = Pre.createSession({
        fetch: (url, init = {}) => connection(`preload:${url}`, init.signal, () => {}),
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const medias = Array.from({ length: 8 }, () => fakeMedia());
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const policy = { mode: 'cap', ahead: 5, concurrency: 1 };
    const run = () => session.sync({
        decision: decide(1, { policy }), currentIndex: 1, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    const synced = run();
    for (let i = 0; i < 50 && !order.length; i += 1) await tick();
    assert.equal(order[0], 'preload:https://cdn.example/2.mp4', 'card 2 preload holds the connection');

    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['cardOnScreen', 'fallBackToNativeHls', 'restorePosition', 'resumeLanded']
        .map((name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let currentVideoIndex = 1;
        let activePlay = 1;
        let preloadsHeldForAd = false;
        let pausedForAd = false;
        let isMuted = true;
        let playToken = 1;
        const RESUME_SEEK_TIMEOUT_MS = 6000;
        const NATIVE_HLS_FALLBACK_TIMEOUT_MS = 6000;
        let directSession = state.session;
        function setTimeout() { return 0; }
        function clearTimeout() {}
        function releasePrebuffer(card) { card._prebuffer = null; }
        function recoverFromHandoff(index, options) {
            state.recovered.push({ index, ...options, foregroundAtCall: state.session.stats().foreground });
            return Promise.resolve();
        }
        ${source}
        return { fallBackToNativeHls };
    `);
    const listeners = {};
    const media = medias[1];
    Object.assign(media, {
        readyState: 4, paused: false, currentTime: 12,
        addEventListener(type, fn) { (listeners[type] = listeners[type] || new Set()).add(fn); },
        removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn); },
    });
    const fire = (type) => [...(listeners[type] || [])].forEach((fn) => fn());
    const url = `${MEDIA}/proxy/playlist/twivideo?u=p.m3u8`;
    const makeCard = () => {
        const hls = { destroy() {} };
        return { hls, card: { dataset: { index: '1' }, _hls: hls, _prebuffer: { kind: 'hls' }, querySelector: () => media } };
    };
    const state = { session, recovered: [] };

    // hls.js died after the first frame: Safari's player takes the playlist.
    const { hls, card } = makeCard();
    build(state).fallBackToNativeHls(card, 1, url, hls, 1);
    assert.equal(media.src, url);
    assert.equal(session.stats().foreground, 1, 'ahead cards hold off while the native playlist opens');
    let playlistServed = false;
    const playlist = connection('native-playlist', null, (finish) => finish('ok')).then(() => { playlistServed = true; });
    await tick();
    assert.equal(playlistServed, true, 'the native playlist did not wait for a preload');
    const beforeFrame = order.length;
    await tick(20);
    assert.equal(order.length, beforeFrame, 'no ahead fetch starts before the native player has a frame');
    await playlist;

    // Metadata, then a frame at the resume position: ahead fetches restart.
    media.readyState = 1;
    media.currentTime = 0;
    fire('loadedmetadata');
    assert.equal(media.currentTime, 12);
    assert.equal(session.stats().foreground, 1, 'metadata alone does not release the hold');
    media.readyState = 2;
    media.seeking = false;
    fire('canplay');
    for (let i = 0; i < 50 && order.length === beforeFrame; i += 1) await tick();
    assert.equal(session.stats().foreground, null);
    assert.equal(order[beforeFrame], 'preload:https://cdn.example/2.mp4', 'ahead fetches restart after the frame');
    assert.deepEqual(state.recovered, []);

    // A failing native player hands the network to the ladder: the hold is
    // still up when the retry starts (it takes its own), and ends after.
    const failing = makeCard();
    media.readyState = 0;
    build(state).fallBackToNativeHls(failing.card, 1, url, failing.hls, 1);
    assert.equal(session.stats().foreground, 1);
    fire('error');
    assert.equal(state.recovered.length, 1);
    assert.equal(state.recovered[0].foregroundAtCall, 1, 'the retry starts while ahead fetches are still held');
    assert.equal(session.stats().foreground, null);
    session.cancelAll();
    await Promise.allSettled([synced]);
});

test('metadata-only ahead loads (2g) wait for the foreground hold too', async () => {
    const describes = [];
    const session = Pre.createSession({
        fetch: async () => { throw new Error('no fetch expected'); },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const medias = Array.from({ length: 8 }, () => fakeMedia());
    const describe = async (index) => {
        describes.push(index);
        return { url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true };
    };
    const policy = Logic.preloadPolicy({ effectiveType: '2g' });
    const run = () => session.sync({
        decision: decide(1, { policy }), currentIndex: 1, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    // The current card is switching to its replacement source (readyState 0).
    const hold = session.holdForeground(1);
    await run();
    assert.deepEqual(describes, [], 'no metadata lookup while the current card holds the network');
    assert.equal(medias[2].src, '', 'the next card has no metadata request');
    // The replacement source has a frame: the hold ends and the latest sync replays.
    session.releaseForeground(hold);
    for (let i = 0; i < 50 && medias[2].src === ''; i += 1) await tick();
    assert.deepEqual(describes, [2]);
    assert.equal(medias[2].src, 'https://cdn.example/2.mp4');
    assert.equal(medias[2].preload, 'metadata');
    session.cancelAll();
});

test('cancelPending (an in-feed ad) stops the busy retry and its old plan: nothing is fetched while the ad is up', async () => {
    const timers = [];
    let calls = 0;
    let busy = true;
    const session = Pre.createSession({
        fetch: async (url, init = {}) => {
            calls += 1;
            if (busy) return new Response('busy', { status: 503 });
            return new Response(new Uint8Array(rangeLength(init)), {
                status: 206, headers: { 'content-range': 'bytes 0-0/90000000', 'content-type': 'video/mp4' },
            });
        },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        busyRetryMs: 1000,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    });
    const medias = Array.from({ length: 10 }, () => fakeMedia());
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const run = () => session.sync({
        decision: decide(0), currentIndex: 0, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    await run();
    assert.equal(calls, 5, 'all five ahead cards were asked once');
    assert.equal(timers.length, 1, 'a busy retry is scheduled');
    assert.equal(typeof timers[0].fn, 'function');

    // The ad comes on screen.
    session.cancelPending();
    assert.equal(timers[0].fn, null, 'the busy retry timer is cleared');
    busy = false;
    // Fire anything still armed (a timer the platform could not cancel).
    for (const timer of timers) if (timer.fn) timer.fn();
    await tick(20);
    assert.equal(calls, 5, 'no fetch starts while the ad is up');
    assert.equal(session.stats().slots, 0);

    // The ad closes: the page syncs again and the cards fetch.
    await run();
    assert.equal(calls, 10);
    for (let i = 1; i <= 5; i += 1) assert.equal(session.get(i).blobUrl, 'blob:x');
    session.cancelAll();
});

test('main.js: the handoff retry holds ahead preloads for its whole ladder, so a slow ahead fetch cannot stall it', async () => {
    const started = [];
    const aborted = [];
    const session = Pre.createSession({
        // A slow ahead request: it never answers on its own.
        fetch: (url, init = {}) => new Promise((resolve, reject) => {
            started.push(String(url));
            if (init.signal) init.signal.addEventListener('abort', () => { aborted.push(String(url)); reject(abortError()); });
        }),
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const medias = Array.from({ length: 10 }, () => fakeMedia());
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const synced = session.sync({
        decision: decide(2, { policy: { mode: 'cap', ahead: 5, concurrency: 1 } }),
        currentIndex: 2, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    for (let i = 0; i < 50 && !started.length; i += 1) await tick();
    assert.equal(started.length, 1);
    assert.match(started[0], /\/3\.mp4$/, 'the nearest ahead card holds the connection');

    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const source = ['recoverFromHandoff', 'runHandoffLadder']
        .map((name) => new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0])
        .join('\n');
    // eslint-disable-next-line no-new-func
    const build = new Function('state', `
        let preloadsHeldForAd = false;
        let pausedForAd = false;
        let playToken = 1;
        let currentVideoIndex = 2;
        let activePlay = 2;
        const MAX_LADDER_STEPS = 8;
        const directSession = state.session;
        const videos = { 2: { playback: { kind: 'file', url: 'https://cdn.example/2.mp4' } } };
        const Logic = { playbackCurrent: () => true, orderModes: (modes) => modes };
        const ladderMemory = { get: () => null };
        function cardAt() { return state.card; }
        function cardOnScreen() { return true; }
        function sourceOf() { return 'tokyomotion'; }
        function playbackState() { return {}; }
        function forcedModeFor() { return 'auto'; }
        function setCardLoading() {}
        async function resolvePlayback(video) { return video.playback; }
        function isHls() { return false; }
        function playbackNeedsProxy() { return false; }
        function modesFor() { return ['direct', 'proxy', 'embed']; }
        async function tryMode(mode) {
            state.steps.push({ mode, foreground: state.session.stats().foreground, started: state.started.length });
            await state.gate;
            return mode === 'proxy';
        }
        function clearMedia() {}
        function restorePosition() {}
        function showPlayIcon() {}
        function suspendPlaybackForAd() {}
        function skipAfter() { state.skipped += 1; }
        function deferHandoffRecovery() {}
        ${source}
        return { recoverFromHandoff };
    `);
    let openGate;
    const state = {
        session, started, steps: [], skipped: 0,
        card: { querySelector: () => null },
        gate: new Promise((resolve) => { openGate = resolve; }),
    };
    const recovery = build(state).recoverFromHandoff(2, { resumeAt: 7, wasPaused: false });
    // Taken synchronously: the caller can end its own hold right after.
    assert.equal(session.stats().foreground, 2, 'the retry holds the network before its first request');
    assert.deepEqual(aborted, started, 'the slow ahead fetch is aborted');
    await tick(20);
    assert.equal(started.length, 1, 'no ahead fetch starts while the retry runs');
    openGate();
    await recovery;
    assert.deepEqual(state.steps.map((step) => step.mode), ['direct', 'proxy']);
    assert.ok(state.steps.every((step) => step.foreground === 2 && step.started === 1), 'every ladder step ran with ahead fetches held');
    assert.equal(state.skipped, 0);
    // The ladder is done: the hold ends and ahead cards fetch again.
    assert.equal(session.stats().foreground, null);
    for (let i = 0; i < 50 && started.length < 2; i += 1) await tick();
    assert.match(started[1], /\/3\.mp4$/, 'ahead preloads restart, nearest first');

    // A ladder that throws still frees the network.
    const failing = { ...state, steps: [], gate: Promise.reject(new Error('boom')) };
    failing.gate.catch(() => {});
    await build(failing).recoverFromHandoff(2, {}).catch(() => {});
    assert.equal(session.stats().foreground, null);
    session.cancelAll();
    await Promise.allSettled([synced]);
});

test('a failed handoff hands the hold to the page retry: ahead fetches never restart in between', async () => {
    const seen = [];
    let h = null;
    let pageHold = null;
    h = harness({
        onHandoffError: (index) => {
            seen.push(h.session.stats().foreground);
            // The page's retry (recoverFromHandoff) takes its own hold.
            pageHold = h.session.holdForeground(index);
        },
    });
    await h.sync(decide(0), 0);
    const media = h.medias[1];
    const listeners = {};
    media.addEventListener = (type, fn) => { listeners[type] = fn; };
    media.removeEventListener = (type, fn) => { if (listeners[type] === fn) delete listeners[type]; };
    await h.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    assert.equal(media.src, 'https://cdn.example/1.mp4');
    assert.equal(h.session.stats().foreground, 1);
    const callsBefore = h.calls.length;
    listeners.error();
    assert.deepEqual(seen, [1], 'the retry starts while the handoff hold is still up');
    assert.equal(h.session.stats().foreground, 1, 'the page hold now keeps ahead cards waiting');
    await tick(20);
    assert.equal(h.calls.length, callsBefore, 'no ahead fetch slipped in before the retry');
    // The retry is done: ahead cards fetch again.
    h.session.releaseForeground(pageHold);
    for (let i = 0; i < 50 && h.calls.length === callsBefore; i += 1) await tick();
    assert.ok(h.calls.length > callsBefore);
    h.session.cancelAll();

    // A handler that throws still ends the session's own hold.
    const t = harness({ onHandoffError: () => { throw new Error('page error'); } });
    await t.sync(decide(0), 0);
    const tm = t.medias[1];
    const tl = {};
    tm.addEventListener = (type, fn) => { tl[type] = fn; };
    tm.removeEventListener = (type, fn) => { if (tl[type] === fn) delete tl[type]; };
    await t.sync(decide(1, { dwellMs: Logic.DIRECT_PREBUFFER_DWELL_MS, previousIndex: 0 }), 1);
    assert.equal(t.session.stats().foreground, 1);
    assert.throws(() => tl.error(), /page error/);
    assert.equal(t.session.stats().foreground, null);
    t.session.cancelAll();
});

test('a foreground hold also unloads an ahead metadata request still in flight (2g), and the release restarts it', async () => {
    const session = Pre.createSession({
        fetch: async () => { throw new Error('no fetch expected'); },
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const medias = Array.from({ length: 8 }, () => fakeMedia());
    const describe = async (index) => ({
        url: `https://cdn.example/${index}.mp4`, kind: 'file', durationSec: 0, startSec: 0, eligible: true,
    });
    const policy = Logic.preloadPolicy({ effectiveType: '2g' });
    await session.sync({
        decision: decide(1, { policy }), currentIndex: 1, describe, mediaAt: (index) => medias[index], onSlot: () => {},
    });
    assert.equal(medias[2].src, 'https://cdn.example/2.mp4');
    assert.equal(medias[2].preload, 'metadata');
    // Metadata not there yet (readyState 0): the current card's new source
    // must not share the connection with it.
    medias[2].readyState = 0;
    const hold = session.holdForeground(1);
    assert.equal(medias[2].src, '', 'the in-flight metadata request is unloaded');
    assert.equal(medias[2].preload, 'none');
    assert.equal(session.get(2), null);
    session.releaseForeground(hold);
    for (let i = 0; i < 50 && medias[2].src === ''; i += 1) await tick();
    assert.equal(medias[2].src, 'https://cdn.example/2.mp4', 'the metadata load restarts after the hold');

    // Metadata there but the element still reports an active download
    // (networkState 2): that request would share the connection with the
    // current card's retry too, so it is unloaded as well.
    medias[2].readyState = 1;
    medias[2].networkState = 2;
    const busy = session.holdForeground(1);
    assert.equal(medias[2].src, '', 'a metadata element still downloading is unloaded');
    assert.equal(medias[2].preload, 'none');
    assert.equal(session.get(2), null);
    session.releaseForeground(busy);
    for (let i = 0; i < 50 && medias[2].src === ''; i += 1) await tick();
    assert.equal(medias[2].src, 'https://cdn.example/2.mp4', 'the metadata load restarts after the hold');

    // Metadata already loaded and the element idle: nothing to free, the
    // card keeps it.
    medias[2].readyState = 1;
    medias[2].networkState = 1;
    const again = session.holdForeground(1);
    assert.equal(medias[2].src, 'https://cdn.example/2.mp4');
    assert.ok(session.get(2));
    session.releaseForeground(again);
    session.cancelAll();
});
