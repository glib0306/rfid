// Builds userguide.pdf in the project root from docs/userguide/source.html.
//   node docs/userguide/build.cjs
// Needs Microsoft Edge (or Chrome: set BROWSER) and Python 3 with pypdf and PyMuPDF (set PYTHON).
// Steps: expand the source (contents list, permission matrix from rbac.ts), print it with the
// browser, read where each contents link lands, print again with the page numbers filled in,
// then put the cover in front and set the document properties.
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const DIR = __dirname;
const ROOT = path.resolve(DIR, '../..');
const OUT = path.join(ROOT, 'userguide.pdf');
const BROWSER = process.env.BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PYTHON = process.env.PYTHON || 'python';
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'userguide-'));
const PORT = 9341;
const VERSION = '1.0';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Permission matrix from the server's own role definitions, so the guide matches the code. */
function permissionMatrix() {
  const src = fs.readFileSync(path.join(ROOT, 'server/src/services/rbac.ts'), 'utf8');
  const permBlock = src.slice(src.indexOf('PERMISSIONS'), src.indexOf('const ALL_STAFF'));
  const perms = [];
  permBlock.replace(/'([a-z_.]+)':\s*'([^']+)'/g, (m, code, desc) => { perms.push({ code, desc }); return m; });
  const allStaff = perms.map((p) => p.code).filter((c) => c !== 'parent.portal');
  const rolesBlock = src.slice(src.indexOf('export const ROLES'), src.indexOf('export const PRIVILEGED_ROLES'));
  const roles = [];
  rolesBlock.replace(/(\w+): \{ name: '([^']+)', perms: (ALL_STAFF\.filter\(\(p\) => p !== '([a-z_.]+)'\)|ALL_STAFF|\[([^\]]*)\]) \}/g,
    (m, code, name, expr, excluded, list) => {
      let p;
      if (expr === 'ALL_STAFF') p = allStaff;
      else if (excluded) p = allStaff.filter((c) => c !== excluded);
      else p = list.split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean);
      roles.push({ code, name, perms: new Set(p) });
      return m;
    });
  if (perms.length < 20 || roles.length !== 13) throw new Error(`rbac.ts not understood: ${perms.length} permissions, ${roles.length} roles`);
  let h = '<table class="perm"><thead><tr><th style="text-align:left;vertical-align:bottom">Permission</th>';
  for (const r of roles) h += `<th><span>${esc(r.name)}</span></th>`;
  h += '</tr></thead><tbody>';
  for (const p of perms) {
    h += `<tr><td class="p">${esc(p.desc)}</td>`;
    for (const r of roles) h += r.perms.has(p.code) ? '<td class="y">&#10003;</td>' : '<td></td>';
    h += '</tr>';
  }
  return h + '</tbody></table>';
}

/** Contents list from chapter (h1.chapter) and section (h2) headings. */
function contents(html, pages) {
  const re = /<h1 class="chapter( appendix)?" id="([^"]+)"><span class="num">([^<]+)<\/span>(.*?)<\/h1>|<h2 id="([^"]+)">(.*?)<\/h2>/g;
  let m; let out = '<ol>'; let open = false; let i = 0; const entries = [];
  const plain = (t) => t.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#8211;/g, '–');
  const pg = () => { const n = pages ? pages[i] : "00"; i++; return `<span class="dots"></span><span class="pg">${n}</span>`; };
  while ((m = re.exec(html))) {
    if (m[2]) {
      if (open) out += '</ol></li>';
      const label = m[1] ? `Appendix ${m[3]}` : m[3];
      entries.push({ level: 1, title: (m[1] ? `${label} – ` : `${m[3]} `) + plain(m[4]), page: pages ? pages[i] : 0 });
      out += `<li><a href="#${m[2]}"><span class="t"><span class="n">${m[1] ? '' : m[3]}</span>${m[1] ? label + ' &#8211; ' : ''}${m[4]}</span>${pg()}</a><ol>`;
      open = true;
    } else {
      entries.push({ level: 2, title: plain(m[6]), page: pages ? pages[i] : 0 });
      out += `<li><a href="#${m[5]}"><span class="t">${m[6]}</span>${pg()}</a></li>`;
    }
  }
  if (open) out += '</ol></li>';
  return { html: out + '</ol>', count: i, entries };
}

function expand(pages) {
  let html = fs.readFileSync(path.join(DIR, 'source.html'), 'utf8');
  const toc = contents(html, pages);
  html = html.replace('<nav id="toc"><!-- filled in by build.cjs --></nav>', `<nav id="toc">${toc.html}</nav>`);
  html = html.replace('<div id="perm-matrix"><!-- filled in by build.cjs from server/src/services/rbac.ts --></div>', permissionMatrix());
  html = html.replace('href="guide.css"', `href="${pathToUrl(path.join(DIR, 'guide.css'))}"`);
  html = html.replace(/src="img\//g, `src="${pathToUrl(path.join(DIR, 'img'))}/`);
  const file = path.join(WORK, 'guide.html');
  fs.writeFileSync(file, html);
  return { file, count: toc.count, entries: toc.entries };
}

function pathToUrl(p) { return 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20'); }

const footer = `<div style="width:100%;font-family:'Segoe UI',Arial,sans-serif;font-size:7.5pt;color:#5b6875;padding:0 18mm;display:flex;justify-content:space-between">
  <span>SmartCampus RFID &#183; User Guide &#183; Version ${VERSION}</span>
  <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;

async function withBrowser(fn) {
  const profile = fs.mkdtempSync(path.join(WORK, 'profile-'));
  const browser = spawn(BROWSER, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--disable-extensions', '--allow-file-access-from-files', 'about:blank'], { stdio: 'ignore' });
  try {
    let targets;
    for (let i = 0; i < 240 && !targets; i++) {
      try { targets = await getJson(`http://127.0.0.1:${PORT}/json`); } catch (e) { await sleep(500); }
    }
    if (!targets) throw new Error('The browser did not start');
    const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl, { maxPayload: 1024 * 1024 * 1024 });
    await new Promise((r) => ws.on('open', r));
    let id = 0; const pending = new Map(); const events = [];
    ws.on('message', (m) => {
      const msg = JSON.parse(m);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } else if (msg.method) events.push(msg.method);
    });
    const send = (method, params) => new Promise((resolve, reject) => {
      const i = ++id; pending.set(i, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id: i, method, params: params || {} }));
    });
    await send('Page.enable'); await send('Runtime.enable');
    const print = async (file, pdfPath, opts) => {
      events.length = 0;
      await send('Page.navigate', { url: pathToUrl(file) });
      for (let i = 0; i < 120 && !events.includes('Page.loadEventFired'); i++) await sleep(250);
      // Wait until every image has decoded, so none prints blank.
      for (let i = 0; i < 120; i++) {
        const r = await send('Runtime.evaluate', { expression: '[...document.images].every(i => i.complete && i.naturalWidth > 0)', returnByValue: true });
        if (r.result.value) break;
        await sleep(250);
      }
      const broken = await send('Runtime.evaluate', { expression: '[...document.images].filter(i => !i.naturalWidth).map(i => i.src)', returnByValue: true });
      if (broken.result.value.length) throw new Error('Images not loaded: ' + broken.result.value.join(', '));
      const r = await send('Page.printToPDF', Object.assign({ paperWidth: 8.27, paperHeight: 11.69, printBackground: true, preferCSSPageSize: true }, opts));
      fs.writeFileSync(pdfPath, Buffer.from(r.data, 'base64'));
    };
    const result = await fn(print);
    ws.close();
    return result;
  } finally {
    browser.kill();
  }
}

function getJson(u) {
  return new Promise((res, rej) => http.get(u, (r) => { let s = ''; r.on('data', (d) => { s += d; }); r.on('end', () => { try { res(JSON.parse(s)); } catch (e) { rej(e); } }); }).on('error', rej));
}

const py = (...args) => execFileSync(PYTHON, [path.join(DIR, 'pdftool.py')].concat(args), { encoding: 'utf8' }).trim();

(async () => {
  await withBrowser(async (print) => {
    const bodyOpts = { displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: footer, generateTaggedPDF: true };
    const draft = path.join(WORK, 'draft.pdf');
    const first = expand(null);
    await print(first.file, draft, bodyOpts);
    let pages = JSON.parse(py('links', draft));
    if (pages.length !== first.count) throw new Error(`Expected ${first.count} contents links, found ${pages.length}`);

    // Filling in numbers can change the contents length only if it wraps differently; check once more.
    const body = path.join(WORK, 'body.pdf');
    let final;
    for (let pass = 0; pass < 3; pass++) {
      final = expand(pages);
      await print(final.file, body, bodyOpts);
      const again = JSON.parse(py('links', body));
      if (JSON.stringify(again) === JSON.stringify(pages)) break;
      pages = again;
    }
    const cover = path.join(WORK, 'cover.pdf');
    await print(path.join(DIR, 'cover.html'), cover, { displayHeaderFooter: false, preferCSSPageSize: true });
    // Bookmarks: the front matter, then every chapter and section, at body page numbers.
    const outline = [{ level: 1, title: 'About this guide', page: 1 }, { level: 1, title: 'Contents', page: 2 }].concat(final.entries);
    const outlineFile = path.join(WORK, 'outline.json');
    fs.writeFileSync(outlineFile, JSON.stringify(outline));
    console.log(py('merge', cover, body, OUT, VERSION, outlineFile));
  });
  fs.rmSync ? fs.rmSync(WORK, { recursive: true, force: true }) : fs.rmdirSync(WORK, { recursive: true });
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
