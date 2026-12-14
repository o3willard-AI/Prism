// Prism F10 regression test — auto-classification at ingest.
//
// Exercises classification through the REAL backend (Apache -> api-server):
//   - POST /classify: deterministic type inference (content + filename),
//     every verdict carrying a human-readable basis
//   - desk surface: typing advisory-classifies into _desk.type and the
//     hint chip — R-03: there is NO human-facing type control at all
//     (the boundary is asserted by e2e-verify-r3.js)
//   - stale-response race guard (newer input wins)
//   - all three ingest surfaces (desk / legacy Ingest / wizard quick-ingest)
//     share the ONE backend rule — no divergent local heuristics left
//   - end-to-end: desk submit carries the inferred type into the saved
//     artifact's provenance header
//
// Prereqs: python3 prism/api-server.py on :8082, Apache serving /prism/.
// Usage: node scripts/e2e-verify-f10.js   (exit 0 = all checks pass)
const fs = require('fs');
const path = require('path');
const vm = require('vm');
// One definition of the environment, shared by every suite. These
// suites used to resolve prism/ relative to ROOT, which is
// correct only when launched from the repo root -- so running one from
// anywhere else quietly read a file that was not there.
const { ROOT, FRONT } = require('./lib/env.js');

const html = fs.readFileSync(path.join(ROOT, 'prism/index.html'), 'utf8');
const script = fs.readFileSync(path.join(ROOT, 'prism/app.js'), 'utf8');

class El {
  constructor(id) {
    this.id = id || '';
    this.innerHTML = ''; this.textContent = ''; this.value = '';
    this.style = {}; this.disabled = false;
    this.classList = { add(){}, remove(){}, toggle(){} };
    this.scrollTop = 0; this.scrollHeight = 0;
    this._listeners = {};
  }
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
  dispatch(t, ev) { (this._listeners[t] || []).forEach(fn => fn(ev || {})); }
  appendChild(c) { return c; }
  setAttribute() {} getAttribute() { return ''; }
  focus() {} select() {} click() {} querySelector() { return new El(); }
  querySelectorAll() { return []; } remove() {}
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
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    body: new El('body'),
  },
  window: { addEventListener() {}, location: { href: FRONT + '/prism' } },
  navigator: { clipboard: {}, userAgent: 'node-f10' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  // REL-01: resolve relative URLs against the PAGE url, like a browser does —
  // app.js fetches '../VERSION' (relative to /prism/index.html), and naive
  // string-concatenation with FRONT cannot express that.
  fetch: (u, o) => fetch(new URL(u, FRONT + '/prism/index.html').href, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
// renderView / renderWorkflowChat are heavyweight — spy them so deskSubmit
// stops at "chat launched" instead of running the full workflow runner.
const installSpy = (name, fn) => Object.defineProperty(sandbox, name, {
  value: fn, writable: false, configurable: true,
});
installSpy('renderView', async v => { sandbox.__lastView = v; });
installSpy('renderWorkflowChat', (area, cfg) => { sandbox.__chatCfg = cfg; });

vm.createContext(sandbox);
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); if (!cond) console.log('FAIL at:', name); };
const api = (path, opts) => fetch(FRONT + path, opts).then(r => r.json());
const apiPost = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TOKEN = 'f10tok' + Date.now().toString(36);
const PYCODE = `import json\nfrom pathlib import Path\n\ndef load_${TOKEN}(path):\n    p = Path(path)\n    if not p.exists():\n        raise FileNotFoundError(path)\n    return json.loads(p.read_text())\n\nclass Store:\n    def __init__(self):\n        self.items = []\n\n    def add(self, item):\n        self.items.append(item)`;
// Prose the desk CAN route into a lens (lens creation only accepts text
// artifacts — code correctly gets an unsupported-type response).
const PROSE = `so basically the ${TOKEN} export feature keeps failing whenever the report gets big and the ops team has been complaining about it for weeks. honestly i think the whole pipeline needs a rethink before we add more features. we also had that weird incident with the staging deploy on tuesday but that might be unrelated. i want to talk to the support team about what they are hearing from customers before we commit to anything.`;

(async () => {
  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(800);   // boot IIFE settles

  // ── 1) Backend /classify contract ────────────────────────────────────────
  check('classifier functions exist in UI',
    run('typeof _classifyRun') === 'function' &&
    run('typeof _classifyWire') === 'function' &&
    run('typeof _classifyTrigger') === 'function');

  let r = await apiPost('/prism/api/classify', { content: PYCODE });
  check('code content -> code', r.type === 'code');
  check('code verdict is high confidence', r.confidence === 'high');
  check('verdict carries a basis', Array.isArray(r.basis) && r.basis.length > 0);

  r = await apiPost('/prism/api/classify', { content: '# Title\n\n## A\n- one\n- two\n## B\n1. first\n2. second', filename: '' });
  check('markdown content -> formatted', r.type === 'formatted');

  r = await apiPost('/prism/api/classify', { content: 'a,b,c\n1,2,3\n4,5,6\n7,8,9\n10,11,12', filename: '' });
  check('csv content -> formatted', r.type === 'formatted');

  r = await apiPost('/prism/api/classify', { content: 'ok so um, i was thinking we should, like, change the flow. uh, you know, the onboarding. so yeah, simplify it.', filename: '' });
  check('spoken fillers -> dictation', r.type === 'dictation');

  r = await apiPost('/prism/api/classify', { content: 'quick note about nothing much', filename: 'team-voice-transcript.md' });
  check('transcript filename -> dictation', r.type === 'dictation');

  r = await apiPost('/prism/api/classify', { content: '', filename: 'clip.mp4' });
  check('media filename -> media', r.type === 'media');

  r = await apiPost('/prism/api/classify', { content: '', filename: '' });
  check('empty input -> unordered default', r.type === 'unordered' && r.confidence === 'default');

  // ── 2) Desk surface: advisory classification as the user types ─────────
  await run('renderDesk(document.getElementById("content-area"))');
  check('desk registers a classify surface', !!run('_classifySurfaces.desk'));
  const desk = run('_classifySurfaces.desk');

  // R-03 boundary: the desk renders NO type control — only the advisory chip.
  // (The queue pager's page-size select is legitimate — not a type control.)
  const deskHtml = byId['content-area'].innerHTML;
  check('R-03: the desk renders no type control',
        !/id="desk-type"/.test(deskHtml)
        && !/option value="(unordered|formatted|dictation|media|code)"/.test(deskHtml));
  check('R-03: the advisory hint element exists', /id="desk-type-hint"/.test(deskHtml));

  byId['desk-content'].value = PYCODE;
  run('_classifyTrigger(_classifySurfaces.desk)');
  await sleep(700);   // 350ms debounce + real HTTP
  check('the advisory verdict lands in state', run('_desk.type') === 'code');
  check('hint shows detected type + basis',
    String(byId['desk-type-hint'].innerHTML).includes('detected') &&
    String(byId['desk-type-hint'].innerHTML).includes('code'));

  // ── 3) R-03: no human override exists — the machine keeps inferring ─────
  // There is no select to override, so re-classification simply keeps the
  // machine's verdict current.
  byId['desk-content'].value = PYCODE + '\n# more typing after';
  run('_classifyTrigger(_classifySurfaces.desk)');
  await sleep(700);
  check('the machine keeps inferring (no sticky human override)', run('_desk.type') === 'code');

  // ── 4) Stale-response race guard ─────────────────────────────────────────
  const desk2 = run(`(() => {
    _classifySurfaces.desk = { contentId: 'desk-content',
      hintId: 'desk-type-hint', filename: '', seq: 0,
      timer: null, lastKey: null, onClassified: v => { _desk.type = v; } };
    return _classifySurfaces.desk; })()`);
  run('_desk.type = "dictation"');   // a prior verdict — a stale response must not overwrite it
  byId['desk-content'].value = PYCODE;
  desk2.lastKey = null;
  const p1 = run('_classifyRun(_classifySurfaces.desk)');  // in flight…
  desk2.seq += 1;                                          // …superseded by newer input
  await p1;
  check('stale classification response dropped', run('_desk.type') !== 'code');

  // ── 5) One surface, one rule ────────────────────────────────────────────
  // F17 removed the Ingest page and the wizard, so there is exactly one
  // classify surface left. The law F10 established — one shared rule, no
  // per-surface drift — now holds by construction, and the checks below
  // assert both that the desk is that surface and that the retired ones are
  // genuinely gone.
  check('the desk registers the classify surface', !!run('_classifySurfaces.desk'));
  check('R-03: the desk renders no type select (invariant)',
        !/id="desk-type"/.test(byId['content-area'].innerHTML));
  check('the desk hint element exists', !!byId['desk-type-hint']);
  // Build a fresh surface, as a fresh render would.
  run(`_classifySurfaces.desk = { contentId: 'desk-content',
      hintId: 'desk-type-hint', filename: '', seq: 0,
      timer: null, lastKey: null, onClassified: v => { _desk.type = v; } };`);
  byId['desk-content'].value = PYCODE;
  await run(`(async () => { await _classifyRun(_classifySurfaces.desk); })()`);
  check('the one surface gets the shared verdict', run('_desk.type') === 'code');
  check('the retired ingest surface is gone', !/renderIngest\(/.test(script));
  check('the retired quick-ingest surface is gone',
    !/_classifySurfaces\.qi|_classifySurfaces\.ing/.test(script));

  // old hardcoded extension lists are gone from the source
  check('deskFileSelect has no hardcoded ext list',
    !/deskFileSelect[\s\S]{0,900}\['js','ts','py'/.test(script));
  check('no retired surface has a hardcoded ext list',
    !/handleFileSelect[\s\S]{0,1400}\['mp3','mp4'/.test(script)
    && !/handleQIFileSelect[\s\S]{0,900}\['mp3','mp4'/.test(script));

  // ── 6) End-to-end: desk submit carries the inferred type ─────────────────
  // Lens creation only accepts text artifacts, so the e2e path uses prose
  // (inferred 'unordered') — the code path is exercised at surface level
  // above. Inferred type must land in the saved artifact's provenance.
  await run('renderDesk(document.getElementById("content-area"))');
  byId['desk-content'].value = PROSE;
  run('_desk.content = ' + JSON.stringify(PROSE));
  run('_desk.delta = "f10 classify-submit delta"');   // T-01: required at the desk
  run('_contract = { type: "unordered", path: null, lens: "requirements", seed_word: "Genesis", content: "fixture thought", references: [], interpretation: "fixture interpretation", confirmed: true, status: "ratified" };');   // XW-06: the gate keys on contract confirmation
  run('_classifyTrigger(_classifySurfaces.desk)');
  await sleep(700);
  check('pre-submit classification landed (prose -> unordered)', run('_desk.type') === 'unordered');

  run("deskLensDoor('requirements')");
  await sleep(2500);  // ingest + from-seed + chat launch
  check('desk submitted into the chat', !!sandbox.__chatCfg &&
    String(sandbox.__chatCfg.artifactPath || '').startsWith('requirements/'));

  // find the ingestion artifact created by deskSubmit (newest in unprocessed)
  const list = await api('/prism/api/list?path=' + encodeURIComponent('ingestion/unprocessed'));
  const mine = (list || []).filter(f => f.type === 'file')
    .sort((a, b) => b.name.localeCompare(a.name));
  check('an ingestion artifact exists', mine.length > 0);
  let foundType = null, ingPath = null;
  for (const f of mine.slice(0, 4)) {
    const doc = await api('/prism/api/file?path=' + encodeURIComponent(f.path));
    if ((doc.content || '').includes(TOKEN)) { foundType = (doc.content.match(/\*\*Type:\*\* (\w+)/) || [])[1]; ingPath = f.path; break; }
  }
  check('saved artifact carries inferred Type: unordered', foundType === 'unordered');

  // ── 7) REL-01: the version surface ─────────────────────────────────────
  // The footer shows the version fetched at runtime from the repo-root
  // VERSION file through the static front door. The assertion READS the
  // version — it never duplicates the literal.
  const versionFile = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
  await run('_loadVersion()');
  await sleep(400);
  check('the footer carries the version from the VERSION file (REL-01)',
        byId['prism-version'].textContent === versionFile,
        JSON.stringify(byId['prism-version'].textContent));
  const staticVersion = await fetch(FRONT + '/VERSION').then(r => r.text());
  check('the static front door serves the same VERSION (REL-01)',
        staticVersion.trim() === versionFile, staticVersion.slice(0, 40));
  // Negative: the vault-confined API route is NOT the source — it cannot
  // serve a repo-root file, which is why the footer rides the static door.
  const apiVer = await fetch(FRONT + '/prism/api/file?path=VERSION');
  check('the API /file route is not the source (vault-confined) (REL-01)',
        !apiVer.ok, `status=${apiVer.status}`);

  // ── 8) REL-06: the liveness route the start.sh probe expects ────────────
  // start.sh probes `curl -sf http://127.0.0.1:8082/status` — the Prism
  // backend never had that route, so the probe could never succeed. The
  // front-door path is the same route the probe hits directly.
  const stRes = await fetch(FRONT + '/prism/api/status');
  const stBody = await stRes.json().catch(() => ({}));
  check('GET /prism/api/status answers 200 {ok:true} (REL-06)',
        stRes.status === 200 && stBody.ok === true,
        `status=${stRes.status} body=${JSON.stringify(stBody).slice(0, 80)}`);

  // cleanup: lens + ingestion artifact (sidecars handled by deleteThought)
  if (sandbox.__chatCfg && sandbox.__chatCfg.artifactPath) {
    await run(`deleteThought(${JSON.stringify(sandbox.__chatCfg.artifactPath)}, 'requirements')`);
    await sleep(600);
  }
  if (ingPath) {
    await fetch(FRONT + '/prism/api/file?path=' + encodeURIComponent(ingPath), { method: 'DELETE' });
  }
  // Immutable source mirrors live outside the API's DELETE-allowed roots
  // (by design — deletion semantics stop at the lens). The harness owns its
  // own noise: remove any source/ file carrying the test token.
  const sourceRoot = path.join(ROOT, 'prism', 'vault', 'source');
  for (const dir of fs.readdirSync(sourceRoot)) {
    const dd = path.join(sourceRoot, dir);
    if (!fs.statSync(dd).isDirectory()) continue;
    for (const f of fs.readdirSync(dd)) {
      const fp = path.join(dd, f);
      if (f.endsWith('.md') && fs.readFileSync(fp, 'utf8').includes(TOKEN)) fs.unlinkSync(fp);
    }
  }

  const pass = results.filter(r => r[1]).length;
  console.log(results.map(([n, ok]) => (ok ? 'PASS ' : 'FAIL ') + n).join('\n'));
  console.log(`\n${pass}/${results.length} checks passed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });
