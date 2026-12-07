// Prism end-to-end regression test — T-03: capability-match indicator.
//
// A lens's front matter declares the cognitive demand floor it carries
// (lenscraft/02-intelligence-rating.md: "**Minimum agent:** L3 · ~30B");
// an agent config declares what its runner can handle ("**Capability:** L3").
// This suite proves the whole chain against the REAL backend:
//
//   /agent-configs exposes the declared capability
//   /capability compares floor vs capability (the one comparison — F9)
//   /lenses carries demand + match per item and a folder-level map
//   /search hits carry the chip data
//   /agent-invoke WARNS on mismatch (never blocks) and records it in the ledger
//   the Library UI renders MATCH / MISMATCH chips from that verdict
//   undeclared floor / capability / claimant -> no verdict, no faked match
//
// Fleet-relevant by construction: nothing here hardcodes a runner. The
// fixtures below are deliberately generic (a "qwen3.8" and an "inkling2-mini"
// named stub) — the comparison reads DECLARED values, never model names.
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-t3.js     (exit 0 = all checks pass)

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

const TOKEN = 't3cap' + Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
const LENS_L3 = `requirements/${today}-t3-${TOKEN}.md`;        // demands L3
const LENS_L2 = `hypotheses/${today}-t3-${TOKEN}.md`;          // demands L2
const LENS_NA = `rationalizations/${today}-t3-${TOKEN}.md`;    // no floor
const CFG_LOW  = `knowledge/integrations/agentic/${today}-t3-lowcap-${TOKEN}.md`;   // qwen3.8, claims requirements, L2
const CFG_HIGH = `knowledge/integrations/agentic/${today}-t3-highcap-${TOKEN}.md`;  // inkling2-mini, claims hypotheses, L4
const CFG_NONE = `knowledge/integrations/agentic/${today}-t3-nocap-${TOKEN}.md`;    // claims rationalizations, no capability
// NB: config names are date-prefixed on purpose — if this suite crashes
// mid-run, ci-run's date-scoped vault clean removes the fixtures instead of
// leaving active stub configs behind to break F15/F24/F25.

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(async r => ({
  status: r.status, body: await r.json().catch(() => ({})),
}));
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });

const cfgDoc = (title, model, capLine, lens) =>
  `# ${title}\n\n**Title:** ${title}\n**Status:** active\n**Kind:** openai\n` +
  `**Endpoint:** https://127.0.0.1:9/v1/chat/completions\n` +   // dead port: invoke fails AFTER the warning is computed
  `**Model:** ${model}\n**Auth env:** PRISM_TEST_KEY\n` +
  (capLine ? `**Capability:** ${capLine}\n` : '') +
  `**Lenses:** ${lens}\n`;

(async () => {
  // ── Seed fixtures through the real API ───────────────────────────────────
  await apiPost('/file', { path: LENS_L3, is_private: true, content:
    `**Name:** t3-l3\n**Status:** draft\n**Minimum agent:** L3 · ~30B parameters\n\n---\n\nThe ${TOKEN} capability demands self-gating.\n` });
  await apiPost('/file', { path: LENS_L2, is_private: true, content:
    `**Name:** t3-l2\n**Status:** draft\n**Minimum agent:** L2 · ~15B\n\n---\n\nThe ${TOKEN} capability only discriminates.\n` });
  await apiPost('/file', { path: LENS_NA, is_private: true, content:
    `**Name:** t3-na\n**Status:** draft\n\n---\n\nThe ${TOKEN} capability declares no floor.\n` });
  await apiPost('/file', { path: CFG_LOW,  is_private: true, content: cfgDoc('T3 Low Cap',  `qwen3.8-t3stub-${TOKEN}`,      'L2', 'requirements') });
  await apiPost('/file', { path: CFG_HIGH, is_private: true, content: cfgDoc('T3 High Cap', `inkling2-mini-t3stub-${TOKEN}`, 'L4', 'hypotheses') });
  await apiPost('/file', { path: CFG_NONE, is_private: true, content: cfgDoc('T3 No Cap',   `generic-t3stub-${TOKEN}`,       '',   'rationalizations') });

  try {
    // ── 1. /agent-configs exposes the declared capability ──────────────────
    section('/agent-configs');
    const cfgs = (await api('/agent-configs')).body.agents || [];
    const low  = cfgs.find(c => c.path === CFG_LOW);
    const high = cfgs.find(c => c.path === CFG_HIGH);
    const none = cfgs.find(c => c.path === CFG_NONE);
    check('the low-cap runner is listed with capability L2', low  && low.capability === 'L2',  low  && JSON.stringify(low));
    check('the high-cap runner is listed with capability L4', high && high.capability === 'L4', high && JSON.stringify(high));
    check('a runner without a declared capability reports "" (honest unknown)', none && none.capability === '', none && JSON.stringify(none));
    check('the capability is declared per config — no model-name inference',
          low && high && low.model.includes('qwen3.8') && high.model.includes('inkling2-mini')
          && low.capability === 'L2' && high.capability === 'L4');

    // ── 2. /capability — the one comparison ────────────────────────────────
    section('/capability');
    let r = (await api(`/capability?lens=requirements&path=${encodeURIComponent(LENS_L3)}`)).body;
    check('L3 lens vs L2 runner -> mismatch', r.demand === 'L3' && r.capability === 'L2' && r.match === 'mismatch', JSON.stringify(r));
    check('the mismatch carries a warning naming both levels',
          /L3/.test(r.warning || '') && /L2/.test(r.warning || ''), r.warning);
    r = (await api(`/capability?lens=hypotheses&path=${encodeURIComponent(LENS_L2)}`)).body;
    check('L2 lens vs L4 runner -> match, no warning', r.match === 'match' && !r.warning, JSON.stringify(r));
    r = (await api(`/capability?lens=rationalizations&path=${encodeURIComponent(LENS_NA)}`)).body;
    check('undeclared floor -> no verdict, no faked match', r.demand === null && r.match === null && !r.warning, JSON.stringify(r));
    // A claiming runner WITHOUT a declared capability must not be scored:
    // CFG_NONE claims rationalizations but declares nothing -> not comparable.
    r = (await api(`/capability?lens=rationalizations`)).body;
    check('claiming runner without declared capability -> honest unknown', r.match === null && !r.warning, JSON.stringify(r));

    // ── 3. /lenses carries the chip data ───────────────────────────────────
    section('/lenses');
    const lenses = (await api('/lenses')).body;
    const itemL3 = (lenses.lenses.requirements || []).find(i => i.path === LENS_L3);
    const itemL2 = (lenses.lenses.hypotheses || []).find(i => i.path === LENS_L2);
    check('/lenses item carries demand + mismatch verdict',
          itemL3 && itemL3.demand === 'L3' && itemL3.match === 'mismatch', JSON.stringify(itemL3));
    check('/lenses item carries match verdict for the capable runner',
          itemL2 && itemL2.demand === 'L2' && itemL2.match === 'match', JSON.stringify(itemL2));
    check('/lenses folder map agrees with /capability',
          lenses.capability && lenses.capability.requirements.match === 'mismatch'
          && lenses.capability.hypotheses.match === 'match', JSON.stringify(lenses.capability));

    // ── 4. /search hits carry the chip data ────────────────────────────────
    section('/search');
    const s = (await api('/search?q=' + TOKEN)).body;
    const hitL3 = (s.results || []).find(h => h.path === LENS_L3);
    const hitL2 = (s.results || []).find(h => h.path === LENS_L2);
    check('search hit for the mismatched lens carries match=mismatch',
          hitL3 && hitL3.demand === 'L3' && hitL3.match === 'mismatch', JSON.stringify(hitL3));
    check('search hit for the matched lens carries match=match',
          hitL2 && hitL2.demand === 'L2' && hitL2.match === 'match', JSON.stringify(hitL2));

    // ── 5. /agent-invoke warns, never blocks, and records it ───────────────
    section('/agent-invoke (warn, not block)');
    const inv = await apiPost('/agent-invoke', { agent: CFG_LOW, prompt: 't3 capability probe', lens: 'requirements' });
    // The stub endpoint is a dead port, so the call itself fails (502) — but
    // the mismatch warning must ride along: it was known BEFORE the call went
    // out, and the ledger must show it was known.
    check('the invoke proceeded despite the mismatch (not blocked by it)',
          inv.status === 502 || inv.status === 200, 'status ' + inv.status);
    check('the response carries the capability warning',
          /demands L3/.test(inv.body.warning || '') && /L2/.test(inv.body.warning || ''),
          JSON.stringify(inv.body).slice(0, 200));
    const ledger = inv.body.log_path
      ? (await api('/file?path=' + encodeURIComponent(inv.body.log_path))).body
      : null;
    check('the ledger entry records the warning',
          ledger && /Capability warning/.test(ledger.content || '') && /L3/.test(ledger.content),
          ledger && (ledger.content || '').slice(0, 200));
    // A matched invoke carries no warning.
    const inv2 = await apiPost('/agent-invoke', { agent: CFG_HIGH, prompt: 't3 capability probe', lens: 'hypotheses' });
    check('a matching lens+runner invoke carries no warning', !inv2.body.warning, JSON.stringify(inv2.body).slice(0, 200));
    if (inv2.body.log_path) await apiDel('/file?path=' + encodeURIComponent(inv2.body.log_path));

    // ── 6. The Library UI renders the chips from the verdict ───────────────
    section('UI: library chips');
    check('the chip helper exists and renders only server verdicts',
          /function _capChip\(/.test(script) && /cap-mismatch/.test(script));
    check('library rows render the chip', /_capChip\(\(data\.capability/.test(script));
    check('search rows render the chip', /_capChip\(r\.match/.test(script));
    check('the invoke caller forwards the lens and shows the warning',
          /lens: _chat\.lensKey/.test(script) && /r\.warning/.test(script));
    check('pick-time warning: open-in-panel and continue-workflow check /capability',
          (script.match(/apiGet\(`\/capability\?lens=/g) || []).length >= 2);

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
      navigator: { clipboard: {}, userAgent: 'node-t3' },
      localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
      fetch: (u, o) => fetch(FRONT + u, o),
      requestAnimationFrame: f => setTimeout(f, 0),
      FileReader: class { readAsText(){} }, Blob: class {},
    };
    sandbox.window = Object.assign(sandbox.window, sandbox);
    vm.createContext(sandbox);
    vm.runInContext(script, sandbox, { timeout: 10000 });
    await new Promise(res => setTimeout(res, 900));   // boot settle
    await vm.runInContext(`renderView('library')`, sandbox, { timeout: 10000 });
    const lib = byId['content-area'].innerHTML;
    check('the library row for the mismatched lens shows MISMATCH',
          /MISMATCH/.test(lib) && /cap-mismatch/.test(lib), lib.slice(0, 300));
    check('the library row for the matched lens shows MATCH',
          /cap-match/.test(lib) && />MATCH</.test(lib));
    const ratIdx = lib.indexOf('>Rationalizations<');
    const ratSeg = ratIdx >= 0 ? lib.slice(ratIdx, ratIdx + 600) : '';
    check('the library row with no floor shows no chip',
          ratSeg !== '' && !/cap-(match|mismatch)/.test(ratSeg), ratSeg.slice(0, 200));
  } finally {
    // ── Cleanup: every fixture through the real API ─────────────────────────
    for (const p of [LENS_L3, LENS_L2, LENS_NA, CFG_LOW, CFG_HIGH, CFG_NONE]) {
      await apiDel('/file?path=' + encodeURIComponent(p));
    }
    // Any agent-call ledger entries this suite wrote are dated — remove them.
    const callsDir = path.join(ROOT, 'prism', 'vault', 'ingestion', 'agent-calls');
    if (fs.existsSync(callsDir)) {
      for (const f of fs.readdirSync(callsDir)) {
        if (f.startsWith(today) && f.includes('t3')) {
          try { fs.unlinkSync(path.join(callsDir, f)); } catch {}
        }
      }
    }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('T-03: capability match warns at pick and at /agent-invoke; chips render from one verdict; floors stay honest.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });