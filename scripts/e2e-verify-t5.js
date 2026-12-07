// Prism end-to-end regression test — T-05: the emissions ledger.
//
// The vault keeps its light in emissions/, decisions/ and archive/ with no
// UI surface. The Ledger view lists them read-only with the four things a
// human scans for — lens, judge, channel, date — filters by lens/judge/
// channel, and links both ways with the emission card.
//
// This suite proves:
//   - the ledger reads the three dirs and reports lens/judge/channel/date
//     (canonical **Judged:** marker, **Judged by:** fallback, honest
//     'unjudged' — never an invented judge);
//   - it is READ-ONLY: the three dirs are byte-identical after ledger
//     traffic (the route is GET-only; the suite hashes every file);
//   - filters work per dimension;
//   - the two-way deep links: emission card -> ledger (scoped by lens,
//     rows highlighted) and ledger row -> back (the emission file itself +
//     the lens view; filed entries say plainly the lens has exited).
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-t5.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const VAULT = path.join(ROOT, 'prism', 'vault');
const APP = path.join(ROOT, 'prism', 'app.js');
const script = fs.readFileSync(APP, 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'prism', 'api-server.py'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 't5ledger' + Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
const EM   = `emissions/${today}-t5em-${TOKEN}.md`;
const DEC  = `decisions/${today}-t5dec-${TOKEN}.md`;
const ARC_DIR = `archive/requirements/${today}-t5arc-${TOKEN}`;
const ARC  = `${ARC_DIR}/${today}-t5arc-${TOKEN}.md`;
const LENS_ACTIVE = `requirements/${today}-t5active-${TOKEN}.md`;

const toDelete = [EM, DEC, ARC_DIR, LENS_ACTIVE];

// Read-only proof: hash every file under the three dirs, recursively.
function dirHash(dirRel) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(VAULT, full)] =
        require('crypto').createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(path.join(VAULT, dirRel));
  return out;
}
const hashAll = () => JSON.stringify({
  emissions: dirHash('emissions'), decisions: dirHash('decisions'), archive: dirHash('archive'),
});

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(async r => ({
  status: r.status, body: await r.json().catch(() => ({})),
}));
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// ── DOM stub ────────────────────────────────────────────────────────────────
class El {
  constructor(id) {
    this.id = id || ''; this.innerHTML = ''; this.textContent = ''; this.value = '';
    this.style = {}; this.children = []; this.classList = { add(){}, remove(){}, toggle(){} };
    this.scrollTop = 0; this.scrollHeight = 0;
  }
  addEventListener() {} appendChild(c) { return c; }
  setAttribute() {} getAttribute() { return ''; }
  focus() {} select() {} click() {} remove() {}
  querySelector() { return new El(); } querySelectorAll() { return []; }
  scrollIntoView() {}
}
const byId = {};
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  Promise, JSON, Math, Date, RegExp, URL, URLSearchParams, crypto: require('crypto'),
  encodeURIComponent, decodeURIComponent, Object, Array, String, Number, Boolean,
  Error, TypeError, RangeError, Symbol, Map, Set,
  document: {
    getElementById: id => byId[id] || (byId[id] = new El(id)),
    createElement: t => new El(t), addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [], body: new El('body'),
  },
  window: { addEventListener() {}, location: { href: FRONT + '/prism' },
            marked: { parse: (s) => String(s || ''), use: () => {} } },
  navigator: { clipboard: {}, userAgent: 'node-t5' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(FRONT + u, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
Object.defineProperty(sandbox, 'renderView', {
  value: async v => { sandbox.__lastView = v; sandbox.__renderArgs = [v]; },
  writable: false, configurable: true,
});
vm.createContext(sandbox);
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // ── 0. Static shape ──────────────────────────────────────────────────────
  section('Static shape');
  check('the /ledger route is GET-only (it never appears in the POST dispatch)',
        /elif path == "\/ledger":/.test(serverSrc)
        && !/\/ledger/.test(serverSrc.split('def do_POST')[1] || ''));
  check('build_ledger never writes (no write/move calls inside it)',
        !/(write_file|move_file|unlink|rmSync|mkdir)/.test(
          serverSrc.match(/def build_ledger[\s\S]*?\ndef /)[0]));
  check('the ledger view + filters exist in the UI',
        /async function renderLedger/.test(script) && /_ledgerSetFilter/.test(script));
  check('the emission card links INTO the ledger (deep link, first half)',
        /_ledgerOpen\('\$\{lens\}'\)/.test(script));
  check('ledger rows link BACK (file + lens view)',
        /_ledgerOpenEntry/.test(script) && /← Back to ledger/.test(script));

  // ── Seed fixtures in all three dirs ──────────────────────────────────────
  await apiPost('/file', { path: EM, is_private: true, content:
    `# T5 emission — ${TOKEN}\n\n**Lens:** requirements\n**Verdict:** PASS\n**Date:** ${today}\n\n**Judged:** PASS — 96% ≥ 95% · judged by t5-judge-one\n\n---\n\nThe ${TOKEN} light landed as a verdict.\n` });
  await apiPost('/file', { path: DEC, is_private: true, content:
    `# T5 decision — ${TOKEN}\n\n**Status:** confirmed\n**Date:** ${today}\n**Lens:** hypotheses\n**Judged by:** t5-judge-two\n\n---\n\nThe ${TOKEN} decision was decided.\n` });
  await apiPost('/file', { path: ARC, is_private: true, content:
    `# T5 archived lens\n\n**Status:** approved\n**Created:** ${today}\n\n---\n\nThe ${TOKEN} lens was filed.\n` });
  await apiPost('/file', { path: LENS_ACTIVE, is_private: true, content:
    `# T5 active lens\n\n**Status:** draft\n**Outcome delta:** the ${TOKEN} light lands in the ledger.\n\n---\n\nActive for the two-way link test.\n` });

  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(900);

  try {
    // ── 1. The ledger reads the three dirs ─────────────────────────────────
    section('Reads emissions/ decisions/ archive/');
    const before = hashAll();
    let entries = (await api('/ledger')).body.entries || [];
    const em = entries.find(e => e.path === EM);
    const dec = entries.find(e => e.path === DEC);
    const arc = entries.find(e => e.path === ARC);
    check('the emissions/ entry carries lens, judge, channel, date',
          em && em.lens === 'requirements' && em.judge === 't5-judge-one'
          && em.channel === 'emitted' && em.date === today, JSON.stringify(em));
    check('the decisions/ entry carries its judge (**Judged by:** form)',
          dec && dec.lens === 'hypotheses' && dec.judge === 't5-judge-two'
          && dec.channel === 'decision' && dec.date === today, JSON.stringify(dec));
    check('the archive/ entry is channel=filed with its lens from the PATH',
          arc && arc.lens === 'requirements' && arc.channel === 'filed'
          && arc.date === today, JSON.stringify(arc));
    check('an entry nobody judged reports NO judge (never invented)',
          arc && arc.judge === null);
    // The shipped emission is part of the ledger too (read-only, unseeded).
    check('the shipped emission appears (can-ai-help-me)',
          entries.some(e => e.path.startsWith('emissions/2026-08-23-can-ai-help-me')), '');

    // ── 2. READ-ONLY: ledger traffic changes nothing ───────────────────────
    section('Read-only over the three dirs');
    for (let i = 0; i < 3; i++) await api('/ledger');
    check('the three dirs are byte-identical after ledger traffic',
          hashAll() === before);

    // ── 3. Filters per dimension ───────────────────────────────────────────
    section('Filters');
    run(`_ledgerFilters = { lens: 'requirements', judge: '', channel: '' };`);
    await run(`renderLedger(document.getElementById('ledger-area'))`);
    let rows = byId['ledger-area'].innerHTML;
    check('lens filter shows only that lens',
          rows.includes('T5 emission') && rows.includes('T5 archived lens')
          && !rows.includes('T5 decision'), rows.slice(0, 120));
    run(`_ledgerFilters = { lens: '', judge: 't5-judge-two', channel: '' };`);
    await run(`renderLedger(document.getElementById('ledger-area'))`);
    rows = byId['ledger-area'].innerHTML;
    check('judge filter shows only that judge\'s entries',
          rows.includes('T5 decision') && !rows.includes('T5 emission'));
    run(`_ledgerFilters = { lens: '', judge: '', channel: 'filed' };`);
    await run(`renderLedger(document.getElementById('ledger-area'))`);
    rows = byId['ledger-area'].innerHTML;
    check('channel filter shows only filed entries',
          rows.includes('T5 archived lens') && !rows.includes('T5 emission')
          && !rows.includes('T5 decision'));
    run(`_ledgerFilters = { lens: '', judge: '', channel: '' };`);

    // ── 4. Two-way deep links ──────────────────────────────────────────────
    section('Two-way deep links');
    // Emission card -> ledger: the card offers the scoped link.
    await run(`confirmEmit(${JSON.stringify(LENS_ACTIVE)}, 'requirements', 't5-panel')`);
    await sleep(300);
    const card = byId['t5-panel'].innerHTML;
    check('the emission card links into the ledger, scoped by lens',
          card.includes('View in ledger') && card.includes("_ledgerOpen('requirements')"));
    // The link works: scoped ledger, matching rows highlighted.
    sandbox.__lastView = null;
    await run(`_ledgerOpen('requirements')`);
    check('the card link routes to the ledger view', sandbox.__lastView === 'ledger');
    check('the scoped filter is set', run('_ledgerFilters.lens') === 'requirements');
    // Ledger row -> back: open the emission file with the way-back header.
    await run(`_ledgerOpenEntry(${JSON.stringify(EM)})`);
    const panel = byId['ledger-panel'].innerHTML;
    check('the row opens the emission file itself', panel.includes(TOKEN));
    check('the row links back to the ledger', panel.includes('← Back to ledger'));
    check('the row links back to the lens view when the lens exists',
          panel.includes('gotoView(\'requirements\')'));
    // A filed (archived) entry says plainly the lens has exited — no dead door.
    await run(`_ledgerOpenEntry(${JSON.stringify(ARC)})`);
    const panelArc = byId['ledger-panel'].innerHTML;
    check('a filed entry states its lens has exited (honest, not dead)',
          panelArc.includes('exited the active workspace'), panelArc.slice(0, 200));
  } finally {
    for (const p of toDelete) {
      try { fs.rmSync(path.join(VAULT, p), { force: true, recursive: true }); } catch {}
    }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('T-05: the ledger reads the three dirs read-only; rows carry lens/judge/channel/date; filters work; the emission card links both ways.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });