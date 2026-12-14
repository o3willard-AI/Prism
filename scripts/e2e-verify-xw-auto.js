// Prism end-to-end regression test — XW-02 + XW-05: automatic crafting/lending
// determination + new-lens-warranted check.
//
// LENDING = an existing library lens fits the input. CRAFTING = a new lens is
// warranted. The distinction is NEVER a form field or a question to the human
// (F31/R-03 generalized): the agent judges it at contract time — the SAME
// judgment class the interrogation loop makes — and the UI surfaces the
// OUTCOME ("Reusing: <lens>" / "New lens: <name>"), never the phase.
//
// This suite proves, over a SEEDED library + a stub agent:
//   (a) a fitting input -> lend + names the lens actually used + the chip
//       deep-links to that lens's row (the link is serviced);
//   (b) a non-fitting input -> craft + the contract carries the
//       lens-creation step (the commitment path creates it, and the lens
//       records the create disposition);
//   (c) both dispositions are RECORDED in the judgment record — the lend
//       seal writes the disposition on the existing lens's head; the created
//       lens names create; the ghost correction never produces a phantom
//       deep link;
//   (d) the human is never asked to choose — no form field, no question, and
//       a first-time user (no agent) gets the honest unjudged default.
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-xw-auto.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
const { startStub } = require('./lib/stub-agent.js');
assertServiceUp(API, 'Prism API');

const script = fs.readFileSync(path.join(ROOT, 'prism', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'prism', 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 'xwauto' + Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
const ALPHA = `hypotheses/${today}-xwauto-alpha-${TOKEN}.md`;
const BETA = `requirements/${today}-xwauto-beta-${TOKEN}.md`;
const FIT_RAW = `XWAUTO-FIT-ALPHA the ${TOKEN} export lens — an existing hypothesis lens already covers this.`;
const GHOST_RAW = `XWAUTO-GHOST the ${TOKEN} ghost input — name a lens that does not exist.`;
const CRAFT_RAW = `something else entirely ${TOKEN} — no library lens fits this at all.`;
const CFG = path.join(ROOT, 'prism', 'vault', 'knowledge', 'integrations', 'agentic', `xw-auto-${TOKEN}.md`);

const toDelete = [];

// ── DOM stub (same posture as t1/xw-contract: stub the browser, never the app) ─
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
  navigator: { clipboard: {}, userAgent: 'node-xwauto' },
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
installSpy('renderWorkflowChat', (area, cfg) => { sandbox.__chatCfg = cfg; });
installSpy('renderView', async v => { sandbox.__lastView = v; });
installSpy('openLensInPanel', (lens, p) => { sandbox.__opened = [lens, p]; });

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(r => r.json());
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hypCount = async () => ((await api('/lenses')).lenses.hypotheses || []).length;

(async () => {
  // ── 0. Static shape: the determination is SILENT ────────────────────────────
  section('Silent determination (F31/R-03)');
  check('no form control anywhere offers the determination (no field, no choice)',
        !/<(select|input|option|textarea)[^>]*(lending|crafting|disposition|reuse)/i.test(script) &&
        !/<(select|input|option|textarea)[^>]*(lending|crafting|disposition|reuse)/i.test(html));
  check('the outcome surfaces as fact chips ("Reusing:" / "New lens:") in the UI code',
        /Reusing: /.test(script) && /New lens: /.test(script));
  check('no new view or nav item for the determination (F8/GN-006)',
        !/data-view="(lending|crafting|disposition)"/.test(html));

  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(800);   // boot settle

  let stub = null;
  try {
    // ── 1. First-time user: no agent -> the honest unjudged default ───────────
    section('No agent: honest, not faked');
    const unjudged = await apiPost('/contract/disposition', { raw: FIT_RAW });
    check('the determination runs and says it is UNJUDGED (no agent configured)',
          unjudged.ok === true && unjudged.asked === false && unjudged.judged === false,
          JSON.stringify(unjudged).slice(0, 140));
    check('and claims NO reuse — the honest default is craft',
          unjudged.disposition === 'craft' && !unjudged.lens_path,
          JSON.stringify(unjudged).slice(0, 140));

    // ── 2. Stub agent + armed config + seeded library ─────────────────────────
    section('Seeded library + stub agent');
    stub = await startStub();
    fs.writeFileSync(CFG,
      '# xw auto determination probe\n\n**Title:** XW Auto Determinator\n**Status:** active\n' +
      '**Kind:** openai\n' +
      `**Endpoint:** ${stub.endpoint}\n**Model:** stub\n**Auth env:** PRISM_TEST_KEY\n`);
    await apiPost('/file', { path: ALPHA,
      content: `# XW Auto Alpha Lens\n\n**Status:** draft\n\n---\n\nAn existing hypothesis lens that already covers the fit input.\n` });
    await apiPost('/file', { path: BETA,
      content: `# XW Auto Beta Lens\n\n**Status:** draft\n\n---\n\nAn existing requirement lens, unrelated to the determination probes.\n` });
    toDelete.push(ALPHA, BETA);

    // ── 3. (a) A FITTING input -> lend, naming the lens actually used ─────────
    section('Lend: the fitting input');
    const fit = await apiPost('/contract/disposition', { raw: FIT_RAW });
    check('the judgment says LEND', fit.ok === true && fit.asked === true &&
          fit.disposition === 'lend' && fit.judged === true, JSON.stringify(fit).slice(0, 160));
    check('it NAMES the lens actually used (the library entry, resolved)',
          /alpha/.test(fit.lens || '') && fit.lens_path === ALPHA,
          `lens=${fit.lens} path=${fit.lens_path}`);
    check('and the judgment record carries the record vocabulary (verdict/reasoning)',
          fit.verdict === 'lend' && typeof fit.reasoning === 'string' && fit.reasoning.length > 0,
          JSON.stringify({ verdict: fit.verdict, reasoning: fit.reasoning }).slice(0, 120));

    // ── 4. (b) A NON-FITTING input -> craft ───────────────────────────────────
    section('Craft: the non-fitting input');
    const craft = await apiPost('/contract/disposition', { raw: CRAFT_RAW });
    check('the judgment says CRAFT — a new lens is warranted',
          craft.ok === true && craft.disposition === 'craft' && craft.judged === true,
          JSON.stringify(craft).slice(0, 160));

    // ── 5. The ghost correction: no phantom deep link (F8) ────────────────────
    section('Ghost correction');
    const ghost = await apiPost('/contract/disposition', { raw: GHOST_RAW });
    check('a lend naming a lens outside the library is CORRECTED to craft',
          ghost.disposition === 'craft' && ghost.lens_path === null,
          JSON.stringify(ghost).slice(0, 160));
    check('and the record says WHY (honesty over a phantom deep link)',
          /not in the library/i.test(ghost.reason || ''), ghost.reason);

    // ── 6. (a) The chip + its serviced deep link, in the real flow ────────────
    section('The outcome chip (real flow)');
    await run('renderDesk(document.getElementById("content-area"))');
    run('_desk.content = ' + JSON.stringify(FIT_RAW));
    await run('deskCreateContract()');
    await sleep(1200);   // synthesis + determination round trips
    const contract = JSON.parse(run('JSON.stringify(_contract)'));
    check('the contract carries the determination record (the judgment beside it)',
          contract.disposition && contract.disposition.disposition === 'lend' &&
          /alpha/.test(contract.disposition.lens || ''),
          JSON.stringify(contract.disposition).slice(0, 160));
    const chip = byId['desk-contract-out'].innerHTML;
    check('the chip states the OUTCOME as a fact — "Reusing: <lens>"',
          /Reusing: /.test(chip) && /alpha/.test(chip), chip.slice(0, 160));
    check('the chip never says the phase ("lending"/"crafting" stay internal)',
          !/lending|crafting/i.test(chip));
    check('the chip deep-links to the lens row via SERVICED routes',
          /_dispositionOpenLens\(\)/.test(chip) &&
          typeof run('gotoView') === 'function' && typeof run('openLensInPanel') === 'function');
    sandbox.__lastView = null; sandbox.__opened = null;
    run('_dispositionOpenLens()');
    await sleep(300);
    check('the deep link opens the lens-scoped view and the lens row itself',
          sandbox.__lastView === 'hypotheses' &&
          Array.isArray(sandbox.__opened) && sandbox.__opened[1] === ALPHA,
          `view=${sandbox.__lastView} opened=${JSON.stringify(sandbox.__opened)}`);

    // ── 7. (c) The lend path SEALS — the disposition recorded on the lens ─────
    section('The seal (XW-05)');
    run(`_INTERROGATE_STATE.reply = { asked: true, verdict: "ready", questions: [], proposed_shape: "hypotheses", understanding: "The ${TOKEN} export need is served by an existing lens.", outcome: "the team gets its answer without a new lens." };`);
    run('_deskContractSyncShape()');
    await run('deskConfirmYes()');
    await sleep(600);
    check('the contract ratified through the real yes path',
          JSON.parse(run('JSON.stringify(_contract)')).status === 'ratified');
    const sealedDoc = await api('/file?path=' + encodeURIComponent(ALPHA));
    check('the lend path SEALED: the disposition is recorded on the existing lens',
          /\*\*Disposition:\*\* lend/.test(sealedDoc.content || '') &&
          /\*\*Contract sealed:\*\* \d{4}-\d{2}-\d{2}/.test(sealedDoc.content || ''),
          (sealedDoc.content || '').slice(0, 160));
    check('the seal record names the reason (auditability without user burden)',
          /\*\*Reason:\*\*/.test(sealedDoc.content || ''));

    // ── 8. (b) The craft path: the contract carries the lens-creation step ────
    section('Craft completion (XW-05)');
    run('_desk.content = ' + JSON.stringify(CRAFT_RAW));
    await run('deskCreateContract()');
    await sleep(1200);
    const craftChip = byId['desk-contract-out'].innerHTML;
    check('the craft outcome chip names the new lens ("New lens: <name>")',
          /New lens: /.test(craftChip), craftChip.slice(0, 160));
    run(`_INTERROGATE_STATE.reply = { asked: true, verdict: "ready", questions: [], proposed_shape: "hypotheses", understanding: "The ${TOKEN} need has no library lens.", outcome: "a new lens is warranted." };`);
    run('_deskContractSyncShape()');
    await run('deskConfirmYes()');
    await sleep(600);
    check('no seal happens on the craft path', !JSON.parse(run('JSON.stringify(_contract)')).sealed);
    const betaDoc = await api('/file?path=' + encodeURIComponent(BETA));
    check('and no unrelated lens was touched', !/Contract sealed/.test(betaDoc.content || ''));
    // The lens-creation step: the commitment path creates the lens — and the
    // lens itself names the create disposition in its record.
    run('_desk.delta = "the xw-auto craft delta"');
    run('_desk.lens = "hypotheses"');
    run('_deskPrivate = true');   // like t1: private submit — no source mirror
    const before = await hypCount();
    sandbox.__chatCfg = null;
    await run('deskSubmit()');
    await sleep(2500);
    const cfg = sandbox.__chatCfg;
    check('the contract carried the lens-creation step — the lens was created',
          !!cfg && String(cfg.artifactPath || '').startsWith('hypotheses/'),
          JSON.stringify(cfg && cfg.artifactPath));
    if (cfg && cfg.artifactPath) toDelete.push(cfg.artifactPath);
    if (cfg && cfg.gibberishPath) toDelete.push(cfg.gibberishPath);
    const newLens = cfg && cfg.artifactPath
      ? await api('/file?path=' + encodeURIComponent(cfg.artifactPath)) : null;
    check('the created lens NAMES its disposition in the judgment record (create)',
          newLens && /\*\*Disposition:\*\* create/.test(newLens.content || ''),
          (newLens && newLens.content || '').slice(0, 160));
    check('the library grew by exactly the one warranted lens',
          (await hypCount()) === before + 1);
  } finally {
    if (stub) { try { stub.stop(); } catch (e) {} }
    try { fs.unlinkSync(CFG); } catch (e) { /* never armed */ }
    for (const p of toDelete) { try { await apiDel('/file?path=' + encodeURIComponent(p)); } catch (e) {} }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('XW-02/05: the determination is silent judgment — lend names the lens actually used (serviced deep link); craft carries the lens-creation step; both dispositions are recorded; the human is never asked.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });