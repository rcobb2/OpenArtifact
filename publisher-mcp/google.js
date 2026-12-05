'use strict';
/**
 * Discovery: the Apps Script projects a person owns or has been shared on.
 *
 * Google's sharing is the access model. The Foundry never decides who may use
 * an app; it asks Google, with the viewer's own token, which projects that
 * person can see, and shows those. Sharing a project in Google is what puts
 * it in someone's gallery.
 *
 * The Apps Script API has no "list my projects" call, so the list comes from
 * Drive (`drive.metadata.readonly`: names and sharing, never contents). That
 * only sees standalone projects. Scripts bound to a Sheet or Doc are not Drive
 * files, so they appear only once published through the Foundry.
 */

const DRIVE_API = process.env.GOOGLE_DRIVE_API || 'https://www.googleapis.com/drive/v3';
const SCRIPT_API = process.env.GOOGLE_SCRIPT_API || 'https://script.googleapis.com/v1';

const SCRIPT_MIME = 'application/vnd.google-apps.script';
const MAX_PROJECTS = 100;   // most recently modified first
const CONCURRENCY = 6;

class GoogleError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function get(token, url) {
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new GoogleError(resp.status, body.error?.message || `HTTP ${resp.status}`);
  return body;
}

/** Standalone Apps Script projects the user owns or that are shared with them. */
async function listScriptFiles(token) {
  const files = [];
  let pageToken = '';
  do {
    const q = new URL(`${DRIVE_API}/files`);
    q.searchParams.set('q', `mimeType='${SCRIPT_MIME}' and trashed=false`);
    q.searchParams.set('fields',
      'nextPageToken,files(id,name,modifiedTime,ownedByMe,owners(emailAddress,displayName),capabilities(canEdit))');
    q.searchParams.set('orderBy', 'modifiedTime desc');
    q.searchParams.set('pageSize', '100');
    q.searchParams.set('includeItemsFromAllDrives', 'true');
    q.searchParams.set('supportsAllDrives', 'true');
    if (pageToken) q.searchParams.set('pageToken', pageToken);
    const page = await get(token, q.toString());
    files.push(...(page.files || []));
    pageToken = page.nextPageToken || '';
  } while (pageToken && files.length < MAX_PROJECTS);
  return files.slice(0, MAX_PROJECTS);
}

const webAppEntry = (d) => (d.entryPoints || []).find((e) => e.entryPointType === 'WEB_APP');

/**
 * The deployment people should use: the newest versioned web app. HEAD is the
 * editor's test URL, which only editors can open, so it never counts.
 */
function pickWebApp(deployments = []) {
  return deployments
    .filter((d) => d.deploymentConfig?.versionNumber && webAppEntry(d))
    .sort((a, b) => (b.deploymentConfig.versionNumber - a.deploymentConfig.versionNumber))[0] || null;
}

/**
 * Where a project stands, from its chosen deployment.
 *
 *   ready         web app, colgate.edu only, runs as the viewer
 *   owner-only    web app only its owner can open (access MYSELF)
 *   review        web app that runs as its owner or is open beyond
 *                 colgate.edu; shown to the owner with the reason, hidden
 *                 from everyone else
 *   not-deployed  no versioned web app deployment yet
 */
function classify(deployment) {
  if (!deployment) return { status: 'not-deployed' };
  const cfg = webAppEntry(deployment).webApp?.entryPointConfig || {};
  const out = {
    launchUrl: webAppEntry(deployment).webApp?.url || '',
    access: cfg.access || '',
    executeAs: cfg.executeAs || '',
    version: deployment.deploymentConfig.versionNumber,
  };
  if (cfg.access === 'MYSELF') return { status: 'owner-only', ...out };
  if (cfg.access !== 'DOMAIN') {
    return { status: 'review', reason: 'Open to people outside colgate.edu.', ...out };
  }
  if (cfg.executeAs !== 'USER_ACCESSING') {
    return {
      status: 'review',
      reason: 'Runs as its owner, so everyone who opens it uses the owner’s access.',
      ...out,
    };
  }
  return { status: 'ready', ...out };
}

/**
 * Whether the deployed code lets other sites show it in a frame. Apps Script
 * sends X-Frame-Options: SAMEORIGIN unless doGet opts out, and a page cannot
 * detect the refusal afterwards, so read the deployed version's source.
 * null when the source is not readable with this access.
 */
const ALLOWALL = /setXFrameOptionsMode\s*\(\s*HtmlService\.XFrameOptionsMode\.ALLOWALL\s*\)/;
async function embeddable(token, scriptId, version) {
  try {
    const { files = [] } = await get(token, `${SCRIPT_API}/projects/${scriptId}/content?versionNumber=${version}`);
    return files.some((f) => f.type === 'SERVER_JS' && ALLOWALL.test(f.source || ''));
  } catch {
    return null;
  }
}

/** One project's card data, or null when the viewer should not see it. */
async function inspect(token, file) {
  const base = {
    id: file.id,
    name: file.name,
    owner: { email: file.owners?.[0]?.emailAddress || '', name: file.owners?.[0]?.displayName || '' },
    ownedByMe: Boolean(file.ownedByMe),
    canEdit: Boolean(file.capabilities?.canEdit),
    modifiedTime: file.modifiedTime,
    editUrl: `https://script.google.com/d/${file.id}/edit`,
  };
  let info;
  try {
    const { deployments } = await get(token, `${SCRIPT_API}/projects/${file.id}/deployments`);
    info = classify(pickWebApp(deployments));
    if (info.launchUrl) info.embeddable = await embeddable(token, file.id, info.version);
  } catch (e) {
    // The project is visible in Drive but its deployments are not readable
    // with this access level. Still worth showing, with a way to open it.
    info = { status: 'unknown', reason: e.message };
  }
  const card = { ...base, ...info };
  if (!card.ownedByMe && (card.status === 'review' || card.status === 'owner-only')) return null;
  return card;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

/** Everything the gallery shows for this person, newest first. */
async function discoverProjects(token) {
  const files = await listScriptFiles(token);
  return (await mapLimit(files, CONCURRENCY, (f) => inspect(token, f))).filter(Boolean);
}

/**
 * Files the user can open whose name contains `query`, newest first. Drive
 * metadata only (drive.metadata.readonly): names, types, owners, links.
 */
async function searchDrive(token, query, { limit = 15 } = {}) {
  const q = new URL(`${DRIVE_API}/files`);
  const term = String(query).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  q.searchParams.set('q', `name contains '${term}' and trashed=false`);
  q.searchParams.set('fields', 'files(id,name,mimeType,modifiedTime,webViewLink,owners(emailAddress,displayName))');
  q.searchParams.set('orderBy', 'modifiedTime desc');
  q.searchParams.set('pageSize', String(limit));
  q.searchParams.set('includeItemsFromAllDrives', 'true');
  q.searchParams.set('supportsAllDrives', 'true');
  const { files = [] } = await get(token, q.toString());
  return files.map((f) => ({
    id: f.id, name: f.name, type: String(f.mimeType || '').replace('application/vnd.google-apps.', ''),
    modified: f.modifiedTime, owner: f.owners?.[0]?.emailAddress || '', link: f.webViewLink,
  }));
}

module.exports = { discoverProjects, searchDrive, classify, pickWebApp, GoogleError, SCRIPT_API };
