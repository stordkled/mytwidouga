// Upstream paging, the page cache, cross-page dedupe, the 85po loop,
// Pornhub's #videoCategory cards, and 85po as the default source.
delete process.env.SOURCES_CONFIG;
delete process.env.SOURCE_ENABLED_PORNHUB;
delete process.env.SOURCE_ENABLED_85PO;
delete process.env.SOURCE_ENABLED_TOKYOMOTION;
delete process.env.SOURCE_ENABLED_TWIVIDEO;
delete process.env.SOURCE_ENABLED_TWIKEEP;
delete process.env.SOURCE_ENABLED_TWIHOZON;
delete process.env.CACHE_TTL_MS;

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sources = require('../sources');
const pornhub = require('../sources/pornhub');
const po85 = require('../sources/85po');
const Logic = require('../src/feed-logic');
const { pageRanking, RANKING_MAX } = require('../lib/video');

const ROOT = path.join(__dirname, '..');

function poHtml(ids) {
    const cards = ids.map((id) => (
        `<div class="item"><a href="https://www.85po.net/ja/v/${id}.html" title="t${id}">` +
        `<img class="thumb" data-original="https://www.85po.net/t/${id}.jpg">` +
        `<strong class="title">t${id}</strong><div class="duration">1:00</div>` +
        `<div class="views">10</div></a></div>`
    )).join('');
    return `<div id="list_videos_common_videos_list_items">${cards}</div>`;
}

function phCard(vkey) {
    return `<li class="pcVideoListItem" data-video-vkey="${vkey}">` +
        `<a href="/view_video.php?viewkey=${vkey}" title="t${vkey}"></a>` +
        `<img data-mediumthumb="https://pix.phncdn.com/${vkey}.jpg">` +
        `<a class="thumbnailTitle" title="t${vkey}">t${vkey}</a>` +
        `<span class="duration">1:00</span><span class="views">1</span></li>`;
}

function phHtml(ids) {
    return `<ul class="sidebar">${phCard('sidebar')}</ul>` +
        `<ul id="videoCategory">${ids.map(phCard).join('')}</ul>` +
        `<div class="related">${phCard('related')}</div>`;
}

async function withFetch(handler, fn) {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => {
        calls.push(String(url));
        const { status = 200, body = '' } = handler(String(url));
        return new Response(body, { status, headers: { 'content-type': 'text/html' } });
    };
    try {
        await fn(calls);
    } finally {
        globalThis.fetch = original;
    }
}

function video(id) {
    return { id, _sourceId: '85po', playback: { kind: 'resolve' } };
}

describe('endless feed', { concurrency: 1 }, () => {
    test('85po is listed first and is the default; a legacy Pornhub save is cleared', () => {
        const offered = Logic.barSources(sources.publicList(), undefined);
        assert.deepEqual(offered.map((source) => source.id), ['85po', 'pornhub']);
        assert.equal(Logic.DEFAULT_SOURCE_ID, '85po');
        assert.equal(Logic.LEGACY_IMPLICIT_SOURCE_ID, 'pornhub');
        assert.equal(Logic.initialSource(offered, null).id, '85po');
        assert.equal(Logic.initialSource(offered, '').id, '85po');

        const legacy = Logic.migrateSavedSource('pornhub', false);
        assert.equal(legacy.clear, true);
        assert.equal(legacy.id, '');
        assert.equal(Logic.initialSource(offered, legacy.id).id, '85po');

        const picked = Logic.migrateSavedSource('pornhub', true);
        assert.equal(picked.clear, false);
        assert.equal(picked.id, 'pornhub');
        assert.equal(Logic.initialSource(offered, picked.id).id, 'pornhub');

        const other = Logic.migrateSavedSource('twikeep', false);
        assert.equal(other.clear, false);
        assert.equal(other.id, 'twikeep');
        assert.equal(Logic.migrateSavedSource('85po', false).id, '85po');

        const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
        assert.match(main, /STORAGE_SOURCE_EXPLICIT = 'shorts\.source\.explicit'/);
        assert.match(main, /migrateSavedSource\(stored, explicit\)/);
        assert.match(main, /localStorage\.setItem\(STORAGE_SOURCE_EXPLICIT, '1'\)/);
        assert.match(main, /selectSource\(Logic\.initialSource\(visibleSources\(\), saved\), false\)/);
    });

    test('Pornhub parse keeps only #videoCategory cards and drops duplicate vkeys', () => {
        const html = phHtml(['real1', 'real1', 'real2']);
        const videos = pornhub.parseListing(html);
        assert.deepEqual(videos.map((item) => item.id), ['real1', 'real2']);
        assert.equal(pornhub.listingIsRanking(html, 'https://www.pornhub.com/video?o=mv&t=t'), true);
        assert.equal(pornhub.listingIsRanking(
            `<li class="pcVideoListItem" data-video-vkey="sidebar"></li>`,
            'https://www.pornhub.com/video?o=mv&t=t'
        ), false);
    });

    test('85po and Pornhub request the next upstream page and dedupe across pages', async () => {
        sources.resetRankingCache();
        sources.resetFailures();
        await withFetch((url) => {
            const parsed = new URL(url);
            if (parsed.hostname.endsWith('85po.com') || parsed.hostname.endsWith('85po.net') || parsed.hostname.endsWith('85ro.com')) {
                const from = parsed.searchParams.get('from');
                assert.equal(parsed.searchParams.get('sort_by'), 'video_viewed_today');
                if (from === '1') return { body: poHtml(['1', '1', '2']) };
                if (from === '2') return { body: poHtml(['2', '3']) };
                return { body: poHtml([]) };
            }
            const page = parsed.searchParams.get('page');
            assert.equal(parsed.searchParams.get('o'), 'mv');
            assert.equal(parsed.searchParams.get('t'), 'w');
            if (page === '1') return { body: phHtml(['a', 'b']) };
            if (page === '2') return { body: phHtml(['b', 'c']) };
            return { body: '<html>no list</html>' };
        }, async (calls) => {
            const first = await sources.fetchRanking('85po', '24h', { page: '1' });
            assert.equal(first.ok, true);
            assert.equal(first.paged, true);
            assert.equal(first.page, 1);
            assert.equal(first.hasMore, true);
            assert.equal(first.loop, false);
            assert.deepEqual(first.videos.map((item) => item.id), ['1', '2']);
            assert.match(calls[0], /\/ja\/most-popular\/\?/);
            assert.match(calls[0], /from=1/);

            const second = await sources.fetchRanking('85po', '24h', { page: '2' });
            assert.deepEqual(second.videos.map((item) => item.id), ['3']);
            assert.equal(second.videos[0].rank, 26);
            assert.equal(second.hasMore, true);
            assert.match(calls[1], /from=2/);

            const week = await sources.fetchRanking('pornhub', '7d', { page: 1 });
            assert.deepEqual(week.videos.map((item) => item.id), ['a', 'b']);
            assert.equal(week.videos.some((item) => item.id === 'sidebar' || item.id === 'related'), false);
            assert.match(calls[2], /\/video\?o=mv&t=w&page=1/);

            const next = await sources.fetchRanking('pornhub', '7d', { page: 2 });
            assert.deepEqual(next.videos.map((item) => item.id), ['c']);
            assert.equal(next.loop, false);
            assert.equal(next.hasMore, true);
            assert.match(calls[3], /page=2/);

            const handed = pageRanking(second, '2');
            assert.equal(handed.videos.length, 1, 'a paged result is not sliced again');
            assert.equal(handed.page, 2);
        });
    });

    test('the same upstream page is cached, then evicted once the page cache is full', async () => {
        sources.resetRankingCache();
        sources.resetFailures();
        await withFetch((url) => {
            const from = new URL(url).searchParams.get('from');
            const n = Number(from);
            const start = (n - 1) * 2;
            return { body: poHtml([String(start + 1), String(start + 2)]) };
        }, async (calls) => {
            const first = await sources.fetchRanking('85po', '30d', { page: 1 });
            const again = await sources.fetchRanking('85po', '30d', { page: 1 });
            assert.equal(again.cached, true);
            assert.deepEqual(again.videos.map((item) => item.id), first.videos.map((item) => item.id));
            assert.equal(calls.length, 1);

            const other = await sources.fetchRanking('85po', '30d', { page: 2 });
            assert.equal(other.cached, false);
            assert.equal(calls.length, 2);

            for (let page = 3; page <= sources.PAGE_CACHE_MAX + 1; page += 1) {
                const result = await sources.fetchRanking('85po', '30d', { page });
                assert.equal(result.ok, true, `page ${page}`);
            }
            const cold = await sources.fetchRanking('85po', '30d', { page: 1 });
            assert.equal(cold.cached, false, 'the oldest page was dropped');
            assert.deepEqual(cold.videos.map((item) => item.id), ['1', '2']);
        });
    });

    test('a cached page is fetched again after the TTL', async () => {
        sources.resetRankingCache();
        sources.resetFailures();
        process.env.CACHE_TTL_MS = '20';
        try {
            await withFetch(() => ({ body: poHtml(['9']) }), async (calls) => {
                await sources.fetchRanking('85po', '7d', { page: 1 });
                await new Promise((resolve) => setTimeout(resolve, 50));
                const again = await sources.fetchRanking('85po', '7d', { page: 1 });
                assert.equal(again.cached, false);
                assert.equal(calls.length, 2);
            });
        } finally {
            delete process.env.CACHE_TTL_MS;
        }
    });

    test('paging is not capped at RANKING_MAX videos', async () => {
        sources.resetRankingCache();
        sources.resetFailures();
        const perPage = 24;
        const pages = Math.floor(RANKING_MAX / perPage) + 1;
        await withFetch((url) => {
            const n = Number(new URL(url).searchParams.get('from'));
            const ids = [];
            for (let i = 0; i < perPage; i += 1) ids.push(String((n - 1) * perPage + i + 1));
            return { body: poHtml(ids) };
        }, async () => {
            let total = 0;
            for (let page = 1; page <= pages; page += 1) {
                const result = await sources.fetchRanking('85po', '24h', { page });
                assert.equal(result.ok, true);
                assert.equal(result.hasMore, true);
                assert.equal(result.videos.length, perPage);
                total += result.videos.length;
            }
            assert.ok(total > RANKING_MAX, `feed returned ${total}`);
        });
    });

    test('85po loops when the upstream page is empty; Pornhub stops', async () => {
        sources.resetRankingCache();
        sources.resetFailures();
        await withFetch((url) => {
            const parsed = new URL(url);
            if (parsed.hostname.includes('pornhub')) {
                if (parsed.searchParams.get('page') === '1') return { body: phHtml(['p1']) };
                return { body: '<html><title>end</title></html>' };
            }
            if (parsed.searchParams.get('from') === '1') return { body: poHtml(['101', '102']) };
            return { body: '<html></html>' };
        }, async () => {
            const page1 = await sources.fetchRanking('85po', '24h', { page: 1 });
            assert.equal(page1.loop, false);
            assert.deepEqual(page1.videos.map((item) => item.id), ['101', '102']);
            const end = await sources.fetchRanking('85po', '24h', { page: 2 });
            assert.equal(end.ok, true);
            assert.equal(end.loop, true);
            assert.equal(end.hasMore, false);
            assert.deepEqual(end.videos, []);

            const ph1 = await sources.fetchRanking('pornhub', '30d', { page: 1 });
            assert.equal(ph1.loop, false);
            assert.equal(ph1.hasMore, true);
            const phEnd = await sources.fetchRanking('pornhub', '30d', { page: 2 });
            assert.equal(phEnd.ok, true);
            assert.equal(phEnd.loop, false);
            assert.equal(phEnd.hasMore, false);
            assert.deepEqual(phEnd.videos, []);
        });

        const collected = [video('101'), video('102')];
        const pass = Logic.reshuffleLoop(collected, 'ranking', { pass: 1, rng: () => 0.25 });
        assert.equal(pass.length, 2);
        assert.deepEqual(pass.map((item) => item.id).sort(), ['101', '102']);
        assert.ok(pass.every((item) => item._pass === 1));
        const feed = Logic.appendFeed(collected, pass, 'ranking');
        assert.equal(feed.length, 4, 'a loop pass is appended even though the ids were seen');
        const again = Logic.reshuffleLoop(collected, 'random', { pass: 2, rng: () => 0.4 });
        const longer = Logic.appendFeed(feed, again, 'ranking');
        assert.equal(longer.length, 6);

        const deduped = Logic.appendFeed(
            [video('101'), video('102')],
            [video('102'), video('103')],
            'ranking'
        );
        assert.deepEqual(deduped.map((item) => item.id), ['101', '102', '103']);

        const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
        assert.match(main, /if \(data\.loop\)/);
        assert.match(main, /Logic\.reshuffleLoop\(collected, feedOrder/);
        assert.match(main, /rankingHasMore = Boolean\(data\.hasMore\)/);
    });
});
