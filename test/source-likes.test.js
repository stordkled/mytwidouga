// Like counts: source likes (stats.likes) stay as the source recorded them.
// The card displays one combined number: own like (0 or 1) + source (or 0).
// No server-side counting, and toggling a bookmark never changes the source.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Logic = require('../src/feed-logic');
const { finalizeVideos } = require('../lib/video');
const sources = require('../sources');
const twihozon = require('../sources/twihozon');
const twikeep = require('../sources/twikeep');

const FIXTURES = path.join(__dirname, 'fixtures');
const KEY = 'shorts.bookmarks';

function memoryStorage(initial = {}) {
    const data = new Map(Object.entries(initial));
    return {
        data,
        getItem: (key) => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => { data.set(key, String(value)); },
    };
}

function video(id, extra = {}) {
    return {
        id,
        title: `動画 ${id}`,
        rank: 1,
        pageUrl: `https://example.com/watch/${id}`,
        thumbUrl: `https://cdn.example.com/${id}.jpg`,
        duration: '0:30',
        views: '',
        externalUrl: `https://example.com/watch/${id}`,
        lookup: false,
        playback: { kind: 'file', url: `https://cdn.example.com/${id}.mp4`, embedUrl: null, referer: null },
        ...extra,
    };
}

test('like counts format compactly like the cards print counts', () => {
    assert.equal(Logic.formatLikeCount(1), '1');
    assert.equal(Logic.formatLikeCount(999), '999');
    assert.equal(Logic.formatLikeCount(3900), '3,900');
    assert.equal(Logic.formatLikeCount(9999), '9,999');
    assert.equal(Logic.formatLikeCount(10000), '1万');
    assert.equal(Logic.formatLikeCount(12345), '1.2万');
    assert.equal(Logic.formatLikeCount(29000), '2.9万');
    assert.equal(Logic.formatLikeCount(99999), '9.9万', 'rounds down, never overstates');
    assert.equal(Logic.formatLikeCount(1000000), '100万');
    assert.equal(Logic.formatLikeCount(12345678), '1,234万');
    assert.equal(Logic.formatLikeCount(123456789), '1.2億');
    assert.equal(Logic.formatLikeCount(12.7), '12');
    assert.equal(Logic.formatLikeCount('1.2K'), '1,200');
});

test('an explicit zero like count is shown as 0', () => {
    assert.equal(Logic.formatLikeCount(0), '0');
    assert.equal(Logic.formatLikeCount('0'), '0');
    assert.equal(Logic.formatLikeCount(Logic.sourceLikes({ stats: { likes: 0 } })), '0');
    const [zero] = finalizeVideos([{ id: 'z', playback: { kind: 'file', url: 'u' }, stats: { likes: 0 } }]);
    assert.deepEqual(zero.stats, { likes: 0 }, 'the API mapping keeps 0');
});

test('a missing or unreadable like count shows nothing', () => {
    for (const value of [null, undefined, '', 'abc', -5, NaN, Infinity, {}]) {
        assert.equal(Logic.formatLikeCount(value), '', `${String(value)} -> empty`);
    }
});

test('only stats.likes is a source like count; saves and views are never relabelled', () => {
    assert.equal(Logic.sourceLikes(video('a', { stats: { likes: 3900 } })), 3900);
    assert.equal(Logic.sourceLikes(video('a', { stats: { likes: '1万' } })), 10000);
    assert.equal(Logic.sourceLikes(video('a', { stats: { likes: 0 } })), 0);
    assert.equal(Logic.sourceLikes(video('a', { stats: { saves: 1234 } })), null);
    assert.equal(Logic.sourceLikes(video('a', { stats: { views: 99999 } })), null);
    assert.equal(Logic.sourceLikes(video('a', { stats: { likes: null, saves: 5 } })), null);
    assert.equal(Logic.sourceLikes(video('a', { views: '1,234 いいね' })), null, 'display text is not a stat');
    assert.equal(Logic.sourceLikes(video('a')), null);
    assert.equal(Logic.sourceLikes(null), null);
    assert.equal(Logic.formatLikeCount(Logic.sourceLikes(video('a', { stats: { saves: 1234 } }))), '');
});

test('Twihozon maps each record\'s favorite_count to stats.likes through the API mapping', () => {
    const html = fs.readFileSync(path.join(FIXTURES, 'twihozon-top.html'), 'utf8');
    const info = twihozon.parseUserInfo(html);
    assert.equal(info.get('14725').likes, 3900);
    const videos = finalizeVideos(twihozon.parseListing(html));
    const first = videos.find((item) => item.id === '14725');
    assert.ok(first, 'fixture video 14725 is listed');
    assert.equal(first.stats.likes, 3900);
    assert.equal(Logic.formatLikeCount(Logic.sourceLikes(first)), '3,900');
    // The existing counts are untouched (the weighted shuffle still uses saves).
    assert.equal(first.stats.saves, 3900);
    assert.equal(first.stats.views, 235086);
    // Every listed video that has a userinfo record carries its like count.
    for (const item of videos) {
        const record = info.get(item.id);
        if (record && record.likes != null) assert.equal(item.stats.likes, record.likes, item.id);
    }
});

test('Twihozon without a userinfo record or favorite_count has no likes (nothing invented)', () => {
    const card = '<div class="item"><a href="/play-7-video.html"><img src="https://pbs.twimg.com/ext_tw_video_thumb/7/pu/img/a.jpg"></a>'
        + '<p class="view-count"><span>50</span>件の表示</p><p class="favorite-count"><img src="/images/index/h.png" alt="">&nbsp;<span>12</span></p></div>';
    const [plain] = finalizeVideos(twihozon.parseListing(`<html><body>${card}</body></html>`));
    assert.equal(plain.stats.saves, 12);
    assert.equal(plain.stats.likes, undefined, 'the card heart stays a save count, not a like count');
    assert.equal(Logic.sourceLikes(plain), null);

    const info = encodeURIComponent(JSON.stringify({ 7: { pid: '7', screen_name: 'someone' } }));
    const [noCount] = finalizeVideos(twihozon.parseListing(`<html><body><!-- <script> var userinfo = ${info}; </script> -->${card}</body></html>`));
    assert.equal(noCount.stats.likes, undefined);

    const withCount = encodeURIComponent(JSON.stringify({ 7: { pid: '7', favorite_count: '4567' } }));
    const [counted] = finalizeVideos(twihozon.parseListing(`<html><body><!-- <script> var userinfo = ${withCount}; </script> -->${card}</body></html>`));
    assert.equal(counted.stats.likes, 4567);

    const page = (favorite) => {
        const data = encodeURIComponent(JSON.stringify({ 7: { pid: '7', favorite_count: favorite } }));
        return `<html><body><!-- <script> var userinfo = ${data}; </script> -->${card}</body></html>`;
    };
    for (const zero of [0, '0']) {
        const [item] = finalizeVideos(twihozon.parseListing(page(zero)));
        assert.equal(item.stats.likes, 0, `explicit ${JSON.stringify(zero)} reaches the API`);
        assert.equal(Logic.formatLikeCount(Logic.sourceLikes(item)), '0');
    }
    for (const bad of ['-1', 'N/A 404', '12 likes?', -1, 1.5, NaN, '', true, null]) {
        const [item] = finalizeVideos(twihozon.parseListing(page(bad)));
        assert.equal(item.stats.likes, undefined, `malformed ${JSON.stringify(bad)} gives no count`);
    }
});

test('sources that only give saves or views pass no likes through the API mapping', () => {
    const body = fs.readFileSync(path.join(FIXTURES, 'twikeep-ranking-downloads-24h.json'), 'utf8');
    for (const metric of ['downloads', 'views']) {
        for (const item of finalizeVideos(twikeep.parseRanking(body, metric))) {
            assert.equal(item.stats && item.stats.likes, undefined, `${metric} ${item.id}`);
            assert.equal(Logic.sourceLikes(item), null);
        }
    }
    const [kept] = finalizeVideos([{ id: 'x', playback: { kind: 'file', url: 'u' }, stats: { likes: '3.4万' } }]);
    assert.deepEqual(kept.stats, { likes: 34000 });
    const [dropped] = finalizeVideos([{ id: 'y', playback: { kind: 'file', url: 'u' }, stats: { likes: 'n/a' } }]);
    assert.equal(dropped.stats, undefined);
});

test('85po and Pornhub ranking cards show watch-page likes through the normal resolve', async (t) => {
    const master = 'https://ev-h.phncdn.com/hls/likes/master.m3u8';
    const mp4 = 'https://www.85po.net/get_file/1/abc/424242.mp4';
    const rankingPages = {
        '/ja/most-popular/': '<div id="list_videos_common_videos_list_items"><div class="item">'
            + '<a href="/ja/v/424242.html" title="85po fixture"><div class="views">3,100</div><div class="rating positive">88%</div></a></div></div>',
        '/video': '<ul id="videoCategory"><li class="pcVideoListItem" data-video-vkey="phLikes1">'
            + '<a class="thumbnailTitle" title="Pornhub fixture"></a><span class="views">3,100</span></li></ul>',
    };
    const rating = (average, votes) => `<div class="rating-container"><span class="scale" data-rating="${average}" data-votes="${votes}"></span></div>`;
    const watchPages = {
        '/ja/v/424242.html': `${rating('4.4248', '113')}<script>var video_url = "${mp4}";</script>`,
        '/view_video.php': '<div class="ratingWrap"><span class="votesUp" data-rating="1234">1.2K</span>'
            + '<span class="votesDown" data-rating="87">87</span></div>'
            + `<script>var flashvars = {"mediaDefinitions":[{"format":"hls","videoUrl":"${master}"}]};</script>`,
    };
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (input) => {
        const { pathname } = new URL(input);
        requests.push(pathname);
        if (rankingPages[pathname]) return new Response(rankingPages[pathname]);
        if (watchPages[pathname]) return new Response(watchPages[pathname]);
        if (input === master) return new Response('#EXTM3U\nseg0.ts\n');
        if (pathname === '/hls/likes/seg0.ts') return new Response(new Uint8Array([0x47, 0, 0, 0]), { status: 206 });
        throw new Error(`Unexpected upstream path ${pathname}`);
    });

    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    const functions = ['fetchPlayback', 'isLikeButtonPressed', 'renderLikeCount', 'applyResolvedMetadata']
        .map((name) => new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(main)[0]);
    const client = new Function('Logic', 'fetch', 'sourceOf', 'sourceInfo', `
        ${functions.join('\n')}
        return async (card, video) => {
            const playback = await fetchPlayback(video, false);
            applyResolvedMetadata(card, video, playback);
        };
    `);
    assert.match(main, /applyResolvedMetadata\(card, video, playback\);\n    playTimings/);

    for (const [sourceId, count, displayed, watchPath] of [
        ['85po', 100, '100', '/ja/v/424242.html'],
        ['pornhub', 1234, '1,234', '/view_video.php'],
    ]) {
        const source = sources.publicList().find((item) => item.id === sourceId);
        assert.ok(source);
        const ranking = await sources.fetchRanking(sourceId, '24h');
        assert.ok(ranking.ok);
        const [item] = ranking.videos;
        assert.equal(Logic.sourceLikes(item), null, 'rating percentage and views carry no like count');
        item.stats = { views: 3100 };
        const label = { hidden: true, textContent: '' };
        const card = { querySelector: (selector) => selector === '.like-count' ? label : null };
        const resolveCard = client(Logic, async (url) => {
            const { pathname, searchParams } = new URL(url, 'https://shorts.test');
            assert.equal(pathname, '/api/resolve');
            assert.equal(searchParams.get('source'), sourceId);
            assert.equal(searchParams.get('id'), item.id);
            return Response.json(await sources.resolvePlayback(sourceId, item.id));
        }, () => sourceId, () => source);
        await resolveCard(card, item);
        assert.deepEqual(item.stats, { views: 3100, likes: count });
        assert.equal(label.textContent, displayed);
        assert.equal(Logic.bookmarkFromVideo(item, sourceId, 1000).likes, count);
        assert.equal(requests.filter((pathname) => pathname === watchPath).length, 1);
    }

    watchPages['/ja/v/424242.html'] = `${rating('0', '13')}<script>var video_url = "${mp4}";</script>`;
    const zero = await sources.resolvePlayback('85po', '424242', { fresh: true });
    assert.equal(Logic.sourceLikes(zero.playback), 0);
    watchPages['/ja/v/424242.html'] = `${rating('4', '-13')}<script>var video_url = "${mp4}";</script>`;
    const invalid = await sources.resolvePlayback('85po', '424242', { fresh: true });
    assert.equal(Logic.sourceLikes(invalid.playback), null);
});

test('a bookmark keeps the source count, and old entries without one still load', () => {
    const entry = Logic.bookmarkFromVideo(video('1', { stats: { likes: 3900, saves: 10 } }), 'twihozon', 1000);
    assert.equal(entry.likes, 3900);
    const none = Logic.bookmarkFromVideo(video('2', { stats: { saves: 10 } }), 'twikeep', 2000);
    assert.equal('likes' in none, false, 'saves are not stored as likes');

    const old = {
        sourceId: 'twikeep', id: 'old', pageUrl: 'https://example.com/old', title: 'old',
        thumbUrl: '', duration: '', lookup: false, likedAt: 500,
        playback: { kind: 'file', url: 'https://cdn.example.com/old.mp4' },
    };
    const garbled = { ...old, id: 'bad', likedAt: 400, likes: 'lots' };
    const storage = memoryStorage({ [KEY]: JSON.stringify([entry, none, old, garbled]) });
    const list = Logic.loadBookmarks(storage, KEY);
    assert.deepEqual(list.map((item) => item.id), ['2', '1', 'old', 'bad']);
    assert.equal(list.find((item) => item.id === '1').likes, 3900);
    assert.equal('likes' in list.find((item) => item.id === 'old'), false);
    assert.equal('likes' in list.find((item) => item.id === 'bad'), false, 'a garbled count is dropped, the entry kept');

    const played = Logic.bookmarkVideos(list);
    assert.equal(Logic.sourceLikes(played.find((item) => item.id === '1')), 3900);
    assert.equal(Logic.sourceLikes(played.find((item) => item.id === 'old')), null);
    assert.equal(played.find((item) => item.id === 'old').stats, undefined);
    assert.ok(played.every((item) => item._bookmark && item.playback && item.playback.url));
    assert.equal(Logic.orderBookmarkVideos(played, 'random', () => 0).length, 4);
});

test('the user\'s own いいね toggles exactly as before and never changes the source count', () => {
    const item = video('9', { stats: { likes: 120 } });
    const liked = Logic.toggleBookmark([], item, 'twihozon', 10);
    assert.equal(liked.liked, true);
    assert.equal(liked.list.length, 1);
    assert.equal(Logic.sourceLikes(item), 120, 'no local +1');
    assert.equal(Logic.combinedLikeCount(item, liked.liked), 121, 'display adds the own like');
    const unliked = Logic.toggleBookmark(liked.list, item, 'twihozon', 20);
    assert.equal(unliked.liked, false);
    assert.equal(unliked.list.length, 0);
    assert.equal(Logic.sourceLikes(item), 120);
    assert.equal(Logic.combinedLikeCount(item, unliked.liked), 120);
});

test('combined like count is own (0 or 1) plus source, and a missing source is 0', () => {
    const counted = video('a', { stats: { likes: 3900 } });
    assert.equal(Logic.combinedLikeCount(counted, false), 3900);
    assert.equal(Logic.combinedLikeCount(counted, true), 3901);
    assert.equal(Logic.formatLikeCount(Logic.combinedLikeCount(counted, true)), '3,901');

    const zero = video('b', { stats: { likes: 0 } });
    assert.equal(Logic.combinedLikeCount(zero, false), 0);
    assert.equal(Logic.combinedLikeCount(zero, true), 1);

    const missing = video('c');
    assert.equal(Logic.combinedLikeCount(missing, false), 0);
    assert.equal(Logic.combinedLikeCount(missing, true), 1);
    assert.equal(Logic.combinedLikeCount(null, false), 0);
    assert.equal(Logic.combinedLikeCount(null, true), 1);
    assert.equal(Logic.sourceLikes(counted), 3900, 'source count itself is unchanged');
});

test('the card shows one combined like number, with no source label or breakdown', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    assert.match(main, /<span class="like-count"><\/span>/);
    assert.match(main, /aria-label="いいね"/);
    assert.match(main, /Logic\.formatLikeCount\(Logic\.combinedLikeCount\(video, own\)\)/);
    assert.match(main, /function renderLikeCount\(/);
    assert.equal(main.includes('source-likes'), false);
    assert.equal(main.includes('renderSourceLikes'), false);
    assert.equal(main.includes('元 ${'), false);
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'style.css'), 'utf8');
    assert.match(css, /\.action-btn \.like-count\s*\{/);
    assert.equal(css.includes('source-likes'), false);
});
