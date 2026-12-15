#!/usr/bin/env node
/**
 * Colgate App Foundry — publisher MCP.
 *
 * Claude for Enterprise calls this over Streamable HTTP at /mcp. It deploys a
 * generated app onto a campus runtime *as the requesting user* and registers a
 * card in the gallery.
 *
 * Two separate credentials are in play, for two different reasons:
 *
 *   1. IDENTITY — Claude's bearer token, issued by Dex and validated here
 *      against the Dex JWKS. Tells us which @colgate.edu person is asking.
 *      A shared static token could not do this, and owner attribution and
 *      list_my_foundry_apps both depend on it.
 *
 *   2. CAPABILITY — a Google refresh token, obtained through a separate
 *      consent at /link/google. Needed because Dex cannot mint Apps Script
 *      scopes, and because the Apps Script API does not work with service
 *      accounts at all: deployment must act with delegated user credentials.
 *
 * Zero dependencies, matching the gallery's house style.
 */
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { tokenStore } = require('./tokens.js');
const { verifyDexToken } = require('./identity.js');
const { deployAppsScript, deployExistingProject, enableEmbedding, updateScriptPage, testScript, testScriptPage } = require('./deploy.js');
const {
  discoverProjects, searchDrive, listFolder, readAnyFile, findForms, readDoc, readSheet, readSheetData, readSlides, saveHtmlToDrive, canSee, readScript, projectAsFile, scriptIdFrom, inspect: inspectProject, GoogleError,
} = require('./google.js');
const { createStudio } = require('./studio.js');
const fs = require('node:fs');
const path = require('node:path');

const PORT = parseInt(process.env.PORT || '8080', 10);
const FOUNDRY_HOST = process.env.FOUNDRY_HOST || 'localhost';
const PUBLIC_SCHEME = process.env.PUBLIC_SCHEME || 'https';
const PUBLIC_BASE = `${PUBLIC_SCHEME}://${FOUNDRY_HOST}`;
const GALLERY = (process.env.GALLERY_INTERNAL_URL || 'http://openartifact:4747').replace(/\/$/, '');
const INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || '';
// Proof that a request came through the Foundry's Caddy, which adds it after
// forward_auth. Without it, X-Forwarded-Email is ignored: anything else that
// can reach this port (the worker, whose network this service must share)
// could otherwise claim to be anyone.
const EDGE_TOKEN = process.env.EDGE_TOKEN || '';
// The worker gets its own token, so a compromised renderer holds nothing the
// gallery or this service would accept.
const WORKER_TOKEN = process.env.WORKER_TOKEN || INTERNAL_API_TOKEN;
const DEX_ISSUER = (process.env.DEX_ISSUER || `${PUBLIC_BASE}/dex`).replace(/\/$/, '');
const MCP_CLIENT_ID = process.env.MCP_CLIENT_ID || 'claude-foundry';
const ALLOWED_DOMAIN = (process.env.ALLOWED_EMAIL_DOMAIN || 'colgate.edu').toLowerCase();
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';

/**
 * Two levels of Google consent, both narrow on purpose.
 *
 *   viewer   everyone: see which Apps Script projects you own or have been
 *            shared on (Drive metadata only, never file contents) and read
 *            their deployments, so the gallery can show them
 *   creator  also create, update and deploy projects as you
 */
const G = 'https://www.googleapis.com/auth/';
const SCOPE_TIERS = {
  // drive.file: save artifacts as files in a "Colgate App Foundry" Drive
  // folder, so Google sharing applies to them. It reaches only files this app
  // creates.
  viewer: ['openid', 'email', `${G}drive.metadata.readonly`, `${G}drive.file`,
    `${G}script.projects.readonly`, `${G}script.deployments.readonly`],
  creator: ['openid', 'email', `${G}drive.metadata.readonly`, `${G}drive.file`,
    `${G}script.projects`, `${G}script.deployments`],
};
const CAN_STORE = [`${G}drive.file`];
/**
 * Optional connector for the Studio agent: read the contents of Docs, Sheets
 * and Slides the person can open. Asked for only when they connect it.
 */
const DOCS_SCOPES = [`${G}drive.readonly`, `${G}spreadsheets.readonly`, `${G}presentations.readonly`];
/** Asked for with the Docs connector from now on; older links reconnect for Forms. */
const FORMS_SCOPES = [`${G}forms.body.readonly`];
const CAN_DISCOVER = [`${G}drive.metadata.readonly`];
const CAN_PUBLISH = [`${G}script.projects`, `${G}script.deployments`];

const hasScopes = (email, needed) => {
  const granted = new Set(tokenStore.grantedScopes(email));
  return needed.every((sc) => granted.has(sc));
};
/** The tier to ask for when linking: never downgrade someone who can publish. */
const linkTier = (email, wanted) => (wanted === 'creator' || hasScopes(email, CAN_PUBLISH) ? 'creator' : 'viewer');
/**
 * Everything to request on a link. Each consent replaces the stored token, so
 * it re-asks for whatever the person already granted plus what they asked to
 * add, never less. (No include_granted_scopes: see handleGoogleLink.)
 */
function linkScopes(email, tier, connect) {
  const scopes = new Set(SCOPE_TIERS[tier]);
  if (connect === 'docs' || hasScopes(email, DOCS_SCOPES)) [...DOCS_SCOPES, ...FORMS_SCOPES].forEach((sc) => scopes.add(sc));
  return [...scopes];
}
/** Only same-site paths may be returned to after linking. */
const safeReturn = (r) => (typeof r === 'string' && /^\/(?!\/)[\w\-./?#=&%]*$/.test(r) ? r : null);

const RUNTIMES = new Set(['apps-script', 'static-preview']);

/** Demo mode — see demo/README.md. Never set this in a real deployment. */
const DEMO = /^(1|true|yes)$/i.test(process.env.FOUNDRY_DEMO || '');

// ----------------------------------------------------------------- plumbing
const json = (res, status, body, headers = {}) => {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(buf);
};

const html = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
};

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(new Error('Payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ------------------------------------------------------------------ gallery
/** Create the gallery card for a published app, as its owner. */
async function galleryPublish({ ownerEmail, title, description, runtime, scopes, launchUrl, bundle, externalId, deployStatus, tags, folder, slug, aclFile }) {
  const resp = await fetch(`${GALLERY}/api/import`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${INTERNAL_API_TOKEN}`,
    },
    body: JSON.stringify({
      html: bundle,
      title,
      notes: description || '',
      tags: tags || ['claude', runtime],
      folder: folder || `Foundry/${runtime === 'apps-script' ? 'Apps Script' : 'Previews'}`,
      owner_email: ownerEmail,
      runtime,
      scopes,
      launch_url: launchUrl || '',
      deploy_status: deployStatus,
      external_id: externalId || '',
      ...(slug ? { slug } : {}),
      // The Google file whose sharing decides who may see this card.
      acl_file: aclFile || '',
      source: 'colgate-publisher-mcp',
    }),
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Gallery rejected the card: ${body.error || resp.status}`);
  return body.imported[0];
}

async function galleryListMine(ownerEmail) {
  const resp = await fetch(`${GALLERY}/api/artifacts?owner=${encodeURIComponent(ownerEmail)}`, {
    headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` },
  });
  if (!resp.ok) throw new Error(`Gallery list failed: HTTP ${resp.status}`);
  return resp.json();
}

/** Cards this person can see in the gallery: their own and those shared with them. */
async function galleryListVisible(email) {
  const resp = await fetch(`${GALLERY}/api/artifacts?as=${encodeURIComponent(email)}`, {
    headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` },
  });
  if (!resp.ok) throw new Error(`Gallery list failed: HTTP ${resp.status}`);
  return resp.json();
}

/** A card and its source, only if this person can see it; else null. */
async function galleryCard(id, email) {
  if (!/^[a-f0-9]{10}$/.test(String(id))) return null;
  const opts = { headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` } };
  const as = `as=${encodeURIComponent(email)}`;
  const meta = await fetch(`${GALLERY}/api/artifacts/${id}?${as}`, opts);
  if (meta.status === 404) return null;
  if (!meta.ok) throw new Error(`Gallery read failed: HTTP ${meta.status}`);
  const raw = await fetch(`${GALLERY}/raw/${id}?download=1&${as}`, opts);
  if (!raw.ok) throw new Error(`Gallery read failed: HTTP ${raw.status}`);
  return { artifact: await meta.json(), source: await raw.text() };
}

async function galleryDelete(id) {
  await fetch(`${GALLERY}/api/artifacts/${id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` },
  });
}

// -------------------------------------------------------------- MCP surface
const TOOLS = [
  {
    name: 'publish_to_colgate_foundry',
    description:
      'Deploy a generated app to a Colgate runtime (Google Apps Script) as the signed-in user, '
      + 'and register it in the App Foundry gallery. Returns the launch URL and gallery link.',
    inputSchema: {
      type: 'object',
      required: ['title', 'runtime', 'files'],
      properties: {
        title: { type: 'string', description: 'Human title, e.g. "Course Roster Sync".' },
        description: { type: 'string', description: 'One or two sentences on what it does.' },
        runtime: { type: 'string', enum: [...RUNTIMES], description: 'Target runtime.' },
        scopes: {
          type: 'array', items: { type: 'string' },
          description: 'Every Workspace permission the app requests.',
        },
        files: {
          type: 'object',
          description:
            'Deployed filenames to contents. Apps Script expects index.html, Code.gs and '
            + 'appsscript.json.',
          additionalProperties: { type: 'string' },
        },
        replaces: {
          type: 'string',
          description: 'Gallery id of a previous version to replace, avoiding duplicate cards.',
        },
      },
    },
  },
  {
    name: 'list_my_foundry_apps',
    description:
      "List the apps the signed-in user has published to the Colgate App Foundry, with their "
      + 'gallery ids, runtimes, deploy status, Foundry addresses and launch URLs. Use this to find '
      + 'the id to pass as `replaces` when revising an app. With include_shared, also lists apps '
      + "others shared with the user (Google sharing decides), so you can point them at one that "
      + 'already does the job, or at its studio_url to customize a copy.',
    inputSchema: {
      type: 'object',
      properties: {
        include_shared: { type: 'boolean', description: 'Also list apps shared with the user. Default false.' },
      },
    },
  },
];

/** The Apps Script link flow is per-user; tell them how to start it. */
function needsGoogleLink(email) {
  return {
    isError: true,
    content: [{
      type: 'text',
      text:
        `Google account not linked for ${email}.\n\n`
        + `Deploying to Apps Script needs a one-time consent, because the Apps Script API only `
        + `works with delegated user credentials — service accounts are not supported.\n\n`
        + `Two steps, once:\n`
        + `1. Turn on "Google Apps Script API" at https://script.google.com/home/usersettings\n`
        + `2. Link your account at ${PUBLIC_BASE}/link/google?tier=creator\n\n`
        + `Then run this tool again. Don't retry before the user confirms both are done.`,
    }],
  };
}

async function callTool(name, args, user) {
  if (name === 'list_my_foundry_apps') {
    const shared = args?.include_shared === true;
    const apps = shared ? await galleryListVisible(user.email) : await galleryListMine(user.email);
    if (!apps.length) {
      return { content: [{ type: 'text', text: shared ? 'No Foundry apps are visible to this user yet.' : 'No apps published to the Foundry yet.' }] };
    }
    const rows = apps.map((a) => ({
      id: a.id,
      title: a.title,
      ...(shared ? { owner: a.owner_email || null, mine: a.owner_email === user.email } : {}),
      runtime: a.runtime,
      deploy_status: a.deploy_status,
      address: a.slug ? `${PUBLIC_SCHEME}://${a.slug}.${FOUNDRY_HOST}` : `${PUBLIC_BASE}/share/${a.id}`,
      launch_url: a.launch_url || null,
      // Opens the user's own Studio build, or makes them a copy of someone else's.
      ...(a.kind === 'tsx' ? {} : { studio_url: `${PUBLIC_BASE}/studio#from=card:${a.id}` }),
      updated_at: a.updated_at,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }] };
  }

  if (name !== 'publish_to_colgate_foundry') throw new Error(`Unknown tool: ${name}`);

  const { title, description = '', runtime, scopes = [], files = {}, replaces } = args || {};
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!RUNTIMES.has(runtime)) throw new Error(`runtime must be one of ${[...RUNTIMES].join(', ')}`);
  if (!files || !Object.keys(files).length) throw new Error('files is required and must not be empty');

  // The gallery stores one representative file per card; for both deployed
  // runtimes that is the UI bundle a reviewer would want to look at.
  const bundle = files['index.html'] || Object.values(files)[0];

  // galleryDelete runs with the service token, so ownership is checked here:
  // without this, anyone could delete anyone's card by passing its id.
  let previous = null;
  if (replaces) {
    previous = (await galleryListMine(user.email)).find((a) => a.id === replaces);
    if (!previous) throw new Error(`replaces: ${replaces} is not one of your apps (see list_my_foundry_apps)`);
  }

  let launchUrl = '';
  let externalId = '';
  let deployStatus = 'none';
  let note = '';

  if (runtime === 'apps-script') {
    const token = await tokenStore.getGoogleAccessToken(user.email, {
      clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET,
    });
    if (!token || !hasScopes(user.email, CAN_PUBLISH)) return needsGoogleLink(user.email);
    const reuse = previous?.runtime === 'apps-script' && previous.external_id
      ? { scriptId: previous.external_id, launchUrl: previous.launch_url }
      : null;
    const result = await deployAppsScript({ accessToken: token, title, files, previous: reuse });
    launchUrl = result.launchUrl;
    externalId = result.scriptId;
    deployStatus = 'deployed';
    note = result.simulated
      ? `SIMULATED deployment (demo mode) — nothing was deployed to Google. In a real run this `
        + `would be an Apps Script web app owned by ${user.email}, restricted to colgate.edu and `
        + `executing as whoever opens it. ${result.fileCount} file(s) mapped onto the Apps Script layout.`
      : `${result.updated ? `Updated` : 'Deployed'} to Apps Script as ${user.email}, `
        + `domain-restricted, executing as the viewer.`
        + (result.updated ? ` Now version ${result.versionNumber}; the launch URL is unchanged.` : '');
  }

  if (replaces) await galleryDelete(replaces);

  const card = await galleryPublish({
    ownerEmail: user.email, title, description, runtime,
    scopes, launchUrl, bundle, externalId, deployStatus,
    // A revision keeps the short address people already have.
    slug: previous?.slug || null,
    // Apps Script: the project's own sharing. Anything else has no Google
    // file yet, so only its owner sees it.
    aclFile: runtime === 'apps-script' ? externalId : '',
  });

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        gallery_id: card.id,
        gallery_url: card.slug ? `${PUBLIC_SCHEME}://${card.slug}.${FOUNDRY_HOST}` : `${PUBLIC_BASE}/share/${card.id}`,
        runtime,
        deploy_status: deployStatus,
        launch_url: launchUrl || null,
        scopes,
        note,
      }, null, 2),
    }],
  };
}

// ------------------------------------------------------------- JSON-RPC/MCP
const PROTOCOL_VERSION = '2025-06-18';

async function handleRpc(msg, user) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });

  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'colgate-foundry-publisher', version: '0.1.0' },
      });
    case 'notifications/initialized':
      return null; // notification: no response
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      try {
        const result = await callTool(params?.name, params?.arguments, user);
        return ok(result);
      } catch (e) {
        // Tool errors belong in the result, not the protocol layer, so the
        // model can read and act on them.
        return ok({ isError: true, content: [{ type: 'text', text: String(e.message || e) }] });
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

// -------------------------------------------------------------------- routes
async function handle(req, res) {
  const url = new URL(req.url, PUBLIC_BASE);
  const p = url.pathname;

  // --- OAuth discovery (RFC 9728) -----------------------------------------
  // Tells Claude which authorization server protects this resource, so its
  // "Use your own OAuth client" flow knows where to send the user.
  if (p === '/.well-known/oauth-protected-resource'
   || p === '/.well-known/oauth-protected-resource/mcp') {
    return json(res, 200, {
      resource: `${PUBLIC_BASE}/mcp`,
      authorization_servers: [DEX_ISSUER],
      scopes_supported: ['openid', 'email', 'profile'],
      bearer_methods_supported: ['header'],
    });
  }

  if (p === '/healthz') return json(res, 200, { ok: true });

  // --- Internal: can this person see these Google files? -------------------
  // Asked by the gallery to enforce Google sharing on cards. Service-to-service
  // only (not routed by Caddy), authorized by the shared internal token.
  if (p === '/internal/access' && req.method === 'POST') {
    const auth = String(req.headers.authorization || '');
    const want = `Bearer ${INTERNAL_API_TOKEN}`;
    if (!INTERNAL_API_TOKEN || auth.length !== want.length
      || !crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(want))) {
      return json(res, 401, { error: 'Unauthorized' });
    }
    const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}');
    const email = String(body.email || '').toLowerCase();
    const ids = [...new Set((body.files || []).map(String).filter((x) => /^[A-Za-z0-9_-]{10,}$/.test(x)))].slice(0, 200);
    const token = hasScopes(email, CAN_DISCOVER) || hasScopes(email, CAN_STORE)
      ? await tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET })
      : null;
    if (!token) return json(res, 200, { linked: false, access: Object.fromEntries(ids.map((id) => [id, false])) });
    try {
      return json(res, 200, { linked: true, access: await canSee(token, ids) });
    } catch (e) {
      return json(res, 502, { error: e.message });
    }
  }

  // --- Google account linking ---------------------------------------------
  // Reached through Caddy's forward_auth, so X-Forwarded-Email is a verified
  // identity by the time it gets here (see deploy/Caddyfile).
  if (p === '/link/google' || p === '/link/google/callback') {
    return handleGoogleLink(req, res, url, p);
  }

  // --- Studio: build artifacts with a model --------------------------------
  // Browser-driven, behind the same forward_auth as /link and /google.
  if (p === '/studio' || p.startsWith('/studio/') || p.startsWith('/studio-mcp/')) {
    return handleStudio(req, res, url, p);
  }

  // --- Discovery: the viewer's Apps Script projects -------------------------
  // Same forward_auth as /link, so the email header is verified.
  if (p === '/google/projects' || p.startsWith('/google/projects/')) {
    return handleGoogleProjects(req, res, url, p);
  }

  // --- MCP ----------------------------------------------------------------
  if (p === '/mcp' || p === '/mcp/') {
    if (req.method === 'GET') {
      // Streamable HTTP allows a GET for a server-initiated SSE stream. We
      // never initiate, so decline rather than hold a socket open.
      return json(res, 405, { error: 'This server does not offer a server-initiated stream' });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });

    const auth = String(req.headers['authorization'] || '');
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    const unauthorized = (desc) => json(res, 401, {
      error: 'unauthorized', error_description: desc,
    }, {
      // Points Claude at the metadata document so it can start the OAuth flow.
      'WWW-Authenticate':
        `Bearer realm="colgate-foundry", `
        + `resource_metadata="${PUBLIC_BASE}/.well-known/oauth-protected-resource"`,
    });

    if (!m) return unauthorized('Missing bearer token');

    let user;
    try {
      user = await verifyDexToken(m[1], {
        issuer: DEX_ISSUER, audience: MCP_CLIENT_ID, allowedDomain: ALLOWED_DOMAIN,
      });
    } catch (e) {
      return unauthorized(e.message);
    }

    let payload;
    try { payload = JSON.parse((await readBody(req)).toString('utf8')); }
    catch { return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }

    // A client may batch several calls in one array.
    if (Array.isArray(payload)) {
      const out = [];
      for (const msg of payload) {
        const r = await handleRpc(msg, user);
        if (r) out.push(r);
      }
      return out.length ? json(res, 200, out) : res.writeHead(202).end();
    }
    const r = await handleRpc(payload, user);
    if (!r) return res.writeHead(202).end();
    return json(res, 200, r);
  }

  return json(res, 404, { error: 'Not found' });
}

// --------------------------------------------------------- Google link flow
const linkStates = new Map(); // state -> { email, expires }

async function handleGoogleLink(req, res, url, p) {
  const email = String(req.headers['x-forwarded-email'] || '').trim().toLowerCase();
  if (!email || !email.endsWith('@' + ALLOWED_DOMAIN)) {
    return html(res, 401, page('Not signed in',
      `This page must be reached through ${esc(PUBLIC_BASE)} while signed in with a `
      + `@${esc(ALLOWED_DOMAIN)} account.`));
  }
  if (p === '/link/google' && DEMO) {
    // Stands in for the Google consent screen. No Google call is made.
    if (url.searchParams.get('confirm') === '1') {
      tokenStore.storeDemoLink(email);
      return html(res, 200, page('Google account linked (simulated)',
        `<b>${esc(email)}</b> can now publish to Apps Script from Claude.<br><br>`
        + `This is demo mode: no Google OAuth happened and no real token was stored. `
        + `In a real deployment this page is Google's own consent screen, requesting `
        + `<code>script.projects</code> and <code>script.deployments</code> with `
        + `<code>access_type=offline</code>.<br><br><a href="/">← Back to the gallery</a>`));
    }
    return html(res, 200, page('Link your Google account',
      `Publishing to Apps Script needs a one-time Google consent, because the Apps Script `
      + `API does not work with service accounts — deployment must act as you.<br><br>`
      + `Signed in as <b>${esc(email)}</b>.<br><br>`
      + `<a href="/link/google?confirm=1" style="display:inline-block;background:#fab283;color:#0d0d0d;`
      + `padding:8px 16px;border-radius:3px;font-weight:700;text-decoration:none">Allow (simulated)</a>`));
  }

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return html(res, 503, page('Not configured',
      'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set on publisher-mcp.'));
  }

  if (p === '/link/google') {
    const tier = linkTier(email, url.searchParams.get('tier'));
    const scopes = linkScopes(email, tier, url.searchParams.get('connect'));
    const returnTo = safeReturn(url.searchParams.get('return'));
    const state = crypto.randomBytes(16).toString('hex');
    linkStates.set(state, { email, tier, returnTo, expires: Date.now() + 10 * 60_000 });
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.searchParams.set('client_id', GOOGLE_CLIENT_ID);
    auth.searchParams.set('redirect_uri', `${PUBLIC_BASE}/link/google/callback`);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('scope', scopes.join(' '));
    // offline + consent is what actually yields a refresh token; without
    // prompt=consent Google omits it on re-authorization.
    auth.searchParams.set('access_type', 'offline');
    auth.searchParams.set('prompt', 'consent');
    // No include_granted_scopes: Google tracks grants per Cloud project, so it
    // would fold in anything else the project was ever granted (e.g. Drive)
    // and the stored refresh token would carry it too.
    auth.searchParams.set('login_hint', email);
    auth.searchParams.set('hd', ALLOWED_DOMAIN);
    auth.searchParams.set('state', state);
    res.writeHead(302, { Location: auth.toString(), 'Cache-Control': 'no-store' });
    return res.end();
  }

  // callback
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const entry = state && linkStates.get(state);
  linkStates.delete(state);
  if (!entry || entry.expires < Date.now()) {
    return html(res, 400, page('Link expired', 'Start again from /link/google.'));
  }
  // The session that started the flow must be the one finishing it.
  if (entry.email !== email) {
    return html(res, 400, page('Mismatch', 'This link was started by a different account.'));
  }
  if (!code) {
    return html(res, 400, page('Consent declined',
      esc(url.searchParams.get('error') || 'No authorization code was returned.')));
  }

  try {
    await tokenStore.exchangeAndStore(email, code, {
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      redirectUri: `${PUBLIC_BASE}/link/google/callback`,
    });
  } catch (e) {
    return html(res, 502, page('Link failed', esc(e.message)));
  }
  discoveryCache.delete(email);

  if (entry.returnTo || entry.tier !== 'creator') {
    res.writeHead(302, { Location: entry.returnTo || '/', 'Cache-Control': 'no-store' });
    return res.end();
  }
  return html(res, 200, page('Google account linked',
    `${esc(email)} can now publish to Apps Script from Claude or OpenCode, and the gallery `
    + `shows the Apps Script projects you own or that are shared with you. `
    + `<a href="/">Back to the gallery</a>.<br><br>`
    + `If you haven't already, turn on <b>Google Apps Script API</b> at `
    + `<a href="https://script.google.com/home/usersettings">script.google.com/home/usersettings</a> — `
    + `the API returns an opaque error without it.`));
}

// ------------------------------------------------------------------- studio
function studioGoogle() {
  const token = (email, needed) => (hasScopes(email, needed)
    ? tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET })
    : Promise.resolve(null));
  return {
    hasDocs: (email) => hasScopes(email, DOCS_SCOPES),
    connectDocsUrl: (email, ret) =>
      `/link/google?tier=${linkTier(email)}&connect=docs${ret ? `&return=${encodeURIComponent(ret)}` : ''}`,
    async search(email, query, opts = {}) {
      const contents = hasScopes(email, DOCS_SCOPES);
      const t = await token(email, CAN_DISCOVER);
      return t ? searchDrive(t, query, { ...opts, contents }) : null;
    },
    async listFolder(email, ref) { const t = await token(email, CAN_DISCOVER); return t ? listFolder(t, ref) : null; },
    async readDoc(email, ref) { const t = await token(email, DOCS_SCOPES); return t ? readDoc(t, ref) : null; },
    async readFile(email, ref) {
      const t = await token(email, DOCS_SCOPES);
      return t ? readAnyFile(t, ref, { extract: worker.configured ? worker.extract : null }) : null;
    },
    async findForms(email, query) {
      const t = await token(email, [...FORMS_SCOPES, ...CAN_DISCOVER]);
      return t ? findForms(t, query) : null;
    },
    async readSheet(email, ref, range) { const t = await token(email, DOCS_SCOPES); return t ? readSheet(t, ref, range) : null; },
    async readSlides(email, ref) { const t = await token(email, DOCS_SCOPES); return t ? readSlides(t, ref) : null; },
    async readSheetData(email, ref, range) { const t = await token(email, DOCS_SCOPES); return t ? readSheetData(t, ref, range) : null; },
    // Both tiers include script.projects(.readonly); discovery needs a link either way.
    async readScript(email, scriptId) { const t = await token(email, CAN_DISCOVER); return t ? readScript(t, scriptId) : null; },
    /** { card } as the gallery's project list shows it (card null if hidden from them), or null if not linked. */
    async inspectScript(email, scriptId) {
      const t = await token(email, CAN_DISCOVER);
      return t ? { card: await inspectProject(t, await projectAsFile(t, scriptId)) } : null;
    },
    linkUrl: (email, ret) => `/link/google?tier=${linkTier(email)}${ret ? `&return=${encodeURIComponent(ret)}` : ''}`,
  };
}

/**
 * The isolated worker (foundry-worker): renders app previews in Chromium and
 * pulls text out of PDF and Office files, so untrusted code and files never
 * run in this process, which holds people's Google tokens.
 */
const WORKER_URL = (process.env.WORKER_URL || '').replace(/\/$/, '');
async function workerCall(route, body, timeoutMs) {
  const resp = await fetch(`${WORKER_URL}${route}`, {
    method: 'POST', signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${WORKER_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const out = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(out.error || `worker HTTP ${resp.status}`);
  return out;
}
const worker = {
  configured: Boolean(WORKER_URL),
  render: (body) => workerCall('/render', body, 45_000),
  extract: (body) => workerCall('/extract', body, 30_000),
};

const STUDIO_HTML = path.join(__dirname, 'studio.html');
const handleStudio = createStudio({
  json, readBody,
  worker: worker.configured ? worker : null,
  colgate: require('./colgate.js'),
  // Public values for Google's sharing dialog in the Studio page.
  googleBrowser: GOOGLE_CLIENT_ID ? {
    client_id: GOOGLE_CLIENT_ID,
    picker_key: process.env.GOOGLE_PICKER_KEY || '',
    app_id: process.env.GOOGLE_APP_ID || '',
  } : null,
  gallery: {
    publish: (card) => galleryPublish({ ...card, folder: 'Foundry/Studio' }),
    remove: galleryDelete,
    card: galleryCard,
    /** null when free (or held by `except`), else the reason. */
    async slugProblem(slug, except) {
      const resp = await fetch(`${GALLERY}/api/slug/${encodeURIComponent(slug)}${except ? `?except=${except}` : ''}`, {
        headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` },
      });
      const body = await resp.json().catch(() => ({}));
      return resp.ok ? body.reason || null : `Could not check the name (HTTP ${resp.status}).`;
    },
    appOrigin: `${PUBLIC_SCHEME}://{name}.${FOUNDRY_HOST}`,
    /** The outside servers admins approved, and every request (as the service). */
    async network() {
      const resp = await fetch(`${GALLERY}/api/network`, { headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` } });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    },
    async requestHost(body) {
      const resp = await fetch(`${GALLERY}/api/network/requests`, {
        method: 'POST', headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const out = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(out.error || `HTTP ${resp.status}`);
      return out;
    },
  },
  // Read per request in demo/dev so edits show up; it is small.
  studioPage: () => fs.readFileSync(STUDIO_HTML, 'utf8'),
  // Google reads for the agent, as the build's owner. Each returns null when
  // the person has not granted what it needs, so the agent can say how to
  // connect instead of failing.
  google: studioGoogle(),
  // Saving a snapshot as an HTML file in the owner's Drive, so Google sharing
  // applies to it.
  drive: {
    canStore: (email) => hasScopes(email, CAN_STORE),
    linkUrl: (email, ret) => `/link/google?tier=${linkTier(email)}${ret ? `&return=${encodeURIComponent(ret)}` : ''}`,
    async save(email, { fileId, name, html }) {
      const token = await tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
      if (!token) throw new Error('Your Google account is not linked. Connect it from the gallery, then save again.');
      return saveHtmlToDrive(token, { fileId, name, html });
    },
  },
  // Publishing a Studio build as an Apps Script app, as its owner.
  apps: {
    canPublish: (email) => hasScopes(email, CAN_PUBLISH),
    linkUrl: (email, ret) => `/link/google?tier=creator${ret ? `&return=${encodeURIComponent(ret)}` : ''}`,
    async deploy(email, { title, files, parentId, previous, allowOwner = false }) {
      const token = await tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
      if (!token) throw new Error('Your Google account is not linked. Connect it from the gallery, then publish again.');
      return deployAppsScript({ accessToken: token, title, files, parentId, previous, allowOwner });
    },
    async test(email, args) {
      const token = await tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
      if (!token) throw new Error('Your Google account is not linked. Connect it from the gallery, then try again.');
      return testScript({ accessToken: token, ...args });
    },
    async testPage(email, args) {
      const token = await tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
      if (!token) throw new Error('Your Google account is not linked. Connect it from the gallery, then try again.');
      return testScriptPage({ accessToken: token, ...args });
    },
    async updatePage(email, args) {
      const token = await tokenStore.getGoogleAccessToken(email, { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
      if (!token) throw new Error('Your Google account is not linked. Connect it from the gallery, then publish again.');
      return updateScriptPage({ accessToken: token, ...args });
    },
  },
  // Where the agent harness reaches the Studio tools.
  mcpBase: (process.env.STUDIO_MCP_BASE || `${PUBLIC_BASE}/studio-mcp`).replace(/\/$/, ''),
});

// ---------------------------------------------------------------- discovery
const DISCOVERY_TTL_MS = 2 * 60_000;
const discoveryCache = new Map(); // email -> { at, projects }

/** Apps Script cards already in the gallery, by script id. */
async function galleryScriptIds() {
  const resp = await fetch(`${GALLERY}/api/artifacts?runtime=apps-script`, {
    headers: { Authorization: `Bearer ${INTERNAL_API_TOKEN}` },
  });
  if (!resp.ok) return new Map();
  return new Map((await resp.json()).filter((a) => a.external_id).map((a) => [a.external_id, a.id]));
}

/**
 * Projects people added by link, by email: scripts inside a Sheet or Doc,
 * which Drive can't list. Only ids; Google is asked again every time.
 */
const ADDED_FILE = path.join(process.env.TOKEN_DATA_DIR || '/data', 'google-added.json');
function addedScripts(email) {
  try { return JSON.parse(fs.readFileSync(ADDED_FILE, 'utf8'))[email] || []; } catch { return []; }
}
function setAddedScripts(email, ids) {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(ADDED_FILE, 'utf8')); } catch { /* first one */ }
  if (ids.length) all[email] = ids.slice(-200); else delete all[email];
  fs.mkdirSync(path.dirname(ADDED_FILE), { recursive: true });
  fs.writeFileSync(`${ADDED_FILE}.tmp`, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(`${ADDED_FILE}.tmp`, ADDED_FILE);
}

/** This person's projects, from cache unless stale or `fresh`. */
async function discoverFor(email, token, { fresh = false } = {}) {
  const cached = discoveryCache.get(email);
  if (!fresh && cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.projects;
  const added = new Set(addedScripts(email));
  const projects = await discoverProjects(token, [...added]);
  for (const pr of projects) pr.added = added.has(pr.id);
  const known = await galleryScriptIds();
  for (const pr of projects) pr.gallery_id = known.get(pr.id) || null;
  discoveryCache.set(email, { at: Date.now(), projects });
  return projects;
}

async function handleGoogleProjects(req, res, url, p) {
  const email = String(req.headers['x-forwarded-email'] || '').trim().toLowerCase();
  if (!email || !email.endsWith('@' + ALLOWED_DOMAIN)) return json(res, 401, { error: 'Not signed in' });
  const creds = { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET };

  if (p === '/google/projects' && req.method === 'GET') {
    const linkUrl = `/link/google?tier=${linkTier(email)}`;
    if (DEMO) return json(res, 200, { linked: true, demo: true, projects: [] });
    if (!hasScopes(email, CAN_DISCOVER)) {
      return json(res, 200, { linked: tokenStore.isLinked(email), needs: 'link', link_url: linkUrl, projects: [] });
    }
    const token = await tokenStore.getGoogleAccessToken(email, creds);
    if (!token) return json(res, 200, { linked: false, needs: 'link', link_url: linkUrl, projects: [] });
    let projects;
    try {
      projects = await discoverFor(email, token, { fresh: url.searchParams.get('refresh') === '1' });
    } catch (e) {
      return json(res, e instanceof GoogleError && e.status < 500 ? 403 : 502, { error: e.message });
    }
    return json(res, 200, { linked: true, can_publish: hasScopes(email, CAN_PUBLISH), projects });
  }

  // Add a project by its editor link: one inside a Sheet or Doc, which Drive can't list.
  if ((p === '/google/projects/add' || /^\/google\/projects\/[A-Za-z0-9_-]{20,}\/forget$/.test(p)) && req.method === 'POST') {
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
      return json(res, 403, { error: 'Cross-site request refused' });
    }
    if (p.endsWith('/forget')) {
      const id = p.split('/')[3];
      setAddedScripts(email, addedScripts(email).filter((x) => x !== id));
      discoveryCache.delete(email);
      return json(res, 200, { ok: true });
    }
    const body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}');
    const id = scriptIdFrom(body.link);
    if (!id) return json(res, 400, { error: 'Paste the link from the Apps Script editor (script.google.com/…/edit).' });
    if (!hasScopes(email, CAN_DISCOVER)) return json(res, 403, { error: 'Connect Google first.', link_url: `/link/google?tier=${linkTier(email)}` });
    const token = await tokenStore.getGoogleAccessToken(email, creds);
    if (!token) return json(res, 403, { error: 'Connect Google first.', link_url: `/link/google?tier=${linkTier(email)}` });
    try {
      await projectAsFile(token, id);
    } catch (e) {
      return json(res, 404, { error: e instanceof GoogleError && e.status < 500
        ? 'Google didn\u2019t let you open that project. Check the link, and that it\u2019s shared with you.'
        : `Could not reach Google: ${e.message}` });
    }
    setAddedScripts(email, [...addedScripts(email).filter((x) => x !== id), id]);
    discoveryCache.delete(email);
    return json(res, 200, { id });
  }

  const m = p.match(/^\/google\/projects\/([A-Za-z0-9_-]{20,})\/(deploy|embed)$/);
  if (m && req.method === 'POST') {
    // The session cookie is SameSite=Lax, so a cross-site POST arrives without
    // it; checking the origin as well costs nothing.
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
      return json(res, 403, { error: 'Cross-site request refused' });
    }
    if (!hasScopes(email, CAN_PUBLISH)) {
      return json(res, 403, { error: 'Deploying needs publishing access to Google.', link_url: '/link/google?tier=creator' });
    }
    const token = await tokenStore.getGoogleAccessToken(email, creds);
    if (!token) return json(res, 403, { error: 'Google account not linked.', link_url: '/link/google?tier=creator' });
    // Only something this person saw in their own gallery, and could edit.
    const seen = (await discoverFor(email, token)).find((pr) => pr.id === m[1]);
    if (!seen || !seen.canEdit) return json(res, 404, { error: 'Not one of your editable projects.' });
    if (m[2] === 'embed' && !(seen.status === 'ready' && seen.launchUrl)) {
      return json(res, 400, { error: 'Only a published colgate.edu web app that runs as the viewer can be shown inline.' });
    }
    let result;
    try {
      const args = { accessToken: token, scriptId: m[1], launchUrl: seen.launchUrl || '' };
      result = m[2] === 'embed' ? await enableEmbedding(args) : await deployExistingProject(args);
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    discoveryCache.delete(email);
    return json(res, 200, { launch_url: result.launchUrl, version: result.versionNumber, updated: result.updated });
  }

  return json(res, 404, { error: 'Not found' });
}

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — Colgate App Foundry</title>
<style>body{background:#0d0d0d;color:#d4d4d4;font:15px/1.6 ui-monospace,monospace;display:grid;place-items:center;height:100vh;margin:0}
.box{max-width:560px;padding:32px;border:1px solid #252525;border-radius:3px;background:#141414}
h1{font-size:17px;margin:0 0 12px;color:#fab283}a{color:#fab283}</style></head>
<body><div class="box"><h1>${esc(title)}</h1><div>${body}</div></div></body></html>`;

// -------------------------------------------------------------------- boot
const IDENTITY_HEADERS = ['x-forwarded-email', 'x-forwarded-user', 'x-forwarded-preferred-username', 'x-forwarded-groups'];
function fromEdge(req) {
  const got = String(req.headers['x-foundry-edge'] || '');
  delete req.headers['x-foundry-edge'];
  return got.length === EDGE_TOKEN.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(EDGE_TOKEN));
}

const server = http.createServer((req, res) => {
  if (EDGE_TOKEN && !fromEdge(req)) for (const h of IDENTITY_HEADERS) delete req.headers[h];
  handle(req, res).catch((e) => {
    console.error(e);
    json(res, 500, { error: e.message || 'Internal error' });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`publisher-mcp listening on :${PORT}`);
  console.log(`  MCP endpoint  ${PUBLIC_BASE}/mcp`);
  console.log(`  identity via  ${DEX_ISSUER} (aud: ${MCP_CLIENT_ID})`);
  console.log(`  gallery       ${GALLERY}`);
  if (!INTERNAL_API_TOKEN) console.warn('  WARNING: INTERNAL_API_TOKEN is unset — gallery writes will be rejected');
  if (!EDGE_TOKEN) console.warn('  WARNING: EDGE_TOKEN is unset — X-Forwarded-Email is trusted from any caller');
  if (!GOOGLE_CLIENT_ID && !DEMO) console.warn('  WARNING: GOOGLE_CLIENT_ID is unset — Apps Script publishing is disabled');
  if (DEMO) console.warn('  *** FOUNDRY_DEMO=1 — deployments are SIMULATED. Never use in production. ***');
});

module.exports = { handle, callTool, TOOLS };
