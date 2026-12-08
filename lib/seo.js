const SITE = 'https://twishorts.stream';
const SITEMAP_URL_CAP = 48;
const LOOKUP_PAGE_CAP = 4;

const ROBOTS_TXT = [
    'User-agent: *',
    'Allow: /',
    '',
    'Disallow: /api/',
    'Disallow: /proxy/',
    'Disallow: /embed/',
    '',
    `Sitemap: ${SITE}/sitemap.xml`,
    '',
].join('\n');

function xmlEscape(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function htmlEscape(value) {
    return xmlEscape(value).replace(/'/g, '&#39;');
}

function videoIdOk(id) {
    return /^[A-Za-z0-9_-]{1,80}$/.test(String(id || ''));
}

function sourceIdOk(id) {
    return /^[a-z0-9_-]{1,40}$/.test(String(id || ''));
}

function videoPath(sourceId, videoId) {
    return `/v/${encodeURIComponent(sourceId)}/${encodeURIComponent(videoId)}`;
}

function videoUrl(sourceId, videoId) {
    return `${SITE}${videoPath(sourceId, videoId)}`;
}

function parseVideoPath(pathname) {
    const match = /^\/v\/([^/]+)\/([^/]+)\/?$/.exec(String(pathname || ''));
    if (!match) return null;
    let sourceId;
    let videoId;
    try {
        sourceId = decodeURIComponent(match[1]);
        videoId = decodeURIComponent(match[2]);
    } catch {
        return null;
    }
    if (!sourceIdOk(sourceId) || !videoIdOk(videoId)) return null;
    return { sourceId, videoId };
}

function absoluteImage(url) {
    const text = String(url || '').trim();
    if (/^https:\/\//i.test(text)) return text;
    if (/^http:\/\//i.test(text)) return text;
    return `${SITE}/icons/og.png`;
}

function publicPages() {
    return [
        { loc: `${SITE}/`, changefreq: 'hourly', priority: '1.0' },
        { loc: `${SITE}/legal`, changefreq: 'monthly', priority: '0.3' },
        { loc: `${SITE}/contact`, changefreq: 'monthly', priority: '0.3' },
    ];
}

function sitemapXml(pages) {
    const body = (pages || []).map((page) => [
        '  <url>',
        `    <loc>${xmlEscape(page.loc)}</loc>`,
        `    <changefreq>${xmlEscape(page.changefreq || 'daily')}</changefreq>`,
        `    <priority>${xmlEscape(page.priority || '0.5')}</priority>`,
        '  </url>',
    ].join('\n')).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

function videoEntries(lists) {
    const out = [];
    const seen = new Set();
    for (const list of lists || []) {
        for (const video of list || []) {
            if (!video || !sourceIdOk(video.sourceId) || !videoIdOk(video.id)) continue;
            const key = `${video.sourceId}/${video.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({
                loc: videoUrl(video.sourceId, video.id),
                changefreq: 'daily',
                priority: '0.6',
            });
            if (out.length >= SITEMAP_URL_CAP) return out;
        }
    }
    return out;
}

async function collectSitemapVideos(sourcesApi) {
    const lists = [];
    const offered = sourcesApi.publicList();
    for (const source of offered) {
        try {
            const board = await sourcesApi.fetchRanking(source.id, '', { page: 1 });
            if (!board || !board.ok) continue;
            lists.push((board.videos || []).map((video) => ({ ...video, sourceId: source.id })));
        } catch {
            /* one source failing does not drop the rest of the sitemap */
        }
        if (lists.reduce((sum, list) => sum + list.length, 0) >= SITEMAP_URL_CAP) break;
    }
    return videoEntries(lists);
}

async function findOnBoard(sourcesApi, sourceId, videoId) {
    const limit = typeof sourcesApi.describeVideo === 'function' ? 1 : LOOKUP_PAGE_CAP;
    for (let page = 1; page <= limit; page += 1) {
        let board;
        try {
            board = await sourcesApi.fetchRanking(sourceId, '', { page });
        } catch {
            return null;
        }
        if (!board || !board.ok) return null;
        const hit = (board.videos || []).find((video) => String(video.id) === String(videoId));
        if (hit) return { source: board.source, video: hit };
        if (!board.hasMore) return null;
    }
    return null;
}

async function findPublicVideo(sourcesApi, sourceId, videoId) {
    if (!sourcesApi.publicList().some((source) => source.id === sourceId)) return null;
    const listed = await findOnBoard(sourcesApi, sourceId, videoId);
    if (listed) return listed;
    if (typeof sourcesApi.describeVideo !== 'function') return null;
    const video = await sourcesApi.describeVideo(sourceId, videoId);
    if (!video || String(video.id) !== String(videoId)) return null;
    const source = sourcesApi.publicList().find((item) => item.id === sourceId) || { id: sourceId };
    return { source, video };
}

function replaceOnce(html, pattern, replacement) {
    return html.replace(pattern, replacement);
}

function videoDocument(shell, source, video) {
    const titleText = String(video.title || '').trim() || '動画';
    const title = `${titleText}｜TWIVIDEO Shorts`;
    const description = `TWIVIDEO Shortsで視聴: ${titleText}`.slice(0, 160);
    const url = videoUrl(source.id || source, video.id);
    const image = absoluteImage(video.thumbUrl);
    const payload = {
        source: source.id || source,
        id: String(video.id),
        video: {
            id: String(video.id),
            title: video.title || '',
            thumbUrl: video.thumbUrl || '',
            pageUrl: video.pageUrl || '',
            duration: video.duration || '',
            views: video.views || '',
            externalUrl: video.externalUrl || video.pageUrl || '',
            lookup: Boolean(video.lookup),
            playback: video.playback || { kind: 'resolve', url: null },
        },
    };
    let html = shell;
    html = replaceOnce(html, /<title>[^<]*<\/title>/, `<title>${htmlEscape(title)}</title>`);
    html = replaceOnce(html, /<meta name="description" content="[^"]*"\s*\/?>/, `<meta name="description" content="${htmlEscape(description)}" />`);
    html = replaceOnce(html, /<link rel="canonical" href="[^"]*"\s*\/?>/, `<link rel="canonical" href="${htmlEscape(url)}" />`);
    html = replaceOnce(html, /<meta property="og:type" content="[^"]*"\s*\/?>/, '<meta property="og:type" content="video.other" />');
    html = replaceOnce(html, /<meta property="og:title" content="[^"]*"\s*\/?>/, `<meta property="og:title" content="${htmlEscape(title)}" />`);
    html = replaceOnce(html, /<meta property="og:description" content="[^"]*"\s*\/?>/, `<meta property="og:description" content="${htmlEscape(description)}" />`);
    html = replaceOnce(html, /<meta property="og:url" content="[^"]*"\s*\/?>/, `<meta property="og:url" content="${htmlEscape(url)}" />`);
    html = replaceOnce(html, /<meta property="og:image" content="[^"]*"\s*\/?>/, `<meta property="og:image" content="${htmlEscape(image)}" />`);
    html = html.replace(/\s*<meta property="og:image:(?:width|height|alt)" content="[^"]*"\s*\/?>/g, '');
    html = replaceOnce(html, /<meta name="twitter:title" content="[^"]*"\s*\/?>/, `<meta name="twitter:title" content="${htmlEscape(title)}" />`);
    html = replaceOnce(html, /<meta name="twitter:description" content="[^"]*"\s*\/?>/, `<meta name="twitter:description" content="${htmlEscape(description)}" />`);
    html = replaceOnce(html, /<meta name="twitter:image" content="[^"]*"\s*\/?>/, `<meta name="twitter:image" content="${htmlEscape(image)}" />`);
    const boot = `<script id="shorts-open" type="application/json">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>`;
    const marker = ['<script ', 'src="', '/src/', 'main.js?v='].join('');
    html = replaceOnce(html, marker, `${boot}\n  ${marker}`);
    return html;
}

function notFoundPage() {
    return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>ページが見つかりません｜TWIVIDEO Shorts</title>
</head>
<body>
  <main>
    <h1>ページが見つかりません</h1>
    <p><a href="/">TWIVIDEO Shorts に戻る</a></p>
  </main>
</body>
</html>
`;
}

module.exports = {
    SITE,
    SITEMAP_URL_CAP,
    ROBOTS_TXT,
    videoPath,
    videoUrl,
    parseVideoPath,
    publicPages,
    sitemapXml,
    videoEntries,
    collectSitemapVideos,
    findPublicVideo,
    videoDocument,
    notFoundPage,
    absoluteImage,
};
