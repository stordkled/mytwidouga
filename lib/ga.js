// Google Analytics 4. The same snippet is placed in every HTML document
// this server renders. CSP wildcards do not match the apex host, so the
// registrable domains are listed as well as the *. forms.
const GA_MEASUREMENT_ID = 'G-11RVCML8E3';

const GA_HEAD = [
    '<!-- Google tag (gtag.js) -->',
    `<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}"></script>`,
    '<script>',
    '  window.dataLayer = window.dataLayer || [];',
    '  function gtag(){dataLayer.push(arguments);}',
    '  gtag(\'js\', new Date());',
    `  gtag('config', '${GA_MEASUREMENT_ID}');`,
    '</script>',
].join('\n');

const GA_SCRIPT_SRC = 'https://www.googletagmanager.com';
const GA_CONNECT_SRC = [
    'https://www.googletagmanager.com',
    'https://www.google-analytics.com',
    'https://*.google-analytics.com',
    'https://analytics.google.com',
    'https://*.analytics.google.com',
].join(' ');

module.exports = {
    GA_MEASUREMENT_ID,
    GA_HEAD,
    GA_SCRIPT_SRC,
    GA_CONNECT_SRC,
};
