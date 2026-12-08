// Static /src files are cached for 24h. A changed file that keeps its ?v=
// is served stale and can be mixed with a newer sibling (old feed-logic.js
// beside a new main.js). Every page must name the same version, that version
// must move when the bytes move, and sw.js CACHE_NAME must move when any of
// those assets or the worker itself moves.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LOCK_PATH = path.join(__dirname, 'asset-versions.json');
const REF = /(?:src|href)=["'](\/src\/[^"'?#]+)(?:\?v=(\d+))?["']/g;

function git(args) {
    try {
        return execFileSync('git', args, {
            cwd: ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (err) {
        return null;
    }
}

function productionBase() {
    const candidates = [
        process.env.ASSET_VERSION_BASE,
        'origin/cursor/legal-contact-compliance-d604',
        'cursor/legal-contact-compliance-d604',
    ].filter(Boolean);
    for (const ref of candidates) {
        const sha = git(['rev-parse', '--verify', '--quiet', ref]);
        if (sha && sha.trim()) return ref;
    }
    return null;
}

function pageFiles() {
    const found = [];
    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'test') continue;
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(abs);
            else if (/\.(html|js)$/.test(entry.name)) found.push(abs);
        }
    }
    walk(ROOT);
    return found;
}

function referencesIn(text) {
    const refs = [];
    REF.lastIndex = 0;
    let match = REF.exec(text);
    while (match) {
        refs.push({ asset: match[1], version: match[2] || '' });
        match = REF.exec(text);
    }
    return refs;
}

function currentReferences() {
    const byAsset = new Map();
    for (const file of pageFiles()) {
        const text = fs.readFileSync(file, 'utf8');
        for (const ref of referencesIn(text)) {
            if (!byAsset.has(ref.asset)) byAsset.set(ref.asset, []);
            byAsset.get(ref.asset).push({ version: ref.version, file: path.relative(ROOT, file) });
        }
    }
    return byAsset;
}

// The git index (and so Linux/production) stores LF. A Windows working tree
// checked out with core.autocrlf has CRLF. Hash the LF form so the lock in
// asset-versions.json matches on both; any other byte change still moves it.
function toLf(bytes) {
    const out = Buffer.alloc(bytes.length);
    let n = 0;
    for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) continue;
        out[n] = bytes[i];
        n += 1;
    }
    return out.subarray(0, n);
}

function sha256Bytes(bytes) {
    return crypto.createHash('sha256').update(toLf(bytes)).digest('hex');
}

function sha256(rel) {
    return sha256Bytes(fs.readFileSync(path.join(ROOT, rel)));
}

function cacheName(text) {
    const match = /CACHE_NAME\s*=\s*['"]([^'"]+)['"]/.exec(text || '');
    return match ? match[1] : '';
}

function contentChanged(base, rel) {
    const listed = git(['cat-file', '-e', `${base}:${rel}`]);
    if (listed == null) return fs.existsSync(path.join(ROOT, rel));
    const numstat = git(['diff', '--numstat', base, '--', rel]);
    return Boolean(numstat && numstat.trim());
}

function maxBaseVersion(base, asset) {
    const grep = git(['grep', '-I', '-h', '-E', '(src|href)=["\']/src/', base, '--', '*.html', '*.js']);
    if (!grep) return null;
    let max = null;
    for (const ref of referencesIn(grep)) {
        if (ref.asset !== asset || !ref.version) continue;
        const version = Number(ref.version);
        if (max == null || version > max) max = version;
    }
    return max;
}

describe('static asset cache versions', () => {
    test('asset hashes are taken over LF bytes, so CRLF checkouts match but real edits do not', () => {
        const lf = Buffer.from('a {\n  color: red;\n}\n', 'utf8');
        const crlf = Buffer.from('a {\r\n  color: red;\r\n}\r\n', 'utf8');
        const lfHex = crypto.createHash('sha256').update(lf).digest('hex');
        assert.equal(sha256Bytes(lf), lfHex, 'LF input hashes to its plain sha256');
        assert.equal(sha256Bytes(crlf), lfHex, 'CRLF input hashes like its LF form');
        const edited = Buffer.from('a {\r\n  color: blue;\r\n}\r\n', 'utf8');
        assert.notEqual(sha256Bytes(edited), lfHex, 'a real content change still moves the hash');
        const loneCr = Buffer.from('a {\r  color: red;\r}\r', 'utf8');
        assert.notEqual(sha256Bytes(loneCr), lfHex, 'only CRLF pairs are folded, not lone CR');
    });

    test('every page uses one ?v= per /src asset, and the version tracks the bytes', () => {
        const byAsset = currentReferences();
        assert.ok(byAsset.size > 0, 'expected /src assets referenced with ?v=');
        const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
        for (const [asset, refs] of byAsset) {
            for (const ref of refs) {
                assert.ok(ref.version, `${ref.file} loads ${asset} without a ?v= cache buster`);
            }
            const versions = [...new Set(refs.map((ref) => ref.version))];
            assert.deepEqual(versions, [versions[0]], `${asset} is referenced at more than one version: ${refs.map((ref) => `${ref.file}=${ref.version}`).join(', ')}`);
            const rel = asset.replace(/^\//, '');
            assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `${asset} is referenced but missing`);
            const recorded = lock.assets && lock.assets[asset];
            assert.ok(recorded, `${asset} is missing from test/asset-versions.json`);
            assert.equal(recorded.version, versions[0], `${asset} ?v=${versions[0]} does not match the locked version ${recorded.version}`);
            const hash = sha256(rel);
            assert.equal(
                hash,
                recorded.sha256,
                `${asset} changed while staying at ?v=${versions[0]}. Bump that ?v= on every page, bump sw.js CACHE_NAME, and update test/asset-versions.json with a new version. Do not reuse ?v=${versions[0]}.`
            );
        }
        for (const asset of Object.keys(lock.assets || {})) {
            assert.ok(byAsset.has(asset), `${asset} is locked but no page references it`);
        }
    });

    test('a changed /src asset or sw.js bumps past the production ?v= and CACHE_NAME', (t) => {
        const base = productionBase();
        // The byte lock above is what every checkout runs. This extra check
        // needs the production branch (or ASSET_VERSION_BASE) in the local
        // repo. A clone that only has the PR branch still passes the suite.
        if (!base) {
            t.skip('production branch is not in this checkout');
            return;
        }
        const byAsset = currentReferences();
        let assetsChanged = false;
        for (const [asset, refs] of byAsset) {
            const version = Number(refs[0].version);
            const rel = asset.replace(/^\//, '');
            if (!contentChanged(base, rel)) continue;
            assetsChanged = true;
            const previous = maxBaseVersion(base, asset);
            assert.ok(
                previous == null || version > previous,
                `${asset} differs from ${base} but ?v=${version} is not greater than production ?v=${previous}`
            );
        }
        const workerChanged = contentChanged(base, 'sw.js');
        if (assetsChanged || workerChanged) {
            const current = cacheName(fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8'));
            const previous = cacheName(git(['show', `${base}:sw.js`]));
            assert.ok(current, 'sw.js is missing CACHE_NAME');
            assert.notEqual(current, previous, `CACHE_NAME stayed ${current} after a /src asset or sw.js change`);
            const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
            assert.equal(lock.cacheName, current);
        }
    });
});
