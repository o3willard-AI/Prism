// Prism end-to-end regression test — T-04: output-handling row on the
// emission card (Component 7 — where the light lands next).
//
// Proves the three doors against the EXISTING routes (/file, /prompt, /emit):
//   - File it (DEFAULT per 05-delivery-channels) — the card's action IS the
//     door: emission note via /file, archive via /emit, concrete destination
//     shown (archive/<lens>/<emission>/).
//   - Send to agent — files the output as a prepared prompt (/prompt) for a
//     configured agent; the door renders ONLY when /agent-configs services an
//     active, keyed agent (F8 — no dead doors) and names its destination.
//   - Chain to next lens — the queued next step (GN-009): the picker lists
//     the concrete next lenses (/workflows), a pick files the handoff
//     (/prompt) and launches that workflow with the output pre-loaded.
//   - The judge (F26 WHO-judged) is shown on the card; unjudged is honest.
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-t4.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const APP = path.join(ROOT, 'prism', 'app.js');
const script = fs.readFileSync(APP, 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 't4doors' + Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
const LENS = `requirements/${today}-t4-${TOKEN}.md`;
const LENS_STEM = path.basename(LENS, '.md');
const AGENT = `knowledge/integrations/agentic/${today}-t4-agent-${TOKEN}.md`;

const toDelete = [];
const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(async r => ({
  status: r.status, body: await r.json().catch(() => ({})),
}));
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const promptList = async () => {
  const r = await api('/list?path=' + encodeURIComponent('prompts'));
  return ((r.body || []).filter(f => f.type === 'file').map(f => f.name));
};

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
  navigator: { clipboard: {}, userAgent: 'node-t4' },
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
  // ── 0. Static shape ──────────────────────────────────────────────────────
  section('Static shape');
  check('the emission card has an output-handling row',
        /Where the light lands next/.test(script) && /emit-handling/.test(script));
  check('File it is the DEFAULT door and IS the confirm action (/emit)',
        /emit-default-tag/.test(script)
        && /File it — Emit &amp; Archive/.test(script)
        && /emitAndArchive\('\$\{relPath\}','\$\{lens\}','\$\{contentId\}'\)/.test(script));
  check('the File-it destination mirrors /emit naming (archive/<lens>/<emission>/)',
        /archive\/\$\{lens\}\/\$\{emissionName\}\//.test(script));
  check('Send-to-agent renders only when /agent-configs services an agent (F8)',
        /usableAgents\.length \?/.test(script) && /a\.status === 'active' && a\.has_key && !a\.error/.test(script));
  check('Chain renders only when /workflows services another lens (F8)',
        /nextWorkflows\.length \?/.test(script));
  check('the judge line exists (F26 WHO-judged)', /_emitJudgeLine/.test(script));

  // ── Seed the lens fixture ────────────────────────────────────────────────
  await apiPost('/file', { path: LENS, is_private: true, content:
    `# t4 lens\n\n**Status:** draft\n**Outcome delta:** the ${TOKEN} output lands where the light goes next.\n\n---\n\nThe refined ${TOKEN} output.\n` });
  toDelete.push(LENS);

  vm.runInContext(script, sandbox, { timeout: 10000 });
  await sleep(900);

  try {

  // ── 1. The card: doors + destinations + honest judge ─────────────────────
  section('Emission card — doors and destinations');
  await run(`confirmEmit(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(300);
  let card = byId['t4-panel'].innerHTML;
  check('the handling row renders', card.includes('Where the light lands next'));
  check('File it is shown as the default with its concrete destination',
        card.includes('File it') && card.includes('default')
        && card.includes(`archive/requirements/${LENS_STEM}/`));
  check('the confirm action IS the File-it door',
        card.includes('⬡ File it — Emit &amp; Archive') && card.includes('emitAndArchive'));
  // Shipped state: anthropic.example is a DRAFT — no active keyed agent —
  // so the Send-to-agent door must NOT render (F8: no dead doors).
  check('Send-to-agent is NOT offered without a configured agent (F8)',
        !card.includes('Send to agent'));
  // The shipped vault has workflows beyond requirements-default.
  check('Chain to next lens is offered with its concrete picker size',
        card.includes('Chain to next lens') && /workflow/.test(card));
  check('the judge line is honest when nothing judged this output',
        card.includes('No judgment on record'));

  // ── 2. The judge (F26 WHO-judged) shows when a judgment is on record ─────
  section('Judge on the card');
  run(`_chat.artifactPath = ${JSON.stringify(LENS)};
       _chat.messages = [{ verify: { judgment: {
         verdict: 'at_threshold', threshold: 95,
         judgment: { agent_title: 'T4 Judge', agent: 't4judge' } } } }];`);
  await run(`confirmEmit(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(300);
  card = byId['t4-panel'].innerHTML;
  check('the card shows WHO judged and the bar',
        card.includes('T4 Judge') && card.includes('at threshold') && card.includes('95% bar'),
        card.slice(card.indexOf('emit-judge'), card.indexOf('emit-judge') + 220));
  run('_chat.artifactPath = null; _chat.messages = [];');

  // ── 3. Send to agent: the door appears when an agent is serviced ─────────
  section('Send to agent (/prompt)');
  await apiPost('/file', { path: AGENT, is_private: true, content:
    `# T4 agent\n\n**Title:** T4 Test Agent\n**Status:** active\n**Kind:** openai\n`
    + `**Endpoint:** https://127.0.0.1:9/v1/chat/completions\n**Model:** t4-${TOKEN}\n**Auth env:** PRISM_TEST_KEY\n` });
  toDelete.push(AGENT);

  await run(`confirmEmit(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(300);
  card = byId['t4-panel'].innerHTML;
  check('the door renders with its concrete destination once an agent is serviced',
        card.includes('Send to agent') && card.includes('T4 Test Agent'));

  const promptsBefore = await promptList();
  await run(`_emitSendToAgent(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(500);
  const promptsAfter = await promptList();
  const newPrompts = promptsAfter.filter(p => !promptsBefore.includes(p));
  check('the door files the output as a prepared prompt (/prompt)', newPrompts.length === 1,
        newPrompts.join(', '));
  if (newPrompts.length === 1) {
    toDelete.push('prompts/' + newPrompts[0]);
    const filed = (await api('/file?path=' + encodeURIComponent('prompts/' + newPrompts[0]))).body;
    check('the filed prompt carries the output', filed.content.includes(TOKEN));
  }

  // ── 4. Chain to next lens: picker + handoff + launch ─────────────────────
  section('Chain to next lens (/workflows + /prompt)');
  await run(`_emitChainNext(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(400);
  card = byId['t4-panel'].innerHTML;
  check('the picker lists concrete next lenses with a way back',
        card.includes('Chain to next lens') && card.includes('Rationalizations')
        && card.includes('Back to the emission card'), card.slice(0, 160));
  const promptsBefore2 = await promptList();
  sandbox.__chatCfg = null;
  await run(`_emitChainSend(${JSON.stringify(LENS)}, 'requirements', 't4-panel', 'rationalizations-default')`);
  await sleep(500);
  const newPrompts2 = (await promptList()).filter(p => !promptsBefore2.includes(p));
  check('the pick files the handoff prompt (/prompt)', newPrompts2.length === 1, newPrompts2.join(', '));
  if (newPrompts2.length === 1) toDelete.push('prompts/' + newPrompts2[0]);
  check('the pick launches the next workflow with the output pre-loaded',
        sandbox.__chatCfg && sandbox.__chatCfg.workflowId === 'rationalizations-default'
        && sandbox.__chatCfg.artifactPath === LENS, JSON.stringify(sandbox.__chatCfg));

  // ── 5. File it: the default door files against /file + /emit ─────────────
  section('File it (default) — /file + /emit');
  await run(`confirmEmit(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(300);
  // The stub auto-creates elements on getElementById — use the same path the
  // app uses, so the value lands in the cache emitAndArchive reads from.
  sandbox.document.getElementById('emit-note').value = `t4 door note ${TOKEN}`;
  await run(`emitAndArchive(${JSON.stringify(LENS)}, 'requirements', 't4-panel')`);
  await sleep(800);
  const lenses = (await api('/lenses')).body;
  check('the lens left the active workspace (/emit)',
        !(lenses.lenses.requirements || []).some(i => i.path === LENS));
  const archived = `archive/requirements/${LENS_STEM}/${path.basename(LENS)}`;
  const archDoc = (await api('/file?path=' + encodeURIComponent(archived))).body;
  check('the output landed in the archive (/emit destination)',
        archDoc.status === 200 || !archDoc.error, JSON.stringify(archDoc).slice(0, 120));
  check('the emission note was written through /file first',
        (archDoc.content || '').includes(`t4 door note ${TOKEN}`));
  // The emission directory travels with the file — remove both so an empty
  // archive dir is not left behind.
  toDelete.push(archived, `archive/requirements/${LENS_STEM}`);

  } finally {
    // Cleanup via fs: DELETE /file deliberately refuses prompts/ and
    // knowledge/integrations/ — a suite that leaks an ACTIVE agent config
    // there would break the F8 premise of every later run (and F15/F24).
    for (const p of toDelete) {
      try { fs.rmSync(path.join(ROOT, 'prism', 'vault', p), { force: true, recursive: true }); } catch {}
    }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('T-04: the emission card shows where the light lands next — File it (default), Send to agent, Chain to next lens — all against existing routes, judge shown, no dead doors.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });