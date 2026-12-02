/* ============================================
   Shorts ranking feed
   ============================================ */

const videoFeed = document.getElementById('videoFeed');
const loadingScreen = document.getElementById('loadingScreen');
const loadingText = document.getElementById('loadingText');
const bottomNav = document.getElementById('bottomNav');
const sourceBar = document.getElementById('sourceBar');
const periodNote = document.getElementById('periodNote');

const STORAGE_SOURCE = 'shorts.source';
// Set only when the user picks a site. A stored source without this flag
// may be the old automatic default (Pornhub) and is not a choice.
const STORAGE_SOURCE_EXPLICIT = 'shorts.source.explicit';
const STORAGE_PERIOD = 'shorts.period.';
const STORAGE_METRIC = 'shorts.metric.';
const STORAGE_BOOKMARKS = 'shorts.bookmarks';
const STORAGE_ORDER = 'shorts.order';
const STORAGE_LADDER = 'shorts.ladder';
const STORAGE_BOOT = 'shorts.boot';
const STORAGE_BOOKMARK_ORDER = 'shorts.bookmarkOrder';
const Logic = window.FeedLogic;
// Absent in the playback sandbox (pornhub embed tests load main.js alone).
const directSession = typeof DirectPrebuffer === 'undefined' ? null : DirectPrebuffer.createSession({
    fetch: (url, init) => fetch(url, init),
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
});
const sourceToast = document.getElementById('sourceToast');

// localStorage itself can throw (storage disabled, private mode).
function bookmarkStorage() {
    try {
        return window.localStorage;
    } catch {
        return null;
    }
}

function readSetting(key) {
    try {
        const storage = bookmarkStorage();
        return storage ? storage.getItem(key) : null;
    } catch {
        return null;
    }
}

function writeSetting(key, value) {
    try {
        const storage = bookmarkStorage();
        if (storage) storage.setItem(key, value);
    } catch { /* kept for this page only */ }
}

// 'random' (weighted by saves/likes/views, default) or 'ranking'.
let feedOrder = Logic.pickFeedOrder(readSetting(STORAGE_ORDER));
// The ranking as the server sent it (board order), so the order toggle can
// re-sort without a new request. The feed itself (`videos`) is ordered.
let rankingVideos = [];
// Infinite scroll: the last /api/videos page in the feed, whether the board
// has more, and the request for the next one. `feedGeneration` changes on
// every new feed (load, source/period/metric switch, いいね一覧), so a late
// page for an old feed is dropped.
let rankingPage = 0;
let rankingHasMore = false;
let moreController = null;
let feedGeneration = 0;
// 85po only: after the upstream catalog ends, keep appending a reshuffle of
// the videos already shown. `loopQueue` is the rest of the current pass.
let rankingExhausted = false;
let loopQueue = [];
let loopPass = 0;

// Liked videos (newest first), kept in memory and mirrored to localStorage.
let bookmarks = Logic.loadBookmarks(bookmarkStorage(), STORAGE_BOOKMARKS);
// True while the feed shows the いいね一覧 instead of a ranking.
let bookmarkMode = false;
// いいね一覧: 'list' (newest first) or 'random' (uniform shuffle of all likes).
let bookmarkOrder = Logic.pickBookmarkOrder(readSetting(STORAGE_BOOKMARK_ORDER));

let sources = [];
let currentSource = null;
let currentPeriod = '';
let currentMetric = '';
// Sources that failed since the user last picked one; automatic switching
// never goes back to them (or to hidden ones), so an all-failed state stops.
const failedChain = new Set();
let videos = [];
let isMuted = true;
let currentVideoIndex = 0;
let isLoading = false;
let lastTapTime = 0;
let loadController = null;
let playToken = 0;
let activePlay = -1;
let playbackConfig = { mode: 'auto', fullProxyEnabled: true, maxProxyStreams: 3, sources: {} };
// The ladder step that last worked, per source and media kind (with expiry).
const ladderMemory = Logic.createLadderMemory(bookmarkStorage(), STORAGE_LADDER);
const thumbStrategy = new Map();
// The last board's first page, requested alongside /api/sources at startup.
let bootFetch = null;
// Cards beyond the first few are added after the first video starts.
let cardFlushTimer = null;
const CARD_FLUSH_MS = 2500;
// Startup and swipe timings; read them with shortsTimings() in the console.
const playTimings = Logic.createTimingLog();
let firstPlayDone = false;
window.shortsTimings = () => playTimings.summary();

function thumbPreference(sourceId) {
    const configured = playbackConfig.thumbs && playbackConfig.thumbs[sourceId];
    if (configured === 'direct' || configured === 'proxy') return configured;
    return thumbStrategy.get(sourceId) || 'direct';
}

function posterFor(sourceId, remote) {
    if (!remote) return '';
    return thumbPreference(sourceId) === 'proxy' ? mediaProxy(sourceId, remote) : remote;
}

// The poster probe no longer holds up the feed: cards render with the direct
// URL, and only a source whose thumbnails need the relay is switched after.
function probeThumbs(sourceId, sample) {
    ensureThumbMode(sourceId, sample).then(() => refreshPosters(sourceId));
}

function refreshPosters(sourceId) {
    videoFeed.querySelectorAll('.video-card').forEach((card) => {
        const video = videos[Number(card.dataset.index)];
        const media = card.querySelector('video');
        if (!video || !media || !video.thumbUrl || sourceOf(video) !== sourceId) return;
        const poster = posterFor(sourceId, video.thumbUrl).replace(/"/g, '');
        if (media.getAttribute('poster') !== poster) media.setAttribute('poster', poster);
    });
}

function ensureThumbMode(sourceId, sample) {
    if (!sample || thumbStrategy.has(sourceId)) return Promise.resolve();
    const configured = playbackConfig.thumbs && playbackConfig.thumbs[sourceId];
    if (configured === 'direct' || configured === 'proxy') {
        thumbStrategy.set(sourceId, configured);
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const img = new Image();
        const finish = (mode) => {
            thumbStrategy.set(sourceId, mode);
            resolve();
        };
        const timer = setTimeout(() => finish('proxy'), 4000);
        img.referrerPolicy = 'no-referrer';
        img.onload = () => {
            clearTimeout(timer);
            finish('direct');
        };
        img.onerror = () => {
            clearTimeout(timer);
            finish('proxy');
        };
        img.src = sample;
    });
}

const PLAYBACK_LADDER = ['direct', 'playlist-proxy', 'proxy', 'embed'];

// The relay may live on its own host (server MEDIA_ORIGIN, sent in
// /api/sources playback.mediaOrigin) so video bytes skip the page's CDN.
// Empty until the config arrives, which keeps the relay on this origin.
function relayOrigin() {
    const origin = playbackConfig && playbackConfig.mediaOrigin;
    return typeof origin === 'string' && /^https?:\/\/[^/?#\s]+$/.test(origin) ? origin : '';
}

function mediaProxy(sourceId, url) {
    if (!url) return '';
    return `${relayOrigin()}/proxy/media?source=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(url)}`;
}

function playlistProxy(sourceId, url) {
    return `${relayOrigin()}/proxy/playlist?source=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(url)}`;
}

function playbackNeedsProxy(playback) {
    if (!playback) return false;
    if (playback.needsReferer) return true;
    return /[?&](?:ip|ipa)=/i.test(playback.url || '');
}

function modesFor(mode, hls, needsReferer) {
    if (mode === 'embed') return ['embed'];
    const start = !mode || mode === 'auto' ? 0 : PLAYBACK_LADDER.indexOf(mode);
    let list = start >= 0 ? PLAYBACK_LADDER.slice(start) : PLAYBACK_LADDER.slice();
    if (!playbackConfig.fullProxyEnabled) list = list.filter((item) => item !== 'proxy');
    if (!hls) list = list.filter((item) => item !== 'playlist-proxy');
    if (needsReferer) list = list.filter((item) => item === 'proxy' || item === 'embed');
    if (!list.includes('embed')) list.push('embed');
    return list;
}

function safeColor(color) {
    return /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : '#ffffff';
}

function periodIcon(id) {
    if (id === '24h') return 'fa-fire';
    if (id === '7d') return 'fa-chart-line';
    if (id === '30d') return 'fa-trophy';
    if (id === '1y') return 'fa-crown';
    return 'fa-clock';
}

function rankClass(rank) {
    if (rank === 1) return 'rank-1';
    if (rank === 2) return 'rank-2';
    if (rank === 3) return 'rank-3';
    return '';
}

function rankIcon(rank) {
    if (rank === 1) return 'fa-crown';
    if (rank <= 3) return 'fa-medal';
    return 'fa-hashtag';
}

function setLoading(visible, message) {
    loadingText.textContent = message || '動画を読み込み中...';
    loadingScreen.classList.toggle('hidden', !visible);
}

function setFallbackNote(text) {
    if (text) {
        periodNote.textContent = text;
        periodNote.classList.remove('hidden');
        document.body.classList.add('has-note');
    } else {
        periodNote.textContent = '';
        periodNote.classList.add('hidden');
        document.body.classList.remove('has-note');
    }
}

function visibleSources() {
    return Logic.barSources(sources, currentSource && currentSource.id);
}

function selectSource(source, remember) {
    currentSource = source;
    const saved = localStorage.getItem(STORAGE_PERIOD + source.id);
    currentPeriod = source.periods.some((period) => period.id === saved)
        ? saved
        : source.periods[0].id;
    currentMetric = Logic.pickMetric(source, localStorage.getItem(STORAGE_METRIC + source.id));
    if (remember) {
        localStorage.setItem(STORAGE_SOURCE, source.id);
        localStorage.setItem(STORAGE_SOURCE_EXPLICIT, '1');
    }
    syncAdsSource();
}

function renderSourceBar() {
    // Legal / Contact stay in the header. They are links, not swipe targets,
    // and replaceChildren would otherwise drop them on every source render.
    const legalNav = sourceBar.querySelector('.site-footer');
    sourceBar.replaceChildren();
    if (legalNav) sourceBar.appendChild(legalNav);
    visibleSources().forEach((source) => {
        const active = !bookmarkMode && source.id === currentSource.id;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'source-btn' + (active ? ' active' : '');
        button.textContent = source.name;
        button.style.borderColor = active ? 'transparent' : safeColor(source.color);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        button.addEventListener('click', () => {
            if (bookmarkMode) {
                // From the いいね一覧 any site button goes back to the rankings.
                bookmarkMode = false;
                failedChain.clear();
                if (source.id !== currentSource.id) selectSource(source, true);
                renderSourceBar();
                renderPeriodBar();
                loadVideos();
                return;
            }
            if (source.id === currentSource.id) return;
            switchToSource(source);
        });
        sourceBar.appendChild(button);
    });
    // The いいね一覧 entry sits after the sites (pinned to the right edge by
    // CSS), so the site order is unchanged.
    const bookmarkButton = document.createElement('button');
    bookmarkButton.type = 'button';
    bookmarkButton.className = 'source-btn bookmark-entry' + (bookmarkMode ? ' active' : '');
    bookmarkButton.title = 'いいね一覧';
    bookmarkButton.setAttribute('aria-pressed', bookmarkMode ? 'true' : 'false');
    bookmarkButton.innerHTML = '<i class="fas fa-heart"></i><span></span>';
    bookmarkButton.querySelector('span').textContent = `ブクマ ${bookmarks.length}`;
    bookmarkButton.addEventListener('click', () => {
        if (bookmarkMode) exitBookmarks();
        else openBookmarks();
    });
    sourceBar.appendChild(bookmarkButton);
}

// The user picked a site (bar button, swipe or Shift+←/→): saved as
// shorts.source, then the usual bar / period bar / load flow.
function switchToSource(source) {
    failedChain.clear();
    selectSource(source, true);
    renderSourceBar();
    renderPeriodBar();
    loadVideos();
}

// Swipe / Shift+←→: the next (step 1) or previous (step -1) site among the
// ones the bar offers (disabled and hidden ones are skipped), looping at the
// ends. Not in the いいね一覧, where the swipe only moves between videos.
function switchSourceBy(step) {
    if (bookmarkMode || !currentSource) return false;
    const target = Logic.stepSource(visibleSources(), currentSource.id, step);
    if (!target || target.id === currentSource.id) return false;
    switchToSource(target);
    const active = sourceBar.querySelector('.source-btn.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    showToast(target.name);
    return true;
}

// A short label over the feed (the note bar stays for fallback reasons).
let toastTimer = null;

function showToast(text) {
    if (!sourceToast) return;
    sourceToast.textContent = text;
    sourceToast.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        sourceToast.classList.remove('visible');
        toastTimer = null;
    }, 1200);
}

function updateBookmarkCount() {
    const label = sourceBar.querySelector('.bookmark-entry span');
    if (label) label.textContent = `ブクマ ${bookmarks.length}`;
    const navLabel = bottomNav.querySelector('.bookmark-nav span');
    if (navLabel) navLabel.textContent = `ブクマ ${bookmarks.length}`;
    const listLabel = bottomNav.querySelector('.bookmark-list-btn span');
    if (listLabel) listLabel.textContent = `一覧 ${bookmarks.length}`;
}

// Persist the in-memory list. A full or broken localStorage never throws
// into the UI; the note bar says what happened.
function persistBookmarks() {
    const result = Logic.saveBookmarks(bookmarkStorage(), STORAGE_BOOKMARKS, bookmarks);
    bookmarks = result.saved;
    if (!result.ok) {
        setFallbackNote('いいねを保存できませんでした（ブラウザの保存領域を使えません）');
    } else if (result.trimmed > 0) {
        setFallbackNote(`保存領域が足りないため古いいいねを ${result.trimmed} 件削除しました`);
    }
    updateBookmarkCount();
}

function setLikeButton(button, liked) {
    if (!button) return;
    button.classList.toggle('liked', liked);
    button.setAttribute('aria-pressed', liked ? 'true' : 'false');
}

// Like or unlike the video on card `index`; `forceLike` (double tap) only adds.
function likeVideo(index, forceLike) {
    const video = videos[index];
    const card = cardAt(index);
    if (!video) return;
    const sourceId = sourceOf(video);
    const liked = Logic.isBookmarked(bookmarks, sourceId, video.id);
    if (forceLike && liked) {
        setLikeButton(card && card.querySelector('.like-btn'), true);
        return;
    }
    const result = Logic.toggleBookmark(bookmarks, video, sourceId, Date.now());
    bookmarks = result.list;
    persistBookmarks();
    setLikeButton(card && card.querySelector('.like-btn'), Logic.isBookmarked(bookmarks, sourceId, video.id));
}

function stopMoreLoad() {
    feedGeneration += 1;
    if (moreController) moreController.abort();
    moreController = null;
    rankingExhausted = false;
    loopQueue = [];
    loopPass = 0;
}

// One chunk of the reshuffled 85po catalog. The queue is rebuilt in the
// current feed order each time a pass runs out, so the scroll never ends.
function appendLoopChunk() {
    if (loopQueue.length === 0) {
        const collected = Logic.uniqueVideos(rankingVideos);
        if (collected.length === 0) {
            rankingHasMore = false;
            rankingExhausted = false;
            return;
        }
        loopPass += 1;
        loopQueue = Logic.reshuffleLoop(collected, feedOrder, { pass: loopPass });
    }
    const chunk = loopQueue.splice(0, Logic.LOOP_CHUNK);
    const start = videos.length;
    videos = Logic.appendFeed(videos, chunk, 'ranking');
    appendCards();
    primeDirectPrebuffer(currentVideoIndex);
    rankingHasMore = videos.length > start || loopQueue.length > 0;
}

function stopRankingLoad() {
    if (loadController) loadController.abort();
    loadController = null;
    isLoading = false;
    stopMoreLoad();
    rankingHasMore = false;
}

function maybeLoadMore(index) {
    if (bookmarkMode || isLoading) return;
    if (!Logic.shouldLoadMore({ index, total: videos.length, hasMore: rankingHasMore, loading: Boolean(moreController) })) return;
    loadMoreVideos();
}

// The next page of the same board, ordered like the first one (weighted
// shuffle or board order) and appended below; videos already in the feed
// are skipped (Logic.appendFeed). Cards on screen are left as they are.
async function loadMoreVideos() {
    if (!currentSource || bookmarkMode) return;
    if (rankingExhausted) {
        appendLoopChunk();
        return;
    }
    const generation = feedGeneration;
    const source = currentSource;
    const page = rankingPage + 1;
    const controller = new AbortController();
    moreController = controller;
    let nothingNew = false;
    try {
        const response = await fetch(Logic.videosUrl(source.id, currentPeriod, currentMetric, page), { signal: controller.signal });
        const data = await response.json();
        if (generation !== feedGeneration || bookmarkMode) return;
        if (!data.ok) {
            rankingHasMore = false;
            return;
        }
        const pageVideos = (data.videos || []).map((video) => ({ ...video, _sourceId: source.id }));
        rankingPage = page;
        if (data.loop) {
            if (pageVideos.length) rankingVideos = Logic.uniqueVideos(rankingVideos.concat(pageVideos));
            rankingExhausted = true;
            rankingHasMore = true;
            appendLoopChunk();
            return;
        }
        rankingHasMore = Boolean(data.hasMore) && pageVideos.length > 0;
        rankingVideos = Logic.uniqueVideos(rankingVideos.concat(pageVideos));
        const start = videos.length;
        videos = Logic.appendFeed(videos, pageVideos, feedOrder);
        appendCards();
        primeDirectPrebuffer(currentVideoIndex);
        nothingNew = videos.length === start;
    } catch (err) {
        // A network error stops the scroll here; a reload starts over.
        if (err.name !== 'AbortError' && generation === feedGeneration) rankingHasMore = false;
    } finally {
        if (moreController === controller) moreController = null;
    }
    // A page made only of videos already shown adds no card to scroll to,
    // so ask for the one after it straight away.
    if (nothingNew && generation === feedGeneration) maybeLoadMore(currentVideoIndex);
}

// Add a card for every video that has none yet, without touching the ones
// already shown. Cards are in feed order, so the count is the next index.
// Ad slides are not .video-card, so they never shift that index or paging.
function appendCards() {
    const added = [];
    const start = videoFeed.querySelectorAll('.video-card').length;
    if (start === 0) return;
    for (let index = start; index < videos.length; index += 1) {
        const card = createVideoCard(videos[index], index);
        videoFeed.appendChild(card);
        added.push(card);
        mountInfeedAfter(index);
    }
    if (added.length === 0) return;
    if (feedObserver) added.forEach((card) => feedObserver.observe(card));
    setupEventListeners(added);
}

function clearInfeedAds() {
    try {
        videoFeed.querySelectorAll('.ad-card').forEach((card) => card.remove());
    } catch { /* the videos stay */ }
}

// One ad after every Nth video (config `every`, default 6). Mounting runs
// only after the shell is in the feed, and a thrown ad never stops paging.
function watchFeedCard(card) {
    if (feedObserver && card) feedObserver.observe(card);
}

function mountInfeedAfter(index) {
    const api = window.Ads;
    if (!api || !adsRuntime) return;
    try {
        if (!api.adFollowsVideo(index, adsRuntime.every())) return;
        watchFeedCard(adsRuntime.mountInfeed(videoFeed));
    } catch { /* a broken ad cannot stop paging or playback */ }
}

function backfillInfeedAds() {
    const api = window.Ads;
    if (!api || !adsRuntime) return;
    try {
        const every = adsRuntime.every();
        videoFeed.querySelectorAll('.video-card').forEach((card) => {
            const index = Number(card.dataset.index);
            if (!api.adFollowsVideo(index, every)) return;
            const next = card.nextElementSibling;
            if (next && next.classList.contains('ad-card')) return;
            watchFeedCard(adsRuntime.mountInfeed(videoFeed, card));
        });
    } catch { /* the feed already on screen stays up */ }
}

function syncAdsSource() {
    if (!adsRuntime || !currentSource) return;
    try {
        const before = adsRuntime.networkId();
        adsRuntime.setSource(currentSource.id);
        if (before !== adsRuntime.networkId()) clearInfeedAds();
        // A network change removes the old slides. Put the new ones back
        // into the feed that is already on screen.
        backfillInfeedAds();
    } catch { /* keep the videos */ }
}

let adsRuntime = null;

function bootAds() {
    const api = window.Ads;
    if (!api || typeof fetch !== 'function') return;
    fetch('/api/ads')
        .then((response) => (response && response.ok ? response.json() : null))
        .then((payload) => {
            if (!payload || !payload.config || payload.config.enabled !== true) return;
            try {
                const mobileQuery = window.matchMedia
                    ? window.matchMedia('(max-width: 767px)')
                    : { matches: false };
                adsRuntime = api.createRuntime({
                    config: payload.config,
                    document,
                    localStorage,
                    sessionStorage,
                    pathname: () => location.pathname,
                    now: () => Date.now(),
                    mobileQuery,
                });
                if (currentSource) adsRuntime.setSource(currentSource.id);
                backfillInfeedAds();
                if (mobileQuery.addEventListener) {
                    mobileQuery.addEventListener('change', () => {
                        try {
                            if (adsRuntime) adsRuntime.sync();
                        } catch { /* resize must not break playback */ }
                    });
                }
            } catch { /* ads are optional */ }
        })
        .catch(() => {});
}

// `order` ('list' / 'random') switches the いいね一覧 mode and is saved;
// without it the saved mode is used. Opening 'random' again reshuffles.
async function openBookmarks(order) {
    if (order) {
        bookmarkOrder = Logic.pickBookmarkOrder(order);
        writeSetting(STORAGE_BOOKMARK_ORDER, bookmarkOrder);
    }
    stopRankingLoad();
    bookmarkMode = true;
    // Pick up likes made in another tab.
    bookmarks = Logic.loadBookmarks(bookmarkStorage(), STORAGE_BOOKMARKS);
    renderSourceBar();
    renderPeriodBar();
    stopAll();
    setFallbackNote('');
    videos = Logic.bookmarkVideos(bookmarks);
    const total = videos.length;
    // ランダム再生: every like from any source (disabled ones included),
    // shuffled evenly; entries with nothing to play are left out.
    if (bookmarkOrder === 'random') videos = Logic.orderBookmarkVideos(videos, 'random');
    if (videos.length === 0) {
        setLoading(false);
        const title = total === 0 ? 'まだいいねした動画はありません' : '再生できるいいねがありません';
        const text = total === 0
            ? 'フィードで ♥ を押すと、ここからあとで見返せます'
            : '「一覧」から確認して ♥ で解除できます';
        showMessage(title, text, exitBookmarks, {
            buttonText: 'ランキングに戻る',
            icon: 'fa-heart',
        });
        return;
    }
    const samples = new Map();
    videos.forEach((video) => {
        if (video.thumbUrl && !samples.has(video._sourceId)) samples.set(video._sourceId, video.thumbUrl);
    });
    renderVideos(videos);
    currentVideoIndex = 0;
    videoFeed.scrollTo({ top: 0 });
    setLoading(false);
    samples.forEach((sample, sourceId) => probeThumbs(sourceId, sample));
}

function exitBookmarks() {
    if (!bookmarkMode) return;
    bookmarkMode = false;
    stopAll();
    renderSourceBar();
    renderPeriodBar();
    loadVideos();
}

window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_BOOKMARKS && event.key !== null) return;
    bookmarks = Logic.loadBookmarks(bookmarkStorage(), STORAGE_BOOKMARKS);
    updateBookmarkCount();
    videoFeed.querySelectorAll('.video-card').forEach((card) => {
        const video = videos[Number(card.dataset.index)];
        if (video) setLikeButton(card.querySelector('.like-btn'), Logic.isBookmarked(bookmarks, sourceOf(video), video.id));
    });
});

function metricIcon(id) {
    return id === 'views' ? 'fa-eye' : 'fa-download';
}

function renderPeriodBar() {
    bottomNav.replaceChildren();
    if (bookmarkMode) {
        // In the いいね一覧 the bottom bar is the way back to the ranking.
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'nav-btn back-to-ranking';
        back.innerHTML = '<i class="fas fa-arrow-left"></i><span></span>';
        back.querySelector('span').textContent = currentSource ? `${currentSource.name} ランキングに戻る` : 'ランキングに戻る';
        back.title = back.querySelector('span').textContent;
        back.addEventListener('click', exitBookmarks);
        const list = bookmarkOrderButton('list', 'fa-list', `一覧 ${bookmarks.length}`, 'いいねした動画を新しい順に再生');
        const random = bookmarkOrderButton('random', 'fa-shuffle', 'ランダム再生', 'いいねした動画をシャッフルして再生（もう一度押すと再シャッフル）');
        bottomNav.append(back, list, random);
        return;
    }
    currentSource.periods.forEach((period) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'nav-btn' + (period.id === currentPeriod ? ' active' : '');
        button.innerHTML = `<i class="fas ${periodIcon(period.id)}"></i><span></span>`;
        button.querySelector('span').textContent = period.label;
        button.addEventListener('click', () => {
            if (period.id === currentPeriod) return;
            currentPeriod = period.id;
            localStorage.setItem(STORAGE_PERIOD + currentSource.id, period.id);
            renderPeriodBar();
            loadVideos();
        });
        bottomNav.appendChild(button);
    });
    // TwiKeep ranks by 保存数 or 表示数; one button flips between them.
    const metrics = currentSource.metrics || [];
    if (metrics.length > 1 && currentMetric) {
        const active = metrics.find((metric) => metric.id === currentMetric) || metrics[0];
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'nav-btn metric-btn active';
        button.title = 'ランキングの基準を切り替え';
        button.innerHTML = `<i class="fas ${metricIcon(active.id)}"></i><span></span>`;
        button.querySelector('span').textContent = active.label;
        button.addEventListener('click', () => {
            currentMetric = Logic.nextMetric(metrics, currentMetric);
            localStorage.setItem(STORAGE_METRIC + currentSource.id, currentMetric);
            renderPeriodBar();
            loadVideos();
        });
        bottomNav.appendChild(button);
    }
    bottomNav.appendChild(orderButton());
    // The いいね一覧 entry next to the periods (the header one stays too).
    const bookmarkNav = document.createElement('button');
    bookmarkNav.type = 'button';
    bookmarkNav.className = 'nav-btn bookmark-nav';
    bookmarkNav.title = 'いいね一覧';
    bookmarkNav.innerHTML = '<i class="fas fa-heart"></i><span></span>';
    bookmarkNav.querySelector('span').textContent = `ブクマ ${bookmarks.length}`;
    bookmarkNav.addEventListener('click', () => openBookmarks());
    bottomNav.appendChild(bookmarkNav);
}

// 一覧 / ランダム再生 in the いいね一覧. 一覧 again does nothing; ランダム再生
// again reshuffles.
function bookmarkOrderButton(order, icon, text, title) {
    const active = bookmarkOrder === order;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `nav-btn bookmark-${order}-btn` + (active ? ' active' : '');
    button.title = title;
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.innerHTML = `<i class="fas ${icon}"></i><span></span>`;
    button.querySelector('span').textContent = text;
    button.addEventListener('click', () => {
        if (active && order === 'list') return;
        openBookmarks(order);
    });
    return button;
}

// ランダム ⇄ ランキング順. Saved per browser; the いいね一覧 is not affected.
function orderButton() {
    const random = feedOrder === 'random';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-btn order-btn' + (random ? ' active' : '');
    button.title = random ? 'ランダム順（人気ほど出やすい）→ ランキング順に切り替え' : 'ランキング順 → ランダム順に切り替え';
    button.setAttribute('aria-pressed', random ? 'true' : 'false');
    button.innerHTML = `<i class="fas ${random ? 'fa-shuffle' : 'fa-list-ol'}"></i><span></span>`;
    button.querySelector('span').textContent = random ? 'ランダム' : 'ランキング順';
    button.addEventListener('click', () => {
        feedOrder = Logic.nextFeedOrder(feedOrder);
        writeSetting(STORAGE_ORDER, feedOrder);
        renderPeriodBar();
        applyFeedOrder();
    });
    return button;
}

// Re-order the loaded ranking in place (a fresh shuffle each time). While a
// load is running, that load applies the new order when it renders.
function applyFeedOrder() {
    if (bookmarkMode || isLoading || rankingVideos.length === 0) return;
    loopQueue = [];
    loopPass = 0;
    const fresh = rankingVideos.slice();
    videos = Logic.orderFeed(fresh, feedOrder);
    renderVideos(videos);
    currentVideoIndex = 0;
    videoFeed.scrollTo({ top: 0 });
}

function showMessage(title, message, onRetry, options = {}) {
    videoFeed.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'error-state';
    const icon = document.createElement('i');
    icon.className = `fas ${options.icon || 'fa-exclamation-triangle'}`;
    const heading = document.createElement('h3');
    heading.textContent = title;
    const paragraph = document.createElement('p');
    paragraph.textContent = message;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = options.buttonText || '再読み込み';
    button.addEventListener('click', onRetry);
    wrap.append(icon, heading, paragraph, button);
    videoFeed.appendChild(wrap);
}

function createVideoCard(video, index) {
    const card = document.createElement('div');
    card.className = 'video-card';
    card.dataset.index = String(index);

    // A bookmarked video keeps its own source (the list mixes sites).
    const cardSource = sourceInfo(sourceOf(video));
    const poster = posterFor(cardSource.id, video.thumbUrl);
    const chipColor = safeColor(cardSource.color);
    const liked = Logic.isBookmarked(bookmarks, cardSource.id, video.id);
    const badgeIcon = video._bookmark ? 'fa-heart' : rankIcon(video.rank);

    card.innerHTML = `
    <div class="video-wrapper">
      <video muted playsinline preload="none" referrerpolicy="no-referrer" ${poster ? `poster="${poster.replace(/"/g, '')}"` : ''}></video>
    </div>
    <div class="card-spinner" aria-hidden="true"></div>
    <div class="gradient-top"></div>
    <div class="gradient-bottom"></div>
    <div class="ranking-badge ${rankClass(video.rank)}">
      <i class="fas ${badgeIcon} rank-icon"></i>
      <span></span>
    </div>
    <div class="play-pause-overlay" data-index="${index}">
      <div class="play-icon" id="playIcon-${index}"><i class="fas fa-play"></i></div>
    </div>
    <div class="side-actions">
      <button class="action-btn like-btn${liked ? ' liked' : ''}" type="button" aria-pressed="${liked ? 'true' : 'false'}">
        <div class="btn-icon"><i class="fas fa-heart"></i></div>
        <span class="btn-label">いいね</span>
      </button>
      <button class="action-btn sound-btn ${isMuted ? 'muted' : ''}" type="button">
        <div class="btn-icon"><i class="fas ${isMuted ? 'fa-volume-xmark' : 'fa-volume-high'}"></i></div>
        <span class="btn-label">${isMuted ? 'ミュート' : '音あり'}</span>
      </button>
      <button class="action-btn share-btn" type="button">
        <div class="btn-icon"><i class="fas fa-share"></i></div>
        <span class="btn-label">共有</span>
      </button>
      <button class="action-btn origin-btn" type="button">
        <div class="btn-icon"><i class="fas fa-arrow-up-right-from-square"></i></div>
        <span class="btn-label">${video.lookup ? '元ポスト' : '元ページ'}</span>
      </button>
    </div>
    <div class="video-info">
      <div class="info-source"><span></span></div>
      <div class="info-title"></div>
      <div class="info-meta"></div>
    </div>
    <div class="video-seek disabled" role="slider" tabindex="-1" aria-label="再生位置" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-valuetext="0:00 / ${Logic.UNKNOWN_TIME}">
      <div class="seek-time"><span class="seek-current">0:00</span> / <span class="seek-total">${Logic.UNKNOWN_TIME}</span></div>
      <div class="seek-track"><div class="progress-fill" id="progress-${index}"></div><div class="seek-thumb"></div></div>
    </div>
    `;

    card.querySelector('.ranking-badge span').textContent = video.rankLabel || `No.${video.rank}`;
    const sourceChip = card.querySelector('.info-source');
    sourceChip.querySelector('span').textContent = cardSource.name;
    sourceChip.style.color = chipColor;
    sourceChip.style.borderColor = chipColor;
    sourceChip.style.background = 'rgba(255,255,255,0.06)';
    card.querySelector('.info-title').textContent = video.title || `ランキング ${video.rankLabel || video.rank}`;
    const likedOn = video._bookmark && video.likedAt
        ? `${new Date(video.likedAt).toLocaleDateString('ja-JP')} にいいね`
        : '';
    const meta = [video.duration, video.views, likedOn].filter(Boolean).join(' · ');
    card.querySelector('.info-meta').textContent = meta;
    const media = card.querySelector('video');
    media.addEventListener('error', () => {
        // A failed background preload is not this card's failure: drop it
        // and keep the poster. The ladder runs normally when the card plays.
        if (card._warmUrl || (card._prebuffer && card._prebuffer.blobUrl)) {
            card._warmUrl = null;
            releasePrebuffer(card);
            releaseMedia(media);
            return;
        }
        if (media.getAttribute('poster')) media.removeAttribute('poster');
    });
    // Start offset: one seek per loaded resource, for every <video> step
    // (file, hls.js, native HLS, relay). `emptied` marks a new resource. No
    // later event re-applies it, so a manual seek into 0..offset stays put.
    const startAt = () => Logic.startPosition(Logic.startOffsetFor(playbackConfig, cardSource.id), media.duration);
    let startPending = true;
    const applyStartOffset = () => {
        if (!startPending || media.readyState < 1 || Number.isNaN(media.duration)) return;
        startPending = false;
        const target = startAt();
        if (target > 0 && media.currentTime < target) seekMedia(media, target);
    };
    media.addEventListener('emptied', () => {
        startPending = true;
    });
    media.addEventListener('loadedmetadata', applyStartOffset);
    media.addEventListener('durationchange', applyStartOffset);
    let ending = false;
    media.addEventListener('ended', () => {
        if (ending || media.dataset.rewinding === '1') return;
        if (!Number.isFinite(media.duration) || media.duration < 1) return;
        if (media.currentTime + 0.75 < media.duration) return;
        ending = true;
        const rewind = () => {
            if (media.dataset.rewinding === '1') return;
            media.dataset.rewinding = '1';
            const resume = () => {
                media.dataset.rewinding = '';
                ending = false;
                const playPromise = media.play();
                if (playPromise) playPromise.catch(() => {});
            };
            media.addEventListener('seeked', resume, { once: true });
            try {
                media.currentTime = startAt();
            } catch {
                media.dataset.rewinding = '';
                ending = false;
            }
        };
        if (adsRuntime && typeof adsRuntime.playPostroll === 'function') {
            adsRuntime.playPostroll(card, cardSource.id).then((reason) => {
                if (window.Ads && window.Ads.continueAfterPlayerAd && !window.Ads.continueAfterPlayerAd(reason)) {
                    ending = false;
                    media.dataset.rewinding = '';
                    return;
                }
                rewind();
            }).catch(() => {
                ending = false;
                media.dataset.rewinding = '';
            });
            return;
        }
        rewind();
    });
    bindSeekbar(card);

    if (index === 0) {
        const hint = document.createElement('div');
        hint.className = 'scroll-indicator';
        hint.id = 'scrollIndicator';
        hint.innerHTML = '<i class="fas fa-chevron-down"></i><span>スワイプして次へ</span>';
        card.appendChild(hint);
    }
    return card;
}

function renderVideos(list) {
    stopAll();
    videoFeed.replaceChildren();
    list.slice(0, Logic.INITIAL_CARDS).forEach((video, index) => {
        videoFeed.appendChild(createVideoCard(video, index));
        mountInfeedAfter(index);
    });
    setupObserver();
    setupEventListeners();
    if (list.length > Logic.INITIAL_CARDS) scheduleCardFlush(CARD_FLUSH_MS);
    // Ahead-card bytes start with the feed, not after the first video plays.
    primeDirectPrebuffer(0);
}

function cancelCardFlush() {
    if (cardFlushTimer) clearTimeout(cardFlushTimer);
    cardFlushTimer = null;
}

function scheduleCardFlush(delay) {
    cancelCardFlush();
    cardFlushTimer = setTimeout(flushCards, delay);
}

function flushCards() {
    cancelCardFlush();
    appendCards();
}

function setCardLoading(card, loading) {
    if (card) card.classList.toggle('is-loading', loading);
}

function cardAt(index) {
    return videoFeed.querySelectorAll('.video-card')[index] || null;
}

function directFeedActive() {
    return Boolean(directSession) && !bookmarkMode && currentSource && currentSource.id === '85po';
}

function browserConnection() {
    if (typeof navigator === 'undefined') return null;
    return navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
}

function releasePrebuffer(card) {
    if (!card || !card._prebuffer) return;
    const index = Number(card.dataset && card.dataset.index);
    if (directSession && Number.isInteger(index)) directSession.releaseIndex(index);
    card._prebuffer = null;
}

async function describeDirectCard(index) {
    const video = videos[index];
    if (!video) return null;
    let playback = video.playback;
    try {
        if (!playback || !playback.url || playback.kind === 'resolve') playback = await resolvePlayback(video, false);
    } catch {
        return null;
    }
    const sourceId = sourceOf(video);
    return {
        url: playback && playback.url,
        durationSec: Logic.parseClock(video.duration),
        eligible: Logic.directPrebufferEligible({
            sourceId,
            playback,
            hls: isHls(playback),
            needsProxy: playbackNeedsProxy(playback),
        }),
    };
}

// Next direct MP4s (85po only): cap the byte fetch now. The card on screen
// stays with the ladder until it has been watched for DIRECT_PREBUFFER_DWELL_MS.
function primeDirectPrebuffer(index, dwellMs = 0) {
    if (!directFeedActive()) return;
    const constrained = Logic.connectionConstrained(browserConnection());
    const key = `${index}:${dwellMs}:${constrained ? 1 : 0}:${videos.length}`;
    if (key === directPrimeKey) return;
    directPrimeKey = key;
    const previousIndex = directSession.currentIndex();
    const decision = Logic.directPrebufferDecision({
        currentIndex: index,
        total: videos.length,
        dwellMs,
        constrained,
        previousIndex,
    });
    decision.actions.forEach((action) => {
        if (action.action === 'cancel' || action.index === index) return;
        const card = cardAt(action.index);
        if (!card) return;
        if (!card._prebuffer) card._prebuffer = { pending: true, action: action.action };
        else card._prebuffer.action = action.action;
    });
    directSession.note(index);
    directSession.sync({
        decision,
        currentIndex: index,
        mediaAt: (i) => {
            const card = cardAt(i);
            return card ? card.querySelector('video') : null;
        },
        describe: (i) => describeDirectCard(i),
        onSlot: (i, slot) => {
            const card = cardAt(i);
            if (!card) return;
            card._prebuffer = slot || null;
        },
    }).catch(() => {});
}

let directDwellTimer = null;
let directPrimeKey = '';

function resetDirectPrime() {
    directPrimeKey = '';
}

function armDirectDwell(index) {
    if (directDwellTimer) clearTimeout(directDwellTimer);
    directDwellTimer = null;
    if (!directFeedActive()) return;
    directDwellTimer = setTimeout(() => {
        directDwellTimer = null;
        if (currentVideoIndex !== index) return;
        const card = cardAt(index);
        const media = card && card.querySelector('video');
        if (media) Logic.resumeFullBuffer(media);
        primeDirectPrebuffer(index, Logic.DIRECT_PREBUFFER_DWELL_MS);
    }, Logic.DIRECT_PREBUFFER_DWELL_MS);
}

function watchDirectCap(media, index) {
    if (!media || media._directCap || typeof media.addEventListener !== 'function') return;
    media._directCap = true;
    media.addEventListener('progress', () => {
        if (!directFeedActive() || currentVideoIndex !== index) return;
        if (media.dataset && media.dataset.prebufferFull === '1') {
            Logic.resumeFullBuffer(media);
            return;
        }
        Logic.suspendIfOverCap(media, Logic.DIRECT_PREBUFFER_SECONDS);
    });
}

// Removing src alone does not stop the download: the element keeps the old
// resource (and its /proxy/media connection and relay slot) until load()
// runs the load algorithm again with no source.
function releaseMedia(media) {
    if (!media) return;
    media.onerror = null;
    if (!media.paused) media.pause();
    if (media.hasAttribute('src') || media.currentSrc) {
        media.removeAttribute('src');
        try {
            media.load();
        } catch { /* nothing to abort */ }
    }
}

function stopCard(card) {
    if (!card) return;
    setCardLoading(card, false);
    card.querySelectorAll('.ad-player').forEach((node) => {
        if (typeof node._adFinish === 'function') node._adFinish('cancel');
        else node.remove();
    });
    card._warmUrl = null;
    card._warmEmbed = false;
    releasePrebuffer(card);
    if (card._hls) {
        card._hls.destroy();
        card._hls = null;
    }
    const media = card.querySelector('video');
    if (media) {
        releaseMedia(media);
        media.preload = 'none';
        media.style.display = '';
    }
    const frame = card.querySelector('iframe.embed-player');
    if (frame) frame.remove();
    card.classList.remove('embed-shield', 'embed-interactive');
    const exit = card.querySelector('.embed-exit');
    if (exit) exit.remove();
    const hint = card.querySelector('.embed-hint');
    if (hint) hint.remove();
    const overlay = card.querySelector('.play-pause-overlay');
    if (overlay) overlay.style.display = '';
    const seek = card.querySelector('.video-seek');
    if (seek) seek.style.display = '';
}

function stopAll() {
    pausedForAd = false;
    resetDirectPrime();
    if (directDwellTimer) clearTimeout(directDwellTimer);
    directDwellTimer = null;
    cancelCardFlush();
    playToken += 1;
    activePlay = -1;
    videoFeed.querySelectorAll('.video-card').forEach(stopCard);
}

function showPlayIcon(index, isPaused, persistent) {
    const icon = document.getElementById(`playIcon-${index}`);
    if (!icon) return;
    icon.querySelector('i').className = isPaused ? 'fas fa-play' : 'fas fa-pause';
    icon.classList.add('visible');
    if (!persistent) {
        setTimeout(() => icon.classList.remove('visible'), 600);
    }
}

function showCardMessage(card, text) {
    let note = card.querySelector('.card-message');
    if (!note) {
        note = document.createElement('div');
        note.className = 'card-message';
        card.appendChild(note);
    }
    note.textContent = text;
}

// ---- Seek bar -------------------------------------------------------------
// Every playback step except embed plays in the card's own <video> (direct
// file, hls.js / native HLS, /proxy/playlist, /proxy/media), so the bar reads
// and sets that element's time whichever step won.

function mediaTiming(media) {
    if (!media || media.error || !(media.getAttribute('src') || media.currentSrc)) return Logic.seekInfo(null);
    let seekableStart = NaN;
    let seekableEnd = NaN;
    try {
        const ranges = media.seekable;
        if (ranges && ranges.length > 0) {
            seekableStart = ranges.start(0);
            seekableEnd = ranges.end(ranges.length - 1);
        }
    } catch { /* no ranges yet */ }
    return Logic.seekInfo({
        duration: media.duration,
        currentTime: media.currentTime,
        seekableStart,
        seekableEnd,
    });
}

// `previewTime`: while dragging, show the spot under the finger instead of
// the playing position.
function renderSeek(card, info, previewTime) {
    const bar = card && card.querySelector('.video-seek');
    if (!bar) return;
    const state = Logic.seekbarState(info, Boolean(card.querySelector('iframe.embed-player')));
    if (state === 'hidden') {
        bar.style.display = 'none';
        return;
    }
    bar.style.display = '';
    bar.classList.toggle('disabled', state !== 'active');
    const previewing = previewTime != null && Number.isFinite(previewTime);
    const position = previewing ? Logic.seekPosition(previewTime, info) : info.position;
    const currentText = previewing
        ? Logic.formatTime(info.live ? previewTime : previewTime - info.start)
        : info.currentText;
    const percent = `${(position * 100).toFixed(3)}%`;
    const fill = bar.querySelector('.progress-fill');
    if (fill) fill.style.width = percent;
    const thumb = bar.querySelector('.seek-thumb');
    if (thumb) thumb.style.left = percent;
    const current = bar.querySelector('.seek-current');
    if (current) current.textContent = currentText;
    const total = bar.querySelector('.seek-total');
    if (total) total.textContent = info.totalText;
    bar.setAttribute('aria-valuemin', String(Math.floor(info.start)));
    bar.setAttribute('aria-valuemax', String(Math.floor(info.end)));
    bar.setAttribute('aria-valuenow', String(Math.floor(previewing ? previewTime : info.start + position * (info.end - info.start))));
    bar.setAttribute('aria-valuetext', `${currentText} / ${info.totalText}`);
    bar.setAttribute('aria-disabled', state === 'active' ? 'false' : 'true');
}

function seekMedia(media, time) {
    if (!media || time == null || !Number.isFinite(time)) return;
    try {
        media.currentTime = time;
    } catch { /* not seekable (yet) */ }
}

// The bar owns its pointer from down to up: it is a sibling above the
// play/pause layer (so no tap/double-tap like reaches it), touch-action is
// none (so a drag on it never scrolls the feed to the next card), and the
// pointer is captured so a drag that leaves the bar keeps seeking. The seek
// itself happens on release, so a drag over a relayed video opens one new
// range request instead of one per move.
function bindSeekbar(card) {
    const bar = card.querySelector('.video-seek');
    const track = bar && bar.querySelector('.seek-track');
    const media = card.querySelector('video');
    if (!bar || !track || !media) return;
    let drag = null;

    const refresh = () => {
        if (!drag) renderSeek(card, mediaTiming(media));
    };
    ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked', 'emptied', 'error'].forEach((type) => {
        media.addEventListener(type, refresh);
    });

    const timeAt = (event, info) => {
        const rect = track.getBoundingClientRect();
        return Logic.seekTarget(Logic.seekRatio(event.clientX, rect.left, rect.width), info);
    };

    const endDrag = (event, commit) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        event.stopPropagation();
        const { time } = drag;
        drag = null;
        try { bar.releasePointerCapture(event.pointerId); } catch { /* already released */ }
        bar.classList.remove('dragging');
        card.classList.remove('seeking');
        lastTapTime = 0;
        if (commit) seekMedia(media, Logic.clampSeekTime(time, mediaTiming(media)));
        renderSeek(card, mediaTiming(media));
    };

    bar.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
        // A tap on the bar never counts toward a double-tap like.
        lastTapTime = 0;
        if (typeof event.button === 'number' && event.button > 0) return;
        const info = mediaTiming(media);
        if (!info.canSeek) return;
        event.preventDefault();
        drag = { pointerId: event.pointerId, info, time: timeAt(event, info) };
        try { bar.setPointerCapture(event.pointerId); } catch { /* still works without capture */ }
        bar.classList.add('dragging');
        card.classList.add('seeking');
        renderSeek(card, info, drag.time);
    });
    bar.addEventListener('pointermove', (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        event.stopPropagation();
        event.preventDefault();
        drag.time = timeAt(event, drag.info);
        renderSeek(card, drag.info, drag.time);
    });
    bar.addEventListener('pointerup', (event) => endDrag(event, true));
    bar.addEventListener('pointercancel', (event) => endDrag(event, false));
    bar.addEventListener('lostpointercapture', (event) => endDrag(event, false));
    // Older touch stacks without touch-action: keep the gesture off the feed.
    ['touchstart', 'touchmove', 'touchend'].forEach((type) => {
        bar.addEventListener(type, (event) => {
            if (bar.classList.contains('disabled')) return;
            event.stopPropagation();
            if (type === 'touchmove' && event.cancelable) event.preventDefault();
        }, { passive: type !== 'touchmove' });
    });
    ['click', 'dblclick'].forEach((type) => {
        bar.addEventListener(type, (event) => event.stopPropagation());
    });
}

// ←/→ on a computer: ±SEEK_STEP seconds on the card on screen.
function seekCurrentBy(delta) {
    const card = cardAt(currentVideoIndex);
    if (!card || card.querySelector('iframe.embed-player')) return false;
    const media = card.querySelector('video');
    const info = mediaTiming(media);
    const target = Logic.seekBy(info, media && media.currentTime, delta);
    if (target == null) return false;
    seekMedia(media, target);
    return true;
}

function sourceOf(video) {
    return (video && video._sourceId) || currentSource.id;
}

// Name and color for a source id; one the server no longer lists (a liked
// video from a removed source) still gets a chip with its id.
function sourceInfo(sourceId) {
    return sources.find((source) => source.id === sourceId)
        || (currentSource && currentSource.id === sourceId ? currentSource : null)
        || { id: sourceId, name: sourceId, color: '' };
}

// One answer per video for a short while, and one request at a time, so the
// preload and the play that follows it share the same resolve. A signed URL
// near its end is never reused; fresh=1 always goes to the server.
function resolvePlayback(video, fresh) {
    if (video.playback.kind !== 'resolve') return Promise.resolve(video.playback);
    if (!fresh) {
        const hit = video._resolved;
        const now = Date.now();
        if (hit && now - hit.at < Logic.CLIENT_RESOLVE_TTL_MS && Logic.playbackFresh(hit.playback, now)) {
            return Promise.resolve(hit.playback);
        }
        if (video._resolving) return video._resolving;
    }
    video._resolved = null;
    const request = (async () => {
        try {
            const playback = await fetchPlayback(video, fresh);
            if (video._resolving === request && playback.kind !== 'embed') {
                video._resolved = { playback, at: Date.now() };
            }
            return playback;
        } finally {
            if (video._resolving === request) video._resolving = null;
        }
    })();
    video._resolving = request;
    return request;
}

async function fetchPlayback(video, fresh) {
    const response = await fetch(Logic.resolveUrl(sourceOf(video), video.id, fresh));
    const data = await response.json();
    if (!data.ok || !data.playback) {
        if (video.playback.embedUrl) {
            return { kind: 'embed', url: video.playback.embedUrl, embedUrl: video.playback.embedUrl };
        }
        const error = new Error(data.error || '再生情報を取得できませんでした');
        error.unavailable = Boolean(data.unavailable);
        throw error;
    }
    if (data.playback.embedUrl) video.playback.embedUrl = data.playback.embedUrl;
    return data.playback;
}

// The card title from the play page when the listing had none.
function applyResolvedTitle(card, video, playback) {
    if (!playback || !playback.title || playback.title === video.title) return;
    video.title = playback.title;
    const node = card.querySelector('.info-title');
    if (node) node.textContent = playback.title;
}

// A video that cannot play moves the feed on instead of sitting at
// readyState 0 behind a spinner.
const SKIP_DELAY_MS = 1200;

function skipAfter(card, index, attempt, text) {
    setCardLoading(card, false);
    flushCards();
    showCardMessage(card, text);
    showPlayIcon(index, true, true);
    // A liked video that no longer plays stays in the list (the user can
    // unlike it); the note bar says which one it was.
    if (bookmarkMode) {
        const video = videos[index];
        const name = (video && video.title) || 'いいねした動画';
        setFallbackNote(`いいね一覧: 「${name.slice(0, 40)}」を再生できませんでした（♥で解除できます）`);
    }
    setTimeout(() => {
        if (!Logic.playbackCurrent(attempt, playbackState())) return;
        const next = cardAt(index + 1);
        if (next) next.scrollIntoView({ behavior: 'smooth' });
    }, SKIP_DELAY_MS);
}

function playbackState() {
    // The いいね一覧 mixes sources, so there the on-screen video's own source
    // is the current one (a mode switch bumps playToken anyway).
    if (bookmarkMode) {
        const video = videos[currentVideoIndex];
        return { token: playToken, index: currentVideoIndex, sourceId: video ? sourceOf(video) : '' };
    }
    return { token: playToken, index: currentVideoIndex, sourceId: currentSource && currentSource.id };
}

function mountEmbed(card, embedUrl) {
    const video = videos[Number(card.dataset.index)];
    const sourceId = video && sourceOf(video);
    const offset = Logic.startOffsetFor(playbackConfig, sourceId);
    if (sourceId === 'pornhub' && offset > 0) {
        embedUrl = `/embed/pornhub?id=${encodeURIComponent(video.id)}&start=${offset}`;
    }
    const wrapper = card.querySelector('.video-wrapper');
    const media = wrapper.querySelector('video');
    if (media) media.style.display = 'none';
    let frame = wrapper.querySelector('iframe.embed-player');
    if (!frame) {
        frame = document.createElement('iframe');
        frame.className = 'embed-player';
        frame.setAttribute('allow', 'autoplay; fullscreen; encrypted-media; picture-in-picture');
        frame.setAttribute('allowfullscreen', '');
        frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
        wrapper.appendChild(frame);
    }
    if (frame.getAttribute('src') !== embedUrl) frame.src = embedUrl;
    card.classList.add('embed-shield');
    card.classList.remove('embed-interactive');
    const overlay = card.querySelector('.play-pause-overlay');
    if (overlay) {
        overlay.style.display = '';
        if (!overlay.querySelector('.embed-hint')) {
            const hint = document.createElement('div');
            hint.className = 'embed-hint';
            hint.textContent = 'スワイプで移動 · タップで操作';
            overlay.appendChild(hint);
        }
    }
    if (!card.querySelector('.embed-exit')) {
        const exit = document.createElement('button');
        exit.type = 'button';
        exit.className = 'embed-exit';
        exit.textContent = 'スワイプに戻す';
        exit.addEventListener('click', (event) => {
            event.stopPropagation();
            card.classList.remove('embed-interactive');
        });
        card.appendChild(exit);
    }
    // The iframe player cannot be seeked from here: no seek bar on embeds.
    const seek = card.querySelector('.video-seek');
    if (seek) seek.style.display = 'none';
}

function prepareVideo(media) {
    media.referrerPolicy = 'no-referrer';
    media.setAttribute('referrerpolicy', 'no-referrer');
    media.muted = isMuted;
    media.playsInline = true;
}

function waitUntilPlaying(media, stallMs, timeout = 15000) {
    return new Promise((resolve) => {
        if (media.error) {
            resolve(false);
            return;
        }
        // A preloaded element may already have its first frame, and then
        // no loadeddata event is coming.
        if (media.readyState >= 2) {
            resolve(true);
            return;
        }
        const timer = setTimeout(() => finish(media.readyState >= 1 && !media.error), timeout);
        // A 403 MP4 can leave the element at readyState 0 without an error
        // event; give up on it early instead of waiting out the timeout.
        const started = Date.now();
        const stall = setInterval(() => {
            if (Logic.mediaStalled({
                readyState: media.readyState,
                networkState: media.networkState,
                elapsedMs: Date.now() - started,
                stallMs,
            })) finish(false);
        }, 250);
        const ok = () => {
            if (media.error) {
                finish(false);
                return;
            }
            if (media.currentTime > 0 || media.readyState >= 2) finish(true);
        };
        const bad = () => finish(false);
        let settled = false;
        function finish(success) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(stall);
            media.removeEventListener('timeupdate', ok);
            media.removeEventListener('loadeddata', ok);
            media.removeEventListener('error', bad);
            resolve(success);
        }
        media.addEventListener('timeupdate', ok);
        media.addEventListener('loadeddata', ok);
        media.addEventListener('error', bad);
    });
}

function mountFile(card, index, url, stallMs) {
    const media = card.querySelector('video');
    media.style.display = '';
    prepareVideo(media);
    // A capped blob for this exact file already holds the first seconds.
    // Keep it so play() starts from that buffer; the full URL would discard it.
    const warmSrc = card._prebuffer && card._prebuffer.url === url
        ? Logic.warmDirectSrc(card._prebuffer, media.getAttribute('src'))
        : null;
    const playSrc = warmSrc || url;
    media.preload = 'auto';
    // Assign src first: that resets media.error. Waiting first would see the
    // error left by the previous ladder step and fail this step at once.
    // A preloaded element already holds this URL and keeps its buffer.
    if (media.getAttribute('src') !== playSrc) media.src = playSrc;
    if (directFeedActive()) watchDirectCap(media, index);
    const started = waitUntilPlaying(media, stallMs);
    const playPromise = media.play();
    if (playPromise) playPromise.catch(() => {});
    return started;
}

function useNativeHls(media) {
    const ua = navigator.userAgent;
    const safari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Android/i.test(ua);
    const ios = /iPhone|iPad|iPod/i.test(ua);
    if (!(safari || ios)) return false;
    return !!media.canPlayType('application/vnd.apple.mpegurl');
}

function mountHls(card, index, url, stallMs) {
    const media = card.querySelector('video');
    media.style.display = '';
    prepareVideo(media);
    if (useNativeHls(media)) {
        return mountFile(card, index, url, stallMs);
    }
    if (!window.Hls || !window.Hls.isSupported()) return Promise.resolve(false);
    if (card._hls) {
        card._hls.destroy();
        card._hls = null;
    }
    const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 8,
        maxMaxBufferLength: 14,
        maxBufferSize: 8 * 1000 * 1000,
    });
    card._hls = hls;
    return new Promise((resolve) => {
        let settled = false;
        const frameEvents = ['loadeddata', 'playing', 'timeupdate'];
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            frameEvents.forEach((name) => media.removeEventListener(name, progress));
            if (!ok && card._hls === hls) {
                hls.destroy();
                card._hls = null;
            }
            resolve(ok);
        };
        const hasFrame = () => Logic.hlsFrameReady({
            readyState: media.readyState,
            videoWidth: media.videoWidth,
            hasError: Boolean(media.error),
        });
        const progress = () => {
            if (hasFrame()) finish(true);
        };
        // A loaded segment is not success (it may be audio only), but it
        // earns a short extra wait for the first frame to decode.
        let fragmentLoaded = false;
        let timer = setTimeout(() => {
            if (hasFrame() || !fragmentLoaded) {
                finish(hasFrame());
                return;
            }
            timer = setTimeout(() => finish(hasFrame()), Logic.HLS_FIRST_FRAME_GRACE_MS);
        }, stallMs || 8000);
        frameEvents.forEach((name) => media.addEventListener(name, progress));
        hls.on(window.Hls.Events.ERROR, (_, data) => {
            if (data && data.fatal) finish(false);
        });
        hls.on(window.Hls.Events.FRAG_LOADED, () => {
            fragmentLoaded = true;
        });
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
            media.muted = isMuted;
            media.play().then(() => {
                showPlayIcon(index, false, false);
            }).catch(() => showPlayIcon(index, true, true));
        });
        hls.loadSource(url);
        hls.attachMedia(media);
    });
}

function isHls(playback) {
    return Boolean(playback && (playback.kind === 'hls' || (playback.url && /\.m3u8(\?|$)/i.test(playback.url))));
}

function clearMedia(card) {
    card._warmUrl = null;
    releasePrebuffer(card);
    if (card._hls) {
        card._hls.destroy();
        card._hls = null;
    }
    releaseMedia(card.querySelector('video'));
}

// The element was preloaded with exactly the URL this step is about to play.
function holdsWarmMedia(card, mode, playback) {
    if (mode !== 'direct' || !playback || isHls(playback)) return false;
    const media = card.querySelector('video');
    if (!media || media.error) return false;
    if (card._prebuffer && card._prebuffer.url === playback.url
        && Logic.warmDirectSrc(card._prebuffer, media.getAttribute('src'))) return true;
    if (!card._warmUrl) return false;
    return card._warmUrl === playback.url && media.getAttribute('src') === playback.url;
}

async function tryMode(mode, playback, card, index) {
    // Keep what the preload buffered; anything else starts clean.
    if (holdsWarmMedia(card, mode, playback)) card._warmUrl = null;
    else clearMedia(card);
    const stallMs = Logic.stepTimeoutMs(mode);
    const sourceId = sourceOf(videos[index]);
    const embedUrl = (playback && playback.embedUrl) || (videos[index] && videos[index].playback.embedUrl);
    if (mode === 'embed') {
        if (!embedUrl) return false;
        mountEmbed(card, embedUrl);
        return true;
    }
    if (!playback || !playback.url) return false;
    const hls = isHls(playback);
    let played = false;
    if (mode === 'direct') {
        played = hls ? await mountHls(card, index, playback.url, stallMs) : await mountFile(card, index, playback.url, stallMs);
        // A truncated faststart blob can fail to decode. Drop it and play
        // the full URL on the same direct step so a bad prefix does not
        // fall through to the relay.
        if (!played && !hls && card._prebuffer && card._prebuffer.blobUrl) {
            clearMedia(card);
            played = await mountFile(card, index, playback.url, stallMs);
        }
    } else if (mode === 'playlist-proxy' && hls) {
        played = await mountHls(card, index, playlistProxy(sourceId, playback.url), stallMs);
    } else if (mode === 'proxy') {
        const proxied = mediaProxy(sourceId, playback.url);
        played = hls ? await mountHls(card, index, proxied, stallMs) : await mountFile(card, index, proxied, stallMs);
    }
    return played;
}

let syncPlay = false;
const MAX_LADDER_STEPS = 6;

function yieldToBrowser() {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

async function playCard(index) {
    if (syncPlay) return;
    const card = cardAt(index);
    const video = videos[index];
    if (!card || !video) return;
    if (activePlay === index) return;
    syncPlay = true;
    activePlay = index;
    const token = ++playToken;
    currentVideoIndex = index;
    const playStartedAt = performance.now();
    const timingKind = firstPlayDone ? 'swipe' : 'startup';
    card._warmEmbed = false;
    primeDirectPrebuffer(index);
    try {
        videoFeed.querySelectorAll('.video-card').forEach((other, otherIndex) => {
            if (otherIndex === index) return;
            if (!isWarmAhead(other, otherIndex, index)) stopCard(other);
            else pauseRetainedCard(other);
        });
    } finally {
        syncPlay = false;
    }
    setCardLoading(card, true);

    const sourceId = sourceOf(video);
    // Everything below belongs to this attempt; a source switch, a new
    // render or a scroll makes it stale and it must stop, including the
    // one-time fresh re-resolve.
    const attempt = { token, index, sourceId };
    const current = () => Logic.playbackCurrent(attempt, playbackState());
    const stale = card.querySelector('.card-message');
    if (stale) stale.remove();

    const forced = (playbackConfig.sources && playbackConfig.sources[sourceId]) || playbackConfig.mode || 'auto';
    let playback = video.playback;
    try {
        playback = await resolvePlayback(video, false);
    } catch (err) {
        if (!current()) return;
        if (err.unavailable) {
            activePlay = -1;
            skipAfter(card, index, attempt, '元の動画が削除されているため次へ進みます');
            return;
        }
        playback = { kind: 'embed', url: video.playback.embedUrl, embedUrl: video.playback.embedUrl, error: err.message };
    }
    if (!current()) return;
    applyResolvedTitle(card, video, playback);
    playTimings.add(`${sourceId}:${timingKind}-resolve`, performance.now() - playStartedAt);

    const ladderKind = () => (isHls(playback) ? 'hls' : 'file');
    const orderedModes = () => Logic.orderModes(
        modesFor(forced, isHls(playback), playbackNeedsProxy(playback)),
        forced === 'auto' ? ladderMemory.get(sourceId, ladderKind()) : null
    );
    let modes = orderedModes();

    if (adsRuntime && typeof adsRuntime.hidePause === 'function') adsRuntime.hidePause(card);
    try {
        if (adsRuntime && typeof adsRuntime.playPreroll === 'function') await adsRuntime.playPreroll(card, sourceId);
    } catch { /* a failed pre-roll must not block the video */ }
    if (!current()) return;

    let resolvedOnceMore = false;
    let steps = 0;
    for (let i = 0; i < modes.length && steps < MAX_LADDER_STEPS; i += 1) {
        const mode = modes[i];
        steps += 1;
        if (!current()) return;
        await yieldToBrowser();
        if (!current()) return;
        const stepStartedAt = performance.now();
        let ok = await tryMode(mode, playback, card, index);
        // Time spent in this step alone, so failure waits can be told apart.
        if (current()) playTimings.add(`${sourceId}:step-${mode}-${ok ? 'ok' : 'fail'}`, performance.now() - stepStartedAt);
        if (Logic.shouldReResolve({
            ok,
            mode,
            alreadyResolved: resolvedOnceMore,
            kind: video.playback.kind,
            current: current(),
        })) {
            resolvedOnceMore = true;
            try {
                playback = await resolvePlayback(video, true);
            } catch (err) {
                if (!current()) return;
                if (err.unavailable) {
                    clearMedia(card);
                    activePlay = -1;
                    skipAfter(card, index, attempt, '元の動画が削除されているため次へ進みます');
                    return;
                }
                /* otherwise keep the previous URL */
            }
            if (!current()) return;
            modes = orderedModes();
            i = -1;
            continue;
        }
        if (!current()) return;
        if (ok) {
            if (forced === 'auto') ladderMemory.set(sourceId, ladderKind(), mode);
            setCardLoading(card, false);
            // From page open for the first video, from the swipe afterwards.
            playTimings.add(`${sourceId}:${timingKind}`, timingKind === 'startup' ? performance.now() : performance.now() - playStartedAt);
            playTimings.add(`${sourceId}:mode-${mode}`, performance.now() - playStartedAt);
            firstPlayDone = true;
            if (cardFlushTimer) scheduleCardFlush(300);
            showPlayIcon(index, false, false);
            const indicator = document.getElementById('scrollIndicator');
            if (indicator && index > 0) indicator.classList.add('hidden');
            armDirectDwell(index);
            preloadAhead(index);
            return;
        }
        // The remembered step stopped working: forget it right away.
        if (forced === 'auto' && ladderMemory.get(sourceId, ladderKind()) === mode) {
            ladderMemory.forget(sourceId, ladderKind());
        }
        clearMedia(card);
    }
    if (!current()) return;
    activePlay = -1;
    skipAfter(card, index, attempt, 'この動画を再生できませんでした。次へ進みます');
}

// Keep the capped buffer, but do not leave that card's audio running.
function pauseRetainedCard(card) {
    if (!card) return;
    const media = card.querySelector('video');
    if (media && !media.paused && typeof media.pause === 'function') media.pause();
}

// A card ahead of the current one that holds preloaded media (and is not
// itself playing: adopting a preload clears these marks).
function isWarmAhead(card, cardIndex, currentIndex) {
    if (directFeedActive() && card && card._prebuffer && cardIndex !== currentIndex) {
        const decision = Logic.directPrebufferDecision({
            currentIndex,
            total: videos.length,
            dwellMs: 0,
            constrained: Logic.connectionConstrained(browserConnection()),
        });
        if (decision.actions.some((action) => action.index === cardIndex && action.action !== 'cancel')) return true;
    }
    return Logic.keepWarm(cardIndex, currentIndex) && Boolean(card._warmUrl || card._warmEmbed);
}

// While a video plays: resolve the next two, buffer the next one and fetch
// metadata for the one after. Media that needs the full relay is resolved
// only, because a viewer has just two relay slots and the playing video
// holds one of them.
function preloadAhead(index) {
    // 85po's next cards are byte-capped. The old preload=auto path would
    // download the whole MP4 and defeat that cap. Other sources keep it.
    if (directFeedActive()) {
        primeDirectPrebuffer(index);
        return;
    }
    for (let offset = 1; offset <= Logic.PRELOAD_AHEAD; offset += 1) preloadCard(index, offset);
}

function preloadCard(index, offset) {
    const target = index + offset;
    const video = videos[target];
    const card = cardAt(target);
    if (!video || !card) return;
    const sourceId = sourceOf(video);
    const forced = (playbackConfig.sources && playbackConfig.sources[sourceId]) || playbackConfig.mode || 'auto';
    resolvePlayback(video, false).then((playback) => {
        if (videos[target] !== video || cardAt(target) !== card) return;
        if (currentVideoIndex !== index || activePlay !== index) return;
        if (!bookmarkMode && (!currentSource || currentSource.id !== sourceId)) return;
        if (!playback) return;
        if (forced === 'embed' || playback.kind === 'embed') {
            // An offset iframe must start when it becomes visible, not play
            // past the initial five seconds while the previous card is shown.
            if (sourceId === 'pornhub' && Logic.startOffsetFor(playbackConfig, sourceId) > 0) return;
            const embedUrl = playback.embedUrl || playback.url || video.playback.embedUrl;
            if (offset === 1 && embedUrl && !card.querySelector('iframe.embed-player')) {
                mountEmbed(card, embedUrl);
                card._warmEmbed = true;
            }
            return;
        }
        // An IP-bound or Referer-checked URL only plays through the relay;
        // a direct preload would just fail against the CDN.
        if (!playback.url || isHls(playback) || playbackNeedsProxy(playback)) return;
        if (forced !== 'auto' && forced !== 'direct') return;
        const learned = forced === 'auto' ? ladderMemory.get(sourceId, 'file') : 'direct';
        if (learned && learned !== 'direct') return;
        const media = card.querySelector('video');
        if (!media) return;
        // Was two ahead and is now next: raise metadata to a full buffer.
        if (card._warmUrl === playback.url && media.getAttribute('src') === playback.url) {
            media.preload = Logic.preloadLevel(offset);
            return;
        }
        if (media.getAttribute('src')) return;
        prepareVideo(media);
        media.preload = Logic.preloadLevel(offset);
        card._warmUrl = playback.url;
        media.src = playback.url;
    }).catch(() => { /* the ladder resolves again when the card plays */ });
}

let feedObserver = null;
// Set when the on-screen video was playing and an ad slide took its place.
// Scrolling back to that same video resumes it; a manual pause does not.
let pausedForAd = false;

function suspendPlaybackForAd() {
    const card = cardAt(currentVideoIndex);
    if (!card) return;
    const frame = card.querySelector('iframe.embed-player');
    if (frame && frame.getAttribute('src')) {
        frame.dataset.adHeld = frame.getAttribute('src');
        frame.removeAttribute('src');
        pausedForAd = true;
        return;
    }
    const media = card.querySelector('video');
    if (media && !media.paused && typeof media.pause === 'function') {
        media.pause();
        pausedForAd = true;
    }
}

function resumePlaybackAfterAd(index) {
    if (!pausedForAd || index !== currentVideoIndex) {
        pausedForAd = false;
        return;
    }
    pausedForAd = false;
    const card = cardAt(index);
    if (!card) return;
    const frame = card.querySelector('iframe.embed-player');
    if (frame && frame.dataset.adHeld) {
        const held = frame.dataset.adHeld;
        frame.dataset.adHeld = '';
        frame.src = held;
        return;
    }
    const media = card.querySelector('video');
    if (!media || !media.paused || typeof media.play !== 'function') return;
    if (!(media.getAttribute('src') || media.currentSrc)) return;
    media.muted = isMuted;
    const pending = media.play();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
}

function setupObserver() {
    // One observer per feed. A new one per render kept the old cards (and
    // their <video> elements) reachable after a source or period switch.
    if (feedObserver) feedObserver.disconnect();
    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            const isAd = entry.target.classList.contains('ad-card');
            const index = Number(entry.target.dataset.index);
            const action = window.Ads && window.Ads.feedSlideAction
                ? window.Ads.feedSlideAction({
                    isAd,
                    intersecting: entry.isIntersecting,
                    ratio: entry.intersectionRatio,
                    index,
                }, { pausedForAd, currentIndex: currentVideoIndex })
                : (isAd ? 'ignore' : (entry.isIntersecting && entry.intersectionRatio >= 0.6 ? 'play' : 'leave'));
            if (action === 'suspend') {
                suspendPlaybackForAd();
                return;
            }
            if (action === 'ignore' || isAd || !Number.isInteger(index)) return;
            if (action === 'resume') resumePlaybackAfterAd(index);
            if (action === 'play' || action === 'resume') {
                if (action === 'play') pausedForAd = false;
                playCard(index);
                maybeLoadMore(index);
                return;
            }
            if (index !== currentVideoIndex) {
                if (!isWarmAhead(entry.target, index, currentVideoIndex)) stopCard(entry.target);
                else pauseRetainedCard(entry.target);
            }
        });
    }, { threshold: [0.6], root: videoFeed });
    feedObserver = observer;
    videoFeed.querySelectorAll('.video-card, .ad-card').forEach((card) => observer.observe(card));
}

function togglePlayPause(index) {
    const card = cardAt(index);
    if (!card || card.querySelector('iframe.embed-player')) return;
    const media = card.querySelector('video');
    if (!media || !media.src) {
        playCard(index);
        return;
    }
    if (media.paused) {
        if (adsRuntime && typeof adsRuntime.hidePause === 'function') adsRuntime.hidePause(card);
        media.muted = isMuted;
        media.play().then(() => showPlayIcon(index, false, false)).catch(() => {});
    } else {
        media.pause();
        showPlayIcon(index, true, false);
        if (adsRuntime && typeof adsRuntime.showPause === 'function') adsRuntime.showPause(card, sourceOf(videos[index]));
    }
}

function updateAllMuteState() {
    videoFeed.querySelectorAll('video').forEach((media) => {
        media.muted = isMuted;
    });
    videoFeed.querySelectorAll('.sound-btn').forEach((button) => {
        const icon = button.querySelector('.btn-icon i');
        const label = button.querySelector('.btn-label');
        button.classList.toggle('muted', isMuted);
        icon.className = isMuted ? 'fas fa-volume-xmark' : 'fas fa-volume-high';
        label.textContent = isMuted ? 'ミュート' : '音あり';
    });
}

function bindEmbedShield(overlay) {
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let moved = false;
    overlay.addEventListener('pointerdown', (event) => {
        if (!overlay.closest('.embed-shield')) return;
        startX = event.clientX;
        startY = lastY = event.clientY;
        moved = false;
        overlay.setPointerCapture(event.pointerId);
    });
    overlay.addEventListener('pointermove', (event) => {
        if (!overlay.closest('.embed-shield')) return;
        // A sideways swipe (source switch) is not a tap on the player.
        if (Math.abs(event.clientX - startX) > 10) moved = true;
        const dy = event.clientY - lastY;
        if (Math.abs(event.clientY - startY) > 10) {
            moved = true;
            videoFeed.scrollTop -= dy;
            lastY = event.clientY;
        }
    });
    overlay.addEventListener('pointerup', (event) => {
        if (!overlay.closest('.embed-shield')) return;
        try { overlay.releasePointerCapture(event.pointerId); } catch { /* already released */ }
        if (moved) return;
        overlay.style.pointerEvents = 'none';
        const under = document.elementFromPoint(event.clientX, event.clientY);
        overlay.style.pointerEvents = '';
        if (under && under !== overlay) {
            under.dispatchEvent(new MouseEvent('click', {
                bubbles: true,
                cancelable: true,
                clientX: event.clientX,
                clientY: event.clientY,
                view: window,
            }));
        }
    });
    overlay.addEventListener('wheel', (event) => {
        if (!overlay.closest('.embed-shield')) return;
        videoFeed.scrollTop += event.deltaY;
        event.preventDefault();
    }, { passive: false });
}

// `cards`: only these (cards appended by the infinite scroll); default all.
function setupEventListeners(cards) {
    const scope = cards || [...videoFeed.querySelectorAll('.video-card')];
    const all = (selector) => scope.flatMap((card) => [...card.querySelectorAll(selector)]);
    const indexOf = (node) => Number(node.closest('.video-card').dataset.index);
    all('.play-pause-overlay').forEach((overlay) => {
        bindEmbedShield(overlay);
        overlay.addEventListener('click', (event) => {
            const card = overlay.closest('.video-card');
            if (card && card.classList.contains('embed-shield')) return;
            const now = Date.now();
            const index = Number(overlay.dataset.index);
            if (now - lastTapTime < 400) {
                lastTapTime = 0;
                const card = cardAt(index);
                if (!card) return;
                const heart = document.createElement('div');
                heart.className = 'double-tap-heart';
                heart.innerHTML = '<i class="fas fa-heart"></i>';
                const rect = card.getBoundingClientRect();
                heart.style.left = (event.clientX - rect.left - 40) + 'px';
                heart.style.top = (event.clientY - rect.top - 40) + 'px';
                card.appendChild(heart);
                setTimeout(() => heart.remove(), 900);
                likeVideo(index, true);
                return;
            }
            lastTapTime = now;
            togglePlayPause(index);
        });
    });

    all('.like-btn').forEach((button) => {
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            const card = button.closest('.video-card');
            if (card) likeVideo(Number(card.dataset.index), false);
        });
    });

    all('.sound-btn').forEach((button) => {
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            isMuted = !isMuted;
            updateAllMuteState();
        });
    });

    all('.share-btn').forEach((button) => {
        button.addEventListener('click', async (event) => {
            event.stopPropagation();
            const video = videos[indexOf(button)];
            const url = (video && (video.externalUrl || video.pageUrl)) || location.href;
            if (navigator.share) {
                try { await navigator.share({ title: sourceInfo(sourceOf(video)).name, url }); } catch { /* dismissed */ }
            } else {
                await navigator.clipboard.writeText(url);
                const label = button.querySelector('.btn-label');
                label.textContent = 'コピー済';
                setTimeout(() => { label.textContent = '共有'; }, 1500);
            }
        });
    });

    all('.origin-btn').forEach((button) => {
        button.addEventListener('click', async (event) => {
            event.stopPropagation();
            const video = videos[indexOf(button)];
            if (!video) return;
            if (video.lookup) {
                try {
                    const response = await fetch(`/api/external?source=${encodeURIComponent(sourceOf(video))}&id=${encodeURIComponent(video.id)}`);
                    const data = await response.json();
                    if (data.ok && data.url) {
                        window.open(data.url, '_blank', 'noopener,noreferrer');
                        return;
                    }
                } catch { /* fall through */ }
            }
            const url = video.externalUrl || video.pageUrl;
            if (url) window.open(url, '_blank', 'noopener,noreferrer');
        });
    });
}

// Re-read the hidden flags from /api/sources. The server un-hides a source
// after hiddenRetryMs; without this an open page would keep it out of the
// bar (and out of the fallback candidates) until a reload.
let sourcesRefreshedAt = 0;

async function refreshSources(force) {
    if (!force && !Logic.needsSourceRefresh(sources, sourcesRefreshedAt, Date.now())) return false;
    sourcesRefreshedAt = Date.now();
    try {
        const response = await fetch('/api/sources');
        const data = await response.json();
        const before = sources.map((source) => `${source.id}:${source.hidden}`).join();
        sources = Logic.mergeSourceStatus(sources, data.sources);
        if (currentSource) currentSource = sources.find((source) => source.id === currentSource.id) || currentSource;
        const changed = before !== sources.map((source) => `${source.id}:${source.hidden}`).join();
        if (changed && currentSource) renderSourceBar();
        return changed;
    } catch {
        return false;
    }
}

setInterval(() => { refreshSources(false); }, Logic.SOURCES_REFRESH_MS);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshSources(false);
});

async function retryCurrent() {
    failedChain.clear();
    await refreshSources(true);
    loadVideos();
}

async function loadVideos(options = {}) {
    if (!currentSource || bookmarkMode) return;
    if (loadController) loadController.abort();
    loadController = new AbortController();
    const { signal } = loadController;
    const source = currentSource;
    const period = currentPeriod;
    const metric = currentMetric;
    // Why the feed is on this source (set when it switched by itself). It
    // stays up with the board's own notes instead of being wiped here.
    const switchNote = options.note || '';
    rankingVideos = [];
    stopMoreLoad();
    rankingPage = 0;
    rankingHasMore = false;
    isLoading = true;
    stopAll();
    setFallbackNote(switchNote);
    setLoading(true, `${source.name} を読み込み中...`);

    try {
        const boardUrl = Logic.videosUrl(source.id, period, metric);
        // Use the startup request if it asked for this board. Its failure
        // answer counts too: asking again would add a second upstream failure.
        const boot = bootFetch && bootFetch.url === boardUrl ? bootFetch.data : null;
        bootFetch = null;
        let data = boot ? await boot : null;
        if (signal.aborted) return;
        if (!data) {
            const response = await fetch(boardUrl, { signal });
            data = await response.json();
        }
        if (signal.aborted || source.id !== currentSource.id) return;
        writeSetting(STORAGE_BOOT, data.ok ? boardUrl : '');
        if (!data.ok) {
            if (data.source) {
                sources = Logic.mergeSourceStatus(sources, [data.source]);
                currentSource = sources.find((item) => item.id === source.id) || currentSource;
            }
            failedChain.add(source.id);
            const next = Logic.fallbackSource(sources, source.id, failedChain);
            if (next) {
                selectSource(next, false);
                renderSourceBar();
                renderPeriodBar();
                setLoading(false);
                isLoading = false;
                loadVideos({ note: Logic.switchNote(source.name, next.name, data.reason, !!data.hidden && !data.disabled) });
                return;
            }
            // Nothing left that has not failed: stop here (no more requests
            // until the user retries or picks a source).
            renderSourceBar();
            setFallbackNote(switchNote);
            showMessage(`${source.name} を読み込めませんでした`, data.error || Logic.reasonText(data.reason), retryCurrent);
            setLoading(false);
            return;
        }
        failedChain.clear();
        // Every load (source / period / metric switch, retry, reload) gets a
        // new random order; the board order is kept for the toggle.
        rankingVideos = (data.videos || []).map((video) => ({ ...video, _sourceId: source.id }));
        // Page 1 of the board; the infinite scroll asks for page 2, 3, ...
        rankingPage = 1;
        rankingHasMore = Boolean(data.hasMore);
        videos = Logic.orderFeed(rankingVideos, feedOrder);
        setFallbackNote(Logic.joinNotes(switchNote, data.fallback ? data.fallbackReason : '', data.notice));
        if (videos.length === 0) {
            showMessage('動画が見つかりませんでした', 'しばらくしてからもう一度お試しください', retryCurrent);
            setLoading(false);
            return;
        }
        const sample = videos.find((video) => video.thumbUrl);
        renderVideos(videos);
        currentVideoIndex = 0;
        videoFeed.scrollTo({ top: 0 });
        setLoading(false);
        probeThumbs(source.id, sample && sample.thumbUrl);
    } catch (err) {
        if (err.name === 'AbortError') return;
        showMessage(`${source.name} を読み込めませんでした`, '通信エラーが発生しました。再読み込みしてください。', retryCurrent);
        setLoading(false);
    } finally {
        isLoading = false;
    }
}

// Sideways swipe on the feed: left = next site, right = previous site. The
// feed only pans vertically (touch-action: pan-y), so a vertical swipe makes
// the browser cancel this pointer and scroll to the next video instead. The
// seek bar stops its own pointerdown, so a seek drag never gets here.
let swipeStart = null;

videoFeed.addEventListener('pointerdown', (event) => {
    swipeStart = null;
    if (event.pointerType === 'mouse' || event.isPrimary === false) return;
    const target = event.target;
    if (target && target.closest && target.closest('.video-seek, .embed-exit, .error-state button')) return;
    swipeStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
});
videoFeed.addEventListener('pointerup', (event) => {
    const start = swipeStart;
    swipeStart = null;
    if (!start || event.pointerId !== start.pointerId || bookmarkMode) return;
    const direction = Logic.swipeSourceDirection(event.clientX - start.x, event.clientY - start.y);
    if (!direction) return;
    // A swipe never counts toward a double-tap like.
    lastTapTime = 0;
    switchSourceBy(direction === 'next' ? 1 : -1);
});
videoFeed.addEventListener('pointercancel', () => {
    swipeStart = null;
});

function typingTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    return /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || '');
}

// cardAt() is the video at a feed index, so it steps over .ad-card slides.
// Arrow keys follow the snap list instead, including those ad slides.
function feedSlides() {
    const nodes = videoFeed.querySelectorAll('.video-card, .ad-card');
    const slides = [];
    for (let i = 0; i < nodes.length; i += 1) slides.push(nodes[i]);
    return slides;
}

function visibleSlideIndex(slides) {
    const rootTop = videoFeed.getBoundingClientRect ? videoFeed.getBoundingClientRect().top : 0;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < slides.length; i += 1) {
        const slide = slides[i];
        const top = slide.getBoundingClientRect ? slide.getBoundingClientRect().top : 0;
        const dist = Math.abs(top - rootTop);
        if (dist < bestDist) {
            best = i;
            bestDist = dist;
        }
    }
    return best;
}

function scrollFeedBy(direction) {
    try {
        const slides = feedSlides();
        if (slides.length) {
            const next = slides[visibleSlideIndex(slides) + direction];
            if (next && next.scrollIntoView) {
                next.scrollIntoView({ behavior: 'smooth' });
                return;
            }
        }
    } catch { /* fall through to the video card */ }
    const card = cardAt(currentVideoIndex + direction);
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth' });
}

document.addEventListener('keydown', (event) => {
    // Shift+←/→ switches the site (← previous, → next, looping); plain ←/→
    // still seeks below.
    if (event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
        && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        if (typingTarget(event.target) || bookmarkMode) return;
        event.preventDefault();
        switchSourceBy(event.key === 'ArrowLeft' ? -1 : 1);
        return;
    }
    if (event.key === 'ArrowDown' || event.key === 'j') {
        event.preventDefault();
        scrollFeedBy(1);
    } else if (event.key === 'ArrowUp' || event.key === 'k') {
        event.preventDefault();
        scrollFeedBy(-1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (seekCurrentBy(event.key === 'ArrowLeft' ? -Logic.SEEK_STEP : Logic.SEEK_STEP)) event.preventDefault();
    } else if (event.key === ' ') {
        event.preventDefault();
        togglePlayPause(currentVideoIndex);
    } else if (event.key === 'm') {
        isMuted = !isMuted;
        updateAllMuteState();
    }
});

async function init() {
    setLoading(true, 'サイトを読み込み中...');
    // The last good board is requested alongside the source list. The boot
    // mark makes the server decline a now-hidden source without contacting
    // it; loadVideos then uses the answer only if this is the board to open.
    const lastBoard = readSetting(STORAGE_BOOT);
    bootFetch = Logic.isBootUrl(lastBoard)
        ? {
            url: lastBoard,
            data: fetch(Logic.bootRequestUrl(lastBoard))
                .then((response) => response.json())
                .then((answer) => (answer && answer.bootSkipped ? null : answer))
                .catch(() => null),
        }
        : null;
    try {
        const response = await fetch('/api/sources');
        const data = await response.json();
        sources = data.sources || [];
        sourcesRefreshedAt = Date.now();
        playbackConfig = data.playback || playbackConfig;
        if (Logic.barSources(sources).length === 0) throw new Error('ソースがありません');
        const stored = localStorage.getItem(STORAGE_SOURCE);
        const explicit = localStorage.getItem(STORAGE_SOURCE_EXPLICIT) === '1';
        const migrated = Logic.migrateSavedSource(stored, explicit);
        let saved = migrated.id;
        // Pornhub saved only because it used to be the automatic feed.
        if (migrated.clear) {
            localStorage.removeItem(STORAGE_SOURCE);
            saved = '';
        }
        // A source the server no longer has (a removed adapter) or has
        // disabled is forgotten, so this browser opens on the default.
        if (saved && !sources.some((source) => source.id === saved && source.enabled !== false)) {
            localStorage.removeItem(STORAGE_SOURCE);
            saved = '';
        }
        // A source hidden in config/sources.json is not offered, even if it
        // was the last one this browser used. With nothing saved: 85po.
        selectSource(Logic.initialSource(visibleSources(), saved), false);
        renderSourceBar();
        renderPeriodBar();
        await loadVideos();
    } catch (err) {
        showMessage('起動に失敗しました', err.message || 'ソース一覧を取得できませんでした', () => init());
        setLoading(false);
    }
}

bootAds();
init();
