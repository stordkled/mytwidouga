// Where the browser should fetch relayed media (/proxy/media, /proxy/playlist).
//
// The page itself can sit behind a CDN proxy that must not carry video bytes,
// so the relay can live on its own host (for example a DNS-only
// media.twishorts.stream that reaches the same app). MEDIA_ORIGIN names that
// host. Unset, empty or invalid means "same origin as the page", which is how
// tests and local runs behave.
//
// Only an origin is accepted (scheme + host + optional port): no path, query,
// credentials or fragment. https is required except for localhost, so a typo
// cannot downgrade video to plain http on the public site.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseMediaOrigin(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    let url;
    try {
        url = new URL(raw);
    } catch {
        return '';
    }
    if (url.username || url.password) return '';
    if (url.search || url.hash) return '';
    if (url.pathname && url.pathname !== '/') return '';
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return url.origin;
    return '';
}

// With a shared login, the relay refuses same-site requests from another
// host (lib/auth.js crossSiteBlocked) and drops CORS, so a separate media
// host would break playback. In that case the relay stays on the page origin.
function mediaOriginFor(env = process.env, { accessEnabled = false } = {}) {
    if (accessEnabled) return '';
    return parseMediaOrigin(env.MEDIA_ORIGIN);
}

module.exports = { parseMediaOrigin, mediaOriginFor };
