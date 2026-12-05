#!/usr/bin/env node
'use strict';
/**
 * End-to-end test for the Foundry worker.
 *
 * Starts the real server.js (and so the real Chromium and poppler) and drives
 * it over HTTP. Office fixtures are built here with a tiny zip writer, so no
 * binary files are checked in.
 *
 *   node test.js
 */

const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');

const { isInternalUrl } = require('./server.js');

const TOKEN = 'test';

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `\n      ${detail}` : ''}`); }
};

// ------------------------------------------------------------- zip writer

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** files: [{ name, data, declared? }]. `declared` lies about the uncompressed size. */
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const raw = Buffer.from(f.data);
    const comp = zlib.deflateRawSync(raw);
    const usize = f.declared ?? raw.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(raw), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(usize, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(raw), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(usize, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

// ------------------------------------------------------------- fixtures

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const para = (text, extra = '') => `<w:p>${extra}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const cell = (t) => `<w:tc>${para(t)}</w:tc>`;

const DOCX = makeZip([{
  name: 'word/document.xml',
  data: `<?xml version="1.0"?><w:document ${W}><w:body>
    ${para('Annual Report', '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>')}
    ${para('Plain &amp; simple text.')}
    ${para('First item', '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>')}
    <w:tbl><w:tr>${cell('a')}${cell('b')}</w:tr><w:tr>${cell('c')}${cell('d')}</w:tr></w:tbl>
  </w:body></w:document>`,
}]);

const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const XLSX = makeZip([
  { name: 'xl/workbook.xml', data: `<workbook ${S} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Fruit" sheetId="1" r:id="rId1"/><sheet name="Empty &amp; More" sheetId="2" r:id="rId2"/></sheets></workbook>` },
  { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml" Type="x"/></Relationships>' },
  { name: 'xl/sharedStrings.xml', data: `<sst ${S}><si><t>Name</t></si><si><r><t>Qty</t></r><r><t> (kg)</t></r></si><si><t>apples</t></si></sst>` },
  { name: 'xl/worksheets/sheet1.xml', data: `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>3</v></c><c r="D2" t="inlineStr"><is><t>far</t></is></c></row></sheetData></worksheet>` },
  { name: 'xl/worksheets/sheet2.xml', data: `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="b"><v>1</v></c></row></sheetData></worksheet>` },
]);

const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const slide = (t) => `<p:sld ${A}><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
const PPTX = makeZip([
  { name: 'ppt/slides/slide2.xml', data: slide('Second slide') },
  { name: 'ppt/slides/slide1.xml', data: slide('First slide') },
  { name: 'ppt/slides/_rels/slide1.xml.rels', data: '<Relationships><Relationship Id="rId1" Target="../notesSlides/notesSlide1.xml" Type="x"/></Relationships>' },
  { name: 'ppt/notesSlides/notesSlide1.xml', data: `<p:notes ${A}><a:p><a:r><a:t>Say hello</a:t></a:r></a:p><a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:notes>` },
]);

// ------------------------------------------------------------- server

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

let base = '';
async function call(route, body, token = TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

const render = (html, extra = {}) => call('/render', { html, wait_ms: 500, ...extra });
const extractFile = (name, mime, buf) => call('/extract', { name, mime, data: Buffer.from(buf).toString('base64') });

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

async function main() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const child = spawn('node', [path.join(__dirname, 'server.js')], {
    env: { ...process.env, WORKER_TOKEN: TOKEN, PORT: String(port) }, stdio: ['ignore', 'inherit', 'inherit'],
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-test-'));
  try {
    let health;
    for (let i = 0; i < 100 && !(health && health.chromium); i++) {
      try { health = await (await fetch(`${base}/health`)).json(); } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 200));
    }

    console.log('\nBasics');
    check('/health ok with chromium up', health && health.ok === true && health.chromium === true, JSON.stringify(health));
    const noAuth = await call('/render', { html: '<p>x</p>' }, '');
    check('/render without token -> 401', noAuth.status === 401 && !!noAuth.body.error);
    const badAuth = await call('/extract', {}, 'nope');
    check('wrong token -> 401', badAuth.status === 401);

    console.log('\nRender');
    const page = `<!doctype html><title>Probe</title><h1>Hello Worker</h1><img src="x.png">
      <script>console.error('boom'); setTimeout(() => { throw new Error('late failure'); }, 50);</script>`;
    const r = await render(page);
    check('render 200', r.status === 200, JSON.stringify(r.body).slice(0, 300));
    const b = r.body;
    check('console has boom', (b.console || []).some((m) => m.level === 'error' && m.text.includes('boom')), JSON.stringify(b.console));
    check('exceptions reported', (b.exceptions || []).some((e) => e.text.includes('late failure') && e.line >= 1), JSON.stringify(b.exceptions));
    check('axe finds image-alt', ((b.axe || {}).violations || []).some((v) => v.id === 'image-alt'), JSON.stringify(b.axe).slice(0, 300));
    check('png magic bytes', b.png && Buffer.from(b.png, 'base64').subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
    check('text has h1', (b.text || '').includes('Hello Worker'), b.text);
    check('title and size', b.title === 'Probe' && b.width === 1280 && b.height === 800);
    check('timing present', b.timing && b.timing.total_ms > 0);

    const dark = await render('<body><script>document.body.textContent = String(matchMedia("(prefers-color-scheme: dark)").matches)</script>', { scheme: 'dark' });
    check('dark scheme emulated', (dark.body.text || '').trim() === 'true', JSON.stringify(dark.body).slice(0, 200));

    const sandbox = await render('<body><script>try { localStorage.setItem("a", "b"); document.body.textContent = "allowed"; } catch (e) { document.body.textContent = e.name + ": " + e.message; }</script>');
    check('sandbox denies localStorage', /SecurityError/.test(sandbox.body.text || '') && /sandbox/i.test(sandbox.body.text), sandbox.body.text);

    const net1 = await render('<body><script>fetch("http://127.0.0.1:1/").catch(() => {})</script>');
    check('failed request reported', (net1.body.failed_requests || []).some((f) => f.url.includes('127.0.0.1:1')), JSON.stringify(net1.body.failed_requests));

    console.log('\nInternal network guard');
    const PNG1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const guarded = await render(`<!doctype html><h1>Guarded</h1>
      <img alt="" src="data:image/png;base64,${PNG1}" onload="document.title = 'data-ok'">
      <img alt="" src="http://10.0.0.1/pic.png">
      <iframe title="inner" src="http://publisher-mcp:8080/frame"></iframe>
      <script>
        for (const u of ['http://127.0.0.1:${port}/health', 'http://publisher-mcp:8080/', 'http://10.0.0.1/', 'http://[::1]/']) fetch(u).catch(() => {});
      </script>`, { wait_ms: 1000 });
    const blocked = (guarded.body.failed_requests || []).filter((f) => f.error === 'blocked: internal address').map((f) => f.url);
    check('page itself still renders', (guarded.body.text || '').includes('Guarded'), JSON.stringify(guarded.body).slice(0, 200));
    check('data: image still loads', guarded.body.title === 'data-ok', guarded.body.title);
    check('loopback port blocked', blocked.includes(`http://127.0.0.1:${port}/health`), JSON.stringify(blocked));
    check('docker service name blocked', blocked.includes('http://publisher-mcp:8080/'), JSON.stringify(blocked));
    check('10.x blocked (fetch and img)', blocked.includes('http://10.0.0.1/') && blocked.includes('http://10.0.0.1/pic.png'), JSON.stringify(blocked));
    check('IPv6 loopback blocked', blocked.includes('http://[::1]/'), JSON.stringify(blocked));
    check('iframe request blocked', blocked.includes('http://publisher-mcp:8080/frame'), JSON.stringify(blocked));
    check('blocked ones not reported twice', (guarded.body.failed_requests || []).filter((f) => f.url === 'http://10.0.0.1/').length === 1);

    const lookup = async (host) => (host === 'sneaky.example' ? [{ address: '93.184.216.34' }, { address: '10.1.2.3' }]
      : host === 'inward.example' ? [{ address: '192.168.1.5' }] : [{ address: '93.184.216.34' }]);
    const verdict = (u) => isInternalUrl(u, '127.0.0.1:9999', new Map(), lookup);
    const mustBlock = ['http://localhost/', 'http://localhost./', 'http://app.localhost/', 'http://127.1.2.3/', 'http://0x7f.1/',
      'http://2130706433/', 'http://10.9.9.9/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.0.1/',
      'http://169.254.169.254/latest', 'http://100.64.0.1/', 'http://100.127.255.255/', 'http://0.0.0.0/', 'http://[::1]/',
      'http://[fc00::1]/', 'http://[fd12:3456::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:10.0.0.1]/',
      'http://host.docker.internal/', 'http://metadata.google.internal/', 'http://printer.local/', 'http://dex:5556/', 'https://openartifact/',
      'ftp://example.com/', 'file:///etc/passwd', 'ws://example.com/', 'http://inward.example/', 'http://sneaky.example/', 'not a url',
      'http://127.0.0.1:9998/'];
    const mustAllow = ['https://cdnjs.cloudflare.com/ajax/libs/x.js', 'http://172.32.0.1/', 'http://100.128.0.1/', 'http://8.8.8.8/',
      'http://[2606:4700::1111]/', 'data:text/plain,hi', 'blob:null/1234', 'http://127.0.0.1:9999/abc'];
    const wrong = [];
    for (const u of mustBlock) if (!(await verdict(u))) wrong.push(`should block ${u}`);
    for (const u of mustAllow) if (await verdict(u)) wrong.push(`should allow ${u}`);
    check('address and hostname rules', wrong.length === 0, wrong.join('; '));

    const bad = await call('/render', {});
    check('render without html -> 400', bad.status === 400);

    console.log('\nExtract: Office');
    const d = await extractFile('r.docx', DOCX_MIME, DOCX);
    check('docx heading', d.status === 200 && d.body.text.includes('# Annual Report'), JSON.stringify(d.body));
    check('docx entity decoded', d.body.text.includes('Plain & simple text.'));
    check('docx list item', d.body.text.includes('- First item'));
    check('docx table', d.body.text.includes('| a | b |') && d.body.text.includes('| c | d |'));

    const x = await extractFile('f.xlsx', XLSX_MIME, XLSX);
    check('xlsx sheet names', x.status === 200 && x.body.sheets.map((s) => s.name).join('|') === 'Fruit|Empty & More', JSON.stringify(x.body));
    check('xlsx rows', x.body.sheets && JSON.stringify(x.body.sheets[0].rows) === JSON.stringify([['Name', 'Qty (kg)'], ['apples', '3', '', 'far']]), JSON.stringify(x.body.sheets && x.body.sheets[0]));
    check('xlsx boolean sheet', x.body.sheets && JSON.stringify(x.body.sheets[1].rows) === '[["TRUE"]]');
    check('xlsx text', x.body.text.includes('## Fruit') && x.body.text.includes('apples,3,,far'));

    const p = await extractFile('s.pptx', PPTX_MIME, PPTX);
    check('pptx slides', p.status === 200 && p.body.slides === 2 && p.body.text.includes('## Slide 2'), JSON.stringify(p.body));
    check('pptx order and notes', p.body.text.indexOf('First slide') < p.body.text.indexOf('Second slide') && p.body.text.includes('Notes: Say hello') && !p.body.text.includes('Notes: 1'));

    console.log('\nExtract: PDF and text');
    const pdfPath = path.join(tmp, 'x.pdf');
    execFileSync('chromium-browser', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--user-data-dir=${path.join(tmp, 'profile')}`, '--no-pdf-header-footer', `--print-to-pdf=${pdfPath}`,
      'data:text/html,<h1>Hello PDF</h1>'], { stdio: 'ignore', timeout: 60_000 });
    const pdf = await extractFile('x.pdf', 'application/pdf', fs.readFileSync(pdfPath));
    check('pdf text and pages', pdf.status === 200 && pdf.body.text.includes('Hello PDF') && pdf.body.pages === 1, JSON.stringify(pdf.body));
    const junkPdf = await extractFile('x.pdf', 'application/pdf', 'not a pdf');
    check('garbage pdf -> 400', junkPdf.status === 400, JSON.stringify(junkPdf.body));

    const html = await extractFile('a.html', 'text/html', '<style>p{}</style><p>One &amp; two</p><script>x()</script>');
    check('html stripped', html.body.text === 'One & two', JSON.stringify(html.body));
    const csv = await extractFile('a.csv', 'text/csv', '﻿a,b\n1,2');
    check('csv bom stripped', csv.body.text === 'a,b\n1,2' && csv.body.format === 'csv');
    const big = await extractFile('a.txt', 'text/plain', 'x'.repeat(250_000));
    check('long text truncated', big.body.truncated === true && big.body.text.length === 200_000);

    console.log('\nExtract: refusals');
    const bomb = makeZip([{ name: 'word/document.xml', data: 'tiny', declared: 0x7fffffff }]);
    const bombRes = await extractFile('b.docx', DOCX_MIME, bomb);
    check('huge declared size -> 400', bombRes.status === 400 && /limit/.test(bombRes.body.error), JSON.stringify(bombRes.body));
    const liar = makeZip([{ name: 'word/document.xml', data: 'x'.repeat(5000), declared: 10 }]);
    const liarRes = await extractFile('b.docx', DOCX_MIME, liar);
    check('understated size -> 400', liarRes.status === 400, JSON.stringify(liarRes.body));
    const junk = await extractFile('j.docx', DOCX_MIME, Buffer.from('this is definitely not a zip file at all'));
    check('garbage as docx -> 400', junk.status === 400 && !!junk.body.error, JSON.stringify(junk.body));
    const missing = await extractFile('j.docx', DOCX_MIME, makeZip([{ name: 'other.xml', data: '<a/>' }]));
    check('docx without document.xml -> 400', missing.status === 400);
    const unknown = await extractFile('a.bin', 'application/x-weird', 'abc');
    check('unknown mime -> 415', unknown.status === 415 && unknown.body.error === "Can't read application/x-weird files yet.", JSON.stringify(unknown.body));

    console.log('\nRecovery');
    const still = await render('<h1>Still alive</h1>');
    check('renders after all that', (still.body.text || '').includes('Still alive'));
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
