'use strict';
/**
 * Foundry Studio: describe an app, watch it appear, save it to the gallery.
 *
 * Each build is a project owned by one person: a chat with the model and a
 * list of versions, each a complete single-file HTML artifact. The model is
 * any OpenAI-compatible chat endpoint (Vertex AI, Azure, a campus vLLM, a
 * local LM Studio), set by STUDIO_MODEL_URL and STUDIO_MODEL, so the provider
 * is a deployment choice rather than a code change.
 *
 * The browser reaches this through Caddy's forward_auth, so X-Forwarded-Email
 * is a verified identity. Saving goes through the gallery's internal import,
 * as the owner, after the same checks the Foundry applies everywhere.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MODEL_URL = (process.env.STUDIO_MODEL_URL || '').replace(/\/$/, '');
const MODEL = process.env.STUDIO_MODEL || '';
const MODEL_KEY = process.env.STUDIO_MODEL_KEY || '';
const DAILY_LIMIT = parseInt(process.env.STUDIO_DAILY_LIMIT || '200', 10);
const DATA_DIR = path.join(process.env.TOKEN_DATA_DIR || '/data', 'studio');
const MAX_TOKENS = parseInt(process.env.STUDIO_MAX_TOKENS || '16000', 10);

/** External scripts and styles may come only from these, pinned to a version. */
const ALLOWED_CDN = [/^https:\/\/cdnjs\.cloudflare\.com\//, /^https:\/\/cdn\.jsdelivr\.net\/npm\//, /^https:\/\/unpkg\.com\//];

const SYSTEM_PROMPT = `You are Foundry Studio, Colgate University's app builder. Staff describe something
they want, often a nicer way to see or work with information, and you build it as ONE
self-contained HTML file that runs in a sandboxed frame.

How to reply:
- First, one or two plain sentences saying what you built or changed. No headings, no lists
  of features, no talk about code.
- Then the COMPLETE file, every time, in a single block that starts with \`\`\`html and ends
  with \`\`\`. Never send a partial file or a diff. Only one code block per reply.
- If the request is unclear, ask one short question instead, with no code block.

Design (Colgate):
- Clean, friendly, generous spacing. System font stack:
  system-ui, -apple-system, "Segoe UI", Roboto, sans-serif.
- Colors: Colgate maroon #821019 for primary actions and accents, #1d1d1b text, #6b6b66
  secondary text, #f7f7f5 page background, white cards with a 1px #e2e0d9 border and 8px radius.
- Responsive: works on a phone and a laptop. Accessible: labels on inputs, real buttons,
  enough contrast.
- Put all CSS in a <style> tag and all JavaScript in a <script> tag in the same file.

Rules (these are checked; a file that breaks one cannot be saved):
- No external scripts or styles except from cdnjs.cloudflare.com, cdn.jsdelivr.net/npm/ or
  unpkg.com, always pinned to an exact version. Prefer plain JavaScript and inline SVG.
- No API keys, tokens or passwords, not even placeholders.
- No analytics, tracking, or calls to outside services. No web fonts from outside hosts.
- The frame has no access to the network's logins, cookies or storage. If the app needs data,
  embed sample data in the file and say so. Downloads (Blob URLs with <a download>), forms,
  alerts and opening new tabs all work.`;

// ------------------------------------------------------------------ storage
const safeId = (id) => /^[a-f0-9]{16}$/.test(id);
const projectPath = (id) => path.join(DATA_DIR, `${id}.json`);

function load(id) {
  if (!safeId(id)) return null;
  try { return JSON.parse(fs.readFileSync(projectPath(id), 'utf8')); } catch { return null; }
}

function save(project) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${projectPath(project.id)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(project), { mode: 0o600 });
  fs.renameSync(tmp, projectPath(project.id));
}

function listFor(email) {
  let names = [];
  try { names = fs.readdirSync(DATA_DIR).filter((n) => /^[a-f0-9]{16}\.json$/.test(n)); } catch { return []; }
  return names
    .map((n) => load(n.slice(0, 16)))
    .filter((p) => p && p.owner === email)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .map(summary);
}

const summary = (p) => ({
  id: p.id, title: p.title, updated_at: p.updated_at, versions: p.versions.length,
  gallery_id: p.gallery_id || null,
});

// --------------------------------------------------------------- daily cap
const usage = new Map(); // `${email}|${yyyy-mm-dd}` -> count
function takeTurn(email) {
  const key = `${email}|${new Date().toISOString().slice(0, 10)}`;
  const n = (usage.get(key) || 0) + 1;
  if (n > DAILY_LIMIT) return false;
  usage.set(key, n);
  return true;
}

// ------------------------------------------------------------------- checks
/**
 * What the Foundry checks on every artifact before it is saved. Errors block
 * saving; the preview still shows the file so the person can ask for a fix.
 */
function checkArtifact(html) {
  const errors = [];
  const refs = [...html.matchAll(/<(script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)];
  for (const [, tag, url] of refs) {
    if (!/^(https?:)?\/\//i.test(url)) continue; // inline data: URIs and relative refs load nothing outside
    if (url.startsWith('//')) { errors.push(`${url} has no scheme; use https://.`); continue; }
    if (!ALLOWED_CDN.some((re) => re.test(url))) {
      errors.push(`Loads ${tag} from ${new URL(url).host}, which is not an allowed source.`);
    } else if (!/@\d|\/\d+\.\d+(\.\d+)?\//.test(url)) {
      errors.push(`${url} is not pinned to an exact version.`);
    }
  }
  const SECRETS = [
    [/AIza[0-9A-Za-z_-]{35}/, 'a Google API key'],
    [/sk-[A-Za-z0-9]{20,}/, 'an API secret key'],
    [/ghp_[A-Za-z0-9]{30,}/, 'a GitHub token'],
    [/AKIA[0-9A-Z]{16}/, 'an AWS access key'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
    [/GOCSPX-[A-Za-z0-9_-]{20,}/, 'a Google OAuth client secret'],
  ];
  for (const [re, what] of SECRETS) if (re.test(html)) errors.push(`Contains what looks like ${what}.`);
  return { ok: errors.length === 0, errors };
}

// -------------------------------------------------------------------- model
/** The reply's prose and its single ```html block, if it has one. */
function parseReply(text) {
  const m = text.match(/```html[^\n]*\n([\s\S]*?)```/i);
  if (!m) {
    const open = /```html/i.test(text);
    return { message: text.trim(), html: null, truncated: open };
  }
  const message = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
  return { message, html: m[1].trim(), truncated: false };
}

/** Title from the artifact's <title>, else the first prompt. */
function titleFrom(html, fallback) {
  const t = html && html.match(/<title>([^<]{1,120})<\/title>/i);
  return (t ? t[1] : fallback).trim().slice(0, 120) || 'Untitled';
}

/**
 * The conversation sent to the model. Earlier turns go in as prose only and
 * the current file is attached to the newest request, so the context does not
 * grow with every version.
 */
function buildMessages(project, prompt) {
  const msgs = [{ role: 'system', content: SYSTEM_PROMPT }];
  for (const m of project.messages.slice(-12)) msgs.push({ role: m.role, content: m.content });
  const current = project.versions.at(-1);
  msgs.push({
    role: 'user',
    content: current
      ? `${prompt}\n\nThe current file:\n\`\`\`html\n${current.html}\n\`\`\``
      : prompt,
  });
  return msgs;
}

/** Stream the model's reply, calling onDelta for each piece of text. */
async function streamModel(messages, onDelta, signal) {
  const resp = await fetch(`${MODEL_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(MODEL_KEY ? { Authorization: `Bearer ${MODEL_KEY}` } : {}),
    },
    body: JSON.stringify({ model: MODEL, messages, stream: true, temperature: 0.4, max_tokens: MAX_TOKENS }),
    signal,
  });
  if (!resp.ok || !resp.body) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`Model request failed: HTTP ${resp.status} ${detail.slice(0, 300)}`);
  }
  let text = '';
  let buf = '';
  const decoder = new TextDecoder();
  for await (const chunk of resp.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return text;
      try {
        const piece = JSON.parse(data).choices?.[0]?.delta?.content || '';
        if (piece) { text += piece; onDelta(piece); }
      } catch { /* keep-alive or partial line */ }
    }
  }
  return text;
}

// ---------------------------------------------------------------------- HTTP
/**
 * Routes, all under /studio:
 *   GET  /studio                         the Studio page
 *   GET  /studio/api/projects            this person's builds
 *   POST /studio/api/projects            { prompt } -> new build
 *   GET  /studio/api/projects/:id        a build, with versions
 *   POST /studio/api/projects/:id/turns  { prompt } -> streamed reply (SSE)
 *   POST /studio/api/projects/:id/save   { version } -> gallery card
 */
function createStudio({ json, readBody, gallery, studioPage }) {
  const configured = Boolean(MODEL_URL && MODEL);

  return async function handleStudio(req, res, url, p) {
    const email = String(req.headers['x-forwarded-email'] || '').trim().toLowerCase();
    if (!email) return json(res, 401, { error: 'Not signed in' });

    if (p === '/studio' || p === '/studio/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(studioPage());
    }

    // Writes come only from the Studio page itself.
    if (req.method === 'POST' && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
      return json(res, 403, { error: 'Cross-site request refused' });
    }

    if (p === '/studio/api/projects' && req.method === 'GET') {
      return json(res, 200, { configured, model: MODEL || null, projects: listFor(email) });
    }

    if (p === '/studio/api/projects' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return json(res, 400, { error: 'Describe what you want to build.' });
      const now = new Date().toISOString();
      const project = {
        id: crypto.randomBytes(8).toString('hex'), owner: email,
        title: prompt.slice(0, 80), created_at: now, updated_at: now,
        messages: [], versions: [], gallery_id: null,
      };
      save(project);
      return json(res, 201, { ...summary(project), pending_prompt: prompt });
    }

    const m = p.match(/^\/studio\/api\/projects\/([a-f0-9]{16})(\/turns|\/save)?$/);
    if (!m) return json(res, 404, { error: 'Not found' });
    const project = load(m[1]);
    // Someone else's id looks exactly like a missing one.
    if (!project || project.owner !== email) return json(res, 404, { error: 'Not found' });

    if (!m[2] && req.method === 'GET') {
      return json(res, 200, {
        ...summary(project), messages: project.messages,
        versions: project.versions.map((v) => ({ ...v, check: checkArtifact(v.html) })),
      });
    }

    if (m[2] === '/turns' && req.method === 'POST') {
      if (!configured) {
        return json(res, 503, { error: 'The Studio has no model configured (STUDIO_MODEL_URL, STUDIO_MODEL).' });
      }
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return json(res, 400, { error: 'Say what to build or change.' });
      if (!takeTurn(email)) {
        return json(res, 429, { error: `You've reached today's limit of ${DAILY_LIMIT} requests. It resets at midnight UTC.` });
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const abort = new AbortController();
      req.on('close', () => { if (!res.writableEnded) abort.abort(); });

      const started = Date.now();
      let text;
      try {
        text = await streamModel(buildMessages(project, prompt), (d) => send('delta', { text: d }), abort.signal);
      } catch (e) {
        if (!abort.signal.aborted) send('error', { error: e.message });
        return res.end();
      }

      const reply = parseReply(text);
      project.messages.push({ role: 'user', content: prompt });
      project.messages.push({ role: 'assistant', content: reply.message || '(updated the app)' });
      let version = null;
      if (reply.html) {
        version = { n: project.versions.length + 1, html: reply.html, prompt, created_at: new Date().toISOString() };
        project.versions.push(version);
        if (project.versions.length === 1) project.title = titleFrom(reply.html, project.title);
      }
      project.updated_at = new Date().toISOString();
      save(project);
      console.log(`studio turn ${email} project=${project.id} ms=${Date.now() - started} chars=${text.length} version=${version?.n ?? '-'}`);
      send('done', {
        message: reply.message,
        truncated: reply.truncated,
        title: project.title,
        version: version && { ...version, check: checkArtifact(version.html) },
      });
      return res.end();
    }

    if (m[2] === '/save' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      const v = project.versions.find((x) => x.n === Number(body.version)) || project.versions.at(-1);
      if (!v) return json(res, 400, { error: 'Nothing to save yet.' });
      const check = checkArtifact(v.html);
      if (!check.ok) return json(res, 422, { error: 'This version breaks a Foundry rule.', errors: check.errors });
      if (project.gallery_id) await gallery.remove(project.gallery_id);
      const card = await gallery.publish({
        ownerEmail: email, title: String(body.title || project.title).slice(0, 120),
        description: String(body.description || ''), runtime: 'static-preview',
        scopes: [], launchUrl: '', bundle: v.html, externalId: `studio:${project.id}`,
        deployStatus: 'none', tags: ['studio'],
      });
      project.gallery_id = card.id;
      project.updated_at = new Date().toISOString();
      save(project);
      return json(res, 200, { gallery_id: card.id, version: v.n });
    }

    return json(res, 405, { error: 'Method not allowed' });
  };
}

module.exports = { createStudio, checkArtifact, parseReply, buildMessages, SYSTEM_PROMPT };
