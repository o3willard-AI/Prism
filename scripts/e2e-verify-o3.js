// Prism end-to-end regression test — O-03: the desk step order is enforced.
//
// Order: arrival shape -> outcome delta (T-01) -> interrogation (F31) ->
// lens commitment -> doors. No lens-choice affordance is enabled before the
// interrogation output AND the delta both exist; the manual override door
// ("I'm sure — pick for me") is the ONLY bypass past the gate, and anything
// it opens is logged on the lens as unratified.
//
// This suite proves it against the REAL backend and the REAL app.js (DOM
// stubbed only):
//   - the template physically encodes the step order
//   - the lens doors render LOCKED until delta + interrogation output exist
//   - a locked door does not act (deskLensDoor and deskSubmit both refuse)
//   - interrogation output alone, or delta alone, does not open the gate
//   - delta + interrogation output opens it — and the lens carries NO
//     unratified mark
//   - the override opens it alone — and the lens is LOGGED unratified
//   - the override flag resets with the desk after a successful submit
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-o3.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const APP = path.join(ROOT, 'prism', 'app.js');
const CSS = path.join(ROOT, 'prism', 'prism.css');
const serverSrc = fs.readFileSync(path.join(ROOT, 'prism', 'api-server.py'), 'utf8');
const script = fs.readFileSync(APP, 'utf8');
const cssSrc = fs.readFileSync(CSS, 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 'o3desk' + Date.now().toString(36);
const PROSE = `We keep blocking on the review queue. ${TOKEN}: name the delta, then ask.`;

// Cleanup ledger — everything this suite creates is removed in `finally`.
const toDelete = [];

// ── DOM stub (same posture as t1/f9: stub the browser, never the app) ──────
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
  navigator: { clipboard: {}, userAgent: 'node-o3' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(FRONT + u, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
vm.createContext(sandbox);
const installSpy = (name, fn) => Object.defineProperty(sandbox, name, {
  value: fn, writable: false, configurable: true,
});
// renderWorkflowChat(area, config) — the spy captures the CONFIG.
installSpy('renderWorkflowChat', (area, cfg) => { sandbox.__chatCfg = cfg; });

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(r => r.json());
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reqCount = async () => ((await api('/lenses')).lenses.requirements || []).length;
const RESET_DESK = `_desk = { content: '', type: 'unordered', lens: null, fileLoaded: null, delta: '', unratified: false }; _INTERROGATE_STATE.reply = null; _INTERROGATE_STATE.answers = []; _contract = null;`;

(async () => {
  // ── 0. Static shape: the order is in the template, the gate is in the code ─
  section('Step order + gate shape');
  const iDelta  = script.indexOf('id="desk-delta"');
  // XW-04: the contract-step button ("Create the contract") now sits at the
  // step-order position the old interrogation button held — delta -> contract
  // step -> lens commitment.
  const iAsk    = script.indexOf('id="desk-contract-btn"');
  const iDoors  = script.indexOf('Route it through a lens');
  check('the template order is delta -> contract step -> lens commitment',
        iDelta > 0 && iDelta < iAsk && iAsk < iDoors,
        `delta@${iDelta} contract@${iAsk} doors@${iDoors}`);
  check('the override door exists ("I\'m sure — pick for me")',
        /I'm sure — pick for me/.test(script) && /function deskOverridePick/.test(script));
  check('the override is the ONLY bypass: the gate lives in deskLensDoor and deskSubmit',
        /function deskLensDoor[\s\S]{0,400}_deskGateReason\(/.test(script) &&
        /async function deskSubmit[\s\S]{0,2000}_deskGateReason\(/.test(script));
  check('unratified state is set only by the override door (plus resets)',
        (script.match(/_desk\.unratified = true/g) || []).length === 1 &&
        (script.match(/deskOverridePick[\s\S]{0,200}_desk\.unratified = true/) || []).length === 1);
  check('the locked door has a visible style (.desk-door-locked)',
        /desk-door-locked/.test(script) && /\.desk-door-locked/.test(cssSrc));
  check('the creation endpoints persist the unratified mark',
        /\*\*Ratification:\*\* unratified/.test(serverSrc) &&
        /body\.get\("unratified"\)/.test(serverSrc));

  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(800);   // boot settle

  try {
    // ── 1. The doors render LOCKED with content + delta but no contract ─────
    section('No lens affordance before a ratified contract');
    run(RESET_DESK);
    run('_desk.content = ' + JSON.stringify(PROSE));
    run('_desk.delta = "the o3 gate delta"');
    await run('renderDesk(document.getElementById("content-area"))');
    const html = byId['content-area'].innerHTML;
    check('the lens doors render LOCKED (disabled + locked class)',
          /data-lens="requirements"[^>]*disabled/.test(html) &&
          /desk-door-locked/.test(html));
    check('the gate note says why (XW-06: the gate keys on confirmation), and the override is offered',
          /desk-gate-note/.test(html) && /Create the contract first/.test(html) &&
          /desk-override-btn/.test(html) && /I'm sure — pick for me/.test(html));

    // ── 2. A locked door does not ACT ─────────────────────────────────────────
    section('A locked door does not act');
    const before = await reqCount();
    sandbox.__chatCfg = null;
    run("deskLensDoor('requirements')");
    await sleep(600);
    check('deskLensDoor refuses while the gate is closed',
          sandbox.__chatCfg === null && (await reqCount()) === before,
          `chatCfg=${sandbox.__chatCfg}`);
    check('and says why (the gate reason reaches the human)',
          /Create the contract first/.test(byId['desk-error'].textContent),
          byId['desk-error'].textContent);
    run('_desk.lens = "requirements"');
    await run('deskSubmit()');
    await sleep(600);
    check('deskSubmit refuses too — the gate is not a UI-only nicety',
          sandbox.__chatCfg === null && (await reqCount()) === before);

    // ── 3. The gate keys on CONFIRMATION — not on the old halves ─────────────
    section('The gate keys on contract confirmation (XW-06)');
    // A delta + interrogation output with NO contract does NOT open the gate:
    // the gate moved to the contract confirmation.
    run('_INTERROGATE_STATE.reply = { asked: true, verdict: "ready", questions: [] };');
    run('_desk.delta = "the o3 gate delta"');
    run("deskLensDoor('requirements')");
    await sleep(400);
    check('delta + interrogation output WITHOUT a contract still locks the doors',
          sandbox.__chatCfg === null && /Create the contract first/.test(byId['desk-error'].textContent),
          byId['desk-error'].textContent);
    // An unconfirmed contract does not open it either — the yes/no IS the gate.
    const SEED_CONTRACT = (extra) => `_contract = { type: "unordered", path: null, lens: "requirements", seed_word: "Genesis", content: "o3 fixture thought", references: [], interpretation: "o3 fixture interpretation", confirmed: ${extra.confirmed}, status: "${extra.status}"${extra.holdReason ? `, holdReason: "${extra.holdReason}"` : ''} };`;
    run(SEED_CONTRACT({ confirmed: false, status: 'parked' }));
    run("deskLensDoor('requirements')");
    await sleep(400);
    check('an UNCONFIRMED contract still locks the doors',
          sandbox.__chatCfg === null && /Confirm the interpreted outcome/.test(byId['desk-error'].textContent),
          byId['desk-error'].textContent);
    run(SEED_CONTRACT({ confirmed: false, status: 'held', holdReason: 'the o3 hold: context not sufficient' }));
    run("deskLensDoor('requirements')");
    await sleep(400);
    check('a HELD contract (the bar not met) keeps the doors locked — the honest hold',
          sandbox.__chatCfg === null && /o3 hold: context not sufficient/.test(byId['desk-error'].textContent),
          byId['desk-error'].textContent);

    // ── 4. A ratified contract -> the gate opens, no mark ─────────────────────
    section('The gate opens on contract confirmation');
    run(SEED_CONTRACT({ confirmed: true, status: 'ratified' }));
    await run('renderDesk(document.getElementById("content-area"))');
    const openHtml = byId['content-area'].innerHTML;
    check('the doors render unlocked and the override disappears (no dead door)',
          !/data-lens="requirements"[^>]*disabled/.test(openHtml) &&
          /desk-override-btn[^>]*display:none/.test(openHtml));
    sandbox.__chatCfg = null;
    run("deskLensDoor('requirements')");
    await sleep(2500);
    const cfg = sandbox.__chatCfg;
    check('the door acts once the contract is ratified', !!cfg &&
          String(cfg.artifactPath || '').startsWith('requirements/'),
          JSON.stringify(cfg && cfg.artifactPath));
    if (cfg && cfg.artifactPath) toDelete.push(cfg.artifactPath);
    if (cfg && cfg.gibberishPath) toDelete.push(cfg.gibberishPath);
    const lensDoc = cfg && cfg.artifactPath
      ? await api('/file?path=' + encodeURIComponent(cfg.artifactPath)) : null;
    check('the through-the-gate lens carries NO unratified mark',
          lensDoc && !/Ratification:\*\* unratified/.test(lensDoc.content));

    // ── 5. The override is the only bypass — and it is LOGGED ─────────────────
    section('The override: the only bypass, logged unratified');
    run(RESET_DESK);
    run('_desk.content = ' + JSON.stringify(PROSE));
    run('_desk.lens = "requirements"');
    sandbox.__chatCfg = null;
    await run('deskOverridePick()');
    check('the override unlocks the gate with nothing else present',
          run('_desk.unratified') === true && run('_deskGateLocked()') === false);
    await run('renderDesk(document.getElementById("content-area"))');
    check('and the doors render unlocked',
          !/data-lens="requirements"[^>]*disabled/.test(byId['content-area'].innerHTML));
    await run('deskSubmit()');
    await sleep(2500);
    const cfg2 = sandbox.__chatCfg;
    check('the override path creates the lens (delta and interrogation both absent)',
          !!cfg2 && String(cfg2.artifactPath || '').startsWith('requirements/'),
          JSON.stringify(cfg2 && cfg2.artifactPath));
    if (cfg2 && cfg2.artifactPath) toDelete.push(cfg2.artifactPath);
    if (cfg2 && cfg2.gibberishPath) toDelete.push(cfg2.gibberishPath);
    const doc2 = cfg2 && cfg2.artifactPath
      ? await api('/file?path=' + encodeURIComponent(cfg2.artifactPath)) : null;
    check('the overridden lens is LOGGED unratified (the honest mark)',
          doc2 && /\*\*Ratification:\*\* unratified/.test(doc2.content),
          doc2 && doc2.content.slice(0, 240));
    check('the session greeting says so too',
          cfg2 && /unratified/.test(cfg2.agentGreeting || ''),
          cfg2 && (cfg2.agentGreeting || '').slice(0, 120));
    check('the override flag resets with the desk after a successful submit',
          run('_desk.unratified') === false);
  } finally {
    for (const p of toDelete) { try { await apiDel('/file?path=' + encodeURIComponent(p)); } catch (e) {} }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('O-03: the desk step order is enforced — no lens affordance before delta + interrogation; the override is the only bypass and is logged unratified.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });