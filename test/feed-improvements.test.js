const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

test('feed cards are indexed separately from ads and rendered in fragments', () => {
    const main = read('src', 'main.js');
    assert.match(main, /let cardNodes = \[\];\s*const liveCards = new Set\(\);/);
    assert.match(main, /function cardAt\(index\) \{\s*return cardNodes\[index\] \|\| null;/);
    assert.match(main, /function renderVideos\(list\) \{[\s\S]*?cardNodes = \[\];[\s\S]*?videoFeed\.replaceChildren\(\);[\s\S]*?videoFeed\.scrollTop = 0;[\s\S]*?document\.createDocumentFragment\(\)[\s\S]*?cardNodes\.push\(card\);[\s\S]*?setupObserver\(\);/);
    assert.match(main, /function appendCards\(\) \{[\s\S]*?const start = cardNodes\.length;[\s\S]*?document\.createDocumentFragment\(\)[\s\S]*?cardNodes\.push\(card\);/);
    assert.match(main, /function showMessage\([\s\S]*?stopAll\(\);\s*cardNodes = \[\];/);
    assert.match(main, /videoFeed\.appendChild\(fragment\);[\s\S]*?mountInfeedAfter\([^)]*videoFeed, card\)/);
    assert.match(main, /if \(leftIndex !== index\) stopCard\(cardAt\(leftIndex\)\);/);
});

test('active playback and cleanup use the live-card set and retain warm ahead cards', () => {
    const main = read('src', 'main.js');
    assert.match(main, /function stopAll\(\) \{[\s\S]*?\[\.\.\.liveCards\]\.forEach\(stopCard\);/);
    assert.match(main, /function playCard\(index\) \{[\s\S]*?\[\.\.\.liveCards\]\.forEach\(\(other\) => \{\s*const otherIndex = Number\(other\.dataset\.index\);[\s\S]*?if \(!isWarmAhead\(other, otherIndex, index\)\) stopCard\(other\);\s*else pauseRetainedCard\(other\);/);
    assert.match(main, /if \(index >= 1 && cardFlushTimer\) flushCards\(\);/);
    assert.match(main, /function mountEmbed\(card, embedUrl\) \{\s*liveCards\.add\(card\);/);
    assert.match(main, /function preloadCard\(index, offset\) \{[\s\S]*?liveCards\.add\(card\);/);
    assert.match(main, /function releaseMedia\(media\) \{\s*if \(!media\) return;\s*if \(media\.dataset\) media\.dataset\.rewinding = '';/);
});

test('settled scrolling plays only a landed video slide, never an in-feed ad', () => {
    const main = read('src', 'main.js');
    assert.match(main, /function handleFeedScrollEnd\(\) \{[\s\S]*?if \(cardNodes\.length === 0\) return;[\s\S]*?feedSlides\(\)[\s\S]*?visibleSlideIndex\(slides\)[\s\S]*?landed\.classList\.contains\('ad-card'\)[\s\S]*?Number\.isInteger\(landedIndex\)[\s\S]*?landedIndex === activePlay[\s\S]*?playCard\(landedIndex\);\s*maybeLoadMore\(landedIndex\);/);
    assert.match(main, /videoFeed\.addEventListener\('scrollend', handleFeedScrollEnd\);/);
    assert.match(main, /if \(!\('onscrollend' in videoFeed\)\)[\s\S]*?\}, 140\);/);
});

test('embed shield uses native scrolling and a small pointer tap to enter interactive mode', () => {
    const main = read('src', 'main.js');
    const shield = main.match(/function bindEmbedShield\(overlay\) \{([\s\S]*?)\n\}/);
    assert.ok(shield);
    assert.match(shield[1], /down = \{ pointerId: event\.pointerId, x: event\.clientX, y: event\.clientY \};/);
    assert.match(shield[1], /event\.pointerId !== start\.pointerId/);
    assert.match(shield[1], /Math\.hypot\(event\.clientX - start\.x, event\.clientY - start\.y\) >= 10/);
    assert.match(shield[1], /card\.classList\.add\('embed-interactive'\);\s*noteVideoTap\(\);/);
    assert.match(shield[1], /addEventListener\('pointercancel', \(\) => \{\s*down = null;/);
    assert.doesNotMatch(shield[1], /scrollTop|MouseEvent|addEventListener\('wheel'/);
});

test('single taps are delayed and double taps like without toggling playback', () => {
    const main = read('src', 'main.js');
    assert.match(main, /const DOUBLE_TAP_MS = 250;/);
    assert.match(main, /function clearSingleTap\(\)/);
    assert.match(main, /if \(lastTapTime && now - lastTapTime < DOUBLE_TAP_MS\) \{[\s\S]*?clearSingleTap\(\);[\s\S]*?likeVideo\(index, true\);/);
    assert.match(main, /singleTapTimer = setTimeout\(\(\) => \{[\s\S]*?togglePlayPause\(index\);\s*\}, DOUBLE_TAP_MS\);/);
    assert.match(main, /function stopAll\(\) \{[\s\S]*?clearSingleTap\(\);/);
    assert.match(main, /lastTapTime = 0;\s*clearSingleTap\(\);/);
});

test('autoplay, posters, and play-icon timers preserve their state on failures', () => {
    const main = read('src', 'main.js');
    assert.match(main, /playPromise\.catch\(\(err\) => \{\s*if \(err && err\.name === 'NotAllowedError'\) showPlayIcon\(index, true, true\);/);
    assert.match(main, /if \(icon\._hideTimer\) clearTimeout\(icon\._hideTimer\);[\s\S]*?icon\._hideTimer = setTimeout/);
    assert.doesNotMatch(main, /if \(media\.getAttribute\('poster'\)\) media\.removeAttribute\('poster'\);/);
});

test('storage, clipboard, and keyboard shortcuts are guarded', () => {
    const main = read('src', 'main.js');
    assert.match(main, /try \{ localStorage\.setItem\(STORAGE_SOURCE_EXPLICIT, '1'\); \} catch/);
    assert.match(main, /try \{ localStorage\.removeItem\(STORAGE_SOURCE\); \} catch/);
    assert.match(main, /navigator\.clipboard\.writeText\(url\)/);
    assert.match(main, /document\.execCommand\('copy'\)/);
    assert.match(main, /if \(event\.metaKey \|\| event\.ctrlKey \|\| event\.altKey \|\| typingTarget\(event\.target\)\) return;/);
    assert.match(read('src', 'style.css'), /\.video-feed\s*\{[^}]*overscroll-behavior-y: contain;/);
    assert.match(read('src', 'style.css'), /\.video-card\s*\{[^}]*contain: layout paint style;[^}]*content-visibility: auto;[^}]*contain-intrinsic-size: auto 100dvh;/);
    assert.doesNotMatch(read('src', 'style.css'), /\.play-icon\s*\{[^}]*backdrop-filter/);
    assert.doesNotMatch(read('src', 'style.css'), /\.action-btn \.btn-icon\s*\{[^}]*backdrop-filter/);
});
