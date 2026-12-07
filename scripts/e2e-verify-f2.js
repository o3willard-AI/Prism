// Prism end-to-end regression test — F2 (R-01): LensBrowser feature parity.
//
// R-01 collapsed the three per-lens browsers (renderHypotheses,
// renderRequirements, renderRationalizations) into ONE parameterized
// LensBrowser fed from GET /lenses. That is only a refactor if nothing was
// lost, so this suite runs the FEATURE PARITY MATRIX for the three retired
// views against the REAL backend and the REAL app.js (DOM stubbed, browser
// logic real — same posture as f5):
//
//   list · open-in-panel · status badges · priority badges · resume
//
// …for each of requirements, hypotheses and rationalizations, plus the
// structural half of the DoD: no per-lens renderer code paths remain.
//
// Prereqs: the Prism stack up (scripts/start.sh). Env resolution comes from
// scripts/lib/env.js — no hardcoded paths, no /tmp.
//
// Usage:  node scripts/e2e-verify-f2.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const APP = path.join(ROOT, 'prism', 'app.js');
const script = fs.readFileSync(APP, 'utf8');

const LENSES = ['requirements', 'hypotheses', 'rationalizations'];
const TOKEN = 'f2parity' + Date.now().toString(36);

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

// ── DOM stub (same posture as f5: stub the browser, never the app) ────────
class El {
  constructor(id) {
    this.id = id || '';
    this.innerHTML = ''; this.textContent = ''; this.value = '';
    this.style = {}; this.children = []; this.classList = { add(){}, remove(){}, toggle(){} };
    this.scrollTop = 0; this.scrollHeight = 0;
  }
  addEventListener() {} appendChild(c) { return c; }
  setAttribute() {} getAttribute() { return ''; }
  focus() {} select() {} click() {} remove() {}
  querySelector() { return new El(); } querySelectorAll() { return []; }
}
const byId = {};
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  Promise, JSON, Math, Date, RegExp, URL, URLSearchParams,
  encodeURIComponent, decodeURIComponent, Object, Array, String, Number, Boolean,
  Error, TypeError, RangeError, Symbol, Map, Set,
  document: {
    getElementById: id => byId[id] || (byId[id] = new El(id)),
    createElement: t => new El(t),
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    body: new El('body'),
  },
  window: { addEventListener() {}, location: { href: FRONT + '/prism' } },
  navigator: { clipboard: {}, userAgent: 'node-f2' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(FRONT + u, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
vm.createContext(sandbox);
const run = (expr, t = 10000) => vm.runInContext(expr, sandbox, { timeout: t });
const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(r => r.json());
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// One seeded lens per view. Dated prefix = residue-cleanable by ci-run.sh.
const today = new Date().toISOString().slice(0, 10);
const SEEDS = {
  requirements: {
    path: `requirements/${today}-f2parity-${TOKEN}.md`,
    content: `**Name:** f2-parity-req\n**Status:** review\n**Priority:** must\n**Created:** ${today}\n\n---\n\nThe ${TOKEN} capability must ship behind the one browser.\n`,
    status: 'review', priority: 'must', contentId: 'req-content',
  },
  hypotheses: {
    path: `hypotheses/${today}-f2parity-${TOKEN}.md`,
    content: `**Name:** f2-parity-hyp\n**Status:** proposed\n**Confidence:** 0.72\n\n---\n\nUsers believe ${TOKEN} works because one code path renders all three views.\n`,
    status: 'proposed', priority: '', contentId: 'hyp-content',
  },
  rationalizations: {
    path: `rationalizations/${today}-f2parity-${TOKEN}.md`,
    content: `**Name:** f2-parity-rat\n**Status:** draft\n**Context:** three renderers, one bug fix short\n\n---\n\nWe said ${TOKEN} was fine because the three views looked identical.\n`,
    status: 'draft', priority: '', contentId: 'rat-content',
  },
};

(async () => {
  // ── 0. Structural half of the DoD: the collapse actually happened ───────
  section('Structure: one browser, no per-lens renderers');
  check('renderLensBrowser() exists', /async function renderLensBrowser\(/.test(script));
  check('openLensInPanel() exists (the one open-in-panel)', /async function openLensInPanel\(/.test(script));
  for (const v of ['Hypotheses', 'Requirements', 'Rationalizations']) {
    check(`render${v}() renderer is gone`, !new RegExp(`function render${v}\\b`).test(script));
  }
  check('per-lens panel openers are gone',
        !/function open(Hyp|Req|Rat)InPanel\b/.test(script));
  check('renderView routes every lens view through LensBrowser',
        /view in LENS_CONFIGS[\s\S]{0,80}renderLensBrowser\(area, view\)/.test(script));
  check('search deep links route through openLensInPanel',
        !/open(Hyp|Req|Rat)InPanel\(/.test(script)
        && (script.match(/openLensInPanel\('/g) || []).length >= 3);
  check('the browser is fed from GET /lenses',
        /renderLensBrowser[\s\S]{0,600}apiGet\(\'\/lenses\'\)/.test(script));

  // ── Boot the real app against the real backend ──────────────────────────
  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(800);   // let the boot IIFE settle

  // Seed the three lenses through the real API.
  for (const lens of LENSES) {
    await apiPost('/file', { path: SEEDS[lens].path, content: SEEDS[lens].content, is_private: true });
  }

  // ── 1. The data source carries what the rows render ─────────────────────
  section('Data source: GET /lenses');
  const lenses = await api('/lenses');
  for (const lens of LENSES) {
    const item = (lenses.lenses[lens] || []).find(i => i.path === SEEDS[lens].path);
    check(`/lenses lists the seeded ${lens}`, !!item);
    if (item) {
      check(`/lenses ${lens} item carries status`, item.status === SEEDS[lens].status);
      if (lens === 'requirements')
        check('/lenses carries priority for the requirement', item.priority === 'must');
      if (lens === 'hypotheses')
        check('/lenses carries confidence for the hypothesis', Number(item.confidence) === 0.72);
      if (lens === 'rationalizations')
        check('/lenses carries context for the rationalization', !!item.context);
    }
  }

  // ── 2. The parity matrix: list · open-in-panel · badges · resume ────────
  section('Feature parity matrix (requirements / hypotheses / rationalizations)');
  for (const lens of LENSES) {
    const s = SEEDS[lens];

    // LIST — the view renders a row for the seeded lens from /lenses alone.
    await run(`renderView('${lens}')`);
    const list = byId['content-area'].innerHTML;
    check(`${lens}: list renders the seeded row`, list.includes(s.path));
    check(`${lens}: list row opens in the panel`,
          list.includes(`openLensInPanel('${lens}','${s.path}')`));
    check(`${lens}: list shows the status badge`,
          list.includes(`badge-${s.status}`));

    // PRIORITY BADGES — requirements carry one; the other two must not
    // sprout a phantom priority they never had.
    if (lens === 'requirements') {
      check('requirements: list shows the priority badge',
            /style="background:#15803d;color:#fff">must</.test(list));
    } else {
      check(`${lens}: list shows no priority badge`, !/color:#fff">must</.test(list));
    }

    // OPEN-IN-PANEL + RESUME — the rich card, on every lens.
    await run(`openLensInPanel('${lens}', '${s.path}')`);
    const panel = byId[s.contentId].innerHTML;
    check(`${lens}: open-in-panel renders the card`, /Continue Workflow/.test(panel));
    check(`${lens}: panel shows the status badge`, panel.includes(`badge-${s.status}`));
    check(`${lens}: panel offers resume (Continue Workflow → workflow runner)`,
          panel.includes(`continueWorkflow('${s.path}','${lens}','${s.contentId}')`));
    check(`${lens}: panel offers view-full-file and delete`,
          panel.includes(`openFile('${s.path}','${s.contentId}')`)
          && panel.includes(`confirmDeleteThought('${s.path}','${lens}','${s.contentId}')`));
    if (lens === 'requirements') {
      check('requirements: panel shows the priority badge',
            /color:#fff">must</.test(panel));
    }
    if (lens === 'hypotheses') {
      check('hypotheses: panel shows the confidence', /conf: 0\.72/.test(panel));
    }
  }

  // ── 3. Empty state still holds a next action (GN-006, via the browser) ──
  section('Empty state');
  // A lens with a seeded file is non-empty; assert the pointer code path by
  // rendering an empty lens: delete the requirements seed temporarily.
  await apiDel('/file?path=' + encodeURIComponent(SEEDS.requirements.path));
  await run(`renderView('requirements')`);
  const empty = byId['content-area'].innerHTML;
  check('empty lens shows the Crafting Table pointer',
        /No requirements yet/.test(empty) && /gotoView\('dashboard'\)/.test(empty));

  // cleanup: remove the remaining test artifacts via the real API
  for (const lens of ['hypotheses', 'rationalizations']) {
    await apiDel('/file?path=' + encodeURIComponent(SEEDS[lens].path));
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('F2 (R-01): the three retired views pass the feature parity matrix on one LensBrowser.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });