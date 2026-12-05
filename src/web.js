export const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•' };
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const c = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(c); } catch (_) { return m; }
    }
    return named[e.toLowerCase()] != null ? named[e.toLowerCase()] : m;
  });
}

export const stripTags = (h) => decodeEntities(String(h || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

/** Readable text of an HTML page: the main content as light Markdown, plus the title. */
export function htmlToText(html) {
  let h = String(html || '');
  const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || '');
  h = h.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template|iframe|head|canvas|select|button)\b[\s\S]*?<\/\1>/gi, ' ');
  // Prefer the main content when the page marks it.
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(h) || /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(h);
  if (main && stripTags(main[1]).length > 200) h = main[1];
  h = h.replace(/<(nav|footer|header|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  h = h
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => `\n\n${'#'.repeat(Number(n))} ${stripTags(t)}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|ul|ol|table|tr|blockquote|pre|dl|dd|dt|figure|li|h[1-6])>/gi, '\n')
    .replace(/<(p|div|section|tr|blockquote|pre|table)\b[^>]*>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]*>/g, '');
  const text = decodeEntities(h).split('\n').map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n').replace(/\n{3,}/g, '\n\n').replace(/^- *\n/gm, '').replace(/\n\n(?=- )/g, '\n').trim();
  return { title, text };
}

/** Images in a page's content, as absolute addresses with their alt text (no icons, logos or trackers). */
export function pageImages(html, base, max = 8) {
  let h = String(html || '').replace(/<(script|style|noscript|nav|footer|header|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(h) || /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(h);
  if (main) h = main[1];
  const out = []; const seen = new Set();
  const re = /<img\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(h)) && out.length < max) {
    const attr = (n) => { const r = new RegExp(`\\b${n}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(m[1]); return r ? decodeEntities(r[2] != null ? r[2] : r[3]) : ''; };
    let src = attr('src') || attr('data-src') || (attr('srcset').split(',').pop() || '').trim().split(/\s+/)[0];
    if (!src || /^data:/i.test(src)) continue;
    try { src = new URL(src, base).href; } catch (_) { continue; }
    if (!/^https?:/i.test(src) || /\.svg(\?|$)|logo|icon|sprite|avatar|pixel|tracking|spacer|badge/i.test(src)) continue;
    const w = Number(attr('width')); const hgt = Number(attr('height'));
    if ((w && w < 100) || (hgt && hgt < 100)) continue;
    if (seen.has(src)) continue;
    seen.add(src);
    out.push({ src, alt: attr('alt').replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/** Image type from the first bytes, or '' if it isn't one the models can read. */
export function imageTypeOf(bytes) {
  const b = new Uint8Array(bytes.slice ? bytes.slice(0, 12) : bytes);
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return 'webp';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  return '';
}

/** Reject after `ms` milliseconds (the request itself can't be cancelled, its answer is just ignored). */
export function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(message || 'timed out'), { timeout: true })), ms); })])
    .finally(() => clearTimeout(t));
}

export const SEARX_LIST_URL = 'https://searx.space/data/instances.json';

/** Headers a browser sends; SearXNG's bot detection checks Accept, Accept-Language and Sec-Fetch-*. */
export function browserHeaders(dest) {
  return {
    'User-Agent': WEB_UA,
    Accept: dest === 'style' ? 'text/css,*/*;q=0.1' : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Dest': dest, 'Sec-Fetch-Mode': dest === 'document' ? 'navigate' : 'no-cors', 'Sec-Fetch-Site': dest === 'document' ? 'none' : 'same-origin',
    ...(dest === 'document' ? { 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1' } : {}),
  };
}

export const num0 = (...xs) => { for (const x of xs) if (typeof x === 'number' && Number.isFinite(x)) return x; return null; };

/**
 * Public SearXNG instances from searx.space that pass the bar: regular web (not Tor/I2P), A+ TLS,
 * A+ CSP (Mozilla Observatory), unmodified ("V") HTML, and searches that mostly succeed. Best first,
 * by searx.space's measured search time.
 */
export function rankSearxInstances(data) {
  const out = [];
  for (const [url, i] of Object.entries((data && data.instances) || {})) {
    if (!i || !/^https:\/\//.test(url) || (i.network_type && i.network_type !== 'normal')) continue;
    if (((i.tls || {}).grade) !== 'A+' || ((i.http || {}).grade) !== 'A+' || ((i.html || {}).grade) !== 'V') continue;
    if (i.http && i.http.status_code && i.http.status_code !== 200) continue;
    const t = i.timing || {};
    const search = t.search || {};
    const ok = num0(search.success_percentage);
    if (ok != null && ok < 80) continue;
    const ms = num0((search.all || {}).median, (search.all || {}).value, (search.all || {}).mean);
    if (ms == null) continue;
    out.push({ url: url.replace(/\/+$/, ''), search: ms, initial: num0(((t.initial || {}).all || {}).value, ((t.initial || {}).all || {}).median) });
  }
  return out.sort((a, b) => a.search - b.search);
}

/** Results from SearXNG's own results page (for instances that don't offer JSON). */
export function parseSearxHtml(html, base, images = false) {
  const out = [];
  const abs = (u) => { try { return new URL(decodeEntities(u), base).href; } catch (_) { return ''; } };
  const articles = String(html || '').split(/<article\b/i).slice(1).map((a) => a.split(/<\/article>/i)[0]);
  for (const a of articles) {
    const cls = (/^[^>]*class="([^"]*)"/i.exec(a) || [])[1] || '';
    if (!/\bresult\b/.test(cls)) continue;
    const hrefs = [...a.matchAll(/<a\b[^>]*href="([^"#][^"]*)"/gi)].map((m) => abs(m[1])).filter((u) => /^https?:/.test(u));
    if (images || /result-images/.test(cls)) {
      if (!/result-images/.test(cls)) continue;
      const image = hrefs[0];
      const alt = (/<img\b[^>]*alt="([^"]*)"/i.exec(a) || [])[1] || '';
      const page = hrefs.find((u) => u !== image && !u.startsWith(base)) || '';
      const res = (/(\d{2,5})\s*[x×]\s*(\d{2,5})/.exec(a) || []);
      if (image) out.push({ title: stripTags(alt), image, page, size: res[1] ? `${res[1]}×${res[2]}` : '' });
    } else {
      const h = /<h3\b[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(a);
      const url = h ? abs(h[1]) : hrefs[0];
      const snip = /<p\b[^>]*class="[^"]*\bcontent\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(a);
      if (url) out.push({ title: stripTags(h ? h[2] : url), url, snippet: snip ? stripTags(snip[1]) : '' });
    }
  }
  return out;
}

/** Results from DuckDuckGo's HTML page (html.duckduckgo.com). */
export function parseDuckDuckGo(html) {
  const out = [];
  const re = /<a\b([^>]*class="[^"]*result__a[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
  const marks = [];
  let m;
  while ((m = re.exec(html))) marks.push({ attrs: m[1], title: m[2], at: m.index, end: re.lastIndex });
  marks.forEach((r, i) => {
    let href = decodeEntities((/href="([^"]*)"/i.exec(r.attrs) || [])[1] || '');
    const u = /[?&]uddg=([^&]+)/.exec(href);
    if (u) { try { href = decodeURIComponent(u[1]); } catch (_) { /* keep */ } }
    if (href.startsWith('//')) href = 'https:' + href;
    if (!/^https?:\/\//i.test(href) || /duckduckgo\.com\/y\.js|[?&]ad_domain=/.test(href)) return; // ads
    const rest = html.slice(r.end, i + 1 < marks.length ? marks[i + 1].at : undefined);
    const snip = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(a|div|td)>/i.exec(rest);
    out.push({ title: stripTags(r.title), url: href, snippet: snip ? stripTags(snip[1]) : '' });
  });
  return out;
}

export const headerOf = (res, name) => {
  const h = (res && res.headers) || {};
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  return k ? String(h[k]) : '';
};
