const { loadHtml, cleanText, absUrl, openGraph } = require('../lib/html');
const { getText, responseFailure } = require('../lib/http');
const { withMirror, activeBase, embedTemplateFor, fillTemplate } = require('../lib/mirrors');
const { normalizePage } = require('../lib/video');

// 85po is a KVS site. The popular board is /ja/most-popular/ and the period
// switch is an async block, not a plain query string (the full page ignores
// ?sort_by= and stays on "today"). There is no 3-day sort.
//
// 85po.com is often behind Cloudflare. SITE_BASES tries it first, then the
// 85po.net mirror that serves the same templates. Playback URLs are get_file
// MP4s that redirect to a CDN (ppxdd.com as of 2026-11); keep that host in
// mediaHosts if the CDN changes.

const DEFAULT_BASES = [
    'https://www.85po.com',
    'https://www.85po.net',
    'https://www.85ro.com',
];

const SELECTORS = {
    card: '#list_videos_common_videos_list_items .item',
    link: 'a',
    thumb: 'img.thumb',
    title: 'strong.title',
    duration: '.duration',
    views: '.views',
};

const PERIODS = {
    '24h': { label: '24時間', sort: 'video_viewed_today' },
    '7d': { label: '1週間', sort: 'video_viewed_week' },
    '30d': { label: '1ヶ月', sort: 'video_viewed_month' },
};

const BLOCK_ID = 'list_videos_common_videos_list';

function currentBase() {
    return activeBase('85po') || 'https://www.85po.net';
}

function rankingUrl(base, sort, page) {
    const from = normalizePage(page);
    return `${base}/ja/most-popular/?mode=async&function=get_block&block_id=${BLOCK_ID}&sort_by=${sort}&from=${from}`;
}

function emptyPage() {
    const videos = [];
    videos.pageExhausted = true;
    return videos;
}

function parseListing(html, base) {
    const root = loadHtml(html);
    const videos = [];
    const seen = new Set();
    for (const card of root.querySelectorAll(SELECTORS.card)) {
        const link = card.querySelector(SELECTORS.link);
        if (!link) continue;
        const href = absUrl(link.getAttribute('href'), base + '/');
        const idMatch = href.match(/\/v\/(\d+)\.html/);
        if (!idMatch || seen.has(idMatch[1])) continue;
        seen.add(idMatch[1]);
        const img = card.querySelector(SELECTORS.thumb);
        const thumb = img?.getAttribute('data-original') || img?.getAttribute('data-webp') || '';
        videos.push({
            id: idMatch[1],
            title: cleanText(link.getAttribute('title') || card.querySelector(SELECTORS.title)?.text),
            pageUrl: href,
            thumbUrl: absUrl(thumb, base + '/'),
            duration: cleanText(card.querySelector(SELECTORS.duration)?.text),
            views: cleanText(card.querySelector(SELECTORS.views)?.text),
            externalUrl: href,
            playback: {
                kind: 'resolve',
                referer: base + '/',
            },
        });
    }
    return videos;
}

function watchLikes(html) {
    const scale = loadHtml(html).querySelector('.rating-container .scale[data-rating][data-votes]');
    const rating = scale?.getAttribute('data-rating');
    const votes = scale?.getAttribute('data-votes');
    if (!/^\d+(?:\.\d+)?$/.test(rating || '') || !/^\d+$/.test(votes || '')) return null;
    const average = Number(rating);
    const total = Number(votes);
    if (average > 5 || !Number.isSafeInteger(total)) return null;
    // KVS stores a thumbs-up as 5 and a thumbs-down as 0.
    return Math.round(average * total / 5);
}

function pickMp4(html) {
    const found = new Set();
    const pattern = /https?:\\?\/\\?\/[^"'\\\s]+?\.mp4\/?(?:\?[^"'\\\s]*)?/gi;
    for (const match of html.matchAll(pattern)) {
        found.add(match[0].replace(/\\\//g, '/'));
    }
    const candidates = [...found].filter((url) => url.includes('/get_file/') && !url.includes('download=') && !url.includes('preview'));
    return candidates.find((url) => url.includes('720p'))
        || candidates.find((url) => /\/\d+\.mp4\/?$/.test(url.split('?')[0]))
        || candidates[0]
        || null;
}

function getEmbedUrl(video) {
    const template = embedTemplateFor('85po');
    const base = currentBase();
    if (template) return fillTemplate(template, video, base);
    if (!video || !/^\d+$/.test(String(video.id || ''))) return null;
    return `${base}/embed/${video.id}/`;
}

async function fetchRanking(periodId, options = {}) {
    const period = PERIODS[periodId];
    if (!period) throw new Error(`85po has no period ${periodId}`);
    const page = normalizePage(options.page);
    const { result } = await withMirror('85po', DEFAULT_BASES, async (base) => {
        const url = rankingUrl(base, period.sort, page);
        const response = await getText(url, { timeout: 12000, referer: `${base}/ja/most-popular/` });
        const failure = responseFailure(response);
        if (failure) throw new Error(failure);
        const videos = parseListing(response.text, base);
        // Page 1 with no cards is a broken mirror. A later empty page is the
        // end of the catalog; the feed reshuffles and loops from there.
        if (videos.length === 0) {
            if (page > 1) return emptyPage();
            throw new Error('no ranking cards');
        }
        return videos;
    });
    return result;
}

function shareCard(html, id, pageUrl, referer) {
    const text = String(html || '');
    const meta = openGraph(text);
    const needle = `/v/${id}.html`;
    if (!text.includes(needle) && !String(meta.url || '').includes(needle)) return null;
    const head = text.slice(0, 6000);
    if (/ページが見つかりません|動画が存在しません|video has been removed/i.test(head)) return null;
    const title = cleanText(meta.title).replace(/\s+[-|]\s+85po.*$/i, '');
    if (!title) return null;
    return {
        id: String(id),
        title,
        thumbUrl: meta.image || '',
        pageUrl,
        externalUrl: pageUrl,
        playback: { kind: 'resolve', referer },
    };
}

async function describeVideo(id) {
    if (!/^\d{1,80}$/.test(String(id || ''))) return null;
    try {
        const { result } = await withMirror('85po', DEFAULT_BASES, async (base) => {
            const pageUrl = `${base}/ja/v/${id}.html`;
            const response = await getText(pageUrl, {
                timeout: 12000,
                referer: `${base}/ja/most-popular/`,
            });
            const failure = responseFailure(response);
            if (failure) throw new Error(failure);
            const card = shareCard(response.text, id, pageUrl, pageUrl);
            if (!card) throw new Error('not a video');
            return card;
        });
        return result;
    } catch (err) {
        if (/not a video|HTTP 404/.test(err && err.message) && !/block page|HTTP 5|timed out|timeout/i.test(err.message)) {
            return null;
        }
        throw err;
    }
}

async function resolvePlayback(id) {
    if (!/^\d+$/.test(id)) throw new Error('Invalid 85po video id');
    const { base, result } = await withMirror('85po', DEFAULT_BASES, async (base) => {
        const pageUrl = `${base}/ja/v/${id}.html`;
        const response = await getText(pageUrl, { timeout: 12000, referer: `${base}/ja/most-popular/` });
        const failure = responseFailure(response);
        if (failure) throw new Error(failure);
        const url = pickMp4(response.text);
        if (!url) throw new Error('no get_file MP4');
        return { url, pageUrl, likes: watchLikes(response.text) };
    });
    const embedUrl = getEmbedUrl({ id });
    const playback = { kind: 'file', url: result.url, embedUrl, referer: result.pageUrl || `${base}/` };
    if (result.likes != null) playback.stats = { likes: result.likes };
    return playback;
}

module.exports = {
    id: '85po',
    name: '85po',
    color: '#ff4d6d',
    homepage: 'https://www.85po.com/',
    periods: Object.entries(PERIODS).map(([id, period]) => ({ id, label: period.label })),
    bases: DEFAULT_BASES,
    mediaHosts: ['85po.com', '85po.net', '85ro.com', 'ppxdd.com'],
    get mediaReferer() {
        return `${currentBase()}/`;
    },
    timeoutMs: 60000,
    paged: true,
    loops: true,
    fetchRanking,
    describeVideo,
    shareCard,
    resolvePlayback,
    getEmbedUrl,
    parseListing,
    pickMp4,
    rankingUrl,
    SELECTORS,
    PERIODS,
};
