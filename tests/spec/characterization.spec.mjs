/**
 * HtmlDeck — characterization spec: locks the editor's current behaviour.
 *
 * Black box: it only acts through real buttons and keys and reads what a user can see — the
 * "download" button, the file on disk, the DOM of the editor and its iframe. It never calls the
 * editor's functions or globals, so it holds whatever the code's internal structure.
 * The one signal the editor exposes for tests: <body data-doc-state data-doc-path data-doc-seq>.
 * Each browser context holds the session key the printed link would give it (sessionKey checks
 * the link itself), so scenarios open the editor at its plain address.
 *
 * Run: `npm run spec` or `node tests/spec/characterization.spec.mjs [--fixtures-only | --real-only]`.
 * Fixtures are copied into a temporary workspace (the system temp folder) and the server runs
 * with `--root` on it. The "real files" part runs on the sample deck `samples/marketing-report.html`
 * (needs the network: the deck loads anime.js from a CDN), or on another workspace:
 *   HTMLDECK_REAL_ROOT=~/vng_work HTMLDECK_REAL_FILES="output/a.html,docs/b.html" npm run spec
 * Python: the PYTHON variable, else the repo's .venv/bin/python if present, else python3.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIX = path.join(ROOT, 'tests/fixtures');
const PY = process.env.PYTHON || (fs.existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3');
// Real documents: the bundled sample deck by default, or another workspace's files.
const REAL_ROOT = process.env.HTMLDECK_REAL_ROOT ? path.resolve(process.env.HTMLDECK_REAL_ROOT.replace(/^~(?=\/)/, os.homedir())) : path.join(ROOT, 'samples');
const REAL_FILES = (process.env.HTMLDECK_REAL_FILES || (process.env.HTMLDECK_REAL_ROOT ? '' : 'marketing-report.html')).split(',').map(x => x.trim()).filter(Boolean);
const args = new Set(process.argv.slice(2));
if (args.has('--real-only') && args.has('--fixtures-only')) { console.error('Pick one of --real-only / --fixtures-only'); process.exit(2); }

// The fixtures' workspace: a temp folder the server is started on (--root).
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'htmldeck-spec-'));
const wpath = f => f;
// Workspace trust is remembered in the user's config folder: the spec uses its own, and its
// servers trust the workspace (--trust) unless a scenario says otherwise.
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'htmldeck-config-'));   // document paths are relative to the workspace
const disk = f => fs.readFileSync(path.join(WORK, f), 'utf8');

const failures = [], known = [];
let passed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✔ ${name}`); return true; }
  failures.push(`${name}${detail ? ' — ' + detail : ''}`);
  console.log(`  ✖ ${name}${detail ? ' — ' + detail : ''}`);
  return false;
}
// Known defects scheduled for a later phase: reported, never fail the run. When one starts
// passing the message says so, so the entry can be turned into a normal check.
function knownBug(name, stillBroken, detail = '') {
  known.push(name);
  console.log(`  ⚠ KNOWN ${stillBroken ? '(still broken)' : '(FIXED — turn it into a normal check)'}: ${name}${detail ? ' — ' + detail : ''}`);
}
function firstDiff(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return `type ${typeof a} vs ${typeof b}`;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return `@${i}: ${JSON.stringify(a.slice(Math.max(0, i - 10), i + 50))} vs ${JSON.stringify(b.slice(Math.max(0, i - 10), i + 50))}`;
  return a.length === b.length ? '' : `length ${a.length} vs ${b.length}`;
}
const section = t => console.log(`\n┌─ ${t}`);

// ---------------------------------------------------------------- server
// Each run's session key, by its address: every new browser context carries all of them.
const SESSIONS = new Map();
function signedIn(browser) {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...a) => {
    const ctx = await newContext(...a);
    await ctx.addInitScript(keys => { if (keys[location.origin]) try { localStorage.setItem('htmldeck_session_key', keys[location.origin]); } catch {} }, Object.fromEntries(SESSIONS));
    // Saves keep backups, as chosen once in the first-save dialog (its own scenario asks it).
    await ctx.addInitScript(() => { try { localStorage.setItem('htmldeck_backups', '1'); } catch {} });
    return ctx;
  };
  browser.anonymousContext = newContext;
  return browser;
}
function startServer(extra = [], root = WORK, { trust = true } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-u', '-m', 'htmldeck', '--root', root, '--no-browser', '--port', '0', ...(trust ? ['--trust'] : []), ...extra];
    const proc = spawn(PY, args, { cwd: ROOT, env: { ...process.env, PYTHONPATH: ROOT, HTMLDECK_CONFIG_DIR: CONFIG } });
    let out = '';
    const fail = err => { clearTimeout(timer); proc.kill(); reject(err); };
    const timer = setTimeout(() => fail(new Error('server did not start: ' + out)), 15000);
    proc.on('error', fail);
    proc.stdout.on('data', d => {
      out += d;
      const m = out.match(/Editor URL\s*:\s*((http:\/\/127\.0\.0\.1:\d+)\/\?key=([\w-]+))/);
      if (m) { clearTimeout(timer); SESSIONS.set(m[2], m[3]); resolve({ proc, url: m[2], link: m[1] }); }
    });
    proc.stderr.on('data', d => { out += d; });
    proc.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited (${code}): ${out}`)); });
  });
}
async function stopServer(s) {
  if (!s || s.proc.exitCode !== null) return;
  const gone = new Promise(r => s.proc.once('exit', r));
  s.proc.kill();
  await gone;
}

// ---------------------------------------------------------------- editor session (black box)
class Session {
  constructor(browser, url) { this.browser = browser; this.url = url; this.expected = []; this.errors = []; this.downloads = 0; this.assets = new Set(); }
  async start() {
    this.ctx = await this.browser.newContext({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'] });
    this.page = await this.ctx.newPage();
    this.page.on('pageerror', e => { this.errors.push(e.message); console.log(`  ! JS error: ${e.message}`); });
    if (process.env.HTMLDECK_SPEC_DEBUG) this.page.on('console', m => console.log(`  · console.${m.type()}: ${m.text().slice(0, 160)}`));
    this.page.on('dialog', d => this.onDialog(d));
    // Editor's own assets: a 404 or a wrong MIME on a module leaves a blank editor, silently.
    this.page.on('response', r => {
      const u = new URL(r.url());
      if (!u.pathname.startsWith('/__htmldeck/') || r.status() === 304) return;  // 304: cached copy, no type
      const type = r.headers()['content-type'] || '';
      const want = /\.m?js$/.test(u.pathname) ? /javascript/ : /\.css$/.test(u.pathname) ? /text\/css/ : null;
      if (r.status() >= 400 || (want && !want.test(type))) this.errors.push(`asset ${u.pathname}: ${r.status()} ${type}`);
      else if (want) this.assets.add(u.pathname);
    });
    // A request that never gets a response (connection reset, refused) has no response event.
    this.page.on('requestfailed', q => {
      const u = new URL(q.url());
      if (u.pathname.startsWith('/__htmldeck/')) this.errors.push(`asset ${u.pathname}: ${q.failure()?.errorText}`);
    });
    return this;
  }
  // Every native dialog must be announced with expectDialog(); anything else fails the run.
  // optional: may legitimately not appear (Chromium only asks beforeunload after a user gesture).
  expectDialog(type, re, accept, { optional = false } = {}) { this.expected.push({ type, re, accept, optional }); }
  async onDialog(d) {
    if (process.env.HTMLDECK_SPEC_DEBUG) console.log(`  · dialog ${d.type()}: ${d.message().slice(0, 100)}`);
    const i = this.expected.findIndex(x => x.type === d.type());
    const e = i >= 0 ? this.expected.splice(i, 1)[0] : null;
    if (!e || (e.re && !e.re.test(d.message()))) {
      failures.push(`unexpected dialog: ${d.type()} "${d.message().slice(0, 80)}"`);
      console.log(`  ✖ unexpected dialog: ${d.type()} "${d.message().slice(0, 80)}"`);
      return d.dismiss();
    }
    return e.accept ? d.accept() : d.dismiss();
  }
  get frame() { return this.page.frameLocator('#frame'); }
  async waitReady(p, prevSeq = 0) {
    const ready = this.page.waitForFunction(([p, seq]) => {
      const b = document.body;
      return b.dataset.docState === 'ready' && b.dataset.docPath === p && +(b.dataset.docSeq || 0) > seq;
    }, [p, prevSeq], { timeout: 60000 });
    // An editor module that fails to load leaves a blank editor: say so now, not after the timeout.
    let timer;
    const broken = new Promise((_, reject) => {
      timer = setInterval(() => { const a = this.errors.find(e => e.startsWith('asset ')); if (a) reject(new Error(a)); }, 100);
    });
    try { await Promise.race([ready, broken]); }
    finally { clearInterval(timer); ready.catch(() => {}); }
  }
  seq() { return this.page.evaluate(() => +(document.body.dataset.docSeq || 0)); }
  async open(p) {
    await this.page.goto(`${this.url}/?file=${encodeURIComponent(p)}`);
    await this.waitReady(p);
    return this;
  }
  // What the editor would save, read through the user-facing "download" button.
  // Chromium silently drops a burst of automatic downloads (the 11th in a row), so a missing
  // download is retried once; a second miss is a real failure.
  // Chromium drops one download in a long burst from the same page (seen: the 11th). Long
  // scenarios pass { retry: true }; every retry is logged, and the first download of each
  // fresh session (detection, real files) never retries, so a dead button still fails.
  async content({ retry = this.downloads > 0 } = {}) {
    for (let attempt = 0; ; attempt++) {
      const got = this.page.waitForEvent('download', { timeout: retry && !attempt ? 5000 : 30000 }).catch(e => { if (!retry || attempt) throw e; return null; });
      // The document exactly as edited (no files embedded): the hidden hook behind Save ▾ → HTML.
      await this.page.evaluate(() => document.querySelector('#btn-download').click());
      const dl = await got;
      if (dl) { this.downloads++; return fs.readFileSync(await dl.path(), 'utf8'); }
      console.log('  · download dropped by Chromium, clicking once more');
    }
  }
  dirty() { return this.page.evaluate(() => document.querySelector('#btn-save').classList.contains('dirty')); }
  canUndo() { return this.page.isEnabled('#btn-undo'); }
  canRedo() { return this.page.isEnabled('#btn-redo'); }
  // A click on the words of a text block edits it (here: at the end of its last line); beside
  // them it picks the block up.
  async clickText(selector) {
    const loc = this.frame.locator(selector).first();
    // Where the words are depends on layout: wait until the block stops moving (a slide change).
    let last = null;
    for (let i = 0; i < 20; i++) {
      const b = await loc.boundingBox();
      if (b && last && Math.abs(b.x - last.x) < 0.5 && Math.abs(b.y - last.y) < 0.5 && Math.abs(b.width - last.width) < 0.5) break;
      last = b;
      await this.page.waitForTimeout(50);
    }
    const position = await loc.evaluate(el => {
      if (!el.closest('[data-ed-edit]')) return null;
      const r = document.createRange();
      r.selectNodeContents(el);
      const b = [...r.getClientRects()].filter(x => x.width > 1).pop(), e = el.getBoundingClientRect();
      return b ? { x: b.right - 1 - e.left, y: b.top + b.height / 2 - e.top, w: e.width } : null;
    });
    if (!position) { await loc.click(); return; }
    // The frame is shown scaled: positions are in the page's pixels.
    const k = (await loc.boundingBox()).width / position.w;
    await loc.click({ position: { x: position.x * k, y: position.y * k } });
  }
  async typeAtEnd(selector, text) {
    await this.clickText(selector);
    await this.page.keyboard.press('End');
    await this.page.keyboard.type(text);
  }
  async select(selector) { await this.clickText(selector); }
  // The present iframe runs on the preview origin: read it as its own frame, never through the parent.
  async presentFrame() { return (await this.page.waitForSelector('.present-frame')).contentFrame(); }
  async undo() { await this.page.click('#btn-undo'); }
  // The Effects side bar, on its "slide timeline" tab (the slide's effects, auto-animate).
  async fxTimeline() {
    if (await this.page.isHidden('#fx-tabs')) await this.page.click('.rail-item[data-panel="effects"]');
    await this.page.click('#fx-tabs [data-tab="timeline"]');
  }
  async redo() { await this.page.click('#btn-redo'); }
  async saveKey() { await this.page.keyboard.press('Control+s'); }
  async waitSaved() {
    await this.page.waitForFunction(() => {
      const st = document.querySelector('#save-state');
      return !document.querySelector('#btn-save').classList.contains('dirty') && !/dirty|error/.test(st.className);
    }, null, { timeout: 15000 });
  }
  async close() {
    this.expected = this.expected.filter(e => !e.optional);
    if (this.expected.length) failures.push(`expected dialog never appeared: ${this.expected.map(e => e.type).join(', ')}`);
    if (this.errors.length) failures.push(`JS errors: ${this.errors.slice(0, 3).join(' | ')}`);
    await this.ctx.close();
  }
}

// ---------------------------------------------------------------- scenarios
// Windows also selects the space after a double-clicked word; the checks are about the word.
async function trimSelection(s) {
  await s.frame.locator('body').evaluate(() => {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0), n = r.endContainer;
    if (n.nodeType !== 3) return;
    let end = r.endOffset;
    while (end > (n === r.startContainer ? r.startOffset : 0) && /\s/.test(n.data[end - 1])) end--;
    r.setEnd(n, end);
    sel.removeAllRanges();
    sel.addRange(r);
  });
}

async function detection(browser, url) {
  section('detection + no-op roundtrip (fixtures)');
  // [badge text, thumbnails]
  const expect = {
    'deck.html': [/· 3$/, 3], 'report.html': [/web page/i, 3], 'carousel.html': [/web page/i, 0],
    'crlf.html': [/web page/i, 0], 'struct.html': [/web page/i, 0], 'mutating.html': [/web page/i, 0],
    'rewrite.html': [/web page/i, 0],
  };
  for (const [f, [badge, thumbs]] of Object.entries(expect)) {
    const s = await new Session(browser, url).start();
    await s.open(wpath(f));
    if (f === 'deck.html') check('editor loads CSS + ES modules (200, right MIME)', ['/__htmldeck/css/editor.css', '/__htmldeck/js/app.mjs', '/__htmldeck/js/i18n.mjs'].every(a => s.assets.has(a)), [...s.assets].join(', '));
    const got = await s.page.evaluate(() => [document.querySelector('#mode-badge').textContent, document.querySelectorAll('#filmstrip .thumb').length]);
    check(`${f}: badge "${got[0]}", ${got[1]} thumb`, badge.test(got[0]) && got[1] === thumbs, `want ${badge} / ${thumbs}`);
    const c = await s.content();
    check(`${f}: no-op roundtrip byte-identical, not dirty`, c === disk(f) && !(await s.dirty()), firstDiff(c, disk(f)));
    await s.close();
  }
}

// Several editors opening at once: their module requests arrive as one burst of connections
// (the server's listen backlog used to be 5, and the OS reset the rest: a blank editor).
async function moduleBurst(browser, url) {
  section('editor modules: several editors opening at once all load');
  const failed = [];
  for (let round = 0; round < 3; round++) {
    await Promise.all(Array.from({ length: 4 }, async () => {
      const s = await new Session(browser, url).start();
      try { await s.open(wpath('deck.html')); } catch (e) { failed.push(e.message.split('\n')[0]); }
      failed.push(...s.errors.filter(e => e.startsWith('asset ')));
      s.errors = s.errors.filter(e => !e.startsWith('asset '));   // reported by the check below
      await s.close();
    }));
  }
  check('4 editors × 3 rounds opening at once: every module loads, every editor gets ready', failed.length === 0, [...new Set(failed)].slice(0, 3).join(' | '));
}

async function textColourHistory(browser, url) {
  section('deck: edit text, change slide, recolour, step-by-step undo/redo, Ctrl+S');
  const original = disk('deck.html');
  const s = await new Session(browser, url).start();
  await s.open(wpath('deck.html'));
  check('initially: not dirty, undo/redo off', !(await s.dirty()) && !(await s.canUndo()) && !(await s.canRedo()));
  const frameBox = await s.page.locator('#frame').boundingBox();
  check('editor CSS applied: the iframe has a real size', frameBox && frameBox.width > 400 && frameBox.height > 200, JSON.stringify(frameBox));
  await s.select('#t1');
  // The overlay is positioned on the next animation frame(s): poll instead of sampling once.
  const near = (a, b) => a && b && Math.abs(a.x - b.x) <= 6 && Math.abs(a.y - b.y) <= 6 && Math.abs(a.width - b.width) <= 8;
  let selBox, elBox;
  for (let i = 0; i < 20; i++) {
    [selBox, elBox] = [await s.page.locator('#sel-box').boundingBox(), await s.frame.locator('#t1').boundingBox()];
    if (near(selBox, elBox)) break;
    await s.page.waitForTimeout(50);
  }
  check('selection box tracks the element (off by ≤ 6px)', near(selBox, elBox), `${JSON.stringify(selBox)} vs ${JSON.stringify(elBox)}`);
  await s.frame.locator('#t1').press('Escape');

  await s.typeAtEnd('#t1', ' XY');
  const v1 = original.replace('>Alpha title<', '>Alpha title XY<');
  let c = await s.content();
  check('edit text: only that text changes', c === v1, firstDiff(c, v1));
  check('edit text: dirty, undo on', (await s.dirty()) && (await s.canUndo()));

  await s.page.click('#sb-next');
  check('next-slide button: 2 / 3, slide 2 shown, slide 1 hidden',
    (await s.page.textContent('#page-count')).trim() === '2 / 3' && (await s.frame.locator('text=Beta heading').isVisible()) && !(await s.frame.locator('#t1').isVisible()));

  await s.select('p.accent');
  await s.page.click('#tb-color');
  await s.page.click('#default-colors .swatch[title="#da1e28"]');
  const v2 = v1.replace('<p class="accent">', '<p class="accent" style="color: rgb(218, 30, 40);">');
  c = await s.content();
  check('recolour via swatch: right value, class kept, only the start tag changes', c === v2, firstDiff(c, v2));
  const colour = () => s.frame.locator('p.accent').evaluate(e => getComputedStyle(e).color);
  check('recolour: preview follows', (await colour()) === 'rgb(218, 30, 40)', await colour());

  await s.undo();
  c = await s.content();
  check('undo 1: colour gone, text stays; preview no longer red; still dirty', c === v1 && (await colour()) !== 'rgb(218, 30, 40)' && (await s.dirty()), firstDiff(c, v1));
  await s.undo();
  c = await s.content();
  check('undo 2: back to the original file, not dirty, undo off, redo on', c === original && !(await s.dirty()) && !(await s.canUndo()) && (await s.canRedo()), firstDiff(c, original));
  check('undo 2: preview shows the original text', (await s.frame.locator('#t1').textContent()) === 'Alpha title');
  await s.redo();
  c = await s.content();
  check('redo 1: text is back', c === v1, firstDiff(c, v1));
  await s.redo();
  c = await s.content();
  check('redo 2: colour is back, redo off', c === v2 && !(await s.canRedo()) && (await colour()) === 'rgb(218, 30, 40)', firstDiff(c, v2));

  await s.undo();
  await s.page.click('#sb-prev');
  await s.typeAtEnd('#t1', 'Z');
  const v3 = original.replace('>Alpha title<', '>Alpha title XYZ<');
  c = await s.content();
  check('undo then a new edit: redo is cleared (once the text is committed)', !(await s.canRedo()));
  check('new edit: right content', c === v3, firstDiff(c, v3));

  await s.frame.locator('#t1').click();
  check('focus is inside the iframe before the shortcut', await s.page.evaluate(() => document.activeElement === document.querySelector('#frame')));
  await s.saveKey();
  await s.waitSaved();
  check('Ctrl+S (focus in iframe): disk == editor content', disk('deck.html') === v3, firstDiff(disk('deck.html'), v3));
  const bakDir = path.join(WORK, '.htmldeck_bak');
  const baks = fs.existsSync(bakDir) ? fs.readdirSync(bakDir).filter(n => n.startsWith('deck.html.')) : [];
  check('save: backup holds the original', baks.length === 1 && fs.readFileSync(path.join(bakDir, baks[0]), 'utf8') === original);

  await s.typeAtEnd('#t1', '!');
  check('edit after saving: dirty', await s.dirty());
  await s.frame.locator('#t1').press('Escape');
  await s.page.keyboard.press('Control+z');
  await s.page.waitForFunction(() => !document.querySelector('#btn-save').classList.contains('dirty'), null, { timeout: 5000 }).catch(() => {});
  c = await s.content();
  check('Ctrl+Z (focus in iframe) back to the saved point: not dirty', c === v3 && !(await s.dirty()), firstDiff(c, v3));
  await s.close();
}

async function modeSwitch(browser, url) {
  section('switching display mode with unsaved edits');
  const original = disk('report.html');
  const s = await new Session(browser, url).start();
  await s.open(wpath('report.html'));
  await s.typeAtEnd('h2 >> text=Section one', '+');
  const edited = original.replace('Section one<', 'Section one+<');

  s.expectDialog('confirm', /undo history/, false);
  await s.page.selectOption('#sb-mode', 'deck');
  await s.page.waitForFunction(() => document.querySelector('#sb-mode').value === 'auto');
  check('cancel the confirm: page mode kept, undo kept', /web page/i.test(await s.page.textContent('#mode-badge')) && (await s.canUndo()));

  const seq = await s.seq();
  s.expectDialog('confirm', /undo history/, true);
  await s.page.selectOption('#sb-mode', 'deck');
  await s.waitReady(wpath('report.html'), seq);
  const c = await s.content();
  check('accept: switch to slides, edits kept, still dirty, undo history gone',
    /· 3$/.test(await s.page.textContent('#mode-badge')) && c === edited && (await s.dirty()) && !(await s.canUndo()), firstDiff(c, edited));
  await s.close();
}

async function structural(browser, url) {
  section('blocks: duplicate / delete / move, link, image, find & replace, agent notes');
  const original = disk('struct.html');
  const card = n => original.match(new RegExp(`<div class="card" id="c${n}">.*?</div>`))[0];
  const before2 = original.slice(0, original.indexOf(card(2)));
  const after2 = original.slice(original.indexOf(card(2)) + card(2).length);
  const s = await new Session(browser, url).start();
  await s.open(wpath('struct.html'));

  const pickCard = async n => { await s.select(`#c${n} h3`); await s.page.click('#pill-parent'); };
  const backToOriginal = async label => {
    await s.undo();
    const c = await s.content();
    check(`${label}: undo back to the original file`, c === original && !(await s.dirty()), firstDiff(c, original));
  };

  await pickCard(2);
  await s.page.click('#pill-dup');
  let c = await s.content();
  check('duplicate card 2: two copies, before/after unchanged',
    c.split('Card two').length === 3 && c.startsWith(before2) && c.endsWith(after2), c.slice(before2.length - 5, c.length - after2.length + 5));
  check('duplicate: preview has two "Card two"', (await s.frame.locator('h3', { hasText: 'Card two' }).count()) === 2);
  await backToOriginal('duplicate');

  await pickCard(2);
  await s.page.click('#pill-del');
  c = await s.content();
  check('delete card 2: gone, cards 1/3 intact', !c.includes('Card two') && c.includes(card(1)) && c.includes(card(3)));
  check('delete: "Card two" gone from the preview', (await s.frame.locator('h3', { hasText: 'Card two' }).count()) === 0);
  await backToOriginal('delete');

  await pickCard(2);
  await s.page.click('#pill-more');
  await s.page.click('#m-up');
  c = await s.content();
  check('move card 2 up: order c2, c1, c3, card content intact',
    c.indexOf('id="c2"') < c.indexOf('id="c1"') && c.indexOf('id="c1"') < c.indexOf('id="c3"') && c.includes(card(2)) && c.includes(card(1)) && c.includes(card(3)));
  await backToOriginal('move');

  await s.frame.locator('#lnk').dblclick({ position: { x: 70, y: 8 } });
  await trimSelection(s);
  const word = await s.frame.locator('body').evaluate(() => getSelection().toString().trim());
  await s.page.click('#tb-link');
  await s.page.fill('#link-url', 'https://example.com/g');
  await s.page.click('#link-apply');
  c = await s.content();
  check(`link on "${word}": wrapped in <a href>, the rest unchanged`,
    !!word && c.includes(`<a href="https://example.com/g">${word}</a>`) && c.replace(/<a href="https:\/\/example\.com\/g">([^<]*)<\/a>/, '$1') === original,
    c.slice(c.indexOf('id="lnk"') - 5, c.indexOf('id="lnk"') + 120));
  await backToOriginal('link');

  await s.select('#pic');
  await s.page.click('#tb-img-replace');
  await s.page.fill('#img-url', 'pic2.svg');
  await s.page.click('#img-url-apply');
  await s.page.waitForFunction(() => document.querySelector('#btn-save').classList.contains('dirty'));
  c = await s.content();
  const imgTag = c.match(/<img[^>]*id="pic"[^>]*>/)?.[0] || '';
  const origImg = original.match(/<img[^>]*id="pic"[^>]*>/)[0];
  check('replace image: new src, alt/width/height kept, nothing outside the img changes',
    /src="pic2\.svg"/.test(imgTag) && /alt="pic"/.test(imgTag) && /width="80"/.test(imgTag) && c.replace(imgTag, '') === original.replace(origImg, ''), imgTag);
  await backToOriginal('replace image');

  await s.page.click('#sb-find');
  await s.page.fill('#find-q', 'keyword');
  await s.page.waitForFunction(() => /2/.test(document.querySelector('#find-count').textContent));
  check('find: counts 2 matches', true);
  await s.page.fill('#find-r', 'term');
  await s.page.click('#find-all');
  c = await s.content();
  check('replace all: exactly 2 places, the rest unchanged', c === original.replaceAll('keyword', 'term'), firstDiff(c, original.replaceAll('keyword', 'term')));
  await backToOriginal('replace all (one undo step)');
  await s.page.click('#find-close');

  await s.frame.locator('#lnk').dblclick({ position: { x: 70, y: 8 } });
  await trimSelection(s);
  await s.page.click('#tb-bold');
  await s.select('#c1 h3');
  await s.select('#lnk');
  c = await s.content();
  check('bold one word, leave the block, come back: still editable (new node got an id)',
    (await s.frame.locator('#lnk').evaluate(e => e.isContentEditable)) && /<p id="lnk">Read the <b>guide<\/b> today<\/p>/.test(c), c.match(/<p id="lnk">.*?<\/p>/)?.[0]);
  await s.undo();
  check('bold: undo back to the original file', (await s.content()) === original);

  await s.typeAtEnd('#c1 p', '');
  await s.page.keyboard.press('Enter');
  await s.page.keyboard.type('Second line');
  await s.select('#c2 h3');
  await s.clickText('#c1 p');
  check('Enter for a new line, leave the block, come back: still editable', await s.frame.locator('#c1 p').evaluate(e => e.isContentEditable));
  await s.page.keyboard.type(' ok');
  c = await s.content();
  check('Enter: content has the new line and the typed text', c.includes('Second line') && /(&nbsp;| )ok/.test(c) && c.includes('First body text'), c.match(/<div class="card" id="c1">.*?<\/div>/s)?.[0]);
  while (await s.canUndo()) await s.undo();
  check('Enter: undo all the way to the original file', (await s.content()) === original);

  // Range from the text before a span to the middle of it: wrapping extracts a clone of the span
  // that lands before the original part. The original must keep its identity.
  await s.select('#kids');
  await s.frame.locator('#kids').evaluate(p => {
    const r = document.createRange();
    r.setStart(p.firstChild, 2);
    r.setEnd(p.querySelector('span').firstChild, 2);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await s.page.click('#tb-color');
  await s.page.click('#default-colors .swatch[title="#da1e28"]');
  await s.select('#c3 h3');
  await s.select('#kids');
  c = await s.content();
  check('colour a selection that splits a span: still editable after, the rest of the span intact',
    (await s.frame.locator('#kids').evaluate(e => e.isContentEditable)) && /ue<\/span> tail<\/p>/.test(c) && /rgb\(218, 30, 40\)/.test(c), c.match(/<p id="kids".*?<\/p>/)?.[0]);
  while (await s.canUndo()) await s.undo();
  check('split span: undo all the way to the original file', (await s.content()) === original);

  await s.select('#kids');
  await s.page.click('#tb-color');
  await s.page.click('#default-colors .swatch[title="#da1e28"]');
  await s.page.waitForSelector('#toast .t-act');
  await s.page.click('#toast .t-act');
  await s.typeAtEnd('#kids', ' more');
  c = await s.content();
  check('recolour child text too (offerChildColor) then type: not taken for a conflict',
    c.includes('tail more') && (c.match(/color: rgb\(218, 30, 40\)/g) || []).length === 2, c.match(/<p id="kids".*?<\/p>/)?.[0]);
  while (await s.canUndo()) await s.undo();
  check('child colour: undo all the way to the original file', (await s.content()) === original);

  await s.select('#c3 h3');  // move the selection pill away from #lnk before clicking it
  await s.select('#lnk');
  await s.page.click('#pill-note');
  await s.page.fill('#note-input', 'Test note');
  await s.page.click('#note-save');
  const side = path.join(WORK, '.htmldeck_notes', 'struct.html.json');
  for (let i = 0; i < 50 && !fs.existsSync(side); i++) await s.page.waitForTimeout(100);
  const notes = fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')).notes : [];
  check('agent note: in the sidecar, with a selector, HTML unchanged, not dirty',
    notes.length === 1 && notes[0].note === 'Test note' && /lnk/.test(notes[0].selector) && (await s.content()) === original && !(await s.dirty()),
    JSON.stringify(notes));
  await s.close();
}

// AI Feedback needs a workspace file: a file opened from the computer says so instead of a dead
// button; a save only reports success once the server has the note.
async function feedbackAccess(browser, url) {
  section('AI Feedback: workspace vs local file, save errors');
  const name = '10月改版 台灣推廣提案.html';
  fs.writeFileSync(path.join(WORK, name), '<!doctype html><html><body><h1 id="t1">10 月改版<br>台灣推廣提案</h1><p id="p1">目標：提升留存</p></body></html>');
  const side = path.join(WORK, '.htmldeck_notes', name + '.json');
  const notes = () => fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')).notes : [];
  const s = await new Session(browser, url).start();
  await s.open(wpath(name));

  // The first save fails: the popup and its text stay, no success message.
  let fail = true;
  await s.page.route('**/api/notes', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    if (fail) { fail = false; return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }); }
    await new Promise(r => setTimeout(r, 400));   // slow: a second click must not send it twice
    return route.continue();
  });
  await s.page.click('.rail-item[data-panel="review"]');   // the panel stays open: it must follow document switches
  await s.select('#t1');
  await s.page.click('#pill-note');
  await s.page.fill('#note-input', '標題字級加大');
  await s.page.click('#note-save');
  await s.page.waitForFunction(() => /disk full/.test(document.querySelector('#toast').textContent));
  check('failed save: popup still open with the text, nothing written',
    await s.page.isVisible('#pop-note') && (await s.page.inputValue('#note-input')) === '標題字級加大' && notes().length === 0);
  await s.page.click('#note-save');
  check('while sending: the text is read-only, so what is saved is what is shown', await s.page.evaluate(() => document.querySelector('#note-input').readOnly));
  await s.page.click('#note-save', { force: true, timeout: 1000 }).catch(() => {});
  await s.page.waitForFunction(() => document.querySelector('#pop-note').hidden, null, { timeout: 5000 });
  await s.page.waitForTimeout(300);
  check('retry: saved once (a double click sends one note), popup closed', notes().length === 1 && notes()[0].note === '標題字級加大', JSON.stringify(notes()));
  await s.page.unroute('**/api/notes');

  // The same file opened from the computer: the button explains and leads to the workspace list.
  const seq = await s.seq();
  // A slow preview for the next document: the previous one's notes must not stay listed meanwhile.
  await s.page.route('**/api/preview', async route => { await new Promise(r => setTimeout(r, 1500)); return route.continue(); });
  await s.page.setInputFiles('#file-input', path.join(WORK, name));
  await s.page.waitForTimeout(300);
  check('switching documents: the previous notes are cleared before the new one is mounted',
    (await s.page.locator('#note-list .note-card').count()) === 0);
  await s.waitReady(name, seq);
  await s.page.unroute('**/api/preview');
  await s.select('#t1');
  const pill = await s.page.evaluate(() => { const b = document.querySelector('#pill-note'); return { disabled: b.disabled, unavailable: b.classList.contains('unavailable') }; });
  check('local file: AI button stays clickable, shown as unavailable', !pill.disabled && pill.unavailable, JSON.stringify(pill));
  await s.page.click('#pill-note');
  check('local file: clicking explains instead of opening the popup', await s.page.isHidden('#pop-note') && await s.page.isVisible('#toast .t-act'));
  await s.page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+M' : 'Control+Shift+M');
  check('local file: the shortcut says the same', await s.page.isHidden('#pop-note') && await s.page.isVisible('#toast .t-act'));
  await s.page.click('#toast .t-act');
  await s.page.waitForSelector('#file-list .file-item');
  check('the action opens the workspace list filtered to this file',
    (await s.page.inputValue('#file-search')) === name && (await s.page.locator('#file-list .file-item').count()) === 1);
  await s.close();
}

async function svgDiagram(browser, url) {
  section('SVG diagram: edit its text in place, select it as one block for AI Feedback');
  const original = disk('svg.html');
  const s = await new Session(browser, url).start();
  await s.open(wpath('svg.html'));
  const input = s.page.locator('#svg-text');
  const field = async sel => {
    await s.frame.locator(sel).click();
    await s.page.waitForFunction(() => document.activeElement?.id === 'svg-text');
  };

  await field('#t1');
  check('click a diagram text: the field opens with its text', (await input.inputValue()) === 'Source data');
  await s.page.keyboard.type('Nguồn & <data>');
  check('typing updates the diagram as you go', (await s.frame.locator('#t1').textContent()) === 'Nguồn & <data>');
  await s.page.keyboard.press('Enter');
  let c = await s.content();
  const want = original.replace('>Source data<', '>Nguồn &amp; &lt;data&gt;<');
  check('Enter: only that text changes in the file, escaped', c === want && (await input.isHidden()), firstDiff(c, want));
  await s.undo();
  c = await s.content();
  check('undo: back to the original file', c === original && (await s.frame.locator('#t1').textContent()) === 'Source data', firstDiff(c, original));

  await field('#t3');
  await s.page.keyboard.type('Nope');
  await s.page.keyboard.press('Escape');
  check('Escape: nothing saved, the diagram shows the old text',
    (await s.content()) === original && (await s.frame.locator('#t3').textContent()) === 'Sync' && !(await s.dirty()));

  await field('#s2');
  await s.page.keyboard.press('ControlOrMeta+a');
  await s.page.keyboard.type('Plans');
  await s.select('#title');   // clicking elsewhere commits it
  c = await s.content();
  check('a <tspan> is edited on its own; the text around it is kept',
    c === original.replace('<tspan id="s2">Projects</tspan>', '<tspan id="s2">Plans</tspan>'), firstDiff(c, original));
  await s.undo();

  await field('#t3');
  await s.page.keyboard.press('ControlOrMeta+a');
  await s.page.keyboard.press('Backspace');
  await s.page.keyboard.press('Enter');
  check('emptying a text is refused: it would no longer be clickable',
    (await s.frame.locator('#t3').textContent()) === 'Sync' && (await s.content()) === original);

  await field('#t4');
  check('text over several lines: shown as one line, words kept apart', (await input.inputValue()) === 'First Second');
  await s.page.keyboard.press('End');
  await s.page.keyboard.type(' line');
  await s.page.keyboard.press('Enter');
  c = await s.content();
  const multi = original.replace(/First\n\s*Second/, 'First Second line');
  check('…saved with single spaces, the white space around it kept', c === multi, firstDiff(c, multi));
  await s.undo();

  await field('#t3');
  await s.page.keyboard.type('X');
  await s.frame.locator('#t3').evaluate(e => { e.textContent = 'Live 42'; });
  await s.page.keyboard.press('Enter');
  check('a page script rewrites the text while typing: nothing saved, the script\'s text stays',
    (await s.content()) === original && (await s.frame.locator('#t3').textContent()) === 'Live 42' && !(await s.dirty()));

  check('diagram text never gets contenteditable or editor markers in the file',
    !(await s.frame.locator('svg [data-ed-edit]').count()) && !/data-ed-/.test(await s.content()));

  await s.frame.locator('#box').click({ position: { x: 10, y: 10 } });
  await s.page.waitForSelector('#pill.show');
  check('click a shape: the whole diagram is selected, as one block', await s.page.isVisible('#pill-note') && (await input.isHidden()));
  await s.page.click('#pill-note');
  await s.page.fill('#note-input', 'Redraw this');
  await s.page.click('#note-save');
  const side = path.join(WORK, '.htmldeck_notes', 'svg.html.json');
  for (let i = 0; i < 50 && !fs.existsSync(side); i++) await s.page.waitForTimeout(100);
  const notes = fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')).notes : [];
  check('AI Feedback on the diagram: one note pointing at the <svg>', notes.length === 1 && /#dia$/.test(notes[0].selector), JSON.stringify(notes));
  check('…and the file is unchanged', (await s.content()) === original && !(await s.dirty()));
  await s.close();
}

async function dragMove(browser, url) {
  section('drag to move: a block from beside its words, a swept group, arrows on the group');
  const f = 'deck.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  const box = sel => s.frame.locator(sel).first().boundingBox();
  const drag = async (from, dx, dy) => {
    await s.page.mouse.move(from.x, from.y);
    await s.page.mouse.down();
    await s.page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 4 });
    await s.page.mouse.move(from.x + dx, from.y + dy, { steps: 4 });
    await s.page.mouse.up();
  };
  // "translate: 1px" is written for "1px 0px".
  const shift = (c, tag) => (c.match(new RegExp(`<${tag}[^>]*translate:\\s*(-?\\d+)px(?: (-?\\d+)px)?`)) || []).slice(1).map(v => Number(v || 0));
  const editable = sel => s.frame.locator(sel).first().evaluate(e => e.isContentEditable);
  const pill = () => s.page.locator('#multi-pill.show');
  // Beside the title's words, on its line: the block, not the text.
  const besideTitle = async () => { const b = await box('#t1'); return { x: b.x + b.width - 12, y: b.y + b.height / 2 }; };

  await s.page.mouse.click(...Object.values(await besideTitle()));
  await s.page.waitForTimeout(100);
  check('click beside the words: the block is picked, not edited', (await s.page.isVisible('#sel-box')) && !(await editable('#t1')));
  await drag(await besideTitle(), 60, 30);
  let c = await s.content();
  const [tx, ty] = shift(c, 'h1 id="t1"');
  check('drag from beside the words moves the block (translate written)', tx > 0 && ty > 0 && (await s.dirty()), `${tx} ${ty}`);
  check('the move leaves no shield or grab cursor behind', !(await s.page.isVisible('#shield')) && !(await s.frame.locator('html.ed-press, html.ed-moving').count()));
  await s.undo();
  check('one undo puts the block back', (await s.content()) === original);

  const lead = await box('p.lead');
  await drag({ x: lead.x + 4, y: lead.y + 8 }, 110, 0);
  await s.page.waitForTimeout(100);
  const picked = await s.frame.locator('p.lead').evaluate(e => e.ownerDocument.getSelection().toString());
  check('a drag on the words selects text and moves nothing', picked.length > 3 && (await s.content()) === original, JSON.stringify(picked));
  await s.page.keyboard.press('Escape');
  await s.page.keyboard.press('Escape');

  // A press dragged out of the page and let go there still ends the move.
  const fr = await s.page.locator('#frame').boundingBox(), t1 = await besideTitle();
  await drag(t1, fr.x - 30 - t1.x, 20);
  check('a move let go outside the page is kept and ends cleanly', shift(await s.content(), 'h1 id="t1"')[0] < 0 && !(await s.page.isVisible('#shield')));
  await s.undo();

  const sweepGroup = async () => {
    const h = await box('#t1'), l = await box('p.lead');
    await drag({ x: fr.x + fr.width * 0.6, y: l.y + l.height + 4 }, fr.x + 2 - (fr.x + fr.width * 0.6), h.y - 6 - (l.y + l.height + 4));
    await pill().waitFor({ timeout: 3000 }).catch(() => {});
  };
  await sweepGroup();
  check('sweep: a group of 2', /^2\b/.test(await s.page.textContent('#multi-count')));
  const l0 = await box('p.lead');
  await drag({ x: l0.x + 8, y: l0.y + 8 }, 50, 24);
  c = await s.content();
  const a = shift(c, 'h1 id="t1"'), b = shift(c, 'p class="lead"');
  check('drag one of the group: both move by the same offset', a.length === 2 && a[0] > 0 && a[0] === b[0] && a[1] === b[1], `${a} / ${b}`);
  check('the group stays selected after the move', /^2\b/.test(await s.page.textContent('#multi-count')) && (await pill().isVisible()));
  await s.undo();
  check('one undo puts the whole group back', (await s.content()) === original);

  await sweepGroup();
  await s.page.keyboard.press('ArrowRight');
  await s.page.keyboard.press('Shift+ArrowDown');
  c = await s.content();
  check('arrows move the whole group', String(shift(c, 'h1 id="t1"')) === '1,10' && String(shift(c, 'p class="lead"')) === '1,10', `${shift(c, 'h1 id="t1"')} / ${shift(c, 'p class="lead"')}`);
  await s.undo();
  await s.undo();
  c = await s.content();
  check('each arrow is one undo step for the group', c === original, firstDiff(c, original));
  await s.redo();
  c = await s.content();
  check('redo after group arrows: the first step back', String(shift(c, 'h1 id="t1"')) === '1,0' && String(shift(c, 'p class="lead"')) === '1,0', `${shift(c, 'h1 id="t1"')}`);
  await s.undo();

  await sweepGroup();
  await s.clickText('p.lead');
  await s.page.waitForTimeout(100);
  check('a click on the words of a group member (no drag): the group goes, that text is edited', !(await pill().isVisible()) && (await editable('p.lead')));
  await s.close();
}

async function liveSync(browser, url) {
  section('live sync: an agent changes the file on disk, the editor follows');
  const f = 'live.html';
  fs.copyFileSync(path.join(WORK, 'deck.html'), path.join(WORK, f));
  const original = disk(f);
  const write = text => fs.writeFileSync(path.join(WORK, f), text);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  // The frame itself (the same object across its reloads), to run code in it.
  const ef = async () => (await s.page.$('#frame')).contentFrame();
  // Asked mid-reload the frame may have no body yet: wait on (a throw would end the wait at once).
  const frameHas = async (text, ms = 6000) => (await ef()).waitForFunction(t => !!document.body?.textContent.includes(t), text, { timeout: ms }).then(() => true).catch(() => false);
  const activeThumb = () => s.page.evaluate(() => [...document.querySelectorAll('#filmstrip .thumb')].findIndex(t => t.classList.contains('active')));
  await s.page.locator('#filmstrip .thumb').nth(1).click();
  await s.page.waitForTimeout(200);

  write(original.replace('Alpha title', 'Alpha title AGENT1'));
  check('clean: the agent version is shown without F5', await frameHas('AGENT1'));
  await s.page.waitForTimeout(300);
  check('clean reload keeps the slide and leaves nothing unsaved', (await activeThumb()) === 1 && !(await s.dirty()), String(await activeThumb()));
  check('clean reload: a short note says so', /agent/i.test(await s.page.textContent('#toast')), await s.page.textContent('#toast'));

  // A block open for typing, nothing typed: the reload waits until the block is left.
  await s.page.locator('#filmstrip .thumb').nth(0).click();
  await s.select('#t1');
  write(disk(f).replace('AGENT1', 'AGENT1b'));
  await s.page.waitForTimeout(1500);
  check('editing (nothing typed): no reload under the caret', !(await frameHas('AGENT1b', 200)) && (await s.frame.locator('#t1').evaluate(e => e.isContentEditable)));
  await s.frame.locator('#t1').press('Escape');
  check('left the block: the agent version comes in', await frameHas('AGENT1b'));

  // The editor's own save is not taken for an agent's change.
  await s.typeAtEnd('#t1', ' MINE');
  await s.saveKey();
  await s.waitSaved();
  await (await ef()).evaluate(() => { window.__notReloaded = 1; });
  await s.page.waitForTimeout(2000);
  check('own save: no reload, no dialog', (await (await ef()).evaluate(() => window.__notReloaded)) === 1 && !(await s.page.isVisible('#modal-disk')));

  // Unsaved edits here + a change on disk: ask, never drop either side.
  await s.typeAtEnd('#t1', ' UNSAVED');
  write(disk(f).replace('Alpha title', 'Alpha title AGENT2'));
  await s.page.locator('#modal-disk.show').waitFor({ timeout: 6000 }).catch(() => {});
  check('dirty: the blurred dialog asks, the page keeps my text', (await s.page.isVisible('#modal-disk')) && (await frameHas('UNSAVED', 500)) && !(await frameHas('AGENT2', 300)));
  await s.page.click('#modal-disk [data-act="later"]');
  check('Later: dialog gone, my edits kept, a red reminder in the status bar', !(await s.page.isVisible('#modal-disk')) && (await s.dirty()) && (await s.page.isVisible('#disk-stale')));
  await s.page.click('#disk-stale');
  const dl = s.page.waitForEvent('download', { timeout: 2500 }).catch(() => null);
  await s.page.click('#modal-disk [data-act="reload"]');
  const mine = await dl;
  const bakDir = path.join(WORK, '.htmldeck_bak');
  const kept = fs.existsSync(bakDir) && fs.readdirSync(bakDir).filter(n => n.startsWith(f + '.')).some(n => fs.readFileSync(path.join(bakDir, n), 'utf8').includes('UNSAVED'));
  check('take the agent version: mine is kept as a backup beside the file, nothing downloads', !mine && kept);
  check('take the agent version: the note names the backup', /\.htmldeck_bak\//.test(await s.page.textContent('#toast')), await s.page.textContent('#toast'));
  check('take the agent version: shown, nothing unsaved, no reminder', (await frameHas('AGENT2')) && !(await frameHas('UNSAVED', 300)) && !(await s.dirty()) && !(await s.page.isVisible('#disk-stale')));

  // An agent marks notes in the sidecar: the list follows, the page is not reloaded.
  await s.page.click('.rail-item[data-panel="review"]');
  await (await ef()).evaluate(() => { window.__notReloaded = 1; });
  fs.mkdirSync(path.join(WORK, '.htmldeck_notes'), { recursive: true });
  fs.writeFileSync(path.join(WORK, '.htmldeck_notes', f + '.json'), JSON.stringify({ notes: [{ id: 'n1', note: 'Agent note', status: 'open', created: '2026-10-08T00:00:00Z', selector: '#t1', tag: 'h1', text: 'Alpha' }] }));
  const listed = await s.page.waitForFunction(() => /1/.test(document.querySelector('#fb-filter').children[0].textContent), null, { timeout: 6000 }).then(() => true).catch(() => false);
  check('notes sidecar changed: the feedback list follows without a reload', listed && (await (await ef()).evaluate(() => window.__notReloaded)) === 1, await s.page.textContent('#fb-filter'));
  await s.close();
}

async function regionFeedback(browser, url) {
  section('marquee selection: sweep, Shift+click, group delete, region feedback');
  const f = 'deck.html';
  const original = disk(f);
  const side = path.join(WORK, '.htmldeck_notes', 'deck.html.json');
  const readNotes = () => fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')).notes : [];
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.page.click('.rail-item[data-panel="review"]');
  await s.page.waitForTimeout(400);   // the panel slides open and moves the stage
  const pill = () => s.page.locator('#multi-pill.show');
  const fr = await s.page.locator('#frame').boundingBox();
  const h1 = await s.frame.locator('#t1').boundingBox(), lead = await s.frame.locator('p.lead').boundingBox();
  // From the empty slide background below the lead paragraph, up past the title's top-left.
  const sweep = async (from, to) => {
    await s.page.mouse.move(from.x, from.y);
    await s.page.mouse.down();
    await s.page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
    await s.page.mouse.move(to.x, to.y, { steps: 4 });
    await s.page.mouse.up();
  };
  const titleAndLead = () => sweep({ x: fr.x + fr.width * 0.6, y: lead.y + lead.height + 4 }, { x: fr.x + 2, y: h1.y - 6 });
  await titleAndLead();
  await pill().waitFor({ timeout: 3000 }).catch(() => {});
  check('sweep from the background: title + lead become a group of 2', /^2\b/.test(await s.page.textContent('#multi-count')) && (await s.page.locator('#multi-boxes > .multi-box').count()) === 2,
    await s.page.textContent('#multi-count'));
  check('sweep: nothing written, not dirty, no single selection', (await s.content()) === original && !(await s.dirty()) && !(await s.page.isVisible('#sel-box')));
  await s.page.keyboard.press('Delete');
  check('Delete removes the whole group', (await s.frame.locator('#t1').count()) === 0 && (await s.frame.locator('p.lead').count()) === 0 && (await s.dirty()));
  await s.undo();
  check('one undo brings the whole group back', (await s.content()) === original && !(await s.dirty()));

  await s.select('#t1');
  await s.frame.locator('p.lead').click({ modifiers: ['Shift'] });
  await pill().waitFor({ timeout: 3000 }).catch(() => {});
  check('Shift+click adds a block to the selection', /^2\b/.test(await s.page.textContent('#multi-count')));
  await s.page.keyboard.press('Escape');
  await s.page.waitForTimeout(100);
  check('Esc clears the group', !(await pill().isVisible()));

  // A drag that starts on text still selects text.
  await sweep({ x: lead.x + 4, y: lead.y + 8 }, { x: lead.x + 120, y: lead.y + 8 });
  await s.page.waitForTimeout(100);
  check('a drag starting on text makes no group', !(await pill().isVisible()));
  await s.page.keyboard.press('Escape');

  await titleAndLead();
  await pill().waitFor({ timeout: 3000 }).catch(() => {});
  await s.page.click('#multi-note');
  check('group → AI Feedback: one region note for 2 elements', await s.page.isVisible('#pop-note') && /2/.test(await s.page.textContent('#note-target')), await s.page.textContent('#note-target'));
  await s.page.fill('#note-input', 'Merge the title and the lead');
  await s.page.click('#note-save');
  for (let i = 0; i < 50 && !readNotes().length; i++) await s.page.waitForTimeout(100);
  const [n] = readNotes();
  check('region in the sidecar: kind, slide coordinates, exactly 2 elements',
    n?.kind === 'region' && n.slide === 0 && n.canvas.width === 1280 && n.region.x < 20 && n.region.width > 100
      && n.targets.length === 2 && n.targets[0].selector === '#t1' && /p$/.test(n.targets[1].selector) && n.targets[1].text.startsWith('Tom & Jerry'),
    JSON.stringify(n));
  check('region note: HTML unchanged, not dirty', (await s.content()) === original && !(await s.dirty()));
  // The sidecar is written before the response reaches the editor: wait for the card it renders.
  await s.page.waitForFunction(() => /region/.test(document.querySelector('#note-list')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  check('region: the feedback card says "region"', /region/.test(await s.page.textContent('#note-list')));

  // Duplicating the title makes #t1 ambiguous: after the save the region's elements are
  // re-anchored to the new structure; the area itself stays as it was.
  await s.select('#t1');
  await s.page.click('#pill-dup');
  await s.saveKey();
  await s.waitSaved();
  for (let i = 0; i < 50 && readNotes()[0]?.targets[0].selector === '#t1'; i++) await s.page.waitForTimeout(100);
  const moved = readNotes()[0];
  check('after saving: the region\'s elements are re-anchored, the area is kept',
    /h1:nth-of-type\(1\)$/.test(moved.targets[0].selector) && moved.targets[1].selector === n.targets[1].selector
      && JSON.stringify(moved.region) === JSON.stringify(n.region) && moved.status === 'open',
    JSON.stringify(moved));
  await s.close();
  fs.writeFileSync(path.join(WORK, f), original);
  fs.rmSync(side, { force: true });
}

async function serverDown(browser, url) {
  section('server stopped: a message an end user can act on');
  const s = await new Session(browser, url).start();
  await s.open(wpath('deck.html'));
  // No server answering makes fetch() reject, exactly as aborting the request does.
  await s.page.route('**/api/**', r => r.abort('connectionrefused'));
  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => /not running/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 }).catch(() => {});
  const msg = await s.page.textContent('#toast');
  check('present with the server stopped: says HTML Deck is not running, not "Failed to fetch"', /HTML Deck is not running — start it again/.test(msg) && !/Failed to fetch/.test(msg), msg);
  await s.page.click('#btn-lang');
  await s.page.click('#pop-lang .lang-opt[data-lang="vi"]');
  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => /đã tắt/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 }).catch(() => {});
  const vi = await s.page.textContent('#toast');
  check('… in Vietnamese too, inside the translated toast', /^Không mở được chế độ trình chiếu: HTML Deck đã tắt/.test(vi), vi);
  await s.page.unroute('**/api/**');
  await s.page.click('#btn-lang');
  await s.page.click('#pop-lang .lang-opt[data-lang="en"]');
  await s.close();
}

async function exportSpec(browser, url) {
  section('Save ▾ → single file and PDF');
  const s = await new Session(browser, url).start();
  await s.open(wpath('struct.html'));
  const original = disk('struct.html');
  await s.page.click('#btn-export');
  const got = s.page.waitForEvent('download');
  await s.page.click('#pop-export [data-x="single"]');
  const dl = await got;
  const single = fs.readFileSync(await dl.path(), 'utf8');
  check('Save ▾ → HTML: one file with the image embedded, same name, the file on disk untouched',
    dl.suggestedFilename() === 'struct.html' && /src="data:image\/svg\+xml;base64,/.test(single) && !/src="pic\.svg"/.test(single) && disk('struct.html') === original,
    dl.suggestedFilename());

  // Save ▾ → Copy Path to Share: the file's full path on disk, as the OS writes it.
  await s.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await s.page.click('#btn-export');
  await s.page.click('#pop-export [data-x="copy-path"]');
  const copied = await s.page.evaluate(() => navigator.clipboard.readText()).catch(e => 'ERR ' + e.message);
  // The long form of the path (Windows' temp folder is given as RUNNER~1 by os.tmpdir(); the
  // server resolves it), compared without case on Windows, whose paths ignore it.
  const want = fs.realpathSync.native(path.join(WORK, 'struct.html'));
  const same = process.platform === 'win32' ? copied.toLowerCase() === want.toLowerCase() : copied === want;
  check('Save ▾ → Copy Path: the clipboard holds the absolute path of the file', same && path.isAbsolute(copied), `${copied} vs ${want}`);

  // Backups: the first save asks once; "save directly" writes no backup and is remembered.
  const bakDir = path.join(WORK, '.htmldeck_bak');
  const baks = () => (fs.existsSync(bakDir) ? fs.readdirSync(bakDir) : []).filter(n => n.startsWith('struct.html.')).length;
  await s.page.evaluate(() => localStorage.removeItem('htmldeck_backups'));
  const before = baks();
  await s.typeAtEnd('#c1 h3', ' B1');
  await s.saveKey();
  const asked = await s.page.locator('#modal-backup.show').waitFor({ timeout: 3000 }).then(() => true, () => false);
  await s.page.click('#modal-backup [data-act="direct"]');
  await s.waitSaved();
  check('first save asks about backups; "save directly" writes no backup', asked && baks() === before && disk('struct.html').includes(' B1'));
  await s.typeAtEnd('#c1 h3', ' B2');
  await s.saveKey();
  await s.waitSaved();
  await s.page.click('#btn-export');
  check('the choice is remembered: no second question, no backup, the menu box unticked',
    !(await s.page.isVisible('#modal-backup')) && baks() === before && !(await s.page.isChecked('#save-backup')));
  await s.page.click('#save-backup');
  await s.page.keyboard.press('Escape');
  await s.page.mouse.click(5, 400);
  await s.typeAtEnd('#c1 h3', ' B3');
  await s.saveKey();
  await s.waitSaved();
  check('ticking the box in Save ▾ turns backups back on', baks() === before + 1);
  await s.close();

  // PDF: the print copy opens in its own tab and asks to print; one page per slide.
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await ctx.addInitScript(() => { window.print = () => { window.__printed = true; }; window.close = () => {}; });
  const pg = await ctx.newPage();
  await pg.goto(`${url}/?file=${encodeURIComponent(wpath('deck.html'))}`);
  await pg.waitForFunction(() => document.body.dataset.docState === 'ready');
  await pg.click('#btn-export');
  const tab = ctx.waitForEvent('page');
  await pg.click('#pop-export [data-x="pdf"]');
  const pdfTab = await tab;
  const printed = await pdfTab.waitForFunction(() => window.__printed === true, null, { timeout: 20000 }).then(() => true, () => false);
  const pdf = (await pdfTab.pdf({ preferCSSPageSize: true, printBackground: true })).toString('latin1');
  const pages = (pdf.match(/\/Type\s*\/Page[^s]/g) || []).length;
  check('PDF: print tab asks to print, 3 slides → 3 pages, no script left in the print copy',
    printed && pages === 3 && (await pdfTab.title()) === 'deck' && !(await pdfTab.evaluate(() => window.__fixtureRan)), `printed=${printed} pages=${pages}`);
  await ctx.close();
}

async function conflict(browser, url) {
  section('saving when the file changed on disk (409)');
  const f = 'crlf.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.typeAtEnd('td >> text=Cell zeta', '!');
  const mine = original.replace('Cell zeta<', 'Cell zeta!<');
  check('CRLF: edit a cell, \\r\\n kept, no tbody inserted', (await s.content()) === mine);
  const theirs = original.replace('Para eta', 'Para eta (changed outside)');
  fs.writeFileSync(path.join(WORK, f), theirs);

  await s.saveKey();
  await s.page.waitForSelector('#modal-conflict.show');
  check('409: conflict modal shown, disk keeps the outside version, still dirty', disk(f) === theirs && (await s.dirty()));
  await s.page.click('#modal-conflict [data-act="cancel"]');
  check('cancel: modal closes, disk unchanged, still dirty', !(await s.page.isVisible('#modal-conflict.show')) && disk(f) === theirs && (await s.dirty()));

  await s.saveKey();
  await s.page.waitForSelector('#modal-conflict.show');
  await s.page.click('#modal-conflict [data-act="force"]');
  await s.waitSaved();
  check('overwrite: disk == the editor\'s version', disk(f) === mine, firstDiff(disk(f), mine));
  await s.close();
}

async function rewriteFallback(browser, url) {
  section('no in-place patch → ask before rewriting the whole file');
  const f = 'rewrite.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.typeAtEnd('#b', '?');
  await s.content();
  await s.undo();
  let c = await s.content();
  check('edit then undo to clean: the download is still the original file (no rewrite)', c === original && !(await s.dirty()), firstDiff(c, original));
  await s.typeAtEnd('#b', '!');
  const full = await s.content();
  check('the save is a full serialization: has the edit, normalized elsewhere too', full.includes('Para beta!') && full !== original && !full.includes('class=box'), full.slice(0, 120));
  await s.saveKey();
  await s.page.waitForSelector('#modal-reformat.show');
  check('rewrite-whole-file modal shown, disk unchanged, still dirty', disk(f) === original && (await s.dirty()));
  await s.page.click('#modal-reformat [data-act="cancel"]');
  check('cancel: no save request, disk intact, still dirty', !(await s.page.isVisible('#modal-reformat.show')) && disk(f) === original && (await s.dirty()));
  await s.saveKey();
  await s.page.waitForSelector('#modal-reformat.show');
  await s.page.click('#modal-reformat [data-act="save"]');
  await s.waitSaved();
  check('"Save anyway": disk == the full serialization', disk(f) === full, firstDiff(disk(f), full));
  await s.close();
}

async function saveInFlight(browser, url) {
  section('editing while a save is in flight');
  const f = 'struct.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.typeAtEnd('#c1 p', ' A');
  let release, held = new Promise(r => { release = r; });
  let seen = 0;
  await s.page.route('**/api/save', async route => { seen++; await held; await route.continue(); });
  await s.saveKey();
  await s.page.waitForFunction(() => /saving/i.test(document.querySelector('#save-state').textContent), null, { timeout: 5000 }).catch(() => {});
  check('the save request is held', seen === 1);
  await s.undo();
  check('while saving: undo is blocked, with a message', /wait for it to finish/.test(await s.page.textContent('#toast')) && (await s.content()) === original.replace('First body text<', 'First body text A<'), await s.page.textContent('#toast'));
  await s.typeAtEnd('#c3 p', ' B');
  await s.content();  // commits the typed text while the save is still in flight
  release();
  await s.page.waitForFunction(() => !/saving/i.test(document.querySelector('#save-state').textContent), null, { timeout: 10000 });
  const first = original.replace('First body text<', 'First body text A<');
  const both = first.replace('Third body keyword<', 'Third body keyword B<');
  check('disk has the version at save time (A only)', disk(f) === first, firstDiff(disk(f), first));
  check('edits made while saving stay dirty, content has A and B', (await s.dirty()) && (await s.content()) === both);
  await s.page.unroute('**/api/save');
  await s.saveKey();
  await s.waitSaved();
  check('second save: disk has A and B, minimal diff', disk(f) === both, firstDiff(disk(f), both));
  await s.close();
}

async function failedStep(browser, url) {
  section('undo failing half way → restored, model and preview agree');
  const f = 'struct.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.page.goto(`${url}/?htmldeck-fault=step&file=${encodeURIComponent(wpath(f))}`);
  await s.waitReady(wpath(f));
  await s.page.click('#sb-find');
  await s.page.fill('#find-q', 'keyword');
  await s.page.waitForFunction(() => /2/.test(document.querySelector('#find-count').textContent));
  await s.page.fill('#find-r', 'term');
  await s.page.click('#find-all');
  await s.page.click('#find-close');
  const replaced = original.replaceAll('keyword', 'term');
  const seq = await s.seq();
  await s.undo();
  await s.waitReady(wpath(f), seq);
  const c = await s.content();
  check('after the failure: document is back to before the undo step', c === replaced, firstDiff(c, replaced));
  check('after the failure: preview matches the model ("term" shown, "keyword" not)', (await s.frame.locator('text=Second body term').count()) === 1 && (await s.frame.locator('text=keyword').count()) === 0);
  check('after the failure: still dirty, history reset, with a message', (await s.dirty()) && !(await s.canUndo()) && !(await s.canRedo()) && /failed half way/.test(await s.page.textContent('#toast')), await s.page.textContent('#toast'));
  await s.saveKey();
  await s.waitSaved();
  check('after the failure: saving writes that content', disk(f) === replaced, firstDiff(disk(f), replaced));
  await s.close();
}

async function failedSingleStep(browser, url) {
  section('a single undo op failing after writing the model → model restored');
  const f = 'carousel.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.page.goto(`${url}/?htmldeck-fault=single&file=${encodeURIComponent(wpath(f))}`);
  await s.waitReady(wpath(f));
  await s.typeAtEnd('p >> text=Card one', ' E');
  const edited = original.replace('Card one<', 'Card one E<');
  check('single op: edited', (await s.content()) === edited);
  const seq = await s.seq();
  await s.undo();
  await s.waitReady(wpath(f), seq);
  const c = await s.content();
  check('single op failure: model back to before the undo step (not stuck half way)', c === edited, firstDiff(c, edited));
  check('single op failure: preview matches the model, still dirty, with a message', (await s.frame.locator('text=Card one E').count()) === 1 && (await s.dirty()) && /failed half way/.test(await s.page.textContent('#toast')));
  await s.close();
}

async function draftRestore(browser, url) {
  section('restoring the draft after a page reload');
  const f = 'carousel.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.typeAtEnd('p >> text=Card two', ' draft');
  const edited = original.replace('Card two<', 'Card two draft<');
  // Autosave runs shortly after the last change; wait until the stored draft holds the edit.
  // Polled from Node: waitForFunction would treat the IndexedDB promise itself as truthy.
  const draftHasEdit = () => s.page.evaluate(() => new Promise(res => {
    const r = indexedDB.open('gs9_editor');
    r.onsuccess = () => { try { const q = r.result.transaction('drafts').objectStore('drafts').getAll(); q.onsuccess = () => res(q.result.some(d => d.content?.includes('Card two draft'))); q.onerror = () => res(false); } catch { res(false); } };
    r.onerror = () => res(false);
  }));
  let stored = false;
  for (let i = 0; i < 40 && !(stored = await draftHasEdit()); i++) await s.page.waitForTimeout(250);
  check('the draft is written to IndexedDB', stored);

  s.expectDialog('beforeunload', null, true, { optional: true });
  s.expectDialog('confirm', /carousel\.html/, true);
  await s.page.reload();
  await s.page.waitForFunction(() => document.querySelector('#btn-save').classList.contains('dirty') && document.body.dataset.docState === 'ready', null, { timeout: 20000 });
  const c = await s.content();
  check('restore: draft content, dirty, disk unchanged', c === edited && disk(f) === original, firstDiff(c, edited));
  await s.close();
}

async function language(browser, url) {
  section('language EN / VI / ZH / ZH-HANT');
  const s = await new Session(browser, url).start();
  await s.open(wpath('deck.html'));
  const label = () => s.page.evaluate(() => document.querySelector('#btn-save').textContent.trim());
  check('default EN: "Save" button', (await label()) === 'Save', await label());
  const attrs = () => s.page.evaluate(() => ({ title: document.querySelector('#btn-save').title, ph: document.querySelector('#find-q').placeholder, badge: document.querySelector('#mode-badge').textContent }));
  const en = await attrs();
  check('EN: title/placeholder/badge in English', /Save/.test(en.title) && /find|search/i.test(en.ph) && /Slide deck/.test(en.badge), JSON.stringify(en));
  for (const [lang, want, ph] of [['vi', 'Lưu', /Tìm/], ['zh', '保存', /[\u4e00-\u9fff]/], ['zh-Hant', '儲存', /[\u4e00-\u9fff]/]]) {
    await s.page.click('#btn-lang');
    await s.page.click(`#pop-lang .lang-opt[data-lang="${lang}"]`);
    const a = await attrs();
    check(`${lang}: "${want}" button, title/placeholder/badge follow`, (await label()) === want && a.title !== en.title && ph.test(a.ph) && !/Slide deck/.test(a.badge), `${await label()} ${JSON.stringify(a)}`);
  }
  await s.page.reload();
  await s.waitReady(wpath('deck.html'));
  check('reload keeps Traditional Chinese', (await label()) === '儲存' && await s.page.getAttribute('html', 'lang') === 'zh-Hant', await label());
  await s.close();
  // First visit from a Vietnamese browser: the editor starts in Vietnamese.
  const ctx = await browser.newContext({ locale: 'vi-VN' });
  const pg = await ctx.newPage();
  await pg.goto(`${url}/?file=${encodeURIComponent(wpath('deck.html'))}`);
  await pg.waitForFunction(() => document.body.dataset.docState === 'ready');
  const viLabel = await pg.evaluate(() => document.querySelector('#btn-save').textContent.trim());
  check('first visit, vi-VN browser: Vietnamese UI', viLabel === 'Lưu', viLabel);
  await ctx.close();
}

async function mutating(browser, url) {
  section('pages whose scripts change the DOM at runtime');
  const f = 'mutating.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  check('the page\'s script runs in the preview', (await s.frame.locator('#counter').textContent()) === '0' && (await s.frame.locator('.gen').count()) === 1);
  let c = await s.content();
  check('no-op: runtime changes are not saved (style, generated nodes, text)', c === original, firstDiff(c, original));

  await s.typeAtEnd('#static', '!');
  c = await s.content();
  const want = original.replace('>Static heading<', '>Static heading!<');
  check('edit a node with runtime style: only the text changes, no opacity leaks', c === want, firstDiff(c, want));
  await s.undo();

  const toastText = () => s.page.textContent('#toast');
  const editable = sel => s.frame.locator(sel).first().evaluate(e => e.isContentEditable);

  await s.frame.locator('.gen').click();
  await s.page.keyboard.type('X');
  check('script-generated node: not editable, not dirty, with the reason', !(await s.dirty()) && (await s.content()) === original && /script/i.test(await toastText()), await toastText());

  await s.clickText('#counter');
  check('node whose text a script changed (count-up 42→0): no edit mode, with the reason', !(await editable('#counter')) && /changed this block/.test(await toastText()), await toastText());
  await s.page.keyboard.type('7');
  c = await s.content();
  check('count-up: typing does not reach the file (no more "07" saves)', c === original && !(await s.dirty()), firstDiff(c, original));

  await s.frame.locator('#host').click({ position: { x: 5, y: 5 } });
  check('block with script-injected children: text editing locked', !(await editable('#host')) && /injected/.test(await toastText()), await toastText());

  await s.frame.locator('#list li', { hasText: 'Duplicated item' }).nth(1).click();
  check('same-id clone inserted before the original: both locked (ambiguous)', !(await s.frame.locator('#list li').nth(0).evaluate(e => e.isContentEditable)) && !(await s.frame.locator('#list li').nth(1).evaluate(e => e.isContentEditable)) && /duplicated/.test(await toastText()), await toastText());

  await s.typeAtEnd('#ws', '!');
  c = await s.content();
  const wsWant = original.replace('C</p>\n<p id="later">', 'C!</p>\n<p id="later">');
  check('NBSP / entity / double space: not wrongly locked, only the text changes', c === wsWant, firstDiff(c, wsWant));
  await s.undo();

  await s.typeAtEnd('#later', ' typed');
  await s.frame.locator('body').evaluate(() => window.mutateLater());
  await s.page.keyboard.type('!');
  c = await s.content();
  check('script changes the text while typing: nothing saved, file content restored', c === original && !(await s.dirty()), firstDiff(c, original));
  check('… with a message and a button to copy what was typed', /while you typed/.test(await toastText()) && (await s.page.locator('#toast .t-act').count()) === 1, await toastText());
  await s.page.click('#toast .t-act');
  const clip = await s.page.evaluate(() => navigator.clipboard.readText());
  check('the copy button gives what the user typed (not the script\'s text)', clip.includes('Later text typed') && !clip.includes('Changed by script'), JSON.stringify(clip));

  await s.typeAtEnd('#later2', ' u');
  await s.frame.locator('body').evaluate(() => window.synthInput());
  await s.page.keyboard.type('!');
  c = await s.content();
  check('script dispatching a fake input: not taken for the user, "hacked" not saved', c === original && c.includes('<p id="later2">Second later</p>'), firstDiff(c, original));

  await s.typeAtEnd('#echo', 'X');
  c = await s.content();
  check('page handler inserting a node as the user types: detected, not saved', c === original && c.includes('<p id="echo">Echo text</p>'), firstDiff(c, original));

  await s.typeAtEnd('#echo2', 'Y');
  c = await s.content();
  check('capture listener on the page\'s window inserting a node as the user types: detected, not saved', c === original && c.includes('<p id="echo2">Window echo</p>'), firstDiff(c, original));
  await s.close();
}

// The printed link is the way in: a browser without its key gets a page that says so, never the
// editor or the API; with it, the editor opens at an address that no longer shows the key.
async function sessionKey(browser, server) {
  section('session key: only the printed link opens the editor and its API');
  const ctx = await browser.anonymousContext();
  const pg = await ctx.newPage();
  const errors = [];
  pg.on('pageerror', e => errors.push(e.message));
  await pg.goto(server.url + '/');
  await pg.waitForFunction(() => /session key/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
  check('no key: the editor says to open the printed link', /HTML Deck printed|htmldeck printed/.test(await pg.textContent('#toast')), await pg.textContent('#toast'));
  const api = await pg.evaluate(() => fetch('/api/config').then(r => r.status));
  check('no key: the API refuses', api === 403, String(api));
  const res = await pg.goto(server.link.replace(/key=[\w-]+/, 'key=guess'));
  check('a wrong key: a page says to open the printed link, no editor', res.status() === 403 && /HTMLDECK_URL/.test(await pg.textContent('body')) && !(await pg.locator('#frame').count()));
  await pg.goto(`${server.link}&file=${encodeURIComponent(wpath('deck.html'))}`);
  await pg.waitForFunction(p => document.body.dataset.docState === 'ready' && document.body.dataset.docPath === p, wpath('deck.html'), { timeout: 30000 });
  check('the printed link (+ ?file): the editor opens that file, the key gone from the address', !/key=/.test(pg.url()) && /file=/.test(pg.url()), pg.url());
  check('the key is not a cookie (a cookie of 127.0.0.1 goes to every port)', !(await ctx.cookies()).length);
  const pg2 = await ctx.newPage();
  pg2.on('pageerror', e => errors.push(e.message));
  await pg2.goto(server.url + '/');
  await pg2.waitForFunction(() => document.body.dataset.docState === 'ready', null, { timeout: 30000 });
  check('the plain address works afterwards in that browser (another tab too)', true);
  check('no JS errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

async function bootOrder(browser) {
  section('which file opens at start: ?file > --file > last file > default');
  const explicit = await startServer(['--file', path.join(WORK, 'deck.html')]);
  try {
    const s = await new Session(browser, explicit.url).start();
    await s.page.goto(explicit.url + '/');
    await s.waitReady(wpath('deck.html'));
    check('--file: opens the file given', true);
    await s.open(wpath('struct.html'));
    await s.page.goto(explicit.url + '/');
    await s.waitReady(wpath('deck.html'));
    check('--file beats the last file', true);
    await s.page.goto(`${explicit.url}/?file=${encodeURIComponent(wpath('report.html'))}`);
    await s.waitReady(wpath('report.html'));
    check('?file beats --file', true);
    await s.close();
  } finally { await stopServer(explicit); }

  const plain = await startServer();
  try {
    const s = await new Session(browser, plain.url).start();
    await s.open(wpath('carousel.html'));
    await s.page.goto(plain.url + '/');
    await s.waitReady(wpath('carousel.html'));
    check('no --file: reopens the last file', true);
    await s.page.evaluate(p => localStorage.setItem('gs9_editor_last_file', p), wpath('missing.html'));
    await s.page.goto(plain.url + '/');
    // No --file and the last file is gone: nothing to fall back to, the file list opens.
    await s.page.waitForFunction(() => { const p = document.querySelector('#panel'); return p.classList.contains('open') && p.dataset.view === 'files'; }, null, { timeout: 15000 });
    const cfg = await s.page.evaluate(() => fetch('/api/config', { headers: { 'X-HtmlDeck-Key': localStorage.getItem('htmldeck_session_key') } }).then(r => r.json()));
    check('last file gone, no --file: opens the file list', cfg.default_path === null);
    await s.close();
  } finally { await stopServer(plain); }
}

// Present runs in its own iframe built from the model; the edit iframe (and undo) stays put.
async function present(browser, url) {
  section('present: own iframe, keys go to the deck, undo kept, nothing leaks into the save');
  // Own copy: earlier scenarios save into deck.html.
  const f = 'present-deck.html';
  fs.copyFileSync(path.join(FIX, 'deck.html'), path.join(WORK, f));
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  const pf = () => s.page.frameLocator('.present-frame');
  const pEval = async (fn, arg) => (await s.presentFrame()).evaluate(fn, arg);
  const waitActive = () => s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  const waitGone = () => s.page.waitForFunction(() => !document.querySelector('.present-frame') && !document.body.dataset.presentState, null, { timeout: 10000 });
  const pIndex = () => s.page.evaluate(() => document.body.dataset.presentIndex);

  await s.frame.locator('#t1').evaluate(n => { n.__mark = 1; });
  await s.typeAtEnd('#t1', ' P');
  // Still typing (not committed) when present starts: the edit must be in the present copy.
  await s.page.click('#btn-present');
  await waitActive();
  check('present: a second iframe, the edit iframe stays', (await s.page.locator('.present-frame').count()) === 1 && (await s.page.locator('#frame').count()) === 1);
  // Presenting runs on the preview origin: no way to the editor's DOM or API from there.
  const iso = await pEval(async ([editor, file]) => {
    let parentBlocked = false;
    try { void parent.document.body; } catch { parentBlocked = true; }
    const st = await fetch(editor + '/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file, content: '<p>pwn</p>', force: true }) }).then(r => r.status, () => 'blocked');
    return { origin: location.origin, parentBlocked, st };
  }, [url, wpath(f)]);
  check('present: runs on its own origin, cannot reach the editor DOM/API, file unchanged', iso.origin !== url && iso.parentBlocked && iso.st !== 200 && disk(f) === original, JSON.stringify(iso));
  check('present: text being typed shows in the presentation', (await pf().locator('#t1').textContent()) === 'Alpha title P');
  check('present: the presentation <html> has ed-presenting, the edit iframe does not',
    await pEval(() => document.documentElement.classList.contains('ed-presenting')) &&
    !(await s.frame.locator('html').evaluate(h => h.classList.contains('ed-presenting'))));

  await s.page.keyboard.press('ArrowRight');
  await s.page.waitForFunction(() => document.body.dataset.presentIndex === '1', null, { timeout: 5000 }).catch(() => {});
  check('present: → to slide 2 (keys reach the presentation iframe)', (await pIndex()) === '1' && (await pf().locator('text=Beta heading').isVisible()) && !(await pf().locator('#t1').isVisible()));
  await pf().locator('text=Beta heading').click();
  await s.page.waitForFunction(() => document.body.dataset.presentIndex === '2', null, { timeout: 5000 }).catch(() => {});
  check('present: click the background → slide 3', (await pIndex()) === '2' && (await pf().locator('text=Delta heading').isVisible()));
  check('present: the editor does not change slide while presenting', (await s.page.textContent('#page-count')).trim() === '1 / 3');

  await s.page.keyboard.press('Escape');
  await waitGone();
  check('leave present: the editor is on the slide being shown (3 / 3)', (await s.page.textContent('#page-count')).trim() === '3 / 3');
  check('leave present: nodes in the edit iframe are the same nodes', await s.frame.locator('#t1').evaluate(n => n.__mark === 1));
  const v = original.replace('>Alpha title<', '>Alpha title P<');
  let c = await s.content();
  check('after present: the save has only the edit, no present class/attr leaks', c === v, firstDiff(c, v));
  await s.undo();
  c = await s.content();
  check('after present: undo still reverts the edit made before presenting', c === original && !(await s.dirty()), firstDiff(c, original));
  await s.redo();
  c = await s.content();
  check('after present: redo still there', c === v, firstDiff(c, v));

  // Ctrl+S from inside the present frame saves the model and keeps presenting.
  await s.page.click('#btn-present');
  await waitActive();
  await s.page.keyboard.press('Control+s');
  await s.waitSaved();
  check('Ctrl+S while presenting: saves the model, still presenting', disk(f) === v && (await s.page.locator('.present-frame').count()) === 1, firstDiff(disk(f), v));
  await s.page.keyboard.press('Escape');
  await waitGone();
  // Toggled twice in a row: the second click lands while the first session is still staging.
  await s.page.evaluate(() => { const b = document.querySelector('#btn-present'); b.click(); b.click(); });
  await s.page.waitForTimeout(600);
  check('present clicked twice in a row: no session left hanging', (await s.page.locator('.present-frame').count()) === 0 && !(await s.page.evaluate(() => document.body.dataset.presentState)));
  await s.close();

  const k = 'present-keys.html';
  const s2 = await new Session(browser, url).start();
  await s2.open(wpath(k));
  const pf2 = () => s2.page.frameLocator('.present-frame');
  const p2 = async fn => (await s2.presentFrame()).evaluate(fn);
  check('edit iframe: the deck script runs without ed-presenting', !/ed-presenting/.test(await s2.frame.locator('html').evaluate(() => window.__classAtRun)));
  await s2.page.click('#btn-present');
  await s2.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  check('present: the deck script sees ed-presenting from the start', /ed-presenting/.test(await p2(() => window.__classAtRun)));
  await s2.page.keyboard.press('x');
  await s2.page.keyboard.press('ArrowRight');
  await s2.page.waitForFunction(() => document.body.dataset.presentIndex === '1', null, { timeout: 5000 }).catch(() => {});
  const keys = await p2(() => window.__keys.join(','));
  check('present: the deck gets its keys (x, ArrowRight) and slides still change', keys === 'x,ArrowRight' && (await s2.page.evaluate(() => document.body.dataset.presentIndex)) === '1', keys);
  check('present: a slide the author set to display:none shows on its turn', await pf2().locator('#p2').isVisible());
  await s2.page.keyboard.press('ArrowLeft');
  await s2.page.waitForFunction(() => document.body.dataset.presentIndex === '0', null, { timeout: 5000 }).catch(() => {});
  await pf2().locator('#act').click();
  await s2.page.waitForTimeout(200);
  check('present: clicking a deck button does not change slide', (await p2(() => window.__acts)) === 1 && (await s2.page.evaluate(() => document.body.dataset.presentIndex)) === '0');
  await s2.page.keyboard.press('Escape');
  await s2.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
  c = await s2.content();
  check('present-keys: no-op sau present byte-identical', c === disk(k), firstDiff(c, disk(k)));
  await s2.close();

  // Untrusted (a file dropped in from outside the workspace): present runs without its scripts.
  const s3 = await new Session(browser, url).start();
  await s3.page.goto(`${url}/?file=${encodeURIComponent(wpath(f))}`);
  await s3.waitReady(wpath(f));
  const seq = await s3.seq();
  await s3.page.setInputFiles('#file-input', path.join(WORK, k));
  await s3.page.waitForFunction(([sq]) => document.body.dataset.docState === 'ready' && +document.body.dataset.docSeq > sq, [seq], { timeout: 30000 });
  await s3.page.click('#btn-present');
  await s3.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  const ran = await (await s3.presentFrame()).evaluate(() => window.__ran === true);
  await s3.page.keyboard.press('ArrowRight');
  await s3.page.waitForFunction(() => document.body.dataset.presentIndex === '1', null, { timeout: 5000 }).catch(() => {});
  check('file outside the workspace: present runs no document script, navigation still works', !ran && (await s3.page.evaluate(() => document.body.dataset.presentIndex)) === '1');
  await s3.page.keyboard.press('Escape');
  await s3.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
  // Staging that never answers still ends inside the session's deadline, with a message.
  await s3.page.route('**/api/preview', () => {});
  await s3.page.click('#btn-present');
  await s3.page.waitForFunction(() => !document.body.dataset.presentState, null, { timeout: 15000 }).catch(() => {});
  check('/api/preview hangs: present gives up after the timeout, with an error',
    !(await s3.page.evaluate(() => document.body.dataset.presentState)) && /presenting/.test(await s3.page.textContent('#toast')), await s3.page.textContent('#toast'));
  await s3.page.unroute('**/api/preview');
  await s3.close();
}

// Reveal.js deck: the edit preview intercepts Reveal's runtime; present runs it.
async function reveal(browser, url) {
  section('Reveal: runtime blocked while editing, vertical leaves, notes, locks outside the subset, present with real Reveal');
  const f = 'reveal.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  const count = async () => (await s.page.textContent('#page-count')).trim();
  check('open: slide mode, 6 leaves (the vertical stack splits in 2)', /slide/i.test(await s.page.textContent('#mode-badge')) && (await count()) === '1 / 6', await count());
  let c = await s.content();
  check('no-op: byte-identical', c === original, firstDiff(c, original));
  const rt = await s.frame.locator('html').evaluate(() => ({ st: window.__htmldeckReveal, ready: document.querySelector('.reveal').classList.contains('ready'), present: !!document.querySelector('.slides section.present') }));
  check('edit view: Reveal.initialize intercepted (not ready, no present class)', rt.st?.intercepted && rt.st?.initCalls === 1 && !rt.ready && !rt.present, JSON.stringify(rt));
  const merged = await s.frame.locator('html').evaluate(() => { Reveal.configure({ width: 1200, center: false }); Reveal.initialize({ controls: false }); return window.__htmldeckReveal.config; });
  check('stub: configure() before initialize() is merged, not overwritten', merged.width === 1200 && merged.center === false, JSON.stringify(merged));
  await s.select('#frag');
  await s.frame.locator('#frag').press('Escape');
  await s.page.click('#tb-fx');
  const fragOpt = await s.page.$eval('.fx-tile[data-preset="fade-in"]', o => ({ disabled: o.disabled, title: o.title }));
  check('FX on a Reveal fragment: not offered, with the reason', fragOpt.disabled && /fragment/.test(fragOpt.title) && (await s.content()) === original, JSON.stringify(fragOpt));
  await s.page.keyboard.press('Escape');
  check('edit view: fragments shown for editing', (await s.frame.locator('#frag').evaluate(e => getComputedStyle(e).opacity)) === '1');
  const top = await s.frame.locator('#s1').evaluate(e => parseFloat(getComputedStyle(e).top));
  check('edit view: slide vertically centred like Reveal (top > 0)', top > 50, String(top));
  const bg = await s.frame.locator('.reveal').evaluate(e => getComputedStyle(e).backgroundColor);
  check('edit view: data-background-color shown', bg === 'rgb(18, 52, 86)', bg);
  const thumbBg = await s.page.frameLocator('#filmstrip .thumb >> nth=1 >> iframe').locator('body').evaluate(b => getComputedStyle(b).backgroundColor).catch(e => e.message);
  check('thumbnail: Reveal theme styles applied (dark background)', /^rgb\((\d+), \1, \1\)$/.test(thumbBg) && parseInt(thumbBg.slice(4)) < 60, thumbBg);

  await s.typeAtEnd('#r1', ' X');
  await s.frame.locator('#r1').press('Escape');
  let want = original.replace('>Reveal one<', '>Reveal one X<');
  c = await s.content();
  check('edit slide 1 text: only the text changes', c === want, firstDiff(c, want));
  await s.page.click('#sb-next');
  check('slide 2 = first vertical leaf', (await count()) === '2 / 6' && (await s.frame.locator('#r2a').isVisible()));
  await s.typeAtEnd('#r2a', '!');
  await s.frame.locator('#r2a').press('Escape');
  want = want.replace('>Down A<', '>Down A!<');
  c = await s.content();
  check('edit text in a vertical leaf: only the text changes', c === want, firstDiff(c, want));

  await s.page.click('#sb-next');
  await s.page.click('#sb-notes');
  check('notes data-notes: read from the attribute', (await s.page.inputValue('#notes-text')) === 'Attr note');
  await s.page.fill('#notes-text', 'Attr note 2');
  await s.page.locator('#notes-text').blur();
  want = want.replace('data-notes="Attr note"', 'data-notes="Attr note 2"');
  c = await s.content();
  check('notes data-notes: only the attribute changes', c === want, firstDiff(c, want));
  await s.page.click('#sb-prev'); await s.page.click('#sb-prev');
  check('notes aside: read from aside.notes', (await s.page.inputValue('#notes-text')) === 'Note one');
  await s.page.click('#sb-notes');

  // Slide 5 (auto-animate): duplicating the data-id box is refused.
  for (let i = 0; i < 4; i++) await s.page.click('#sb-next');
  await s.frame.locator('#s4 .box').click({ modifiers: ['Alt'], position: { x: 6, y: 6 } });
  await s.page.keyboard.press('Control+d');
  c = await s.content();
  check('auto-animate: duplicating a block with data-id is refused, with the reason', c === want && /auto-animate/.test(await s.page.textContent('#toast')), await s.page.textContent('#toast'));
  await s.page.keyboard.press('Escape');
  await s.page.click('#sb-next');
  await s.frame.locator('#s5 textarea').click({ modifiers: ['Alt'] });
  await s.page.keyboard.press('Delete');
  c = await s.content();
  check('markdown: cannot delete, with the reason', c === want && /Markdown/.test(await s.page.textContent('#toast')), await s.page.textContent('#toast'));
  await s.page.keyboard.press('Escape');
  await s.page.click('#sb-notes');
  check('markdown: notes in a markdown slide are not editable', await s.page.isDisabled('#notes-text'));
  await s.page.click('#sb-notes');

  // Present with the deck's own Reveal: starts on the current leaf, Reveal navigates.
  const pf = () => s.page.locator('.present-frame');
  const idx = () => s.page.evaluate(() => document.body.dataset.presentIndex);
  const waitIdx = v => s.page.waitForFunction(v => document.body.dataset.presentIndex === v, v, { timeout: 5000 }).catch(() => {});
  await s.page.click('#filmstrip .thumb >> nth=1');
  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  const live = await (await s.presentFrame()).evaluate(() => ({ ready: document.querySelector('.reveal').classList.contains('ready'), i: window.Reveal.getIndices() }));
  check('present: warns that Markdown slides split into several pages', /split/.test(await s.page.textContent('#toast')), await s.page.textContent('#toast'));
  check('present: real Reveal initialized, starts on the vertical leaf (h1 v0)', live.ready && live.i.h === 1 && live.i.v === 0 && (await idx()) === '1', JSON.stringify(live));
  check('present: the edited text is in the presentation', (await s.page.frameLocator('.present-frame').locator('#r2a').textContent()) === 'Down A!');
  await s.page.keyboard.press('ArrowDown');
  await waitIdx('2');
  check('present: ↓ (Reveal) to vertical leaf 2', (await idx()) === '2');
  await s.page.keyboard.press('ArrowRight');
  await waitIdx('4');
  check('present: → skips the hidden slide, reaches auto-animate (leaf 5)', (await idx()) === '4', await idx());
  await s.page.keyboard.press('Escape');
  await s.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
  check('leave present: the editor is on leaf 5', (await count()) === '5 / 6');
  c = await s.content();
  check('after present: the save has the edits, no Reveal runtime leaks', c === want, firstDiff(c, want));

  await s.page.click('#filmstrip .thumb >> nth=3');
  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  check('present from a hidden slide: starts on the next leaf Reveal has', (await idx()) === '4', await idx());
  await s.page.keyboard.press('Escape');
  await s.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
  await s.close();

  // ES module Reveal: not interceptable → the edit view is read-only, present still works.
  const m = 'reveal-esm.html';
  const s2 = await new Session(browser, url).start();
  await s2.open(wpath(m));
  await s2.page.waitForTimeout(300);
  check('Reveal ESM: says read-only', /read-only/.test(await s2.page.textContent('#toast')), await s2.page.textContent('#toast'));
  await s2.frame.locator('#m1').click({ force: true });
  await s2.page.keyboard.type('Z');
  c = await s2.content();
  check('Reveal ESM: typing edits nothing, file intact', c === disk(m) && !(await s2.dirty()), firstDiff(c, disk(m)));
  await s2.fxTimeline();
  check('Reveal ESM: auto-animate is off and says the file is read-only, nothing changed',
    await s2.page.$eval('#fx-auto', b => b.disabled) && /read-only/.test(await s2.page.textContent('#fx-auto-why')) && (await s2.content()) === disk(m), await s2.page.textContent('#fx-auto-why'));
  await s2.page.click('.rail-item[data-panel="effects"]');
  await s2.page.click('#btn-present');
  await s2.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 }).catch(() => {});
  check('Reveal ESM: present still works (no index sync)', (await s2.page.evaluate(() => document.body.dataset.presentState)) === 'active');
  await s2.page.keyboard.press('Escape');
  await s2.close();
}

// Effects: data-fx attributes from the editor, an opt-in runtime block, present playback.
async function effects(browser, url) {
  section('FX: assign effects, preview, opt-in FX, runs when presenting, clean dispose');
  const f = 'fx.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  const frameAnims = () => s.frame.locator('html').evaluate(() => document.getAnimations().length);
  const setFx = async (sel, preset, extra = {}, position) => {
    await s.frame.locator(sel).click({ modifiers: ['Alt'], position });
    if (await s.page.isHidden('#fx-tiles')) await s.page.click('#tb-fx');
    await s.page.click(`.fx-tile[data-preset="${preset}"]`);
    if (extra.delay) await s.page.click(`#fx-delay-chips [data-v="${extra.delay}"]`);
    if (extra.oneByOne) await s.page.click('#fx-stagger-on');
  };
  await s.page.click('#sb-next');
  await setFx('#f2', 'fade-up', { delay: '200' });
  let want = original.replace('<p id="f2" class="moved">', '<p id="f2" class="moved" data-fx="fade-up" data-fx-delay="200">');
  let c = await s.content();
  check('assign fade-up + delay: only data-fx* added', c === want, firstDiff(c, want));
  await s.page.click('#fx-preview');
  check('preview: the node animates in the edit view', (await frameAnims()) > 0);
  await s.page.keyboard.press('Escape');
  await s.page.click('#sizer', { position: { x: 5, y: 5 } }).catch(() => {});
  await s.page.waitForTimeout(100);
  check('deselect: preview cancelled, no animation left in the edit view', (await frameAnims()) === 0);
  await s.undo();
  c = await s.content();
  check('undo: the delay first (its own step), the effect stays', c === original.replace('<p id="f2" class="moved">', '<p id="f2" class="moved" data-fx="fade-up">'), firstDiff(c, original));
  await s.undo();
  c = await s.content();
  check('undo again: the effect goes, back to the file', c === original, firstDiff(c, original));
  await s.redo();
  await s.redo();

  await s.page.click('#filmstrip .thumb >> nth=2');
  await s.frame.locator('#f3').click({ modifiers: ['Alt'] });
  if (await s.page.isHidden('#fx-tiles')) await s.page.click('#tb-fx');
  const f3 = await s.page.$eval('.fx-tile[data-preset="count-up"]', o => ({ disabled: o.disabled, title: o.title }));
  check('count-up on text without a number: not offered, with the reason', f3.disabled && /Count up/.test(f3.title) && !(await s.content()).includes('id="f3" data-fx'), JSON.stringify(f3));
  await s.page.keyboard.press('Escape');
  await s.page.click('#filmstrip .thumb >> nth=1');
  await setFx('#num', 'count-up');
  await s.page.click('#fx-preview');
  check('count-up preview: writes no text (previews as a fade)', (await s.frame.locator('#num').textContent()) === '1.250,5 ₫' && (await frameAnims()) > 0);
  await setFx('#list', 'fade-in', { oneByOne: true }, { x: 8, y: 6 });   // the list's padding, not an item
  want = want.replace('<p id="num">', '<p id="num" data-fx="count-up">').replace('<ul id="list">', '<ul id="list" data-fx="fade-in" data-fx-stagger="120">');
  c = await s.content();
  check('count-up + stagger: right attributes', c === want, firstDiff(c, want));

  await s.fxTimeline();
  const items = await s.page.locator('#fx-list .fx-item').count();
  check('effects panel: lists the slide\'s 3 effects', items === 3, String(items));
  const listText = await s.page.textContent('#fx-list');
  check('slide timeline: effects by name and timing in words (Rise · after 0.2 s, one by one)', /Rise/.test(listText) && /after 0\.2 s/.test(listText) && /one by one/.test(listText), listText);
  await s.page.click('#fx-tabs [data-tab="effects"]');

  // Enable FX in the file: one script block, inert in the edit frame.
  await s.page.click('#fx-doc-on');
  await s.page.click('#fx-modal-ok');
  const withFx = await s.content();
  const block = withFx.match(/<script data-htmldeck-fx="\d+">[\s\S]*?<\/script>/);
  check('enable FX: adds exactly one script block, the rest unchanged', !!block && withFx.split('data-htmldeck-fx=').length === 2 && withFx.replace(block[0], '') === want, block ? firstDiff(withFx.replace(block[0], ''), want) : 'no block');
  const inert = await s.frame.locator('html').evaluate(() => ({ type: document.querySelector('script[data-htmldeck-fx]')?.type, fx: !!window.__htmldeckFx, anims: document.getAnimations().length }));
  check('edit view: FX script inert, runtime does not run', inert.type === 'text/x-htmldeck-inert' && !inert.fx && inert.anims === 0, JSON.stringify(inert));
  await s.saveKey();
  await s.waitSaved();

  // Present: effects run on the current slide only; dispose leaves nothing behind.
  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  const pf = s.page.locator('.present-frame');
  const pe = async fn => (await s.presentFrame()).evaluate(fn);
  const early = await pe(() => ({ n: document.getAnimations().length, endOpacity: document.getAnimations().map(a => a.effect.getKeyframes().at(-1).opacity).filter(Boolean), num: document.querySelector('#num').textContent, runtimes: document.querySelectorAll('script[data-htmldeck-fx]').length }));
  check('present: slide 2 runs its effects, count-up is counting', early.n > 0 && early.num !== '1.250,5 ₫', JSON.stringify(early));
  check('present: fade ends at the author\'s opacity (not 0 → 0)', early.endOpacity.length > 0 && early.endOpacity.every(o => o === '1'), JSON.stringify(early.endOpacity));
  await s.page.waitForTimeout(1600);
  const late = await pe(() => ({ n: document.getAnimations().length, num: document.querySelector('#num').textContent, wait: document.querySelectorAll('[data-ed-cur] .fx-wait').length }));
  check('present: effects done → no animation, original text, nothing left hidden', late.n === 0 && late.num === '1.250,5 ₫' && late.wait === 0, JSON.stringify(late));
  for (const k of ['End', 'Home', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowRight']) await s.page.keyboard.press(k);
  await s.page.waitForTimeout(100);
  const fast = await pe(() => document.getAnimations().filter(a => !a.effect.target.closest('[data-ed-cur]')).length);
  check('fast jumps: slides not shown have no animation', fast === 0, String(fast));
  const gone = await pe(() => { window.__htmldeckFx.dispose(); return { n: document.getAnimations().length, wait: document.querySelectorAll('.fx-wait').length, on: document.documentElement.classList.contains('fx-on'), num: document.querySelector('#num').textContent }; });
  check('dispose: no animation, no FX class, original text', gone.n === 0 && gone.wait === 0 && !gone.on && gone.num === '1.250,5 ₫', JSON.stringify(gone));
  await s.page.keyboard.press('Escape');
  await s.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });

  // The saved file runs its effects on its own; reduced motion shows everything at once.
  for (const reducedMotion of ['no-preference', 'reduce']) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion });
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', e => errs.push(e.message));
    await pg.goto(`${url}/${wpath(f)}`);
    await pg.locator('#f2').scrollIntoViewIfNeeded();
    await pg.waitForTimeout(150);
    const st = await pg.evaluate(() => ({ fx: !!window.__htmldeckFx, on: document.documentElement.classList.contains('fx-on'), n: document.getAnimations().length }));
    check(`standalone file (${reducedMotion}): ${reducedMotion === 'reduce' ? 'no animation, nothing hidden' : 'runtime runs when scrolled into view'}`,
      st.fx && !errs.length && (reducedMotion === 'reduce' ? !st.on && st.n === 0 : st.on && st.n > 0), JSON.stringify(st) + errs.join(' | '));
    await ctx.close();
  }

  // Disable FX: back to the file without the block.
  await s.page.click('#filmstrip .thumb >> nth=1');
  await s.select('#f2');
  await s.frame.locator('#f2').press('Escape');
  await s.page.click('#tb-fx');
  await s.page.click('#fx-doc-on');
  c = await s.content();
  check('disable FX: removes exactly the block added', c === want, firstDiff(c, want));
  await s.close();
}

// FX modules: version mismatch hint, picker by category, "Animate this slide".
async function fxModules(browser, url) {
  section('FX modules: a preset no version knows does not claim Update FX fixes it');
  {
    const t = await new Session(browser, url).start();
    await t.open(wpath('fx-typo.html'));
    await t.frame.locator('#t1').click({ modifiers: ['Alt'] });
    await t.page.click('#tb-fx');
    const st = await t.page.textContent('#fx-doc-state');
    check('unknown preset in a v2 file: "older FX", not "needs Update FX"', !/Update FX to play/.test(st) && /older/.test(st), st);
    await t.close();
  }
  section('FX modules: a v3 file using a v4 preset asks for the update; refusals of the v4 presets');
  {
    const t = await new Session(browser, url).start();
    await t.open(wpath('fx-v3.html'));
    await t.frame.locator('#v-wipe').click({ modifiers: ['Alt'] });
    await t.page.click('#tb-fx');
    const st = await t.page.textContent('#fx-doc-state');
    check('v3 runtime in the file, wipe (v4) used: the side bar asks to update the effects player', /updated effects player/i.test(st), st);
    await t.frame.locator('#v-clip').click({ modifiers: ['Alt'] });
    if (await t.page.isHidden('#fx-tiles')) await t.page.click('#tb-fx');
    const tile = v => t.page.$eval(`.fx-tile[data-preset="${v}"]`, o => ({ disabled: o.disabled, title: o.title }));
    const w = await tile('wipe'), b = await tile('baseline'), tu = await tile('tumble');
    check('a block with its own clip-path: wipe and baseline disabled with the reason, tumble offered', w.disabled && /clip-path/.test(w.title) && b.disabled && !tu.disabled, JSON.stringify({ w, b, tu }));
    await t.close();
  }
  section('FX modules: Animate this slide leaves slides that already move (own effect, scene on an ancestor) alone');
  for (const ff of ['fx-auto-scope.html', 'fx-auto-scene.html']) {
    const t = await new Session(browser, url).start();
    await t.open(wpath(ff));
    await t.fxTimeline();
    check(`${ff}: auto-animate is off, says every block already moves`, await t.page.$eval('#fx-auto', b => b.disabled) && /already/.test(await t.page.textContent('#fx-auto-why')) && (await t.content()) === disk(ff), await t.page.textContent('#fx-auto-why'));
    await t.close();
  }
  section('FX modules: Animate this page restarts delays in every part revealed on its own');
  {
    const t = await new Session(browser, url).start();
    await t.open(wpath('fx-auto-page.html'));
    await t.fxTimeline();
    await t.page.click('#fx-auto');
    const pc = await t.content();
    const tag = id => pc.match(new RegExp(`<[a-z0-9]+ id="${id}"[^>]*>`))?.[0] || '';
    check('page: each section starts at no delay, its next block +120; loose blocks no delay',
      !/delay/.test(tag('p-a')) && /data-fx-delay="120"/.test(tag('p-a2')) && !/delay/.test(tag('p-b')) && /data-fx-delay="120"/.test(tag('p-b2')) &&
      !/delay/.test(tag('p-loose1')) && !/delay/.test(tag('p-loose2')) && /data-fx=/.test(tag('p-loose2')),
      ['p-a', 'p-a2', 'p-b', 'p-b2', 'p-loose1', 'p-loose2'].map(tag).join(' '));
    await t.close();
  }
  section('FX modules: v2 runtime + v3 preset hint');
  const f = 'fx-modules.html';
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.page.click('.rail-item[data-panel="effects"]');
  check('Effects opened with nothing selected: the effect tiles are there, with a hint', await s.page.isVisible('#fx-tiles') && await s.page.isVisible('#fx-nosel'));
  await s.page.click('.fx-tile[data-preset="fade-up"]');
  check('a tile clicked with nothing selected: the hint flashes, nothing changes', await s.page.$eval('#fx-nosel', n => n.classList.contains('flash')) && (await s.content()) === disk(f));
  const tilesTop = async () => (await s.page.locator('#fx-tiles').boundingBox()).y;
  const before = await tilesTop();
  await s.frame.locator('#m-done').click({ modifiers: ['Alt'] });
  await s.page.click('#tb-fx');
  check('selecting a block does not shift the side bar (the hint and the selected card take the same room)', Math.abs((await tilesTop()) - before) < 1, `${before} → ${await tilesTop()}`);
  const card = await s.page.$eval('#fx-target', n => ({ text: n.textContent, h: n.getBoundingClientRect().height, oneLine: getComputedStyle(n).whiteSpace === 'nowrap', bg: getComputedStyle(n).backgroundColor }));
  const hint = await s.page.$eval('#fx-nosel', n => ({ h: n.getBoundingClientRect().height || parseFloat(getComputedStyle(n).height), bg: getComputedStyle(n).backgroundColor }));
  check('the selected block: one line, same box as the hint, in its own (green) colour, no "Selected" label',
    /^Paragraph: Already animated$/.test(card.text) && card.oneLine && Math.abs(card.h - hint.h) < 0.5 && card.bg !== hint.bg, JSON.stringify({ card, hint }));
  check('▶ on the toolbar opens the Effects side bar (not a popover)', await s.page.evaluate(() => { const p = document.querySelector('#panel'); return p.classList.contains('open') && p.dataset.view === 'effects'; }) && await s.page.isVisible('#fx-tiles'));
  check('the side bar marks the block\'s current effect', await s.page.$eval('.fx-tile[data-preset="pop"]', t => t.classList.contains('on')));
  const state = await s.page.textContent('#fx-doc-state');
  check('v2 runtime in the file, v3 preset used: the side bar asks to update the effects player', /updated effects player/i.test(state), state);
  await s.page.keyboard.press('Escape');
  section('FX modules: picker grouped by category, presets that cannot apply are disabled with the reason');
  const groups = await s.page.$$eval('#fx-tiles .fx-group', gs => gs.map(g => [g.querySelector('.sec-label').textContent, g.querySelectorAll('.fx-tile').length]));
  check('side bar: Canva-like groups (Basic 16, Data & charts 4, Extra 5)',
    JSON.stringify(groups) === JSON.stringify([['Basic effects', 16], ['Data & charts', 4], ['Extra effects', 5]]), JSON.stringify(groups));
  const names = await s.page.$$eval('.fx-tile', ts => Object.fromEntries(ts.map(b => [b.dataset.preset, b.querySelector('.n').textContent])));
  check('v4 tiles: named (Stomp is the new effect; zoom-out is called Zoom out), each with a drawing',
    names.stomp === 'Stomp' && names['zoom-out'] === 'Zoom out' && names.wipe === 'Wipe' && names['zoom-blur'] === 'Zoom & blur' && names.blink === 'Blink' &&
    (await s.page.$$eval('.fx-tile .fx-ico svg', ss => ss.every(v => v.children.length > 0))), JSON.stringify(names));
  const tile = await s.page.$eval('.fx-tile[data-preset="fade-up"]', b => ({ name: b.querySelector('.n').textContent, svg: !!b.querySelector('.fx-ico svg') }));
  check('tiles: translated names and a drawn icon (Rise)', tile.name === 'Rise' && tile.svg, JSON.stringify(tile));
  await s.page.click('#sb-next');
  await s.frame.locator('#m-plain').click({ modifiers: ['Alt'] });
  if (await s.page.isHidden('#fx-tiles')) await s.page.click('#tb-fx');
  const opt = v => s.page.$eval(`.fx-tile[data-preset="${v}"]`, o => ({ disabled: o.disabled, title: o.title }));
  const cu = await opt('count-up'), dr = await opt('draw'), fu = await opt('fade-up');
  check('words: count-up disabled, its title gives the reason', cu.disabled && /Count up/.test(cu.title), JSON.stringify(cu));
  check('words: draw disabled with the reason; fade-up enabled', dr.disabled && /stroke/i.test(dr.title) && !fu.disabled, JSON.stringify({ dr, fu }));
  // Typed over with a number (not committed yet): count-up is offered at once.
  await s.clickText('#m-plain');
  await s.frame.locator('#m-plain').evaluate(n => { const r = n.ownerDocument.createRange(); r.selectNodeContents(n); const sel = n.ownerDocument.getSelection(); sel.removeAllRanges(); sel.addRange(r); });
  await s.page.keyboard.type('42');
  await s.page.waitForTimeout(150);
  check('typing a number into the block offers count-up before the edit is committed', !(await opt('count-up')).disabled, JSON.stringify(await opt('count-up')));
  await s.page.keyboard.press('Escape');
  while (await s.canUndo()) await s.undo();
  await s.page.keyboard.press('Escape');
  await s.frame.locator('#m-bar').click({ modifiers: ['Alt'] });
  if (await s.page.isHidden('#fx-tiles')) await s.page.click('#tb-fx');
  await s.page.click('.fx-tile[data-preset="zoom-in"]');
  check('a playing preview does not disable tiles that apply (zoom-in previewing, grow still offered)',
    !(await s.page.$eval('.fx-tile[data-preset="grow-x"]', b => b.disabled)));
  await s.page.click('.fx-tile[data-preset="grow-x"]');
  check('clicking a tile previews it on the slide', (await s.frame.locator('#m-bar').evaluate(n => n.getAnimations().length)) > 0);
  check('speed: Normal is the effect\'s own pace', await s.page.$eval('#fx-speed [data-v="normal"]', b => b.classList.contains('on')));
  const c = await s.content();
  check('grow-x on a bar: only data-fx added', c === disk(f).replace('<span class="bar" id="m-bar">', '<span class="bar" id="m-bar" data-fx="grow-x">'), firstDiff(c, disk(f)));
  await s.page.click('#fx-speed [data-v="fast"]');
  check('speed Fast: a shorter duration for this effect (grow 900 → 550 ms)', (await s.content()).includes('<span class="bar" id="m-bar" data-fx="grow-x" data-fx-dur="550">'));
  check('one by one is off for a block with nothing inside to go one by one', await s.page.$eval('#fx-stagger-on', i => i.disabled));
  await s.page.click('.fx-tile[data-preset="spin"]');
  await s.page.click('.fx-tile[data-preset="fade-up"]');
  check('switching effect keeps the chosen speed, scaled to the new effect (Fast: spin 12 s → rise 0.4 s)',
    (await s.content()).includes('<span class="bar" id="m-bar" data-fx="fade-up" data-fx-dur="400">'), (await s.content()).match(/<span class="bar"[^>]*>/)?.[0]);
  await s.page.$eval('#fx-delay-range', r => { r.value = '350'; r.dispatchEvent(new Event('input', { bubbles: true })); });
  check('the delay slider shows seconds while dragging', (await s.page.textContent('#fx-delay-out')) === '0.35 s', await s.page.textContent('#fx-delay-out'));
  await s.page.focus('#fx-delay-chips [data-v="500"]');
  await s.page.keyboard.press('Enter');
  await s.page.keyboard.press('Delete');
  const kb = await s.content();
  check('keys on side bar controls stay there: Enter presses the chip, Delete does not delete the block',
    kb.includes('id="m-bar" data-fx="fade-up" data-fx-dur="400" data-fx-delay="500"') || /id="m-bar"[^>]*data-fx-delay="500"/.test(kb), kb.match(/<span class="bar"[^>]*>/)?.[0] || 'm-bar gone');
  while (await s.canUndo()) await s.undo();
  await s.page.keyboard.press('Escape');
  section('FX modules: removing an effect from the slide list');
  await s.page.click('#sb-prev');
  await s.frame.locator('#m-done').click({ modifiers: ['Alt'] });
  if (await s.page.isHidden('#fx-tiles')) await s.page.click('#tb-fx');
  await s.fxTimeline();
  await s.page.locator('#fx-list .fx-item', { hasText: 'Already animated' }).locator('.x').click();
  check('× in the list: the block\'s tile shows None again', await s.page.$eval('.fx-tile[data-preset=""]', b => b.classList.contains('on')) && !(await s.page.$eval('.fx-tile[data-preset="pop"]', b => b.classList.contains('on'))));
  await s.undo();
  await s.page.keyboard.press('Escape');
  await s.page.click('#sb-next');
  section('FX modules: Animate this slide');
  await s.page.click('#sb-prev');
  await s.fxTimeline();
  const orig = disk(f);
  await s.page.click('#fx-auto');
  const want = orig
    .replace('<h1 id="m-title">', '<h1 id="m-title" data-fx="fade-up">')
    .replace('<div class="kpis" id="m-kpis">', '<div class="kpis" id="m-kpis" data-fx="fade-up" data-fx-delay="120" data-fx-stagger="90">')
    .replace('<p id="m-n1">', '<p id="m-n1" data-fx="count-up" data-fx-delay="240">')
    .replace('<p id="m-n2">', '<p id="m-n2" data-fx="count-up" data-fx-delay="360">')
    .replace('<p id="m-n3">', '<p id="m-n3" data-fx="count-up" data-fx-delay="480">')
    .replace('<svg id="m-chart" width="300" height="120" viewBox="0 0 300 120">', '<svg id="m-chart" width="300" height="120" viewBox="0 0 300 120" data-fx="draw" data-fx-delay="600" data-fx-stagger="90">')
    .replace('<p id="m-text">', '<p id="m-text" data-fx="fade-up" data-fx-delay="720">');
  let ac = await s.content();
  check('animate slide: headings, KPI grid (stagger), numbers (count-up), chart (draw), text; skips the animated block and the scene', ac === want, firstDiff(ac, want));
  check('animate slide: the panel lists the new effects', (await s.page.locator('#fx-list .fx-item').count()) >= 8);
  check('animate slide again: the button is off and says why', await s.page.$eval('#fx-auto', b => b.disabled) && /already/.test(await s.page.textContent('#fx-auto-why')) && (await s.content()) === want, await s.page.textContent('#fx-auto-why'));
  await s.undo();
  ac = await s.content();
  check('animate slide: one undo step back to the file', ac === orig, firstDiff(ac, orig));
  await s.page.click('#sb-next');
  await s.page.click('#fx-auto');
  const two = await s.content();
  check('animate slide: count-up only where the text is a number (not "Aug 12" or a sentence)',
    /<p id="m-date" data-fx="fade-up"/.test(two) && /<p id="m-sent" data-fx="fade-up"/.test(two) && /<p id="m-kpi" data-fx="count-up"/.test(two), two.match(/<p id="m-(date|sent|kpi)"[^>]*>/g)?.join(' '));
  await s.page.click('#toast .t-act');
  check('animate slide: the toast\'s Undo puts the file back', (await s.content()) === orig, firstDiff(await s.content(), orig));
  await s.close();
}

// Workspace trust: the workspace's own scripts never run in the edit view until it is trusted.
async function workspaceTrust(browser) {
  section('workspace trust: scripts off in the edit view until the workspace is trusted');
  const srv = await startServer([], WORK, { trust: false });
  try {
    const f = 'ws-scripts.html';
    const s = await new Session(browser, srv.url).start();
    await s.open(wpath(f));
    const ran = () => s.frame.locator('html').evaluate(() => window.__wsScript || 0);
    check('untrusted: the document\'s script did not run', (await ran()) === 0);
    check('untrusted: a button offers to trust the workspace', await s.page.isVisible('#sb-ws-trust'));
    check('untrusted: text still editable, file intact', (await s.content()) === disk(f));
    // A save message from the presentation (where the document's scripts do run) is not
    // honoured for an untrusted workspace: those scripts could send it themselves.
    const before = disk(f);
    await s.typeAtEnd('#w-text', ' more');
    await s.page.click('#btn-present');
    await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
    await s.page.keyboard.press('Control+s');
    await s.page.waitForTimeout(600);
    check('untrusted: a save sent from the presentation is not made', disk(f) === before && await s.dirty());
    await s.page.keyboard.press('Escape');
    await s.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
    while (await s.canUndo()) await s.undo();
    const seq = await s.seq();
    s.expectDialog('confirm', /undo history/, true, { optional: true });   // the edit above left history
    await s.page.click('#sb-ws-trust');
    await s.waitReady(wpath(f), seq);
    check('trusted: the edit view runs the script', (await ran()) === 1, String(await ran()));
    check('trusted: the button is gone', await s.page.isHidden('#sb-ws-trust'));
    await s.close();
    const again = await new Session(browser, srv.url).start();
    await again.open(wpath(f));
    check('trusted is remembered for the workspace', (await again.frame.locator('html').evaluate(() => window.__wsScript || 0)) === 1);
    await again.close();
  } finally { await stopServer(srv); }
}

// Edit mode shows motion in its end state; presenting plays it.
async function motion(browser, url) {
  section('the edit view freezes motion (CSS, transitions, WAAPI); presenting still runs it');
  const f = 'motion.html';
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.page.waitForTimeout(800);
  const st = await s.frame.locator('html').evaluate(() => {
    const anim = id => document.getElementById(id).getAnimations()[0];
    return {
      mode: window.__mode,
      fade: getComputedStyle(document.getElementById('fadein')).opacity,
      spin: anim('spinner')?.playState,
      waapi: anim('waapi')?.playState,
      trans: getComputedStyle(document.getElementById('trans')).color,
      waapiOpacity: getComputedStyle(document.getElementById('waapi')).opacity,
      loops: window.__loops(), late: window.__late.playState, lateOpacity: getComputedStyle(document.getElementById('late')).opacity,
    };
  });
  check('edit view: the document sees __HTMLDECK__.mode = edit', st.mode === 'edit', JSON.stringify(st));
  check('edit view: fill-forwards animations show their end state (not hidden)', st.fade === '1', st.fade);
  check('edit view: infinite animations paused', st.spin === 'paused', st.spin);
  check('edit view: script transitions and WAAPI stop at their end state', st.trans === 'rgb(255, 0, 0)' && st.waapi === 'paused' && st.waapiOpacity === '1', JSON.stringify(st));
  check('edit view: an await animation.finished loop does not spin (no hang)', st.loops <= 2, String(st.loops));
  check('edit view: an animation play()ed again is also stopped at its end', st.late === 'paused' && st.lateOpacity === '1', JSON.stringify(st));
  const c = await s.content();
  check('edit view: freezing writes nothing to the file (no-op byte-identical)', c === disk(f), firstDiff(c, disk(f)));
  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  const p = await (await s.presentFrame()).evaluate(() => ({ mode: window.__mode, fade: document.getElementById('fadein').getAnimations()[0]?.playState, spin: document.getElementById('spinner').getAnimations()[0]?.playState }));
  check('presenting: motion runs normally', p.mode === 'none' && p.fade === 'running' && p.spin === 'running', JSON.stringify(p));
  await s.page.keyboard.press('Escape');
  await s.close();
}

// Scenes: author code whose lifecycle the FX runtime owns (start on show, stop + restore on leave).
async function scenesSpec(browser, url) {
  section('FX scene: does not run while editing; runs when presenting, stops + restores markup on leaving; effects panel');
  const f = 'scenes.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.page.click('#sb-next');
  await s.page.waitForTimeout(300);
  check('edit view: scene does not run', (await s.frame.locator('html').evaluate(() => window.__ticks)) === 0 && (await s.frame.locator('#tick').textContent()) === '0');
  await s.fxTimeline();
  check('effects panel: lists the slide\'s own animation (scene)', /Own animation: ticker/.test(await s.page.textContent('#fx-list')), await s.page.textContent('#fx-list'));
  await s.page.click('.rail-item[data-panel="effects"]');

  await s.page.click('#btn-present');
  await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
  const pf = s.page.locator('.present-frame');
  const pe = async fn => (await s.presentFrame()).evaluate(fn);
  await s.page.waitForTimeout(400);
  const run = await pe(() => ({ ticks: window.__ticks, text: document.querySelector('#tick').textContent }));
  check('presenting: the scene runs on the current slide', run.ticks > 2 && run.text !== '0', JSON.stringify(run));
  await s.page.keyboard.press('ArrowRight');
  await s.page.waitForTimeout(150);
  const left = await pe(() => ({ ticks: window.__ticks, text: document.querySelector('#tick').textContent, bodyAnims: document.body.getAnimations().length }));
  await s.page.waitForTimeout(300);
  const later = await pe(() => window.__ticks);
  check('leave the slide: scene stops (no more ticks), markup back to the author\'s', later === left.ticks && left.text === '0', JSON.stringify({ left, later }));
  check('leave the slide: animations the scene made via ctx (even outside the slide) are cancelled', left.bodyAnims === 0, String(left.bodyAnims));
  await s.page.keyboard.press('ArrowLeft');
  await s.page.waitForTimeout(300);
  const back = await pe(() => window.__ticks);
  check('back to the slide: the scene runs again', back > later, `${later} → ${back}`);
  await s.page.keyboard.press('Escape');
  await s.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
  const c = await s.content();
  check('after presenting: file unchanged', c === original, firstDiff(c, original));
  await s.close();
}

// Remote scripts: blocked in the edit frame by the server's CSP unless the file is trusted.
async function remoteScriptsSpec(browser, url) {
  section('remote scripts: off in the edit view (CSP, dynamic loads too), trust the file → on; raw HTML files are sandboxed');
  const f = 'cdn.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  await s.page.waitForTimeout(500);
  const st = () => s.frame.locator('html').evaluate(() => ({ inline: !!window.__inline, anime: !!window.anime, dyn: window.__dyn, fetch: window.__fetch }));
  let r = await st();
  check('edit view: inline scripts run, remote scripts (static + dynamic + fetch) blocked', r.inline && !r.anime && r.dyn === 'blocked' && r.fetch === 'blocked', JSON.stringify(r));
  check('edit view: "Remote scripts: off" chip + a toast with a trust button', !(await s.page.isHidden('#sb-trust')) && /off/.test(await s.page.textContent('#sb-trust')) && /Trust this file/.test(await s.page.textContent('#toast')));
  s.expectDialog('confirm', /Trust this file/, true);
  const seq = await s.seq();
  await s.page.click('#sb-trust');
  await s.waitReady(wpath(f), seq);
  await s.page.waitForTimeout(500);
  r = await st();
  check('trust the file: remote scripts allowed (dynamic load runs), chip says on', r.dyn === 'loaded' && /: on/.test(await s.page.textContent('#sb-trust')), JSON.stringify(r));
  const c = await s.content();
  check('trusting / untrusting does not change the file', c === original, firstDiff(c, original));
  // Untrusting asks to drop undo history; cancelling keeps the frame and the stored trust as is.
  await s.typeAtEnd('#c1', '!');
  await s.frame.locator('#c1').press('Escape');
  s.expectDialog('confirm', null, false);
  await s.page.click('#sb-trust');
  await s.page.waitForTimeout(300);
  check('cancel the change: chip and edit view keep the current mode', /: on/.test(await s.page.textContent('#sb-trust')) && (await st()).dyn === 'loaded');
  await s.close();

  // The raw file on the editor origin is sandboxed (opaque origin): its scripts cannot use the API.
  const ctx = await browser.newContext();
  const pg = await ctx.newPage();
  await pg.goto(`${url}/${wpath(f)}`);
  const raw = await pg.evaluate(async ([file]) => {
    const st = await fetch('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file, content: '<p>pwn</p>', force: true }) }).then(r => r.status, () => 'blocked');
    return { origin: self.origin, st };   // the document's origin (location.origin is the URL's)
  }, [wpath(f)]);
  check('raw HTML file on the editor origin: null origin, API calls refused, file unchanged', raw.origin === 'null' && raw.st !== 200 && disk(f) === original, JSON.stringify(raw));
  await ctx.close();
}

// HTML the parser repairs (stray </p>, </br>): edits still patch only what changed.
async function malformed(browser, url) {
  section('malformed HTML (stray </p>, </br>): no-op unchanged, edits still patched in place');
  const f = 'malformed.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  let c = await s.content();
  check('no-op: byte-identical', c === original, firstDiff(c, original));
  await s.typeAtEnd('#m-after', '!');
  await s.frame.locator('#m-after').press('Escape');
  let want = original.replace('>Paragraph after the stray end tag<', '>Paragraph after the stray end tag!<');
  c = await s.content();
  check('edit the paragraph right after a stray </p>: only that text changes (no full rewrite)', c === want, firstDiff(c, want));
  await s.typeAtEnd('#m-last', '?');
  await s.frame.locator('#m-last').press('Escape');
  want = want.replace('>Last paragraph<', '>Last paragraph?<');
  c = await s.content();
  check('edit the paragraph after a stray </br>: only that text changes', c === want, firstDiff(c, want));
  await s.close();
}

async function untrustedSpec(browser, url) {
  section('file from the computer: none of its handlers run, even after duplicate / undo');
  const s = await new Session(browser, url).start();
  await s.page.goto(url);
  await s.page.waitForFunction(() => document.body.dataset.docState !== 'loading', null, { timeout: 30000 }).catch(() => {});
  const seq = await s.seq();
  await s.page.setInputFiles('#file-input', path.join(WORK, 'untrusted.html'));
  await s.page.waitForFunction(([sq]) => document.body.dataset.docState === 'ready' && +document.body.dataset.docSeq > sq, [seq], { timeout: 30000 });
  const pwned = () => s.page.evaluate(() => document.body.dataset.pwned || '');
  await s.select('#x-b');
  check('a handler on <html> does not run on the editor origin', (await pwned()) === '', await pwned());
  await s.frame.locator('#x-a').click({ modifiers: ['Alt'] });
  await s.page.keyboard.press(process.platform === 'darwin' ? 'Meta+d' : 'Control+d');
  await s.page.waitForFunction(() => document.querySelector('#frame').contentDocument.querySelectorAll('p').length === 4, null, { timeout: 5000 }).catch(() => {});
  const ps = s.frame.locator('section').first().locator('p');
  check('duplicate still works on such a file', (await ps.count()) === 3);
  for (let i = 0; i < 3; i++) { await s.frame.locator('#x-b').hover(); await ps.nth(i).hover(); }
  check('a duplicated element\'s handler does not run', (await pwned()) === '', await pwned());
  await s.page.keyboard.press('Escape');   // drop the block selection left by Alt+click
  await s.select('#x-b');
  await s.page.waitForTimeout(150);
  await s.typeAtEnd('#x-b', '!');
  await s.frame.locator('#x-b').press('Escape');
  const typed = await s.frame.locator('#x-b').textContent();
  check('the editor\'s own scripts still run in that frame (typing is recorded)', typed === 'Plain!', typed);
  await s.close();
}

async function runtimeCssSpec(browser, url) {
  section('Tailwind Play CDN: the open notice says the page looks unstyled until trusted');
  const s = await new Session(browser, url).start();
  await s.open(wpath('tailwind-cdn.html'));
  const msg = await s.page.textContent('#toast');
  check('runtime CSS framework from a CDN: the notice says why the page looks unstyled, with "Trust this file"', /looks unstyled/.test(msg) && /Trust this file/.test(msg), msg);
  await s.close();
}

async function regressionsSpec(browser, url) {
  section('undo after a text edit, and text edits next to untouched markup');
  const f = 'regress.html';
  const original = disk(f);
  const s = await new Session(browser, url).start();
  await s.open(wpath(f));
  const html = sel => s.frame.locator(sel).evaluate(n => n.innerHTML.replace(/ data-ed-[a-z-]+(="[^"]*")?/g, ''));
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  const typeAtStart = async (sel, text) => {
    await s.frame.locator(sel).click({ position: { x: 3, y: 5 } });
    await s.page.waitForTimeout(150);   // the edit session starts on the click
    await s.page.keyboard.press('Home');
    await s.page.keyboard.type(text);
    await s.frame.locator(sel).press('Escape');
  };
  // Duplicate a child, edit its parent's text, undo both: the copy goes away.
  await s.frame.locator('#r-sp').click({ modifiers: ['Alt'] });
  await s.page.keyboard.press(`${mod}+d`);
  await typeAtStart('#r-dup', 'Oh ');
  await s.undo(); await s.undo();
  check('duplicate → edit the parent\'s text → undo ×2: back to the loaded markup, not dirty',
    (await html('#r-dup')) === 'Hello <span id="r-sp">world</span> end' && !(await s.canUndo()) && !(await s.dirty()), await html('#r-dup'));
  await s.redo(); await s.redo();
  check('… and redo ×2 brings both back', (await html('#r-dup')) === 'Oh Hello <span id="r-sp">world</span><span id="r-sp">world</span> end', await html('#r-dup'));
  await s.undo(); await s.undo();
  // Delete a child, edit the parent's text, undo both: the child is back in its place.
  await s.frame.locator('#r-b').click({ modifiers: ['Alt'] });
  await s.page.keyboard.press('Delete');
  await typeAtStart('#r-del', 'X ');
  await s.undo(); await s.undo();
  check('delete → edit the parent\'s text → undo ×2: the element is back where it was', (await html('#r-del')) === 'Kept <b id="r-b">bold</b> tail', await html('#r-del'));
  // Move a child, edit its old parent's text, undo both: the child is back between its texts.
  await s.page.keyboard.press('Escape');
  await s.frame.locator('#r-x').click({ modifiers: ['Alt'] });
  await s.page.keyboard.press('Alt+ArrowDown');
  await s.page.keyboard.press('Escape');
  await typeAtStart('#r-mv', 'Z');
  await s.undo(); await s.undo();
  check('move → edit the old parent\'s text → undo ×2: the element is back between its texts', (await html('#r-mv')) === 'left<span id="r-x">X</span>right<b>B</b>', await html('#r-mv'));
  // A text-only edit keeps the bytes of the untouched element beside it.
  await s.page.keyboard.press('Escape');
  await typeAtStart('#r-ent', 'Oh <');
  const c = await s.content();
  const want = original.replace(`<p id="r-ent">Hello <b class='x'>&#65;</b>`, `<p id="r-ent">Oh &lt;Hello <b class='x'>&#65;</b>`);
  check('edit text beside <b class=\'x\'>&#65;</b>: only that text changes (quotes, entity kept)', c === want, firstDiff(c, want));
  await s.close();
}

async function realFiles(browser) {
  section(`real files in workspace ${REAL_ROOT}: no-op serialization`);
  const real = await startServer([], REAL_ROOT);
  const url = real.url;
  try {
  for (const f of REAL_FILES) {
    if (!fs.existsSync(path.join(REAL_ROOT, f))) { check(`${f} exists`, false); continue; }
    const s = await new Session(browser, url).start();
    await s.open(f);
    const raw = fs.readFileSync(path.join(REAL_ROOT, f), 'utf8');
    const c = await s.content();
    const badge = await s.page.textContent('#mode-badge');
    check(`${f} [${badge}]: byte-identical, not dirty`, c === raw && !(await s.dirty()), firstDiff(c, raw));
    if (f.endsWith('marketing-report.html')) {
      // Its charts animate (anime.js) through scenes registered from its own script: the effects
      // panel lists them, even with the CDN script off in the edit view.
      await s.page.click('#filmstrip .thumb >> nth=5');
      await s.fxTimeline();
      const list = await s.page.textContent('#fx-list');
      check(`${f}: effects panel shows slide 6's chart scene (remote scripts off)`, /Own animation: line/.test(list) && /presenting/.test(list), list.slice(0, 160));
      await s.page.click('.rail-item[data-panel="effects"]');
      await s.page.click('#filmstrip .thumb >> nth=0');
      // The deck animates only while presenting: none of it may reach the edit side.
      await s.page.click('#btn-present');
      await s.page.waitForFunction(() => document.body.dataset.presentState === 'active', null, { timeout: 15000 });
      for (let i = 0; i < 3; i++) { await s.page.keyboard.press('ArrowRight'); await s.page.waitForTimeout(700); }
      const idx = await s.page.evaluate(() => document.body.dataset.presentIndex);
      await s.page.keyboard.press('Escape');
      await s.page.waitForFunction(() => !document.querySelector('.present-frame'), null, { timeout: 10000 });
      const after = await s.content();
      // Opened on its own, the embedded FX runtime plays the effects and scenes as slides scroll in.
      const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const pg = await ctx2.newPage();
      const errs = [];
      pg.on('pageerror', e => errs.push(e.message));
      await pg.goto(`${url}/${f}`);
      await pg.waitForTimeout(800);
      const onCover = () => pg.evaluate(() => window.anime ? window.anime.running.filter(a => a.animatables.some(x => x.target.closest && x.target.closest('.slide') === document.querySelector('.slide.cover'))).length : -1);
      const cover = { fx: await pg.evaluate(() => !!window.__htmldeckFx), running: await onCover() };
      await pg.locator('.slide').nth(8).scrollIntoViewIfNeeded();
      await pg.waitForTimeout(900);
      const away = await onCover();
      check(`${f}: opened standalone → the cover scene runs; leaving the cover stops it`, cover.fx && cover.running > 0 && away === 0 && !errs.length, JSON.stringify({ cover, away, errs }));
      await ctx2.close();
      check(`${f}: present 3 slides then leave → back on slide 4, still byte-identical`,
        idx === '3' && (await s.page.textContent('#page-count')).trim().startsWith('4 /') && after === raw && !(await s.dirty()), `idx=${idx} ${firstDiff(after, raw)}`);
    }
    await s.close();
  }
  } finally { await stopServer(real); }
}

// ---------------------------------------------------------------- main
let server, browser;
try {
  for (const f of fs.readdirSync(FIX)) fs.copyFileSync(path.join(FIX, f), path.join(WORK, f));
  // reveal.js inside the workspace (the server never serves files outside it).
  for (const d of ['dist', 'plugin']) fs.cpSync(path.join(ROOT, 'node_modules/reveal.js', d), path.join(WORK, 'reveal', d), { recursive: true });
  server = await startServer(['--test-hooks']);
  browser = signedIn(await chromium.launch());
  if (!args.has('--real-only')) {
    for (const scenario of [detection, moduleBurst, textColourHistory, modeSwitch, structural, svgDiagram, dragMove, liveSync, regionFeedback, feedbackAccess, serverDown, exportSpec, conflict, rewriteFallback, saveInFlight, failedStep, failedSingleStep, draftRestore, language, mutating, present, reveal, effects, fxModules, workspaceTrust, motion, scenesSpec, remoteScriptsSpec, malformed, untrustedSpec, regressionsSpec, runtimeCssSpec]) {
      try { await scenario(browser, server.url); }
      catch (e) { failures.push(`${scenario.name} stopped half way: ${e.message.split('\n')[0]}`); console.log(`  ✖ ${scenario.name} stopped half way: ${e.message.split('\n')[0]}`); }
    }
    try { await sessionKey(browser, server); }
    catch (e) { failures.push(`sessionKey stopped half way: ${e.message.split('\n')[0]}`); console.log(`  ✖ sessionKey: ${e.message.split('\n')[0]}`); }
    try { await bootOrder(browser); }
    catch (e) { failures.push(`bootOrder stopped half way: ${e.message.split('\n')[0]}`); console.log(`  ✖ bootOrder: ${e.message.split('\n')[0]}`); }
  }
  if (!args.has('--fixtures-only')) {
    if (REAL_ROOT && REAL_FILES.length) await realFiles(browser);
    else console.log('\n┌─ real files: skipped (set HTMLDECK_REAL_ROOT and HTMLDECK_REAL_FILES to run them)');
  }
} catch (e) {
  failures.push(`stopped half way: ${e.message.split('\n')[0]}`);
  console.log(`  ✖ stopped half way: ${e.stack}`);
} finally {
  await browser?.close();
  await stopServer(server);
  fs.rmSync(WORK, { recursive: true, force: true });
}

if (passed === 0) failures.push('no check ran');
console.log(`\n${failures.length ? '✖' : '✔'} ${passed} pass, ${failures.length} fail${known.length ? `, ${known.length} known` : ''}`);
if (failures.length) { failures.forEach(f => console.log('  - ' + f)); process.exit(1); }
