// Prism end-to-end regression test — R-03: /classify boundary enforcement.
//
// F31 prohibits human-facing classification: the backend's own words — a
// human-facing step "would recreate exactly the bug that /classify
// represents". This suite locks the boundary from both sides:
//
//   STRUCTURAL (static, real sources):
//     - no UI control requires the human to state a type (desk, workflows
//       tree, file ingest) — no type select, no onchange type writer
//     - /classify is called from exactly ONE place: the advisory XHR in
//       _classifyRun (machine-to-machine), never behind a control
//   LIVE (real backend + real app.js, DOM stubbed):
//     - the desk renders the advisory chip, not a control
//     - the heuristic still works as an advisory verdict (code/prose/media)
//     - lens creation carries the INFERRED type — no human statement needed
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-r3.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const APP = path.join(ROOT, 'prism', 'app.js');
const HTML = path.join(ROOT, 'prism', 'index.html');
const script = fs.readFileSync(APP, 'utf8');
const html = fs.readFileSync(HTML, 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 'r3bound' + Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
const PROSE = `Checkout loses users at the address step. ${TOKEN}: maybe the form is too long.`;
// Same shape f10 uses: a snippet with STRONG code signals (imports, class,
// methods) — the minimal 'def main' has none and correctly infers unordered.
const PYCODE = `import json\nfrom pathlib import Path\n\ndef load_${TOKEN}(path):\n    p = Path(path)\n    if not p.exists():\n        raise FileNotFoundError(path)\n    return json.loads(p.read_text())\n\nclass Store:\n    def __init__(self):\n        self.items = []\n\n    def add(self, item):\n        self.items.append(item)`;

const toDelete = [];
const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(async r => ({
  status: r.status, body: await r.json().catch(() => ({})),
}));
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });

// ── DOM stub ────────────────────────────────────────────────────────────────
class El {
  constructor(id) {
    this.id = id || ''; this.innerHTML = ''; this.textContent = ''; this.value = '';
    this.style = {}; this.children = []; this.classList = { add(){}, remove(){}, toggle(){} };
    this.scrollTop = 0; this.scrollHeight = 0;
  }
  addEventListener() {} appendChild(c) { return c; }
  setAttribute() {} getAttribute() { return ''; }
  focus() {} select() {} click() {} remove() {} dispatch() {}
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
    createElement: t => new El(t), addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [], body: new El('body'),
  },
  window: { addEventListener() {}, location: { href: FRONT + '/prism' } },
  navigator: { clipboard: {}, userAgent: 'node-r3' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(FRONT + u, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
Object.defineProperty(sandbox, 'renderWorkflowChat', {
  value: (area, cfg) => { sandbox.__chatCfg = cfg; }, writable: false, configurable: true,
});
vm.createContext(sandbox);
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // ── 1. Structural: no control asks the human to state a type ─────────────
  section('Structural invariant — no human-facing type control');
  check('no type select in index.html', !/<select[^>]*id="[^"]*type[^"]*"/i.test(html));
  check('no type select in the desk template',
        !/id="desk-type"/.test(script) && !/<select[^>]*desk-type/.test(script));
  check('no control writes _desk.type from human input',
        !/onchange="_desk\.type/.test(script) && !/onchange='_desk\.type/.test(script));
  check('no surface registers a selectId', !/selectId/.test(script));
  check('/classify is called from exactly ONE place (the advisory XHR)',
        (script.match(/apiPost\('\/classify'/g) || []).length === 1);
  check('that one call site is inside _classifyRun (machine-to-machine)',
        /async function _classifyRun[\s\S]{0,900}apiPost\('\/classify'/.test(script));
  check('the classify wiring has no select listener',
        !/_classifyWire[\s\S]{0,400}addEventListener\('change'/.test(script));

  // ── 2. Live: the desk renders the advisory chip, not a control ───────────
  section('Live — desk surface');
  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(900);
  await run('renderDesk(document.getElementById("content-area"))');
  const deskHtml = byId['content-area'].innerHTML;
  // The invariant: no control lets a human STATE an artifact type. (The
  // queue pager's page-size select is legitimate — it is not a type control.)
  check('the rendered desk has no type control',
        !/id="desk-type"/.test(deskHtml)
        && !/option value="(unordered|formatted|dictation|media|code)"/.test(deskHtml));
  check('the advisory hint element exists', !!byId['desk-type-hint']);

  // The advisory verdict still works (the heuristic feeds the chip + state).
  byId['desk-content'].value = PYCODE;
  run('_classifySurfaces.desk.filename = ""');
  run('_classifyTrigger(_classifySurfaces.desk)');
  await sleep(700);
  check('code input -> advisory verdict lands in state', run('_desk.type') === 'code');
  check('the chip shows the detected type', /detected/.test(byId['desk-type-hint'].innerHTML)
        && /code/.test(byId['desk-type-hint'].innerHTML));

  // File ingest: the filename feeds the SAME advisory path — no control.
  byId['desk-content'].value = '';
  run('_classifySurfaces.desk.filename = "clip.mp4"');
  run('_classifySurfaces.desk.lastKey = null');
  await run('_classifyRun(_classifySurfaces.desk)');
  check('media filename -> advisory verdict (media)', run('_desk.type') === 'media'
        && /media/.test(byId['desk-type-hint'].innerHTML));
  run('_classifySurfaces.desk.filename = ""');

  // ── 3. Live: the workflows tree has no type control either ───────────────
  section('Live — workflows tree');
  await run('renderWorkflows(document.getElementById("content-area"))');
  const wfHtml = byId['content-area'].innerHTML;
  check('the workflows tree has no type control',
        !/option value="(unordered|formatted|dictation|media|code)"/.test(wfHtml));

  // ── 4. Backend: the heuristic is intact, as advisory infrastructure ──────
  section('Backend — /classify stays (advisory)');
  let r = (await apiPost('/classify', { content: PYCODE, filename: '' })).body;
  check('the heuristic still infers code', r.type === 'code' && Array.isArray(r.basis));
  r = (await apiPost('/classify', { content: PROSE, filename: '' })).body;
  check('prose -> unordered (the default a human would never state)', r.type === 'unordered');

  // ── 5. End-to-end: lens creation carries the INFERRED type ───────────────
  section('End-to-end — no human type statement needed');
  await run('renderDesk(document.getElementById("content-area"))');
  byId['desk-content'].value = PROSE;
  run('_desk.content = ' + JSON.stringify(PROSE));
  run('_desk.delta = "r3 boundary-submit delta"');   // T-01: required at the desk
  run('_contract = { type: "unordered", path: null, lens: "requirements", seed_word: "Genesis", content: "fixture thought", references: [], interpretation: "fixture interpretation", confirmed: true, status: "ratified" };');   // XW-06: the gate keys on contract confirmation
  run('_desk.lens = "requirements"');
  // The advisory verdict for THIS input (the media test above left the state
  // on 'media' — classification is per-input, and so must the submit).
  run('_classifySurfaces.desk.lastKey = null');
  await run('_classifyRun(_classifySurfaces.desk)');
  sandbox.__chatCfg = null;
  await run('deskSubmit()');
  await sleep(2500);
  const cfg = sandbox.__chatCfg;
  check('the lens was created without any human type statement',
        !!cfg && String(cfg.artifactPath || '').startsWith('requirements/'));
  if (cfg && cfg.gibberishPath) toDelete.push(cfg.gibberishPath);
  if (cfg && cfg.artifactPath) toDelete.push(cfg.artifactPath);
  const ing = cfg && cfg.gibberishPath
    ? (await api('/file?path=' + encodeURIComponent(cfg.gibberishPath))).body : null;
  check('the saved artifact carries the INFERRED type (unordered)',
        ing && /\*\*Type:\*\* unordered/.test(ing.content), ing && ing.content.slice(0, 120));

  for (const p of toDelete) await apiDel('/file?path=' + encodeURIComponent(p));

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('R-03: no UI control asks the human to state a type; /classify is advisory XHR only; the heuristic still feeds the chip.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });