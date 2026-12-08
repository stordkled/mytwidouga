const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Logic = require('../src/feed-logic');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

test('keepRecent identifies only the immediately previous card', () => {
    assert.equal(Logic.keepRecent(4, 5), true);
    assert.equal(Logic.keepRecent(5, 5), false);
    assert.equal(Logic.keepRecent(3, 5), false);
});

test('landedCardIndex rounds and clamps scroll positions safely', () => {
    assert.equal(Logic.landedCardIndex(0, 800, 4), 0);
    assert.equal(Logic.landedCardIndex(1199, 800, 4), 1);
    assert.equal(Logic.landedCardIndex(9999, 800, 4), 3);
    assert.equal(Logic.landedCardIndex(-100, 800, 4), 0);
    for (const args of [[0, 0, 4], [0, -1, 4], [NaN, 800, 4], [100, 800, 0]]) {
        assert.equal(Logic.landedCardIndex(...args), 0);
    }
});

test('feed lifecycle uses indexed cards, tracked media, and debounced landing updates', () => {
    const main = read('src', 'main.js');
    assert.match(main, /let cardNodes = \[\];/);
    assert.match(main, /const liveCards = new Set\(\);/);
    assert.match(main, /function cardAt\(index\) \{\s*return cardNodes\[index\] \|\| null;/);
    assert.match(main, /for \(const other of \[\.\.\.liveCards\]\)/);
    assert.match(main, /otherIndex !== index && !isWarmAhead\(other, otherIndex, index\)/);
    assert.match(main, /Logic\.landedCardIndex\(videoFeed\.scrollTop, videoFeed\.clientHeight, cardNodes\.length\)/);
    assert.match(main, /setTimeout\(handleFeedScrollEnd, 140\)/);
    assert.match(main, /if \(index >= 1 && cardFlushTimer\) flushCards\(\)/);
    assert.match(main, /function preloadResolveAhead\(index\)/);
    assert.match(main, /resolvePlayback\(ahead, false\)\.catch\(\(\) => \{\}\)/);
    assert.match(main, /card\.classList\.add\('embed-interactive'\)/);
    assert.match(main, /function showMessage[\s\S]*?stopAll\(\);\s*cardNodes = \[\];/);
    assert.doesNotMatch(main, /videoFeed\.scrollTop\s*[-+]=\s*dy/);
    assert.doesNotMatch(main, /new MouseEvent\('click'/);
    assert.doesNotMatch(main, /addEventListener\('wheel'/);
    assert.doesNotMatch(main, /card\._warmEmbed = true/);
});

test('playback and interaction regressions have defensive guards', () => {
    const main = read('src', 'main.js');
    assert.match(main, /other\._recentUrl = recentUrl/);
    assert.match(main, /card\._recentUrl/);
    assert.match(main, /DOUBLE_TAP_MS = 250/);
    assert.match(main, /clearSingleTap\(\)/);
    assert.match(main, /err\.name === 'NotAllowedError'/);
    assert.match(main, /media\.dataset\.rewinding = ''/);
    assert.doesNotMatch(main, /removeAttribute\('poster'\)/);
    assert.match(main, /navigator\.clipboard\.writeText\(url\)/);
    assert.match(main, /document\.execCommand\('copy'\)/);
    assert.match(main, /event\.metaKey \|\| event\.ctrlKey \|\| event\.altKey/);
    assert.match(main, /localStorage\.removeItem\(STORAGE_SOURCE\)/);
});

test('scroll, overlay, cache and asset updates avoid expensive filters', () => {
    const css = read('src', 'style.css');
    const html = read('index.html');
    const sw = read('sw.js');
    assert.match(css, /overscroll-behavior-y: contain;/);
    assert.match(css, /contain: layout paint style;\s*content-visibility: auto;\s*contain-intrinsic-size: auto 100dvh;/);
    assert.match(css, /background: rgba\(0,0,0,0\.56\)/);
    assert.match(css, /background: rgba\(18,18,18,0\.72\)/);
    assert.match(css, /background: rgba\(0,0,0,0\.45\)/);
    assert.doesNotMatch(css, /\.play-icon\s*\{[^}]*backdrop-filter/);
    assert.doesNotMatch(css, /\.ranking-badge\s*\{[^}]*backdrop-filter/);
    assert.doesNotMatch(css, /\.action-btn \.btn-icon\s*\{[^}]*backdrop-filter/);
    assert.match(html, /style\.css\?v=12/);
    assert.match(html, /feed-logic\.js\?v=16/);
    assert.match(html, /main\.js\?v=16/);
    assert.match(sw, /twivideo-shorts-v13/);
    assert.match(sw, /caches\.match\(request, \{ ignoreSearch: true \}\)/);
});
