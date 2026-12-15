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
const SHEETS_API = process.env.GOOGLE_SHEETS_API || 'https://sheets.googleapis.com/v4';
const DRIVE_UPLOAD_API = process.env.GOOGLE_DRIVE_UPLOAD_API || 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_NAME = 'Colgate App Foundry';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SLIDES_API = process.env.GOOGLE_SLIDES_API || 'https://slides.googleapis.com/v1';
const FORMS_API = process.env.GOOGLE_FORMS_API || 'https://forms.googleapis.com/v1';

/** Caps on what one read hands the model, so a big file cannot flood it. */
const MAX_DOC_CHARS = 30_000;
const MAX_SHEET_ROWS = 500;
const PREVIEW_ROWS = 20;
const MAX_TABS = 10;

const SCRIPT_MIME = 'application/vnd.google-apps.script';
const MAX_PROJECTS = 100;   // most recently modified first
const CONCURRENCY = 6;

class GoogleError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function getText(token, url) {
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  const body = await resp.text();
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try { msg = JSON.parse(body).error?.message || msg; } catch { /* not JSON */ }
    throw new GoogleError(resp.status, msg);
  }
  return body;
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

/**
 * An Apps Script project's files as { 'index.html': …, 'Code.gs': … }, read
 * as the person (script.projects.readonly), so Google decides who may.
 */
async function readScript(token, scriptId) {
  const { files = [] } = await get(token, `${SCRIPT_API}/projects/${encodeURIComponent(scriptId)}/content`);
  const ext = { HTML: 'html', SERVER_JS: 'gs', JSON: 'json' };
  return Object.fromEntries(files.filter((f) => ext[f.type]).map((f) => [`${f.name}.${ext[f.type]}`, f.source || '']));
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
    ...(file.container ? { container: file.container } : {}),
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

/**
 * A project Drive can't list: one made from a Sheet, Doc, Form or Slides
 * (Extensions > Apps Script) lives inside that file, not in Drive, and no
 * Google API lists them. Given its id, the Apps Script API names it and the
 * file it lives in gives ownership and edit rights. Throws if this person
 * can't see it.
 */
async function projectAsFile(token, scriptId) {
  const proj = await get(token, `${SCRIPT_API}/projects/${encodeURIComponent(scriptId)}`);
  const fields = 'id,name,ownedByMe,owners(emailAddress,displayName),capabilities(canEdit),modifiedTime,webViewLink';
  const holder = await get(token, `${DRIVE_API}/files/${encodeURIComponent(proj.parentId || scriptId)}?fields=${fields}&supportsAllDrives=true`);
  return {
    id: proj.scriptId || scriptId, name: proj.title || holder.name,
    ownedByMe: holder.ownedByMe, owners: holder.owners, capabilities: holder.capabilities,
    modifiedTime: proj.updateTime || holder.modifiedTime,
    ...(proj.parentId ? { container: { id: proj.parentId, name: holder.name, link: holder.webViewLink || '' } } : {}),
  };
}

/** The script id in an editor link (script.google.com/d/ID/edit, /home/projects/ID/edit) or a bare id. */
function scriptIdFrom(ref) {
  const s = String(ref || '').trim();
  const m = s.match(/script\.google\.com\/(?:[^?#]*\/)?(?:d|projects)\/([A-Za-z0-9_-]{20,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(s) ? s : null;
}

/**
 * Everything the gallery shows for this person, newest first: the projects
 * Drive lists, plus ones they added by link (`extra` script ids).
 */
async function discoverProjects(token, extra = []) {
  const files = await listScriptFiles(token);
  const listed = new Set(files.map((f) => f.id));
  const added = (await mapLimit(extra.filter((id) => !listed.has(id)), CONCURRENCY,
    (id) => projectAsFile(token, id).catch(() => null))).filter(Boolean);
  const all = [...files, ...added].sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)));
  return (await mapLimit(all, CONCURRENCY, (f) => inspect(token, f))).filter(Boolean);
}

const MIME = {
  doc: 'application/vnd.google-apps.document',
  sheet: 'application/vnd.google-apps.spreadsheet',
  slides: 'application/vnd.google-apps.presentation',
};

/**
 * Files the user can open, newest first. Matches names; with `contents`
 * (needs drive.readonly) also matches text inside files. `type` narrows to
 * doc, sheet or slides. Returns names, types, owners and links, not contents.
 */
async function searchDrive(token, query, { limit = 15, type = '', contents = false } = {}) {
  const q = new URL(`${DRIVE_API}/files`);
  const term = String(query).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const match = contents ? `(name contains '${term}' or fullText contains '${term}')` : `name contains '${term}'`;
  const narrow = MIME[type] ? ` and mimeType='${MIME[type]}'` : '';
  q.searchParams.set('q', `${match}${narrow} and trashed=false`);
  q.searchParams.set('fields', `files(${FILE_FIELDS})`);
  // Drive refuses to sort full-text searches; those come back by relevance.
  if (!contents) q.searchParams.set('orderBy', 'modifiedTime desc');
  q.searchParams.set('pageSize', String(limit));
  // My Drive, shared with me, and every shared drive the person is in.
  q.searchParams.set('corpora', 'allDrives');
  q.searchParams.set('includeItemsFromAllDrives', 'true');
  q.searchParams.set('supportsAllDrives', 'true');
  const { files = [] } = await get(token, q.toString());
  return files.map(fileSummary);
}

const FILE_FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,driveId,owners(emailAddress,displayName)';

/** What the agent sees of a file. Shared-drive files have no owner, only a drive. */
const fileSummary = (f) => ({
  id: f.id, name: f.name, type: String(f.mimeType || '').replace('application/vnd.google-apps.', ''),
  modified: f.modifiedTime, link: f.webViewLink,
  ...(f.driveId ? { shared_drive: true } : { owner: f.owners?.[0]?.emailAddress || '' }),
});

/** A folder's files and subfolders (My Drive or a shared drive), folders first. */
async function listFolder(token, ref, { limit = 200 } = {}) {
  const id = fileId(ref);
  const meta = await get(token, `${DRIVE_API}/files/${id}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`);
  if (meta.mimeType !== FOLDER_MIME) throw new GoogleError(400, `"${meta.name}" is not a folder.`);
  const files = [];
  let pageToken = '', more = false;
  do {
    const q = new URL(`${DRIVE_API}/files`);
    q.searchParams.set('q', `'${id}' in parents and trashed=false`);
    q.searchParams.set('fields', `nextPageToken,files(${FILE_FIELDS})`);
    q.searchParams.set('orderBy', 'folder,name');
    q.searchParams.set('pageSize', '100');
    q.searchParams.set('corpora', 'allDrives');
    q.searchParams.set('includeItemsFromAllDrives', 'true');
    q.searchParams.set('supportsAllDrives', 'true');
    if (pageToken) q.searchParams.set('pageToken', pageToken);
    const page = await get(token, q.toString());
    files.push(...(page.files || []));
    pageToken = page.nextPageToken || '';
    more = Boolean(pageToken) && files.length >= limit;
  } while (pageToken && files.length < limit);
  return {
    folder: { id: meta.id, name: meta.name, link: meta.webViewLink },
    files: files.slice(0, limit).map(fileSummary),
    ...(more ? { note: `Only the first ${limit} items are listed.` } : {}),
  };
}

/** A file id from a Docs/Sheets/Slides/Drive URL, or the id itself. */
function fileId(ref) {
  const s = String(ref || '').trim();
  const m = s.match(/\/d\/([A-Za-z0-9_-]{20,})/) || s.match(/\/folders\/([A-Za-z0-9_-]{20,})/)
    || s.match(/[?&]id=([A-Za-z0-9_-]{20,})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{20,}$/.test(s)) return s;
  throw new GoogleError(400, 'That is not a Google file link or id.');
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n\n[cut off: the file continues]` : text);

// ------------------------------------------------------------ any Drive file
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_CHARS = 50_000;
/** Read here directly; everything else (PDF, Office) goes to the worker. */
const TEXT_MIME = /^(text\/(plain|csv|markdown|x-markdown|tab-separated-values)|application\/json)$/;
const OFFICE_OR_PDF = new Set([
  'application/pdf', 'text/html',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

/**
 * Any file the person can open: Google Docs, Sheets and Slides through their
 * own readers, plain text directly, and PDF / Word / Excel / PowerPoint
 * through `extract` (the isolated worker), which never runs in this process.
 */
async function readAnyFile(token, ref, { extract } = {}) {
  let id = fileId(ref);
  let meta = await get(token, `${DRIVE_API}/files/${id}?fields=id,name,mimeType,size,webViewLink,shortcutDetails&supportsAllDrives=true`);
  if (meta.mimeType === 'application/vnd.google-apps.shortcut' && meta.shortcutDetails?.targetId) {
    id = meta.shortcutDetails.targetId;
    meta = await get(token, `${DRIVE_API}/files/${id}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`);
  }
  const base = { name: meta.name, link: meta.webViewLink, type: meta.mimeType };
  if (meta.mimeType === MIME.doc) return { ...base, ...(await readDoc(token, id)) };
  if (meta.mimeType === MIME.sheet) return { ...base, ...(await readSheet(token, id)) };
  if (meta.mimeType === MIME.slides) return { ...base, ...(await readSlides(token, id)) };
  if (meta.mimeType === FOLDER_MIME) throw new GoogleError(400, `"${meta.name}" is a folder; use list_folder.`);
  if (meta.mimeType === FORM_MIME) throw new GoogleError(400, `"${meta.name}" is a Google Form; use find_form to get its questions and response sheet.`);
  if (String(meta.mimeType).startsWith('application/vnd.google-apps.')) {
    throw new GoogleError(415, `Can't read ${meta.mimeType.replace('application/vnd.google-apps.', 'Google ')} files.`);
  }
  if (Number(meta.size || 0) > MAX_FILE_BYTES) throw new GoogleError(413, `"${meta.name}" is over 20 MB.`);
  if (!TEXT_MIME.test(meta.mimeType) && !OFFICE_OR_PDF.has(meta.mimeType)) {
    throw new GoogleError(415, `Can't read ${meta.mimeType} files yet.`);
  }
  const resp = await fetch(`${DRIVE_API}/files/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) throw new GoogleError(resp.status, `Could not download "${meta.name}" (HTTP ${resp.status}).`);
  const bytes = Buffer.from(await resp.arrayBuffer());
  let out;
  if (TEXT_MIME.test(meta.mimeType)) {
    out = { format: meta.mimeType, text: bytes.toString('utf8').replace(/^\uFEFF/, '') };
  } else {
    if (!extract) throw new GoogleError(503, 'Reading PDF and Office files is not set up on this server.');
    out = await extract({ name: meta.name, mime: meta.mimeType, data: bytes.toString('base64') });
  }
  const text = String(out.text || '');
  return {
    ...base, format: out.format, text: text.slice(0, MAX_FILE_CHARS),
    truncated: Boolean(out.truncated) || text.length > MAX_FILE_CHARS,
    ...(out.pages ? { pages: out.pages } : {}), ...(out.slides ? { slides: out.slides } : {}),
    ...(out.sheets ? { sheets: out.sheets.map((sh) => ({ name: sh.name, rows: sh.rows.slice(0, 50), total_rows: sh.rows.length })) } : {}),
  };
}

// ------------------------------------------------------------------- forms
const FORM_MIME = 'application/vnd.google-apps.form';

/**
 * Google Forms matching a name, with their questions and the sheet their
 * responses go to (read that with read_sheet or attach_sheet_data).
 */
async function findForms(token, query, { limit = 5 } = {}) {
  const term = String(query).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const q = new URL(`${DRIVE_API}/files`);
  q.searchParams.set('q', `mimeType='${FORM_MIME}' and name contains '${term}' and trashed=false`);
  q.searchParams.set('fields', 'files(id,name,webViewLink,modifiedTime)');
  q.searchParams.set('orderBy', 'modifiedTime desc');
  q.searchParams.set('pageSize', String(limit));
  q.searchParams.set('corpora', 'allDrives');
  q.searchParams.set('includeItemsFromAllDrives', 'true');
  q.searchParams.set('supportsAllDrives', 'true');
  const { files = [] } = await get(token, q.toString());
  return Promise.all(files.map(async (f) => {
    try {
      const form = await get(token, `${FORMS_API}/forms/${f.id}`);
      return {
        id: f.id, name: f.name, link: f.webViewLink, modified: f.modifiedTime,
        responder_link: form.responderUri || null,
        response_sheet: form.linkedSheetId
          ? { id: form.linkedSheetId, link: `https://docs.google.com/spreadsheets/d/${form.linkedSheetId}/edit` }
          : null,
        questions: (form.items || []).filter((i) => i.questionItem || i.questionGroupItem).slice(0, 40)
          .map((i) => i.title || '(untitled question)'),
      };
    } catch (e) {
      return { id: f.id, name: f.name, link: f.webViewLink, error: e.message };
    }
  }));
}

/** A Google Doc as Markdown (plain text if Markdown export is unavailable). */
async function readDoc(token, ref) {
  const id = fileId(ref);
  const meta = await get(token, `${DRIVE_API}/files/${id}?fields=name,mimeType,webViewLink&supportsAllDrives=true`);
  if (meta.mimeType !== MIME.doc) throw new GoogleError(400, `"${meta.name}" is not a Google Doc.`);
  let text;
  try {
    text = await getText(token, `${DRIVE_API}/files/${id}/export?mimeType=${encodeURIComponent('text/markdown')}`);
  } catch {
    text = await getText(token, `${DRIVE_API}/files/${id}/export?mimeType=${encodeURIComponent('text/plain')}`);
  }
  return { name: meta.name, link: meta.webViewLink, text: clip(text, MAX_DOC_CHARS) };
}

const quoteTab = (t) => `'${String(t).replace(/'/g, "''")}'`;

/**
 * A Google Sheet. Without a range: every tab's headers, size and first rows,
 * to understand its shape. With a range (A1 notation, tab-qualified if the
 * sheet has several tabs): those cells, capped.
 */
async function readSheet(token, ref, range = '') {
  const id = fileId(ref);
  const meta = await get(token, `${SHEETS_API}/spreadsheets/${id}?fields=properties.title,spreadsheetUrl,sheets.properties(title,gridProperties)`);
  const tabs = (meta.sheets || []).map((s) => s.properties);
  if (range) {
    const { values = [] } = await get(token, `${SHEETS_API}/spreadsheets/${id}/values/${encodeURIComponent(range)}`);
    return {
      name: meta.properties.title, link: meta.spreadsheetUrl, range,
      rows: values.slice(0, MAX_SHEET_ROWS),
      ...(values.length > MAX_SHEET_ROWS ? { note: `Showing ${MAX_SHEET_ROWS} of ${values.length} rows; ask for a narrower range.` } : {}),
    };
  }
  const shown = tabs.slice(0, MAX_TABS);
  const batch = new URL(`${SHEETS_API}/spreadsheets/${id}/values:batchGet`);
  for (const t of shown) batch.searchParams.append('ranges', `${quoteTab(t.title)}!1:${PREVIEW_ROWS + 1}`);
  const { valueRanges = [] } = shown.length ? await get(token, batch.toString()) : {};
  return {
    name: meta.properties.title, link: meta.spreadsheetUrl,
    tabs: shown.map((t, i) => {
      const rows = valueRanges[i]?.values || [];
      return {
        tab: t.title, rows_in_grid: t.gridProperties?.rowCount, columns_in_grid: t.gridProperties?.columnCount,
        headers: rows[0] || [], first_rows: rows.slice(1),
      };
    }),
    ...(tabs.length > MAX_TABS ? { note: `${tabs.length - MAX_TABS} more tabs not shown.` } : {}),
  };
}

/**
 * A whole range of a sheet, for embedding in an app rather than showing the
 * model: headers plus every row, up to `max`. No range means the first tab.
 */
async function readSheetData(token, ref, range = '', { max = 20_000 } = {}) {
  const id = fileId(ref);
  const meta = await get(token, `${SHEETS_API}/spreadsheets/${id}?fields=properties.title,spreadsheetUrl,sheets.properties(title)`);
  const target = range || quoteTab(meta.sheets?.[0]?.properties?.title || 'Sheet1');
  const { values = [] } = await get(token, `${SHEETS_API}/spreadsheets/${id}/values/${encodeURIComponent(target)}`);
  const [headers = [], ...rows] = values;
  return {
    id, name: meta.properties.title, link: meta.spreadsheetUrl, range: target,
    headers, rows: rows.slice(0, max), total_rows: rows.length,
  };
}

const runs = (shape) => (shape?.text?.textElements || []).map((e) => e.textRun?.content || '').join('').trim();

/** A Google Slides deck: per slide, its text and speaker notes. */
async function readSlides(token, ref) {
  const id = fileId(ref);
  const deck = await get(token, `${SLIDES_API}/presentations/${id}?fields=title,presentationId,`
    + 'slides(pageElements(shape(text)),slideProperties(notesPage(pageElements(shape(shapeType,text)))))');
  let total = 0;
  const slides = (deck.slides || []).map((sl, i) => {
    const text = (sl.pageElements || []).map((pe) => runs(pe.shape)).filter(Boolean).join('\n');
    const notes = (sl.slideProperties?.notesPage?.pageElements || []).map((pe) => runs(pe.shape)).filter(Boolean).join('\n');
    total += text.length + notes.length;
    return { slide: i + 1, text, ...(notes ? { notes } : {}) };
  });
  const kept = [];
  let used = 0;
  for (const s of slides) { used += s.text.length + (s.notes || '').length; if (used > MAX_DOC_CHARS) break; kept.push(s); }
  return {
    name: deck.title, link: `https://docs.google.com/presentation/d/${deck.presentationId || id}/edit`,
    slides: kept, ...(kept.length < slides.length ? { note: `${slides.length - kept.length} more slides not shown.` } : {}),
  };
}

// ------------------------------------------------------------ Drive storage
async function send(token, method, url, body, contentType = 'application/json') {
  const resp = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType },
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const out = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new GoogleError(resp.status, out.error?.message || `HTTP ${resp.status}`);
  return out;
}

/** The "Colgate App Foundry" folder this app created in the user's Drive (drive.file sees only those). */
async function ensureFolder(token) {
  const q = new URL(`${DRIVE_API}/files`);
  q.searchParams.set('q', `name='${FOLDER_NAME}' and mimeType='${FOLDER_MIME}' and trashed=false`);
  q.searchParams.set('fields', 'files(id)');
  q.searchParams.set('spaces', 'drive');
  const { files = [] } = await get(token, q.toString());
  if (files[0]) return files[0].id;
  return (await send(token, 'POST', `${DRIVE_API}/files?fields=id`, { name: FOLDER_NAME, mimeType: FOLDER_MIME })).id;
}

/**
 * Write an artifact's HTML to the user's Drive: a new file in the Foundry
 * folder, or a new revision of the one saved before (same id, so its
 * sharing is kept). That file is what Google sharing applies to.
 */
async function saveHtmlToDrive(token, { fileId = null, name, html }) {
  const fields = 'id,webViewLink';
  if (fileId) {
    try {
      await send(token, 'PATCH', `${DRIVE_API}/files/${fileId}?fields=id`, { name });
      return await send(token, 'PATCH', `${DRIVE_UPLOAD_API}/files/${fileId}?uploadType=media&fields=${fields}`,
        html, 'text/html; charset=utf-8');
    } catch (e) {
      if (e.status !== 404) throw e; // deleted from Drive: make a new one
    }
  }
  const folder = await ensureFolder(token);
  const boundary = `foundry-${Date.now().toString(36)}`;
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
    + JSON.stringify({ name, mimeType: 'text/html', parents: [folder] })
    + `\r\n--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n--${boundary}--`;
  return send(token, 'POST', `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=${fields}`,
    body, `multipart/related; boundary=${boundary}`);
}

/** Which of these files Google lets this user see, as {id: true|false}. */
async function canSee(token, ids) {
  const out = {};
  await Promise.all(ids.map(async (id) => {
    try {
      await get(token, `${DRIVE_API}/files/${encodeURIComponent(id)}?fields=id&supportsAllDrives=true`);
      out[id] = true;
    } catch (e) {
      if (e.status === 404 || e.status === 403) out[id] = false;
      else throw e;
    }
  }));
  return out;
}

module.exports = {
  saveHtmlToDrive, canSee, readScript, projectAsFile, scriptIdFrom, inspect,
  discoverProjects, searchDrive, listFolder, readAnyFile, findForms, readDoc, readSheet, readSheetData, readSlides, fileId,
  classify, pickWebApp, GoogleError, SCRIPT_API,
};
