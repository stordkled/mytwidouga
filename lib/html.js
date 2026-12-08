const { parse } = require('node-html-parser');

function loadHtml(html) {
    return parse(html || '', { blockTextElements: { script: true, noscript: true, style: true } });
}

function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function absUrl(href, base) {
    if (!href) return '';
    try {
        return new URL(href, base).href;
    } catch {
        return '';
    }
}

function decodeEntities(value) {
    return String(value || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

function tagAttr(tag, name) {
    const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(tag);
    return match ? decodeEntities(match[2]) : '';
}

// First meta content for a property or name, then the document title.
function openGraph(html) {
    const text = String(html || '');
    const found = {};
    for (const tag of text.match(/<meta\b[^>]*>/gi) || []) {
        const key = tagAttr(tag, 'property') || tagAttr(tag, 'name');
        const content = cleanText(tagAttr(tag, 'content'));
        if (!key || !content || found[key]) continue;
        found[key] = content;
    }
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text);
    return {
        title: found['og:title'] || cleanText(decodeEntities(title ? title[1] : '')),
        image: found['og:image'] || '',
        url: found['og:url'] || '',
    };
}

module.exports = { loadHtml, cleanText, absUrl, openGraph };
