'use strict';
/**
 * Runtime deployment.
 *
 * STATUS: scaffolded, not live. The Apps Script call sequence below is
 * written out in full and guarded by a single NOT_IMPLEMENTED switch;
 * everything around it — identity, token acquisition, gallery registration —
 * is complete and exercised. Flip APPS_SCRIPT_LIVE=1 once the Colgate Google
 * client exists and the sequence has been run by hand once.
 */

const crypto = require('node:crypto');
const { frameGuard, FOUNDRY_ORIGIN } = require('./frameguard.js');

const APPS_SCRIPT_LIVE = /^(1|true|yes)$/i.test(process.env.APPS_SCRIPT_LIVE || '');
/**
 * Demo mode: simulate the deployment so the end-to-end flow can be explored
 * without a Google OAuth client. The manifest guardrails and file mapping
 * below still run for real — only the four network calls are skipped.
 * Never set FOUNDRY_DEMO in a real deployment.
 */
const DEMO = /^(1|true|yes)$/i.test(process.env.FOUNDRY_DEMO || '');
const SCRIPT_API = process.env.GOOGLE_SCRIPT_API || 'https://script.googleapis.com/v1';

/** Apps Script expects a specific file layout; map our filenames onto it. */
function toScriptFiles(files) {
  const out = [];
  for (const [name, source] of Object.entries(files)) {
    if (name === 'appsscript.json') {
      out.push({ name: 'appsscript', type: 'JSON', source });
    } else if (/\.gs$/i.test(name)) {
      out.push({ name: name.replace(/\.gs$/i, ''), type: 'SERVER_JS', source });
    } else if (/\.html?$/i.test(name)) {
      out.push({ name: name.replace(/\.html?$/i, ''), type: 'HTML', source });
    }
    // Anything else is build output Apps Script cannot host; drop it.
  }
  if (!out.some((f) => f.name === 'appsscript')) {
    throw new Error('appsscript.json is required for an Apps Script deployment');
  }
  if (!out.some((f) => f.type === 'SERVER_JS')) {
    throw new Error('At least one .gs file is required (Code.gs with doGet)');
  }
  return out;
}

/**
 * Reject a manifest that would run as the deployer or escape the domain.
 * allowOwner: running as the deployer is allowed, only for code that is safe
 * that way. The Studio sets it for apps whose server code it generated entirely
 * (rows per viewer), and for a project that already ran as its owner; never
 * from anything a caller supplies.
 */
function assertSafeManifest(files, { allowOwner = false } = {}) {
  let manifest;
  try { manifest = JSON.parse(files['appsscript.json']); }
  catch { throw new Error('appsscript.json is not valid JSON'); }
  const webapp = manifest.webapp || {};
  if (webapp.executeAs !== 'USER_ACCESSING' && !(allowOwner && webapp.executeAs === 'USER_DEPLOYING')) {
    throw new Error(
      'appsscript.json must set webapp.executeAs = "USER_ACCESSING". Running as the deployer '
      + 'would give every viewer the publisher\'s access to campus data.');
  }
  if (webapp.access !== 'DOMAIN') {
    throw new Error('appsscript.json must set webapp.access = "DOMAIN" to keep the app inside colgate.edu.');
  }
  return manifest;
}

async function api(accessToken, method, path, body) {
  const resp = await fetch(`${SCRIPT_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(explainScriptError(json.error?.message || `HTTP ${resp.status}`, method));
  }
  return json;
}

/**
 * Google's message, first and unchanged, with what it usually means. Each
 * refusal has its own cause, so only add a hint the wording points to.
 */
function explainScriptError(msg, method = 'GET') {
  // The person's own switch: Google's text names it and links to it.
  if (/User has not enabled the Apps Script API/i.test(msg)) return msg;
  // The Foundry's Google Cloud project, not the person: an admin fixes it once for everyone.
  if (/has not been used in project|it is disabled|SERVICE_DISABLED/i.test(msg)) {
    return `${msg}\n\nThis is the Foundry's own Google Cloud project, not your account: a Foundry admin needs to `
      + 'enable the Apps Script API there.';
  }
  if (/caller does not have permission|PERMISSION_DENIED|insufficient permission/i.test(msg)) {
    return `${msg}\n\nGoogle refused this for your account. Usually that means you can view this script but not `
      + (method === 'GET' ? 'open it this way' : 'edit it')
      + ' (ask its owner to make you an editor), or a Colgate Workspace setting limits what apps may do with '
      + 'Apps Script for you.';
  }
  return msg;
}

/**
 * Create an Apps Script project, push the bundle, cut a version and deploy it
 * as a domain-restricted web app — all as the requesting user.
 *
 * Acting as the user is not a stylistic choice: the Apps Script API does not
 * work with service accounts, so there is no app-only path.
 *
 * Required scopes (granted at /link/google):
 *   https://www.googleapis.com/auth/script.projects
 *   https://www.googleapis.com/auth/script.deployments
 */
async function deployAppsScript({ accessToken, title, files, previous, parentId = null, allowOwner = false }) {
  assertSafeManifest(files, { allowOwner });
  const scriptFiles = toScriptFiles(files);

  if (DEMO) {
    // Shaped like a real Apps Script deployment, but nothing was deployed.
    const scriptId = 'demo-' + crypto.randomBytes(12).toString('hex');
    const deploymentId = 'AKfycb' + crypto.randomBytes(16).toString('base64url').slice(0, 26);
    return {
      scriptId,
      deploymentId,
      versionNumber: 1,
      launchUrl: `https://script.google.com/a/macros/colgate.edu/s/${deploymentId}/exec`,
      simulated: true,
      fileCount: scriptFiles.length,
    };
  }

  if (!APPS_SCRIPT_LIVE) {
    throw new Error(
      'NOT_IMPLEMENTED: Apps Script deployment is scaffolded but not enabled.\n\n'
      + 'The call sequence below is implemented in publisher-mcp/deploy.js and runs once '
      + 'APPS_SCRIPT_LIVE=1 and a Colgate Google OAuth client is configured:\n'
      + '  1. POST   /v1/projects                      { title }            -> scriptId\n'
      + '  2. PUT    /v1/projects/{scriptId}/content   { files[] }\n'
      + '  3. POST   /v1/projects/{scriptId}/versions  { description }      -> versionNumber\n'
      + '  4. POST   /v1/projects/{scriptId}/deployments\n'
      + '            { versionNumber, manifestFileName: "appsscript", description }\n'
      + `\nValidated so far: manifest is domain-restricted and executes as the viewer; `
      + `${scriptFiles.length} file(s) map cleanly onto the Apps Script layout.`);
  }

  // 1. Create the project, or reuse the one a revision replaces so the
  //    launch URL people already have keeps working. With parentId the
  //    project lives inside that Doc or Sheet, so sharing the file shares the
  //    app; that needs edit access to the file, so fall back to standalone.
  let boundTo = null;
  let scriptId = previous?.scriptId;
  if (!scriptId && parentId) {
    try {
      scriptId = (await api(accessToken, 'POST', '/projects', { title, parentId })).scriptId;
      boundTo = parentId;
    } catch { /* not an editor of the file: standalone below */ }
  }
  if (!scriptId) scriptId = (await api(accessToken, 'POST', '/projects', { title })).scriptId;

  // 2. Push the bundle.
  await api(accessToken, 'PUT', `/projects/${scriptId}/content`, { files: scriptFiles });

  // 3. Cut an immutable version.
  const version = await api(accessToken, 'POST', `/projects/${scriptId}/versions`, {
    description: `Published via Colgate App Foundry on ${new Date().toISOString()}`,
  });

  // 4. Point the existing web app deployment at it, or create one.
  const config = {
    versionNumber: version.versionNumber,
    manifestFileName: 'appsscript',
    description: 'Colgate App Foundry',
  };
  const existing = previous && await findDeployment(accessToken, scriptId, previous.launchUrl);
  const deployment = existing
    ? await api(accessToken, 'PUT', `/projects/${scriptId}/deployments/${existing.deploymentId}`,
      { deploymentConfig: { scriptId, ...config } })
    : await api(accessToken, 'POST', `/projects/${scriptId}/deployments`, config);

  const launchUrl = webAppUrl(deployment)
    || `https://script.google.com/a/macros/colgate.edu/s/${deployment.deploymentId}/exec`;

  return {
    scriptId, deploymentId: deployment.deploymentId, versionNumber: version.versionNumber,
    launchUrl, updated: Boolean(existing), boundTo,
  };
}

const webAppUrl = (d) =>
  (d.entryPoints || []).find((e) => e.entryPointType === 'WEB_APP')?.webApp?.url || '';

/**
 * The deployment behind a previously published launch URL. Falls back to the
 * one this server created, by description. The HEAD deployment (no version)
 * is the editor's test URL and is never reused.
 */
async function findDeployment(accessToken, scriptId, launchUrl) {
  const { deployments = [] } = await api(accessToken, 'GET', `/projects/${scriptId}/deployments`);
  const versioned = deployments.filter((d) => d.deploymentConfig?.versionNumber);
  return versioned.find((d) => launchUrl && webAppUrl(d) === launchUrl)
    || versioned.find((d) => launchUrl && launchUrl.includes(`/s/${d.deploymentId}/`))
    || versioned.find((d) => d.deploymentConfig?.description === 'Colgate App Foundry')
    || null;
}

/** Apps Script's file list back into our filename map (inverse of toScriptFiles). */
function fromScriptFiles(scriptFiles = []) {
  const out = {};
  for (const f of scriptFiles) {
    if (f.type === 'JSON' && f.name === 'appsscript') out['appsscript.json'] = f.source;
    else if (f.type === 'SERVER_JS') out[`${f.name}.gs`] = f.source;
    else if (f.type === 'HTML') out[`${f.name}.html`] = f.source;
  }
  return out;
}

/**
 * Deploy a project someone built directly in Apps Script, as a web app the
 * Foundry can show: colgate.edu only, running as whoever opens it. Any other
 * webapp settings in its manifest are replaced; the owner confirms that in the
 * gallery before this runs. Pass the launch URL of the web app deployment it
 * already has, if any, so that deployment is updated and the URL people
 * already have keeps working.
 */
async function deployExistingProject({ accessToken, scriptId, launchUrl = '' }) {
  const { files: current = [] } = await api(accessToken, 'GET', `/projects/${scriptId}/content`);
  const files = fromScriptFiles(current);
  if (!files['appsscript.json']) throw new Error('The project has no appsscript.json manifest.');
  if (!Object.keys(files).some((n) => n.endsWith('.gs'))) {
    throw new Error('The project has no server code, so there is nothing to serve.');
  }
  if (!/function\s+doGet\s*\(/.test(Object.entries(files).filter(([n]) => n.endsWith('.gs')).map(([, v]) => v).join('\n'))) {
    throw new Error('The project has no doGet() function, so it cannot run as a web app. '
      + 'Add one that returns HtmlService output, then deploy again.');
  }
  let manifest;
  try { manifest = JSON.parse(files['appsscript.json']); }
  catch { throw new Error('The project\'s appsscript.json is not valid JSON.'); }
  manifest.webapp = { access: 'DOMAIN', executeAs: 'USER_ACCESSING' };
  files['appsscript.json'] = JSON.stringify(manifest, null, 2);
  return deployAppsScript({
    accessToken, title: '', files, previous: { scriptId, launchUrl },
  });
}

/**
 * Let a hand-written web app be shown inside the Foundry. Apps Script refuses
 * framing unless doGet's output opts in, so rename the owner's doGet and add a
 * wrapper file that calls it, sets ALLOWALL and puts the frame guard
 * (frameguard.js) at the top of the page, so only the Foundry can frame it.
 * Their own code is otherwise untouched, and ContentService output (which
 * cannot be framed) passes through unchanged. Publishes the editor's current code as a new version of
 * the existing deployment, so the URL is unchanged; the owner confirms that.
 */
const WRAPPED_DOGET = 'foundryOriginalDoGet_';
const EMBED_FILE = 'FoundryEmbed';
const embedSource = (origin) => `/**
 * Added by the Colgate App Foundry so this app can be shown inside the
 * Foundry gallery. Your doGet was renamed to ${WRAPPED_DOGET}; edit that one.
 * Removing this file (and renaming it back) stops inline viewing.
 *
 * Google can only let every site frame an app or none, so the page also gets
 * a guard that hides it unless it is opened directly or framed by
 * ${origin}.
 */
var FOUNDRY_FRAME_GUARD = ${JSON.stringify(frameGuard(origin))};

function doGet(e) {
  var out = ${WRAPPED_DOGET}(e);
  if (out && typeof out.setXFrameOptionsMode === 'function' && typeof out.getContent === 'function') {
    var html = out.getContent();
    var m = /^\\s*<!doctype[^>]*>/i.exec(html);
    out.setContent(m ? html.slice(0, m[0].length) + FOUNDRY_FRAME_GUARD + html.slice(m[0].length) : FOUNDRY_FRAME_GUARD + html);
    out.setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  return out;
}
`;

async function enableEmbedding({ accessToken, scriptId, launchUrl, origin = FOUNDRY_ORIGIN }) {
  const { files: current = [] } = await api(accessToken, 'GET', `/projects/${scriptId}/content`);
  const existing = current.find((f) => f.name === EMBED_FILE);
  if (existing) {
    // Wrapped before: refresh it (older wrappers had no guard).
    existing.source = embedSource(origin);
  } else {
    const DOGET = /function\s+doGet\s*\(/;
    const holders = current.filter((f) => f.type === 'SERVER_JS' && DOGET.test(f.source || ''));
    if (holders.length !== 1) {
      throw new Error(holders.length
        ? 'More than one file defines doGet(); fix that in the editor first.'
        : 'The project has no doGet() function.');
    }
    holders[0].source = holders[0].source.replace(DOGET, `function ${WRAPPED_DOGET}(`);
    current.push({ name: EMBED_FILE, type: 'SERVER_JS', source: embedSource(origin) });
  }
  // Only offered for a ready deployment, so these are the settings it already
  // runs with; the editor's manifest may simply not record them.
  const manifestFile = current.find((f) => f.type === 'JSON' && f.name === 'appsscript');
  if (!manifestFile) throw new Error('The project has no appsscript.json manifest.');
  let manifest;
  try { manifest = JSON.parse(manifestFile.source); }
  catch { throw new Error('The project\'s appsscript.json is not valid JSON.'); }
  manifest.webapp = { access: 'DOMAIN', executeAs: 'USER_ACCESSING' };
  manifestFile.source = JSON.stringify(manifest, null, 2);
  return deployAppsScript({
    accessToken, title: '', files: fromScriptFiles(current), previous: { scriptId, launchUrl },
  });
}

/**
 * Publish a Studio edit of a project made outside the Studio (opened or
 * imported from the gallery). Only its page changes, plus the Foundry's data
 * helpers when the app uses them; its own server code, other files and
 * deployment stay, so the URL people have keeps working.
 */
const ALLOWALL = /setXFrameOptionsMode\s*\(\s*HtmlService\.XFrameOptionsMode\.ALLOWALL\s*\)/;
async function updateScriptPage({ accessToken, scriptId, launchUrl = '', ...page }) {
  const { files, asOwner, server, scopes } = await pageFiles(accessToken, scriptId, page);
  const result = await deployAppsScript({ accessToken, title: '', files, previous: { scriptId, launchUrl }, allowOwner: asOwner });
  return { ...result, frameable: ALLOWALL.test(server), scopes };
}

/** The project's files as they are in the editor, with the Studio's page (and data helpers) in. */
async function pageFiles(accessToken, scriptId, { page, html, extraFiles = {}, scopes = [], sheets = false, rowAccess = false }) {
  const { files: current = [] } = await api(accessToken, 'GET', `/projects/${scriptId}/content`);
  const files = fromScriptFiles(current);
  if (!(page in files)) throw new Error(`The project no longer has ${page}; was it renamed in the editor?`);
  files[page] = html;
  Object.assign(files, extraFiles);
  let manifest;
  try { manifest = JSON.parse(files['appsscript.json'] || '{}'); }
  catch { throw new Error('The project\'s appsscript.json is not valid JSON.'); }
  // How it runs is the owner's choice, kept as it was: an app that shows each
  // person only their rows usually runs as its owner, so the sheet stays private.
  const asOwner = manifest.webapp?.executeAs === 'USER_DEPLOYING';
  if (rowAccess && !asOwner) {
    throw new Error('This app shows each person only their own rows, which needs it to run as you (so the sheet can stay '
      + 'private), but this project runs as each viewer. In the Apps Script editor, set Deploy \u2192 Manage deployments '
      + '\u2192 Execute as: Me, then publish again.');
  }
  manifest.webapp = { access: 'DOMAIN', executeAs: asOwner ? 'USER_DEPLOYING' : 'USER_ACCESSING' };
  // Explicit scopes replace Google's detection, so add ours; otherwise Google detects them.
  if (Array.isArray(manifest.oauthScopes)) manifest.oauthScopes = [...new Set([...manifest.oauthScopes, ...scopes])];
  if (sheets) {
    const deps = manifest.dependencies ||= {};
    const adv = deps.enabledAdvancedServices ||= [];
    if (!adv.some((x) => x.serviceId === 'sheets')) adv.push({ userSymbol: 'Sheets', serviceId: 'sheets', version: 'v4' });
  }
  files['appsscript.json'] = JSON.stringify(manifest, null, 2);
  const server = Object.entries(files).filter(([n]) => n.endsWith('.gs')).map(([, v]) => v).join('\n');
  if (!/function\s+doGet\s*\(/.test(server)) throw new Error('The project has no doGet() function, so it cannot run as a web app.');
  return { files, asOwner, server, scopes: manifest.oauthScopes || scopes };
}

/**
 * Try a version in Google before it goes live: save the files as the
 * project's current code (what the editor shows) without making a version or
 * touching any deployment, and return the test URL, which runs the current
 * code and opens only for the project's editors. The live URL keeps serving
 * the deployed version.
 */
async function testScript({ accessToken, scriptId, files, allowOwner = false }) {
  assertSafeManifest(files, { allowOwner });
  await api(accessToken, 'PUT', `/projects/${scriptId}/content`, { files: toScriptFiles(files) });
  const { deployments = [] } = await api(accessToken, 'GET', `/projects/${scriptId}/deployments`);
  const head = deployments.find((d) => !d.deploymentConfig?.versionNumber);
  const url = (head && webAppUrl(head)) || (head ? `https://script.google.com/a/macros/colgate.edu/s/${head.deploymentId}/dev` : '');
  if (!url) throw new Error('Google gave this project no test URL. Open it in the Apps Script editor and use Deploy \u2192 Test deployments.');
  return { testUrl: url };
}

/** testScript for a project made outside the Studio: only its page (and data helpers) change. */
async function testScriptPage({ accessToken, scriptId, ...page }) {
  const { files, asOwner } = await pageFiles(accessToken, scriptId, page);
  return testScript({ accessToken, scriptId, files, allowOwner: asOwner });
}

module.exports = {
  updateScriptPage, explainScriptError, testScript, testScriptPage,
  deployAppsScript, deployExistingProject, enableEmbedding, toScriptFiles, fromScriptFiles,
  assertSafeManifest,
};
