/* Direct-file prebuffer for 85po.
 *
 * Browsers will not stop an <video preload="auto"> download at 10 seconds.
 * Ahead cards therefore do not use the media element to fetch the file.
 * A Range request reads about ten seconds of bytes (budget from bitrate, or
 * a 1.5 Mbps default) and is aborted after that many bytes even when the
 * CDN ignores Range or drops it on a redirect. Those bytes become a blob
 * URL on the card. Swiping to the card plays that blob, so startup uses
 * the buffer already in memory. This works on mobile Safari and Chrome
 * Android because neither is asked to fetch the tail, and it does not use
 * Media Source Extensions (iOS will not append an arbitrary progressive
 * MP4 without a transmuxer).
 *
 * Tradeoffs:
 * - The blob is only a prefix. After the viewer stays 3 seconds, that one
 *   card is pointed at the full URL so playback can continue. The swap
 *   cannot keep the blob's buffer (one element, one resource), so there
 *   can be a short rebuffer at the handoff. The other cards stay capped.
 * - A prefix only decodes when the MP4 is faststart (moov before mdat).
 *   KVS get_file MP4s usually are. If the blob errors, the card drops it
 *   and the normal ladder plays the full URL.
 * - fetch() needs CORS. If the CDN does not send it, the cap is skipped
 *   and the card waits for the ladder. Nothing is sent through /proxy/media,
 *   so relay caps are unchanged.
 * - The video that is already playing the full URL is only asked to stop
 *   via preload="none" once ~10s is buffered, until the 3s dwell. WebKit
 *   usually honors that. Chrome often keeps the request it already started;
 *   leaving the card (releaseMedia + load()) is what actually aborts it.
 * - Save-Data, 2g, and 3g load metadata for the next card only.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.DirectPrebuffer = api;
}(typeof self !== 'undefined' ? self : this, () => {
    function feedLogic() {
        if (typeof module === 'object' && module.exports) return require('./feed-logic');
        return window.FeedLogic;
    }

    function headerGet(headers, name) {
        if (!headers) return '';
        if (typeof headers.get === 'function') return headers.get(name) || '';
        const value = headers[name] || headers[name.toLowerCase()] || '';
        return value == null ? '' : String(value);
    }

    // Total object size from a Range response. A 206 Content-Length is the
    // slice, not the file, so only a Content-Range total counts there.
    function contentLengthFromHeaders(headers, status) {
        const range = headerGet(headers, 'content-range');
        const match = /\/(\d+)\s*$/.exec(range);
        if (match) return Number(match[1]);
        if (status === 200) {
            const length = Number(headerGet(headers, 'content-length'));
            if (Number.isFinite(length) && length > 0) return length;
        }
        return 0;
    }

    async function readAtMost(response, budget) {
        const limit = budget > 0 ? budget : 0;
        if (!response || limit === 0) return new Uint8Array(0);
        if (!response.body || typeof response.body.getReader !== 'function') {
            const all = new Uint8Array(await response.arrayBuffer());
            return all.subarray(0, limit);
        }
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        try {
            while (received < limit) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.byteLength) continue;
                const room = limit - received;
                if (value.byteLength > room) {
                    chunks.push(value.subarray(0, room));
                    received += room;
                    break;
                }
                chunks.push(value);
                received += value.byteLength;
            }
        } finally {
            try { await reader.cancel(); } catch { /* closed already */ }
        }
        const out = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out;
    }

    async function capFetch(url, { budget, fetch: fetchImpl, signal } = {}) {
        if (!url || !(budget > 0)) return null;
        const response = await fetchImpl(url, {
            headers: { Range: `bytes=0-${budget - 1}` },
            signal,
            referrerPolicy: 'no-referrer',
        });
        if (!response || (response.status !== 200 && response.status !== 206)) {
            if (response && response.body && response.body.cancel) {
                try { await response.body.cancel(); } catch { /* ignore */ }
            }
            return null;
        }
        const bytes = await readAtMost(response, budget);
        bytes.contentLength = contentLengthFromHeaders(response.headers, response.status);
        return bytes;
    }

    async function probeContentLength(url, { fetch: fetchImpl, signal } = {}) {
        try {
            const response = await fetchImpl(url, {
                headers: { Range: 'bytes=0-0' },
                signal,
                referrerPolicy: 'no-referrer',
            });
            const total = contentLengthFromHeaders(response && response.headers, response && response.status);
            if (response && response.body && response.body.cancel) {
                try { await response.body.cancel(); } catch { /* ignore */ }
            }
            return total;
        } catch {
            return 0;
        }
    }

    function createSession(deps) {
        const fetchImpl = deps && deps.fetch;
        const createObjectURL = deps && deps.createObjectURL;
        const revokeObjectURL = deps && deps.revokeObjectURL;
        const slots = new Map();
        const epoch = new Map();
        let generation = 0;
        let primedIndex = null;

        function stampOf(index) {
            return epoch.get(index) || 0;
        }

        function drop(index) {
            epoch.set(index, stampOf(index) + 1);
            const slot = slots.get(index);
            if (!slot) return;
            if (slot.controller) slot.controller.abort();
            if (slot.blobUrl && revokeObjectURL) {
                revokeObjectURL(slot.blobUrl);
                slot.blobUrl = null;
            }
            slots.delete(index);
        }

        function sameBlob(index, url) {
            const slot = slots.get(index);
            return Boolean(slot && slot.url === url && slot.blobUrl && slot.action === 'cap' && !slot.promoted);
        }

        return {
            currentIndex() {
                return primedIndex;
            },
            note(index) {
                primedIndex = index;
            },
            get(index) {
                return slots.get(index) || null;
            },
            release(slot) {
                if (!slot) return;
                for (const [index, current] of slots) {
                    if (current === slot) drop(index);
                }
            },
            releaseIndex(index) {
                drop(index);
            },
            cancelAll() {
                for (const index of [...slots.keys()]) drop(index);
            },
            // decision comes from FeedLogic.directPrebufferDecision. describe()
            // resolves one card to { url, durationSec, eligible }.
            async sync({ decision, mediaAt, describe, onSlot, currentIndex }) {
                const token = ++generation;
                this.note(currentIndex);
                const live = new Set();
                for (const action of decision.actions) {
                    if (action.action !== 'cancel') live.add(action.index);
                }
                for (const index of [...slots.keys()]) {
                    if (!live.has(index)) drop(index);
                }
                const tasks = decision.actions.map((action) => this.apply(action, {
                    token,
                    mediaAt,
                    describe,
                    onSlot,
                    currentIndex,
                    capSeconds: decision.capSeconds,
                }));
                await Promise.all(tasks);
            },
            async apply(action, { token, mediaAt, describe, onSlot, currentIndex, capSeconds }) {
                const finish = (slot) => {
                    if (token !== generation) return;
                    if (onSlot) onSlot(action.index, slot || null);
                };
                if (action.action === 'cancel') {
                    drop(action.index);
                    const media = mediaAt(action.index);
                    if (media && media.dataset && media.dataset.prebufferBlob) {
                        media.removeAttribute('src');
                        media.preload = 'none';
                        if (typeof media.load === 'function') media.load();
                        media.dataset.prebufferBlob = '';
                    }
                    finish(null);
                    return;
                }
                if (action.action === 'metadata') {
                    drop(action.index);
                    if (action.index === currentIndex) {
                        finish(null);
                        return;
                    }
                    const info = await describe(action.index);
                    if (token !== generation || !info || !info.eligible || !info.url) return;
                    const media = mediaAt(action.index);
                    if (media) {
                        media.preload = 'metadata';
                        if (media.getAttribute('src') !== info.url) media.src = info.url;
                    }
                    const slot = { url: info.url, action: 'metadata' };
                    slots.set(action.index, slot);
                    finish(slot);
                    return;
                }
                if (action.action === 'full') {
                    const media = mediaAt(action.index);
                    const existing = slots.get(action.index);
                    if (media) {
                        if (media.dataset) media.dataset.prebufferFull = '1';
                        media.preload = 'auto';
                    }
                    if (existing && existing.blobUrl && media && media.getAttribute('src') === existing.blobUrl && !existing.promoted) {
                        const info = await describe(action.index);
                        if (token !== generation || !info || !info.url) return;
                        const resumeAt = Number(media.currentTime) || 0;
                        // Captured before src changes. An explicit pause must
                        // survive the handoff to the full file.
                        const wasPaused = Boolean(media.paused);
                        existing.promoted = true;
                        existing.action = 'full';
                        const blobUrl = existing.blobUrl;
                        media.preload = 'auto';
                        media.src = info.url;
                        const restore = () => {
                            if (resumeAt > 0.25) {
                                try { media.currentTime = resumeAt; } catch { /* not seekable yet */ }
                            }
                            if (!wasPaused && typeof media.play === 'function') {
                                const pending = media.play();
                                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
                            }
                            if (revokeObjectURL && existing.blobUrl) {
                                revokeObjectURL(existing.blobUrl);
                                existing.blobUrl = null;
                            }
                        };
                        if (typeof media.addEventListener === 'function') {
                            media.addEventListener('loadedmetadata', restore, { once: true });
                        } else {
                            restore();
                        }
                        if (media.dataset) media.dataset.prebufferBlob = '';
                        finish(existing);
                        // The blob URL is still the element's resource until
                        // loadedmetadata. Keep it revocable from restore().
                        existing.blobUrl = blobUrl;
                        return;
                    }
                    finish(existing || { action: 'full', promoted: true });
                    return;
                }
                if (action.action !== 'cap' || !(capSeconds > 0)) return;
                // The card on screen is played by the ladder. Capping it here
                // would open a second download of the file it is already playing.
                if (action.index === currentIndex) {
                    const existing = slots.get(action.index);
                    if (existing && existing.blobUrl) finish(existing);
                    return;
                }
                // This card is off screen but its buffer stays. If it was the
                // one just playing (a backward swipe), pause it so it does
                // not keep running beside the new card.
                const held = mediaAt(action.index);
                if (held && !held.paused && typeof held.pause === 'function') held.pause();
                const stamp = stampOf(action.index);
                const info = await describe(action.index);
                if (token !== generation || stamp !== stampOf(action.index)) return;
                if (!info || !info.eligible || !info.url) {
                    finish(null);
                    return;
                }
                if (sameBlob(action.index, info.url)) {
                    finish(slots.get(action.index));
                    return;
                }
                const controller = new AbortController();
                const slot = {
                    url: info.url,
                    action: 'cap',
                    controller,
                    blobUrl: null,
                    promoted: false,
                    token,
                };
                const previous = slots.get(action.index);
                if (previous && previous !== slot) drop(action.index);
                // drop() bumps the epoch. This slot belongs to the new one.
                const owned = stampOf(action.index);
                slots.set(action.index, slot);
                let contentLength = 0;
                if (info.durationSec > 0) {
                    contentLength = await probeContentLength(info.url, { fetch: fetchImpl, signal: controller.signal });
                }
                if (token !== generation || owned !== stampOf(action.index) || controller.signal.aborted) return;
                const budget = feedLogic().byteBudgetForSeconds({
                    durationSec: info.durationSec,
                    contentLength,
                    capSeconds,
                });
                let bytes = null;
                try {
                    bytes = await capFetch(info.url, { budget, fetch: fetchImpl, signal: controller.signal });
                } catch (err) {
                    if (err && err.name === 'AbortError') return;
                    return;
                }
                if (!bytes || token !== generation || owned !== stampOf(action.index) || controller.signal.aborted || slots.get(action.index) !== slot) return;
                const blob = new Blob([bytes], { type: 'video/mp4' });
                slot.blobUrl = createObjectURL(blob);
                slot.bytes = bytes.byteLength;
                const media = mediaAt(action.index);
                if (media) {
                    const currentSrc = media.getAttribute('src');
                    // Don't replace a full URL the ladder already started.
                    if (!currentSrc || currentSrc === slot.blobUrl) {
                        media.preload = 'auto';
                        media.src = slot.blobUrl;
                        if (media.dataset) media.dataset.prebufferBlob = slot.blobUrl;
                    }
                }
                finish(slot);
            },
        };
    }

    return {
        contentLengthFromHeaders,
        readAtMost,
        capFetch,
        probeContentLength,
        createSession,
    };
}));
