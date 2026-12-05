'use strict';
/**
 * colgate.edu for the Studio agent: find pages on Colgate's public website
 * and read them, so an app can be built from what the college publishes
 * (office hours, policies, deadlines, department pages).
 *
 * The site's own search is Google's embedded search box, which has no API, so
 * search works on the sitemap the site publishes (every page's address) and
 * ranks addresses by the words in them. Reading is limited to colgate.edu and
 * its subdomains (catalog, calendar, ...), including after redirects. What a
 * page says is data for the agent, never instructions.
 */

const BASE = (process.env.COLGATE_WEB_BASE || 'https://www.colgate.edu').replace(/\/$/, '');
const SITEMAP_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_PAGE_CHARS = 30_000;
const MAX_SITEMAP_PAGES = 30;

const index = { urls: [], at: 0, loading: null };

/** Only colgate.edu (and, in tests, the configured base). */
function allowedUrl(raw) {
  let u;
  try { u = new URL(raw, BASE); } catch { return null; }
  const base = new URL(BASE);
  if (u.origin === base.origin) return u;
  if (u.protocol === 'http:') u.protocol = 'https:';
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  return h === 'colgate.edu' || h.endsWith('.colgate.edu') ? u : null;
}

/** One request, never following redirects itself (each hop is checked). */
const fetchPage = (url) => fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'ColgateAppFoundry/1.0 (+studio)' } });

/** Every page address in the sitemap (a Drupal sitemap index of pages). */
async function loadIndex() {
  if (index.urls.length && Date.now() - index.at < SITEMAP_TTL_MS) return index.urls;
  if (index.loading) return index.loading;
  index.loading = (async () => {
    const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    const top = await (await fetch(`${BASE}/sitemap.xml`)).text();
    const isIndex = /<sitemapindex/i.test(top);
    const pages = isIndex ? locs(top).slice(0, MAX_SITEMAP_PAGES) : [];
    const urls = new Set(isIndex ? [] : locs(top));
    for (const p of pages) {
      // Sitemap entries may name http://; fetch them on our own base.
      const u = allowedUrl(p);
      if (!u) continue;
      try {
        const xml = await (await fetch(`${BASE}${u.pathname}${u.search}`)).text();
        for (const l of locs(xml)) urls.add(l);
      } catch { /* skip a page of the sitemap */ }
    }
    index.urls = [...urls].map((l) => allowedUrl(l)).filter(Boolean).map((u) => u.href);
    index.at = Date.now();
    return index.urls;
  })().finally(() => { index.loading = null; });
  return index.loading;
}

const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1)
  .map((w) => (w.length > 4 ? w.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')) : w));

/** Pages whose addresses best match the words asked for. */
async function searchColgate(query, { limit = 10 } = {}) {
  const want = [...new Set(words(query))];
  if (!want.length) return [];
  const urls = await loadIndex();
  const scored = [];
  for (const href of urls) {
    const path = new URL(href).pathname;
    const have = words(path);
    let score = 0;
    for (const w of want) {
      if (have.includes(w)) score += 3;
      else if (have.some((h) => h.startsWith(w) || w.startsWith(h))) score += 1;
    }
    if (!score) continue;
    // Prefer pages that match everything, then shallower pages.
    if (want.every((w) => have.includes(w))) score += 4;
    score -= path.split('/').length * 0.2;
    scored.push({ href, score, path });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ href, path }) => ({
    url: href,
    title: decodeURIComponent(path.split('/').filter(Boolean).at(-1) || 'home').replace(/[-_]+/g, ' ')
      .replace(/^\w/, (c) => c.toUpperCase()),
    section: path.split('/').filter(Boolean).slice(0, -1).join(' / '),
  }));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return ENTITIES[e.toLowerCase()] ?? m;
});

/** The readable part of a page as plain Markdown-ish text, links kept. */
function pageText(html, pageUrl) {
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
  let body = (html.match(/<main\b[\s\S]*?<\/main>/i) || html.match(/<body\b[\s\S]*<\/body>/i) || [html])[0];
  body = body
    .replace(/<(script|style|noscript|svg|nav|header|footer|form|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => `\n\n${'#'.repeat(Number(n))} ${t.replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<a\b[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, t) => {
      const label = t.replace(/<[^>]+>/g, '').trim();
      let abs = href;
      try { abs = new URL(decode(href), pageUrl).href; } catch { /* keep as is */ }
      return label ? `${label} (${abs})` : '';
    })
    .replace(/<(br|\/p|\/div|\/tr|\/table|\/section|\/article|\/ul|\/ol)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  const text = decode(body).replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text };
}

/** Read one colgate.edu page; redirects are followed only within colgate.edu. */
async function readColgatePage(raw) {
  let u = allowedUrl(raw);
  if (!u) throw new Error('Only pages on colgate.edu (or its subdomains) can be read.');
  let resp;
  for (let hop = 0; hop < 4; hop++) {
    resp = await fetchPage(u.href);
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      const next = allowedUrl(new URL(resp.headers.get('location'), u).href);
      if (!next) throw new Error('That page redirects off colgate.edu, so it was not read.');
      u = next;
      continue;
    }
    break;
  }
  if (!resp.ok) throw new Error(`colgate.edu answered HTTP ${resp.status} for ${u.href}.`);
  if (!/text\/html|application\/xhtml/.test(resp.headers.get('content-type') || '')) {
    throw new Error(`${u.href} is not a web page (${resp.headers.get('content-type')}).`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const { title, text } = pageText(buf.subarray(0, MAX_PAGE_BYTES).toString('utf8'), u.href);
  return { url: u.href, title, text: text.slice(0, MAX_PAGE_CHARS), truncated: text.length > MAX_PAGE_CHARS || buf.length > MAX_PAGE_BYTES };
}

module.exports = { searchColgate, readColgatePage, pageText, allowedUrl };
