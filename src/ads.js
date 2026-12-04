/* Reusable ad placements. Zone ids, networks and paths live in config
   (config/ads.json, or ADS_* env overrides). This file only knows how to
   merge that config and how to render the network formats it supports.
   A failed script must not throw into the host page. */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.Ads = api;
}(typeof self !== 'undefined' ? self : this, () => {
    const FORMAT_SCRIPTS = {
        'exoclick-banner': 'https://a.magsrv.com/ad-provider.js',
        juicyads: 'https://poweredby.jads.co/js/jads.js',
        'exoclick-popunder': 'https://a.pemsrv.com/popunder1000.js',
        'juicyads-popunder': 'https://js.juicyads.com/jp.php?c=4474z213p244u4r2p2f4x27484&u=https%3A%2F%2Fwww.juicyads.rocks',
    };
    // jads.js paints window.adsbyjuicy inside Fe() once, at evaluation, and
    // does not hook Array.push. Give that pass a moment, then fill anything
    // it left blank.
    const JUICY_FILL_MS = 50;
    const JUICY_ADSHOW = 'https://poweredby.jads.co/adshow.php?adzone=';

    function envToken(value) {
        return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '_');
    }

    function envFlag(value) {
        if (value == null || String(value).trim() === '') return null;
        return !/^(0|false|no|off)$/i.test(String(value).trim());
    }

    function positiveInt(value, fallback) {
        if (value == null || value === '') return fallback;
        const parsed = Number(value);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
    }

    function nonNegativeInt(value, fallback) {
        if (value == null || value === '') return fallback;
        const parsed = Number(value);
        return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
    }

    function finiteNumber(value, fallback) {
        if (value == null || value === '') return fallback;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    }

    function clone(value) {
        return JSON.parse(JSON.stringify(value && typeof value === 'object' ? value : {}));
    }

    function processEnv() {
        if (typeof process !== 'undefined' && process.env) return process.env;
        return {};
    }

    function defaultConfigPath() {
        const path = require('path');
        return path.join(__dirname, '..', 'config', 'ads.json');
    }

    let fileCache = { file: '', mtimeMs: -1, data: null };

    function readConfigFile(file) {
        const fs = require('fs');
        let mtimeMs = null;
        try {
            mtimeMs = fs.statSync(file).mtimeMs;
        } catch {
            return {};
        }
        if (fileCache.file === file && fileCache.mtimeMs === mtimeMs && fileCache.data) {
            return fileCache.data;
        }
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            const parsed = data && typeof data === 'object' ? data : {};
            fileCache = { file, mtimeMs, data: parsed };
            return parsed;
        } catch (err) {
            console.error('[ads] Could not parse config', err && err.message);
            return {};
        }
    }

    function playerRules(file) {
        const source = file || {};
        const preroll = source.preroll || {};
        const pause = source.pause || {};
        const postroll = source.postroll || {};
        return {
            preroll: {
                enabled: source.preroll ? preroll.enabled !== false : true,
                countdownSec: nonNegativeInt(preroll.countdownSec, 5),
                everyVideos: nonNegativeInt(preroll.everyVideos, 3),
                periodMinutes: nonNegativeInt(preroll.periodMinutes, 0),
            },
            pause: {
                enabled: source.pause ? pause.enabled !== false : true,
            },
            postroll: {
                enabled: postroll.enabled === true,
                countdownSec: nonNegativeInt(postroll.countdownSec, 5),
            },
        };
    }

    function applyPlayerEnv(player, settings) {
        const prerollFlag = envFlag(settings.ADS_PLAYER_PREROLL);
        const pauseFlag = envFlag(settings.ADS_PLAYER_PAUSE);
        const postrollFlag = envFlag(settings.ADS_PLAYER_POSTROLL);
        if (prerollFlag != null) player.preroll.enabled = prerollFlag;
        if (pauseFlag != null) player.pause.enabled = pauseFlag;
        if (postrollFlag != null) player.postroll.enabled = postrollFlag;
        const countdown = nonNegativeInt(settings.ADS_PLAYER_PREROLL_COUNTDOWN, null);
        const every = nonNegativeInt(settings.ADS_PLAYER_PREROLL_EVERY, null);
        const period = nonNegativeInt(settings.ADS_PLAYER_PREROLL_MINUTES, null);
        const postCountdown = nonNegativeInt(settings.ADS_PLAYER_POSTROLL_COUNTDOWN, null);
        if (countdown != null) player.preroll.countdownSec = countdown;
        if (every != null) player.preroll.everyVideos = every;
        if (period != null) player.preroll.periodMinutes = period;
        if (postCountdown != null) player.postroll.countdownSec = postCountdown;
        player.preroll.periodMs = player.preroll.periodMinutes * 60 * 1000;
    }

    function eachSlot(config, visit) {
        const networks = config.networks || {};
        Object.keys(networks).forEach((name) => {
            const slots = (networks[name] && networks[name].slots) || {};
            Object.keys(slots).forEach((slotName) => {
                if (slots[slotName] && typeof slots[slotName] === 'object') visit(slots[slotName], name, slotName);
            });
        });
    }

    function mergeConfig(file, env) {
        const source = clone(file);
        const settings = env || {};
        const enabledFlag = envFlag(settings.ADS_ENABLED);
        const config = {
            enabled: enabledFlag == null ? source.enabled === true : enabledFlag,
            every: positiveInt(source.every, 6),
            storagePrefix: source.storagePrefix ? String(source.storagePrefix) : 'ads',
            excludePaths: Array.isArray(source.excludePaths) ? source.excludePaths.map((item) => String(item)) : [],
            popunder: {
                maxCount: positiveInt(source.popunder && source.popunder.maxCount, 1),
                periodMinutes: positiveInt(source.popunder && source.popunder.periodMinutes, 1440),
            },
            player: playerRules(source.player),
            sourceNetworks: {},
            networks: source.networks && typeof source.networks === 'object' ? source.networks : {},
        };
        const every = positiveInt(settings.ADS_EVERY, null);
        if (every) config.every = every;
        if (settings.ADS_EXCLUDE_PATHS != null && String(settings.ADS_EXCLUDE_PATHS).trim() !== '') {
            config.excludePaths = String(settings.ADS_EXCLUDE_PATHS).split(',').map((item) => item.trim()).filter(Boolean);
        }
        const minutes = positiveInt(settings.ADS_POPUNDER_MINUTES, null);
        if (minutes) config.popunder.periodMinutes = minutes;
        const count = positiveInt(settings.ADS_POPUNDER_COUNT, null);
        if (count) config.popunder.maxCount = count;
        config.popunder.periodMs = config.popunder.periodMinutes * 60 * 1000;
        applyPlayerEnv(config.player, settings);

        Object.keys(source.sourceNetworks || {}).forEach((sourceId) => {
            config.sourceNetworks[sourceId] = String(source.sourceNetworks[sourceId]);
        });
        if (!config.sourceNetworks.default) config.sourceNetworks.default = '';
        Object.keys(settings).forEach((key) => {
            const match = /^ADS_SOURCE_([A-Z0-9_]+)$/.exec(key);
            if (!match || match[1] === 'DEFAULT') return;
            if (settings[key] == null || String(settings[key]).trim() === '') return;
            config.sourceNetworks[match[1].toLowerCase()] = String(settings[key]).trim();
        });
        if (settings.ADS_SOURCE_DEFAULT != null && String(settings.ADS_SOURCE_DEFAULT).trim() !== '') {
            config.sourceNetworks.default = String(settings.ADS_SOURCE_DEFAULT).trim();
        }

        Object.keys(config.networks).forEach((name) => {
            const network = config.networks[name];
            const flag = envFlag(settings[`ADS_NETWORK_${envToken(name)}`]);
            network.enabled = flag == null ? network.enabled !== false : flag;
        });
        eachSlot(config, (slot, name, slotName) => {
            if (slot.zoneId != null) slot.zoneId = String(slot.zoneId);
            const override = settings[`ADS_ZONE_${envToken(name)}_${envToken(slotName)}`];
            if (override != null && String(override).trim() !== '') slot.zoneId = String(override).trim();
            const specific = envFlag(settings[`ADS_SLOT_${envToken(name)}_${envToken(slotName)}`]);
            const globalSlot = envFlag(settings[`ADS_SLOT_${envToken(slotName)}`]);
            if (specific != null) slot.enabled = specific;
            if (globalSlot != null) slot.enabled = globalSlot;
            else if (specific == null) slot.enabled = slot.enabled !== false;
            if (slot.format === 'exoclick-popunder') {
                if (minutes) slot.frequencyPeriod = minutes;
                if (count) slot.frequencyCount = count;
            }
        });
        return config;
    }

    function loadConfig(options = {}) {
        const env = options.env || processEnv();
        let file = options.file;
        if (!file) {
            try {
                file = env.ADS_CONFIG || defaultConfigPath();
            } catch {
                return mergeConfig({}, env);
            }
        }
        let data = {};
        try {
            data = readConfigFile(file);
        } catch {
            data = {};
        }
        return mergeConfig(data, env);
    }

    function disabledConfig() {
        return mergeConfig({ enabled: false, excludePaths: ['/legal', '/contact'] }, {});
    }

    function clientPayload(options) {
        try {
            return { ok: true, config: loadConfig(options || {}) };
        } catch (err) {
            console.error('[ads]', err && err.message);
            return { ok: true, config: disabledConfig() };
        }
    }

    function normalizePath(pathname) {
        let path = String(pathname || '/').split(/[?#]/)[0];
        if (!path.startsWith('/')) path = `/${path}`;
        if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
        return path || '/';
    }

    function adsAllowed(pathname, config) {
        if (!config || config.enabled !== true) return false;
        const path = normalizePath(pathname);
        const excluded = Array.isArray(config.excludePaths) ? config.excludePaths : [];
        return !excluded.some((item) => {
            const banned = normalizePath(item);
            return path === banned || path.startsWith(`${banned}/`);
        });
    }

    function networkFor(config, sourceId) {
        if (!config || config.enabled !== true) return null;
        // No source yet: do not fall through to the default network.
        if (sourceId == null || sourceId === '') return null;
        const map = config.sourceNetworks || {};
        const name = map[sourceId] || map.default || '';
        if (!name) return null;
        const network = config.networks && config.networks[name];
        if (!network || network.enabled === false) return null;
        return { id: name, slots: network.slots || {} };
    }

    function filledSlot(slots, name) {
        const slot = slots && slots[name];
        if (!slot || slot.enabled === false) return null;
        // JuicyAds popunder is site-level: there is no zone id.
        if (slot.format === 'juicyads-popunder') return slot.scriptSrc ? slot : null;
        if (slot.zoneId == null || String(slot.zoneId).trim() === '') return null;
        return slot;
    }

    function playerSlot(config, sourceId, kind) {
        if (!config || !config.player || !config.player[kind] || config.player[kind].enabled === false) return null;
        const network = networkFor(config, sourceId);
        if (!network) return null;
        return filledSlot(network.slots, kind);
    }

    // Pre-roll shows at most once every `everyVideos` starts and, when set,
    // once every `periodMs`. The first videos count up to that interval.
    // A time cap that is still open does not burn the video count.
    function prerollDecision({ slot, videosSince, shownAt, now, everyVideos, periodMs }) {
        const since = Number.isFinite(Number(videosSince)) ? Number(videosSince) : 0;
        const every = nonNegativeInt(everyVideos, 0);
        const period = nonNegativeInt(periodMs, 0);
        const shown = Number.isFinite(Number(shownAt)) ? Number(shownAt) : 0;
        const clock = Number.isFinite(Number(now)) ? Number(now) : 0;
        const elapsed = shown ? clock - shown : Infinity;
        const videoOk = every === 0 || since + 1 >= every;
        const timeOk = period === 0 || elapsed >= period;
        if (!slot || !videoOk || !timeOk) {
            const nextSince = slot && !videoOk ? since + 1 : since;
            return {
                show: false,
                reason: !slot ? 'off' : (!videoOk ? 'videos' : 'time'),
                state: { videosSince: nextSince, shownAt: shown },
            };
        }
        return { show: true, reason: 'ok', state: { videosSince: 0, shownAt: clock } };
    }

    function pauseOverlayDecision({ slot, paused, dismissed }) {
        if (!slot || !paused || dismissed) return { show: false };
        return { show: true };
    }

    // A swipe away finishes the overlay with "cancel". The video must not
    // rewind after its media has been released.
    function continueAfterPlayerAd(reason) {
        return reason !== 'cancel';
    }

    function planFor(config, sourceId) {
        const network = networkFor(config, sourceId);
        const every = config && positiveInt(config.every, 6);
        if (!network) {
            return {
                enabled: false,
                networkId: null,
                every,
                slots: { infeed: null, desktop: null, mobile: null, popunder: null, preroll: null, pause: null, postroll: null },
            };
        }
        return {
            enabled: true,
            networkId: network.id,
            every,
            slots: {
                infeed: filledSlot(network.slots, 'infeed'),
                desktop: filledSlot(network.slots, 'desktop'),
                mobile: filledSlot(network.slots, 'mobile'),
                popunder: filledSlot(network.slots, 'popunder'),
                preroll: filledSlot(network.slots, 'preroll'),
                pause: filledSlot(network.slots, 'pause'),
                postroll: filledSlot(network.slots, 'postroll'),
            },
        };
    }

    // Wide screens use the desktop slot only. Narrow screens use the mobile
    // slot only, so a 728 leaderboard is never squeezed into a phone.
    function chromeSlot(plan, mobile) {
        if (!plan || !plan.enabled) return null;
        return mobile ? plan.slots.mobile : plan.slots.desktop;
    }

    // What the feed observer should do with one intersection entry.
    // An ad slide has no video index. While it fills the screen the outgoing
    // video must suspend; scrolling back to that same video resumes it.
    function feedSlideAction(entry, state) {
        const visible = Boolean(entry && entry.intersecting && Number(entry.ratio) >= 0.6);
        if (entry && entry.isAd) return visible ? 'suspend' : 'ignore';
        const index = entry ? entry.index : NaN;
        if (!Number.isInteger(index)) return 'ignore';
        const currentIndex = state ? state.currentIndex : NaN;
        if (visible) {
            if (state && state.pausedForAd && index === currentIndex) return 'resume';
            return 'play';
        }
        if (index !== currentIndex) return 'leave';
        return 'ignore';
    }

function adFollowsVideo(index, every) {
        const step = Number(every);
        if (!Number.isInteger(step) || step < 1) return false;
        if (!Number.isInteger(index) || index < 0) return false;
        return (index + 1) % step === 0;
    }

    function interleave(count, every) {
        const total = Number.isInteger(count) && count > 0 ? count : 0;
        const items = [];
        for (let index = 0; index < total; index += 1) {
            items.push({ type: 'video', index });
            if (adFollowsVideo(index, every)) items.push({ type: 'ad', after: index });
        }
        return items;
    }

    function adsInRange(start, end, every) {
        const from = Number.isInteger(start) && start > 0 ? start : 0;
        const to = Number.isInteger(end) && end > from ? end : from;
        const indexes = [];
        for (let index = from; index < to; index += 1) {
            if (adFollowsVideo(index, every)) indexes.push(index);
        }
        return indexes;
    }

    function popunderDecision({ slot, times, now, periodMs, maxCount }) {
        if (!slot) return { show: false, reason: 'no-slot' };
        const period = Number(periodMs) > 0 ? Number(periodMs) : 0;
        const cap = positiveInt(maxCount, 1);
        const list = Array.isArray(times) ? times : [];
        const recent = list.filter((time) => Number.isFinite(time) && (period === 0 || now - time < period));
        if (recent.length >= cap) return { show: false, reason: 'capped' };
        return { show: true, reason: 'ok' };
    }

    function readPopunderTimes(storage, key) {
        try {
            const raw = storage && storage.getItem(key);
            const parsed = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(parsed)) return [];
            return parsed.map(Number).filter(Number.isFinite);
        } catch {
            return [];
        }
    }

    function rememberPopunder(storage, key, now, periodMs) {
        const period = Number(periodMs) > 0 ? Number(periodMs) : 0;
        const times = readPopunderTimes(storage, key).filter((time) => period === 0 || now - time < period);
        times.push(now);
        try {
            if (storage) storage.setItem(key, JSON.stringify(times));
        } catch { /* the in-memory caller still holds `times` */ }
        return times;
    }

    function storageKey(config, name) {
        const prefix = config && config.storagePrefix ? String(config.storagePrefix) : 'ads';
        return `${prefix}.${name}`;
    }

    function createStickyController(storage, key) {
        let closed = false;
        try {
            closed = Boolean(storage && storage.getItem(key) === '1');
        } catch {
            closed = false;
        }
        return {
            visible() {
                return !closed;
            },
            dismiss() {
                closed = true;
                try {
                    if (storage) storage.setItem(key, '1');
                } catch { /* stays hidden for this page even if storage throws */ }
            },
        };
    }

    function bindClose(button, controller, remove) {
        const onClick = (event) => {
            try {
                if (event && event.preventDefault) event.preventDefault();
                if (event && event.stopPropagation) event.stopPropagation();
            } catch { /* still dismiss */ }
            if (controller) controller.dismiss();
            try {
                if (remove) remove();
            } catch { /* the flag is already set */ }
        };
        if (button && button.addEventListener) button.addEventListener('click', onClick);
        return onClick;
    }

    function escapeAttr(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;');
    }

    function scriptSrc(slot) {
        return (slot && slot.scriptSrc) || FORMAT_SCRIPTS[slot && slot.format] || '';
    }

    function zoneNumber(zoneId) {
        const text = String(zoneId == null ? '' : zoneId).trim();
        return /^[0-9]+$/.test(text) ? String(Number(text)) : '';
    }

    // Official ExoClick Popunder (Web) adConfig. The vendor library stays
    // popunder1000.js. trigger_method 2 is a click on trigger_class only
    // (the dashboard default, 3, is any anchor click).
    function popunderSource(slot) {
        const zone = zoneNumber(slot.zoneId);
        const adConfig = {
            ads_host: slot.adsHost || 'a.pemsrv.com',
            syndication_host: slot.syndicationHost || 's.pemsrv.com',
            idzone: zone ? Number(zone) : 0,
            popup_fallback: slot.popupFallback === true,
            popup_force: slot.popupForce === true,
            chrome_enabled: slot.chromeEnabled !== false,
            new_tab: slot.newTab === true,
            frequency_period: positiveInt(slot.frequencyPeriod, 10),
            frequency_count: positiveInt(slot.frequencyCount, 1),
            trigger_method: 2,
            trigger_class: slot.triggerClass || 'js-popunder-trigger',
            trigger_delay: finiteNumber(slot.triggerDelay, 0),
            capping_enabled: slot.cappingEnabled !== false,
            tcf_enabled: slot.tcfEnabled !== false,
            only_inline: slot.onlyInline === true,
            agego_cross_site_enabled: slot.agegoCrossSiteEnabled !== false,
        };
        return `var adConfig = ${JSON.stringify(adConfig)};`;
    }

    function renderSlot(slot) {
        if (!slot || !slot.format) return '';
        if (slot.format === 'juicyads-popunder') {
            const juicySrc = escapeAttr(scriptSrc(slot));
            if (!juicySrc) return '';
            return `<script data-cfasync="false" type="text/javascript" src="${juicySrc}"></script>`;
        }
        if (slot.zoneId == null) return '';
        const src = escapeAttr(scriptSrc(slot));
        const zone = escapeAttr(slot.zoneId);
        if (slot.format === 'exoclick-banner') {
            const insClass = escapeAttr(slot.insClass || '');
            return [
                `<script async type="application/javascript" src="${src}"></script>`,
                `<ins class="${insClass}" data-zoneid="${zone}"></ins>`,
                '<script>(AdProvider = window.AdProvider || []).push({"serve": {}});</script>',
            ].join('\n');
        }
        if (slot.format === 'juicyads') {
            const numeric = zoneNumber(slot.zoneId);
            const width = positiveInt(slot.width, 0) || 0;
            const height = positiveInt(slot.height, 0) || 0;
            return [
                `<script type="text/javascript" data-cfasync="false" async src="${src}"></script>`,
                `<ins id="${zone}" data-width="${width}" data-height="${height}"></ins>`,
                `<script type="text/javascript" data-cfasync="false" async>(adsbyjuicy = window.adsbyjuicy || []).push({'adzone':${numeric}});</script>`,
            ].join('\n');
        }
        if (slot.format === 'exoclick-popunder') {
            return [
                `<script type="application/javascript">\n${popunderSource(slot)}\n</script>`,
                `<script async type="application/javascript" src="${src}"></script>`,
            ].join('\n');
        }
        return '';
    }

    // document.write() after the page has loaded calls document.open() and
    // wipes the feed. Ads may write a fragment next to their own script.
    // A full document is dropped.
    function guardDocumentWrite(doc) {
        if (!doc || doc.__adsWriteGuard) return;
        doc.__adsWriteGuard = true;
        const nativeWrite = typeof doc.write === 'function' ? doc.write : null;
        const write = function adsWrite() {
            const html = Array.prototype.join.call(arguments, '');
            if (doc.readyState === 'loading' && nativeWrite) {
                try {
                    return nativeWrite.apply(doc, arguments);
                } catch {
                    return undefined;
                }
            }
            if (/<html[\s>]/i.test(html)) return undefined;
            const slot = doc.__adsWriteSlot;
            if (!slot || !slot.parentNode || typeof doc.createElement !== 'function') return undefined;
            try {
                const holder = doc.createElement('div');
                holder.innerHTML = html;
                const parent = slot.parentNode;
                const marker = slot.nextSibling || null;
                while (holder.firstChild) parent.insertBefore(holder.firstChild, marker);
            } catch { /* leave the page alone */ }
            return undefined;
        };
        doc.write = write;
        doc.writeln = function adsWriteln() {
            return write(`${Array.prototype.join.call(arguments, '')}\n`);
        };
    }

    function setScriptCode(script, code) {
        script.text = code;
        try {
            script.textContent = code;
        } catch { /* text is enough */ }
    }

    function findScript(doc, src) {
        if (!doc || !src || typeof doc.querySelectorAll !== 'function') return null;
        const nodes = doc.querySelectorAll('script');
        for (const node of nodes) {
            if (node.src === src || (node.getAttribute && node.getAttribute('src') === src)) return node;
        }
        return null;
    }

    function hasScript(doc, src) {
        return Boolean(findScript(doc, src));
    }

    function viewOf(doc) {
        try {
            if (doc && doc.defaultView) return doc.defaultView;
        } catch { /* a detached document has no view */ }
        if (typeof window !== 'undefined') return window;
        return null;
    }

    function juicyScript(doc) {
        return findScript(doc, FORMAT_SCRIPTS.juicyads);
    }

    // The loader script is still in flight. Filling now races its own iframe.
    function juicyLoaderPending(doc) {
        const script = juicyScript(doc);
        return Boolean(script && !script.__juicySettled);
    }

    // Fe() is the loader's process function (assigned without var, so it is
    // global once jads.js has evaluated). Replay it for zones pushed later.
    function retriggerJuicy(doc) {
        const win = viewOf(doc);
        if (!win || typeof win.Fe !== 'function') return;
        try {
            win.Fe();
        } catch { /* the iframe fallback covers a throw */ }
    }

    function juicyCanReplay(doc) {
        if (juicyScript(doc) && juicyScript(doc).__juicySettled) return true;
        const win = viewOf(doc);
        return Boolean(win && typeof win.Fe === 'function');
    }

    function watchJuicyLoader(doc, script) {
        if (!script || script.__juicyWatch) return;
        script.__juicyWatch = true;
        const settle = (failed) => {
            if (script.__juicySettled) return;
            script.__juicySettled = true;
            if (failed) script.__juicyFailed = true;
            retriggerJuicy(doc);
            scheduleJuicyBackfill(doc);
        };
        if (script.addEventListener) {
            script.addEventListener('load', () => settle(false));
            script.addEventListener('error', () => settle(true));
        }
    }

    function juicyInsOpen(ins) {
        if (!ins || !ins.parentNode) return false;
        try {
            if (typeof ins.querySelector === 'function' && ins.querySelector('iframe')) return false;
        } catch { /* treat a broken node as open and let the append fail closed */ }
        if (ins.children && ins.children.length) return false;
        return true;
    }

    function fillJuicyIframe(doc, ins) {
        if (!juicyInsOpen(ins) || !doc || typeof doc.createElement !== 'function') return;
        const zone = zoneNumber(ins.id || (ins.getAttribute && ins.getAttribute('id')));
        if (!zone) return;
        const width = positiveInt(ins.getAttribute && ins.getAttribute('data-width'), 0);
        const height = positiveInt(ins.getAttribute && ins.getAttribute('data-height'), 0);
        const frame = doc.createElement('iframe');
        const src = `${JUICY_ADSHOW}${zone}`;
        frame.src = src;
        if (frame.setAttribute) {
            frame.setAttribute('src', src);
            frame.setAttribute('data-ad-fallback', zone);
            frame.setAttribute('frameborder', '0');
            frame.setAttribute('scrolling', 'no');
            frame.setAttribute('marginwidth', '0');
            frame.setAttribute('marginheight', '0');
            if (width) frame.setAttribute('width', String(width));
            if (height) frame.setAttribute('height', String(height));
        }
        if (frame.style) {
            frame.style.border = '0';
            if (width) frame.style.width = `${width}px`;
            if (height) frame.style.height = `${height}px`;
        }
        try {
            ins.appendChild(frame);
        } catch { /* the slide stays empty rather than throwing into the feed */ }
    }

    function fillEmptyJuicy(doc) {
        if (!doc || juicyLoaderPending(doc) || typeof doc.querySelectorAll !== 'function') return;
        const nodes = doc.querySelectorAll('ins');
        for (const ins of nodes) {
            const width = ins.getAttribute && ins.getAttribute('data-width');
            const id = ins.id || (ins.getAttribute && ins.getAttribute('id'));
            if (width == null || !zoneNumber(id)) continue;
            fillJuicyIframe(doc, ins);
        }
    }

    function scheduleJuicyBackfill(doc) {
        const timer = typeof setTimeout === 'function' ? setTimeout : null;
        if (!timer) {
            fillEmptyJuicy(doc);
            return;
        }
        timer(() => {
            try {
                fillEmptyJuicy(doc);
            } catch { /* a missed creative must not break the feed */ }
        }, JUICY_FILL_MS);
    }

    // Push, then replay the loader if it has already walked the queue.
    // The same replay runs from the loader's load listener.
    function queueJuicyZone(doc, slot) {
        const numeric = zoneNumber(slot && slot.zoneId);
        const win = viewOf(doc);
        if (win && numeric) {
            try {
                if (!Array.isArray(win.adsbyjuicy)) win.adsbyjuicy = [];
                win.adsbyjuicy.push({ adzone: Number(numeric) });
            } catch { /* the fallback iframe does not need the queue */ }
        }
        if (juicyCanReplay(doc)) retriggerJuicy(doc);
        scheduleJuicyBackfill(doc);
    }

    function externalScript(doc, src, attrs, hooks) {
        const script = doc.createElement('script');
        script.async = true;
        script.src = src;
        if (script.setAttribute) script.setAttribute('src', src);
        Object.keys(attrs || {}).forEach((key) => {
            if (attrs[key] != null) script.setAttribute(key, attrs[key]);
        });
        script.onerror = function onAdScriptError() {
            if (hooks && typeof hooks.onFail === 'function') hooks.onFail();
        };
        return script;
    }

    function armWriteSlot(doc, script) {
        doc.__adsWriteSlot = script;
        const clear = () => {
            if (doc.__adsWriteSlot === script) doc.__adsWriteSlot = null;
        };
        if (script.addEventListener) {
            script.addEventListener('load', clear);
            script.addEventListener('error', clear);
        }
    }

    function mountSlot(doc, parent, slot, hooks) {
        if (!doc || !parent || !slot || typeof doc.createElement !== 'function') return;
        guardDocumentWrite(doc);
        const src = scriptSrc(slot);
        if (slot.format === 'exoclick-banner') {
            if (src && !hasScript(doc, src)) {
                const loader = externalScript(doc, src, { type: 'application/javascript' }, hooks);
                armWriteSlot(doc, loader);
                parent.appendChild(loader);
            }
            const ins = doc.createElement('ins');
            ins.className = slot.insClass || '';
            if (ins.setAttribute) ins.setAttribute('data-zoneid', String(slot.zoneId));
            parent.appendChild(ins);
            const push = doc.createElement('script');
            push.type = 'application/javascript';
            setScriptCode(push, '(AdProvider = window.AdProvider || []).push({"serve": {}});');
            parent.appendChild(push);
            return;
        }
        if (slot.format === 'juicyads') {
            if (src && !hasScript(doc, src)) {
                const loader = externalScript(doc, src, { type: 'text/javascript', 'data-cfasync': 'false' }, hooks);
                armWriteSlot(doc, loader);
                watchJuicyLoader(doc, loader);
                parent.appendChild(loader);
            }
            const ins = doc.createElement('ins');
            ins.id = String(slot.zoneId);
            if (ins.setAttribute) {
                ins.setAttribute('data-width', String(positiveInt(slot.width, 0) || 0));
                ins.setAttribute('data-height', String(positiveInt(slot.height, 0) || 0));
            }
            parent.appendChild(ins);
            const push = doc.createElement('script');
            push.async = true;
            push.type = 'text/javascript';
            if (push.setAttribute) push.setAttribute('data-cfasync', 'false');
            const numeric = zoneNumber(slot.zoneId);
            setScriptCode(push, `(adsbyjuicy = window.adsbyjuicy || []).push({'adzone':${numeric}});`);
            parent.appendChild(push);
            queueJuicyZone(doc, slot);
            return;
        }
        if (slot.format === 'exoclick-popunder') mountPopunder(doc, slot);
        if (slot.format === 'juicyads-popunder') mountJuicyPopunder(doc, slot);
    }

    function mountJuicyPopunder(doc, slot) {
        if (!doc || !slot || !doc.body || typeof doc.createElement !== 'function') return;
        const src = scriptSrc(slot);
        if (!src || hasScript(doc, src)) return;
        guardDocumentWrite(doc);
        const remote = externalScript(doc, src, { type: 'text/javascript', 'data-cfasync': 'false' });
        if (remote.setAttribute) remote.setAttribute('data-ad-popunder', 'juicy');
        doc.body.appendChild(remote);
    }

    function mountPopunder(doc, slot) {
        if (!doc || !slot || !doc.body || typeof doc.createElement !== 'function') return;
        guardDocumentWrite(doc);
        if (typeof doc.querySelector === 'function' && doc.querySelector('[data-ad-popunder]')) return;
        const inline = doc.createElement('script');
        inline.type = 'application/javascript';
        if (inline.setAttribute) inline.setAttribute('data-ad-popunder', 'config');
        setScriptCode(inline, popunderSource(slot));
        doc.body.appendChild(inline);
        const src = scriptSrc(slot);
        if (!src || hasScript(doc, src)) return;
        const remote = externalScript(doc, src, { type: 'application/javascript' });
        if (remote.setAttribute) remote.setAttribute('data-ad-popunder', 'remote');
        armWriteSlot(doc, remote);
        doc.body.appendChild(remote);
    }

    function removePopunder(doc) {
        if (!doc || typeof doc.querySelectorAll !== 'function') return;
        const nodes = doc.querySelectorAll('[data-ad-popunder]');
        for (const node of nodes) {
            try {
                if (node.remove) node.remove();
            } catch { /* already gone */ }
        }
    }

    function applyFrameSize(frame, slot) {
        if (!frame || !frame.style || !slot) return;
        const width = positiveInt(slot.width, 0);
        const height = positiveInt(slot.height, 0);
        if (width) frame.style.width = `${width}px`;
        if (height) frame.style.height = `${height}px`;
    }

    function createInfeedShell(doc, slot) {
        if (!doc || !slot) return null;
        const card = doc.createElement('section');
        card.className = 'ad-card';
        if (card.setAttribute) {
            card.setAttribute('data-ad-slot', 'infeed');
            card.setAttribute('data-ad-zone', String(slot.zoneId));
            card.setAttribute('aria-label', 'Advertisement');
        }
        const frame = doc.createElement('div');
        frame.className = 'ad-card-frame';
        applyFrameSize(frame, slot);
        card.appendChild(frame);
        card._adSlot = slot;
        return card;
    }

    function frameOf(card) {
        if (!card || typeof card.querySelector !== 'function') return card;
        return card.querySelector('.ad-card-frame') || card.querySelector('.ad-sticky-frame') || card;
    }

    function activateCard(doc, card) {
        if (!card || !card._adSlot) return;
        if (card.getAttribute && card.getAttribute('data-ad-ready') === '1') return;
        if (card.setAttribute) card.setAttribute('data-ad-ready', '1');
        try {
            mountSlot(doc, frameOf(card), card._adSlot);
        } catch { /* empty slot; the snap cell still occupies its place */ }
    }

    function createStickyBar(doc, slot, controller) {
        if (!doc || !slot || !controller || !controller.visible()) return null;
        const bar = doc.createElement('div');
        bar.className = 'ad-sticky';
        const wide = positiveInt(slot.width, 0) >= 728;
        if (bar.setAttribute) {
            bar.setAttribute('data-ad-slot', wide ? 'desktop' : 'mobile');
            bar.setAttribute('data-ad-zone', String(slot.zoneId));
            bar.setAttribute('data-ad-signature', `${slot.format || ''}:${slot.zoneId}`);
        }
        const frame = doc.createElement('div');
        frame.className = 'ad-sticky-frame';
        applyFrameSize(frame, slot);
        const close = doc.createElement('button');
        close.type = 'button';
        close.className = 'ad-sticky-close';
        if (close.setAttribute) close.setAttribute('aria-label', 'Close advertisement');
        close.textContent = '\u00d7';
        if (bar.append) bar.append(frame, close);
        else {
            bar.appendChild(frame);
            bar.appendChild(close);
        }
        bar._adSlot = slot;
        bindClose(close, controller, () => {
            if (bar.remove) bar.remove();
        });
        return bar;
    }

    function pathnameOf(doc, pathname) {
        if (typeof pathname === 'function') return pathname() || '/';
        if (doc && doc.location && doc.location.pathname) return doc.location.pathname;
        return '/';
    }

    function mountPlayerOverlay(doc, parent, slot, options) {
        const opts = options || {};
        const kind = opts.kind || 'preroll';
        const root = doc.createElement('div');
        root.className = kind === 'pause' ? 'ad-player ad-player-pause' : 'ad-player';
        if (root.setAttribute) {
            root.setAttribute('data-ad-kind', kind);
            root.setAttribute('data-ad-zone', String(slot.zoneId));
        }
        const frame = doc.createElement('div');
        frame.className = 'ad-player-frame';
        applyFrameSize(frame, slot);
        const skip = doc.createElement('button');
        skip.type = 'button';
        skip.className = 'ad-player-skip';
        if (skip.setAttribute) {
            skip.setAttribute('aria-label', kind === 'pause' ? 'Close advertisement' : 'Skip advertisement');
        }
        const countdown = kind === 'pause' ? 0 : nonNegativeInt(opts.countdownSec, 0);
        let left = countdown;
        const label = () => {
            if (kind === 'pause') return '\u00d7';
            return left > 0 ? `Skip ${left}` : 'Skip';
        };
        skip.textContent = label();
        let finished = false;
        let timer = null;
        const schedule = typeof opts.schedule === 'function' ? opts.schedule : (fn, ms) => setTimeout(fn, ms);
        const cancelTimer = typeof opts.cancel === 'function' ? opts.cancel : (id) => clearTimeout(id);
        const finish = (reason) => {
            if (finished) return;
            finished = true;
            if (timer != null) {
                try { cancelTimer(timer); } catch { /* already cleared */ }
                timer = null;
            }
            try { if (root.remove) root.remove(); } catch { /* already gone */ }
            try { if (opts.onDone) opts.onDone(reason); } catch { /* caller still continues */ }
        };
        root._adFinish = finish;
        bindClose(skip, { dismiss() {} }, () => finish(kind === 'pause' ? 'close' : 'skip'));
        if (root.append) root.append(frame, skip);
        else {
            root.appendChild(frame);
            root.appendChild(skip);
        }
        root._adSlot = slot;
        if (parent && typeof parent.appendChild === 'function') parent.appendChild(root);
        try {
            mountSlot(doc, frame, slot, { onFail() { finish('fail'); } });
        } catch {
            finish('fail');
            return root;
        }
        if (finished || kind === 'pause') return root;
        if (countdown <= 0) {
            finish('timeout');
            return root;
        }
        const tick = () => {
            left -= 1;
            skip.textContent = label();
            if (left <= 0) finish('timeout');
            else timer = schedule(tick, 1000);
        };
        timer = schedule(tick, 1000);
        schedule(() => finish('timeout'), (countdown + 2) * 1000);
        return root;
    }

    function readPrerollState(storage, key) {
        try {
            const raw = storage && storage.getItem(key);
            const parsed = raw ? JSON.parse(raw) : null;
            if (!parsed || typeof parsed !== 'object') return { videosSince: 0, shownAt: 0 };
            return {
                videosSince: nonNegativeInt(parsed.videosSince, 0),
                shownAt: nonNegativeInt(parsed.shownAt, 0),
            };
        } catch {
            return { videosSince: 0, shownAt: 0 };
        }
    }

    function createRuntime(options) {
        const settings = options || {};
        const config = settings.config || disabledConfig();
        const doc = settings.document;
        const local = settings.localStorage;
        const session = settings.sessionStorage;
        const now = typeof settings.now === 'function' ? settings.now : () => Date.now();
        const mobileQuery = settings.mobileQuery || { matches: false };
        const sticky = createStickyController(session, storageKey(config, 'sticky'));
        const popKey = storageKey(config, 'popunder');
        const prerollKey = storageKey(config, 'preroll');
        let sourceId = settings.sourceId || '';
        let popunderArmed = false;
        let prerollState = readPrerollState(local, prerollKey);

        function savePreroll(next) {
            prerollState = next || { videosSince: 0, shownAt: 0 };
            try {
                if (local) local.setItem(prerollKey, JSON.stringify(prerollState));
            } catch { /* the in-memory state still caps this page */ }
        }

        function kindSlot(kind, source) {
            return playerSlot(config, source || sourceId, kind);
        }

        function playGate(card, kind, source) {
            return new Promise((resolve) => {
                let settled = false;
                const done = (reason) => {
                    if (settled) return;
                    settled = true;
                    resolve(reason || 'done');
                };
                try {
                    if (!card || !adsAllowed(pathnameOf(doc, settings.pathname), config)) {
                        done();
                        return;
                    }
                    const rule = (config.player && config.player[kind]) || {};
                    const slot = kindSlot(kind, source);
                    if (kind === 'preroll') {
                        const decision = prerollDecision({
                            slot,
                            videosSince: prerollState.videosSince,
                            shownAt: prerollState.shownAt,
                            now: now(),
                            everyVideos: rule.everyVideos,
                            periodMs: rule.periodMs,
                        });
                        savePreroll(decision.state);
                        if (!decision.show) {
                            done();
                            return;
                        }
                    } else if (!slot || rule.enabled === false) {
                        done();
                        return;
                    }
                    const overlay = mountPlayerOverlay(doc, card, slot, {
                        kind,
                        countdownSec: rule.countdownSec,
                        schedule: settings.schedule,
                        cancel: settings.cancel,
                        onDone: done,
                    });
                    if (!overlay) done();
                } catch {
                    done();
                }
            });
        }

        function isMobile() {
            return Boolean(mobileQuery && mobileQuery.matches);
        }

        function currentPlan() {
            if (!adsAllowed(pathnameOf(doc, settings.pathname), config)) return planFor({ enabled: false }, sourceId);
            return planFor(config, sourceId);
        }

        function updateSticky(plan) {
            if (!doc || !doc.body || typeof doc.querySelector !== 'function') return;
            const existing = doc.querySelector('.ad-sticky');
            const slot = chromeSlot(plan, isMobile());
            if (!slot || !sticky.visible()) {
                if (existing && existing.remove) existing.remove();
                return;
            }
            const signature = `${slot.format || ''}:${slot.zoneId}`;
            if (existing && existing.getAttribute && existing.getAttribute('data-ad-signature') === signature) return;
            if (existing && existing.remove) existing.remove();
            const bar = createStickyBar(doc, slot, sticky);
            if (!bar) return;
            doc.body.appendChild(bar);
            activateCard(doc, bar);
        }

        function popunderSlot(plan) {
            return plan && plan.enabled ? plan.slots.popunder : null;
        }

        function capAllows(slot) {
            return popunderDecision({
                slot,
                times: readPopunderTimes(local, popKey),
                now: now(),
                periodMs: config.popunder && config.popunder.periodMs,
                maxCount: config.popunder && config.popunder.maxCount,
            }).show;
        }

        // ExoClick listens for a later click on the trigger class, so its
        // script can load before the tap. The shared cap is recorded on the
        // tap, not when the script is inserted. JuicyAds has no cap and
        // fires from the script itself, so it stays out of the page until
        // that tap.
        function updatePopunder(plan) {
            if (!doc) return;
            const slot = popunderSlot(plan);
            if (!slot || !capAllows(slot)) {
                removePopunder(doc);
                return;
            }
            if (slot.format === 'juicyads-popunder') {
                removePopunder(doc);
                return;
            }
            if (slot.format === 'exoclick-popunder') mountPopunder(doc, slot);
        }

        function onVideoTap() {
            try {
                const slot = popunderSlot(currentPlan());
                if (!slot || !capAllows(slot)) {
                    removePopunder(doc);
                    return false;
                }
                if (slot.format === 'exoclick-popunder') mountPopunder(doc, slot);
                else if (slot.format === 'juicyads-popunder') {
                    removePopunder(doc);
                    mountJuicyPopunder(doc, slot);
                } else {
                    return false;
                }
                rememberPopunder(local, popKey, now(), config.popunder && config.popunder.periodMs);
                popunderArmed = true;
                return true;
            } catch {
                return false;
            }
        }

        function popunderTriggerEnabled() {
            try {
                const slot = popunderSlot(currentPlan());
                return Boolean(slot && slot.format === 'exoclick-popunder' && capAllows(slot));
            } catch {
                return false;
            }
        }

        function sync() {
            try {
                const plan = currentPlan();
                updateSticky(plan);
                updatePopunder(plan);
            } catch { /* the feed keeps playing */ }
        }

        return {
            setSource(id) {
                sourceId = id || '';
                sync();
            },
            sync,
            onVideoTap,
            popunderTriggerEnabled,
            networkId() {
                const plan = currentPlan();
                return plan.enabled ? plan.networkId : '';
            },
            every() {
                return positiveInt(config.every, 6);
            },
            playPreroll(card, source) {
                return playGate(card, 'preroll', source);
            },
            playPostroll(card, source) {
                return playGate(card, 'postroll', source);
            },
            showPause(card, source) {
                try {
                    if (!card || !adsAllowed(pathnameOf(doc, settings.pathname), config)) return;
                    const existing = card.querySelector && card.querySelector('.ad-player-pause');
                    if (existing) return;
                    const slot = kindSlot('pause', source);
                    if (!pauseOverlayDecision({ slot, paused: true, dismissed: false }).show) return;
                    mountPlayerOverlay(doc, card, slot, { kind: 'pause', onDone() {} });
                } catch { /* pause still works */ }
            },
            hidePause(card) {
                try {
                    if (!card || !card.querySelectorAll) return;
                    card.querySelectorAll('.ad-player-pause').forEach((node) => {
                        if (typeof node._adFinish === 'function') node._adFinish('resume');
                        else if (node.remove) node.remove();
                    });
                } catch { /* playback continues */ }
            },
            mountInfeed(parent, after) {
                try {
                    const plan = currentPlan();
                    if (!plan.enabled || !plan.slots.infeed) return null;
                    const shell = createInfeedShell(doc, plan.slots.infeed);
                    if (!shell) return null;
                    if (parent && after && typeof parent.insertBefore === 'function') {
                        parent.insertBefore(shell, after.nextSibling || null);
                    } else if (parent && typeof parent.appendChild === 'function') {
                        parent.appendChild(shell);
                    }
                    activateCard(doc, shell);
                    return shell;
                } catch {
                    return null;
                }
            },
        };
    }

    return {
        mergeConfig,
        loadConfig,
        clientPayload,
        adsAllowed,
        networkFor,
        planFor,
        chromeSlot,
        adFollowsVideo,
        feedSlideAction,
        playerSlot,
        prerollDecision,
        pauseOverlayDecision,
        continueAfterPlayerAd,
        interleave,
        adsInRange,
        popunderDecision,
        readPopunderTimes,
        rememberPopunder,
        storageKey,
        createStickyController,
        bindClose,
        renderSlot,
        guardDocumentWrite,
        createInfeedShell,
        createStickyBar,
        createRuntime,
        normalizePath,
    };
}));
