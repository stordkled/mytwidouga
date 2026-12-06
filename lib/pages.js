const { GA_HEAD } = require('./ga');
const EXOCLICK_META = '<meta name="6a97888e-site-verification" content="219cc01e9737172a570d4f1197a8f818">';
const JUICYADS_META = '<meta name="juicyads-site-verification" content="be7dd67d0cb72775930e8af5f7e5462f">';

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function layout({ title, canonical, description, main }) {
    const desc = description || title;
    const safeTitle = escapeHtml(title);
    const safeDesc = escapeHtml(desc);
    const safeUrl = escapeHtml(canonical);
    return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  ${EXOCLICK_META}
  ${JUICYADS_META}
  ${GA_HEAD}
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <meta name="rating" content="adult" />
  <meta name="robots" content="index, follow" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <link rel="canonical" href="${safeUrl}" />
  <meta property="og:type" content="website" />
  <meta property="og:locale" content="ja_JP" />
  <meta property="og:site_name" content="TWIVIDEO Shorts" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:url" content="${safeUrl}" />
  <meta property="og:image" content="https://twishorts.stream/icons/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="https://twishorts.stream/icons/og.png" />
  <link rel="icon" href="/icons/icon-192.png" />
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #000;
      color: #fff;
      font-family: Inter, "Noto Sans JP", -apple-system, BlinkMacSystemFont, sans-serif;
      line-height: 1.6;
    }
    a { color: #ff8aa3; }
    a:hover, a:focus-visible { color: #fff; }
    .topbar, .site-footer {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 16px;
      align-items: center;
      padding: 14px 16px;
      background: #0a0a0a;
    }
    .topbar { border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
    .site-footer {
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      margin-top: 16px;
    }
    .topbar a, .site-footer a {
      color: rgba(255, 255, 255, 0.88);
      font-size: 14px;
      font-weight: 700;
      text-decoration: none;
      padding: 8px 2px;
    }
    main { max-width: 42rem; margin: 0 auto; padding: 28px 16px 48px; }
    h1 { font-size: 1.7rem; line-height: 1.25; margin: 0 0 12px; }
    h2 { font-size: 1.25rem; line-height: 1.3; margin: 2rem 0 0.6rem; }
    h3 { font-size: 1.05rem; margin: 1.4rem 0 0.4rem; }
    p, li { color: rgba(255, 255, 255, 0.86); }
    ol, ul { padding-left: 1.2rem; }
    label { display: block; font-weight: 700; margin: 16px 0 6px; }
    input, select, textarea {
      width: 100%;
      font: inherit;
      font-size: 16px;
      color: #fff;
      background: #111;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 10px;
      padding: 12px;
    }
    textarea { min-height: 160px; resize: vertical; }
    button {
      margin-top: 18px;
      font: inherit;
      font-weight: 700;
      color: #fff;
      background: linear-gradient(135deg, #ff2d55, #ff6b8a);
      border: 0;
      border-radius: 999px;
      padding: 12px 28px;
      min-height: 44px;
      cursor: pointer;
    }
    .hp {
      position: absolute;
      left: -10000px;
      width: 1px;
      height: 1px;
      overflow: hidden;
    }
    .hp input {
      width: 1px;
      height: 1px;
      min-height: 0;
      padding: 0;
      border: 0;
    }
    .banner {
      padding: 12px 14px;
      border-radius: 10px;
      margin: 0 0 16px;
    }
    .banner.ok { background: rgba(80, 180, 120, 0.16); color: #c8f5d4; }
    .banner.err { background: rgba(255, 45, 85, 0.16); color: #ffc2ce; }
    .hint { color: rgba(255, 255, 255, 0.62); font-size: 0.95rem; }
  </style>
</head>
<body>
  <nav class="topbar" aria-label="Policies">
    <a href="/">Home</a>
    <a href="/legal">Legal</a>
    <a href="/contact">Contact</a>
  </nav>
  <main>
    ${main}
  </main>
  <footer class="site-footer">
    <a href="/">Home</a>
    <a href="/legal">2257 &amp; DMCA</a>
    <a href="/contact">Contact</a>
  </footer>
</body>
</html>
`;
}

function legalPage() {
    return layout({
        title: '2257とDMCA｜TWIVIDEO Shorts',
        description: 'TWIVIDEO Shortsの18 U.S.C. 2257免除声明とDMCAポリシーです。苦情はお問い合わせフォームから送れます。',
        canonical: 'https://twishorts.stream/legal',
        main: `
    <h1>2257 and DMCA</h1>
    <p>This page is the 18 U.S.C. § 2257 exemption statement and the copyright policy for TWIVIDEO Shorts (<a href="https://twishorts.stream/">twishorts.stream</a>). The site is for adults 18 or older. Complaints are accepted only through the <a href="/contact">contact form</a>.</p>

    <h2 id="section-2257">18 U.S.C. § 2257 and § 2257A exemption statement</h2>
    <p>TWIVIDEO Shorts does not produce content. The operator is not a primary or secondary producer of any visual depiction available here. The operator does not film, record, or upload videos.</p>
    <p>All videos on this site are embedded from third-party platforms. The platform currently used is Pornhub. Uploaders and performers on those platforms are age-verified by the platforms. Custodian-of-records information for those depictions is held by those platforms and by the original producers, not by this site.</p>
    <p>Pornhub publishes its own statement at <a href="https://www.pornhub.com/information/2257" rel="noopener noreferrer">pornhub.com/information/2257</a>.</p>
    <h3>Zero tolerance for content involving minors</h3>
    <p>This site has zero tolerance for content involving minors. Any sexual content involving a person under 18 is illegal and is not allowed here. If you believe an embedded video involves a minor, report it immediately through the <a href="/contact">contact form</a> and choose type “2257”. Include the page URL and any other details that help us find the item.</p>
    <p>We respond by removing or blocking the embedded item so it no longer plays on this site, and we report that URL to the platform it came from. Do not download or copy the material.</p>

    <h2 id="dmca">DMCA policy</h2>
    <p>TWIVIDEO Shorts respects copyright. This site does not host the video files. It embeds videos that third-party platforms host. If you believe an embedded item infringes a copyright you own, send a takedown notice through the <a href="/contact">contact form</a> and choose type “DMCA”. Notices sent anywhere else are not received by this site.</p>
    <h3>What a takedown notice must include</h3>
    <p>Put every item below in the message (use the URL field for the link):</p>
    <ol>
      <li>Your physical or electronic signature. A typed full legal name is enough.</li>
      <li>Identification of the copyrighted work you claim has been infringed. If the notice covers many works, include a representative list.</li>
      <li>Identification of the material you claim is infringing, and information reasonably sufficient for us to locate it. The URL of the page on this site, and the third-party video address or id, are enough.</li>
      <li>Your contact information: name, mailing address, telephone number, and email address. The form collects your name and email. Put the mailing address and telephone number in the message.</li>
      <li>A statement that you have a good-faith belief that use of the material in the manner complained of is not authorized by the copyright owner, its agent, or the law.</li>
      <li>A statement that the information in the notice is accurate, and under penalty of perjury, that you are the copyright owner or are authorized to act for the owner.</li>
    </ol>
    <p>A notice that leaves these out may be rejected. We respond to a valid notice by removing or blocking the embedded item, so it is no longer available on this site. We cannot delete the copy stored by the third-party platform. You may also need to notify that platform. Pornhub’s own notice page is <a href="https://www.pornhub.com/information/dmca" rel="noopener noreferrer">pornhub.com/information/dmca</a>.</p>
    <h3>Counter-notice</h3>
    <p>If you believe an embedded item was removed or blocked because of mistake or misidentification, send a counter-notice through the same <a href="/contact">contact form</a> (type “DMCA”). Include:</p>
    <ol>
      <li>Your physical or electronic signature.</li>
      <li>Identification of the material that was removed or blocked, and the URL where it appeared.</li>
      <li>A statement under penalty of perjury that you have a good-faith belief that the material was removed or blocked as a result of mistake or misidentification.</li>
      <li>Your name, mailing address, and telephone number, and a statement that you consent to the jurisdiction of the federal district court for the judicial district in which your address is located (or, if you are outside the United States, for any judicial district in which the operator may be found), and that you will accept service of process from the person who sent the original notice.</li>
    </ol>
    <p>After a valid counter-notice, we may restore the embedded item no sooner than 10 business days and no later than 14 business days, unless the person who sent the original notice tells us they have filed a court action to restrain the activity.</p>
    <h3>Repeat infringers</h3>
    <p>This site does not accept uploads from visitors. It is our policy to block an embedded item that is the subject of a valid takedown notice. An item, uploader, or third-party source that is the subject of repeated valid notices stays blocked, and further items from that source may be blocked as well.</p>
    <h3>Where to send a notice</h3>
    <p>Send 2257 reports, DMCA notices, counter-notices, and other complaints through the <a href="/contact">contact form</a>. That form is the only intake this site provides.</p>
        `,
    });
}

function contactPage({ sent = false, error = '', values = {} } = {}) {
    const selected = escapeHtml(values.type || '');
    const option = (id, label) => `<option value="${id}"${selected === id ? ' selected' : ''}>${label}</option>`;
    const banner = [
        sent ? '<p class="banner ok" role="status">Your message has been received. If you reported an embedded video, we will review it and can remove or block that item on this site.</p>' : '',
        error ? `<p class="banner err" role="alert">${escapeHtml(error)}</p>` : '',
    ].join('');
    return layout({
        title: 'お問い合わせ｜TWIVIDEO Shorts',
        description: 'DMCA・2257・その他の苦情をTWIVIDEO Shortsへ送るお問い合わせフォームです。',
        canonical: 'https://twishorts.stream/contact',
        main: `
    <h1>Contact</h1>
    <p class="hint">Use this form for a DMCA notice, a counter-notice, a 2257 report, or another complaint. The required parts of a notice are listed on the <a href="/legal">legal page</a>. We reply to the email address you enter.</p>
    ${banner}
    <form method="post" action="/contact" accept-charset="utf-8" autocomplete="off">
      <label for="name">Name</label>
      <input id="name" name="name" type="text" required maxlength="200" autocomplete="name" value="${escapeHtml(values.name || '')}">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required maxlength="254" autocomplete="email" value="${escapeHtml(values.email || '')}">
      <label for="type">Type</label>
      <select id="type" name="type" required>
        <option value="" disabled${selected ? '' : ' selected'}>Choose one</option>
        ${option('dmca', 'DMCA')}
        ${option('2257', '2257')}
        ${option('abuse', 'Abuse')}
        ${option('other', 'Other')}
      </select>
      <label for="url">URL <span class="hint">(optional)</span></label>
      <input id="url" name="url" type="url" maxlength="2000" inputmode="url" placeholder="https://" value="${escapeHtml(values.url || '')}">
      <label for="message">Message</label>
      <textarea id="message" name="message" required maxlength="8000">${escapeHtml(values.message || '')}</textarea>
      <div class="hp" aria-hidden="true">
        <label for="hp_field">Leave blank</label>
        <input id="hp_field" name="hp_field" type="text" tabindex="-1" autocomplete="off" value="">
      </div>
      <button type="submit">Send</button>
    </form>
        `,
    });
}

module.exports = { legalPage, contactPage, escapeHtml, EXOCLICK_META };
