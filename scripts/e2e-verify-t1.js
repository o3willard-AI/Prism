// Prism end-to-end regression test — T-01: outcome delta at the Desk.
//
// Before lens commitment, the Desk requires one input: "what must now be
// possible downstream that isn't today?" The delta becomes the Checkpoint-A
// ratification object, the measurable at test-light time, and the anchor on
// the lens (rows + session cards + the draft-to-active transition prompt).
//
// This suite proves the chain against the REAL backend and the REAL app.js
// (DOM stubbed only):
//   - submission is BLOCKED with guidance when the delta is empty
//   - the delta PERSISTS in the lens front matter (**Outcome delta:**)
//   - the delta rides into the workflow session and is visible in every
//     post-processing (draft-to-active transition) prompt
//   - the delta anchors the lens-browser row and the paused session card
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-t1.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const APP = path.join(ROOT, 'prism', 'app.js');
const serverSrc = fs.readFileSync(path.join(ROOT, 'prism', 'api-server.py'), 'utf8');
const script = fs.readFileSync(APP, 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 't1delta' + Date.now().toString(36);
const DELTA = `the ${TOKEN} team can decide X without waiting on Y`;
const today = new Date().toISOString().slice(0, 10);
const PROSE = `We keep blocking on the review queue. ${TOKEN}: ship the delta gate.`;

// Cleanup ledger — everything this suite creates is removed in `finally`.
const toDelete = [];

// ── DOM stub (same posture as f9/f10: stub the browser, never the app) ─────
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
  navigator: { clipboard: {}, userAgent: 'node-t1' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(FRONT + u, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
vm.createContext(sandbox);
// Spies must survive the script's own top-level function declarations.
const installSpy = (name, fn) => Object.defineProperty(sandbox, name, {
  value: fn, writable: false, configurable: true,
});
// renderWorkflowChat(area, config) — the spy captures the CONFIG.
installSpy('renderWorkflowChat', (area, cfg) => { sandbox.__chatCfg = cfg; });

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(r => r.json());
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reqCount = async () => ((await api('/lenses')).lenses.requirements || []).length;

(async () => {
  // ── 0. Static shape: the field exists and sits before the doors ─────────
  section('Desk shape');
  check('the desk renders a required outcome-delta input',
        /id="desk-delta"/.test(script) && /_desk\.delta = this\.value/.test(script));
  check('the delta input sits BEFORE the lens doors (commitment)',
        script.indexOf('id="desk-delta"') < script.indexOf('Route it through a lens'));
  check('deskSubmit blocks without a RATIFIED contract (XW-06: the gate keys on confirmation)',
        /_deskGateReason\(\)/.test(script.match(/async function deskSubmit[\s\S]*?\n}/)[0]) &&
        /Confirm the interpreted outcome/.test(script) &&
        !/if \(!delta\) \{/.test(script.match(/async function deskSubmit[\s\S]*?\n}/)[0]));
  check('the creation endpoints persist the delta in front matter',
        /\*\*Outcome delta:\*\*/.test(serverSrc));

  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(800);   // boot settle

  // ── 1. BLOCK without a ratified contract — with guidance, nothing created ─
  section('Block without confirmation');
  const before = await reqCount();
  await run('renderDesk(document.getElementById("content-area"))');
  byId['desk-content'].value = PROSE;
  run('_desk.content = ' + JSON.stringify(PROSE));
  run('_desk.delta = ""');
  run('_desk.lens = "requirements"');
  run('_deskPrivate = true');
  sandbox.__chatCfg = null;
  await run('deskSubmit()');
  await sleep(400);
  const err = byId['desk-error'].textContent;
  check('no contract blocks submission with guidance (XW-06)',
        /Create the contract first|Confirm the interpreted outcome/.test(err), err);
  check('nothing was ingested and no lens was created',
        sandbox.__chatCfg === null && (await reqCount()) === before,
        `chatCfg=${sandbox.__chatCfg} count=${await reqCount()}`);
  // An unconfirmed contract also blocks — the human's yes/no IS the gate now.
  run('_contract = { type: "unordered", path: null, lens: "requirements", seed_word: "Genesis", content: "t1 fixture thought", references: [], interpretation: "t1 fixture reading", confirmed: false, status: "parked" };');
  await run('deskSubmit()');
  await sleep(400);
  check('an unconfirmed contract also blocks (the yes/no IS the gate)',
        /Confirm the interpreted outcome/.test(byId['desk-error'].textContent),
        byId['desk-error'].textContent);

  // ── 2. With a ratified contract: the lens is created and the delta PERSISTS ─
  section('Persist in front matter');
  run('_desk.delta = ' + JSON.stringify(DELTA));   // T-01: flows internally until XW-03
  run('_contract = { type: "unordered", path: null, lens: "requirements", seed_word: "Genesis", content: "t1 fixture thought", references: [], interpretation: "t1 fixture reading", confirmed: true, status: "ratified" };');   // XW-06: the gate keys on contract confirmation
  await run('deskSubmit()');
  await sleep(2500);
  const cfg = sandbox.__chatCfg;
  check('the lens workflow launched with the delta', !!cfg && cfg.outcomeDelta === DELTA,
        JSON.stringify(cfg && cfg.outcomeDelta));
  check('the session greeting names the Checkpoint-A ratification object',
        cfg && /Checkpoint-A ratification object/.test(cfg.agentGreeting) && cfg.agentGreeting.includes(DELTA));
  const lensPath = cfg && cfg.artifactPath;
  if (lensPath) toDelete.push(lensPath);
  if (cfg && cfg.gibberishPath) toDelete.push(cfg.gibberishPath);
  const lensDoc = lensPath ? await api('/file?path=' + encodeURIComponent(lensPath)) : null;
  check('the lens front matter carries the outcome delta',
        lensDoc && lensDoc.content.includes('**Outcome delta:** ' + DELTA),
        lensDoc && lensDoc.content.slice(0, 200));
  const items = (await api('/lenses')).lenses.requirements || [];
  const item = items.find(i => i.path === lensPath);
  check('/lenses carries the delta for the row anchor',
        item && item.outcome_delta === DELTA, JSON.stringify(item));

  // ── 3. The delta anchors the library row ─────────────────────────────────
  section('Row anchor');
  await run('renderView("requirements")');
  const list = byId['content-area'].innerHTML;
  check('the lens-browser row shows the delta as its anchor', list.includes(DELTA));
  check('the row still opens in the panel', list.includes(`openLensInPanel('requirements','${lensPath}')`));

  // ── 4. Visible during the draft-to-active transition prompt ─────────────
  section('Transition prompt');
  run('_chat.outcomeDelta = ' + JSON.stringify(DELTA));
  for (const fn of ['_wfReqPostProcessMsg', '_wfRatPostProcessMsg', '_wfHypPostProcessMsg', '_wfUxPostProcessMsg']) {
    const msg = run(`${fn}()`);
    check(`${fn}() shows the delta at the transition`,
          msg.includes(DELTA) && /Checkpoint-A ratification object/.test(msg) && /test-light measurable/.test(msg),
          msg.slice(0, 120));
  }
  run('_chat.outcomeDelta = null');
  check('no delta -> no placeholder at the transition',
        !run('_wfHypPostProcessMsg()').includes('Outcome delta'));

  // ── 5. Resuming a draft picks the delta back up ──────────────────────────
  section('Resume carries the delta');
  if (!lensPath) { console.log('  (skipped: no lens was created above)'); fail++; }
  else {
  sandbox.__chatCfg = null;
  await run(`continueWorkflow(${JSON.stringify(lensPath)}, 'requirements', 'req-content')`);
  await sleep(800);
  check('continueWorkflow carries the delta into the session',
        sandbox.__chatCfg && sandbox.__chatCfg.outcomeDelta === DELTA,
        JSON.stringify(sandbox.__chatCfg && sandbox.__chatCfg.outcomeDelta));
  check('the resume greeting names the ratification object',
        sandbox.__chatCfg && /Checkpoint-A ratification object/.test(sandbox.__chatCfg.agentGreeting));
  }

  // ── 6. The crafting session card anchors the delta ───────────────────────
  section('Session card anchor');
  const pausePath = (lensPath || `requirements/${today}-t1-none-${TOKEN}.md`).replace(/\.md$/, '-pause.md');
  await apiPost('/file', { path: pausePath, is_private: true,
    content: `**Step:** awaiting-prd-gate\n**Paused:** ${today}\n\n---\n\npaused for the t1 suite\n` });
  toDelete.push(pausePath);
  const paused = ((await api('/lenses')).paused || []).filter(p => p.path === lensPath);
  check('/lenses paused entry carries the delta (session-card anchor)',
        paused.length === 1 && paused[0].outcome_delta === DELTA, JSON.stringify(paused));
  await run('renderDesk(document.getElementById("content-area"))');
  check('the desk session card shows the delta',
        byId['content-area'].innerHTML.includes(DELTA));

  // cleanup
  for (const p of toDelete) await apiDel('/file?path=' + encodeURIComponent(p));

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('T-01: the desk blocks without a delta; the delta persists, anchors the rows and cards, and is visible at the transition.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });