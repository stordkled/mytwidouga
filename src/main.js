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
    // After the 3 s handoff to the full URL: resume only the card that is
    // really on screen. Behind an in-feed ad it stays paused, and is
    // marked so scrolling back from the ad resumes it.
    canResume: (index) => {
        if (index !== currentVideoIndex || activePlay !== index) return false;
        if (preloadsHeldForAd) {
            pausedForAd = true;
            return false;
        }
        return true;
    },
    // The full URL failed before its metadata: back to the ladder.
    onHandoffError: (index, media, state) => {
        recoverFromHandoff(index, state).catch(() => {});
    },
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

function clearSingleTap() {
    if (singleTapTimer) clearTimeout(singleTapTimer);
    singleTapTimer = null;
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
const DOUBLE_TAP_MS = 250;
let singleTapTimer = null;
let loadController = null;
let playToken = 0;
let activePlay = -1;
let cardNodes = [];
const liveCards = new Set();
let playbackConfig = { mode: 'auto', fullProxyEnabled: true, maxProxyStreams: 3, maxProxyStreamsPerClient: 2, sources: {} };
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
// Ahead-card preloads build their URLs with the same Logic.relayUrl.
function relayOrigin() {
    return Logic.relayOriginFrom(playbackConfig);
}

function mediaProxy(sourceId, url) {
    return Logic.relayUrl(relayOrigin(), 'media', sourceId, url);
}

function playlistProxy(sourceId, url) {
    return Logic.relayUrl(relayOrigin(), 'playlist', sourceId, url);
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
    const saved = readSetting(STORAGE_PERIOD + source.id);
    currentPeriod = source.periods.some((period) => period.id === saved)
        ? saved
        : source.periods[0].id;
    currentMetric = Logic.pickMetric(source, readSetting(STORAGE_METRIC + source.id));
    if (remember) {
        writeSetting(STORAGE_SOURCE, source.id);
        try { localStorage.setItem(STORAGE_SOURCE_EXPLICIT, '1'); } catch { /* ignore */ }
    }
    syncAdsSource();
}

function renderSourceBar() {
    // Legal / Contact sit in a tucked header menu (details). They are links,
    // not swipe targets, and replaceChildren would otherwise drop them.
    const legalMenu = sourceBar.querySelector('.legal-menu');
    sourceBar.replaceChildren();
    const sites = document.createElement('div');
    sites.className = 'source-bar-sites';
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
        sites.appendChild(button);
    });
    sourceBar.appendChild(sites);
    // The いいね一覧 entry sits after the sites (pinned to the right edge by
    // CSS), so the site order is unchanged. The legal menu sits with it as a
    // quiet control on the far right.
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
    const tools = document.createElement('div');
    tools.className = 'source-bar-tools';
    tools.appendChild(bookmarkButton);
    if (legalMenu) tools.appendChild(legalMenu);
    sourceBar.appendChild(tools);
}

if (sourceBar) {
    sourceBar.addEventListener('pointerdown', (event) => {
        const menu = sourceBar.querySelector('.legal-menu');
        if (menu && menu.open && !menu.contains(event.target)) menu.removeAttribute('open');
    });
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

function setLikeButton(button, liked, video) {
    if (!button) return;
    button.classList.toggle('liked', liked);
    button.setAttribute('aria-pressed', liked ? 'true' : 'false');
    const card = button.closest && button.closest('.video-card');
    if (card && video) renderLikeCount(card, video, liked);
}

// Like or unlike the video on card `index`; `forceLike` (double tap) only adds.
function likeVideo(index, forceLike) {
    const video = videos[index];
    const card = cardAt(index);
    if (!video) return;
    const sourceId = sourceOf(video);
    const liked = Logic.isBookmarked(bookmarks, sourceId, video.id);
    if (forceLike && liked) {
        setLikeButton(card && card.querySelector('.like-btn'), true, video);
        return;
    }
    const result = Logic.toggleBookmark(bookmarks, video, sourceId, Date.now());
    bookmarks = result.list;
    persistBookmarks();
    setLikeButton(card && card.querySelector('.like-btn'), Logic.isBookmarked(bookmarks, sourceId, video.id), video);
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
    const addedSlides = [];
    const fragment = document.createDocumentFragment();
    const start = cardNodes.length;
    if (start === 0) return;
    for (let index = start; index < videos.length; index += 1) {
        const card = createVideoCard(videos[index], index);
        fragment.appendChild(card);
        cardNodes.push(card);
        added.push(card);
    }
    if (added.length === 0) return;
    videoFeed.appendChild(fragment);
    added.forEach((card) => {
        const ad = mountInfeedAfter(Number(card.dataset.index), videoFeed, card);
        if (ad) addedSlides.push(ad);
    });
    if (feedObserver) [...added, ...addedSlides].forEach((card) => feedObserver.observe(card));
    setupEventListeners(added);
    // New elements for cards in the ahead window: hand them their prefixes.
    if (preloadStartedIndex === currentVideoIndex) primeDirectPrebuffer(currentVideoIndex);
}

function clearInfeedAds() {
    try {
        videoFeed.querySelectorAll('.ad-card').forEach((card) => card.remove());
    } catch { /* the videos stay */ }
}

// One ad after every Nth video (config `every`, default 6). Mounting runs
// only after the shell is in the feed, and a thrown ad never stops paging.
function watchFeedCard(card) {
    if (feedObserver && card && card.isConnected) feedObserver.observe(card);
}

function mountInfeedAfter(index, parent = videoFeed, after = null) {
    const api = window.Ads;
    if (!api || !adsRuntime) return null;
    try {
        if (!api.adFollowsVideo(index, adsRuntime.every())) return null;
        return adsRuntime.mountInfeed(parent, after);
    } catch { return null; /* a broken ad cannot stop paging or playback */ }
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
        refreshPopunderTriggers();
    } catch { /* keep the videos */ }
}

// ExoClick popunder (trigger_method 2) only listens for this class, and only
// while that network is current and the shared 10-minute cap is open.
function refreshPopunderTriggers() {
    const on = Boolean(adsRuntime && adsRuntime.popunderTriggerEnabled && adsRuntime.popunderTriggerEnabled());
    if (!videoFeed) return;
    videoFeed.querySelectorAll('.play-pause-overlay, .video-wrapper').forEach((el) => {
        el.classList.toggle('js-popunder-trigger', on);
    });
}

function readOpenVideo() {
    const node = document.getElementById('shorts-open');
    if (!node) return null;
    try {
        const data = JSON.parse(node.textContent || '');
        if (!data || !data.source || data.id == null || !data.video || data.video.id == null) return null;
        return data;
    } catch {
        return null;
    }
}

let openVideo = readOpenVideo();

function noteVideoTap() {
    if (!adsRuntime || typeof adsRuntime.onVideoTap !== 'function') return;
    try {
        if (adsRuntime.onVideoTap()) setTimeout(refreshPopunderTriggers, 0);
    } catch { /* a blocked ad must not stop playback */ }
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
                refreshPopunderTriggers();
                if (mobileQuery.addEventListener) {
                    mobileQuery.addEventListener('change', () => {
                        try {
                            if (adsRuntime) adsRuntime.sync();
                            refreshPopunderTriggers();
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
        if (video) setLikeButton(card.querySelector('.like-btn'), Logic.isBookmarked(bookmarks, sourceOf(video), video.id), video);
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
            writeSetting(STORAGE_PERIOD + currentSource.id, period.id);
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
            writeSetting(STORAGE_METRIC + currentSource.id, currentMetric);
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
    stopAll();
    cardNodes = [];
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

    card.innerHTML = `
    <div class="video-wrapper">
      <video muted playsinline preload="none" referrerpolicy="no-referrer" ${poster ? `poster="${poster.replace(/"/g, '')}"` : ''}></video>
    </div>
    <div class="card-spinner" aria-hidden="true"></div>
    <div class="gradient-top"></div>
    <div class="gradient-bottom"></div>
    <div class="play-pause-overlay" data-index="${index}">
      <div class="play-icon" id="playIcon-${index}"><i class="fas fa-play"></i></div>
    </div>
    <div class="side-actions">
      <button class="action-btn like-btn${liked ? ' liked' : ''}" type="button" aria-pressed="${liked ? 'true' : 'false'}" aria-label="いいね">
        <div class="btn-icon"><i class="fas fa-heart"></i></div>
        <span class="like-count"></span>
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
    renderLikeCount(card, video, liked);
    const media = card.querySelector('video');
    media.addEventListener('error', () => {
        // The prefix blob of the card being watched (its ladder step
        // already succeeded) stopped decoding: carry on from the same spot
        // on the full URL instead of leaving the card blank. While the
        // ladder is still mounting, tryMode's own blob fallback handles it.
        if (prefixFailedOnScreen(card, media)) {
            continueFromPrefix(card, media);
            return;
        }
        // A failed background preload is not this card's failure: drop it
        // and keep the poster. The ladder runs normally when the card plays.
        // The card on screen is never "background": its source stays.
        if (!cardOnScreen(card) && (card._warmUrl || (card._prebuffer && card._prebuffer.blobUrl))) {
            card._warmUrl = null;
            releasePrebuffer(card);
            releaseMedia(media);
            return;
        }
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
    cardNodes = [];
    videoFeed.replaceChildren();
    videoFeed.scrollTop = 0;
    const fragment = document.createDocumentFragment();
    list.slice(0, Logic.INITIAL_CARDS).forEach((video, index) => {
        const card = createVideoCard(video, index);
        fragment.appendChild(card);
        cardNodes.push(card);
    });
    videoFeed.appendChild(fragment);
    cardNodes.forEach((card, index) => {
        mountInfeedAfter(index, videoFeed, card);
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
    return cardNodes[index] || null;
}

// 85po plays its CDN MP4 directly; its playing card is also held at the
// cap until the dwell (watchDirectCap).
function directFeedActive() {
    return Boolean(directSession) && !bookmarkMode && currentSource && currentSource.id === '85po';
}

// Ahead-card prebuffer (next Logic.PRELOAD_NEXT cards, ~10 s each) for every
// swipe feed: rankings and the いいね一覧 (list and random play) alike. Each
// card is described by its own source (sourceOf), so mixed-source likes
// get the same capped, cancellable preloads and never a full-file
// preload=auto. preloadCard is only the fallback when the session is absent.
function prebufferFeedActive() {
    return Boolean(directSession) && (bookmarkMode || Boolean(currentSource));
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

// The card the viewer is watching (its playCard attempt is the live one).
function cardOnScreen(card) {
    const index = Number(card && card.dataset && card.dataset.index);
    return Number.isInteger(index) && index === currentVideoIndex && activePlay === index;
}

// The watched card is playing its prefix blob and its ladder step has
// already succeeded (no longer loading).
function prefixFailedOnScreen(card, media) {
    if (!cardOnScreen(card) || card.classList.contains('is-loading')) return false;
    const slot = card._prebuffer;
    return Boolean(slot && slot.blobUrl && slot.url && media.getAttribute('src') === slot.blobUrl);
}

// Swap a failed prefix blob for the full URL it was cut from (CDN file or
// media-origin relay URL), at the same position, and keep playing.
function continueFromPrefix(card, media) {
    const fullUrl = card._prebuffer.url;
    const resumeAt = Number(media.currentTime) || 0;
    // A decode error does not pause the element, so this is the viewer's
    // own pause. Read before the new src (loading sets paused).
    const viewerPaused = Boolean(media.paused);
    releasePrebuffer(card);
    if (media.dataset) {
        media.dataset.prebufferBlob = '';
        media.dataset.prebufferFull = '1';
    }
    const index = Number(card.dataset && card.dataset.index);
    // Ahead fetches stop before the full URL is asked for and restart once
    // it has a frame (or failed): on a shared connection it would otherwise
    // queue behind them.
    const session = directSession;
    let hold = session && typeof session.holdForeground === 'function' && Number.isInteger(index)
        ? session.holdForeground(index)
        : null;
    const releaseHold = () => {
        if (hold && session) session.releaseForeground(hold);
        hold = null;
    };
    media.preload = 'auto';
    media.src = fullUrl;
    // The full URL can fail too (an expired CDN URL, a relay error), before
    // or after its metadata. The card must not sit on a dead source: it goes
    // back through its playback ladder from the same spot.
    // Only this play attempt: after a swipe away and back the card's new
    // ladder owns its errors.
    const token = playToken;
    const off = (type, fn) => {
        if (typeof media.removeEventListener === 'function') media.removeEventListener(type, fn);
    };
    let metadataSeen = false;
    let settled = false;
    // No metadata and no error may ever come (a stalled relay): a 'stalled'
    // before metadata, or none within 6 s, counts as a failure too.
    const METADATA_TIMEOUT_MS = 6000;
    let watchdog = null;
    const disarm = () => {
        if (watchdog != null) clearTimeout(watchdog);
        watchdog = null;
        off('stalled', stalled);
        off('loadeddata', frameArrived);
        off('canplay', frameArrived);
        off('seeked', frameArrived);
        off('playing', frameArrived);
    };
    // Metadata alone is not playback: the full URL must also deliver a frame
    // at the resume position (no seek pending) within another 6 s, or the
    // card goes back to its ladder instead of sitting at readyState 1.
    const frameReady = () => (Number(media.readyState) || 0) >= 2 && !media.seeking;
    function frameArrived() {
        if (settled || !frameReady()) return;
        disarm();
        releaseHold();
    }
    function armFrameWatch() {
        media.addEventListener('loadeddata', frameArrived);
        media.addEventListener('canplay', frameArrived);
        media.addEventListener('seeked', frameArrived);
        media.addEventListener('playing', frameArrived);
        watchdog = setTimeout(() => {
            watchdog = null;
            if (settled) return;
            if (frameReady()) {
                disarm();
                releaseHold();
            } else failed();
        }, METADATA_TIMEOUT_MS);
        if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();
    }
    const failed = () => {
        if (settled) return;
        settled = true;
        disarm();
        off('loadedmetadata', loaded);
        off('error', failed);
        if (token !== playToken || media.getAttribute('src') !== fullUrl || !cardOnScreen(card)) {
            releaseHold();
            return;
        }
        const position = Number(media.currentTime);
        // The recovery takes its own hold before this one ends, so no ahead
        // fetch slips in ahead of the retry.
        recoverFromHandoff(index, {
            resumeAt: metadataSeen && Number.isFinite(position) ? position : resumeAt,
            // After the metadata the viewer may have paused it since.
            wasPaused: metadataSeen ? Boolean(media.paused) : viewerPaused,
        }).catch(() => {});
        releaseHold();
    };
    function stalled() {
        if (metadataSeen || settled || (Number(media.readyState) || 0) >= 1) return;
        failed();
    }
    const loaded = () => {
        if (metadataSeen || settled) return;
        metadataSeen = true;
        disarm();
        off('loadedmetadata', loaded);
        if (token !== playToken || media.getAttribute('src') !== fullUrl || !cardOnScreen(card)) {
            off('error', failed);
            releaseHold();
            return;
        }
        // Every position is restored, 0 included: a manual seek back to the
        // start beats the start offset the new resource just applied.
        restorePosition(media, resumeAt);
        // Armed after the seek, always: a frame decoded at the opening
        // position says nothing about the resume position.
        armFrameWatch();
        // Resume, unless the viewer had paused it or an ad holds the screen.
        if (viewerPaused) return;
        if (preloadsHeldForAd) {
            pausedForAd = true;
            return;
        }
        media.muted = isMuted;
        const pending = media.play();
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    };
    media.addEventListener('error', failed, { once: true });
    media.addEventListener('loadedmetadata', loaded, { once: true });
    media.addEventListener('stalled', stalled);
    watchdog = setTimeout(() => {
        watchdog = null;
        if (metadataSeen || settled) return;
        if ((Number(media.readyState) || 0) >= 1) loaded();
        else failed();
    }, METADATA_TIMEOUT_MS);
    // Never keeps a Node test process alive; a number in the browser.
    if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();
}

function restorePosition(media, at) {
    const target = Number(at);
    if (!media || !Number.isFinite(target) || target < 0) return;
    if (Math.abs((Number(media.currentTime) || 0) - target) < 0.05) return;
    try { media.currentTime = target; } catch { /* not seekable yet */ }
}

// How long a recovered card's resume seek may take to show a frame at the
// resume position before that ladder step counts as failed.
const RESUME_SEEK_TIMEOUT_MS = 6000;

// Resolves true once the element has a frame at its (possibly just seeked)
// position: readyState >= 2 and no seek pending. false on an error or when
// that does not happen within timeoutMs. A frame decoded at the opening
// position while the resume seek is still running does not count.
function resumeLanded(media, timeoutMs = RESUME_SEEK_TIMEOUT_MS) {
    const landed = () => (Number(media.readyState) || 0) >= 2 && !media.seeking && !media.error;
    if (landed()) return Promise.resolve(true);
    if (typeof media.addEventListener !== 'function') return Promise.resolve(false);
    return new Promise((resolve) => {
        const events = ['seeked', 'loadeddata', 'canplay', 'playing'];
        let settled = false;
        let timer = null;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            if (timer != null) clearTimeout(timer);
            events.forEach((name) => media.removeEventListener(name, check));
            media.removeEventListener('error', fail);
            resolve(ok);
        };
        function check() {
            if (landed()) finish(true);
        }
        function fail() {
            finish(false);
        }
        events.forEach((name) => media.addEventListener(name, check));
        media.addEventListener('error', fail);
        timer = setTimeout(() => finish(landed()), timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
    });
}

function forcedModeFor(sourceId) {
    return (playbackConfig.sources && playbackConfig.sources[sourceId]) || playbackConfig.mode || 'auto';
}

// What one ahead card would fetch first: the URL of the ladder step it will
// start on (CDN for direct, the media origin for a relay step), built by the
// same helpers the player uses.
async function describeDirectCard(index, signal) {
    const video = videos[index];
    if (!video) return null;
    const sourceId = sourceOf(video);
    const forced = forcedModeFor(sourceId);
    if (forced === 'embed') return { url: '', eligible: false };
    let playback;
    try {
        playback = await preloadPlayback(video, signal);
    } catch {
        return null;
    }
    if (videos[index] !== video || !playback) return null;
    const hls = isHls(playback);
    const needsProxy = playbackNeedsProxy(playback);
    // 85po CDN files have no CORS for fetch(); warm the next 2 with a
    // hidden <video> instead, never through the media relay.
    if (Logic.directPrebufferEligible({ sourceId, playback, hls, needsProxy })) {
        const durationSec = Logic.parseClock(video.duration);
        return Logic.hiddenVideoTarget(playback, {
            durationSec,
            startSec: Logic.startPosition(Logic.startOffsetFor(playbackConfig, sourceId), durationSec),
        });
    }
    const modes = Logic.orderModes(
        modesFor(forced, hls, needsProxy),
        forced === 'auto' ? ladderMemory.get(sourceId, hls ? 'hls' : 'file') : null
    );
    const target = Logic.preloadTarget({
        mode: modes[0],
        playback,
        sourceId,
        hls,
        needsProxy,
        origin: relayOrigin(),
    });
    if (!target) return { url: '', eligible: false };
    // Safari / iOS play HLS natively and fetch every segment themselves.
    // Where hls.js also works (Media Source / ManagedMediaSource), a card
    // whose preload holds segments in memory plays through hls.js instead
    // (mountHls), so those bytes reach the player. Only a native-only
    // browser is cache-only: the playlist and the first segments the HTTP
    // cache can reuse warm it, and the first one it cannot ends the warm-up.
    const nativeHls = target.kind === 'hls' && nativeHlsPlayer() && !hlsJsAvailable();
    const durationSec = Logic.parseClock(video.duration);
    let url = target.url;
    // Playlists name their segments relative to their own absolute URL.
    if (target.kind === 'hls') {
        try {
            url = new URL(url, window.location.href).href;
        } catch {
            return { url: '', eligible: false };
        }
    }
    return {
        url,
        // A relayed file is fetched as a relay prefix (its own server pool);
        // the blob is still matched against the URL the player plays.
        fetchUrl: target.kind === 'hls' ? url : (target.fetchUrl || url),
        kind: target.kind,
        relaySlot: target.relaySlot,
        nativeHls,
        // Native-only and the CDN's segments are no-store: the relay head
        // playlist whose opening segments the native player can reuse.
        headUrl: nativeHls ? Logic.relayHeadPlaylistUrl(url, Logic.DIRECT_PREBUFFER_SECONDS) : '',
        durationSec,
        // Informational only: both an HLS warm-up and a file prefix cover
        // the first ~10 s from 0; the offset is applied on play.
        startSec: Logic.startPosition(Logic.startOffsetFor(playbackConfig, sourceId), durationSec),
        eligible: true,
    };
}

// The card whose playback has started (Logic.preloadGateOpen). Until then
// ahead cards keep what they have but fetch nothing new.
let preloadStartedIndex = -1;

// Next cards: cap each fetch at ~10 s, nearest first. The card on screen
// stays with the ladder until it has been watched for DIRECT_PREBUFFER_DWELL_MS.
function primeDirectPrebuffer(index, dwellMs = 0) {
    if (!prebufferFeedActive()) return;
    // A sync after the dwell (a yield, a connection change, new cards)
    // keeps the card on screen on its full URL.
    if (directDwellIndex === index) dwellMs = Math.max(dwellMs, Logic.DIRECT_PREBUFFER_DWELL_MS);
    const policy = Logic.preloadPolicy(browserConnection());
    const started = preloadStartedIndex === index;
    // Rendered cards count too: a prefix that finished before its card
    // existed is attached by the sync that runs once the card is added.
    const rendered = cardNodes.length || videoFeed.querySelectorAll('.video-card').length;
    const key = `${index}:${dwellMs}:${Logic.preloadPolicyKey(policy)}:${started ? 1 : 0}:${videos.length}:${rendered}`;
    if (key === directPrimeKey) return;
    directPrimeKey = key;
    const previousIndex = directSession.currentIndex();
    const decision = Logic.directPrebufferDecision({
        currentIndex: index,
        total: videos.length,
        dwellMs,
        policy,
        started,
        previousIndex,
    });
    // Mark ahead cards so stopCard/releasePrebuffer reach the session. An
    // existing mark may be the session's own slot object: never write to
    // it (its `action` decides how the session cleans it up).
    decision.actions.forEach((action) => {
        if (action.action === 'cancel' || action.index === index) return;
        const card = cardAt(action.index);
        if (!card || card._prebuffer) return;
        card._prebuffer = { pending: true };
        liveCards.add(card);
    });
    directSession.note(index);
    directSession.sync({
        decision,
        currentIndex: index,
        mediaAt: (i) => {
            const card = cardAt(i);
            return card ? card.querySelector('video') : null;
        },
        describe: (i, signal) => describeDirectCard(i, signal),
        onSlot: (i, slot) => {
            const card = cardAt(i);
            if (!card) return;
            card._prebuffer = slot || null;
            if (slot) liveCards.add(card);
        },
    }).catch(() => {});
}

let directDwellTimer = null;
// The card whose dwell (DIRECT_PREBUFFER_DWELL_MS) has passed.
let directDwellIndex = -1;
let directPrimeKey = '';

function resetDirectPrime() {
    directPrimeKey = '';
}

function armDirectDwell(index) {
    if (directDwellTimer) clearTimeout(directDwellTimer);
    directDwellTimer = null;
    if (directDwellIndex !== index) directDwellIndex = -1;
    if (!prebufferFeedActive()) return;
    directDwellTimer = setTimeout(() => {
        directDwellTimer = null;
        if (currentVideoIndex !== index) return;
        directDwellIndex = index;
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
    if (media.dataset) media.dataset.rewinding = '';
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
    card._handoffRecovery = null;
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
    liveCards.delete(card);
}

function stopAll() {
    pausedForAd = false;
    resetDirectPrime();
    // A new feed: abort every ahead fetch, revoke every blob, and drop
    // queued work for the old cards.
    preloadStartedIndex = -1;
    preloadsHeldForAd = false;
    abortAheadResolves();
    if (directSession) directSession.cancelAll();
    if (directDwellTimer) clearTimeout(directDwellTimer);
    directDwellIndex = -1;
    directDwellTimer = null;
    cancelCardFlush();
    clearSingleTap();
    playToken += 1;
    activePlay = -1;
    [...liveCards].forEach(stopCard);
}

function showPlayIcon(index, isPaused, persistent) {
    const icon = document.getElementById(`playIcon-${index}`);
    if (!icon) return;
    if (icon._hideTimer) clearTimeout(icon._hideTimer);
    icon._hideTimer = null;
    icon.querySelector('i').className = isPaused ? 'fas fa-play' : 'fas fa-pause';
    icon.classList.add('visible');
    if (!persistent) {
        icon._hideTimer = setTimeout(() => {
            icon.classList.remove('visible');
            icon._hideTimer = null;
        }, 600);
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
        clearSingleTap();
        if (commit) seekMedia(media, Logic.clampSeekTime(time, mediaTiming(media)));
        renderSeek(card, mediaTiming(media));
    };

    bar.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
        // A tap on the bar never counts toward a double-tap like.
        lastTapTime = 0;
        clearSingleTap();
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

// One event per newly active card. gtag is the inline snippet on the page;
// a missing or blocked tag is a no-op and must not affect playback.
function trackVideoView(video) {
    try {
        if (typeof gtag !== 'function' || !video) return;
        const source = String(sourceOf(video) || '').slice(0, 40);
        const videoId = video.id == null ? '' : String(video.id).slice(0, 80);
        if (!source || !videoId) return;
        gtag('event', 'video_view', { source, video_id: videoId });
    } catch { /* analytics never blocks playback */ }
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

// The resolve for an ahead-card preload. It shares a cached answer or a
// resolve the player already started, but its own request is abortable
// (signal) and is never registered as video._resolving: playCard must not
// wait on a background request that a swipe can cancel.
function preloadPlayback(video, signal) {
    if (video.playback.kind !== 'resolve') return Promise.resolve(video.playback);
    const hit = video._resolved;
    const now = Date.now();
    if (hit && now - hit.at < Logic.CLIENT_RESOLVE_TTL_MS && Logic.playbackFresh(hit.playback, now)) {
        return Promise.resolve(hit.playback);
    }
    // The player's own resolve is shared, but an abort still frees the
    // preload's queue place at once instead of waiting for that request.
    if (video._resolving) return untilAborted(video._resolving, signal);
    return fetchPlayback(video, false, signal).then((playback) => {
        if (!video._resolving && playback.kind !== 'embed') video._resolved = { playback, at: Date.now() };
        return playback;
    });
}

function abortedError() {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
}

// `promise`, or a rejection as soon as `signal` aborts (the promise itself
// keeps running for whoever else waits on it).
function untilAborted(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortedError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortedError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

async function fetchPlayback(video, fresh, signal) {
    const response = await fetch(Logic.resolveUrl(sourceOf(video), video.id, fresh), signal ? { signal } : undefined);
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

function isLikeButtonPressed(card) {
    const button = card && card.querySelector('.like-btn');
    return Boolean(button && (button.getAttribute('aria-pressed') === 'true'
        || (button.classList && button.classList.contains('liked'))));
}

function renderLikeCount(card, video, liked) {
    const el = card.querySelector('.like-count');
    if (!el) return;
    const own = liked != null ? Boolean(liked) : isLikeButtonPressed(card);
    el.textContent = Logic.formatLikeCount(Logic.combinedLikeCount(video, own));
}

// 85po and Pornhub publish the count on the watch page fetched at resolve.
function applyResolvedMetadata(card, video, playback) {
    const likes = Logic.sourceLikes(playback);
    if (likes != null) {
        video.stats = { ...video.stats, likes };
        renderLikeCount(card, video);
    }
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
    liveCards.add(card);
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
        // The ahead-preload gate (afterCurrentStarts) needs this load first,
        // then the embedded <video> itself (same-origin players only).
        if (typeof frame.addEventListener === 'function') {
            frame.addEventListener('load', () => {
                if (!frame.getAttribute('src')) return;
                frame._embedLoaded = true;
            });
        }
        wrapper.appendChild(frame);
    }
    if (frame.getAttribute('src') !== embedUrl) {
        frame._embedLoaded = false;
        frame.src = embedUrl;
    }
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

// A prefix blob is all in memory: it decodes within moments or not at all.
// Waiting longer only delays the full URL (tryMode's blob fallback).
const PREFIX_START_TIMEOUT_MS = 4000;

// `needFrames` (a prefix blob): only decodable data (HAVE_CURRENT_DATA)
// counts. Metadata alone, or a currentTime moved by the start-offset seek,
// is not playback; the step fails and the full URL takes over.
function waitUntilPlaying(media, stallMs, { timeout = 15000, needFrames = false } = {}) {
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
        const minReady = needFrames ? 2 : 1;
        const timer = setTimeout(() => finish(media.readyState >= minReady && !media.error), timeout);
        // A prefix blob that ends before the start offset (Pornhub 5 s) is
        // fully read and still has nothing at currentTime: fail now, so the
        // full URL is not held back until the timeout.
        const bufferedEnd = () => {
            const ranges = media.buffered;
            let end = 0;
            const count = ranges && Number(ranges.length) > 0 ? Number(ranges.length) : 0;
            for (let i = 0; i < count; i += 1) end = Math.max(end, Number(ranges.end(i)) || 0);
            return end;
        };
        const short = () => needFrames && Logic.prefixShort({
            readyState: media.readyState,
            networkState: media.networkState,
            currentTime: media.currentTime,
            bufferedEnd: bufferedEnd(),
        });
        // A 403 MP4 can leave the element at readyState 0 without an error
        // event; give up on it early instead of waiting out the timeout.
        const started = Date.now();
        const stall = setInterval(() => {
            if (short() || Logic.mediaStalled({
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
            if (media.readyState >= 2 || (!needFrames && media.currentTime > 0)) {
                finish(true);
                return;
            }
            if (short()) finish(false);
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
            if (needFrames) {
                media.removeEventListener('seeked', ok);
                media.removeEventListener('suspend', ok);
            }
            resolve(success);
        }
        media.addEventListener('timeupdate', ok);
        media.addEventListener('loadeddata', ok);
        media.addEventListener('error', bad);
        if (needFrames) {
            media.addEventListener('seeked', ok);
            media.addEventListener('suspend', ok);
        }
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
    const started = waitUntilPlaying(media, stallMs, warmSrc
        ? { timeout: PREFIX_START_TIMEOUT_MS, needFrames: true }
        : undefined);
    const playPromise = media.play();
    if (playPromise) playPromise.catch((err) => {
        if (err && err.name === 'NotAllowedError') showPlayIcon(index, true, true);
    });
    return started;
}

function useNativeHls(media) {
    const ua = navigator.userAgent;
    const safari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Android/i.test(ua);
    const ios = /iPhone|iPad|iPod/i.test(ua);
    if (!(safari || ios)) return false;
    return !!media.canPlayType('application/vnd.apple.mpegurl');
}

// Whether this browser plays HLS with its native player (decided once). The
// native player has no fragment loader to hand held segments to.
let nativeHlsCached = null;
function nativeHlsPlayer() {
    if (nativeHlsCached == null) {
        try {
            nativeHlsCached = useNativeHls(document.createElement('video'));
        } catch {
            nativeHlsCached = false;
        }
    }
    return nativeHlsCached;
}

// hls.js with a fragment loader to hand held segments to. On Safari this is
// true where Media Source (or iOS 17.1+ ManagedMediaSource) exists.
function hlsJsAvailable() {
    try {
        return Boolean(window.Hls && window.Hls.isSupported()
            && window.Hls.DefaultConfig && window.Hls.DefaultConfig.loader);
    } catch {
        return false;
    }
}

// The card's preload holds HLS segments in memory (responses the HTTP cache
// cannot hand back), waiting for hls.js's fragment loader.
function cardHoldsHlsSegments(card) {
    const slot = card && card._prebuffer;
    return Boolean(slot && slot.kind === 'hls' && slot.held && slot.held.size > 0);
}

// How long Safari's own player gets to deliver metadata after the switch.
const NATIVE_HLS_FALLBACK_TIMEOUT_MS = (typeof DirectPrebuffer !== 'undefined' && DirectPrebuffer.HANDOFF_TIMEOUT_MS) || 6000;

// Safari played a card through hls.js only because its preload held
// segments (mountHls), and hls.js hit a fatal error after the first frame.
// Safari's own player can play the same URL: switch to it at the same
// position (paused stays paused). If that fails too, the card goes back
// through its ladder from there (recoverFromHandoff).
function fallBackToNativeHls(card, index, url, hls, token) {
    if (card._hls !== hls) return;
    const media = card.querySelector('video');
    const resumeAt = media ? Number(media.currentTime) || 0 : 0;
    const wasPaused = media ? Boolean(media.paused) : false;
    hls.destroy();
    card._hls = null;
    releasePrebuffer(card);
    if (!media || token !== playToken || !cardOnScreen(card)) return;
    if (media.dataset) media.dataset.prebufferFull = '1';
    // Ahead fetches stop before Safari's player asks for the playlist and
    // restart once the resume position has a frame (or the switch failed):
    // on a shared connection the playlist would otherwise queue behind them.
    const session = directSession;
    let hold = session && typeof session.holdForeground === 'function' && Number.isInteger(index)
        ? session.holdForeground(index)
        : null;
    const releaseHold = () => {
        if (hold && session) session.releaseForeground(hold);
        hold = null;
    };
    media.preload = 'auto';
    media.src = url;
    // Neither loadedmetadata nor error may ever come (a stalled relay or
    // CDN): a 'stalled' with no metadata yet, or no metadata within the
    // handoff timeout, counts as a failure too, so the card never sits
    // paused at readyState 0.
    let timer = null;
    const off = () => {
        media.removeEventListener('loadedmetadata', loaded);
        media.removeEventListener('error', failed);
        media.removeEventListener('stalled', stalledBeforeMetadata);
        if (timer != null) clearTimeout(timer);
        timer = null;
    };
    const stillHere = () => token === playToken && !card._hls
        && media.getAttribute('src') === url && cardOnScreen(card);
    function stalledBeforeMetadata() {
        if ((Number(media.readyState) || 0) >= 1) return;
        failed();
    }
    function loaded() {
        off();
        if (!stillHere()) {
            releaseHold();
            return;
        }
        restorePosition(media, resumeAt);
        if (!wasPaused) {
            if (preloadsHeldForAd) {
                pausedForAd = true;
            } else {
                media.muted = isMuted;
                const pending = media.play();
                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            }
        }
        // Metadata is not enough: the resume seek must land too. An error or
        // a seek that never lands sends the card back through its ladder
        // instead of leaving it at readyState 1 for good.
        resumeLanded(media).then((ok) => {
            if (!ok && stillHere()) recoverFromHandoff(index, { resumeAt, wasPaused }).catch(() => {});
            releaseHold();
        }, () => releaseHold());
    }
    // The recovery takes its own hold before this one ends.
    function failed() {
        off();
        if (stillHere()) recoverFromHandoff(index, { resumeAt, wasPaused }).catch(() => {});
        releaseHold();
    }
    media.addEventListener('loadedmetadata', loaded);
    media.addEventListener('error', failed);
    media.addEventListener('stalled', stalledBeforeMetadata);
    timer = setTimeout(() => {
        timer = null;
        // Metadata is there but its event was missed: carry on.
        if ((Number(media.readyState) || 0) >= 1) loaded();
        else failed();
    }, NATIVE_HLS_FALLBACK_TIMEOUT_MS);
}

// The relay head playlist a native-only card's preload warmed for `url`
// (DirectPrebuffer fillHls, slot.playUrl), or ''.
function warmedHeadPlaylist(card, url) {
    const slot = card && card._prebuffer;
    if (!slot || slot.kind !== 'hls' || !slot.warmed || !slot.playUrl || !slot.url) return '';
    try {
        const base = window.location.href;
        return new URL(slot.url, base).href === new URL(url, base).href ? slot.playUrl : '';
    } catch {
        return '';
    }
}

// The native player plays the warmed head playlist (its opening segments
// come from the HTTP cache). If that does not start, the step tries the
// plain playlist once before it counts as failed.
function mountNativeHead(card, index, url, headUrl, stallMs) {
    const token = playToken;
    return mountFile(card, index, headUrl, stallMs).then((ok) => {
        if (ok || token !== playToken || !cardOnScreen(card)) return ok;
        clearMedia(card);
        return mountFile(card, index, url, stallMs);
    });
}

function mountHls(card, index, url, stallMs) {
    const media = card.querySelector('video');
    media.style.display = '';
    prepareVideo(media);
    // Safari normally plays HLS natively. A card whose preload holds
    // segments in memory plays through hls.js when it can, so those bytes
    // are used instead of being downloaded again by the native player.
    const nativeCapable = useNativeHls(media);
    if (nativeCapable && !(hlsJsAvailable() && cardHoldsHlsSegments(card))) {
        const headUrl = warmedHeadPlaylist(card, url);
        // Nothing held for this card can be used by the native player: free it.
        releasePrebuffer(card);
        if (headUrl) return mountNativeHead(card, index, url, headUrl, stallMs);
        return mountFile(card, index, url, stallMs);
    }
    const token = playToken;
    if (!window.Hls || !window.Hls.isSupported()) return Promise.resolve(false);
    if (card._hls) {
        card._hls.destroy();
        card._hls = null;
    }
    const hlsConfig = {
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 8,
        maxMaxBufferLength: 14,
        maxBufferSize: 8 * 1000 * 1000,
    };
    // Opening segments an ahead preload kept in memory (the CDN marked them
    // no-store, so the HTTP cache would not have them) are served from there.
    if (directSession && window.Hls.DefaultConfig && window.Hls.DefaultConfig.loader) {
        hlsConfig.fLoader = DirectPrebuffer.cachedLoaderClass(
            window.Hls.DefaultConfig.loader,
            (segmentUrl, range) => directSession.takeSegment(segmentUrl, range)
        );
    }
    const hls = new window.Hls(hlsConfig);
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
            if (!data || !data.fatal) return;
            // Before the first frame mountHlsStep retries natively; after
            // it, a Safari card switches to the native player here.
            if (!settled) finish(false);
            else if (nativeCapable) fallBackToNativeHls(card, index, url, hls, token);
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

function clearMedia(card, keepPrebuffer) {
    card._warmUrl = null;
    if (!keepPrebuffer) releasePrebuffer(card);
    if (card._hls) {
        card._hls.destroy();
        card._hls = null;
    }
    releaseMedia(card.querySelector('video'));
}

// The element was preloaded with exactly the URL this step is about to play.
// A prebuffered blob counts for the step whose URL it was cut from (the CDN
// file for direct, the media-origin relay URL for proxy).
function holdsWarmMedia(card, mode, playback) {
    if ((mode !== 'direct' && mode !== 'proxy') || !playback || isHls(playback)) return false;
    const media = card.querySelector('video');
    if (!media || media.error) return false;
    const video = videos[Number(card.dataset.index)];
    const playUrl = mode === 'proxy' ? mediaProxy(video ? sourceOf(video) : '', playback.url) : playback.url;
    if (card._prebuffer && card._prebuffer.url === playUrl
        && Logic.warmDirectSrc(card._prebuffer, media.getAttribute('src'))) return true;
    if (mode !== 'direct' || !card._warmUrl) return false;
    return card._warmUrl === playback.url && media.getAttribute('src') === playback.url;
}

// An HLS step about to mount hls.js on a card whose preload kept segments
// in memory (no-store responses). The session slot must outlive the
// element reset: hls.js takes those segments through its fragment loader
// (directSession.takeSegment), and releasing the slot first would discard
// them and fetch them again. The slot is released when the card is left.
function holdsHlsPrefix(card, mode, playback) {
    if (mode !== 'direct' && mode !== 'playlist-proxy' && mode !== 'proxy') return false;
    if (!playback || !isHls(playback)) return false;
    const slot = card && card._prebuffer;
    if (!slot || slot.kind !== 'hls') return false;
    // A native-only player (no hls.js) cannot take held segments; it keeps
    // only a warmed relay head playlist (slot.playUrl), which it plays.
    // Safari with hls.js support mounts hls.js for held segments (mountHls).
    if (nativeHlsPlayer() && !hlsJsAvailable()) return Boolean(slot.playUrl);
    return Boolean(slot.held && slot.held.size > 0);
}

// An HLS step. On Safari a card holding preloaded segments plays through
// hls.js (mountHls); if hls.js fails there, the same URL is tried once more
// in Safari's native player before the step counts as failed, so a held
// prefix never breaks a stream the native player can play. Decided before
// mounting: hls.js takes the held segments while it runs.
async function mountHlsStep(card, index, url, stallMs, stillCurrent) {
    const media = card.querySelector('video');
    const viaPrefix = Boolean(media) && useNativeHls(media) && hlsJsAvailable() && cardHoldsHlsSegments(card);
    const played = await mountHls(card, index, url, stallMs);
    if (played || !viaPrefix || !stillCurrent()) return played;
    // Releases the slot, so mountHls now takes the native path.
    clearMedia(card);
    return mountHls(card, index, url, stallMs);
}

async function tryMode(mode, playback, card, index, isCurrent) {
    // A swipe during a step makes this attempt stale: it must not start a
    // second request (the full file) on a card that is now offscreen.
    const stillCurrent = typeof isCurrent === 'function' ? isCurrent : () => true;
    // Keep what the preload buffered; anything else starts clean.
    if (holdsWarmMedia(card, mode, playback)) card._warmUrl = null;
    else clearMedia(card, holdsHlsPrefix(card, mode, playback));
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
        const fromBlob = !hls && playsPrefixBlob(card, playback.url);
        played = hls ? await mountHlsStep(card, index, playback.url, stallMs, stillCurrent) : await mountFile(card, index, playback.url, stallMs);
        // A truncated faststart blob can fail to decode. Drop it and play
        // the full URL on the same direct step so a bad prefix does not
        // fall through to the relay. Decided before mounting: the element's
        // error handler may already have released the slot.
        if (!played && fromBlob) {
            if (!stillCurrent()) return false;
            clearMedia(card);
            played = await mountFile(card, index, playback.url, stallMs);
        }
    } else if (mode === 'playlist-proxy' && hls) {
        played = await mountHlsStep(card, index, playlistProxy(sourceId, playback.url), stallMs, stillCurrent);
    } else if (mode === 'proxy') {
        const proxied = mediaProxy(sourceId, playback.url);
        const fromBlob = !hls && playsPrefixBlob(card, proxied);
        played = hls ? await mountHlsStep(card, index, proxied, stallMs, stillCurrent) : await mountFile(card, index, proxied, stallMs);
        // Same as direct: a prefix blob that does not decode falls back to
        // the full relay URL on this step.
        if (!played && fromBlob) {
            if (!stillCurrent()) return false;
            clearMedia(card);
            played = await mountFile(card, index, proxied, stallMs);
        }
    }
    return played;
}

// mountFile(card, ..., url) is about to play the prefix blob cut from `url`.
function playsPrefixBlob(card, url) {
    const media = card.querySelector('video');
    return Boolean(media && card._prebuffer && card._prebuffer.url === url
        && Logic.warmDirectSrc(card._prebuffer, media.getAttribute('src')));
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
    liveCards.add(card);
    if (index >= 1 && cardFlushTimer) flushCards();
    syncPlay = true;
    activePlay = index;
    const token = ++playToken;
    const leftIndex = currentVideoIndex;
    currentVideoIndex = index;
    trackVideoView(video);
    const playStartedAt = performance.now();
    const timingKind = firstPlayDone ? 'swipe' : 'startup';
    card._warmEmbed = false;
    // Ahead cards hold (no new fetches) until this card has started.
    preloadStartedIndex = -1;
    if (leftIndex !== index) directDwellIndex = -1;
    preloadsHeldForAd = false;
    // いいね一覧 ahead resolves belong to the card just left.
    abortAheadResolves();
    primeDirectPrebuffer(index);
    try {
        // The card just left is never kept as an ahead preload, even when a
        // backward swipe puts it in the window: it holds the full file (and
        // maybe an hls.js loader). It gets a fresh ~10 s prefix later.
        if (leftIndex !== index) stopCard(cardAt(leftIndex));
        [...liveCards].forEach((other) => {
            const otherIndex = Number(other.dataset.index);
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
    applyResolvedMetadata(card, video, playback);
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
        let ok = await tryMode(mode, playback, card, index, current);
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
            applyResolvedMetadata(card, video, playback);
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
            afterCurrentStarts(card, index, () => preloadAhead(index));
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

// The prefix-to-full-URL handoff (DirectPrebuffer, after the 3 s dwell)
// failed before the full file's metadata arrived. The card on screen goes
// back through its ladder (direct -> playlist-proxy -> proxy -> embed) from
// the same position, with one fresh resolve if every step fails, and is
// skipped like any unplayable card at the end. No pre-roll: it already ran.
// While an in-feed ad holds the screen nothing of this card may mount
// behind it (above all not an embed iframe, which cannot be paused): the
// recovery waits on the card and runs when the viewer scrolls back to it
// (resumeHandoffRecovery, from reopenPreloads).
function deferHandoffRecovery(card, state) {
    // The failed (or half-mounted) source must not keep loading meanwhile.
    clearMedia(card);
    card._handoffRecovery = { resumeAt: state.resumeAt, wasPaused: state.wasPaused, token: playToken };
    if (!state.wasPaused) pausedForAd = true;
}

function resumeHandoffRecovery(index) {
    const card = cardAt(index);
    const pending = card && card._handoffRecovery;
    if (!pending) return false;
    card._handoffRecovery = null;
    if (pending.token !== playToken || index !== currentVideoIndex || activePlay !== index) return false;
    recoverFromHandoff(index, pending).catch(() => {});
    return true;
}

async function recoverFromHandoff(index, { resumeAt = 0, wasPaused = false } = {}) {
    const card = cardAt(index);
    const video = videos[index];
    if (!card || !video || !cardOnScreen(card)) return;
    card._prebuffer = null;
    card._handoffRecovery = null;
    if (preloadsHeldForAd) {
        deferHandoffRecovery(card, { resumeAt, wasPaused });
        return;
    }
    // The retry owns the network like the handoff it replaces: ahead fetches
    // stop before its first request (taken synchronously, before any await,
    // so the caller's own hold can end after this call without letting them
    // restart) and resume once the ladder is done, whatever the outcome.
    const session = typeof directSession === 'undefined' ? null : directSession;
    const hold = session && typeof session.holdForeground === 'function' && Number.isInteger(index)
        ? session.holdForeground(index)
        : null;
    try {
        await runHandoffLadder(card, video, index, resumeAt, wasPaused);
    } finally {
        if (hold) session.releaseForeground(hold);
    }
}

async function runHandoffLadder(card, video, index, resumeAt, wasPaused) {
    const sourceId = sourceOf(video);
    const attempt = { token: playToken, index, sourceId };
    const current = () => Logic.playbackCurrent(attempt, playbackState()) && activePlay === index;
    const forced = forcedModeFor(sourceId);
    setCardLoading(card, true);
    let steps = 0;
    for (let round = 0; round < 2 && steps < MAX_LADDER_STEPS; round += 1) {
        let playback = video.playback;
        try {
            playback = await resolvePlayback(video, round > 0);
        } catch (err) {
            if (!current()) return;
            if (err && err.unavailable) break;
        }
        if (!current()) return;
        const hls = isHls(playback);
        const modes = Logic.orderModes(
            modesFor(forced, hls, playbackNeedsProxy(playback)),
            forced === 'auto' ? ladderMemory.get(sourceId, hls ? 'hls' : 'file') : null
        );
        for (const mode of modes) {
            if (steps >= MAX_LADDER_STEPS) break;
            steps += 1;
            if (!current()) return;
            // An ad came on screen during the previous step: stop here and
            // finish when the viewer is back on this card.
            if (preloadsHeldForAd) {
                deferHandoffRecovery(card, { resumeAt, wasPaused });
                return;
            }
            const ok = await tryMode(mode, playback, card, index, current);
            if (!current()) return;
            if (ok) {
                const media = card.querySelector('video');
                // The embed loaded while an ad took the screen: unload it
                // the same way an ad does for an embed already playing.
                if (mode === 'embed' && preloadsHeldForAd) suspendPlaybackForAd();
                if (mode !== 'embed' && media) {
                    // Past the dwell: this card keeps buffering the full file.
                    if (media.dataset) media.dataset.prebufferFull = '1';
                    // 0 included: a manual seek to the start stays there.
                    restorePosition(media, resumeAt);
                    if (wasPaused || preloadsHeldForAd) {
                        if (!media.paused) media.pause();
                        if (!wasPaused) pausedForAd = true;
                        showPlayIcon(index, true, false);
                    }
                    // The step showed a frame at its opening position; the
                    // resume seek must land too, or the card would sit at
                    // readyState 1 for good. A seek that never lands fails
                    // this step and the ladder moves on.
                    const landed = await resumeLanded(media);
                    if (!current()) return;
                    if (!landed) {
                        clearMedia(card);
                        continue;
                    }
                }
                setCardLoading(card, false);
                return;
            }
            clearMedia(card);
        }
    }
    if (!current()) return;
    // Do not skip ahead underneath an ad either.
    if (preloadsHeldForAd) {
        deferHandoffRecovery(card, { resumeAt, wasPaused });
        return;
    }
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
    if (prebufferFeedActive() && card && card._prebuffer && cardIndex !== currentIndex) {
        const decision = Logic.directPrebufferDecision({
            currentIndex,
            total: videos.length,
            dwellMs: 0,
            policy: Logic.preloadPolicy(browserConnection()),
        });
        if (decision.actions.some((action) => action.index === cardIndex && action.action !== 'cancel')) return true;
    }
    return Logic.keepWarm(cardIndex, currentIndex) && Boolean(card._warmUrl || card._warmEmbed);
}

const EMBED_GATE_POLL_MS = 500;

// The embedded player's <video>, when the iframe is same-origin (the
// /embed/pornhub page); null for a cross-origin player or no video yet.
function embedMediaState(frame) {
    try {
        const doc = frame && frame.contentDocument;
        const player = doc && (doc.getElementById('player') || doc.querySelector('video'));
        if (!player) return null;
        return {
            paused: player.paused,
            seeking: Boolean(player.seeking),
            readyState: player.readyState,
            bufferedAhead: Logic.bufferedAheadSeconds(player.buffered, player.currentTime),
        };
    } catch {
        return null;
    }
}

// Ahead preloads start only once the card on screen is playing (or holds
// enough buffer), so they never compete with its first bytes.
function afterCurrentStarts(card, index, run) {
    const media = card.querySelector('video');
    const frameOf = () => card.querySelector('iframe.embed-player');
    const open = () => {
        const frame = frameOf();
        return Logic.preloadGateOpen({
            embedded: Boolean(frame),
            // Set by mountEmbed once the iframe's document has loaded
            // (cleared while an ad holds the iframe, see suspendPlaybackForAd).
            embedLoaded: Boolean(frame && frame._embedLoaded),
            // A cross-origin player gives null here and the gate stays shut.
            embedMedia: frame && frame._embedLoaded ? embedMediaState(frame) : null,
            paused: !media || media.paused,
            seeking: Boolean(media && media.seeking),
            readyState: media ? media.readyState : 0,
            bufferedAhead: media ? Logic.bufferedAheadSeconds(media.buffered, media.currentTime) : 0,
        });
    };
    // true: done (ran, or this card is no longer the one playing).
    const attempt = () => {
        if (currentVideoIndex !== index || activePlay !== index) return true;
        // A feed replaced under the same index leaves this card detached:
        // its poll must stop, not run beside the new card's.
        if (cardAt(index) !== card) return true;
        if (preloadsHeldForAd || !open()) return false;
        preloadStartedIndex = index;
        run();
        yieldPreloadsWhenNeeded(card, index, run);
        return true;
    };
    if (attempt()) return;
    const frame = frameOf();
    const events = ['playing', 'timeupdate', 'progress', 'canplay', 'canplaythrough', 'seeked'];
    // The embedded player's events do not reach this page: poll it.
    let poll = null;
    const check = () => {
        if (!attempt()) return;
        if (media) events.forEach((name) => media.removeEventListener(name, check));
        if (frame && typeof frame.removeEventListener === 'function') frame.removeEventListener('load', check);
        if (poll) clearInterval(poll);
        poll = null;
    };
    if (frame && typeof frame.addEventListener === 'function') frame.addEventListener('load', check);
    if (frame) poll = setInterval(check, EMBED_GATE_POLL_MS);
    if (media) events.forEach((name) => media.addEventListener(name, check));
}

// Network Information: Save-Data / 2g / 3g reduce the ahead preloads.
// A change re-plans the window (and cancels what no longer fits).
function watchConnection() {
    const connection = browserConnection();
    if (!connection || typeof connection.addEventListener !== 'function') return;
    connection.addEventListener('change', () => {
        if (!Logic.embedPreloadAllowed(Logic.preloadPolicy(browserConnection()))) {
            // Save-Data / 2g: stop ahead resolves that would still mount
            // something, and release whole-element preloads already made.
            abortAheadResolves();
            dropWarmEmbeds();
            dropWarmMedia();
        }
        resetDirectPrime();
        primeDirectPrebuffer(currentVideoIndex);
    });
}

// Resolves started by preloadCard (the いいね一覧 ahead cards). Each has its
// own AbortController and is never shared with the player (video._resolving),
// so a swipe, an ad, a feed switch or a connection change can drop them.
const aheadResolves = new Set();

// The gate opened, but the card on screen can need the network again: a
// seek to an unbuffered spot, or a rebuffer (Logic.preloadMustYield). Ahead
// fetches would share the connection with its requests, so they yield:
// running prefix fetches, lookups and いいね一覧 resolves are aborted
// (finished prefixes stay), the gate closes, and it opens again through
// afterCurrentStarts once the card plays. The card's own prefix-to-full
// handoff is re-issued by the same sync (primeDirectPrebuffer remembers
// the dwell), so yielding never strands it on its prefix.
// An embed card (the same-origin /embed/pornhub page) plays in the iframe's
// own <video>; the card's outer <video> is hidden and never seeks, so the
// iframe's player is the one watched (re-found when the iframe reloads).
function yieldPreloadsWhenNeeded(card, index, run) {
    if (typeof card._yieldOff === 'function') card._yieldOff();
    const frame = card.querySelector('iframe.embed-player');
    const outer = frame ? null : card.querySelector('video');
    const playerOf = () => {
        if (!frame) return outer;
        try {
            const doc = frame.contentDocument;
            return (doc && (doc.getElementById('player') || doc.querySelector('video'))) || null;
        } catch {
            return null;
        }
    };
    const events = ['seeking', 'waiting', 'stalled'];
    let media = null;
    const listen = (next) => {
        const element = next && typeof next.addEventListener === 'function' ? next : null;
        if (element === media) return;
        if (media) events.forEach((name) => media.removeEventListener(name, check));
        media = element;
        if (media) events.forEach((name) => media.addEventListener(name, check));
    };
    const onFrameLoad = () => {
        listen(playerOf());
        check();
    };
    const off = () => {
        listen(null);
        if (frame && typeof frame.removeEventListener === 'function') frame.removeEventListener('load', onFrameLoad);
        if (card._yieldOff === off) card._yieldOff = null;
    };
    function check() {
        if (currentVideoIndex !== index || activePlay !== index || cardAt(index) !== card
            || preloadStartedIndex !== index) {
            off();
            return;
        }
        if (!media) return;
        if (!Logic.preloadMustYield({
            paused: media.paused,
            seeking: Boolean(media.seeking),
            readyState: media.readyState,
            bufferedAhead: Logic.bufferedAheadSeconds(media.buffered, media.currentTime),
        })) return;
        off();
        preloadStartedIndex = -1;
        abortAheadResolves();
        if (directSession) directSession.cancelPending();
        resetDirectPrime();
        // started=false: ahead cards hold, the card on screen keeps its step.
        primeDirectPrebuffer(index);
        afterCurrentStarts(card, index, run);
    }
    card._yieldOff = off;
    listen(playerOf());
    if (frame && typeof frame.addEventListener === 'function') frame.addEventListener('load', onFrameLoad);
}

function abortAheadResolves() {
    for (const controller of aheadResolves) controller.abort();
    aheadResolves.clear();
}

// Save-Data / 2g: a whole-file element preload (preload=auto/metadata on
// the full URL) ahead of the current card is released.
function dropWarmMedia() {
    videoFeed.querySelectorAll('.video-card').forEach((card, cardIndex) => {
        if (cardIndex === currentVideoIndex || !card._warmUrl) return;
        card._warmUrl = null;
        const media = card.querySelector('video');
        if (media) {
            releaseMedia(media);
            media.preload = 'none';
        }
    });
}

// Save-Data / 2g: an autoplaying iframe mounted ahead is taken down.
function dropWarmEmbeds() {
    videoFeed.querySelectorAll('.video-card').forEach((card, cardIndex) => {
        if (cardIndex === currentVideoIndex || !card._warmEmbed) return;
        card._warmEmbed = false;
        const frame = card.querySelector('iframe.embed-player');
        if (frame) frame.remove();
        card.classList.remove('embed-shield', 'embed-interactive');
        const exit = card.querySelector('.embed-exit');
        if (exit) exit.remove();
        const hint = card.querySelector('.embed-hint');
        if (hint) hint.remove();
        const media = card.querySelector('video');
        if (media) media.style.display = '';
        const seek = card.querySelector('.video-seek');
        if (seek) seek.style.display = '';
    });
}

// While a video plays. Ranking feeds: the next Logic.PRELOAD_NEXT cards get
// ~10 s each through the prebuffer session (preload=auto would download
// whole files). No iframe is mounted ahead there: an embed player cannot be
// held to ~10 s and would run outside the byte budget and the limiter.
// The いいね一覧: resolve the next two, buffer the next one and fetch
// metadata for the one after. Media that needs the full relay is resolved
// only, because a viewer has few relay slots and the playing video holds one.
function preloadAhead(index) {
    if (prebufferFeedActive()) {
        primeDirectPrebuffer(index);
        return;
    }
    // The いいね一覧 preloads whole elements: nothing on Save-Data or 2g.
    if (!Logic.embedPreloadAllowed(Logic.preloadPolicy(browserConnection()))) return;
    for (let offset = 1; offset <= Logic.PRELOAD_AHEAD; offset += 1) preloadCard(index, offset);
}

function preloadCard(index, offset) {
    const target = index + offset;
    const video = videos[target];
    const card = cardAt(target);
    if (!video || !card) return;
    liveCards.add(card);
    const sourceId = sourceOf(video);
    const forced = (playbackConfig.sources && playbackConfig.sources[sourceId]) || playbackConfig.mode || 'auto';
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) aheadResolves.add(controller);
    const signal = controller ? controller.signal : undefined;
    preloadPlayback(video, signal).then((playback) => {
        if (signal && signal.aborted) return;
        if (videos[target] !== video || cardAt(target) !== card) return;
        if (currentVideoIndex !== index || activePlay !== index) return;
        if (!bookmarkMode && (!currentSource || currentSource.id !== sourceId)) return;
        if (!playback) return;
        // The connection may have changed while this resolved.
        if (!Logic.embedPreloadAllowed(Logic.preloadPolicy(browserConnection()))) return;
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
        liveCards.add(card);
        media.src = playback.url;
    }).catch(() => { /* the ladder resolves again when the card plays */ })
        .finally(() => {
            if (controller) aheadResolves.delete(controller);
            const media = card.querySelector('video');
            if (!card._warmUrl && !card._warmEmbed && !card._prebuffer && !card._hls
                && !(media && (media.getAttribute('src') || media.currentSrc))
                && activePlay !== target) liveCards.delete(card);
        });
}

// An in-feed ad took the screen: nothing ahead may keep fetching. Open
// prefix fetches and resolves are aborted (finished prefixes stay), and
// the gate closes so no new ones start until the video plays again.
let preloadsHeldForAd = false;

function holdPreloadsForAd() {
    preloadsHeldForAd = true;
    preloadStartedIndex = -1;
    abortAheadResolves();
    resetDirectPrime();
    if (directSession) directSession.cancelPending();
}

// Back on the video after an ad: preloads start again once it plays.
function reopenPreloads(index) {
    preloadsHeldForAd = false;
    // A handoff recovery that waited behind the ad runs now.
    resumeHandoffRecovery(index);
    if (index !== currentVideoIndex || activePlay !== index || preloadStartedIndex === index) return;
    const card = cardAt(index);
    if (card) afterCurrentStarts(card, index, () => preloadAhead(index));
}

let feedObserver = null;
// Set when the on-screen video was playing and an ad slide took its place.
// Scrolling back to that same video resumes it; a manual pause does not.
let pausedForAd = false;

function suspendPlaybackForAd() {
    holdPreloadsForAd();
    const card = cardAt(currentVideoIndex);
    if (!card) return;
    const frame = card.querySelector('iframe.embed-player');
    if (frame && frame.getAttribute('src')) {
        frame.dataset.adHeld = frame.getAttribute('src');
        // The player is gone until the iframe loads again: the ahead
        // gate must not reuse the old load.
        frame._embedLoaded = false;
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
        frame._embedLoaded = false;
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
                reopenPreloads(index);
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
    let down = null;
    overlay.addEventListener('pointerdown', (event) => {
        if (!overlay.closest('.embed-shield')) return;
        down = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    });
    overlay.addEventListener('pointerup', (event) => {
        const start = down;
        if (!start || event.pointerId !== start.pointerId) return;
        down = null;
        if (!overlay.closest('.embed-shield') || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 10) return;
        const card = overlay.closest('.video-card');
        if (!card) return;
        card.classList.add('embed-interactive');
        noteVideoTap();
    });
    overlay.addEventListener('pointercancel', () => {
        down = null;
    });
}

// `cards`: only these (cards appended by the infinite scroll); default all.
function setupEventListeners(cards) {
    const scope = cards || [...videoFeed.querySelectorAll('.video-card')];
    const all = (selector) => scope.flatMap((card) => [...card.querySelectorAll(selector)]);
    const indexOf = (node) => Number(node.closest('.video-card').dataset.index);
    all('.play-pause-overlay').forEach((overlay) => {
        bindEmbedShield(overlay);
        overlay.addEventListener('pointerdown', (event) => {
            if (event.isPrimary === false) return;
            overlay._tapX = event.clientX;
            overlay._tapY = event.clientY;
            overlay._tapMoved = false;
        });
        overlay.addEventListener('pointermove', (event) => {
            if (overlay._tapX == null) return;
            if (Math.abs(event.clientX - overlay._tapX) > 12 || Math.abs(event.clientY - overlay._tapY) > 12) {
                overlay._tapMoved = true;
            }
        });
        overlay.addEventListener('click', (event) => {
            const card = overlay.closest('.video-card');
            const swiped = overlay._tapMoved === true;
            overlay._tapMoved = false;
            if (card && card.classList.contains('embed-shield')) return;
            if (swiped) {
                lastTapTime = 0;
                clearSingleTap();
                return;
            }
            if (!swiped) noteVideoTap();
            const now = Date.now();
            const index = Number(overlay.dataset.index);
            if (lastTapTime && now - lastTapTime < DOUBLE_TAP_MS) {
                lastTapTime = 0;
                clearSingleTap();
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
            clearSingleTap();
            singleTapTimer = setTimeout(() => {
                singleTapTimer = null;
                if (lastTapTime === now) {
                    lastTapTime = 0;
                    clearSingleTap();
                }
                togglePlayPause(index);
            }, DOUBLE_TAP_MS);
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
            const url = video && video.id != null
                ? `${location.origin}/v/${encodeURIComponent(sourceOf(video))}/${encodeURIComponent(video.id)}`
                : location.href;
            if (navigator.share) {
                try { await navigator.share({ title: sourceInfo(sourceOf(video)).name, url }); } catch { /* dismissed */ }
            } else {
                let copied = false;
                try {
                    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('Clipboard unavailable');
                    await navigator.clipboard.writeText(url);
                    copied = true;
                } catch {
                    const textarea = document.createElement('textarea');
                    textarea.value = url;
                    textarea.setAttribute('readonly', '');
                    textarea.style.position = 'fixed';
                    textarea.style.opacity = '0';
                    document.body.appendChild(textarea);
                    textarea.select();
                    try { copied = Boolean(document.execCommand('copy')); } catch { /* clipboard unavailable */ }
                    textarea.remove();
                }
                if (copied) {
                    const label = button.querySelector('.btn-label');
                    label.textContent = 'コピー済';
                    setTimeout(() => { label.textContent = '共有'; }, 1500);
                }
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
    refreshPopunderTriggers();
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
        if (openVideo && openVideo.source === source.id) {
            const lead = { ...openVideo.video, _sourceId: source.id };
            videos = [lead, ...videos.filter((item) => String(item.id) !== String(lead.id))];
            openVideo = null;
        }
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
    clearSingleTap();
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

function handleFeedScrollEnd() {
    if (cardNodes.length === 0) return;
    const slides = feedSlides();
    if (slides.length === 0) return;
    const landed = slides[visibleSlideIndex(slides)];
    if (!landed || landed.classList.contains('ad-card') || !landed.classList.contains('video-card')) return;
    const landedIndex = Number(landed.dataset.index);
    if (!Number.isInteger(landedIndex) || landedIndex < 0 || landedIndex >= cardNodes.length || landedIndex === activePlay) return;
    playCard(landedIndex);
    maybeLoadMore(landedIndex);
}

videoFeed.addEventListener('scrollend', handleFeedScrollEnd);
if (!('onscrollend' in videoFeed)) {
    let scrollEndTimer = null;
    videoFeed.addEventListener('scroll', () => {
        if (scrollEndTimer) clearTimeout(scrollEndTimer);
        scrollEndTimer = setTimeout(() => {
            scrollEndTimer = null;
            handleFeedScrollEnd();
        }, 140);
    }, { passive: true });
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
    if (event.metaKey || event.ctrlKey || event.altKey || typingTarget(event.target)) return;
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
        const opened = readOpenVideo();
        const stored = readSetting(STORAGE_SOURCE);
        const explicit = readSetting(STORAGE_SOURCE_EXPLICIT) === '1';
        const migrated = Logic.migrateSavedSource(stored, explicit);
        let saved = migrated.id;
        // Pornhub saved only because it used to be the automatic feed.
        if (migrated.clear) {
            try { localStorage.removeItem(STORAGE_SOURCE); } catch { /* ignore */ }
            saved = '';
        }
        // A source the server no longer has (a removed adapter) or has
        // disabled is forgotten, so this browser opens on the default.
        if (saved && !sources.some((source) => source.id === saved && source.enabled !== false)) {
            try { localStorage.removeItem(STORAGE_SOURCE); } catch { /* ignore */ }
            saved = '';
        }
        // A source hidden in config/sources.json is not offered, even if it
        // was the last one this browser used. With nothing saved: 85po.
        const openedSource = opened && visibleSources().find((source) => source.id === opened.source);
        if (openedSource) selectSource(openedSource, false);
        else selectSource(Logic.initialSource(visibleSources(), saved), false);
        renderSourceBar();
        renderPeriodBar();
        await loadVideos();
    } catch (err) {
        showMessage('起動に失敗しました', err.message || 'ソース一覧を取得できませんでした', () => init());
        setLoading(false);
    }
}

bootAds();
watchConnection();
init();
