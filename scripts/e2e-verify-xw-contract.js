// Prism end-to-end regression test — XW-04: the contract step.
//
// "Create the contract" REPLACES the old ask-the-agent prompt. The button is
// the ONLY path into contract state (F7: exactly one builder); the synthesis
// it triggers is SERVICED (F8 — the existing interrogation entry point); the
// produced object is the INPUT CONTRACT of lenscraft/00 component 2,
// VERBATIM: the artifact's type and path, the lens/seed-word identity, the
// raw content, and any load-bearing reference documents. No extra required
// fields the doc does not name. The human's only gate is confirmation, never
// taxonomy (F31 / R-03 generalized).
//
// The yes/no confirmation loop both ways is the next wave's slice and
// extends THIS suite when it lands.
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-xw-contract.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const script = fs.readFileSync(path.join(ROOT, 'prism', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'prism', 'index.html'), 'utf8');
const DOC = fs.readFileSync(path.join(ROOT, 'lenscraft', '00-lens-anatomy.md'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 'xwct' + Date.now().toString(36);
const PROSE = `We keep blocking on the review queue. ${TOKEN}: one contract before commitment.`;
const toDelete = [];

// ── DOM stub (same posture as t1/o3: stub the browser, never the app) ──────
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
  navigator: { clipboard: {}, userAgent: 'node-xwct' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(new URL(u, FRONT + '/prism/index.html').href, o),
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
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reqCount = async () => ((await api('/lenses')).lenses.hypotheses || []).length;

(async () => {
  // ── 0. Static shape ────────────────────────────────────────────────────────
  section('Static shape');
  const OLD_PROMPT = "Ask the agent what I'm actually building";
  check('the old prompt string is GONE from UI code',
        !script.includes(OLD_PROMPT) && !html.includes(OLD_PROMPT));
  check('the old button id is gone (replaced, not shadowed)',
        !/desk-interrogate-btn/.test(script) && !/desk-interrogate-btn/.test(html));
  check('the ONE primary button exists, labelled exactly "Create the contract"',
        /id="desk-contract-btn"/.test(script) &&
        /✦ Create the contract/.test(script) &&
        /class="desk-door desk-door-primary" id="desk-contract-btn"/.test(script) &&
        /onclick="deskCreateContract\(\)"/.test(script));
  check('it is the ONLY primary button at the contract step',
        (script.match(/desk-door-primary/g) || []).length === 1);
  // F7: exactly one builder — one assignment shape, one entry point.
  check('ONE builder: deskCreateContract is the only path into contract state',
        (script.match(/_contract = \{/g) || []).length === 1 &&
        /function deskCreateContract\(/.test(script));
  // XW-06: the confirmation loop + the gate reading the bar from its single source.
  check('the confirmation handlers exist and the bar is read from its single source (XW-06)',
        /async function deskConfirmYes/.test(script) &&
        /function deskConfirmNo/.test(script) &&
        /_wfLoadThresholds\(\)/.test(script) &&
        /r\.verdict === 'ready'/.test(script));
  check('"no" re-enters the EXISTING PM loop — no new dialog machinery (F7)',
        /_deskInterrogateRender\(\)/.test(script) &&
        !/deskRefineDialog|refinement-dialog/i.test(script));
  // The definition anchor: the doc NAMES the fields the object must carry.
  check('lenscraft/00 component 2 names the contract fields (the anchor)',
        /### 2\. Input contract/.test(DOC) &&
        /artifact's type and\s+path/.test(DOC) &&
        /lens\/seed-word identity/.test(DOC) &&
        /raw content/.test(DOC) &&
        /reference documents/.test(DOC));

  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(800);   // boot settle

  try {
    // ── 1. The guard: no thought, no contract ────────────────────────────────
    section('Guard');
    await run('renderDesk(document.getElementById("content-area"))');
    run('_desk.content = ""');
    await run('deskCreateContract()');
    await sleep(300);
    check('an empty desk produces NO contract', run('_contract') === null);
    check('and says what is missing',
          /something to work with/.test(byId['desk-contract-out'].innerHTML),
          byId['desk-contract-out'].innerHTML.slice(0, 100));

    // ── 2. Click -> contract object, field-for-field against lenscraft/00 ────
    section('The contract object (field-for-field)');
    run('_desk.content = ' + JSON.stringify(PROSE));
    run('_desk.type = "unordered"');
    await run('deskCreateContract()');
    await sleep(600);   // the synthesis round trip (no agent -> honest unavailable)
    const c = run('JSON.stringify(_contract)');
    const contract = JSON.parse(c);
    check('the button PRODUCED the contract object', !!contract && typeof contract === 'object');
    check('the fields are EXACTLY lenscraft/00 component 2\'s — plus the determination record (XW-02/05)',
          JSON.stringify(Object.keys(contract).sort()) ===
          JSON.stringify(['content', 'disposition', 'lens', 'path', 'references', 'seed_word', 'type']),
          Object.keys(contract).join(','));
    check('the determination record is the judgment BESIDE the contract (XW-02/05)',
          contract.disposition && typeof contract.disposition === 'object'
          && ['craft', 'lend'].includes(contract.disposition.disposition)
          && typeof contract.disposition.judged === 'boolean',
          JSON.stringify(contract.disposition).slice(0, 120));
    check('the artifact\'s type is present and shaped', typeof contract.type === 'string' && contract.type.length > 0, contract.type);
    check('the artifact\'s path is present (null until ingest assigns it — honest, not unspoken)',
          'path' in contract && contract.path === null, String(contract.path));
    check('the lens/seed-word identity is present (null until the proposal fills it)',
          'lens' in contract && contract.lens === null &&
          'seed_word' in contract && contract.seed_word === null);
    check('the raw content is present, verbatim', contract.content === PROSE);
    check('load-bearing reference documents are present ("any" — none declared)',
          Array.isArray(contract.references) && contract.references.length === 0);
    const card = byId['desk-contract-out'].innerHTML;
    check('the contract PARKS visibly on the desk (the confirmation gate to come)',
          /parked/i.test(card) && /Artifact type/.test(card) && /Artifact path/.test(card) &&
          /Lens/.test(card) && /Seed word/.test(card) && /Raw content/.test(card) &&
          /Reference documents/.test(card), card.slice(0, 120));

    // ── 3. The synthesis it triggered is SERVICED (F8) ───────────────────────
    section('Serviced synthesis');
    check('the interrogation ran and answered HONESTLY (no agent configured here)',
          /isn't available|available/.test(byId['desk-interrogate-out'].innerHTML),
          byId['desk-interrogate-out'].innerHTML.slice(0, 100));

    // ── 4. The agent's proposal fills the identity fields ────────────────────
    section('Identity from the synthesis');
    run('_INTERROGATE_STATE.reply = { asked: true, verdict: "ready", questions: [], proposed_shape: "hypotheses" };');
    run('_deskContractSyncShape()');
    const c2 = JSON.parse(run('JSON.stringify(_contract)'));
    check('the proposal fills the lens identity', c2.lens === 'hypotheses', c2.lens);
    check('and the seed-word identity follows the lens (Epiphany)',
          c2.seed_word === 'Epiphany', c2.seed_word);
    check('the card re-rendered with the identity',
          /hypotheses/.test(byId['desk-contract-out'].innerHTML) &&
          /Epiphany/.test(byId['desk-contract-out'].innerHTML));

    // ── 5. The yes/no confirmation loop — BOTH WAYS (XW-06) ────────────────────
    section('The confirmation loop (XW-06)');
    // A ready synthesis WITH an interpretation: the confirmation screen states
    // it as one sentence and offers exactly yes/no.
    const SENTENCE = `The team can decide ${TOKEN} without waiting on the review queue.`;
    run(`_INTERROGATE_STATE.reply = { asked: true, verdict: "ready", questions: [], proposed_shape: "hypotheses", understanding: ${JSON.stringify(SENTENCE)} };`);
    run('_deskContractSyncShape()');
    run('_deskContractRender()');
    let confCard = byId['desk-contract-out'].innerHTML;
    check('the confirmation screen states the interpretation as ONE sentence',
          confCard.includes(SENTENCE), confCard.slice(0, 140));
    check('and offers ONLY yes/no — no free text, no multi-choice, no taxonomy',
          (confCard.match(/<button/g) || []).length === 2 &&
          /deskConfirmYes\(\)/.test(confCard) && /deskConfirmNo\(\)/.test(confCard) &&
          !/<input|<textarea|<select/.test(confCard),
          `buttons=${(confCard.match(/<button/g) || []).length}`);
    // The bar is EVIDENCE from the single source — the hypotheses bar is 85%.
    check('the clarity bar is surfaced as evidence from its single source (85% for hypotheses)',
          /85%/.test(confCard) && /confidence-thresholds\.md/.test(confCard), confCard.slice(0, 200));

    // YES + threshold-pass -> RATIFY.
    await run('deskConfirmYes()');
    await sleep(400);
    const cA = JSON.parse(run('JSON.stringify(_contract)'));
    check('yes + threshold-pass RATIFIES',
          cA.confirmed === true && cA.status === 'ratified', JSON.stringify(cA).slice(0, 120));
    check('the ratified card says so, and the gate is open',
          /Ratified/.test(byId['desk-contract-out'].innerHTML) && run('_deskGateLocked()') === false);

    // YES + threshold-below -> the honest hold (the bar never vetoes the yes
    // by itself, but ratification requires BOTH).
    run('_desk.content = ' + JSON.stringify(PROSE));
    await run('deskCreateContract()');          // rebuild — the synthesis is honest (no agent here)
    await sleep(500);
    run(`_INTERROGATE_STATE.reply = { asked: true, verdict: "need_more", questions: ["What must the team decide without waiting?"], understanding: "A first reading of the problem." };`);
    run('_deskContractSyncShape()');
    await run('deskConfirmYes()');
    await sleep(400);
    const cB = JSON.parse(run('JSON.stringify(_contract)'));
    check('yes + threshold-below does NOT ratify — the honest hold',
          cB.confirmed === false && cB.status === 'held', JSON.stringify(cB).slice(0, 120));
    check('the hold states WHY (context not sufficient) and keeps the human in the loop',
          /not yet sufficient|clarity bar/.test(byId['desk-contract-out'].innerHTML),
          byId['desk-contract-out'].innerHTML.slice(0, 140));
    check('the doors stay locked on a hold', run('_deskGateLocked()') === true);

    // NO -> back into the EXISTING one-question-at-a-time PM loop.
    run('deskConfirmNo()');
    await sleep(300);
    check('no re-enters the PM loop — the open question comes back for refinement',
          /What must the team decide without waiting\?/.test(byId['desk-interrogate-out'].innerHTML),
          byId['desk-interrogate-out'].innerHTML.slice(0, 120));
    check('and nothing is ratified on a "no"',
          JSON.parse(run('JSON.stringify(_contract)')).status === 'refining');

    // ── 6. Committing consumes the contract (the state resets with the desk) ──
    section('Commitment consumes the contract');
    run(`_INTERROGATE_STATE.reply = { asked: true, verdict: "ready", questions: [], proposed_shape: "hypotheses", understanding: "The ratified reading for the commitment test." };`);
    run('_deskContractSyncShape()');
    await run('deskConfirmYes()');
    await sleep(400);
    check('the contract is ratified through the real yes path before commitment',
          JSON.parse(run('JSON.stringify(_contract)')).status === 'ratified');
    run('_desk.lens = "hypotheses"');
    run('_deskPrivate = true');   // like t1: private submit — no source mirror to clean up
    const before = await reqCount();
    sandbox.__chatCfg = null;
    await run('deskSubmit()');
    await sleep(2500);
    const cfg = sandbox.__chatCfg;
    check('the lens was created through the normal path',
          !!cfg && String(cfg.artifactPath || '').startsWith('hypotheses/'),
          JSON.stringify(cfg && cfg.artifactPath));
    if (cfg && cfg.artifactPath) toDelete.push(cfg.artifactPath);
    if (cfg && cfg.gibberishPath) toDelete.push(cfg.gibberishPath);
    // XW-03: the created lens carries the SYNTHESIS-DERIVED delta — the same
    // front-matter shape T-01 stored; never blank-by-accident (F17).
    const committedLens = cfg && cfg.artifactPath
      ? await api('/file?path=' + encodeURIComponent(cfg.artifactPath)) : null;
    check('the created lens carries the synthesis-derived delta (XW-03: non-empty)',
          committedLens && /\*\*Outcome delta:\*\* \S/.test(committedLens.content || ''),
          (committedLens && committedLens.content || '').slice(0, 160));
    check('the contract state reset with the desk (a committed lens consumed it)',
          run('_contract') === null);
    check('the lens creation was not disturbed by the contract step',
          (await reqCount()) === before + 1);
    // ── 7. XW-03: the from-seed parameter window ────────────────────────────
    // (c) an explicit outcome_delta is HONOURED (the compat window, one
    // release); (d) omitted, the route DERIVES it from the seed — never
    // blank-by-accident; (a) no UI surface asks a human for a delta.
    section('from-seed parameter window (XW-03)');
    const seed2 = await apiPost('/ingest', {
      type: 'unordered', title: `${TOKEN}-window`,
      content: 'a seed for the parameter-window checks', is_private: true,
    });
    if (seed2.path) toDelete.push(seed2.path);
    const expl = await apiPost('/lenses/from-seed', {
      lens: 'hypotheses', title: `${TOKEN}-explicit`, seed: seed2.path,
      outcome_delta: 'the explicit delta is honoured',
    });
    if (expl.path) toDelete.push(expl.path);
    const explDoc = expl.path ? await api('/file?path=' + encodeURIComponent(expl.path)) : null;
    check('from-seed HONOURS an explicit outcome_delta (the compat window)',
          explDoc && explDoc.content.includes('**Outcome delta:** the explicit delta is honoured'),
          (explDoc && explDoc.content || '').slice(0, 160));
    const omit = await apiPost('/lenses/from-seed', {
      lens: 'hypotheses', title: `${TOKEN}-omitted`, seed: seed2.path,
    });
    if (omit.path) toDelete.push(omit.path);
    const omitDoc = omit.path ? await api('/file?path=' + encodeURIComponent(omit.path)) : null;
    check('from-seed DERIVES the delta when omitted — never blank-by-accident',
          omitDoc && /\*\*Outcome delta:\*\* a seed for the parameter-window checks/.test(omitDoc.content || ''),
          (omitDoc && omitDoc.content || '').slice(0, 200));
    check('no UI surface asks a human for a delta (XW-03)',
          !/id="desk-delta"/.test(script) && !/_desk\.delta/.test(script));
  } finally {
    for (const p of toDelete) { try { await apiDel('/file?path=' + encodeURIComponent(p)); } catch (e) {} }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('XW-04/06/03: "Create the contract" is the only path into contract state; the object matches lenscraft/00 field-for-field; the yes/no loop ratifies on yes + the bar; the outcome delta is system-derived (the field is gone) and the from-seed window honours-then-derives.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });