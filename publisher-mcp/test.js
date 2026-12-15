#!/usr/bin/env node
'use strict';
/**
 * End-to-end test for the publisher MCP.
 *
 * Stands up a fake Dex (OIDC discovery + JWKS + real RS256 signing), a real
 * gallery, and the real MCP server, then drives the whole chain over HTTP.
 * No mocks of our own code — the identity, gallery and tool paths are the
 * production ones.
 *
 *   node test.js
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORTS = { dex: 4911, gallery: 4912, mcp: 4913, google: 4914, model: 4915, agentMcp: 4916, harness: 4917 };
const GALLERY_TOKEN = 'internal-test-token';
const EDGE_TOKEN = 'edge-proof-token';
const WORKER_TOKEN = 'worker-only-token';
// Play the Foundry's Caddy: requests to the publishers that carry an identity
// get the edge proof, as they would after forward_auth. rawFetch skips it.
const rawFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => {
  const h = opts.headers || {};
  const toPublisher = new RegExp(`^http://localhost:(${PORTS.mcp}|${PORTS.agentMcp})/`).test(String(url));
  if (toPublisher && Object.keys(h).some((k) => k.toLowerCase() === 'x-forwarded-email')) {
    opts = { ...opts, headers: { ...h, 'X-Foundry-Edge': EDGE_TOKEN } };
  }
  return rawFetch(url, opts);
};
const AUDIENCE = 'claude-foundry';
const ISSUER = `http://localhost:${PORTS.dex}/dex`;

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `\n      ${detail}` : ''}`); }
};

// ------------------------------------------------------------- fake Dex
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function mintToken(claims, { kid = KID, key = privateKey } = {}) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({
    iss: ISSUER, aud: AUDIENCE, iat: now, exp: now + 3600,
    email_verified: true, ...claims,
  }));
  const sig = crypto.createSign('RSA-SHA256').update(`${header}.${payload}`).sign(key);
  return `${header}.${payload}.${b64url(sig)}`;
}

function startFakeDex() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      // All three URLs an MCP client tries for a path-bearing issuer. Dex
      // itself answers only the last; deploy/Caddyfile shims the other two.
      if (req.url === '/dex/.well-known/openid-configuration'
       || req.url === '/.well-known/oauth-authorization-server/dex'
       || req.url === '/.well-known/openid-configuration/dex') {
        return send({
          issuer: ISSUER,
          jwks_uri: `${ISSUER}/keys`,
          authorization_endpoint: `${ISSUER}/auth`,
          token_endpoint: `${ISSUER}/token`,
          response_types_supported: ['code'],
          id_token_signing_alg_values_supported: ['RS256'],
        });
      }
      if (req.url === '/dex/keys') return send({ keys: [jwk] });
      res.writeHead(404).end();
    });
    s.listen(PORTS.dex, () => resolve(s));
  });
}

// ------------------------------------------------------------ child procs
function startProc(name, file, env, cwd) {
  const p = spawn(process.execPath, [file], {
    cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  p.stdout.on('data', (d) => log.push(d.toString()));
  p.stderr.on('data', (d) => log.push(d.toString()));
  p._log = log;
  p._name = name;
  return p;
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// --------------------------------------------------------------- MCP call
// ------------------------------------------------------------ fake Google
// Token, Drive and Apps Script endpoints, enough for discovery and deploy.
// Each access token is "at-<refresh token>", so a handler can tell who called.
const SCRIPT_URL = (id) => `https://script.google.com/a/macros/colgate.edu/s/${id}/exec`;
const webApp = (v, id, access, executeAs) => ({
  deploymentId: id, deploymentConfig: { versionNumber: v, description: 'mine' },
  entryPoints: [{ entryPointType: 'WEB_APP', webApp: { url: SCRIPT_URL(id), entryPointConfig: { access, executeAs } } }],
});
const HEAD = { deploymentId: 'HEAD', deploymentConfig: {}, entryPoints: [] };
const file = (id, name, ownedByMe, canEdit, owner = 'erin@colgate.edu') => ({
  id, name, ownedByMe, capabilities: { canEdit }, modifiedTime: '2026-12-01T00:00:00Z',
  owners: [{ emailAddress: owner, displayName: owner.split('@')[0] }],
});
const PROJ = {
  readyMine: 'p1ReadyMine_aaaaaaaaaaaaaaaa', sharedReady: 'p2SharedReady_aaaaaaaaaaaaaa',
  draft: 'p3Draft_aaaaaaaaaaaaaaaaaaaaa', theirsAsOwner: 'p4TheirsAsOwner_aaaaaaaaaaaa',
  mineAsOwner: 'p5MineAsOwner_aaaaaaaaaaaaaa', hidden: 'p6Hidden_aaaaaaaaaaaaaaaaaaaa',
  plain: 'p7Plain_aaaaaaaaaaaaaaaaaaaaa',
};
const DRIVE_FILES = [
  file(PROJ.readyMine, 'Ready app', true, true),
  file(PROJ.sharedReady, 'Shared tool', false, false, 'frank@colgate.edu'),
  file(PROJ.draft, 'Draft', true, true),
  file(PROJ.theirsAsOwner, 'Runs as owner', false, false, 'frank@colgate.edu'),
  file(PROJ.mineAsOwner, 'Mine runs as me', true, true),
  file(PROJ.hidden, 'Locked', false, false, 'frank@colgate.edu'),
  file(PROJ.plain, 'Plain web app', true, true),
];
const DEPLOYMENTS = {
  [PROJ.readyMine]: [HEAD, webApp(1, 'd1old', 'DOMAIN', 'USER_ACCESSING'), webApp(2, 'd1', 'DOMAIN', 'USER_ACCESSING')],
  [PROJ.sharedReady]: [HEAD, webApp(3, 'd2', 'DOMAIN', 'USER_ACCESSING')],
  [PROJ.draft]: [HEAD],
  [PROJ.theirsAsOwner]: [webApp(1, 'd4', 'DOMAIN', 'USER_DEPLOYING')],
  [PROJ.mineAsOwner]: [webApp(1, 'd5', 'DOMAIN', 'USER_DEPLOYING')],
  [PROJ.plain]: [HEAD, webApp(4, 'd7', 'DOMAIN', 'USER_ACCESSING')],
};
const googleCalls = [];
// Drive files this app created, with who may see them: id -> { owner, name, html, viewers }
const driveStore = new Map();
let driveSeq = 0;
const tokenEmail = (req) => (String(req.headers.authorization || '').match(/^Bearer at-rt-(.+)$/) || [])[1] || '';
const DOC_ID = 'docAAAAAAAAAAAAAAAAAAAAAA';
const SHEET_ID = 'sheetAAAAAAAAAAAAAAAAAAAA';
const PAGE_PROJECT = 'pageProjAAAAAAAAAAAAAAAA';
const BOUND_PROJECT = 'boundProjAAAAAAAAAAAAAAA';
const ACCESS_SHEET = 'accessSheetAAAAAAAAAAAAA';
const SLIDES_ID = 'slidesAAAAAAAAAAAAAAAAAAA';
const FOLDER_ID = 'folderSharedAAAAAAAAAAAAA';
const PDF_ID = 'pdfAAAAAAAAAAAAAAAAAAAAAAA';
const CSV_ID = 'csvAAAAAAAAAAAAAAAAAAAAAAA';
const FORM_ID = 'formAAAAAAAAAAAAAAAAAAAAAA';
const workerCalls = [];

function startFakeGoogle() {
  return new Promise((resolve) => {
    const s = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString();
      const send = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const url = new URL(req.url, 'http://x');
      googleCalls.push({ method: req.method, path: url.pathname, search: url.search, body });
      if (url.pathname === '/token') {
        const f = new URLSearchParams(body);
        if (f.get('grant_type') === 'authorization_code') {
          return send(200, { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, scope: 'openid email' });
        }
        return send(200, { access_token: `at-${f.get('refresh_token')}`, expires_in: 3600 });
      }
      if (url.pathname === '/__test/share' && req.method === 'POST') {
        const { id, email } = JSON.parse(body);
        driveStore.get(id)?.viewers.add(email);
        return send(200, {});
      }
      if (url.pathname === '/drive/files' && req.method === 'POST') { // folder
        const id = `folder${++driveSeq}AAAAAAAAAAAA`;
        driveStore.set(id, { owner: tokenEmail(req), name: JSON.parse(body).name, folder: true, viewers: new Set() });
        return send(200, { id });
      }
      if (url.pathname === '/drive/files' && /application\/vnd\.google-apps\.folder/.test(url.searchParams.get('q') || '')) {
        const me = tokenEmail(req);
        return send(200, { files: [...driveStore].filter(([, f]) => f.folder && f.owner === me).map(([id]) => ({ id })) });
      }
      if (url.pathname === '/upload/files' && req.method === 'POST') {
        const id = `html${++driveSeq}AAAAAAAAAAAAAAAA`;
        const meta = JSON.parse(body.split('\r\n\r\n')[1].split('\r\n')[0]);
        const html = body.split('\r\n\r\n')[2].replace(/\r\n--foundry-[a-z0-9]+--$/, '');
        driveStore.set(id, { owner: tokenEmail(req), name: meta.name, parents: meta.parents, html, viewers: new Set() });
        return send(200, { id, webViewLink: `https://drive.google.com/file/d/${id}/view` });
      }
      const up = url.pathname.match(/^\/upload\/files\/([^/]+)$/);
      if (up && req.method === 'PATCH') {
        const f = driveStore.get(up[1]);
        if (!f || f.owner !== tokenEmail(req)) return send(404, { error: { message: 'File not found' } });
        f.html = body;
        return send(200, { id: up[1], webViewLink: `https://drive.google.com/file/d/${up[1]}/view` });
      }
      const df = url.pathname.match(/^\/drive\/files\/([^/]+)$/);
      if (df && driveStore.has(df[1])) {
        const f = driveStore.get(df[1]);
        const me = tokenEmail(req);
        if (f.owner !== me && !f.viewers.has(me)) return send(404, { error: { message: 'File not found' } });
        if (req.method === 'PATCH') f.name = JSON.parse(body).name;
        return send(200, { id: df[1] });
      }
      // ---- the isolated worker (renders previews, extracts PDF/Office text)
      if (url.pathname.startsWith('/worker/')) {
        const b = JSON.parse(body || '{}');
        workerCalls.push({ route: url.pathname, auth: req.headers.authorization, body: b });
        if (url.pathname === '/worker/render') {
          return send(200, {
            png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            width: b.width, height: b.height, title: 'Budget', text: `Budget in ${b.scheme} mode`,
            console: [{ level: 'error', text: 'boom' }], exceptions: [],
            failed_requests: [{ url: 'https://evil.example/x', error: 'net::ERR_BLOCKED_BY_CSP' }],
            axe: { violations: [{ id: 'image-alt', impact: 'critical', help: 'Images must have alternate text', nodes: 1, targets: ['img'] }] },
          });
        }
        if (url.pathname === '/worker/extract') {
          return send(200, { format: 'pdf', text: `Text of ${b.name} (${Buffer.from(b.data, 'base64').toString()})`, pages: 2, truncated: false });
        }
      }
      // ---- PDF and CSV files in Drive, and a Google Form
      if (url.pathname === `/drive/files/${PAGE_PROJECT}` && /capabilities/.test(url.searchParams.get('fields') || '')) {
        // Erin owns and edits it; anyone else can only view it.
        return send(200, { id: PAGE_PROJECT, name: 'Room finder', ownedByMe: tokenEmail(req) === 'erin@colgate.edu',
          capabilities: { canEdit: tokenEmail(req) === 'erin@colgate.edu' }, owners: [{ emailAddress: 'erin@colgate.edu', displayName: 'erin' }] });
      }
      if (url.pathname === `/drive/files/${SHEET_ID}` && /capabilities/.test(url.searchParams.get('fields') || '')) {
        return send(200, { id: SHEET_ID, name: 'Team Schedule', ownedByMe: true, capabilities: { canEdit: true },
          owners: [{ emailAddress: 'erin@colgate.edu', displayName: 'erin' }], webViewLink: 'https://docs.google.com/spreadsheets/d/s/edit' });
      }
      if (url.pathname === `/drive/files/${PDF_ID}`) {
        if (url.searchParams.get('alt') === 'media') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end('%PDF-fake'); }
        return send(200, { id: PDF_ID, name: 'Policy.pdf', mimeType: 'application/pdf', size: '9', webViewLink: 'https://drive.google.com/file/d/p/view' });
      }
      if (url.pathname === `/drive/files/${CSV_ID}`) {
        if (url.searchParams.get('alt') === 'media') { res.writeHead(200, { 'Content-Type': 'text/csv' }); return res.end('\uFEFFname,room\nAna,101\n'); }
        return send(200, { id: CSV_ID, name: 'rooms.csv', mimeType: 'text/csv', size: '20', webViewLink: 'https://drive.google.com/file/d/c/view' });
      }
      if (url.pathname === '/drive/files' && /google-apps\.form/.test(url.searchParams.get('q') || '')) {
        return send(200, { files: [{ id: FORM_ID, name: 'Workshop signup', webViewLink: 'https://docs.google.com/forms/d/f/edit', modifiedTime: '2026-12-01T00:00:00Z' }] });
      }
      if (url.pathname === `/forms/forms/${FORM_ID}`) {
        return send(200, { formId: FORM_ID, responderUri: 'https://docs.google.com/forms/d/e/x/viewform', linkedSheetId: SHEET_ID,
          items: [{ title: 'Your name', questionItem: {} }, { title: 'Pick a session', questionItem: {} }, { title: 'A heading' }] });
      }
      // ---- a stand-in for colgate.edu
      if (url.pathname === '/colgate/sitemap.xml' && !url.searchParams.get('page')) {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end('<sitemapindex><sitemap><loc>http://www.colgate.edu/sitemap.xml?page=1</loc></sitemap></sitemapindex>');
      }
      if (url.pathname === '/colgate/sitemap.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end('<urlset>' + ['/about/offices/registrars-office', '/about/offices/registrars-office/final-exams', '/student-life/dining/hours', '/news/registrar-retires']
          .map((u) => `<url><loc>https://www.colgate.edu${u}</loc></url>`).join('') + '</urlset>');
      }
      if (url.pathname === '/colgate/about/offices/registrars-office') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<html><head><title>Registrar\u2019s Office | Colgate</title></head><body><nav>MENU</nav><main><h1>Office of the Registrar</h1>'
          + '<p>Open 9&ndash;5. See the <a href="/academics/academic-calendar">Academic Calendar</a>.</p><script>evil()</script></main><footer>FOOT</footer></body></html>');
      }
      if (url.pathname === '/colgate/away') { res.writeHead(302, { Location: 'https://example.com/' }); return res.end(); }
      if (url.pathname === `/drive/files/${FOLDER_ID}`) {
        return send(200, { id: FOLDER_ID, name: 'IT Docs', mimeType: 'application/vnd.google-apps.folder', webViewLink: 'https://drive.google.com/drive/folders/x' });
      }
      if (url.pathname === '/drive/files' && (url.searchParams.get('q') || '').startsWith(`'${FOLDER_ID}' in parents`)) {
        return send(200, { files: [
          { id: 'subAAAAAAAAAAAAAAAAAAAAA', name: 'Runbooks', mimeType: 'application/vnd.google-apps.folder', driveId: 'drv1' },
          { id: DOC_ID, name: 'Team Handbook', mimeType: 'application/vnd.google-apps.document', driveId: 'drv1' },
        ] });
      }
      if (url.pathname === '/drive/files') return send(200, { files: DRIVE_FILES });
      if (url.pathname === `/drive/files/${DOC_ID}`) {
        return send(200, { name: 'Team Handbook', mimeType: 'application/vnd.google-apps.document', webViewLink: 'https://docs.google.com/document/d/x/edit' });
      }
      if (url.pathname === `/drive/files/${DOC_ID}/export`) {
        res.writeHead(200, { 'Content-Type': 'text/markdown' });
        return res.end('# Team Handbook\n\nOffice hours are posted weekly.');
      }
      if (url.pathname === `/sheets/spreadsheets/${ACCESS_SHEET}`) {
        return send(200, { properties: { title: 'Fall Checklist' }, spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/a/edit',
          sheets: [{ properties: { title: 'Checklist' } }] });
      }
      if (url.pathname.startsWith(`/sheets/spreadsheets/${ACCESS_SHEET}/values/`)) {
        return send(200, { values: [['Item', 'Owner', 'Admins'],
          ['Keys returned', 'erin@colgate.edu', 'robyn@colgate.edu'],
          ['Room check', 'dana@colgate.edu, erin@colgate.edu', ''],
          ['Badge', 'dana@colgate.edu', ''],
          ['Laptop', 'zed@colgate.edu', '']] });
      }
      if (url.pathname === `/sheets/spreadsheets/${SHEET_ID}`) {
        return send(200, { properties: { title: 'Team Schedule' }, spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/s/edit',
          sheets: [{ properties: { title: 'Shifts', gridProperties: { rowCount: 215, columnCount: 5 } } },
            { properties: { title: "People's list", gridProperties: { rowCount: 32, columnCount: 3 } } }] });
      }
      if (url.pathname === `/sheets/spreadsheets/${SHEET_ID}/values:batchGet`) {
        googleCalls.push({ method: 'GET', path: 'batchGet', search: url.search, body: '' });
        return send(200, { valueRanges: [
          { values: [['Date', 'Name', 'Role', 'Start', 'End'], ['2026-12-07', 'Ana', 'Desk', '9:00', '12:00']] },
          { values: [['Name', 'Email', 'Phone'], ['Ana', 'ana@colgate.edu', 'x1234']] }] });
      }
      if (url.pathname.startsWith(`/sheets/spreadsheets/${SHEET_ID}/values/`)) {
        const many = Array.from({ length: 600 }, (_, i) => [`r${i}`]);
        many[3] = ['</script><img src=x onerror=alert(1)>']; // cell text that must stay inert
        return send(200, { values: many });
      }
      if (url.pathname === `/slides/presentations/${SLIDES_ID}`) {
        const t = (x) => ({ shape: { text: { textElements: [{ textRun: { content: x } }] } } });
        return send(200, { title: 'Orientation', presentationId: SLIDES_ID, slides: [
          { pageElements: [t('Welcome'), t('Agenda for the day')], slideProperties: { notesPage: { pageElements: [t('Smile')] } } },
          { pageElements: [t('Questions?')] }] });
      }
      if (url.pathname === '/script/projects' && req.method === 'POST') {
        const { parentId } = JSON.parse(body || '{}');
        return send(200, { scriptId: parentId ? `bound_${parentId}` : 'standaloneScript_aaaaaaaaaa' });
      }
      const m = url.pathname.match(/^\/script\/projects\/([^/]+)(\/.*)?$/);
      if (!m) return send(404, { error: { message: 'no route' } });
      const [, id, rest = ''] = m;
      if (rest === '' && req.method === 'GET') {
        if (id === BOUND_PROJECT) return send(200, { scriptId: id, title: 'Roster helper', parentId: SHEET_ID, updateTime: '2026-12-10T00:00:00Z' });
        if (id === PAGE_PROJECT) return send(200, { scriptId: id, title: 'Room finder', updateTime: '2026-12-09T00:00:00Z' });
        return send(404, { error: { message: 'Requested entity was not found.' } });
      }
      if (rest === '/deployments' && req.method === 'GET') {
        if (!DEPLOYMENTS[id]) return send(403, { error: { message: 'The caller does not have permission' } });
        return send(200, { deployments: DEPLOYMENTS[id] });
      }
      if (rest === '/content' && req.method === 'GET' && (id === PAGE_PROJECT || id === BOUND_PROJECT)) {
        return send(200, { files: [
          { name: 'appsscript', type: 'JSON', source: '{"timeZone":"America/New_York"}' },
          { name: 'Code', type: 'SERVER_JS', source: 'function doGet() { return HtmlService.createHtmlOutputFromFile("index"); }\nfunction listRooms() { return []; }' },
          { name: 'index', type: 'HTML', source: '<!doctype html><title>Rooms</title><h1>Room finder</h1><script>google.script.run.listRooms();</script>' },
        ] });
      }
      if (rest === '/content' && req.method === 'GET' && id === 'forbiddenProjAAAAAAAAAAAA') {
        return send(403, { error: { message: 'The caller does not have permission' } });
      }
      if (rest === '/content' && req.method === 'GET') {
        return send(200, { files: [
          { name: 'appsscript', type: 'JSON', source: '{"timeZone":"America/New_York","runtimeVersion":"V8"}' },
          { name: 'Code', type: 'SERVER_JS', source: id === PROJ.readyMine
            ? 'function doGet() { return HtmlService.createHtmlOutput("hi")\n'
              + '  .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL); }'
            : 'function doGet() { return HtmlService.createHtmlOutput("hi"); }' },
        ] });
      }
      if (rest === '/content' && req.method === 'PUT') return send(200, {});
      if (rest === '/versions' && req.method === 'POST') return send(200, { versionNumber: 7 });
      if (rest === '/deployments' && req.method === 'POST') {
        const created = webApp(7, 'dNew', 'DOMAIN', 'USER_ACCESSING');
        if (!DEPLOYMENTS[id]) DEPLOYMENTS[id] = [HEAD, created]; // so a later update finds it
        return send(200, created);
      }
      const dm = rest.match(/^\/deployments\/([^/]+)$/);
      if (dm && req.method === 'PUT') return send(200, webApp(7, dm[1], 'DOMAIN', 'USER_ACCESSING'));
      return send(404, { error: { message: 'no route' } });
    });
    s.listen(PORTS.google, () => resolve(s));
  });
}

// ------------------------------------------------------- fake model (OpenAI)
// Streams a canned reply chosen by the newest user message, so a test can ask
// for a clean app, an app that breaks a rule, or a reply cut off mid-file.
const modelRequests = [];
function startFakeModel() {
  return new Promise((resolve) => {
    const s = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      modelRequests.push(body);
      const last = body.messages.at(-1).content;
      const lastText = typeof last === 'string' ? last : last.map((p) => p.text || '').join(' ');
      const reply = /logo/.test(lastText)
        ? 'Added your logo.\n```html\n<!doctype html><html><head><title>Logo</title></head><body><img id="l"><script>document.getElementById("l").src = foundry.asset(\'pixel.png\');</script></body></html>\n```'
        : /cut off/.test(last)
        ? 'Starting.\n```html\n<!doctype html><title>Half'
        : /tracker/.test(last)
          ? 'Added a tracker.\n```html\n<!doctype html><title>Tracked</title><script src="https://evil.example/t.js"></script>\n```'
          : /question/.test(last)
            ? 'Which sheet should it read?'
            : 'Built a hello page.\n```html\n<!doctype html><title>Hello Studio</title><h1>Hi</h1>\n```';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (let i = 0; i < reply.length; i += 7) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(i, i + 7) } }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
    s.listen(PORTS.model, () => resolve(s));
  });
}

// ------------------------------------------------------ fake agent harness
// Plays OpenCode's part in agent mode: on each turn it calls the build's
// Studio MCP tools at mcp_url, as OpenCode would, and streams events back.
const harnessTurns = [];
function startFakeHarness() {
  return new Promise((resolve) => {
    const rpc = async (url, method, params, id = 1) => (await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })).json();
    const s = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const turn = JSON.parse(Buffer.concat(chunks).toString());
      harnessTurns.push(turn);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const sse = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
      const init = await rpc(turn.mcp_url, 'initialize', { protocolVersion: '2025-06-18' });
      const list = await rpc(turn.mcp_url, 'tools/list', {}, 2);
      turn.tools = (list.result?.tools || []).map((t) => t.name);
      turn.serverName = init.result?.serverInfo?.name;
      turn.filesSeen = (turn.files || []).map((f) => ({ name: f.name, isData: /^data:image\/png;base64,/.test(f.uri) }));
      sse('text', { delta: 'Working on it. ' });
      const callTool = async (name, args, id) => (await rpc(turn.mcp_url, 'tools/call', { name, arguments: args }, id)).result;
      if (/rows per person/.test(turn.prompt)) {
        turn.attach = await callTool('attach_sheet_data', { file: ACCESS_SHEET, name: 'checklist', viewer_column: 'B', admin_column: 'Admins' }, 40);
        turn.badColumn = await callTool('attach_sheet_data', { file: ACCESS_SHEET, name: 'x', viewer_column: 'Nope' }, 41);
        await callTool('write_artifact', { html: '<!doctype html><title>Checklist</title><ul id="l"></ul><script>foundry.viewer().then(function(v){document.title=v.email;});foundry.data("checklist").then(function(d){});</script>' }, 42);
        sse('text', { delta: 'Done.' }); sse('done', {}); return res.end();
      }
      if (/^(tweak|still)/.test(turn.prompt)) {
        await callTool('write_artifact', { html: '<!doctype html><title>Tweak</title><h1>Hi</h1>' }, 43);
        sse('text', { delta: 'Done.' }); sse('done', {}); return res.end();
      }
      if (/use every new tool/.test(turn.prompt)) {
        const call = async (name, args, id) => (await rpc(turn.mcp_url, 'tools/call', { name, arguments: args }, id)).result;
        turn.noPreview = await call('check_preview', {}, 20);
        await call('write_artifact', { html: '<!doctype html><html><head><title>Budget</title></head><body><h1>Budget</h1><img id="l"><script>document.getElementById("l").src = foundry.asset("colgate-logo-maroon.svg");</script></body></html>' }, 21);
        turn.preview = await call('check_preview', {}, 22);
        turn.previewPhone = await call('check_preview', { scheme: 'dark', device: 'phone' }, 23);
        turn.pdf = await call('read_file', { file: `https://drive.google.com/file/d/${PDF_ID}/view` }, 24);
        turn.csv = await call('read_file', { file: CSV_ID }, 25);
        turn.doc = await call('read_file', { file: DOC_ID }, 26);
        turn.form = await call('find_form', { query: 'Workshop' }, 27);
        turn.cSearch = await call('colgate_search', { query: 'registrar office' }, 28);
        turn.cPage = await call('colgate_page', { url: `http://localhost:${PORTS.google}/colgate/about/offices/registrars-office` }, 29);
        turn.cOff = await call('colgate_page', { url: 'https://example.com/' }, 30);
        turn.cAway = await call('colgate_page', { url: `http://localhost:${PORTS.google}/colgate/away` }, 31);
        sse('text', { delta: 'Done.' });
        sse('done', {});
        return res.end();
      }
      if (/attach/.test(turn.prompt)) {
        sse('tool_start', { id: 'ta', name: 'foundry_attach_sheet_data' });
        turn.attach = (await rpc(turn.mcp_url, 'tools/call', { name: 'attach_sheet_data', arguments: { file: SHEET_ID, name: 'Shifts List', range: "'Shifts'!A:E" } }, 8)).result;
        sse('tool_end', { id: 'ta', ok: !turn.attach?.isError });
      }
      if (/with data/.test(turn.prompt)) {
        sse('tool_start', { id: 't0', name: 'foundry_read_sheet' });
        turn.sheet = (await rpc(turn.mcp_url, 'tools/call', { name: 'read_sheet', arguments: { file: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit` } }, 9)).result;
        sse('tool_end', { id: 't0', ok: !turn.sheet?.isError });
      }
      turn.named = (await rpc(turn.mcp_url, 'tools/call', { name: 'name_app', arguments: { title: 'Team  Budget', name: 'Team Budget!' } }, 10)).result;
      turn.folder = (await rpc(turn.mcp_url, 'tools/call', { name: 'list_folder', arguments: { folder: `https://drive.google.com/drive/u/0/folders/${FOLDER_ID}` } }, 11)).result;
      sse('tool_start', { id: 't1', name: 'foundry_search_drive' });
      sse('tool_input', { id: 't1', input: { query: 'Budget' } });
      turn.search = (await rpc(turn.mcp_url, 'tools/call', { name: 'search_drive', arguments: { query: 'Budget' } }, 3)).result;
      sse('tool_end', { id: 't1', ok: true });
      // First attempt breaks a rule, as a real model sometimes does; the tool
      // result tells it so, and it fixes the file.
      sse('tool_start', { id: 't2', name: 'foundry_write_artifact' });
      turn.bad = (await rpc(turn.mcp_url, 'tools/call', { name: 'write_artifact', arguments: {
        html: '<!doctype html><title>Budget</title><script src="https://evil.example/x.js"></script>' } }, 4)).result;
      sse('tool_end', { id: 't2', ok: true });
      sse('tool_start', { id: 't3', name: 'foundry_write_artifact' });
      turn.good = (await rpc(turn.mcp_url, 'tools/call', { name: 'write_artifact', arguments: {
        html: '<!doctype html><title>Budget</title><h1>Budget</h1>', summary: 'Removed the outside script.' } }, 5)).result;
      sse('tool_end', { id: 't3', ok: true });
      turn.read = (await rpc(turn.mcp_url, 'tools/call', { name: 'read_artifact', arguments: {} }, 6)).result;
      sse('text', { delta: 'Built a budget page.' });
      sse('done', {});
      res.end();
    });
    s.listen(PORTS.harness, () => resolve(s));
  });
}

/** POST to a Studio turn and collect the SSE events. */
async function studioTurn(email, id, prompt, port = PORTS.mcp) {
  const r = await fetch(`http://localhost:${port}/studio/api/projects/${id}/turns`, {
    headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json' },
    method: 'POST', body: JSON.stringify({ prompt }),
  });
  const text = await r.text();
  const events = [...text.matchAll(/event: (\w+)\ndata: (.*)\n/g)].map(([, e, d]) => ({ event: e, data: JSON.parse(d) }));
  return { status: r.status, events, done: events.find((e) => e.event === 'done')?.data };
}

/** Store a Google link for a user, as the callback would, with these scopes. */
function seedLink(dir, key, email, scope) {
  process.env.TOKEN_ENCRYPTION_KEY = key;
  const { _encrypt } = require('./tokens.js');
  const store = path.join(dir, 'google-tokens.json');
  const data = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {};
  data[email] = { refresh_token: _encrypt(`rt-${email}`), scope, linked_at: new Date().toISOString() };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(store, JSON.stringify(data));
}

const asBrowser = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.mcp}${p}`, {
  ...opts, headers: { 'X-Forwarded-Email': email, ...(opts.headers || {}) },
});

/** A raw request to the gallery with a chosen Host header (fetch won't set Host). */
function hostGet(host, pathAndQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORTS.gallery, path: pathAndQuery, method: 'GET', headers: { Host: host, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

let rpcId = 0;
async function mcp(token, method, params) {
  const resp = await fetch(`http://localhost:${PORTS.mcp}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return { status: resp.status, headers: resp.headers, body: await resp.json().catch(() => ({})) };
}

const toolCall = (token, name, args) => mcp(token, 'tools/call', { name, arguments: args });
const textOf = (r) => r.body?.result?.content?.[0]?.text || '';

// ------------------------------------------------------------------- main
(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'foundry-test-'));
  const repo = path.resolve(__dirname, '..');
  const dex = await startFakeDex();
  const google = await startFakeGoogle();
  const model = await startFakeModel();
  const harness = await startFakeHarness();
  const tokenKey = crypto.randomBytes(32).toString('hex');
  const G = 'https://www.googleapis.com/auth/';
  const VIEWER = `openid email ${G}drive.metadata.readonly ${G}drive.file ${G}script.projects.readonly ${G}script.deployments.readonly`;
  const CREATOR = `openid email ${G}drive.metadata.readonly ${G}drive.file ${G}script.projects ${G}script.deployments`;
  seedLink(path.join(tmp, 'mcp'), tokenKey, 'dana@colgate.edu', VIEWER);
  seedLink(path.join(tmp, 'mcp'), tokenKey, 'erin@colgate.edu', CREATOR);
  // Linked before discovery existed: can publish, cannot list Drive.
  seedLink(path.join(tmp, 'mcp'), tokenKey, 'olga@colgate.edu', `openid email ${G}script.projects ${G}script.deployments`);
  // Studio builders and viewers for the sharing tests (the gallery asks this instance).
  seedLink(path.join(tmp, 'mcp'), tokenKey, 'gina@colgate.edu', VIEWER);
  seedLink(path.join(tmp, 'mcp'), tokenKey, 'hank@colgate.edu', VIEWER);

  const gallery = startProc('gallery', path.join(repo, 'server.js'), {
    PORT: String(PORTS.gallery), DATA_DIR: path.join(tmp, 'gallery'),
    TRUST_PROXY_AUTH: '1', INTERNAL_API_TOKEN: GALLERY_TOKEN,
    FOUNDRY_ADMINS: 'admin@colgate.edu',
    FOUNDRY_APEX: 'localhost', PUBLIC_ORIGIN: `http://localhost:${PORTS.gallery}`,
    PUBLISHER_INTERNAL_URL: `http://localhost:${PORTS.mcp}`, ACCESS_NO_TTL_MS: '0',
  }, repo);

  const mcpProc = startProc('mcp', path.join(__dirname, 'server.js'), {
    PORT: String(PORTS.mcp),
    FOUNDRY_HOST: `localhost:${PORTS.mcp}`,
    GALLERY_INTERNAL_URL: `http://localhost:${PORTS.gallery}`,
    STUDIO_NET_TTL_MS: '0',
    INTERNAL_API_TOKEN: GALLERY_TOKEN, EDGE_TOKEN, WORKER_TOKEN,
    DEX_ISSUER: ISSUER,
    MCP_CLIENT_ID: AUDIENCE,
    ALLOWED_EMAIL_DOMAIN: 'colgate.edu',
    TOKEN_ENCRYPTION_KEY: tokenKey,
    TOKEN_DATA_DIR: path.join(tmp, 'mcp'),
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_TOKEN_URL: `http://localhost:${PORTS.google}/token`,
    GOOGLE_DRIVE_API: `http://localhost:${PORTS.google}/drive`,
    GOOGLE_DRIVE_UPLOAD_API: `http://localhost:${PORTS.google}/upload`,
    GOOGLE_SCRIPT_API: `http://localhost:${PORTS.google}/script`,
    APPS_SCRIPT_LIVE: '1',
    STUDIO_MODEL_URL: `http://localhost:${PORTS.model}/v1`,
    STUDIO_MODEL: 'fake-model',
    STUDIO_DAILY_LIMIT: '5',
  }, __dirname);

  // A second publisher in Studio agent mode, sharing the gallery and Google.
  const agentProc = startProc('mcp-agent', path.join(__dirname, 'server.js'), {
    PORT: String(PORTS.agentMcp),
    FOUNDRY_HOST: `localhost:${PORTS.agentMcp}`, PUBLIC_SCHEME: 'http',
    GALLERY_INTERNAL_URL: `http://localhost:${PORTS.gallery}`,
    STUDIO_NET_TTL_MS: '0',
    INTERNAL_API_TOKEN: GALLERY_TOKEN, EDGE_TOKEN, WORKER_TOKEN, DEX_ISSUER: ISSUER, MCP_CLIENT_ID: AUDIENCE,
    ALLOWED_EMAIL_DOMAIN: 'colgate.edu',
    TOKEN_ENCRYPTION_KEY: tokenKey, TOKEN_DATA_DIR: path.join(tmp, 'mcp-agent'),
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_TOKEN_URL: `http://localhost:${PORTS.google}/token`,
    GOOGLE_DRIVE_API: `http://localhost:${PORTS.google}/drive`,
    GOOGLE_DRIVE_UPLOAD_API: `http://localhost:${PORTS.google}/upload`,
    GOOGLE_SCRIPT_API: `http://localhost:${PORTS.google}/script`,
    GOOGLE_SHEETS_API: `http://localhost:${PORTS.google}/sheets`,
    GOOGLE_SLIDES_API: `http://localhost:${PORTS.google}/slides`,
    GOOGLE_FORMS_API: `http://localhost:${PORTS.google}/forms`,
    WORKER_URL: `http://localhost:${PORTS.google}/worker`,
    COLGATE_WEB_BASE: `http://localhost:${PORTS.google}/colgate`,
    STUDIO_MODEL: 'openai/fake', STUDIO_MODEL_FAST: 'openai/fast', STUDIO_MODEL_SMART: 'anthropic/smart', STUDIO_AGENT_URL: `http://localhost:${PORTS.harness}/v1/agent`,
    APPS_SCRIPT_LIVE: '1',
  }, __dirname);
  const DOCS = `${G}drive.readonly ${G}spreadsheets.readonly ${G}presentations.readonly`;
  seedLink(path.join(tmp, 'mcp-agent'), tokenKey, 'erin@colgate.edu', `${CREATOR} ${DOCS}`);
  seedLink(path.join(tmp, 'mcp-agent'), tokenKey, 'dana@colgate.edu', VIEWER);
  seedLink(path.join(tmp, 'mcp-agent'), tokenKey, 'fay@colgate.edu', `${CREATOR} ${DOCS} ${G}forms.body.readonly`);

  const cleanup = () => {
    agentProc.kill(); harness.close();
    gallery.kill(); mcpProc.kill(); dex.close(); google.close(); model.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    if (!await waitFor(`http://localhost:${PORTS.gallery}/api/me`)) throw new Error('gallery did not start\n' + gallery._log.join(''));
    if (!await waitFor(`http://localhost:${PORTS.mcp}/healthz`)) throw new Error('mcp did not start\n' + mcpProc._log.join(''));
    if (!await waitFor(`http://localhost:${PORTS.agentMcp}/healthz`)) throw new Error('agent mcp did not start\n' + agentProc._log.join(''));

    const good = mintToken({ email: 'alice@colgate.edu', name: 'Alice', sub: 'u1' });

    console.log('\nOAuth discovery');
    {
      const r = await fetch(`http://localhost:${PORTS.mcp}/.well-known/oauth-protected-resource`);
      const b = await r.json();
      check('serves RFC 9728 protected-resource metadata', r.status === 200);
      check('points at the Dex issuer', b.authorization_servers?.[0] === ISSUER, JSON.stringify(b));
    }

    console.log('\nAuthorization-server discovery chain');
    {
      // An MCP client walks these three URLs in order for a path-bearing
      // issuer. Dex only answers the third; deploy/Caddyfile shims the first
      // two. This asserts the chain a real client actually follows.
      const base = `http://localhost:${PORTS.dex}`;
      const urls = [
        '/.well-known/oauth-authorization-server/dex',
        '/.well-known/openid-configuration/dex',
        '/dex/.well-known/openid-configuration',
      ];
      let first = null;
      for (const u of urls) {
        const r = await fetch(base + u);
        const ok = r.status === 200;
        check(`${u} answers`, ok, `HTTP ${r.status}`);
        if (!ok) continue;
        const meta = await r.json().catch(() => ({}));
        // The spec says a client MUST reject metadata whose issuer differs
        // from the one it built the URL from.
        check(`  issuer matches ${ISSUER}`, meta.issuer === ISSUER, `got ${meta.issuer}`);
        check('  advertises a jwks_uri', !!meta.jwks_uri, JSON.stringify(meta));
        first = first || JSON.stringify(meta);
      }
      const last = await (await fetch(base + urls[2])).json();
      check('all three serve the same document', JSON.stringify(last) === first);
    }

    console.log('\nIdentity');
    {
      const r = await mcp(null, 'tools/list');
      check('no token -> 401', r.status === 401);
      check('401 carries WWW-Authenticate with resource_metadata',
        /resource_metadata=/.test(r.headers.get('www-authenticate') || ''),
        r.headers.get('www-authenticate') || '(none)');
    }
    {
      const r = await mcp('not-a-jwt', 'tools/list');
      check('malformed token -> 401', r.status === 401);
    }
    {
      const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const forged = mintToken({ email: 'mallory@colgate.edu' }, { key: other.privateKey });
      const r = await mcp(forged, 'tools/list');
      check('token signed by an unknown key -> 401', r.status === 401,
        JSON.stringify(r.body));
    }
    {
      const r = await mcp(mintToken({ email: 'alice@colgate.edu', aud: 'some-other-client' }), 'tools/list');
      check('wrong audience -> 401', r.status === 401);
    }
    {
      const r = await mcp(mintToken({ email: 'outsider@gmail.com' }), 'tools/list');
      check('non-colgate.edu email -> 401', r.status === 401);
    }
    {
      const r = await mcp(mintToken({ email: 'alice@colgate.edu', exp: Math.floor(Date.now() / 1000) - 7200 }), 'tools/list');
      check('expired token -> 401', r.status === 401);
    }
    {
      const r = await mcp(good, 'tools/list');
      check('valid token -> 200', r.status === 200);
      const names = (r.body.result?.tools || []).map((t) => t.name).sort();
      check('advertises both tools',
        JSON.stringify(names) === '["list_my_foundry_apps","publish_to_colgate_foundry"]',
        JSON.stringify(names));
    }

    console.log('\nProtocol');
    {
      const r = await mcp(good, 'initialize', { protocolVersion: '2025-06-18' });
      check('initialize returns a protocol version', !!r.body.result?.protocolVersion);
      check('initialize names the server',
        r.body.result?.serverInfo?.name === 'colgate-foundry-publisher');
    }

    console.log('\npublish: static-preview');
    let staticId;
    {
      const r = await toolCall(good, 'publish_to_colgate_foundry', {
        title: 'Credit Calculator', description: 'Works out credits to graduation.',
        runtime: 'static-preview', scopes: [],
        files: { 'index.html': '<html><title>Credit Calculator</title><body>hi</body></html>' },
      });
      const out = JSON.parse(textOf(r) || '{}');
      staticId = out.gallery_id;
      check('returns a gallery id', !!staticId, textOf(r));
      check('deploy_status none', out.deploy_status === 'none', textOf(r));
      const card = await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts/${staticId}`,
        { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } })).json();
      check('card attributed to the token holder', card.owner_email === 'alice@colgate.edu', card.owner_email);
      check('card filed under Foundry/Previews', card.folder_path === 'Foundry / Previews', card.folder_path);
    }

    console.log('\npublish: apps-script (no Google link yet)');
    {
      const r = await toolCall(good, 'publish_to_colgate_foundry', {
        title: 'Roster Sync', runtime: 'apps-script',
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        files: {
          'index.html': '<html><body>ui</body></html>',
          'Code.gs': 'function doGet(){}',
          'appsscript.json': JSON.stringify({ webapp: { access: 'DOMAIN', executeAs: 'USER_ACCESSING' } }),
        },
      });
      const t = textOf(r);
      check('reports the tool error, not a protocol error', r.body.result?.isError === true);
      check('explains the one-time Google link', /link\/google/.test(t), t.slice(0, 200));
      check('mentions the per-user Apps Script API setting', /usersettings/.test(t));
    }

    console.log('\npublish: apps-script manifest guardrails');
    {
      // These run before any network call, so they are testable without Google.
      const { assertSafeManifest } = require('./deploy.js');
      const bad = { 'appsscript.json': JSON.stringify({ webapp: { access: 'DOMAIN', executeAs: 'USER_DEPLOYING' } }) };
      let threw = '';
      try { assertSafeManifest(bad); } catch (e) { threw = e.message; }
      check('rejects executeAs USER_DEPLOYING', /USER_ACCESSING/.test(threw), threw);

      const anyone = { 'appsscript.json': JSON.stringify({ webapp: { access: 'ANYONE', executeAs: 'USER_ACCESSING' } }) };
      threw = '';
      try { assertSafeManifest(anyone); } catch (e) { threw = e.message; }
      check('rejects access ANYONE', /DOMAIN/.test(threw), threw);
    }

    console.log('\nlist_my_foundry_apps');
    {
      const r = await toolCall(good, 'list_my_foundry_apps', {});
      const rows = JSON.parse(textOf(r) || '[]');
      check('lists exactly alice\'s one card', rows.length === 1, textOf(r));
      check('includes runtime and deploy status',
        rows.every((x) => x.runtime && x.deploy_status), textOf(r));

      check('each has a Foundry address and a Studio link',
        rows.every((x) => /^https?:\/\/localhost:\d+\/share\/[a-f0-9]{10}$/.test(x.address) && x.studio_url.endsWith(`/studio#from=card:${x.id}`)), textOf(r));

      const bob = mintToken({ email: 'bob@colgate.edu', sub: 'u2' });
      const rb = await toolCall(bob, 'list_my_foundry_apps', {});
      check('bob sees none of alice\'s apps', /No apps published/.test(textOf(rb)), textOf(rb));
      const shared = JSON.parse(textOf(await toolCall(bob, 'list_my_foundry_apps', { include_shared: true })) || '[]');
      check('include_shared lists what bob may see, not alice\'s unshared card',
        Array.isArray(shared) && !shared.some((x) => x.owner === 'alice@colgate.edu') && shared.every((x) => x.mine === false), JSON.stringify(shared).slice(0, 300));
    }

    console.log('\nrevision via `replaces`');
    {
      const bob = mintToken({ email: 'bob@colgate.edu', sub: 'u2' });
      const rb = await toolCall(bob, 'publish_to_colgate_foundry', {
        title: 'Hijack', runtime: 'static-preview', replaces: staticId,
        files: { 'index.html': '<html><body>mine now</body></html>' },
      });
      check('cannot replace someone else\'s app',
        rb.body.result?.isError === true && /not one of your apps/.test(textOf(rb)), textOf(rb));
      const rows = JSON.parse(textOf(await toolCall(good, 'list_my_foundry_apps', {})) || '[]');
      check('their card survives', rows.some((x) => x.id === staticId));
    }
    {
      const r = await toolCall(good, 'publish_to_colgate_foundry', {
        title: 'Credit Calculator', runtime: 'static-preview', replaces: staticId,
        files: { 'index.html': '<html><title>Credit Calculator v2</title><body>v2</body></html>' },
      });
      const out = JSON.parse(textOf(r) || '{}');
      check('creates a new card', !!out.gallery_id && out.gallery_id !== staticId);
      const rows = JSON.parse(textOf(await toolCall(good, 'list_my_foundry_apps', {})) || '[]');
      check('old card is gone, not duplicated', rows.length === 1, JSON.stringify(rows.map((x) => x.title)));
    }

    console.log('\ndiscovery: Apps Script projects from Google');
    {
      const r = await asBrowser('bob@colgate.edu', '/google/projects');
      const b = await r.json();
      check('unlinked user is asked to connect, as a viewer',
        b.needs === 'link' && b.link_url === '/link/google?tier=viewer', JSON.stringify(b));
    }
    {
      const b = await (await asBrowser('olga@colgate.edu', '/google/projects')).json();
      check('publisher linked before discovery is asked to re-link, keeping creator access',
        b.needs === 'link' && b.link_url === '/link/google?tier=creator', JSON.stringify(b));
    }
    {
      const r = await fetch(`http://localhost:${PORTS.mcp}/google/projects`);
      check('no verified identity -> 401', r.status === 401);
    }
    let erinList;
    {
      const b = await (await asBrowser('erin@colgate.edu', '/google/projects')).json();
      erinList = b.projects || [];
      const by = Object.fromEntries(erinList.map((p) => [p.id, p]));
      check('creator can publish', b.can_publish === true);
      check('own ready app uses its newest versioned web app',
        by[PROJ.readyMine]?.status === 'ready' && by[PROJ.readyMine].launchUrl === SCRIPT_URL('d1')
        && by[PROJ.readyMine].version === 2, JSON.stringify(by[PROJ.readyMine]));
      check('deployed code that allows framing is embeddable', by[PROJ.readyMine]?.embeddable === true);
      check('deployed code without it is not', by[PROJ.sharedReady]?.embeddable === false);
      check('embedding is checked against the deployed version, not HEAD',
        googleCalls.some((c) => c.path.endsWith(`${PROJ.readyMine}/content`) && c.search === '?versionNumber=2'));
      check('app shared with them is listed with its owner',
        by[PROJ.sharedReady]?.status === 'ready' && by[PROJ.sharedReady].ownedByMe === false
        && by[PROJ.sharedReady].owner.email === 'frank@colgate.edu');
      check('project with only the HEAD test deployment is not-deployed',
        by[PROJ.draft]?.status === 'not-deployed' && !by[PROJ.draft].launchUrl);
      check('someone else\'s run-as-owner app is hidden', !by[PROJ.theirsAsOwner]);
      check('own run-as-owner app is shown for review, with a reason',
        by[PROJ.mineAsOwner]?.status === 'review' && /Runs as its owner/.test(by[PROJ.mineAsOwner].reason || ''));
      check('project whose deployments are unreadable is still listed',
        by[PROJ.hidden]?.status === 'unknown');
    }
    {
      const b = await (await asBrowser('dana@colgate.edu', '/google/projects')).json();
      check('viewer can list but not publish', Array.isArray(b.projects) && b.projects.length > 0 && b.can_publish === false);
      const r = await asBrowser('dana@colgate.edu', `/google/projects/${PROJ.draft}/deploy`, { method: 'POST' });
      const body = await r.json();
      check('viewer deploy is refused with the creator link',
        r.status === 403 && body.link_url === '/link/google?tier=creator', JSON.stringify(body));
    }
    {
      const r = await asBrowser('erin@colgate.edu', `/google/projects/${PROJ.draft}/deploy`,
        { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } });
      check('cross-site deploy is refused', r.status === 403);
    }
    {
      const r = await asBrowser('erin@colgate.edu', `/google/projects/${PROJ.sharedReady}/deploy`, { method: 'POST' });
      check('cannot deploy a project they cannot edit', r.status === 404);
    }
    {
      googleCalls.length = 0;
      const r = await asBrowser('erin@colgate.edu', `/google/projects/${PROJ.draft}/deploy`, { method: 'POST' });
      const body = await r.json();
      check('owner deploys a draft as a web app', r.status === 200 && body.launch_url === SCRIPT_URL('dNew') && body.version === 7,
        JSON.stringify(body));
      const put = googleCalls.find((c) => c.method === 'PUT' && c.path.endsWith('/content'));
      const manifest = put && JSON.parse(JSON.parse(put.body).files.find((f) => f.name === 'appsscript').source);
      check('deploy sets colgate.edu-only, run-as-viewer, keeping the rest of the manifest',
        manifest?.webapp?.access === 'DOMAIN' && manifest.webapp.executeAs === 'USER_ACCESSING'
        && manifest.timeZone === 'America/New_York', JSON.stringify(manifest));
    }

    console.log('\ndiscovery: scripts inside a Sheet or Doc, added by link');
    {
      const add = (email, link) => asBrowser(email, '/google/projects/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link }) });
      const before = (await (await asBrowser('erin@colgate.edu', '/google/projects?refresh=1')).json()).projects;
      check('a script inside a sheet is not listed by Drive', !before.some((p) => p.id === BOUND_PROJECT));
      check('a link that isn\'t an editor link is refused', (await add('erin@colgate.edu', 'https://example.com/x')).status === 400);
      check('a project Google won\'t show you can\'t be added',
        (await add('erin@colgate.edu', 'https://script.google.com/d/missingProjAAAAAAAAAAAAA/edit')).status === 404);
      const r = await add('erin@colgate.edu', `https://script.google.com/home/projects/${BOUND_PROJECT}/edit`);
      check('adding it by its editor link works', r.status === 200 && (await r.json()).id === BOUND_PROJECT);
      const after = (await (await asBrowser('erin@colgate.edu', '/google/projects')).json()).projects;
      const bp = after.find((p) => p.id === BOUND_PROJECT);
      check('then it shows with its name, the sheet it lives in, and edit rights from that sheet',
        bp?.name === 'Roster helper' && bp.container?.name === 'Team Schedule' && bp.canEdit === true && bp.ownedByMe === true && bp.added === true,
        JSON.stringify(bp));
      const others = (await (await asBrowser('dana@colgate.edu', '/google/projects?refresh=1')).json()).projects || [];
      check('only for the person who added it', !others.some((p) => p.id === BOUND_PROJECT));
      check('"remove" stops showing it', (await asBrowser('erin@colgate.edu', `/google/projects/${BOUND_PROJECT}/forget`, { method: 'POST' })).status === 200
        && !(await (await asBrowser('erin@colgate.edu', '/google/projects')).json()).projects.some((p) => p.id === BOUND_PROJECT));
      check('adding from another site is refused', (await asBrowser('erin@colgate.edu', '/google/projects/add', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify({ link: BOUND_PROJECT }) })).status === 403);
    }

    console.log('\ndiscovery: showing a hand-written app inline');
    {
      const r = await asBrowser('erin@colgate.edu', `/google/projects/${PROJ.draft}/embed`, { method: 'POST' });
      check('embed refuses a project with no web app yet', r.status === 400);
    }
    {
      googleCalls.length = 0;
      const r = await asBrowser('erin@colgate.edu', `/google/projects/${PROJ.plain}/embed`, { method: 'POST' });
      const body = await r.json();
      check('owner enables inline viewing', r.status === 200 && body.updated === true, JSON.stringify(body));
      const put = googleCalls.find((c) => c.method === 'PUT' && c.path.endsWith('/content'));
      const files = put ? JSON.parse(put.body).files : [];
      const code = files.find((f) => f.name === 'Code')?.source || '';
      const wrap = files.find((f) => f.name === 'FoundryEmbed')?.source || '';
      check('their doGet is renamed, not rewritten',
        /function foundryOriginalDoGet_\(/.test(code) && !/function doGet\(/.test(code), code);
      check('a wrapper doGet sets ALLOWALL', /function doGet\(e\)/.test(wrap) && /ALLOWALL/.test(wrap));
      check('and puts the frame guard first in the page, allowing only the Foundry',
        /var FOUNDRY_FRAME_GUARD = "<style id=\\"foundry-frame-guard\\">/.test(wrap) && /out\.setContent\(/.test(wrap)
        && wrap.includes(`[\\"https://localhost:${PORTS.mcp}\\"]`), wrap.slice(wrap.indexOf('ALLOW'), wrap.indexOf('ALLOW') + 80));
      check('the existing deployment is updated, so the URL is unchanged',
        googleCalls.some((c) => c.method === 'PUT' && c.path.endsWith('/deployments/d7'))
        && !googleCalls.some((c) => c.method === 'POST' && c.path.endsWith('/deployments')));
    }

    console.log('\nstudio');
    const asJson = (email, p, body) => asBrowser(email, p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    let studioId;
    {
      const r = await asBrowser('gina@colgate.edu', '/studio');
      check('studio page is served to a signed-in user',
        r.status === 200 && /What do you want to build/.test(await r.text()));
      const list = await (await asBrowser('gina@colgate.edu', '/studio/api/projects')).json();
      check('studio reports a configured model', list.configured === true && list.model === 'fake-model');
      const c = await (await asJson('gina@colgate.edu', '/studio/api/projects', { prompt: 'A hello page' })).json();
      studioId = c.id;
      check('a new build is created', /^[a-f0-9]{16}$/.test(studioId || ''));
    }
    {
      const t = await studioTurn('gina@colgate.edu', studioId, 'A hello page');
      check('a turn streams deltas, then a done event', t.events.some((e) => e.event === 'delta') && !!t.done);
      check('the reply becomes version 1, titled from the artifact',
        t.done?.version?.n === 1 && t.done.title === 'Hello Studio' && t.done.version.check.ok === true, JSON.stringify(t.done));
      check('the prose is separated from the code', t.done?.message === 'Built a hello page.');
      check('the model gets the Foundry rules as the system prompt',
        /Foundry Studio/.test(modelRequests.at(-1).messages[0].content));
      check('in chat mode too, the model is told who it works for', /Who you are working for: gina@colgate\.edu/.test(modelRequests.at(-1).messages[0].content));
    }
    {
      const t = await studioTurn('gina@colgate.edu', studioId, 'Make it bigger');
      const sent = modelRequests.at(-1).messages.at(-1).content;
      check('the next turn sends the current file with the request',
        /Make it bigger/.test(sent) && /<title>Hello Studio<\/title>/.test(sent));
      check('and earlier turns as prose only, not every old version',
        !modelRequests.at(-1).messages.slice(1, -1).some((m) => /```html/.test(m.content)));
      check('version 2 exists', t.done?.version?.n === 2);
    }
    {
      const t = await studioTurn('gina@colgate.edu', studioId, 'Add a tracker');
      check('an outside script fails the checks', t.done?.version?.check?.ok === false
        && /evil\.example/.test(t.done.version.check.errors.join(' ')), JSON.stringify(t.done?.version?.check));
      const r = await asJson('gina@colgate.edu', `/studio/api/projects/${studioId}/save`, { version: 3 });
      check('a version that breaks a rule cannot be saved', r.status === 422);
    }
    {
      const t = await studioTurn('gina@colgate.edu', studioId, 'Ask me a question');
      check('a clarifying question makes no new version', t.done && !t.done.version && /Which sheet/.test(t.done.message));
      const t2 = await studioTurn('gina@colgate.edu', studioId, 'This one gets cut off');
      check('a reply cut off mid-file is flagged, with no version', t2.done?.truncated === true && !t2.done.version);
    }
    {
      const r = await (await asJson('gina@colgate.edu', `/studio/api/projects/${studioId}/save`, { version: 2 })).json();
      check('a clean version saves to the gallery', !!r.gallery_id && r.version === 2, JSON.stringify(r));
      const card = (await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts?owner=gina@colgate.edu`,
        { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } })).json())[0];
      check('the card belongs to its builder and is tagged studio',
        card?.owner_email === 'gina@colgate.edu' && card.tags.includes('studio') && card.external_id === `studio:${studioId}`);
      const again = await (await asJson('gina@colgate.edu', `/studio/api/projects/${studioId}/save`, { version: 2 })).json();
      const cards = await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts?owner=gina@colgate.edu`,
        { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } })).json();
      check('saving again replaces the card rather than duplicating it',
        cards.length === 1 && cards[0].id === again.gallery_id);
    }
    {
      const r = await asBrowser('hank@colgate.edu', `/studio/api/projects/${studioId}`);
      check('someone else\'s build is not found', r.status === 404);
      const t = await studioTurn('hank@colgate.edu', studioId, 'take over');
      check('nor can they add to it', t.status === 404);
      const x = await asJson('gina@colgate.edu', '/studio/api/projects', { prompt: 'x' });
      const xs = await asBrowser('gina@colgate.edu', '/studio/api/projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }, body: '{"prompt":"x"}',
      });
      check('cross-site writes are refused', x.status === 201 && xs.status === 403);
    }
    {
      const t = await studioTurn('gina@colgate.edu', studioId, 'one more');
      check('the daily limit stops further turns', t.status === 429);
    }

    console.log('\nstudio: agent mode');
    {
      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const list = await (await agentAs('erin@colgate.edu', '/studio/api/projects')).json();
      check('agent mode is reported', list.configured === true && list.agent === true);
      const { id } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"budget"}' })).json();
      const t = await studioTurn('erin@colgate.edu', id, 'A budget page', PORTS.agentMcp);
      const turn = harnessTurns.at(-1);
      check('the harness gets the build, the agent prompt and a ticketed tool URL',
        turn.build_id === id && /write_artifact/.test(turn.system)
        && new RegExp(`^http://localhost:${PORTS.agentMcp}/studio-mcp/[A-Za-z0-9_-]{32}\\?tools=[a-f0-9]{10}$`).test(turn.mcp_url), JSON.stringify({ ...turn, system: '…' }));
      check('the tool server offers exactly the Studio tools',
        turn.serverName === 'foundry-studio' && JSON.stringify(turn.tools) === '["write_artifact","read_artifact","search_drive","check_preview","read_file","find_form","colgate_search","colgate_page","list_folder","name_app","read_sheet","attach_sheet_data","read_doc","read_slides"]', JSON.stringify(turn.tools));
      check('search_drive returns the owner\'s Drive files', /Ready app|Draft/.test(turn.search?.content?.[0]?.text || ''), JSON.stringify(turn.search));
      const searchCall = googleCalls.filter((c) => c.path === '/drive/files' && /name\+contains|name%20contains/.test(c.search)).at(-1);
      check('search covers shared drives', /corpora=allDrives/.test(searchCall?.search || '') && /includeItemsFromAllDrives=true/.test(searchCall.search), searchCall?.search);
      const listed = JSON.parse(turn.folder?.content?.[0]?.text || '{}');
      check('list_folder lists a shared-drive folder from its link',
        listed.folder?.name === 'IT Docs' && listed.files?.map((f) => `${f.name}:${f.type}:${f.shared_drive}`).join(',') === 'Runbooks:folder:true,Team Handbook:document:true', JSON.stringify(listed));
      check('name_app names the app and cleans the web name', /title "Team Budget", web name "team-budget"/.test(turn.named?.content?.[0]?.text || ''), JSON.stringify(turn.named));
      check('the name reaches the browser while the turn runs',
        t.events.some((e) => e.event === 'name' && e.data.title === 'Team Budget' && e.data.slug === 'team-budget'));
      check('a write that breaks a rule tells the agent what to fix',
        /cannot be published/.test(turn.bad?.content?.[0]?.text || '') && /evil\.example/.test(turn.bad.content[0].text));
      check('the fixed write passes', /passes the Foundry checks/.test(turn.good?.content?.[0]?.text || ''));
      check('read_artifact returns the latest version', /<h1>Budget<\/h1>/.test(turn.read?.content?.[0]?.text || ''));
      const versions = t.events.filter((e) => e.event === 'version').map((e) => e.data);
      check('each saved version is pushed to the browser as it happens',
        versions.length === 2 && versions[0].check.ok === false && versions[1].check.ok === true);
      const tools = t.events.filter((e) => e.event === 'tool').map((e) => `${e.data.name}:${e.data.status}`);
      check('tool activity streams with friendly names, prefix removed',
        tools.includes('search_drive:running') && tools.includes('search_drive:done') && tools.includes('write_artifact:done'), tools.join(' '));
      check('the reply text streams and lands in done',
        t.done?.message === 'Working on it. Built a budget page.' && t.done.version?.n === 2, JSON.stringify(t.done));
      const proj = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('the model\'s name sticks over the page <title>', proj.title === 'Team Budget' && proj.slug === 'team-budget' && proj.named === true, JSON.stringify({ t: proj.title, s: proj.slug }));
      check('the conversation and both versions are stored',
        proj.messages.length === 2 && proj.versions.length === 2 && proj.versions[1].prompt === 'A budget page');
      const bad = await fetch(turn.mcp_url.replace(/[^/]+$/, 'x'.repeat(32) + '?tools=0'), { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
      check('a wrong ticket is refused', bad.status === 401);
      const r2 = await agentAs('hank@colgate.edu', `/studio/api/projects/${id}`);
      check('the build is still private to its owner', r2.status === 404);

      // Reading file contents through the same ticketed tools.
      const call = async (url, name, args) => (await (await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })).json()).result;
      const parse = (r) => { try { return JSON.parse(r.content[0].text); } catch { return null; } };
      const sheet = parse(await call(turn.mcp_url, 'read_sheet', { file: SHEET_ID }));
      check('read_sheet without a range shows each tab\'s headers and first rows',
        sheet?.name === 'Team Schedule' && sheet.tabs.length === 2 && sheet.tabs[0].headers[1] === 'Name'
        && sheet.tabs[0].first_rows.length === 1 && sheet.tabs[0].rows_in_grid === 215, JSON.stringify(sheet));
      const batch = googleCalls.filter((c) => c.path === 'batchGet').at(-1);
      check('tab names with quotes are escaped in ranges', /People''s%20list|People%27%27s/.test(batch?.search || ''), batch?.search);
      const ranged = parse(await call(turn.mcp_url, 'read_sheet', { file: SHEET_ID, range: "'Shifts'!A1:E600" }));
      check('a ranged read is capped at 500 rows, with a note', ranged?.rows.length === 500 && /500 of 600/.test(ranged.note || ''));
      const doc = parse(await call(turn.mcp_url, 'read_doc', { file: `https://docs.google.com/document/d/${DOC_ID}/edit` }));
      check('read_doc returns Markdown from a link', doc?.name === 'Team Handbook' && /# Team Handbook/.test(doc.text));
      const deck = parse(await call(turn.mcp_url, 'read_slides', { file: SLIDES_ID }));
      check('read_slides returns each slide\'s text and notes',
        deck?.slides.length === 2 && /Agenda/.test(deck.slides[0].text) && deck.slides[0].notes === 'Smile', JSON.stringify(deck));
      const notDoc = await call(turn.mcp_url, 'read_doc', { file: SHEET_ID });
      check('read_doc on a non-Doc says so', notDoc.isError === true);

      // A build from someone without the Docs connector.
      const { id: danaId } = await (await agentAs('dana@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      const dt = await studioTurn('dana@colgate.edu', danaId, 'A page with data from my sheet', PORTS.agentMcp);
      const dturn = harnessTurns.at(-1);
      check('without the Docs connector, a read explains how to connect',
        dturn.sheet?.isError === true && /Connect Google Docs/.test(dturn.sheet.content[0].text));
      const connect = dt.events.find((e) => e.event === 'connect')?.data;
      check('and the browser gets a connect link that returns to the build',
        connect?.what === 'docs' && connect.url.includes('connect=docs')
        && connect.url.includes(encodeURIComponent(`/studio#${danaId}`)), JSON.stringify(connect));

      // A build that read real data must be confirmed before saving.
      const { id: dataId } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      const et = await studioTurn('erin@colgate.edu', dataId, 'A schedule page with data from my sheet', PORTS.agentMcp);
      const ev = et.events.filter((e) => e.event === 'version').at(-1)?.data;
      check('a version built from a file lists it as a source', ev?.sources?.[0]?.name === 'Team Schedule', JSON.stringify(ev?.sources));
      const s1 = await agentAs('erin@colgate.edu', `/studio/api/projects/${dataId}/save`, { method: 'POST', body: '{"version":2}' });
      check('saving it asks for confirmation first', s1.status === 409 && (await s1.json()).needs_confirm === true);
      const s2 = await agentAs('erin@colgate.edu', `/studio/api/projects/${dataId}/save`, { method: 'POST', body: '{"version":2,"confirm_data":true}' });
      check('and saves once confirmed', s2.status === 200);
    }

    console.log('\nstudio: attaching sheet data');
    {
      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      const t = await studioTurn('erin@colgate.edu', id, 'attach my sheet and chart it', PORTS.agentMcp);
      const turn = harnessTurns.at(-1);
      const a = JSON.parse(turn.attach?.content?.[0]?.text || '{}');
      check('attach_sheet_data reads the whole range, not just a preview', a.rows_attached === 599 && a.total_rows === 599, JSON.stringify(a).slice(0, 200));
      check('the model gets headers, a count and 5 sample rows, not the data',
        a.element_id === 'foundry-data-shifts-list' && a.sample_rows.length === 5 && !('rows' in a) && JSON.stringify(a).length < 2000);
      check('the browser is told which datasets the build carries',
        t.events.some((e) => e.event === 'datasets' && e.data[0]?.rows === 599));
      const v = t.done?.version;
      const block = (v?.html || '').match(/<script type="application\/json" id="foundry-data-shifts-list">([\s\S]*?)<\/script>/);
      const ds = block && JSON.parse(block[1]);
      check('the preview HTML carries every row in a JSON block', ds?.rows.length === 599 && ds.headers[0] === 'r0', block ? 'ok' : (v?.html || '').slice(0, 200));
      check('read_artifact gives the model the app without the data', !/foundry-data-/.test(turn.read?.content?.[0]?.text || 'x'));
      const stored = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('a reopened build still shows the data', /foundry-data-shifts-list/.test(stored.versions.at(-1).html) && stored.datasets[0].rows === 599);
      const saved = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/save`, { method: 'POST', body: '{"confirm_data":true}' })).json();
      const raw = await (await fetch(`http://localhost:${PORTS.gallery}/raw/${saved.gallery_id}`, { headers: { 'X-Forwarded-Email': 'erin@colgate.edu' } })).text();
      check('the saved gallery copy includes the data', /foundry-data-shifts-list/.test(raw) && raw.includes('"r598"'));
      const blockText = raw.match(/id="foundry-data-shifts-list">([\s\S]*?)<\/script>/)?.[1] || '';
      check('a "</script>" inside cell text cannot break out of the block',
        !raw.includes('</script><img') && JSON.parse(blockText).rows.some((r) => r[0].startsWith('</script><img')));
    }

    console.log('\nstudio: publish as a Google app');
    {
      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      const t = await studioTurn('erin@colgate.edu', id, 'attach my sheet and chart it', PORTS.agentMcp);
      check('every Studio app gets the foundry.data helper in its preview', /id="foundry-runtime"/.test(t.done?.version?.html || ''));

      googleCalls.length = 0;
      const r = await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/publish`, { method: 'POST', body: '{}' });
      const pub = await r.json();
      check('publishing deploys and returns the live URL', r.status === 200 && /\/exec$/.test(pub.launch_url || '') && pub.version === 2, JSON.stringify(pub));
      const create = googleCalls.find((c) => c.method === 'POST' && c.path === '/script/projects');
      check('with one source sheet, the project is created inside it', JSON.parse(create?.body || '{}').parentId === SHEET_ID && pub.bound_to === SHEET_ID);
      const put = googleCalls.find((c) => c.method === 'PUT' && c.path.endsWith('/content'));
      const files = Object.fromEntries((put ? JSON.parse(put.body).files : []).map((f) => [f.name, f.source]));
      const manifest = JSON.parse(files.appsscript || '{}');
      check('the manifest is colgate.edu-only, runs as the viewer, read-only Sheets',
        manifest.webapp?.access === 'DOMAIN' && manifest.webapp.executeAs === 'USER_ACCESSING'
        && JSON.stringify(manifest.oauthScopes) === '["https://www.googleapis.com/auth/spreadsheets.readonly"]'
        && manifest.dependencies?.enabledAdvancedServices?.[0]?.serviceId === 'sheets', files.appsscript);
      check('Code.gs reads each attached range live and allows the gallery to frame it',
        /function getDataset\(name\)/.test(files.Code || '') && files.Code.includes(SHEET_ID) && files.Code.includes("'Shifts'!A:E")
        && /ALLOWALL/.test(files.Code) && /Ask erin@colgate\.edu to share it/.test(files.Code));
      check('the published page limits outside requests, ahead of the helper',
        /<meta http-equiv="Content-Security-Policy" content="connect-src 'self' blob: data:[^"]*"><script id="foundry-runtime">/.test(files.index || ''), (files.index || '').slice(0, 300));
      check('the published page has the helper but no data snapshot',
        /id="foundry-runtime"/.test(files.index || '') && !/<script type="application\/json" id="foundry-data-/.test(files.index || '<script type="application/json" id="foundry-data-'));
      check('the page hides itself unless the frame is the Foundry\'s: guard right after the doctype',
        /^(<!doctype html>)?<style id="foundry-frame-guard">html\{visibility:hidden!important\}<\/style><script>/i.test(files.index || '')
        && (files.index || '').includes(`var ALLOW = ["http://localhost:${PORTS.agentMcp}"]`), (files.index || '').slice(0, 200));
      const cards = await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts?owner=erin@colgate.edu&runtime=apps-script`,
        { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } })).json();
      const card = cards.find((c) => c.id === pub.gallery_id);
      check('so the gallery may frame it', card?.frameable === true, JSON.stringify(card).slice(0, 200));
      const shareIt = await fetch(`http://localhost:${PORTS.gallery}/share/${pub.gallery_id}`, { headers: { 'X-Forwarded-Email': 'erin@colgate.edu' }, redirect: 'manual' });
      check('and its share page shows it', shareIt.status === 200);
      // An app published some other way (no guard in its page).
      const imp = await (await fetch(`http://localhost:${PORTS.gallery}/api/import`, {
        method: 'POST', headers: { Authorization: `Bearer ${GALLERY_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ html: '<!doctype html><title>Plain</title><p>x</p>', title: 'Plain app', owner_email: 'erin@colgate.edu',
          runtime: 'apps-script', launch_url: 'https://script.google.com/macros/s/plainAAAAAAAAAAAAAAAAAAAA/exec', deploy_status: 'deployed' }),
      })).json();
      const all = await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts?runtime=apps-script`,
        { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } })).json();
      const plain = all.find((c) => c.title === 'Plain app');
      check('a Google app published without the guard is not frameable', imp && plain?.frameable === false, JSON.stringify(plain || imp).slice(0, 200));
      const sharePlain = plain && await fetch(`http://localhost:${PORTS.gallery}/share/${plain.id}`, { headers: { 'X-Forwarded-Email': plain.owner_email }, redirect: 'manual' });
      check('an app published without the guard is not framed: its share page goes to Google',
        plain && sharePlain.status === 302 && sharePlain.headers.get('location') === plain.launch_url, JSON.stringify(plain || {}).slice(0, 200));
      check('the gallery card is the live app with its real scopes',
        card?.launch_url === pub.launch_url && card.external_id === `bound_${SHEET_ID}`
        && JSON.stringify(card.scopes) === '["https://www.googleapis.com/auth/spreadsheets.readonly"]', JSON.stringify(card));

      googleCalls.length = 0;
      const again = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/publish`, { method: 'POST', body: '{}' })).json();
      check('publishing again updates the same project and deployment',
        again.updated === true && again.script_id === pub.script_id && again.launch_url === pub.launch_url
        && !googleCalls.some((c) => c.method === 'POST' && c.path === '/script/projects'), JSON.stringify(again));
      const cards2 = await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts?owner=erin@colgate.edu&runtime=apps-script`,
        { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } })).json();
      check('and still leaves one gallery card for the build', cards2.filter((c) => c.external_id === `bound_${SHEET_ID}`).length === 1);
      const byScript = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: JSON.stringify({ from: { script: pub.script_id } }) })).json();
      check('"Open in Studio" on your own Google app opens its build', byScript.id === id && byScript.existing === true, JSON.stringify(byScript));
      const byCard = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: JSON.stringify({ from: { card: again.gallery_id } }) })).json();
      check('and so does its gallery card', byCard.id === id && byCard.existing === true, JSON.stringify(byCard));

      // A Google app made outside the Studio: whoever can edit it edits it here from now on.
      DEPLOYMENTS[PAGE_PROJECT] = [HEAD, webApp(2, 'dPage', 'DOMAIN', 'USER_ACCESSING')];
      const pageUrl = SCRIPT_URL('dPage');
      const ed = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST',
        body: JSON.stringify({ from: { script: PAGE_PROJECT, name: 'Room finder', edit: true, launch_url: pageUrl } }) })).json();
      const eb = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${ed.id}`)).json();
      check('an app you can edit opens in the Studio as that live app', eb.app?.script_id === PAGE_PROJECT && eb.app.launch_url === pageUrl, JSON.stringify(eb.app));
      googleCalls.length = 0;
      const up = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${ed.id}/publish`, { method: 'POST', body: '{}' })).json();
      check('and publishing updates that project and deployment, at the same URL',
        up.script_id === PAGE_PROJECT && up.updated === true && up.launch_url === pageUrl
        && !googleCalls.some((c) => c.method === 'POST' && c.path === '/script/projects')
        && googleCalls.some((c) => c.method === 'PUT' && c.path === `/script/projects/${PAGE_PROJECT}/deployments/dPage`), JSON.stringify(up));
      const pagePut = googleCalls.find((c) => c.method === 'PUT' && c.path === `/script/projects/${PAGE_PROJECT}/content`);
      const pageFiles = Object.fromEntries((pagePut ? JSON.parse(pagePut.body).files : []).map((f) => [f.name, f.source]));
      check('it keeps the project\'s own server code and replaces only its page',
        /function listRooms/.test(pageFiles.Code || '') && /createHtmlOutputFromFile\("index"\)/.test(pageFiles.Code)
        && /foundry-frame-guard/.test(pageFiles.index || '') && !('FoundryData' in pageFiles)
        && JSON.parse(pageFiles.appsscript || '{}').webapp?.executeAs === 'USER_ACCESSING', Object.keys(pageFiles).join(','));
      const reopen = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: JSON.stringify({ from: { script: PAGE_PROJECT, edit: true } }) })).json();
      check('opening it again finds the same build', reopen.id === ed.id && reopen.existing === true);
      // A build that got the old "rebuild the server calls" note gets the in-place one once.
      const noteFile = path.join(tmp, 'mcp-agent', 'studio', `${ed.id}.json`);
      const nj = JSON.parse(fs.readFileSync(noteFile, 'utf8'));
      nj.origin.told = true;
      fs.writeFileSync(noteFile, JSON.stringify(nj));
      await studioTurn('erin@colgate.edu', ed.id, 'tweak: save the reviews', PORTS.agentMcp);
      check('an in-place build told the old note is told to keep the script\'s own functions',
        /edits an existing Apps Script project in place/.test(harnessTurns.at(-1).prompt) && /listRooms/.test(harnessTurns.at(-1).prompt));
      await studioTurn('erin@colgate.edu', ed.id, 'tweak: again', PORTS.agentMcp);
      check('(once)', !/in place/.test(harnessTurns.at(-1).prompt));

      // A build opened before pages were recorded: publishing finds the page, never replaces the project.
      const edFile = path.join(tmp, 'mcp-agent', 'studio', `${ed.id}.json`);
      const edJson = JSON.parse(fs.readFileSync(edFile, 'utf8'));
      delete edJson.origin.page;
      fs.writeFileSync(edFile, JSON.stringify(edJson));
      googleCalls.length = 0;
      const legacy = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${ed.id}/publish`, { method: 'POST', body: '{}' })).json();
      const lput = googleCalls.find((c) => c.method === 'PUT' && c.path === `/script/projects/${PAGE_PROJECT}/content`);
      const lfiles = Object.fromEntries((lput ? JSON.parse(lput.body).files : []).map((f) => [f.name, f.source]));
      check('an older build still keeps the script\'s own code when published',
        legacy.script_id === PAGE_PROJECT && /function listRooms/.test(lfiles.Code || '') && /foundry-frame-guard/.test(lfiles.index || '')
        && JSON.parse(fs.readFileSync(edFile, 'utf8')).origin.page === 'index.html', JSON.stringify(legacy));

      // Test in Google: the version runs at the script's test URL; nothing is versioned or deployed.
      googleCalls.length = 0;
      const tr = await agentAs('erin@colgate.edu', `/studio/api/projects/${ed.id}/test`, { method: 'POST', body: '{}' });
      const tb = await tr.json();
      const tput = googleCalls.find((c) => c.method === 'PUT' && c.path === `/script/projects/${PAGE_PROJECT}/content`);
      check('"Test in Google" saves the page into the script and returns its test URL',
        tr.status === 200 && /\/dev$/.test(tb.test_url || '') && /function listRooms/.test(tput?.body || ''), JSON.stringify(tb));
      check('without making a version or touching a deployment, so the live app is unchanged',
        !googleCalls.some((c) => c.method === 'POST' && /\/versions$|\/deployments$/.test(c.path))
        && !googleCalls.some((c) => c.method === 'PUT' && /\/deployments\//.test(c.path)));
      const edView = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${ed.id}`)).json();
      check('the preview stands in for the script\'s server calls instead of crashing',
        /id="foundry-preview-run"/.test(edView.versions[0].html) && /Test in Google/.test(edView.versions[0].html));
      const { id: noApp } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      await studioTurn('erin@colgate.edu', noApp, 'tweak: a page', PORTS.agentMcp);
      const na = await agentAs('erin@colgate.edu', `/studio/api/projects/${noApp}/test`, { method: 'POST', body: '{}' });
      check('a build that was never published is asked to publish once first', na.status === 409);

      // Someone who can only view the script is told so before anything is sent to Google.
      const fv = await (await agentAs('fay@colgate.edu', '/studio/api/projects', { method: 'POST',
        body: JSON.stringify({ from: { script: PAGE_PROJECT, edit: true, launch_url: pageUrl } }) })).json();
      await agentAs('fay@colgate.edu', `/studio/api/projects/${fv.id}`); // exists
      googleCalls.length = 0;
      const fr = await agentAs('fay@colgate.edu', `/studio/api/projects/${fv.id}/publish`, { method: 'POST', body: '{}' });
      const fb = await fr.json();
      check('publishing a script you can only view says so, and changes nothing',
        fr.status === 403 && /view .* but not edit/.test(fb.error) && !googleCalls.some((c) => c.method === 'PUT'), JSON.stringify(fb));

      const { explainScriptError } = require('./deploy.js');
      check('a permission refusal is not blamed on the Apps Script API switch',
        !/usersettings/.test(explainScriptError('The caller does not have permission', 'PUT'))
        && /but not edit it/.test(explainScriptError('The caller does not have permission', 'PUT')));
      check('Google\'s own "turn on the API" message is passed on as it is',
        explainScriptError('User has not enabled the Apps Script API. Enable it by visiting https://script.google.com/home/usersettings then retry.')
          .endsWith('then retry.'));
      check('a disabled API in the Foundry\'s cloud project is put on the admin',
        /Foundry admin/.test(explainScriptError('Apps Script API has not been used in project 123 before or it is disabled.')));

      // Import: a gallery card plus a linked Studio build, for people who can edit it.
      const importAs = (email, from) => agentAs(email, '/studio/api/projects', { method: 'POST', body: JSON.stringify({ from: { ...from, import: true } }) });
      const notEditor = await importAs('dana@colgate.edu', { script: PAGE_PROJECT });
      check('someone who can only view a script can\'t import it', notEditor.status === 403 && /Customize/.test((await notEditor.json()).error));
      const ir = await importAs('erin@colgate.edu', { script: PAGE_PROJECT });
      const ib = await ir.json();
      check('a script already published from the Studio is already in the gallery: import opens its build',
        ir.status === 200 && ib.id === ed.id && ib.existing === true && ib.gallery_id === legacy.gallery_id, JSON.stringify(ib));
      const galleryCard = (gid) => fetch(`http://localhost:${PORTS.gallery}/api/artifacts/${gid}`, { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } }).then((r) => r.json());
      const again2 = await (await importAs('erin@colgate.edu', { script: PAGE_PROJECT })).json();
      check('importing twice doesn\'t make a second card', again2.id === ed.id && again2.existing === true);

      DEPLOYMENTS[BOUND_PROJECT] = [HEAD];
      const br = await importAs('erin@colgate.edu', { script: BOUND_PROJECT });
      const bb = await br.json();
      const bc = bb.gallery_id && await galleryCard(bb.gallery_id);
      check('importing a script inside a sheet makes a Studio build and a gallery card', br.status === 201 && bb.imported && bb.title === 'Roster helper');
      check('the card is the importer\'s, at a Foundry address, governed by the sheet\'s sharing',
        bc?.runtime === 'apps-script' && bc.external_id === BOUND_PROJECT && bc.owner_email === 'erin@colgate.edu' && bc.slug === 'roster-helper'
        && bc.acl_file === SHEET_ID && bc.deploy_status === 'none' && bc.tags.includes('imported'), JSON.stringify(bc).slice(0, 300));
      const bFromCard = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: JSON.stringify({ from: { card: bb.gallery_id } }) })).json();
      check('"Open in Studio" on the imported card opens the linked build', bFromCard.id === bb.id && bFromCard.existing === true);
      googleCalls.length = 0;
      const bp = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${bb.id}/publish`, { method: 'POST', body: '{}' })).json();
      const bput = googleCalls.find((c) => c.method === 'PUT' && c.path === `/script/projects/${BOUND_PROJECT}/content`);
      check('publishing it deploys that same script (a first web app), keeping its code',
        bp.script_id === BOUND_PROJECT && /\/exec$/.test(bp.launch_url || '') && /listRooms/.test(bput?.body || '')
        && !googleCalls.some((c) => c.method === 'POST' && c.path === '/script/projects'), JSON.stringify(bp));
      const bc2 = await galleryCard(bp.gallery_id);
      check('and the card goes live at the same address', bc2.launch_url === bp.launch_url && bc2.slug === 'roster-helper' && bc2.frameable === false, JSON.stringify(bc2).slice(0, 300));
      const snap = await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/save`, { method: 'POST', body: '{"confirm_data":true}' });
      check('a live app can\'t be overwritten by a snapshot save', snap.status === 409);

      const { id: dId } = await (await agentAs('dana@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      await studioTurn('dana@colgate.edu', dId, 'a page', PORTS.agentMcp);
      const dr = await agentAs('dana@colgate.edu', `/studio/api/projects/${dId}/publish`, { method: 'POST', body: '{}' });
      const db = await dr.json();
      check('without publishing access, it asks for it and returns to the build',
        dr.status === 403 && db.link_url === `/link/google?tier=creator&return=${encodeURIComponent(`/studio#${dId}`)}`, JSON.stringify(db));

      process.env.TOKEN_DATA_DIR = path.join(tmp, 'unused');
      const { publishProblems, buildAppsScript } = require('./studio.js');
      const proj = { title: 'X', owner: 'a@colgate.edu', data: { s: { file: SHEET_ID, range: 'A:B', source: 'S', rows: [] } } };
      check('an app that reads the snapshot directly must switch to foundry.data first',
        publishProblems(proj, { html: "<script>JSON.parse(document.getElementById('foundry-data-s').textContent)</script>" })
          .some((p) => /foundry\.data/.test(p)));
      check('data attached before live publishing must be refreshed first',
        publishProblems({ ...proj, data: { s: { range: 'A:B', rows: [] } } }, { html: '<p>x</p>' }).some((p) => /refresh the data/.test(p)));
      const two = buildAppsScript({ ...proj, data: { a: { file: 'f1', range: 'A:B' }, b: { file: 'f2', range: 'A:B' } } }, { html: '<p>x</p>' });
      check('data from several files makes a standalone project', two.parentId === null);
      const none = buildAppsScript({ title: 'X', owner: 'a@colgate.edu' }, { html: '<p>x</p>' });
      check('an app with no data asks for no Google scopes', JSON.stringify(none.scopes) === '[]'
        && !/enabledAdvancedServices/.test(none.files['appsscript.json']));
    }

    console.log('\nshort names');
    {
      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const G_HOST = (slug) => `${slug}.localhost:${PORTS.gallery}`;

      // A live Google app at a short name: a plain redirect, Google decides access.
      const { id: appId } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      await studioTurn('erin@colgate.edu', appId, 'attach my sheet', PORTS.agentMcp);
      const pub = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${appId}/publish`, { method: 'POST', body: '{"slug":"Budget-App"}' })).json();
      check('publishing with a short name records it (lowercased)', pub.slug === 'budget-app', JSON.stringify(pub));
      const go = await hostGet(G_HOST('budget-app'), '/');
      check('a Google app\'s short name redirects to its Google URL', go.status === 302 && go.headers.location === pub.launch_url);
      const list = await (await agentAs('erin@colgate.edu', '/studio/api/projects')).json();
      check('the Studio knows the short-address pattern', list.app_origin === `http://{name}.localhost:${PORTS.agentMcp}`, list.app_origin);

      // A plain artifact at a short name: signed-in people only, via a handoff.
      // Gina's earlier build: version 2 is the clean one.
      const saved = await (await asJson('gina@colgate.edu', `/studio/api/projects/${studioId}/save`, { slug: 'hello', version: 2 })).json();
      check('saving a snapshot with a short name', saved.slug === 'hello', JSON.stringify(saved));
      const anon = await hostGet(G_HOST('hello'), '/');
      check('without a session, a short name sends you to sign in on the main site',
        anon.status === 302 && anon.headers.location === `http://localhost:${PORTS.gallery}/go/auth?slug=hello&rd=%2F`, anon.headers.location);
      const forged = await hostGet(G_HOST('hello'), '/', { 'X-Forwarded-Email': 'gina@colgate.edu' });
      check('a forged identity header on a short-name host is ignored', forged.status === 302);
      const hand = await fetch(`http://localhost:${PORTS.gallery}/go/auth?slug=hello&rd=%2F`, {
        headers: { 'X-Forwarded-Email': 'gina@colgate.edu' }, redirect: 'manual' });
      const back = new URL(hand.headers.get('location') || 'http://x');
      check('the main site hands over with a short-lived ticket', hand.status === 302 && back.host === G_HOST('hello')
        && back.pathname === '/__foundry_auth' && back.searchParams.get('t'));
      const auth = await hostGet(G_HOST('hello'), back.pathname + back.search);
      const cookie = (auth.headers['set-cookie'] || [''])[0].split(';')[0];
      check('the ticket becomes an HttpOnly cookie for that host only',
        auth.status === 302 && auth.headers.location === '/' && /^foundry_app=/.test(cookie)
        && /HttpOnly/.test(auth.headers['set-cookie'][0]) && !/Domain=/i.test(auth.headers['set-cookie'][0]));
      const page = await hostGet(G_HOST('hello'), '/', { Cookie: cookie });
      check('with it, the app is served in the opaque sandbox', page.status === 200 && /sandbox allow-scripts/.test(page.headers['content-security-policy'] || ''));
      const other = await hostGet(G_HOST('budget-app'), '/', { Cookie: cookie });
      check('(Google apps redirect regardless)', other.status === 302);
      const reuse = await hostGet(G_HOST('hello'), back.pathname + back.search.replace(/t=[^&]+/, 't=' + encodeURIComponent(back.searchParams.get('t').replace(/(\.[A-Za-z0-9_-]{10})(.)/, (_, a, c) => a + (c === 'A' ? 'B' : 'A')))));
      check('a tampered ticket is refused', reuse.status === 400);
      const missing = await hostGet(G_HOST('nope'), '/');
      check('an unknown short name is a 404', missing.status === 404);

      // Names are unique, validated, and a clash keeps the existing card.
      const { id: otherId } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      await studioTurn('erin@colgate.edu', otherId, 'a page', PORTS.agentMcp);
      const clash = await agentAs('erin@colgate.edu', `/studio/api/projects/${otherId}/save`, { method: 'POST', body: '{"slug":"hello"}' });
      const cb = await clash.json();
      check('a taken short name is refused, pointing at the field', clash.status === 409 && cb.field === 'slug' && /taken/.test(cb.error));
      const reserved = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${otherId}/save`, { method: 'POST', body: '{"slug":"api"}' })).json();
      check('reserved names are refused', /reserved/.test(reserved.error || ''), JSON.stringify(reserved));
      const still = await hostGet(G_HOST('hello'), '/', { Cookie: cookie });
      check('and the existing app keeps its address', still.status === 200);
      const keep = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${appId}/publish`, { method: 'POST', body: '{}' })).json();
      check('republishing keeps the short name', keep.slug === 'budget-app' && keep.updated === true, JSON.stringify(keep));
    }

    console.log('\nGoogle sharing decides who sees a card');
    {
      const galleryAs = (email, p) => fetch(`http://localhost:${PORTS.gallery}${p}`, { headers: { 'X-Forwarded-Email': email } });
      const { id } = await (await asJson('gina@colgate.edu', '/studio/api/projects', { prompt: 'x' })).json();
      // Gina's turns are used up for today; reuse her earlier clean build.
      const saved = await (await asJson('gina@colgate.edu', `/studio/api/projects/${studioId}/save`, { version: 2 })).json();
      const file = driveStore.get(saved.drive_file?.id);
      check('saving a snapshot writes it as an HTML file in the owner\'s Drive',
        file?.owner === 'gina@colgate.edu' && /Hello Studio/.test(file.html) && /\.html$/.test(file.name)
        && driveStore.get(file.parents?.[0])?.name === 'Colgate App Foundry', JSON.stringify({ saved, name: file?.name }));
      const card = await (await galleryAs('gina@colgate.edu', `/api/artifacts/${saved.gallery_id}`)).json();
      check('the card is governed by that Drive file', card.acl_file === saved.drive_file.id);

      const hankList = await (await galleryAs('hank@colgate.edu', '/api/artifacts?folder=')).json();
      check('someone it isn\'t shared with doesn\'t see the card', !hankList.some((a) => a.id === saved.gallery_id));
      check('nor can they open it directly', (await galleryAs('hank@colgate.edu', `/raw/${saved.gallery_id}`)).status === 404
        && (await galleryAs('hank@colgate.edu', `/share/${saved.gallery_id}`)).status === 404);
      check('samples with no owner stay visible to everyone', hankList.some((a) => !a.owner_email));

      await fetch(`http://localhost:${PORTS.google}/__test/share`, { method: 'POST', body: JSON.stringify({ id: saved.drive_file.id, email: 'hank@colgate.edu' }) });
      const after = await (await galleryAs('hank@colgate.edu', '/api/artifacts?folder=')).json();
      check('once shared in Google, they see it', after.some((a) => a.id === saved.gallery_id));
      check('and can open it', (await galleryAs('hank@colgate.edu', `/raw/${saved.gallery_id}`)).status === 200);
      const zed = await (await galleryAs('zed@colgate.edu', '/api/artifacts?folder=')).json();
      check('someone who never connected Google sees only public samples and their own', !zed.some((a) => a.owner_email));

      const again = await (await asJson('gina@colgate.edu', `/studio/api/projects/${studioId}/save`, { version: 2 })).json();
      check('saving again updates the same Drive file, keeping its sharing',
        again.drive_file?.id === saved.drive_file.id && driveStore.get(saved.drive_file.id).viewers.has('hank@colgate.edu'),
        JSON.stringify(again));
      check('and the new card still follows it', (await galleryAs('hank@colgate.edu', `/raw/${again.gallery_id}`)).status === 200);

      const { id: olgaId } = await (await asJson('olga@colgate.edu', '/studio/api/projects', { prompt: 'x' })).json();
      await studioTurn('olga@colgate.edu', olgaId, 'A hello page');
      const noStore = await asJson('olga@colgate.edu', `/studio/api/projects/${olgaId}/save`, {});
      const ns = await noStore.json();
      check('without Drive permission, saving explains and links to the consent, returning to the build',
        noStore.status === 403 && ns.link_url === `/link/google?tier=creator&return=${encodeURIComponent(`/studio#${olgaId}`)}`, JSON.stringify(ns));

      // Open in Studio / Customize, from the gallery.
      const open = (email, from) => asJson(email, '/studio/api/projects', { from });
      const own = await (await open('gina@colgate.edu', { card: again.gallery_id })).json();
      check('"Open in Studio" on your own card opens the build behind it', own.id === studioId && own.existing === true, JSON.stringify(own));
      const cr = await open('hank@colgate.edu', { card: again.gallery_id });
      const copy = await cr.json();
      check('"Customize" on a card shared with you makes you a new build', cr.status === 201 && copy.id !== studioId && !copy.existing
        && /\(copy\)$/.test(copy.title), JSON.stringify(copy));
      const cb = await (await asBrowser('hank@colgate.edu', `/studio/api/projects/${copy.id}`)).json();
      const v1 = cb.versions?.[0]?.html || '';
      check('the copy starts from the card as it is, with the Foundry\'s additions once, not twice',
        cb.versions?.length === 1 && /Hello Studio/.test(v1) && v1.split('id="foundry-runtime"').length === 2, v1.slice(0, 300));
      check('and says whose it was', /gina@colgate\.edu/.test(cb.messages?.[1]?.content || ''), JSON.stringify(cb.messages));
      check('the original build is not theirs to open', (await asBrowser('hank@colgate.edu', `/studio/api/projects/${studioId}`)).status === 404);
      const zr = await open('zed@colgate.edu', { card: again.gallery_id });
      check('a card that isn\'t shared with you can\'t be customized', zr.status === 404 && !/Hello/.test(await zr.text()));
      check('nor can a made-up card id', (await open('hank@colgate.edu', { card: '../x' })).status === 404);

      // The gallery answers the Studio for a named viewer, never more than they may see.
      const svc = (p) => fetch(`http://localhost:${PORTS.gallery}${p}`, { headers: { Authorization: `Bearer ${GALLERY_TOKEN}` } });
      check('as=<viewer> limits the service to what that viewer sees',
        (await (await svc(`/api/artifacts?as=hank@colgate.edu`)).json()).some((a) => a.id === again.gallery_id)
        && !(await (await svc(`/api/artifacts?as=zed@colgate.edu`)).json()).some((a) => a.id === again.gallery_id)
        && (await svc(`/raw/${again.gallery_id}?download=1&as=zed@colgate.edu`)).status === 404);
      const forgedAs = await galleryAs('zed@colgate.edu', `/raw/${again.gallery_id}?as=hank@colgate.edu`);
      check('a browser can\'t borrow someone else\'s view with as=', forgedAs.status === 404);
      const hankMcp = mintToken({ email: 'hank@colgate.edu', sub: 'u-hank' });
      const hs = JSON.parse(textOf(await toolCall(hankMcp, 'list_my_foundry_apps', { include_shared: true })) || '[]');
      check('the skill\'s tool lists apps shared with the user, marked as theirs or not',
        hs.some((x) => x.id === again.gallery_id && x.mine === false && x.owner === 'gina@colgate.edu'), JSON.stringify(hs).slice(0, 300));

      // A Google app found in your account: its page becomes a Studio build.
      const sr = await open('hank@colgate.edu', { script: PAGE_PROJECT, name: 'Room finder' });
      const fromScript = await sr.json();
      check('"Open in Studio" on an Apps Script project starts a build from its page', sr.status === 201 && fromScript.title === 'Room finder', JSON.stringify(fromScript));
      const sb = await (await asBrowser('hank@colgate.edu', `/studio/api/projects/${fromScript.id}`)).json();
      check('with the page as version 1', /<h1>Room finder<\/h1>/.test(sb.versions?.[0]?.html || ''));
      await studioTurn('hank@colgate.edu', fromScript.id, 'make it nicer');
      const told = JSON.stringify(modelRequests.at(-1).messages.at(-1).content);
      check('the model is told about the server code it left behind, once', /copied from an Apps Script project/.test(told) && /listRooms/.test(told));
      await studioTurn('hank@colgate.edu', fromScript.id, 'and bigger');
      check('(only once)', !/copied from an Apps Script project/.test(JSON.stringify(modelRequests.at(-1).messages.at(-1).content)));
      const denied = await open('hank@colgate.edu', { script: 'forbiddenProjAAAAAAAAAAAA' });
      check('a project Google won\'t show you is refused', denied.status === 404);
      const unlinked = await (await open('zed@colgate.edu', { script: PAGE_PROJECT })).json();
      check('without Google connected, it asks you to connect and comes back',
        unlinked.link_url === `/link/google?tier=viewer&return=${encodeURIComponent('/studio#from=script%3A' + PAGE_PROJECT)}`, JSON.stringify(unlinked));

      // Sharing hands out a Foundry address: a card without one gets one from its title.
      const imp = await (await fetch(`http://localhost:${PORTS.gallery}/api/import`, {
        method: 'POST', headers: { Authorization: `Bearer ${GALLERY_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ html: '<p>t</p>', title: 'Gina\u2019s Tracker!', owner_email: 'gina@colgate.edu' }),
      })).json();
      const cid = imp.imported[0].id;
      const named = (email) => fetch(`http://localhost:${PORTS.gallery}/api/artifacts/${cid}/short-name`, { method: 'POST', headers: { 'X-Forwarded-Email': email } });
      check('someone else can\'t name your card', (await named('hank@colgate.edu')).status === 403);
      const sn = await (await named('gina@colgate.edu')).json();
      check('Copy link gives a card a short name from its title', sn.slug === 'gina-s-tracker' && sn.url === `http://gina-s-tracker.localhost:${PORTS.gallery}`, JSON.stringify(sn));
      check('and keeps it after that', (await (await named('gina@colgate.edu')).json()).slug === 'gina-s-tracker');
      await fetch(`http://localhost:${PORTS.gallery}/api/import`, {
        method: 'POST', headers: { Authorization: `Bearer ${GALLERY_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ html: '<p>t</p>', title: 'Gina\u2019s Tracker', owner_email: 'gina@colgate.edu' }),
      }).then((r) => r.json()).then(async (j) => {
        const r2 = await (await fetch(`http://localhost:${PORTS.gallery}/api/artifacts/${j.imported[0].id}/short-name`, { method: 'POST', headers: { 'X-Forwarded-Email': 'gina@colgate.edu' } })).json();
        check('a taken name gets a number', r2.slug === 'gina-s-tracker-2', JSON.stringify(r2));
      });
      const me = await (await galleryAs('gina@colgate.edu', '/api/me')).json();
      check('the gallery tells the page its public address', me.public_origin === `http://localhost:${PORTS.gallery}`, JSON.stringify(me));
    }

    console.log('\nstudio: a fast or strong model per turn');
    {
      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      const t1 = await studioTurn('erin@colgate.edu', id, 'tweak: a hello page', PORTS.agentMcp);
      check('the model is told who it works for, and to ignore its own account',
        /Who you are working for: erin@colgate\.edu/.test(harnessTurns.at(-1).system || '') && /belong to the service that runs you/.test(harnessTurns.at(-1).system));
      check('a first build goes to the strong model', harnessTurns.at(-1).model === 'anthropic/smart' && t1.done?.model === 'anthropic/smart', harnessTurns.at(-1).model);
      check('and the browser is told which and why', t1.events.some((e) => e.event === 'model' && e.data.why === 'first build'));
      await studioTurn('erin@colgate.edu', id, 'tweak: make the title blue', PORTS.agentMcp);
      check('a small change to a working app goes to the fast one', harnessTurns.at(-1).model === 'openai/fast', harnessTurns.at(-1).model);
      await studioTurn('erin@colgate.edu', id, "still: it's broken, nothing shows", PORTS.agentMcp);
      check('"it\'s broken" goes to the strong one', harnessTurns.at(-1).model === 'anthropic/smart');
      const kept = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('each reply records its model', kept.messages.filter((m) => m.role === 'assistant').map((m) => m.model).join() === 'anthropic/smart,openai/fast,anthropic/smart');
    }

    console.log('\nstudio: each person sees only their rows');
    {
      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      const t = await studioTurn('erin@colgate.edu', id, 'rows per person: a checklist', PORTS.agentMcp);
      const turn = harnessTurns.at(-1);
      const a = JSON.parse(turn.attach?.content?.[0]?.text || '{}');
      check('attach_sheet_data takes the viewer column by letter and the admin column by name',
        /"Owner"/.test(a.row_access || '') && /"Admins"/.test(a.row_access), JSON.stringify(a).slice(0, 300));
      check('an unknown column is refused, listing the headers', turn.badColumn?.isError && /Owner/.test(turn.badColumn.content[0].text));
      const block = (html, name) => JSON.parse((html.match(new RegExp(`id="foundry-${name}">([\\s\\S]*?)<\\/script>`)) || [])[1] || 'null');
      const v = t.done?.version?.html || '';
      check('the preview carries only the builder\'s own rows', block(v, 'data-checklist')?.rows.map((r) => r[0]).join() === 'Keys returned,Room check', v.slice(0, 200));
      check('and says who is viewing', block(v, 'viewer')?.email === 'erin@colgate.edu' && block(v, 'viewer').admin === false);
      const pa = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}`, { method: 'PATCH', body: '{"view_as":"robyn@colgate.edu"}' })).json();
      const va = pa.versions?.at(-1)?.html || '';
      check('"Preview as" an admin shows every row', block(va, 'data-checklist')?.rows.length === 4 && block(va, 'viewer').admin === true, JSON.stringify(pa).slice(0, 200));
      await agentAs('erin@colgate.edu', `/studio/api/projects/${id}`, { method: 'PATCH', body: '{"view_as":"dana@colgate.edu"}' });
      const asDana = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('and as someone else, only theirs', block(asDana.versions.at(-1).html, 'data-checklist')?.rows.map((r) => r[0]).join() === 'Room check,Badge');
      const sv = await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/save`, { method: 'POST', body: '{"confirm_data":true}' });
      check('it can\'t be saved as a snapshot (every row would be in it)', sv.status === 409 && (await sv.json()).needs_publish === true);

      googleCalls.length = 0;
      const pub = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/publish`, { method: 'POST', body: '{}' })).json();
      const create = googleCalls.find((c) => c.method === 'POST' && c.path === '/script/projects');
      const put = googleCalls.find((c) => c.method === 'PUT' && c.path.endsWith('/content'));
      const files = Object.fromEntries((put ? JSON.parse(put.body).files : []).map((f) => [f.name, f.source]));
      const manifest = JSON.parse(files.appsscript || '{}');
      check('published, it runs as its owner, colgate.edu only, as a standalone project (the sheet stays private)',
        /\/exec$/.test(pub.launch_url || '') && manifest.webapp?.executeAs === 'USER_DEPLOYING' && manifest.webapp.access === 'DOMAIN'
        && !JSON.parse(create?.body || '{}').parentId, JSON.stringify({ pub, webapp: manifest.webapp }));
      check('its server code filters rows by the signed-in viewer and offers foundry.viewer()',
        /Session\.getActiveUser\(\)\.getEmail\(\)/.test(files.Code || '') && /function rowsFor_/.test(files.Code)
        && /function getViewer\(\)/.test(files.Code) && /"viewer": "Owner"/.test(files.Code) && /"admin": "Admins"/.test(files.Code)
        && !/function saveSheet/.test(files.Code), (files.Code || '').slice(0, 300));
      check('it asks to know the viewer\'s email and read sheets, nothing else',
        JSON.stringify(manifest.oauthScopes) === JSON.stringify(['https://www.googleapis.com/auth/spreadsheets.readonly', 'https://www.googleapis.com/auth/userinfo.email']));
      check('the page has no rows in it and knows it runs as its owner',
        !/id="foundry-data-/.test(files.index || 'id="foundry-data-') && /<meta name="foundry-run-as" content="owner">/.test(files.index));

      googleCalls.length = 0;
      const rt = await (await agentAs('erin@colgate.edu', `/studio/api/projects/${id}/test`, { method: 'POST', body: '{}' })).json();
      const rtPut = googleCalls.find((c) => c.method === 'PUT' && c.path.endsWith('/content'));
      check('a Studio-made app can be tested in Google too, with the same owner-run code',
        /\/dev$/.test(rt.test_url || '') && /function rowsFor_/.test(rtPut?.body || '') && !googleCalls.some((c) => c.path.endsWith('/versions')), JSON.stringify(rt));
      const { assertSafeManifest } = require('./deploy.js');
      const asOwner = { 'appsscript.json': JSON.stringify({ webapp: { access: 'DOMAIN', executeAs: 'USER_DEPLOYING' } }) };
      let threw = '';
      try { assertSafeManifest(asOwner); } catch (e) { threw = e.message; }
      check('anything else that runs as its owner is still refused', /USER_ACCESSING/.test(threw));
    }

    console.log('\nstudio: pasted pictures');
    {
      const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const { id } = await (await asJson('ivy@colgate.edu', '/studio/api/projects', { prompt: 'x' })).json();
      const t = await (async () => {
        const r = await fetch(`http://localhost:${PORTS.mcp}/studio/api/projects/${id}/turns`, {
          method: 'POST', headers: { 'X-Forwarded-Email': 'ivy@colgate.edu', 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'Put my logo on a page', attachments: [{ name: 'Pixel.PNG', data: PIXEL }] }),
        });
        const text = await r.text();
        return [...text.matchAll(/event: (\w+)\ndata: (.*)\n/g)].map(([, e, d]) => ({ event: e, data: JSON.parse(d) }));
      })();
      const sent = modelRequests.at(-1).messages.at(-1).content;
      check('the model gets the picture as an image part, named in the text',
        Array.isArray(sent) && sent.some((p) => p.type === 'image_url' && p.image_url.url === PIXEL)
        && /\[Attached: pixel\.png/.test(sent.find((p) => p.type === 'text').text), JSON.stringify(sent).slice(0, 300));
      const done = t.find((e) => e.event === 'done')?.data;
      const assets = (done?.version?.html || '').match(/<script type="application\/json" id="foundry-assets">([\s\S]*?)<\/script>/);
      check('foundry.asset(name) gets the picture in the preview', assets && JSON.parse(assets[1])['pixel.png'] === PIXEL);
      const proj = await (await asBrowser('ivy@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('the message remembers its attachments', JSON.stringify(proj.messages[0].attachments) === '["pixel.png"]');
      const img = await asBrowser('ivy@colgate.edu', `/studio/api/projects/${id}/attachments/pixel.png`);
      check('the owner can load the picture', img.status === 200 && img.headers.get('content-type') === 'image/png');
      check('nobody else can', (await asBrowser('hank@colgate.edu', `/studio/api/projects/${id}/attachments/pixel.png`)).status === 404);
      const bad = await asJson('ivy@colgate.edu', `/studio/api/projects/${id}/turns`, { prompt: 'x', attachments: [{ name: 'a.svg', data: 'data:image/svg+xml;base64,PHN2Zz4=' }] });
      check('only JPEG, PNG, WebP and GIF are accepted', bad.status === 400);

      const agentAs = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id: aid } = await (await agentAs('erin@colgate.edu', '/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      await (await agentAs('erin@colgate.edu', `/studio/api/projects/${aid}/turns`, { method: 'POST',
        body: JSON.stringify({ prompt: 'a page like this', attachments: [{ name: 'mock.png', data: PIXEL, note: 'frame 1 of 6 from demo.mov' }] }) })).text();
      const turn = harnessTurns.at(-1);
      check('in agent mode the harness gets the picture as a data: file',
        JSON.stringify(turn.filesSeen) === '[{"name":"mock.png","isData":true}]' && /mock\.png \(frame 1 of 6 from demo\.mov\)/.test(turn.prompt), turn.prompt);
    }

    console.log('\nstudio: script syntax check');
    {
      const { checkArtifact } = require('./studio.js');
      const broken = checkArtifact("<!doctype html><script>const g = rows.reduce((m,r)=>(m[r[0]||'(blank)]=1,m),{});</script>");
      check('a script that will not parse fails the check, saying where',
        !broken.ok && /syntax error in script 1, line 1: .*Near: .*\(blank\)/.test(broken.errors[0]), JSON.stringify(broken));
      const fine = checkArtifact('<!doctype html><script>let a = 1;</script><script type="module">import x from "./y.js";</script><script type="application/json">{"a":</script>');
      check('valid scripts, modules and data blocks pass', fine.ok, JSON.stringify(fine));
    }

    console.log('\nstudio: preview checks, any file, forms, colgate.edu');
    {
      const fayAs = (p, opts = {}) => fetch(`http://localhost:${PORTS.agentMcp}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': 'fay@colgate.edu', 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id } = await (await fayAs('/studio/api/projects', { method: 'POST', body: '{"prompt":"x"}' })).json();
      workerCalls.length = 0;
      await studioTurn('fay@colgate.edu', id, 'use every new tool', PORTS.agentMcp);
      const turn = harnessTurns.at(-1);
      const txt = (r) => (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      check('check_preview needs a version first', turn.noPreview?.isError && /no version/.test(txt(turn.noPreview)));
      const imgs = (turn.preview?.content || []).filter((c) => c.type === 'image');
      check('check_preview shows the agent light and dark screenshots', imgs.length === 2 && imgs[0].mimeType === 'image/png', JSON.stringify(turn.preview).slice(0, 300));
      const report = txt(turn.preview);
      check('and reports errors, blocked requests and accessibility problems',
        /light mode, 1280x800/.test(report) && /dark mode/.test(report) && /Console errors:\n- boom/.test(report)
        && /Blocked by the Foundry[^\n]*\n- https:\/\/evil\.example\/x/.test(report) && /\[critical\] Images must have alternate text/.test(report), report);
      const renders = workerCalls.filter((c) => c.route === '/worker/render');
      check('the worker is called with its own token, not the internal one or a person\'s', renders.every((c) => c.auth === `Bearer ${WORKER_TOKEN}`));
      check('it renders the app as the preview would: policy, helper and built-in logo',
        renders.length === 3 && /<meta http-equiv="Content-Security-Policy" content="connect-src/.test(renders[0].body.html)
        && /"colgate-logo-maroon\.svg":"data:image\/svg\+xml;base64,/.test(renders[0].body.html)
        && renders.map((c) => c.body.scheme).join() === 'light,dark,dark', renders.map((c) => c.body.scheme).join());
      check('phone size and one mode when asked', renders[2].body.width === 390 && (turn.previewPhone?.content || []).filter((c) => c.type === 'image').length === 1);
      const pdf = JSON.parse(txt(turn.pdf) || '{}');
      check('read_file reads a PDF through the worker', pdf.text === 'Text of Policy.pdf (%PDF-fake)' && pdf.pages === 2 && pdf.name === 'Policy.pdf', txt(turn.pdf));
      check('the file goes to the worker as data, not a link', workerCalls.some((c) => c.route === '/worker/extract' && c.body.mime === 'application/pdf'
        && Buffer.from(c.body.data, 'base64').toString() === '%PDF-fake'));
      const csv = JSON.parse(txt(turn.csv) || '{}');
      check('read_file reads text files directly', csv.text === 'name,room\nAna,101\n' && csv.format === 'text/csv', txt(turn.csv));
      check('read_file reads Google Docs too', /Team Handbook/.test(txt(turn.doc)));
      const forms = JSON.parse(txt(turn.form) || '[]');
      check('find_form gives questions and the response sheet',
        forms[0]?.response_sheet?.id === SHEET_ID && JSON.stringify(forms[0].questions) === '["Your name","Pick a session"]', txt(turn.form));
      const hits = JSON.parse(txt(turn.cSearch) || '[]');
      check('colgate_search ranks the registrar\'s page first', /\/about\/offices\/registrars-office$/.test(hits[0]?.url || ''), txt(turn.cSearch));
      const page = JSON.parse(txt(turn.cPage) || '{}');
      check('colgate_page reads the main content with links, not menus or scripts',
        page.title === 'Registrar\u2019s Office | Colgate' && /# Office of the Registrar/.test(page.text) && /Open 9\u20135/.test(page.text)
        && /Academic Calendar \(http:\/\/localhost:\d+\/academics\/academic-calendar\)/.test(page.text)
        && !/MENU|FOOT|evil\(\)/.test(page.text), page.text);
      check('colgate_page refuses other sites', turn.cOff?.isError && /Only pages on colgate\.edu/.test(txt(turn.cOff)));
      check('and redirects that leave colgate.edu', turn.cAway?.isError && /redirects off colgate\.edu/.test(txt(turn.cAway)));

      const { buildAppsScript, checkArtifact } = require('./studio.js');
      const proj = { title: 'Export', owner: 'fay@colgate.edu', data: {}, attachments: [] };
      const withSave = buildAppsScript(proj, { html: '<!doctype html><button onclick="foundry.saveSheet(\'Rooms\', {headers:[\'a\'], rows:[[1]]})">Export</button>' });
      const man = JSON.parse(withSave.files['appsscript.json']);
      check('an app that exports gets saveSheet, the Sheets service and drive.file only',
        /function saveSheet\(title, headers, rows\)/.test(withSave.files['Code.gs'])
        && JSON.stringify(man.oauthScopes) === '["https://www.googleapis.com/auth/drive.file"]'
        && man.dependencies?.enabledAdvancedServices?.[0]?.serviceId === 'sheets', withSave.files['appsscript.json']);
      const without = buildAppsScript(proj, { html: '<!doctype html><h1>hi</h1>' });
      check('an app that doesn\'t gets neither', !/saveSheet/.test(without.files['Code.gs']) && JSON.parse(without.files['appsscript.json']).oauthScopes.length === 0);
      check('the injected helper and policy always parse', checkArtifact(withSave.files['index.html']).ok, JSON.stringify(checkArtifact(withSave.files['index.html'])));
    }

    console.log('\npublisher: identity only through the edge');
    {
      const base = `http://localhost:${PORTS.agentMcp}`;
      const as = (headers) => rawFetch(`${base}/studio/api/projects`, { headers: { 'X-Forwarded-Email': 'fay@colgate.edu', ...headers } });
      check('a forged X-Forwarded-Email without the edge proof is ignored', (await as({})).status === 401);
      check('so is one with a wrong proof', (await as({ 'X-Foundry-Edge': 'guess' })).status === 401);
      check('with the proof it is believed', (await as({ 'X-Foundry-Edge': EDGE_TOKEN })).status === 200);
      const link = await rawFetch(`${base}/google/projects`, { headers: { 'X-Forwarded-Email': 'fay@colgate.edu' } });
      check('Google routes too', link.status === 401);
    }

    console.log('\nstudio: outside servers need an admin');
    {
      const gal = (email, p, opts = {}) => fetch(`http://localhost:${PORTS.gallery}${p}`, {
        ...opts, headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
      const { id } = await (await asJson('ivy@colgate.edu', '/studio/api/projects', { prompt: 'weather' })).json();
      const before = await (await asBrowser('ivy@colgate.edu', `/studio/api/projects/${studioId}`.replace(studioId, id))).json();
      check('nothing is approved to start with', JSON.stringify(before.network) === '[]');
      const noWhy = await asJson('ivy@colgate.edu', `/studio/api/projects/${id}/network`, { host: 'api.weather.gov' });
      check('a request needs a reason', noWhy.status === 400);
      const bad = await asJson('ivy@colgate.edu', `/studio/api/projects/${id}/network`, { host: 'not a host', reason: 'x' });
      check('a request needs a real host name', bad.status === 400);
      const r = await (await asJson('ivy@colgate.edu', `/studio/api/projects/${id}/network`, { host: 'API.weather.gov', reason: 'Forecast for commencement' })).json();
      check('asking records it as pending', JSON.stringify(r.network) === '[{"host":"api.weather.gov","status":"pending","note":""}]', JSON.stringify(r));
      const mine = await (await gal('ivy@colgate.edu', '/api/network')).json();
      check('the requester sees their request; nothing is approved yet',
        mine.requests.length === 1 && mine.requests[0].reason === 'Forecast for commencement' && mine.approved.length === 0);
      check('others don\'t see it', (await (await gal('hank@colgate.edu', '/api/network')).json()).requests.length === 0);
      const me = await (await gal('admin@colgate.edu', '/api/me')).json();
      check('admins see a pending count', me.network_pending === 1);
      check('only admins decide', (await gal('ivy@colgate.edu', '/api/network/hosts/api.weather.gov', { method: 'POST', body: '{"status":"approved"}' })).status === 403);
      check('the review page is for admins', (await gal('ivy@colgate.edu', '/admin/network')).status === 403
        && (await gal('admin@colgate.edu', '/admin/network')).status === 200);

      // Before approval: every way an app runs blocks it.
      const raw0 = await gal('gina@colgate.edu', `/raw/${(await (await gal('gina@colgate.edu', '/api/artifacts?owner=gina@colgate.edu')).json())[0].id}`);
      check('gallery copies run under connect-src limited to self',
        /sandbox allow-scripts/.test(raw0.headers.get('content-security-policy')) && /connect-src 'self' blob: data:$/.test(raw0.headers.get('content-security-policy')),
        raw0.headers.get('content-security-policy'));

      const ok = await (await gal('admin@colgate.edu', '/api/network/hosts/api.weather.gov', { method: 'POST', body: '{"status":"approved","note":"Public NWS API"}' })).json();
      check('an admin approves it', ok.status === 'approved' && ok.decided_by === 'admin@colgate.edu');
      const after = await (await asBrowser('ivy@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('the Studio shows the decision', after.network[0]?.status === 'approved' && after.network[0].note === 'Public NWS API');
      const raw1 = await gal('gina@colgate.edu', new URL(raw0.url).pathname);
      check('gallery copies allow it right away', / https:\/\/api\.weather\.gov$/.test(raw1.headers.get('content-security-policy')));
      const { checkArtifact } = require('./studio.js');
      const prev = await (await asBrowser('gina@colgate.edu', `/studio/api/projects/${studioId}`)).json();
      check('the preview carries the same policy as a meta tag, before any app script',
        /^<!doctype html><html><head>\s*<meta http-equiv="Content-Security-Policy" content="connect-src 'self' blob: data: https:\/\/api\.weather\.gov">\s*<script id="foundry-runtime">/i
          .test(prev.versions.at(-1).html.replace(/<head><title>[^<]*<\/title>/i, '<head>')) || /<meta http-equiv="Content-Security-Policy" content="connect-src 'self' blob: data: https:\/\/api\.weather\.gov">\s*<script id="foundry-runtime">/.test(prev.versions.at(-1).html),
        prev.versions.at(-1).html.slice(0, 300));
      check('and reports blocked requests to the Studio', /securitypolicyviolation/.test(prev.versions.at(-1).html) && checkArtifact(prev.versions.at(-1).html) !== null);
      const revoke = await (await gal('admin@colgate.edu', '/api/network/hosts/api.weather.gov', { method: 'POST', body: '{"status":"denied"}' })).json();
      check('an admin can revoke it', revoke.status === 'denied' && (await (await gal('ivy@colgate.edu', '/api/network')).json()).approved.length === 0);
      const again = await (await asJson('ivy@colgate.edu', `/studio/api/projects/${id}/network`, { host: 'api.weather.gov', reason: 'Still need it' })).json();
      check('asking again after a denial goes back to review', again.network[0].status === 'pending');
    }

    console.log('\nstudio: name and address');
    {
      const { id } = await (await asJson('ivy@colgate.edu', '/studio/api/projects', { prompt: 'Office hours' })).json();
      const patch = (email, body) => fetch(`http://localhost:${PORTS.mcp}/studio/api/projects/${id}`, {
        method: 'PATCH', headers: { 'X-Forwarded-Email': email, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const free = await (await asBrowser('ivy@colgate.edu', `/studio/api/projects/${id}/name?slug=office-hours-xyz`)).json();
      check('a free name checks out', free.slug === 'office-hours-xyz' && free.problem === null, JSON.stringify(free));
      const reserved = await (await asBrowser('ivy@colgate.edu', `/studio/api/projects/${id}/name?slug=admin`)).json();
      check('a reserved name says why', /reserved/.test(reserved.problem || ''), JSON.stringify(reserved));
      const r = await patch('ivy@colgate.edu', { title: '  Office   hours grid ', slug: 'Office-Hours-XYZ' });
      const got = await r.json();
      check('renaming saves the title and short name', r.status === 200 && got.title === 'Office hours grid' && got.slug === 'office-hours-xyz', JSON.stringify(got));
      const proj = await (await asBrowser('ivy@colgate.edu', `/studio/api/projects/${id}`)).json();
      check('the build remembers them', proj.title === 'Office hours grid' && proj.slug === 'office-hours-xyz' && proj.live_slug === null);
      check('a bad name is refused', (await patch('ivy@colgate.edu', { slug: 'no spaces!' })).status === 409);
      check('nobody else can rename it', (await patch('hank@colgate.edu', { title: 'Mine now' })).status === 404);
    }

    console.log('\nlinking: Docs connector');
    {
      const r = await asBrowser('bob@colgate.edu', '/link/google?tier=viewer&connect=docs&return=%2Fstudio%23abc', { redirect: 'manual' });
      const scope = new URL(r.headers.get('location') || 'http://x').searchParams.get('scope') || '';
      check('connecting Docs asks for the read scopes on top of the viewer set',
        /drive\.readonly/.test(scope) && /spreadsheets\.readonly/.test(scope) && /presentations\.readonly/.test(scope)
        && /drive\.metadata\.readonly/.test(scope), scope);
      const state = new URL(r.headers.get('location')).searchParams.get('state');
      const cb = await asBrowser('bob@colgate.edu', `/link/google/callback?state=${state}&code=abc`, { redirect: 'manual' });
      check('after consent it returns to the build', cb.status === 302 && cb.headers.get('location') === '/studio#abc', `${cb.status} ${cb.headers.get('location')}`);
      const evil = await asBrowser('bob@colgate.edu', '/link/google?return=%2F%2Fevil.example', { redirect: 'manual' });
      const st2 = new URL(evil.headers.get('location')).searchParams.get('state');
      const cb2 = await asBrowser('bob@colgate.edu', `/link/google/callback?state=${st2}&code=abc`, { redirect: 'manual' });
      check('an off-site return address is ignored', cb2.headers.get('location') === '/', cb2.headers.get('location'));
      const erinLink = await asBrowser('erin@colgate.edu', '/link/google', { redirect: 'manual' });
      check('relinking keeps creator access', /script\.projects(?!\.readonly)/.test(new URL(erinLink.headers.get('location')).searchParams.get('scope')));
    }

    console.log('\nvalidation');
    {
      const r = await toolCall(good, 'publish_to_colgate_foundry', {
        title: 'X', runtime: 'nonsense', files: { 'index.html': 'x' },
      });
      check('rejects an unknown runtime', r.body.result?.isError === true && /runtime must be/.test(textOf(r)));
      const r2 = await toolCall(good, 'publish_to_colgate_foundry', { title: 'X', runtime: 'static-preview', files: {} });
      check('rejects an empty file set', r2.body.result?.isError === true && /files is required/.test(textOf(r2)));
      const r3 = await toolCall(good, 'no_such_tool', {});
      check('rejects an unknown tool', r3.body.result?.isError === true && /Unknown tool/.test(textOf(r3)));
    }
  } catch (e) {
    failed++;
    console.error('\n\x1b[31mFATAL\x1b[0m', e.message);
    console.error('gallery log:\n' + gallery._log.join(''));
    console.error('mcp log:\n' + mcpProc._log.join(''));
  } finally {
    cleanup();
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
