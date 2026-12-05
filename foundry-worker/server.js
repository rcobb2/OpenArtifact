'use strict';
/**
 * Foundry worker: the one place untrusted things are opened.
 *
 * Two jobs, both of which run code or parsers written by someone else's bytes:
 *
 *   POST /render   Open a single-file HTML app in headless Chromium, the way
 *                  the Studio preview does, and report what happened: a
 *                  screenshot, console errors, uncaught exceptions, failed
 *                  requests and accessibility violations.
 *   POST /extract  Pull readable text out of a PDF, Word, Excel or PowerPoint
 *                  file (or a plain text one).
 *
 * It therefore lives in its own container and holds nothing worth stealing: no
 * Google tokens, no gallery access, only the bearer token callers present.
 * Every route except /health needs that token.
 *
 * Chromium is driven over the DevTools protocol directly (Node 22 has fetch
 * and WebSocket built in), so there is no browser library to keep patched.
 */

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const dns = require('node:dns');
const { spawn, execFile } = require('node:child_process');

const PORT = parseInt(process.env.PORT || '8090', 10);
const WORKER_TOKEN = process.env.WORKER_TOKEN || '';
const CHROMIUM_BIN = process.env.CHROMIUM_BIN || 'chromium-browser';

const MAX_BODY = 30 * 1024 * 1024;
const MAX_HTML = 25 * 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_RENDERS = 2;
const MAX_QUEUED = 20;
const RENDER_CAP_MS = 30_000;
const MAX_TEXT = 200_000;

let axeSource = '';
try { axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'); } catch { /* reported per render */ }

// ------------------------------------------------------------- helpers

/** An error that carries the HTTP status it should be answered with. */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => new HttpError(status, message);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n) : String(s));

/** A number from a request body, or the default when it is missing or not numeric. */
function intOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// ------------------------------------------------------------- auth

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

/**
 * Hashing both sides first makes the two buffers the same length, which
 * timingSafeEqual requires, and keeps the comparison from leaking how long the
 * real token is.
 */
function tokenMatches(header) {
  const m = /^Bearer (.+)$/i.exec(header || '');
  if (!m) return false;
  return crypto.timingSafeEqual(sha256(m[1]), sha256(WORKER_TOKEN));
}

function requireToken(req) {
  if (!WORKER_TOKEN) throw fail(503, 'The worker has no WORKER_TOKEN configured.');
  if (!tokenMatches(req.headers.authorization)) throw fail(401, 'Missing or wrong bearer token.');
}

// ------------------------------------------------------------- Chrome DevTools protocol

/**
 * One websocket to the browser, with every page multiplexed over it by
 * session id ("flatten" mode). Resolves once the socket is open.
 */
function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    const sessions = new Map();
    let nextId = 1;
    let open = false;
    let live = true;

    const cdp = {
      get alive() { return live; },
      send(method, params = {}, sessionId) {
        if (!live) return Promise.reject(new Error('The browser connection was lost.'));
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej, method });
          ws.send(JSON.stringify({ id, method, params, sessionId }));
        });
      },
      listen(sessionId, fn) { sessions.set(sessionId, fn); },
      unlisten(sessionId) { sessions.delete(sessionId); },
      close() { try { ws.close(); } catch { /* already closed */ } },
      onClose: null,
    };

    ws.onopen = () => { open = true; resolve(cdp); };
    ws.onerror = () => { if (!open) reject(new Error('Could not connect to the browser.')); };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(`${p.method}: ${msg.error.message}`));
        else p.res(msg.result || {});
      } else if (msg.method && msg.sessionId) {
        const fn = sessions.get(msg.sessionId);
        if (fn) fn(msg.method, msg.params || {});
      }
    };
    ws.onclose = () => {
      live = false;
      for (const p of pending.values()) p.rej(new Error('The browser connection was lost.'));
      pending.clear();
      if (cdp.onClose) cdp.onClose();
    };
  });
}

// ------------------------------------------------------------- the browser

let browser = null;
let browserStarting = null;

async function waitForDebugger(port, b) {
  for (let i = 0; i < 150; i++) {
    if (!b.alive) throw new Error('Chromium exited while starting.');
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return (await r.json()).webSocketDebuggerUrl;
    } catch { /* not listening yet */ }
    await sleep(100);
  }
  throw new Error('Chromium did not open its debugging port.');
}

async function startBrowser() {
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-chrome-'));
  const proc = spawn(CHROMIUM_BIN, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--disable-extensions',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    'about:blank',
  ], { stdio: 'ignore' });
  const b = { proc, cdp: null, alive: true };
  const gone = () => {
    if (!b.alive) return;
    b.alive = false;
    if (b.cdp) b.cdp.close();
    if (browser === b) browser = null;
    fs.rm(profile, { recursive: true, force: true }, () => {});
  };
  proc.on('exit', gone);
  proc.on('error', gone);
  try {
    b.cdp = await connectCdp(await waitForDebugger(port, b));
  } catch (e) {
    proc.kill('SIGKILL');
    gone();
    throw e;
  }
  b.cdp.onClose = () => { proc.kill('SIGKILL'); gone(); };
  return b;
}

/** The running browser, started (or restarted after a crash) on demand. */
async function ensureBrowser() {
  if (browser && browser.alive) return browser;
  if (!browserStarting) {
    browserStarting = startBrowser()
      .then((b) => { browser = b; return b; })
      .finally(() => { browserStarting = null; });
  }
  return browserStarting;
}

// ------------------------------------------------------------- serving the page under test

/**
 * The app's HTML is served from a second, loopback-only server so the browser
 * loads it as a real navigation with real headers. The sandbox CSP gives it an
 * opaque origin, exactly as the Studio preview does: no localStorage, no
 * cookies, no reaching into anything of ours. The path is random and works
 * once, so nothing else can fetch the page.
 */
const pages = new Map();
let pageServer = null;

function startPageServer() {
  if (pageServer) return pageServer;
  pageServer = new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const html = pages.get(req.url);
      if (html === undefined) { res.writeHead(404).end(); return; }
      pages.delete(req.url);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads',
        'Cache-Control': 'no-store',
      });
      res.end(html);
    });
    s.listen(0, '127.0.0.1', () => resolve(s.address().port));
  });
  return pageServer;
}

// ------------------------------------------------------------- keeping pages off the internal network

/**
 * A page under test can run any script, so it must not be able to probe the
 * network the worker sits on. Every request the browser makes is paused and
 * checked first (see guardSession): addresses that are private, loopback or
 * link-local are refused, and so are bare hostnames such as the Docker service
 * names (publisher-mcp, dex), which only ever mean "something internal".
 * Compose also keeps the worker off the internal network entirely; this is the
 * second layer.
 */
const PRIVATE = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
]) PRIVATE.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [
  ['::', 96], // unspecified, loopback and the deprecated IPv4-compatible range
  ['fc00::', 7], ['fe80::', 10],
  ['64:ff9b::', 96], // NAT64 can reach IPv4 addresses on the other side
]) PRIVATE.addSubnet(addr, bits, 'ipv6');

/** The IPv4 address inside an IPv4-mapped IPv6 one (::ffff:a.b.c.d or ::ffff:hhhh:hhhh), else null. */
function mappedIPv4(addr) {
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (dotted) return dotted[1];
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(addr);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function isPrivateAddress(addr) {
  const family = net.isIP(addr);
  if (!family) return true; // not an address we understand: refuse
  if (family === 6) {
    const v4 = mappedIPv4(addr);
    if (v4) return PRIVATE.check(v4, 'ipv4');
    return PRIVATE.check(addr, 'ipv6');
  }
  return PRIVATE.check(addr, 'ipv4');
}

/** Names that mean "inside": no DNS lookup needed to know. */
function isInternalName(host) {
  return !host.includes('.') // a bare name is a Docker service or a search-domain host
    || host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.internal') || host.endsWith('.local');
}

/**
 * True when the browser must not be allowed to make this request. `allowedHost`
 * is the worker's own page server (host:port), the one internal address the
 * page being rendered needs. `cache` holds this render's DNS answers, and a
 * public name that resolves to ANY private address is refused, which stops a
 * hostname that points inward (or is rebound to do so) from getting through.
 */
async function isInternalUrl(rawUrl, allowedHost, cache = new Map(), lookup = dns.promises.lookup) {
  let u;
  try { u = new URL(rawUrl); } catch { return true; }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return false;
  if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc') return false;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  if (u.host === allowedHost) return false;

  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(host)) return isPrivateAddress(host);
  if (isInternalName(host)) return true;

  if (!cache.has(host)) {
    cache.set(host, lookup(host, { all: true })
      .then((found) => found.some((f) => isPrivateAddress(f.address)))
      .catch(() => false)); // unresolvable: the request will fail by itself
  }
  return cache.get(host);
}

// ------------------------------------------------------------- render slots

let active = 0;
const waiting = [];

function acquireSlot() {
  if (active < MAX_RENDERS) { active++; return Promise.resolve(); }
  if (waiting.length >= MAX_QUEUED) return Promise.reject(fail(429, 'The worker is busy. Try again shortly.'));
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) next(); else active--;
}

// ------------------------------------------------------------- render

const LIST_CAP = 50;
const TEXT_CAP = 500;

/** Gathers what the page reports about itself, de-duplicated and capped. */
function newCollector() {
  const c = {
    console: [], exceptions: [], failed: [], loaded: false,
    seen: new Set(), urls: new Map(), blocked: new Set(), dns: new Map(),
  };
  c.add = (list, key, item) => {
    if (list.length >= LIST_CAP || c.seen.has(key)) return;
    c.seen.add(key);
    list.push(item);
  };
  return c;
}

function argText(a) {
  if ('value' in a) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
  return a.description || a.unserializableValue || a.type || '';
}

function collect(c, method, p) {
  if (method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(p.type)) {
    const text = clip((p.args || []).map(argText).join(' '), TEXT_CAP);
    c.add(c.console, `c|${p.type}|${text}`, { level: p.type, text });
  } else if (method === 'Log.entryAdded' && p.entry && p.entry.level === 'error') {
    const text = clip(p.entry.text || '', TEXT_CAP);
    c.add(c.console, `c|error|${text}`, { level: 'error', text });
  } else if (method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails || {};
    const text = clip((d.exception && d.exception.description) || d.text || 'Uncaught exception', TEXT_CAP);
    const line = (d.lineNumber || 0) + 1;
    const column = (d.columnNumber || 0) + 1;
    c.add(c.exceptions, `e|${text}|${line}|${column}`, { text, line, column });
  } else if (method === 'Network.requestWillBeSent') {
    c.urls.set(p.requestId, p.request && p.request.url);
  } else if (method === 'Network.loadingFailed') {
    if (p.canceled && !p.blockedReason) return;
    const url = clip(c.urls.get(p.requestId) || '(unknown)', TEXT_CAP);
    if (c.blocked.has(c.urls.get(p.requestId))) return; // already reported as blocked
    const error = clip(`${p.errorText || 'failed'}${p.blockedReason ? ` (${p.blockedReason})` : ''}`, TEXT_CAP);
    c.add(c.failed, `f|${url}|${error}`, { url, error });
  } else if (method === 'Page.loadEventFired') {
    c.loaded = true;
  }
}

/** Resolves true once the collector sees the load event, false after maxMs. */
async function waitForLoad(c, maxMs) {
  const until = Date.now() + maxMs;
  while (!c.loaded && Date.now() < until) await sleep(25);
  return c.loaded;
}

/** Evaluate in the page; a thrown error becomes a rejected promise. */
async function evaluate(cdp, sessionId, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  }, sessionId);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || 'evaluation failed');
  }
  return r.result.value;
}

const AXE_RUN = `axe.run(document, { resultTypes: ['violations'] }).then((r) =>
  r.violations.map((v) => ({
    id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length,
    targets: v.nodes.slice(0, 3).map((n) => [].concat(n.target || []).flat(9).join(' ')),
  })))`;

/** Accessibility check. A failure here is reported, not allowed to sink the render. */
async function runAxe(cdp, sessionId) {
  if (!axeSource) return { error: 'axe-core is not installed.' };
  try {
    await evaluate(cdp, sessionId, axeSource);
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('axe timed out')), 10_000));
    const violations = await Promise.race([evaluate(cdp, sessionId, AXE_RUN), timeout]);
    return { violations: violations.slice(0, 30).map((v) => ({ ...v, help: clip(v.help, TEXT_CAP) })) };
  } catch (e) {
    return { error: clip(e.message, TEXT_CAP) };
  }
}

async function screenshot(cdp, sessionId, width, height, fullPage) {
  let shotHeight = height;
  const params = { format: 'png' };
  if (fullPage) {
    const m = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
    const content = m.cssContentSize || m.contentSize || { height };
    shotHeight = clamp(Math.ceil(content.height), 1, 4000);
    params.captureBeyondViewport = true;
    params.clip = { x: 0, y: 0, width, height: shotHeight, scale: 1 };
  }
  const shot = await cdp.send('Page.captureScreenshot', params, sessionId);
  return { png: shot.data, height: shotHeight };
}

/**
 * Pause every request this session makes and let through only the ones that
 * pass isInternalUrl. Popups, cross-process iframes and workers get their own
 * sessions, so each is attached the same way before it is allowed to run:
 * otherwise a frame could reach what the page itself cannot.
 */
async function guardSession(cdp, sessionId, c, state, onEvent) {
  state.sessions.add(sessionId);
  cdp.listen(sessionId, onEvent);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
}

async function gateRequest(cdp, sessionId, c, state, p) {
  const url = (p.request && p.request.url) || '';
  const blocked = await isInternalUrl(url, state.allowedHost, c.dns).catch(() => true);
  if (!blocked) return cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sessionId);
  c.blocked.add(url);
  c.add(c.failed, `f|${url}|blocked`, { url: clip(url, TEXT_CAP), error: 'blocked: internal address' });
  return cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sessionId);
}

async function renderWork(o, state, started) {
  const b = await ensureBrowser();
  const cdp = b.cdp;
  state.b = b;

  // A fresh context per render: no cookies or storage can leak between apps.
  const ctx = await cdp.send('Target.createBrowserContext', { disposeOnDetach: false });
  state.contextId = ctx.browserContextId;
  cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: state.contextId }).catch(() => {});

  const route = `/${crypto.randomBytes(16).toString('hex')}`;
  state.route = route;
  state.sessions = new Set();
  pages.set(route, o.html);
  const pagePort = await startPageServer();
  state.allowedHost = `127.0.0.1:${pagePort}`;

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: state.contextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const c = newCollector();
  const watch = (sid) => (method, params) => {
    collect(c, method, params);
    if (method === 'Fetch.requestPaused') {
      gateRequest(cdp, sid, c, state, params).catch(() => {});
    } else if (method === 'Target.attachedToTarget') {
      // Guard the new target, then let it start; it is paused until we do.
      const child = params.sessionId;
      guardSession(cdp, child, c, state, watch(child))
        .catch(() => {})
        .then(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, child))
        .catch(() => {});
    } else if (method === 'Page.javascriptDialogOpening') {
      // An alert() would freeze the page for good; dismiss it and move on.
      cdp.send('Page.handleJavaScriptDialog', { accept: false }, sid).catch(() => {});
    }
  };
  await guardSession(cdp, sessionId, c, state, watch(sessionId));

  const send = (method, params) => cdp.send(method, params, sessionId);
  await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Log.enable'), send('Network.enable')]);
  await send('Emulation.setDeviceMetricsOverride', {
    width: o.width, height: o.height, deviceScaleFactor: 1, mobile: false,
  });
  if (o.scheme) {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: o.scheme }] });
  }

  const navStart = Date.now();
  const nav = await send('Page.navigate', { url: `http://127.0.0.1:${pagePort}${route}` });
  if (nav.errorText) throw fail(502, `The page could not be opened: ${nav.errorText}`);
  const loaded = await waitForLoad(c, 15_000);
  const loadMs = loaded ? Date.now() - navStart : null;
  await sleep(o.wait_ms);

  const axe = await runAxe(cdp, sessionId);
  let info = { title: '', text: '' };
  try {
    info = await evaluate(cdp, sessionId,
      '({ title: document.title, text: document.body ? document.body.innerText : "" })');
  } catch { /* page replaced its own document; report what we have */ }
  const shot = await screenshot(cdp, sessionId, o.width, o.height, o.full_page);

  return {
    png: shot.png,
    width: o.width,
    height: shot.height,
    title: clip(info.title || '', TEXT_CAP),
    text: clip(info.text || '', 3000),
    console: c.console,
    exceptions: c.exceptions,
    failed_requests: c.failed,
    axe,
    timing: { load_ms: loadMs, total_ms: Date.now() - started },
  };
}

/** Always runs: drops the page, its context, and the one-time route. */
async function cleanupRender(state) {
  if (state.route) pages.delete(state.route);
  const b = state.b;
  if (!b || !state.contextId) return;
  for (const sid of state.sessions || []) b.cdp.unlisten(sid);
  try {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('dispose timed out')), 5000));
    await Promise.race([b.cdp.send('Target.disposeBrowserContext', { browserContextId: state.contextId }), timeout]);
  } catch {
    // A page we cannot close is a page we cannot trust: restart the browser.
    if (b.alive) b.proc.kill('SIGKILL');
  }
}

async function renderPage(o) {
  await acquireSlot();
  const state = {};
  let timer;
  try {
    const limit = new Promise((_, rej) => {
      timer = setTimeout(() => rej(fail(504, 'The page took too long to render.')), RENDER_CAP_MS);
    });
    const work = renderWork(o, state, Date.now());
    work.catch(() => {}); // if the cap wins, the late result is simply dropped
    return await Promise.race([work, limit]);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw fail(502, `Rendering failed: ${clip(e.message, TEXT_CAP)}`);
  } finally {
    clearTimeout(timer);
    try { await cleanupRender(state); } finally { releaseSlot(); }
  }
}

function parseRender(body) {
  if (typeof body.html !== 'string' || !body.html) throw fail(400, 'html (a string) is required.');
  if (Buffer.byteLength(body.html) > MAX_HTML) throw fail(413, 'html is larger than 25 MB.');
  const scheme = body.scheme === undefined || body.scheme === null ? '' : body.scheme;
  if (!['light', 'dark', ''].includes(scheme)) throw fail(400, "scheme must be 'light', 'dark' or ''.");
  return {
    html: body.html,
    width: clamp(intOr(body.width, 1280), 100, 3840),
    height: clamp(intOr(body.height, 800), 100, 4000),
    scheme,
    wait_ms: clamp(intOr(body.wait_ms, 4000), 500, 15000),
    full_page: body.full_page === true,
  };
}

// ------------------------------------------------------------- zip reading

const ZIP_ENTRY_MAX = 50 * 1024 * 1024;
const ZIP_TOTAL_MAX = 100 * 1024 * 1024;
const notZip = (why) => fail(400, `That file is not a readable Office document (${why}).`);

/**
 * A small zip reader: just enough for Office files. Entries are inflated in
 * memory only, never written to disk, and the sizes the archive claims are
 * checked before anything is inflated, so a zip bomb is refused rather than
 * expanded. The inflate itself is also capped at the declared size.
 */
function openZip(buf) {
  if (buf.length < 22) throw notZip('too small to be a zip');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw notZip('no zip directory found');
  const count = buf.readUInt16LE(eocd + 10);
  const dirOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw notZip('zip64 archives are not supported');

  const entries = new Map();
  let pos = dirOffset;
  let declaredTotal = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw notZip('damaged zip directory');
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const csize = buf.readUInt32LE(pos + 20);
    const usize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > buf.length) throw notZip('damaged zip directory');
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (flags & 1) throw fail(400, 'That file is password-protected, so it cannot be read.');
    if (usize > ZIP_ENTRY_MAX) throw fail(400, 'That file expands to more than the 50 MB limit for one part.');
    declaredTotal += usize;
    if (declaredTotal > ZIP_TOTAL_MAX) throw fail(400, 'That file expands to more than the 100 MB limit.');
    if (!entries.has(name)) entries.set(name, { name, method, csize, usize, localOffset });
  }

  let produced = 0;
  function read(name) {
    const e = entries.get(name);
    if (!e) return null;
    const o = e.localOffset;
    if (o + 30 > buf.length || buf.readUInt32LE(o) !== 0x04034b50) throw notZip('damaged zip entry');
    const start = o + 30 + buf.readUInt16LE(o + 26) + buf.readUInt16LE(o + 28);
    if (start + e.csize > buf.length) throw notZip('damaged zip entry');
    const raw = buf.subarray(start, start + e.csize);
    let out;
    if (e.method === 0) {
      out = raw;
    } else if (e.method === 8) {
      try { out = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, e.usize) }); }
      catch { throw notZip('a part is damaged or larger than it says'); }
    } else {
      throw notZip('uses an unsupported compression method');
    }
    if (out.length !== e.usize) throw notZip('a part is not the size it says');
    produced += out.length;
    if (produced > ZIP_TOTAL_MAX) throw fail(400, 'That file expands to more than the 100 MB limit.');
    return out;
  }

  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    text(name) {
      const b = read(name);
      return b === null ? null : b.toString('utf8').replace(/^﻿/, '');
    },
  };
}

// ------------------------------------------------------------- Office XML

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };

/** One pass, so "&amp;lt;" correctly becomes "&lt;" and not "<". */
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return ''; }
    }
    return e in ENTITIES ? ENTITIES[e] : m;
  });
}

function attrs(s) {
  const out = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decodeEntities(m[2] ?? m[3]);
  return out;
}

function requirePart(zip, name, what) {
  const t = zip.text(name);
  if (t === null) throw notZip(`it has no ${what}`);
  return t;
}

// --- Word

function docxParagraph(xml) {
  let text = '';
  for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\b[^>]*\/>/g)) {
    if (m[0].startsWith('<w:tab')) text += '\t';
    else if (m[0].startsWith('<w:br')) text += '\n';
    else text += decodeEntities(m[1]);
  }
  const style = /<w:pStyle\s[^>]*w:val="([^"]+)"/.exec(xml);
  const heading = style && /^(?:heading([1-6])|title)$/i.exec(style[1]);
  if (!text.trim()) return '';
  if (heading) return `${'#'.repeat(heading[1] ? Number(heading[1]) : 1)} ${text.trim()}`;
  if (/<w:numPr[\s>]/.test(xml)) return `- ${text.trim()}`;
  return text;
}

function docxTable(xml) {
  const rows = [];
  for (const r of xml.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)) {
    const cells = [...r[0].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map((c) => {
      const parts = [...c[0].matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)].map((p) => docxParagraph(p[0]).replace(/^(?:#+|-) /, ''));
      return parts.filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
    });
    rows.push(`| ${cells.join(' | ')} |`);
    if (rows.length === 1) rows.push(`| ${cells.map(() => '---').join(' | ')} |`);
  }
  return rows.join('\n');
}

function extractDocx(buf) {
  const xml = requirePart(openZip(buf), 'word/document.xml', 'word/document.xml');
  const lines = [];
  for (const m of xml.matchAll(/<w:tbl[\s>][\s\S]*?<\/w:tbl>|<w:p[\s>][\s\S]*?<\/w:p>/g)) {
    const line = m[0].startsWith('<w:tbl') ? docxTable(m[0]) : docxParagraph(m[0]);
    if (line) lines.push(line);
  }
  return { format: 'docx', text: lines.join('\n') };
}

// --- Excel

const MAX_SHEETS = 20;
const MAX_ROWS = 500;
const TEXT_ROWS = 200;
const MAX_COLUMNS = 1000;

function columnIndex(ref) {
  const letters = /^[A-Za-z]+/.exec(ref);
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters[0].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function xmlTexts(xml) {
  return [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeEntities(m[1])).join('');
}

function sharedStrings(zip) {
  const xml = zip.text('xl/sharedStrings.xml');
  if (!xml) return [];
  const clean = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, ''); // phonetic hints would double the text
  return [...clean.matchAll(/<si\s*\/>|<si(?:\s[^>]*)?>[\s\S]*?<\/si>/g)].map((m) => xmlTexts(m[0]));
}

function cellValue(a, inner, strings) {
  if (a.t === 'inlineStr') return xmlTexts(inner);
  const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
  if (!v) return '';
  const raw = decodeEntities(v[1]);
  if (a.t === 's') return strings[Number(raw)] ?? '';
  if (a.t === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw;
}

function sheetRows(xml, strings) {
  const rows = [];
  for (const r of xml.matchAll(/<row(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (rows.length >= MAX_ROWS) break;
    const row = [];
    for (const c of (r[1] || '').matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attrs(c[1]);
      const col = a.r ? columnIndex(a.r) : row.length;
      if (col < 0 || col >= MAX_COLUMNS) continue;
      while (row.length < col) row.push('');
      row[col] = cellValue(a, c[2] || '', strings);
    }
    rows.push(row);
  }
  return rows;
}

function workbookSheets(zip) {
  const wb = requirePart(zip, 'xl/workbook.xml', 'xl/workbook.xml');
  const rels = {};
  for (const m of (zip.text('xl/_rels/workbook.xml.rels') || '').matchAll(/<Relationship\s([^>]*?)\/?>/g)) {
    const a = attrs(m[1]);
    if (a.Id && a.Target) rels[a.Id] = a.Target.startsWith('/') ? a.Target.slice(1) : `xl/${a.Target}`;
  }
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\s([^>]*?)\/?>/g)) {
    const a = attrs(m[1]);
    sheets.push({ name: a.name || `Sheet${sheets.length + 1}`, file: rels[a['r:id']] });
  }
  return sheets;
}

function extractXlsx(buf) {
  const zip = openZip(buf);
  const strings = sharedStrings(zip);
  const sheets = workbookSheets(zip).slice(0, MAX_SHEETS).map((s) => {
    const xml = s.file ? zip.text(s.file) : null;
    return { name: s.name, rows: xml ? sheetRows(xml, strings) : [] };
  });
  const text = sheets.map((s) => `## ${s.name}\n${s.rows.slice(0, TEXT_ROWS).map((r) => r.join(',')).join('\n')}`).join('\n\n');
  return { format: 'xlsx', text, sheets };
}

// --- PowerPoint

function slidePoints(xml) {
  const lines = [];
  for (const p of xml.matchAll(/<a:p[\s>][\s\S]*?<\/a:p>/g)) {
    if (/<a:fld\b[^>]*type="slidenum"/.test(p[0])) continue; // the slide-number placeholder
    const text = [...p[0].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((m) => decodeEntities(m[1])).join('');
    if (text.trim()) lines.push(text);
  }
  return lines;
}

function extractPptx(buf) {
  const zip = openZip(buf);
  const slides = zip.names
    .map((n) => ({ n, num: Number((/^ppt\/slides\/slide(\d+)\.xml$/.exec(n) || [])[1]) }))
    .filter((s) => s.num)
    .sort((a, b) => a.num - b.num);
  if (!slides.length) throw notZip('it has no slides');

  const sections = slides.map((s, i) => {
    const out = [`## Slide ${i + 1}`, ...slidePoints(zip.text(s.n))];
    const rels = zip.text(`ppt/slides/_rels/slide${s.num}.xml.rels`) || '';
    const notes = /Target="(?:\.\.\/)?notesSlides\/(notesSlide\d+\.xml)"/.exec(rels);
    const notesXml = notes && zip.text(`ppt/notesSlides/${notes[1]}`);
    if (notesXml) for (const line of slidePoints(notesXml)) out.push(`Notes: ${line}`);
    return out.join('\n');
  });
  return { format: 'pptx', text: sections.join('\n\n'), slides: slides.length };
}

// ------------------------------------------------------------- PDF and plain text

const PDF_PAGE_LIMIT = 80;

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 20_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function extractPdf(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-pdf-'));
  const file = path.join(dir, 'in.pdf');
  try {
    fs.writeFileSync(file, buf);
    let text, pages;
    try {
      text = await run('pdftotext', ['-layout', '-enc', 'UTF-8', '-l', String(PDF_PAGE_LIMIT), file, '-']);
      const info = await run('pdfinfo', [file]);
      pages = Number((/^Pages:\s+(\d+)/m.exec(info) || [])[1]) || undefined;
    } catch {
      throw fail(400, 'That PDF could not be read. It may be damaged or password-protected.');
    }
    const out = { format: 'pdf', text: text.replace(/\f/g, '\n').trim() };
    if (pages) out.pages = pages;
    if (pages && pages > PDF_PAGE_LIMIT) out.truncated = true;
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function stripHtml(html) {
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|header|footer|table|ul|ol|pre|blockquote)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const TEXT_FORMATS = {
  'text/plain': 'text', 'text/csv': 'csv', 'text/markdown': 'markdown',
  'text/html': 'html', 'application/json': 'json',
};
const MIME_BY_EXT = {
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown',
  markdown: 'text/markdown', html: 'text/html', htm: 'text/html', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** The declared type, falling back to the file extension when it says nothing. */
function resolveMime(name, mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (m && m !== 'application/octet-stream') return m;
  const ext = (/\.([a-z0-9]+)$/i.exec(String(name || '')) || [])[1];
  return (ext && MIME_BY_EXT[ext.toLowerCase()]) || m;
}

async function extractFile(name, mime, buf) {
  const m = resolveMime(name, mime);
  if (m === MIME_BY_EXT.pdf) return extractPdf(buf);
  if (m === MIME_BY_EXT.docx) return extractDocx(buf);
  if (m === MIME_BY_EXT.xlsx) return extractXlsx(buf);
  if (m === MIME_BY_EXT.pptx) return extractPptx(buf);
  if (TEXT_FORMATS[m]) {
    const text = buf.toString('utf8').replace(/^﻿/, '');
    return { format: TEXT_FORMATS[m], text: m === 'text/html' ? stripHtml(text) : text };
  }
  throw fail(415, `Can't read ${m || 'unknown'} files yet.`);
}

async function extract(body) {
  if (typeof body.data !== 'string' || !body.data) throw fail(400, 'data (base64) is required.');
  if (body.data.length > Math.ceil((MAX_FILE * 4) / 3) + 4) throw fail(413, 'The file is larger than 20 MB.');
  const buf = Buffer.from(body.data, 'base64');
  if (buf.length > MAX_FILE) throw fail(413, 'The file is larger than 20 MB.');
  const out = await extractFile(body.name, body.mime, buf);
  out.truncated = Boolean(out.truncated);
  if (out.text.length > MAX_TEXT) { out.text = out.text.slice(0, MAX_TEXT); out.truncated = true; }
  return out;
}

// ------------------------------------------------------------- HTTP

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req, res) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > MAX_BODY) return reject(fail(413, 'The request is larger than 30 MB.'));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        // Stop listening, answer, then hang up on the sender.
        req.removeAllListeners('data');
        res.on('finish', () => req.destroy());
        reject(fail(413, 'The request is larger than 30 MB.'));
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch { reject(fail(400, 'The body must be a JSON object.')); }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://worker');
  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, { ok: true, chromium: Boolean(browser && browser.alive) });
  }
  const routes = { '/render': renderRoute, '/extract': extract };
  requireToken(req);
  if (!routes[url.pathname]) throw fail(404, 'Not found.');
  if (req.method !== 'POST') throw fail(405, 'Use POST.');
  const body = await readJson(req, res);
  send(res, 200, await routes[url.pathname](body));
}

const renderRoute = (body) => renderPage(parseRender(body));

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return;
    if (!(e instanceof HttpError)) console.error('unexpected:', e);
    send(res, e instanceof HttpError ? e.status : 500, { error: e instanceof HttpError ? e.message : 'Internal error.' });
  });
});

module.exports = { isInternalUrl };

if (require.main === module) {
  server.listen(PORT, () => console.log(`foundry-worker listening on :${PORT}`));
  ensureBrowser().catch((e) => console.error('chromium did not start:', e.message));
  const stop = () => { if (browser) browser.proc.kill('SIGKILL'); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
