// Shipped config: only Pornhub is offered. Other adapters stay registered.
delete process.env.SOURCES_CONFIG;
delete process.env.SOURCE_ENABLED_PORNHUB;
delete process.env.SOURCE_ENABLED_85PO;
delete process.env.SOURCE_ENABLED_TOKYOMOTION;
delete process.env.SOURCE_ENABLED_TWIVIDEO;
delete process.env.SOURCE_ENABLED_TWIKEEP;
delete process.env.SOURCE_ENABLED_TWIHOZON;
delete process.env.SOURCE_HIDDEN_TWIVIDEO;

const test = require('node:test');
const assert = require('node:assert/strict');
const sources = require('../sources');
const Logic = require('../src/feed-logic');

const HIDDEN = ['85po', 'tokyomotion', 'twivideo', 'twikeep', 'twihozon'];

async function withFetch(handler, fn) {
    const original = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const { status = 200, body = '' } = handler(String(url));
        return new Response(body, { status, headers: { 'content-type': 'text/html' } });
    };
    try {
        await fn();
    } finally {
        globalThis.fetch = original;
    }
}

test('hidden sources are filtered out of the offered list and /api/sources', () => {
    assert.deepEqual(sources.publicList().map((source) => source.id), ['pornhub']);
    const offered = Logic.barSources(sources.publicList(), undefined);
    assert.deepEqual(offered.map((source) => source.id), ['pornhub']);
    for (const id of HIDDEN) {
        assert.equal(sources.get(id) != null, true, `${id} adapter stays registered`);
        assert.equal(offered.some((source) => source.id === id), false);
    }
});

test('nothing saved opens on Pornhub because 85po is not offered', () => {
    const offered = Logic.barSources(sources.publicList(), undefined);
    assert.equal(Logic.DEFAULT_SOURCE_ID, '85po');
    assert.equal(Logic.initialSource(offered, null).id, 'pornhub');
    assert.equal(Logic.initialSource(offered, '').id, 'pornhub');
    for (const stale of HIDDEN) {
        assert.equal(Logic.initialSource(offered, stale).id, 'pornhub', stale);
    }
    assert.equal(Logic.initialSource(offered, 'pornhub').id, 'pornhub');
});

test('one offered source makes a horizontal swipe a no-op', () => {
    const offered = Logic.barSources(sources.publicList(), 'pornhub');
    assert.equal(offered.length, 1);
    assert.equal(Logic.stepSource(offered, 'pornhub', 1), null);
    assert.equal(Logic.stepSource(offered, 'pornhub', -1), null);
});

test('bookmarks from hidden sources still list and shuffle', () => {
    const stored = [
        { sourceId: 'pornhub', id: 'p', title: 'p', pageUrl: 'https://example.com/p', thumbUrl: '', likedAt: 3, playback: { kind: 'resolve' } },
        { sourceId: '85po', id: 'e', title: 'e', pageUrl: 'https://example.com/e', thumbUrl: '', likedAt: 2, playback: { kind: 'file', url: 'https://cdn.example/e.mp4' } },
        { sourceId: 'tokyomotion', id: 't', title: 't', pageUrl: 'https://example.com/t', thumbUrl: '', likedAt: 1, playback: { kind: 'resolve' } },
        { sourceId: 'twivideo', id: 'v', title: 'v', pageUrl: 'https://example.com/v', thumbUrl: '', likedAt: 0, playback: { kind: 'file', url: 'https://cdn.example/v.mp4' } },
    ];
    const feed = Logic.bookmarkVideos(stored);
    assert.deepEqual(feed.map((video) => video.id), ['p', 'e', 't', 'v']);
    assert.ok(feed.every((video) => video._bookmark && video.playback && video._sourceId));
    const random = Logic.orderBookmarkVideos(feed, 'random', () => 0.1);
    assert.equal(random.length, 4);
    assert.deepEqual(random.map((video) => video.id).sort(), ['e', 'p', 't', 'v']);
    assert.ok(random.every((video) => video._bookmark));
});

test('rankings of hidden sources are refused and resolve is not', async () => {
    sources.resetFailures();
    await withFetch(() => { throw new TypeError('offline'); }, async () => {
        for (const id of ['85po', 'tokyomotion', 'twivideo']) {
            const ranking = await sources.fetchRanking(id, '24h');
            assert.equal(ranking.disabled, true, id);
            assert.equal(ranking.reason, 'disabled');
            assert.deepEqual(ranking.videos, []);
        }
        const resolved = await sources.resolvePlayback('85po', 'abc123', { fresh: true });
        assert.equal(resolved.disabled, undefined);
        assert.notEqual(resolved.reason, 'disabled');
    });
});
