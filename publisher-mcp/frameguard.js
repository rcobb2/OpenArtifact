'use strict';
/**
 * Apps Script lets an app be framed by every site (XFrameOptionsMode.ALLOWALL)
 * or by none; there is no allowlist and no way to send frame-ancestors. So an
 * app the Foundry shows inline checks for itself who framed it.
 *
 * The page starts hidden. It shows itself when every frame above it is
 * Google's own (opened directly) or the Foundry; otherwise it stays hidden
 * under a short notice, so another site can't put it in front of a signed-in
 * viewer and steer their clicks.
 *
 * Chrome, Edge and Safari report the framing origins (location.ancestorOrigins).
 * Firefox doesn't, so there the page shows only when it is no deeper than
 * Apps Script's own two frames, i.e. opened directly.
 */

const MARKER = 'foundry-frame-guard';
const FOUNDRY_ORIGIN = `${process.env.PUBLIC_SCHEME || 'https'}://${process.env.FOUNDRY_HOST || 'localhost'}`;

function frameGuard(origin = FOUNDRY_ORIGIN) {
  return `<style id="${MARKER}">html{visibility:hidden!important}</style><script>(function () {
  var ALLOW = ${JSON.stringify([origin])};
  var GOOGLE = /^https:\\/\\/(script\\.google\\.com|[a-z0-9-]+-script\\.googleusercontent\\.com)$/;
  var ok, ao = location.ancestorOrigins;
  if (ao) {
    ok = true;
    for (var i = 0; i < ao.length; i++) if (!GOOGLE.test(ao[i]) && ALLOW.indexOf(ao[i]) < 0) ok = false;
  } else {
    try { ok = window.parent.parent === window.top; } catch (e) { ok = false; }
  }
  if (ok) { var s = document.getElementById(${JSON.stringify(MARKER)}); if (s) s.parentNode.removeChild(s); return; }
  function notice() {
    var d = document.createElement('div');
    d.setAttribute('style', 'visibility:visible;position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;'
      + 'justify-content:center;padding:24px;background:#fff;color:#222;font:15px/1.5 Arial,sans-serif;text-align:center');
    d.textContent = 'This Colgate app can only be shown in the Colgate App Foundry, or opened on its own.';
    document.body.appendChild(d);
  }
  if (document.body) notice(); else document.addEventListener('DOMContentLoaded', notice);
})();</script>`;
}

/** The guard as the first thing in a page (after its doctype, so it stays in standards mode). */
function insertGuard(html, origin = FOUNDRY_ORIGIN) {
  const m = /^\s*<!doctype[^>]*>/i.exec(html);
  return m ? html.slice(0, m[0].length) + frameGuard(origin) + html.slice(m[0].length) : frameGuard(origin) + html;
}

module.exports = { MARKER, FOUNDRY_ORIGIN, frameGuard, insertGuard };
