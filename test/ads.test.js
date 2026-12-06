const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const Ads = require('../src/ads');
const pages = require('../lib/pages');
const { staticPath } = require('../lib/static');

const ROOT = path.join(__dirname, '..');
const DAY = 1440 * 60 * 1000;
const NOW = 1700000000000;

function fileConfig() {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'ads.json'), 'utf8'));
}

function memoryStorage(initial) {
    const data = new Map(Object.entries(initial || {}));
    return {
        getItem(key) {
            return data.has(key) ? data.get(key) : null;
        },
        setItem(key, value) {
            data.set(key, String(value));
        },
    };
}

function click(node) {
    for (const fn of node.listeners.click || []) {
        fn({ preventDefault() {}, stopPropagation() {} });
    }
}

function fakeDocument() {
    function settle(parent) {
        parent.children.forEach((child, index) => {
            child.parentNode = parent;
            child.nextSibling = parent.children[index + 1] || null;
        });
        parent.firstChild = parent.children[0] || null;
    }
    function walk(node, visit) {
        for (const child of node.children || []) {
            if (visit(child)) return child;
            const found = walk(child, visit);
            if (found) return found;
        }
        return null;
    }
    function matches(node, sel) {
        if (sel === 'script' || sel === 'ins' || sel === 'div' || sel === 'button') return node.tag === sel;
        if (sel.startsWith('.')) return node.className.split(/\s+/).filter(Boolean).includes(sel.slice(1));
        if (sel.startsWith('#')) return node.id === sel.slice(1);
        if (sel.startsWith('[')) {
            const body = sel.slice(1, -1);
            const eq = body.indexOf('=');
            if (eq === -1) return node.attrs[body] != null;
            const key = body.slice(0, eq);
            const expected = body.slice(eq + 1).replace(/^"|"$/g, '');
            return node.attrs[key] === expected || (key === 'src' && node.src === expected);
        }
        return node.tag === sel;
    }
    function queryAll(node, sel) {
        const found = [];
        walk(node, (child) => {
            if (matches(child, sel)) found.push(child);
            return false;
        });
        return found;
    }
    function make(tag) {
        return {
            tag,
            className: '',
            id: '',
            type: '',
            src: '',
            text: '',
            textContent: '',
            async: false,
            style: {},
            attrs: {},
            children: [],
            parentNode: null,
            nextSibling: null,
            firstChild: null,
            listeners: {},
            setAttribute(key, value) {
                this.attrs[key] = String(value);
                if (key === 'src') this.src = String(value);
                if (key === 'id') this.id = String(value);
            },
            getAttribute(key) {
                return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null;
            },
            appendChild(child) {
                this.children.push(child);
                settle(this);
                return child;
            },
            append(...kids) {
                kids.forEach((kid) => this.appendChild(kid));
            },
            insertBefore(child, ref) {
                const index = ref ? this.children.indexOf(ref) : -1;
                if (ref && index < 0) throw new Error('not a child');
                if (index < 0) this.children.push(child);
                else this.children.splice(index, 0, child);
                settle(this);
                return child;
            },
            remove() {
                const parent = this.parentNode;
                if (!parent) return;
                parent.children = parent.children.filter((child) => child !== this);
                settle(parent);
                this.parentNode = null;
            },
            addEventListener(type, fn) {
                if (!this.listeners[type]) this.listeners[type] = [];
                this.listeners[type].push(fn);
            },
            querySelector(sel) {
                return queryAll(this, sel)[0] || null;
            },
            querySelectorAll(sel) {
                return queryAll(this, sel);
            },
        };
    }
    const body = make('body');
    const doc = {
        body,
        readyState: 'complete',
        location: { pathname: '/' },
        createElement: make,
        querySelector(sel) {
            return queryAll(body, sel)[0] || null;
        },
        querySelectorAll(sel) {
            return queryAll(body, sel);
        },
        write() {},
        writeln() {},
    };
    return doc;
}

function runtimeFor(config, doc, options) {
    return Ads.createRuntime({
        config,
        document: doc,
        localStorage: options.localStorage || memoryStorage(),
        sessionStorage: options.sessionStorage || memoryStorage(),
        pathname: options.pathname || (() => '/'),
        now: options.now || (() => NOW),
        mobileQuery: { matches: options.mobile !== false },
    });
}

function scriptSrcs(doc) {
    return doc.querySelectorAll('script').map((node) => node.src || '');
}

describe('ads config', () => {
    test('env overrides merge over the file and do not mutate it', () => {
        const file = fileConfig();
        const merged = Ads.mergeConfig(file, {
            ADS_ENABLED: '0',
            ADS_EVERY: '4',
            ADS_ZONE_EXOCLICK_INFEED: '42',
            ADS_ZONE_JUICYADS_MOBILE: '99',
            ADS_POPUNDER_MINUTES: '60',
            ADS_POPUNDER_COUNT: '2',
            ADS_EXCLUDE_PATHS: '/legal,/contact,/about',
        });
        assert.equal(merged.enabled, false);
        assert.equal(merged.every, 4);
        assert.equal(merged.networks.exoclick.slots.infeed.zoneId, '42');
        assert.equal(merged.networks.juicyads.slots.mobile.zoneId, '99');
        assert.equal(merged.popunder.periodMinutes, 60);
        assert.equal(merged.popunder.periodMs, 60 * 60 * 1000);
        assert.equal(merged.popunder.maxCount, 2);
        assert.deepEqual(merged.excludePaths, ['/legal', '/contact', '/about']);
        assert.equal(merged.networks.exoclick.slots.popunder.frequencyPeriod, 60);
        assert.equal(merged.networks.exoclick.slots.popunder.frequencyCount, 2);
        assert.equal(file.networks.exoclick.slots.infeed.zoneId, '6117210');
        assert.equal(file.enabled, true);
        assert.match(Ads.renderSlot(merged.networks.exoclick.slots.infeed), /data-zoneid="42"/);
        assert.doesNotMatch(Ads.renderSlot(merged.networks.exoclick.slots.infeed), /6117210/);

        assert.equal(Ads.mergeConfig(file, { ADS_ENABLED: 'off' }).enabled, false);
        assert.equal(Ads.mergeConfig(file, { ADS_ENABLED: 'no' }).enabled, false);
        assert.equal(Ads.mergeConfig({ enabled: false, sourceNetworks: { default: 'exoclick' }, networks: file.networks }, { ADS_ENABLED: '1' }).enabled, true);
        assert.equal(Ads.loadConfig({ env: {}, file: path.join(ROOT, 'config', 'missing-ads.json') }).enabled, false);
        assert.equal(Ads.loadConfig({ env: {} }).networks.exoclick.slots.popunder.zoneId, '6120276');
        assert.equal(Ads.loadConfig({ env: { ADS_ZONE_EXOCLICK_POPUNDER: '77' } }).networks.exoclick.slots.popunder.zoneId, '77');
    });

    test('master switch and per-network switch', () => {
        const file = fileConfig();
        const off = Ads.mergeConfig(file, { ADS_ENABLED: '0' });
        assert.equal(Ads.planFor(off, 'pornhub').enabled, false);
        assert.equal(Ads.planFor(off, '85po').slots.popunder, null);
        assert.equal(Ads.adsAllowed('/', off), false);

        const noJuicy = Ads.mergeConfig(file, { ADS_NETWORK_JUICYADS: '0' });
        assert.equal(Ads.networkFor(noJuicy, '85po'), null);
        assert.equal(Ads.networkFor(noJuicy, 'pornhub').id, 'exoclick');

        const noExo = Ads.mergeConfig(file, { ADS_NETWORK_EXOCLICK: '0' });
        assert.equal(Ads.networkFor(noExo, 'pornhub'), null);
        assert.equal(Ads.networkFor(noExo, '85po').id, 'juicyads');
        assert.equal(Ads.planFor(noExo, 'pornhub').slots.popunder, null);
    });
});

describe('ads placement', () => {
    test('one in-feed ad after every 6th video, including later pages', () => {
        assert.deepEqual(Ads.interleave(0, 6), []);
        assert.equal(Ads.interleave(5, 6).some((item) => item.type === 'ad'), false);
        const twelve = Ads.interleave(12, 6);
        assert.deepEqual(twelve.filter((item) => item.type === 'video').map((item) => item.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        assert.deepEqual(twelve.filter((item) => item.type === 'ad').map((item) => item.after), [5, 11]);
        assert.equal(twelve[6].type, 'ad');
        assert.equal(twelve[6].after, 5);
        assert.equal(twelve[7].type, 'video');
        assert.equal(twelve[7].index, 6);
        // The first screen renders 4 cards; the next append is what inserts the ad.
        assert.deepEqual(Ads.adsInRange(0, 4, 6), []);
        assert.deepEqual(Ads.adsInRange(4, 8, 6), [5]);
        // A later endless page keeps counting from the whole feed.
        assert.deepEqual(Ads.adsInRange(24, 48, 6), [29, 35, 41, 47]);
        assert.equal(Ads.adFollowsVideo(5, 6), true);
        assert.equal(Ads.adFollowsVideo(4, 6), false);
        assert.equal(Ads.adFollowsVideo(11, 6), true);
        assert.equal(Ads.loadConfig({ env: {} }).every, 3);
        const tighter = Ads.interleave(12, 3);
        assert.deepEqual(tighter.filter((item) => item.type === 'ad').map((item) => item.after), [2, 5, 8, 11]);
    });

    test('an ad slide suspends the current video and scrolling back resumes it', () => {
        const playing = { pausedForAd: false, currentIndex: 5 };
        assert.equal(Ads.feedSlideAction({ isAd: true, intersecting: true, ratio: 1, index: NaN }, playing), 'suspend');
        assert.equal(Ads.feedSlideAction({ isAd: true, intersecting: true, ratio: 0.4, index: NaN }, playing), 'ignore');
        assert.equal(Ads.feedSlideAction({ isAd: true, intersecting: false, ratio: 0, index: NaN }, playing), 'ignore');
        const held = { pausedForAd: true, currentIndex: 5 };
        assert.equal(Ads.feedSlideAction({ isAd: false, intersecting: true, ratio: 0.8, index: 5 }, held), 'resume');
        assert.equal(Ads.feedSlideAction({ isAd: false, intersecting: true, ratio: 0.8, index: 6 }, held), 'play');
        assert.equal(Ads.feedSlideAction({ isAd: false, intersecting: false, ratio: 0.2, index: 5 }, held), 'ignore');
        assert.equal(Ads.feedSlideAction({ isAd: false, intersecting: false, ratio: 0, index: 4 }, playing), 'leave');
        assert.equal(Ads.feedSlideAction({ isAd: false, intersecting: true, ratio: 0.8, index: 5 }, playing), 'play');
    });

    test('85po is JuicyAds only and every other source is ExoClick', () => {
        const config = Ads.loadConfig({ env: {} });
        const po = Ads.planFor(config, '85po');
        assert.equal(po.enabled, true);
        assert.equal(po.networkId, 'juicyads');
        assert.equal(po.slots.popunder.format, 'juicyads-popunder');
        assert.match(po.slots.popunder.scriptSrc, /js\.juicyads\.com\/jp\.php/);
        assert.doesNotMatch(Ads.renderSlot(po.slots.popunder), /magsrv|pemsrv|6117210/);
        assert.equal(po.slots.desktop.zoneId, '1136712');
        assert.equal(po.slots.desktop.width, 728);
        assert.equal(po.slots.desktop.height, 90);
        assert.equal(po.slots.infeed.zoneId, '1135925');
        assert.equal(po.slots.mobile.zoneId, '1135926');
        assert.equal(Ads.chromeSlot(po, true).zoneId, '1135926');
        assert.equal(Ads.chromeSlot(po, false).zoneId, '1136712');
        assert.equal(Ads.chromeSlot(po, false).width, 728);
        assert.equal(Ads.chromeSlot(po, false).height, 90);
        const juicy = `${Ads.renderSlot(po.slots.infeed)}\n${Ads.renderSlot(po.slots.desktop)}\n${Ads.renderSlot(po.slots.mobile)}`;
        assert.match(juicy, /type="text\/javascript" data-cfasync="false" async src="https:\/\/poweredby\.jads\.co\/js\/jads\.js"/);
        assert.match(juicy, /<ins id="1135925" data-width="300" data-height="250"><\/ins>/);
        assert.match(juicy, /<ins id="1136712" data-width="728" data-height="90"><\/ins>/);
        assert.match(juicy, /<ins id="1135926" data-width="300" data-height="100"><\/ins>/);
        assert.match(juicy, /\(adsbyjuicy = window\.adsbyjuicy \|\| \[\]\)\.push\(\{'adzone':1135925\}\)/);
        assert.match(juicy, /\(adsbyjuicy = window\.adsbyjuicy \|\| \[\]\)\.push\(\{'adzone':1136712\}\)/);
        assert.match(juicy, /\(adsbyjuicy = window\.adsbyjuicy \|\| \[\]\)\.push\(\{'adzone':1135926\}\)/);
        assert.doesNotMatch(juicy, /magsrv|pemsrv|6117210|6117212|6117214|6117216/);

        for (const sourceId of ['pornhub', 'tokyomotion', 'twikeep']) {
            assert.equal(Ads.planFor(config, sourceId).networkId, 'exoclick', sourceId);
        }
        assert.equal(Ads.planFor(config, '').enabled, false);
        const ph = Ads.planFor(config, 'pornhub');
        assert.equal(ph.slots.infeed.zoneId, '6117210');
        assert.equal(ph.slots.desktop.zoneId, '6117212');
        assert.equal(ph.slots.mobile.zoneId, '6117214');
        assert.equal(ph.slots.popunder.zoneId, '6120276');
        assert.equal(Ads.chromeSlot(ph, true).zoneId, '6117214');
        assert.equal(Ads.chromeSlot(ph, false).zoneId, '6117212');
        const exo = [ph.slots.infeed, ph.slots.desktop, ph.slots.mobile, ph.slots.popunder].map((slot) => Ads.renderSlot(slot)).join('\n');
        assert.match(exo, /<script async type="application\/javascript" src="https:\/\/a\.magsrv\.com\/ad-provider\.js"><\/script>/);
        assert.match(exo, /<ins class="eas6a97888e2" data-zoneid="6117210"><\/ins>/);
        assert.match(exo, /<ins class="eas6a97888e2" data-zoneid="6117212"><\/ins>/);
        assert.match(exo, /<ins class="eas6a97888e10" data-zoneid="6117214"><\/ins>/);
        assert.match(exo, /\(AdProvider = window\.AdProvider \|\| \[\]\)\.push\(\{"serve": \{\}\}\)/);
        assert.match(exo, /"ads_host":"a\.pemsrv\.com"/);
        assert.match(exo, /"syndication_host":"s\.pemsrv\.com"/);
        assert.match(exo, /"idzone":6120276/);
        assert.match(exo, /"popup_fallback":false/);
        assert.match(exo, /"popup_force":false/);
        assert.match(exo, /"chrome_enabled":true/);
        assert.match(exo, /"new_tab":false/);
        assert.match(exo, /"frequency_period":10/);
        assert.match(exo, /"frequency_count":1/);
        assert.match(exo, /"trigger_method":2/);
        assert.match(exo, /"trigger_class":"js-popunder-trigger"/);
        assert.match(exo, /"trigger_delay":0/);
        assert.match(exo, /"capping_enabled":true/);
        assert.match(exo, /"tcf_enabled":true/);
        assert.match(exo, /"only_inline":false/);
        assert.match(exo, /"agego_cross_site_enabled":true/);
        assert.doesNotMatch(exo, /"trigger_method":3/);
        assert.match(exo, /<script async type="application\/javascript" src="https:\/\/a\.pemsrv\.com\/popunder1000\.js"><\/script>/);
        assert.doesNotMatch(exo, /jads\.co|1135925|1135926|1136712/);

        const forced = Ads.mergeConfig(fileConfig(), { ADS_SOURCE_85PO: 'exoclick' });
        assert.equal(Ads.planFor(forced, '85po').networkId, 'exoclick');
    });

    test('popunder is shown at most once per 24 hours', () => {
        const slot = { zoneId: '6120276' };
        assert.equal(Ads.popunderDecision({ slot, times: [], now: NOW, periodMs: DAY, maxCount: 1 }).show, true);
        assert.equal(Ads.popunderDecision({ slot, times: [NOW - 60 * 60 * 1000], now: NOW, periodMs: DAY, maxCount: 1 }).show, false);
        assert.equal(Ads.popunderDecision({ slot, times: [NOW - DAY + 1], now: NOW, periodMs: DAY, maxCount: 1 }).show, false);
        assert.equal(Ads.popunderDecision({ slot, times: [NOW - DAY], now: NOW, periodMs: DAY, maxCount: 1 }).show, true);
        assert.equal(Ads.popunderDecision({ slot: null, times: [], now: NOW, periodMs: DAY, maxCount: 1 }).show, false);

        const store = memoryStorage();
        const key = 'twishorts.popunder';
        Ads.rememberPopunder(store, key, NOW - DAY - 5, DAY);
        Ads.rememberPopunder(store, key, NOW, DAY);
        assert.deepEqual(Ads.readPopunderTimes(store, key), [NOW]);
        assert.equal(Ads.popunderDecision({
            slot,
            times: Ads.readPopunderTimes(store, key),
            now: NOW + 1000,
            periodMs: DAY,
            maxCount: 1,
        }).show, false);
        assert.equal(Ads.popunderDecision({
            slot,
            times: Ads.readPopunderTimes(store, key),
            now: NOW + DAY,
            periodMs: DAY,
            maxCount: 1,
        }).show, true);
        assert.equal(Ads.loadConfig({ env: {} }).popunder.periodMs, 10 * 60 * 1000);
    });

    test('one video tap opens only the current network and starts the shared 10-minute cap', () => {
        const config = Ads.loadConfig({ env: {} });
        const ten = 10 * 60 * 1000;
        const local = memoryStorage();
        const exoDoc = fakeDocument();
        const exo = runtimeFor(config, exoDoc, { localStorage: local, now: () => NOW });
        exo.setSource('pornhub');
        assert.equal(exo.popunderTriggerEnabled(), true);
        assert.match(scriptSrcs(exoDoc).join(' '), /a\.pemsrv\.com\/popunder1000\.js/);
        assert.doesNotMatch(scriptSrcs(exoDoc).join(' '), /juicyads\.com\/jp\.php/);
        assert.equal(exo.onVideoTap(), true);
        assert.equal(exo.popunderTriggerEnabled(), false);
        assert.equal(exo.onVideoTap(), false);

        const juicyDoc = fakeDocument();
        const juicy = runtimeFor(config, juicyDoc, { localStorage: local, now: () => NOW + 1000 });
        juicy.setSource('85po');
        assert.equal(juicy.popunderTriggerEnabled(), false);
        assert.equal(juicyDoc.querySelector('[data-ad-popunder]'), null);
        assert.equal(juicy.onVideoTap(), false);
        assert.doesNotMatch(scriptSrcs(juicyDoc).join(' '), /juicyads\.com|pemsrv/);

        const fresh = memoryStorage();
        const poDoc = fakeDocument();
        const po = runtimeFor(config, poDoc, { localStorage: fresh, now: () => NOW });
        po.setSource('85po');
        assert.doesNotMatch(scriptSrcs(poDoc).join(' '), /jp\.php/);
        assert.equal(po.onVideoTap(), true);
        assert.match(scriptSrcs(poDoc).join(' '), /js\.juicyads\.com\/jp\.php\?c=4474z213p244u4r2p2f4x27484/);
        assert.doesNotMatch(scriptSrcs(poDoc).join(' '), /pemsrv/);
        const switched = fakeDocument();
        const back = runtimeFor(config, switched, { localStorage: fresh, now: () => NOW + 1000 });
        back.setSource('pornhub');
        assert.equal(back.popunderTriggerEnabled(), false);
        assert.equal(switched.querySelector('[data-ad-popunder]'), null);

        const opened = fakeDocument();
        const later = runtimeFor(config, opened, { localStorage: fresh, now: () => NOW + ten });
        later.setSource('pornhub');
        assert.equal(later.popunderTriggerEnabled(), true);
    });

    test('closing the sticky banner hides it for the rest of the session', () => {
        const session = memoryStorage();
        const sticky = Ads.createStickyController(session, 'twishorts.sticky');
        assert.equal(sticky.visible(), true);
        let removed = false;
        const button = {
            listeners: {},
            addEventListener(type, fn) {
                if (!this.listeners[type]) this.listeners[type] = [];
                this.listeners[type].push(fn);
            },
        };
        Ads.bindClose(button, sticky, () => { removed = true; });
        click(button);
        assert.equal(removed, true);
        assert.equal(sticky.visible(), false);
        assert.equal(session.getItem('twishorts.sticky'), '1');
        assert.equal(Ads.createStickyController(session, 'twishorts.sticky').visible(), false);
        assert.equal(Ads.createStickyController(memoryStorage(), 'twishorts.sticky').visible(), true);

        const broken = {
            getItem() { throw new Error('storage unavailable'); },
            setItem() { throw new Error('storage unavailable'); },
        };
        const fallback = Ads.createStickyController(broken, 'twishorts.sticky');
        assert.equal(fallback.visible(), true);
        fallback.dismiss();
        assert.equal(fallback.visible(), false);
    });

    test('85po desktop sticky is the 728x90 JuicyAds banner', () => {
        const config = Ads.loadConfig({ env: {} });
        const doc = fakeDocument();
        const runtime = runtimeFor(config, doc, { mobile: false });
        runtime.setSource('85po');
        const sticky = doc.querySelector('.ad-sticky');
        assert.ok(sticky);
        assert.equal(sticky.getAttribute('data-ad-zone'), '1136712');
        assert.equal(sticky.getAttribute('data-ad-slot'), 'desktop');
        assert.doesNotMatch(scriptSrcs(doc).join(' '), /magsrv|pemsrv/);
    });

    test('runtime: 85po never mounts ExoClick, and a closed banner stays down', () => {
        const config = Ads.loadConfig({ env: {} });
        const doc = fakeDocument();
        const local = memoryStorage();
        const session = memoryStorage();
        const runtime = runtimeFor(config, doc, { localStorage: local, sessionStorage: session, mobile: true });
        runtime.setSource('85po');
        const sticky = doc.querySelector('.ad-sticky');
        assert.ok(sticky);
        assert.equal(sticky.getAttribute('data-ad-zone'), '1135926');
        assert.equal(doc.querySelector('[data-ad-popunder]'), null);
        const srcs = scriptSrcs(doc).join(' ');
        assert.match(srcs, /jads\.co/);
        assert.doesNotMatch(srcs, /magsrv|pemsrv/);

        const feed = doc.createElement('div');
        doc.body.appendChild(feed);
        const first = doc.createElement('div');
        const second = doc.createElement('div');
        feed.appendChild(first);
        feed.appendChild(second);
        const ad = runtime.mountInfeed(feed, first);
        assert.equal(feed.children[0], first);
        assert.equal(feed.children[1], ad);
        assert.equal(feed.children[2], second);
        assert.equal(ad.getAttribute('data-ad-zone'), '1135925');
        assert.equal(ad.querySelector('ins').id, '1135925');
        assert.doesNotMatch(scriptSrcs(doc).join(' '), /magsrv|pemsrv/);

        runtime.setSource('pornhub');
        assert.equal(doc.querySelector('.ad-sticky').getAttribute('data-ad-zone'), '6117214');
        const pop = doc.querySelector('[data-ad-popunder]');
        assert.match(pop.text, /"idzone":6120276/);
        assert.match(pop.text, /"trigger_method":2/);
        assert.match(pop.text, /"trigger_class":"js-popunder-trigger"/);
        assert.match(scriptSrcs(doc).join(' '), /pemsrv\.com\/popunder1000\.js/);
        runtime.sync();
        assert.equal(doc.querySelectorAll('[data-ad-popunder]').length, 2);

        click(doc.querySelector('.ad-sticky-close'));
        assert.equal(doc.querySelector('.ad-sticky'), null);
        runtime.sync();
        assert.equal(doc.querySelector('.ad-sticky'), null);
        assert.equal(session.getItem('twishorts.sticky'), '1');

        runtime.setSource('85po');
        assert.equal(doc.querySelector('[data-ad-popunder]'), null);
        assert.doesNotMatch(scriptSrcs(doc).join(' '), /pemsrv|magsrv/);
        assert.equal(doc.querySelector('.ad-sticky'), null);

        const later = fakeDocument();
        const again = runtimeFor(config, later, {
            localStorage: local,
            sessionStorage: session,
            mobile: true,
            now: () => NOW + 1000,
        });
        runtime.onVideoTap();
        again.setSource('pornhub');
        assert.equal(later.querySelector('[data-ad-popunder]'), null);
        assert.equal(later.querySelector('.ad-sticky'), null);

        const nextDay = fakeDocument();
        const freshSession = memoryStorage();
        const renewed = runtimeFor(config, nextDay, {
            localStorage: local,
            sessionStorage: freshSession,
            mobile: false,
            now: () => NOW + DAY,
        });
        renewed.setSource('pornhub');
        assert.match(nextDay.querySelector('[data-ad-popunder]').text, /6120276/);
        assert.equal(nextDay.querySelector('.ad-sticky').getAttribute('data-ad-zone'), '6117212');

        const legal = fakeDocument();
        const blocked = runtimeFor(config, legal, {
            localStorage: memoryStorage(),
            sessionStorage: memoryStorage(),
            pathname: () => '/legal',
            now: () => NOW + DAY + DAY,
        });
        blocked.setSource('pornhub');
        assert.equal(blocked.mountInfeed(legal.body), null);
        assert.equal(legal.querySelector('.ad-sticky'), null);
        assert.equal(legal.querySelector('[data-ad-popunder]'), null);

        const contact = runtimeFor(config, fakeDocument(), { pathname: () => '/contact' });
        assert.equal(contact.mountInfeed(fakeDocument().body), null);

        const broken = {
            readyState: 'complete',
            location: { pathname: '/' },
            body: {},
            createElement() { throw new Error('ad script failed'); },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            write() {},
        };
        const safe = Ads.createRuntime({
            config,
            document: broken,
            localStorage: memoryStorage(),
            sessionStorage: memoryStorage(),
            pathname: () => '/',
            now: () => NOW,
            mobileQuery: { matches: true },
        });
        assert.doesNotThrow(() => safe.setSource('pornhub'));
        assert.equal(safe.mountInfeed({}), null);
    });

    function juicyLoaderNode(doc) {
        return doc.querySelectorAll('script').find((node) => /jads\.js/.test(node.src || ''));
    }

    function fireScript(node, type) {
        for (const fn of (node && node.listeners && node.listeners[type]) || []) fn();
    }

    function videoHosts(doc) {
        const feed = doc.createElement('div');
        doc.body.appendChild(feed);
        const cards = [];
        for (let i = 0; i < 3; i += 1) {
            const card = doc.createElement('div');
            feed.appendChild(card);
            cards.push(card);
        }
        return { feed, cards };
    }

    // The real loader paints whatever is queued, then forgets later pushes.
    // Fe() still paints an ins that is still empty, which is what a replay needs.
    function installJuicyLoader(win, doc, paint) {
        let calls = 0;
        win.Fe = () => {
            calls += 1;
            if (!paint) return;
            const queue = Array.isArray(win.adsbyjuicy) ? win.adsbyjuicy : [];
            for (let i = 0; i < queue.length; i += 1) {
                const item = queue[i];
                if (!item || item.adzone == null) continue;
                const zone = String(item.adzone);
                const nodes = doc.querySelectorAll('ins');
                for (let n = 0; n < nodes.length; n += 1) {
                    const ins = nodes[n];
                    if (String(ins.id) !== zone || ins.querySelector('iframe')) continue;
                    const frame = doc.createElement('iframe');
                    frame.setAttribute('src', `https://poweredby.jads.co/adshow.php?adzone=${zone}`);
                    frame.setAttribute('data-filled-by', 'loader');
                    ins.appendChild(frame);
                    break;
                }
            }
        };
        return () => calls;
    }

    async function waitFor(read) {
        const start = Date.now();
        let value = read();
        while (!value && Date.now() - start < 1000) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            value = read();
        }
        return value;
    }

    test('an in-feed juicy slot fills after the sticky loader has already run', () => {
        const config = Ads.loadConfig({ env: {} });
        const doc = fakeDocument();
        const win = { adsbyjuicy: [] };
        doc.defaultView = win;
        const runtime = runtimeFor(config, doc, { mobile: true });
        runtime.setSource('85po');
        const loader = juicyLoaderNode(doc);
        assert.ok(loader);
        const calls = installJuicyLoader(win, doc, true);
        // jads.js processes the queue once, here just the sticky banner, and
        // does not replace Array.push.
        win.Fe();
        const sticky = doc.querySelector('.ad-sticky');
        assert.ok(sticky);
        const stickyFrame = sticky.querySelector('ins').querySelector('iframe');
        assert.equal(stickyFrame.getAttribute('data-filled-by'), 'loader');
        assert.equal(stickyFrame.getAttribute('src'), 'https://poweredby.jads.co/adshow.php?adzone=1135926');
        assert.equal(win.adsbyjuicy.push, Array.prototype.push);
        fireScript(loader, 'load');

        const { feed, cards } = videoHosts(doc);
        const before = calls();
        const first = runtime.mountInfeed(feed, cards[0]);
        const second = runtime.mountInfeed(feed, cards[1]);
        const frameA = first.querySelector('iframe');
        const frameB = second.querySelector('iframe');
        assert.ok(frameA);
        assert.ok(frameB);
        assert.notEqual(frameA, frameB);
        assert.equal(frameA.getAttribute('data-filled-by'), 'loader');
        assert.equal(frameB.getAttribute('data-filled-by'), 'loader');
        assert.equal(frameA.getAttribute('src'), 'https://poweredby.jads.co/adshow.php?adzone=1135925');
        assert.equal(frameB.getAttribute('src'), 'https://poweredby.jads.co/adshow.php?adzone=1135925');
        assert.equal(first.querySelector('ins').id, '1135925');
        assert.equal(second.querySelector('ins').id, '1135925');
        assert.ok(calls() >= before + 2);

        const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
        assert.match(main, /adsRuntime\.setSource\(currentSource\.id\);[\s\S]*?clearInfeedAds\(\);[\s\S]*?backfillInfeedAds\(\);/);
        assert.match(main, /function scrollFeedBy\(direction\)/);
    });

    test('a second late juicy slot fills when the loader will not paint again', async () => {
        const config = Ads.loadConfig({ env: {} });
        const doc = fakeDocument();
        const win = { adsbyjuicy: [] };
        doc.defaultView = win;
        const runtime = runtimeFor(config, doc, { mobile: true });
        runtime.setSource('85po');
        const loader = juicyLoaderNode(doc);
        installJuicyLoader(win, doc, false);
        fireScript(loader, 'load');
        const { feed, cards } = videoHosts(doc);
        const first = runtime.mountInfeed(feed, cards[0]);
        const second = runtime.mountInfeed(feed, cards[1]);
        assert.equal(first.querySelector('iframe'), null);
        assert.equal(second.querySelector('iframe'), null);
        const frameA = await waitFor(() => first.querySelector('iframe'));
        const frameB = second.querySelector('iframe');
        assert.ok(frameA);
        assert.ok(frameB);
        assert.notEqual(frameA, frameB);
        const src = 'https://poweredby.jads.co/adshow.php?adzone=1135925';
        assert.equal(frameA.getAttribute('src'), src);
        assert.equal(frameB.getAttribute('src'), src);
        assert.equal(frameA.getAttribute('width'), '300');
        assert.equal(frameA.getAttribute('height'), '250');
        assert.equal(frameB.getAttribute('width'), '300');
        assert.equal(frameB.getAttribute('height'), '250');
        assert.equal(frameA.style.width, '300px');
        assert.equal(frameA.style.height, '250px');
        assert.equal(frameA.getAttribute('data-ad-fallback'), '1135925');
        assert.equal(frameB.getAttribute('data-ad-fallback'), '1135925');
    });

    test('a late document.write cannot replace the page', () => {
        const doc = fakeDocument();
        const keep = doc.createElement('div');
        keep.id = 'feed';
        doc.body.appendChild(keep);
        Ads.guardDocumentWrite(doc);
        doc.write('<html><body>gone</body></html>');
        assert.equal(doc.querySelector('#feed').id, 'feed');
    });

    test('legal and contact pages keep verification tags and contain no ad tags', () => {
        const banned = [
            /a\.magsrv\.com/,
            /a\.pemsrv\.com/,
            /poweredby\.jads\.co/,
            /6117210/,
            /6117212/,
            /6117214/,
            /6117216/,
            /1135925/,
            /1135926/,
            /1136712/,
            /\/src\/ads\.js/,
        ];
        for (const html of [pages.legalPage(), pages.contactPage()]) {
            for (const pattern of banned) assert.doesNotMatch(html, pattern);
            assert.match(html, /<meta name="6a97888e-site-verification" content="219cc01e9737172a570d4f1197a8f818">/);
            assert.match(html, /<meta name="juicyads-site-verification" content="be7dd67d0cb72775930e8af5f7e5462f">/);
        }
        assert.equal(Ads.adsAllowed('/legal', Ads.loadConfig({ env: {} })), false);
        assert.equal(Ads.adsAllowed('/legal/', Ads.loadConfig({ env: {} })), false);
        assert.equal(Ads.adsAllowed('/contact', Ads.loadConfig({ env: {} })), false);
        assert.equal(Ads.adsAllowed('/contact?sent=1', Ads.loadConfig({ env: {} })), false);
        assert.equal(Ads.adsAllowed('/', Ads.loadConfig({ env: {} })), true);

        const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
        assert.match(index, /<meta name="6a97888e-site-verification" content="219cc01e9737172a570d4f1197a8f818">/);
        assert.match(index, /<meta name="juicyads-site-verification" content="be7dd67d0cb72775930e8af5f7e5462f">/);
        assert.match(index, /\/src\/ads\.js\?v=/);
        const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
        assert.match(main, /querySelectorAll\('\.video-card'\)\.length/);
        assert.match(main, /adFollowsVideo\(index, adsRuntime\.every\(\)\)/);
        assert.match(main, /playCard\(index\);\s*maybeLoadMore\(index\);/);
        assert.match(main, /feedSlideAction/);
        assert.match(main, /suspendPlaybackForAd/);
        assert.match(main, /resumePlaybackAfterAd/);
        assert.match(main, /querySelectorAll\('\.video-card, \.ad-card'\)/);
        assert.match(main, /fetch\('\/api\/ads'\)/);
        assert.match(main, /a broken ad cannot stop paging or playback/);
        const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
        assert.match(server, /url\.pathname === '\/api\/ads'/);
        const css = fs.readFileSync(path.join(ROOT, 'src', 'style.css'), 'utf8');
        assert.match(css, /\.ad-card\s*\{[^}]*scroll-snap-align:\s*start/);
        assert.match(css, /\.ad-sticky\s*\{[^}]*position:\s*fixed/);
        assert.match(css, /\.ad-sticky-close/);
        assert.equal(staticPath('/config/ads.json', ROOT), null);
    });
});

describe('in-player ads', () => {
    test('pre-roll is capped by video count and by time', () => {
        const slot = { zoneId: '1' };
        let state = { videosSince: 0, shownAt: 0 };
        const every = 3;
        const seen = [];
        for (let i = 0; i < 6; i += 1) {
            const decision = Ads.prerollDecision({
                slot,
                videosSince: state.videosSince,
                shownAt: state.shownAt,
                now: 1000 + i,
                everyVideos: every,
                periodMs: 0,
            });
            seen.push(decision.show);
            state = decision.state;
        }
        assert.deepEqual(seen, [false, false, true, false, false, true]);

        const blocked = Ads.prerollDecision({
            slot,
            videosSince: 3,
            shownAt: 5000,
            now: 5000 + 1000,
            everyVideos: 3,
            periodMs: 60 * 1000,
        });
        assert.equal(blocked.show, false);
        assert.equal(blocked.reason, 'time');
        assert.equal(blocked.state.videosSince, 3);
        const later = Ads.prerollDecision({
            slot,
            videosSince: blocked.state.videosSince,
            shownAt: blocked.state.shownAt,
            now: 5000 + 60 * 1000,
            everyVideos: 3,
            periodMs: 60 * 1000,
        });
        assert.equal(later.show, true);
        assert.equal(Ads.prerollDecision({ slot: null, videosSince: 0, shownAt: 0, now: 1, everyVideos: 1, periodMs: 0 }).show, false);
    });

    test('pre-roll skip and a failed script both release playback', async () => {
        const config = Ads.loadConfig({ env: { ADS_PLAYER_PREROLL_EVERY: '1', ADS_PLAYER_PREROLL_COUNTDOWN: '5' } });
        const doc = fakeDocument();
        const timers = [];
        const runtime = Ads.createRuntime({
            config,
            document: doc,
            localStorage: memoryStorage(),
            sessionStorage: memoryStorage(),
            pathname: () => '/',
            now: () => NOW,
            schedule(fn) { timers.push(fn); return timers.length; },
            cancel() {},
        });
        const card = doc.createElement('div');
        doc.body.appendChild(card);
        const pending = runtime.playPreroll(card, 'pornhub');
        const overlay = card.querySelector('.ad-player');
        assert.ok(overlay);
        assert.equal(overlay.getAttribute('data-ad-zone'), '6117210');
        assert.match(overlay.querySelector('.ad-player-skip').textContent, /Skip/);
        click(overlay.querySelector('.ad-player-skip'));
        await pending;
        assert.equal(card.querySelector('.ad-player'), null);

        const again = doc.createElement('div');
        doc.body.appendChild(again);
        const failing = runtime.playPreroll(again, 'pornhub');
        const script = again.querySelector('script');
        assert.equal(typeof script.onerror, 'function');
        script.onerror();
        await failing;
        assert.equal(again.querySelector('.ad-player'), null);

        const timed = Ads.createRuntime({
            config: Ads.loadConfig({ env: { ADS_PLAYER_PREROLL_EVERY: '1', ADS_PLAYER_PREROLL_COUNTDOWN: '1' } }),
            document: doc,
            localStorage: memoryStorage(),
            sessionStorage: memoryStorage(),
            pathname: () => '/',
            now: () => NOW,
            schedule(fn) { timers.push(fn); return timers.length; },
            cancel() {},
        });
        const host = doc.createElement('div');
        doc.body.appendChild(host);
        const waiting = timed.playPreroll(host, 'pornhub');
        assert.ok(host.querySelector('.ad-player'));
        const start = timers.length;
        timers[timers.length - 1]();
        await waiting;
        assert.ok(timers.length >= start);
        assert.equal(host.querySelector('.ad-player'), null);
    });

    test('cancelling a post-roll does not count as a normal finish', async () => {
        assert.equal(Ads.continueAfterPlayerAd('cancel'), false);
        assert.equal(Ads.continueAfterPlayerAd('skip'), true);
        assert.equal(Ads.continueAfterPlayerAd('timeout'), true);
        assert.equal(Ads.continueAfterPlayerAd('fail'), true);
        const config = Ads.loadConfig({ env: { ADS_PLAYER_POSTROLL: '1', ADS_PLAYER_POSTROLL_COUNTDOWN: '5' } });
        const doc = fakeDocument();
        const runtime = Ads.createRuntime({
            config,
            document: doc,
            localStorage: memoryStorage(),
            sessionStorage: memoryStorage(),
            pathname: () => '/',
            now: () => NOW,
            schedule() { return 0; },
            cancel() {},
        });
        const card = doc.createElement('div');
        doc.body.appendChild(card);
        const pending = runtime.playPostroll(card, 'pornhub');
        const overlay = card.querySelector('.ad-player');
        assert.ok(overlay);
        overlay._adFinish('cancel');
        assert.equal(await pending, 'cancel');
        assert.equal(card.querySelector('.ad-player'), null);
        const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
        assert.match(main, /continueAfterPlayerAd\(reason\)/);
        assert.match(main, /ending = false/);
    });

    test('pause overlay shows over the player and hides on resume or close', () => {
        const config = Ads.loadConfig({ env: {} });
        const doc = fakeDocument();
        const runtime = Ads.createRuntime({
            config,
            document: doc,
            localStorage: memoryStorage(),
            sessionStorage: memoryStorage(),
            pathname: () => '/',
            now: () => NOW,
        });
        const card = doc.createElement('div');
        doc.body.appendChild(card);
        assert.equal(Ads.pauseOverlayDecision({ slot: null, paused: true, dismissed: false }).show, false);
        assert.equal(Ads.pauseOverlayDecision({ slot: { zoneId: '1' }, paused: false, dismissed: false }).show, false);
        runtime.showPause(card, '85po');
        const overlay = card.querySelector('.ad-player-pause');
        assert.ok(overlay);
        assert.equal(overlay.getAttribute('data-ad-zone'), '1135925');
        assert.match(Ads.renderSlot(Ads.playerSlot(config, '85po', 'pause')), /1135925/);
        assert.doesNotMatch(Ads.renderSlot(Ads.playerSlot(config, '85po', 'pause')), /magsrv|6117210/);
        runtime.hidePause(card);
        assert.equal(card.querySelector('.ad-player-pause'), null);
        runtime.showPause(card, 'pornhub');
        assert.equal(card.querySelector('.ad-player-pause').getAttribute('data-ad-zone'), '6117210');
        click(card.querySelector('.ad-player-skip'));
        assert.equal(card.querySelector('.ad-player-pause'), null);
    });

    test('player slots follow the source network and can be switched off', () => {
        const config = Ads.loadConfig({ env: {} });
        const juicy = Ads.playerSlot(config, '85po', 'preroll');
        const exo = Ads.playerSlot(config, 'pornhub', 'pause');
        assert.equal(juicy.format, 'juicyads');
        assert.equal(juicy.zoneId, '1135925');
        assert.equal(exo.format, 'exoclick-banner');
        assert.equal(exo.zoneId, '6117210');
        assert.equal(Ads.playerSlot(config, '85po', 'postroll'), null);
        assert.equal(Ads.playerSlot(config, 'tokyomotion', 'preroll').zoneId, '6117210');
        assert.doesNotMatch(Ads.renderSlot(juicy), /magsrv|pemsrv|6117210/);
        assert.doesNotMatch(Ads.renderSlot(exo), /jads\.co|1135925/);

        const tuned = Ads.mergeConfig(fileConfig(), {
            ADS_SLOT_PREROLL: '0',
            ADS_PLAYER_PREROLL_EVERY: '4',
            ADS_PLAYER_PREROLL_COUNTDOWN: '8',
            ADS_ZONE_EXOCLICK_PREROLL: '7001',
            ADS_PLAYER_POSTROLL: '1',
        });
        assert.equal(tuned.player.preroll.enabled, true);
        assert.equal(tuned.player.preroll.everyVideos, 4);
        assert.equal(tuned.player.preroll.countdownSec, 8);
        assert.equal(tuned.player.postroll.enabled, true);
        assert.equal(Ads.playerSlot(tuned, 'pornhub', 'preroll'), null);
        assert.equal(tuned.networks.exoclick.slots.preroll.zoneId, '7001');
        assert.equal(Ads.playerSlot(tuned, '85po', 'pause').zoneId, '1135925');
        assert.equal(Ads.playerSlot(Ads.mergeConfig(fileConfig(), { ADS_PLAYER_PREROLL: '0' }), 'pornhub', 'preroll'), null);
    });
});

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

function request(port, urlPath) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('the ads API applies env overrides and policy pages stay free of ads', async (t) => {
    const port = await freePort();
    const env = { ...process.env, PORT: String(port) };
    for (const key of Object.keys(env)) {
        if (key.startsWith('ADS_') || key === 'BASIC_AUTH_USER' || key === 'BASIC_AUTH_PASS' || key === 'TRUST_PROXY') delete env[key];
    }
    env.ADS_ZONE_JUICYADS_INFEED = '42';
    env.ADS_NETWORK_EXOCLICK = '0';
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
        child.stdout.on('data', (chunk) => {
            if (String(chunk).includes('Local:')) {
                clearTimeout(timer);
                resolve();
            }
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`server exited with ${code}`));
        });
    });

    const ads = await request(port, '/api/ads');
    assert.equal(ads.status, 200);
    const payload = JSON.parse(ads.body);
    assert.equal(payload.ok, true);
    assert.equal(payload.config.networks.juicyads.slots.infeed.zoneId, '42');
    assert.equal(payload.config.networks.exoclick.enabled, false);
    assert.equal(payload.config.sourceNetworks['85po'], 'juicyads');
    assert.equal(Ads.networkFor(payload.config, '85po').id, 'juicyads');
    assert.equal(Ads.networkFor(payload.config, 'pornhub'), null);

    const legal = await request(port, '/legal');
    assert.equal(legal.status, 200);
    assert.match(legal.body, /juicyads-site-verification/);
    assert.match(legal.body, /6a97888e-site-verification/);
    assert.doesNotMatch(legal.body, /magsrv|pemsrv|jads\.co|6117216|1135925|\/src\/ads\.js/);

    const home = await request(port, '/');
    assert.equal(home.status, 200);
    assert.match(home.body, /juicyads-site-verification/);
    assert.match(home.body, /6a97888e-site-verification/);
    assert.match(home.body, /\/src\/ads\.js\?v=/);

    const hidden = await request(port, '/config/ads.json');
    assert.equal(hidden.status, 404);
});
