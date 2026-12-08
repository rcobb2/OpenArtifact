---
name: colgate-app-builder
description: Build and publish Colgate University line-of-business web apps. Use whenever a Colgate user asks for a tool, dashboard, form, tracker, or internal app that touches campus data — Google Sheets, Drive, Docs, Gmail, or Calendar — or asks to deploy, publish, or share an app with colleagues. Produces a React/TypeScript single-page app targeted at Google Apps Script, with institutional sign-in enforced, and registers it in the Colgate App Foundry gallery.
---

# Colgate App Builder

Builds internal Colgate apps that run on a campus-sanctioned runtime, under the requesting
user's own identity, with every permission they request written down.

The gallery at <https://foundry.colgate.edu> is the campus index of what has been built. The
`colgate-foundry` MCP connector deploys and registers apps there.

## 0. Check what already exists

Before building anything, call `list_my_foundry_apps` with `include_shared: true`. It returns
the apps this user can see in the Foundry, and nothing else: their own (`mine: true`) and the ones
others have shared with them through Google. Each has a Foundry `address`
(`https://<name>.foundry.colgate.edu`), and HTML apps have a `studio_url`.

- **They already have one that fits.** Say so, with its address, and ask whether to revise it.
  If they do, build the new version here and publish with `replaces: "<id>"`, so the gallery
  keeps one card for it. Their own `studio_url` opens it in the Foundry Studio instead, if they
  would rather change it there.
- **Someone shared one that fits.** Point them at its address first; it may already do the job.
  To adapt it, give them its `studio_url`. That makes them their own copy in the Studio, and the
  original stays as it is. Don't rebuild someone else's app from scratch here unless they ask.
- **Nothing fits.** Build it (below). Don't list the user's other apps back to them unless asked.

Only mention apps from this list. Never guess at, or describe, apps the tool didn't return.

## 1. Pick the runtime first

Before writing code, decide where the app will run. This is the single decision that shapes
everything after it, so settle it explicitly — and if the request doesn't make it obvious, ask.

| Signal | Runtime |
|---|---|
| Google Sheets, Drive, Docs, Gmail, Google Calendar, Google Forms | **Google Apps Script** |
| No campus data at all — a calculator, a visualiser, a reference tool | **static-preview** (gallery only, no deployment) |

## 2. Build

Apps are React + TypeScript, built with Vite. Keep the UI in `src/`, keep every call to
campus data behind a thin, named service module, and keep the bundle self-contained.

### Design

Every app supports **light and dark mode**, following the viewer's system setting. Define each
color once as a CSS variable, switch them with `prefers-color-scheme`, and use `var(--…)`
everywhere else, including charts and SVG:

```css
:root { color-scheme: light dark;
  --bg: #f7f7f5; --surface: #ffffff; --text: #1d1d1b; --muted: #6b6b66; --border: #e2e0d9;
  --accent: #821019; --accent-text: #821019; --on-accent: #ffffff; }
@media (prefers-color-scheme: dark) { :root {
  --bg: #121110; --surface: #1c1b19; --text: #ecebe8; --muted: #a3a19b; --border: #34322e;
  --accent: #a52a37; --accent-text: #f2a0a7; --on-accent: #ffffff; } }
```

`--accent` (Colgate maroon) fills buttons and highlights, with `--on-accent` text on top.
`--accent-text` is for maroon text and links: plain maroon is unreadable on a dark background,
so dark mode uses a lighter shade. Use the system font stack
(`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`), cards on `var(--surface)` with a
1px `var(--border)` border and 8px radius, and make sure text has enough contrast in both modes.

### Google Apps Script

Bundle the whole UI into a single `index.html` with
[`vite-plugin-singlefile`](https://www.npmjs.com/package/vite-plugin-singlefile) — Apps Script
serves one HTML file, not an asset directory.

```
index.html        # the built single-file bundle (HtmlService template)
Code.gs           # server-side entry points; native Workspace services
appsscript.json   # manifest, including explicit oauthScopes
```

- `Code.gs` holds `doGet()` returning `HtmlService.createHtmlOutputFromFile('index')`, plus the
  functions the UI calls via `google.script.run`.
- Keep `.setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)` on that output, as the
  template does. The Foundry gallery is where people open their apps, and it shows them inline;
  without it they only work in a new tab.
- Use the native services — `SpreadsheetApp`, `DriveApp`, `GmailApp`, `CalendarApp`. Do not
  hand-roll REST calls against Google APIs from inside Apps Script; the native services are
  already authorized as the user.
- Read-only Sheets access needs the **Sheets advanced service**, not `SpreadsheetApp`:
  `SpreadsheetApp.openById` / `openByUrl` demand the read-write `spreadsheets` scope even to
  read. Enable the service under `dependencies.enabledAdvancedServices` (as the template does)
  and call `Sheets.Spreadsheets.Values.get` with `spreadsheets.readonly`.
- `Session.getActiveUser().getEmail()` needs `userinfo.email` in `oauthScopes`.
- `appsscript.json` must set:

  ```json
  {
    "timeZone": "America/New_York",
    "exceptionLogging": "STACKDRIVER",
    "runtimeVersion": "V8",
    "oauthScopes": ["https://www.googleapis.com/auth/spreadsheets"],
    "webapp": { "access": "DOMAIN", "executeAs": "USER_ACCESSING" }
  }
  ```

  `"access": "DOMAIN"` keeps the app inside colgate.edu. `"executeAs": "USER_ACCESSING"` means
  it runs with the viewer's own permissions, so it can never show someone data they aren't
  entitled to. **Never** use `executeAs: "USER_DEPLOYING"` for a campus app — it would run every
  viewer's request with the deployer's access.

Start from `../../templates/apps-script/`, relative to the directory containing this `SKILL.md`.

## 3. Security guardrails

These are not stylistic preferences. An app that breaks one of them should not be published.

- **No hardcoded secrets.** No API keys, tokens, connection strings, or passwords in source — not
  even placeholder-looking ones. Apps Script uses `PropertiesService`. If a design seems to need a secret in the client, the design is wrong.
- **No arbitrary third-party scripts.** External `<script>` and `<link>` may only load from
  `cdnjs.cloudflare.com`, `cdn.jsdelivr.net/npm/`, or `unpkg.com`, pinned to an exact version.
  Prefer bundling the dependency outright.
- **Least privilege.** Request the narrowest scope that works — `drive.file` over `drive`,
  `spreadsheets.readonly` over `spreadsheets`. If you find yourself requesting broad scopes to
  save effort, narrow them instead.
- **No PII to third parties.** Campus data stays within the tenant. No analytics, no error
  reporting to outside services, no fonts or assets fetched from a host that would see a user id.
- **Say what it touches.** Every scope goes in the manifest below — that is what the gallery card
  shows reviewers.

## 4. Produce a scopes manifest

Before publishing, list every Workspace permission the app requests, with a plain-English reason
for each. This is what a reviewer reads to decide whether the app is reasonable.

```
https://www.googleapis.com/auth/spreadsheets   — read and write the roster sheet
https://www.googleapis.com/auth/drive.file     — create the exported PDF in the user's Drive
```

If a scope has no one-line justification, remove the scope.

## 5. Publish

Once the bundle compiles cleanly and the guardrails are satisfied, call the MCP tool:

In OpenCode, find the tool in the `colgate-foundry` Code Mode namespace and use
the signature returned by tool search. The same namespace exposes `list_my_foundry_apps`.

```
publish_to_colgate_foundry({
  title:       "Course Roster Sync",
  description: "Pulls the Banner roster into a Sheet and flags enrollment changes.",
  runtime:     "apps-script",
  scopes:      ["https://www.googleapis.com/auth/spreadsheets", "..."],
  files: {
    "index.html":      "<the built single-file bundle>",
    "Code.gs":         "...",
    "appsscript.json": "..."
  }
})
```

- `runtime` is `apps-script` or `static-preview`.
- `files` keys are the deployed filenames.
- The tool returns a `launch_url` for Apps Script deployments and a gallery link for all of them.

To revise one of the user's apps (from step 0, or one published earlier in this conversation),
call `list_my_foundry_apps` to find its id and pass `replaces: "<id>"`. Otherwise the gallery
accumulates duplicates. `replaces` only accepts the user's own apps.

**First time publishing to Apps Script?** The user must turn on *Google Apps Script API* at
<https://script.google.com/home/usersettings> once, and link their Google account at
<https://foundry.colgate.edu/link/google>. If the tool reports either is missing, relay the link
and stop — don't retry.

## 6. Hand it over

One short paragraph: what it does, where it runs, what it can touch, and the launch link.

> **Course Roster Sync** is live on Apps Script, running as whoever opens it, restricted to
> colgate.edu. It reads and writes the roster Sheet and can create files in your Drive.
> Launch: `https://script.google.com/a/macros/colgate.edu/s/…/exec` ·
> Gallery: `https://foundry.colgate.edu`

When sharing a link, use the Foundry address the tool returned (`gallery_url`, or an app's
`address`) rather than a raw `script.google.com` URL. Revising with `replaces` keeps the app's
`<name>.foundry.colgate.edu` address.

If deployment failed, say so in that same paragraph. Never describe an app as deployed unless
the tool reported `deployed`.
