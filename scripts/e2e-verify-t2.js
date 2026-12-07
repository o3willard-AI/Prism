// Prism end-to-end regression test — T-02: test-light provenance.
//
// Checkpoint B: "no lens is shelved as active until real light has passed
// through it" (lenscraft/01-grind-loop.md). This suite proves the whole
// chain against the REAL backend and the REAL app.js (DOM stubbed only):
//
//   - the evidence resolver (/provenance): both refs must resolve to real
//     evidence — below-threshold / unjudged / placeholder / dangling do NOT
//     count; draft is exempt
//   - the draft->active transition (/method/status) REJECTS shelving without
//     both resolvable refs, naming the missing ref(s)
//   - the chips: active+evidence -> TESTED, active-without -> UNTESTED-ACTIVE
//   - the backfill pass: --dry-run prints the set and changes nothing,
//     --apply marks + writes the manifest, re-running is idempotent (and
//     clears markers once evidence exists), --rollback reverses the manifest
//     and restores diverged files from the pre-pass snapshot
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-t2.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const APP = path.join(ROOT, 'prism', 'app.js');
const script = fs.readFileSync(APP, 'utf8');
const BACKFILL = path.join(ROOT, 'scripts', 'backfill-provenance.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 't2prov' + Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
const stem = (tag) => `${today}-t2${tag}-${TOKEN}`;

const LENS_OK    = `requirements/${stem('ok')}.md`;
const LENS_LOW   = `requirements/${stem('low')}.md`;
const LENS_DRAFT = `requirements/${stem('draft')}.md`;
const LENS_DANGLE = `hypotheses/${stem('dangle')}.md`;
const LENS_NONE  = `rationalizations/${stem('none')}.md`;
const LENS_SE    = `hypotheses/${stem('se')}.md`;

const EM_OK   = `emissions/${today}-t2em-ok-${TOKEN}.md`;
const EM_LOW  = `emissions/${today}-t2em-low-${TOKEN}.md`;
const EM_SE   = `emissions/${today}-t2em-se-${TOKEN}.md`;
const EM_NONE = `emissions/${today}-t2em-none-${TOKEN}.md`;
const METHOD_OK    = `knowledge/resources/crafting-methods/${today}-t2meth-${TOKEN}-method.md`;
const METHOD_EMPTY = `knowledge/resources/crafting-methods/${today}-t2empty-${TOKEN}-method.md`;

const ALL_FIXTURES = [LENS_OK, LENS_LOW, LENS_DRAFT, LENS_DANGLE, LENS_NONE, LENS_SE,
                      EM_OK, EM_LOW, EM_SE, EM_NONE, METHOD_OK, METHOD_EMPTY];

const emissionDoc = (lensStem, judged) =>
  `# Test light — verdict\n\n**Lens:** ${lensStem} (test light)\n${judged}\n\n---\n\nReal light passed through the lens for the ${TOKEN} suite.\n`;
const JUDGED_OK  = `**Judged:** PASS — 96% ≥ 95% · judged by t2-suite (stub agent)`;
const JUDGED_LOW = `**Judged:** FAIL — 80% ≥ 95% · judged by t2-suite (stub agent)`;

const methodDoc = (record) =>
  `# Crafting Method: t2-${TOKEN}\n\n**Lens:** t2-${TOKEN}\n**Crafted:** ${today}\n**Crafted by:** t2-suite\n**Status:** active\n\n---\n\n## Outcome\n\n<!-- outcome -->\n\n## Conversation record\n\n${record}\n`;
const RECORD_OK = `**Clarity loop iteration 1 — judged at threshold:** 92% ≥ 85% (judged by: t2-suite)`;
const RECORD_PLACEHOLDER = `<!-- The complete conversation log of the crafting session, verbatim. -->`;

const lensDoc = (status, extra) =>
  `# t2-${TOKEN}\n\n**Status:** ${status}\n**Created:** ${today}\n${extra || ''}\n---\n\nThe ${TOKEN} capability was crafted by the t2 suite.\n`;

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(async r => ({
  status: r.status, body: await r.json().catch(() => ({})),
}));
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const run = (expr, t = 15000) => vm.runInContext(expr, sandbox, { timeout: t });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readVault = (rel) => fs.readFileSync(path.join(ROOT, 'prism', 'vault', rel), 'utf8');
const backfill = (...a) => {
  try {
    const out = execFileSync('node', [BACKFILL, ...a], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out };
  } catch (e) { return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') }; }
};

// ── DOM stub (same posture as t1/t3) ────────────────────────────────────────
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
  navigator: { clipboard: {}, userAgent: 'node-t2' },
  localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  fetch: (u, o) => fetch(FRONT + u, o),
  requestAnimationFrame: f => setTimeout(f, 0),
  FileReader: class { readAsText(){} }, Blob: class {},
};
sandbox.window = Object.assign(sandbox.window, sandbox);
vm.createContext(sandbox);

(async () => {
  // ── Seed fixtures through the real API ───────────────────────────────────
  await apiPost('/file', { path: EM_OK,  is_private: true, content: emissionDoc(stem('ok'),  JUDGED_OK) });
  await apiPost('/file', { path: EM_LOW, is_private: true, content: emissionDoc(stem('low'), JUDGED_LOW) });
  await apiPost('/file', { path: EM_SE,  is_private: true, content: emissionDoc(stem('se'),  JUDGED_OK) });
  await apiPost('/file', { path: EM_NONE, is_private: true, content: emissionDoc(stem('none'), JUDGED_OK) });
  await apiPost('/file', { path: METHOD_OK,    is_private: true, content: methodDoc(RECORD_OK) });
  await apiPost('/file', { path: METHOD_EMPTY, is_private: true, content: methodDoc(RECORD_PLACEHOLDER) });
  await apiPost('/file', { path: LENS_OK, is_private: true,
    content: lensDoc('active', `**First emission:** ${EM_OK}\n**Test session:** ${METHOD_OK}\n`) });
  await apiPost('/file', { path: LENS_LOW, is_private: true,
    content: lensDoc('active', `**First emission:** ${EM_LOW}\n**Test session:** ${METHOD_OK}\n`) });
  await apiPost('/file', { path: LENS_DANGLE, is_private: true,
    content: lensDoc('active', `**First emission:** emissions/${today}-t2-nope-${TOKEN}.md\n**Test session:** knowledge/resources/crafting-methods/${today}-t2-nope-${TOKEN}-method.md\n`) });
  await apiPost('/file', { path: LENS_NONE, is_private: true, content: lensDoc('active', '') });
  await apiPost('/file', { path: LENS_SE, is_private: true,
    content: lensDoc('active', `**First emission:** ${EM_SE}\n**Test session:** ${METHOD_EMPTY}\n`) });
  await apiPost('/file', { path: LENS_DRAFT, is_private: true, content: lensDoc('draft', '') });

  try {
    // ── 1. The resolver (/provenance) ──────────────────────────────────────
    section('/provenance — the one evidence resolver');
    let v = (await api('/provenance?path=' + encodeURIComponent(LENS_OK))).body;
    check('active + both refs resolving -> evidence', v.evidence === true && v.exempt === false, JSON.stringify(v));
    v = (await api('/provenance?path=' + encodeURIComponent(LENS_LOW))).body;
    check('below-threshold emission does NOT count',
          v.evidence === false && v.missing.some(m => /below threshold/i.test(m)), JSON.stringify(v.missing));
    v = (await api('/provenance?path=' + encodeURIComponent(LENS_SE))).body;
    check('placeholder conversation record does NOT count',
          v.evidence === false && v.missing.some(m => /placeholder|empty/i.test(m)), JSON.stringify(v.missing));
    v = (await api('/provenance?path=' + encodeURIComponent(LENS_DANGLE))).body;
    check('dangling refs do NOT count — both named as missing',
          v.evidence === false && v.missing.length === 2 && v.missing.every(m => /does not resolve/.test(m)),
          JSON.stringify(v.missing));
    v = (await api('/provenance?path=' + encodeURIComponent(LENS_NONE))).body;
    check('active with no refs -> both refs missing',
          v.evidence === false && v.missing.some(m => /First emission/.test(m)) && v.missing.some(m => /Test session/.test(m)),
          JSON.stringify(v.missing));
    v = (await api('/provenance?path=' + encodeURIComponent(LENS_DRAFT))).body;
    check('draft is EXEMPT (the rule gates entry into active, not exits)',
          v.exempt === true && v.evidence === false && v.missing.length === 0, JSON.stringify(v));

    // ── 2. /lenses carries the chip data ───────────────────────────────────
    section('/lenses — chip data');
    const lenses = (await api('/lenses')).body;
    const find = (folder, p) => (lenses.lenses[folder] || []).find(i => i.path === p);
    check('active+evidence renders as tested', find('requirements', LENS_OK)?.provenance === 'tested');
    check('active without evidence renders as untested',
          find('requirements', LENS_LOW)?.provenance === 'untested'
          && find('rationalizations', LENS_NONE)?.provenance === 'untested'
          && find('hypotheses', LENS_DANGLE)?.provenance === 'untested'
          && find('hypotheses', LENS_SE)?.provenance === 'untested');
    check('draft renders no provenance chip (exempt)',
          find('requirements', LENS_DRAFT)?.provenance === null);

    // ── 3. The transition gate (/method/status) ────────────────────────────
    section('/method/status — shelving to active is gated');
    let r = await apiPost('/method/status', { path: LENS_DRAFT, status: 'active' });
    check('draft -> active WITHOUT refs is rejected (400)', r.status === 400, JSON.stringify(r.body));
    check('the rejection names BOTH missing refs',
          /\*\*First emission:\*\*/.test(r.body.error || '') && /\*\*Test session:\*\*/.test(r.body.error || ''),
          r.body.error);
    check('the rejected lens is untouched (still draft)',
          /Status:\*\* draft/.test(readVault(LENS_DRAFT)));

    r = await apiPost('/method/status', { path: LENS_DANGLE, status: 'superseded' });
    check('EXITS from active are exempt (superseded allowed)', r.status === 200, JSON.stringify(r.body));
    r = await apiPost('/method/status', { path: LENS_DANGLE, status: 'active' });
    check('re-entry into active with dangling refs is rejected', r.status === 400, JSON.stringify(r.body));

    r = await apiPost('/method/status', { path: METHOD_OK, status: 'superseded' });
    check('crafting-method transitions are untouched (fork 5)', r.status === 200, JSON.stringify(r.body));

    r = await apiPost('/method/status', { path: LENS_OK, status: 'superseded' });
    check('evidenced lens may exit active', r.status === 200, JSON.stringify(r.body));
    r = await apiPost('/method/status', { path: LENS_OK, status: 'active' });
    check('evidenced lens may re-enter active', r.status === 200, JSON.stringify(r.body));

    // ── 4. The chips render on every lens row ──────────────────────────────
    section('UI — provenance chips');
    check('the chip helper exists and renders only server verdicts',
          /function _provChip\(/.test(script) && /cap-untested/.test(script));
    vm.runInContext(script, sandbox, { timeout: 10000 });
    await sleep(900);
    await run(`renderView('requirements')`);
    const lib = byId['content-area'].innerHTML;
    const rowOf = (p) => {
      const i = lib.indexOf(p);
      return i >= 0 ? lib.slice(i, i + 900) : '';
    };
    check('the evidenced lens row shows the TESTED chip',
          /cap-tested/.test(rowOf(LENS_OK)) && />TESTED</.test(rowOf(LENS_OK)), rowOf(LENS_OK).slice(-200));
    check('the unevidenced lens row shows the UNTESTED-ACTIVE warning chip',
          /cap-untested/.test(rowOf(LENS_LOW)) && /UNTESTED-ACTIVE/.test(rowOf(LENS_LOW)), rowOf(LENS_LOW).slice(-200));
    check('the draft row shows no provenance chip',
          !/cap-(tested|untested)/.test(rowOf(LENS_DRAFT)), rowOf(LENS_DRAFT).slice(-200));

    // ── 5. The backfill pass ───────────────────────────────────────────────
    section('Backfill — dry-run, apply, idempotence, rollback');
    // LENS_DANGLE was left SUPERSEDED by the transition-gate tests (its
    // re-entry is correctly rejected) — put it back to active via a content
    // edit so the backfill pass sees it as an active, unevidenced lens.
    await apiPost('/file', { path: LENS_DANGLE, is_private: true,
      content: lensDoc('active', `**First emission:** emissions/${today}-t2-nope-${TOKEN}.md\n**Test session:** knowledge/resources/crafting-methods/${today}-t2-nope-${TOKEN}-method.md\n`) });
    const manifestsBefore = new Set(fs.readdirSync(ROOT).filter(f => /^provenance-backfill-.*\.json$/.test(f)));
    const untestedSet = [LENS_LOW, LENS_DANGLE, LENS_NONE, LENS_SE];
    const before = Object.fromEntries([...untestedSet, LENS_OK, LENS_DRAFT].map(p => [p, readVault(p)]));

    let bf = backfill('--dry-run');
    check('--dry-run exits 0', bf.code === 0, bf.out.slice(-200));
    check('--dry-run prints exactly the untested set',
          untestedSet.every(p => bf.out.includes(p))
          && !bf.out.includes(LENS_OK) && !bf.out.includes(LENS_DRAFT), bf.out);
    check('--dry-run changes nothing',
          [...untestedSet, LENS_OK, LENS_DRAFT].every(p => readVault(p) === before[p]));

    bf = backfill('--apply');
    check('--apply exits 0', bf.code === 0, bf.out.slice(-300));
    check('--apply marks every untested lens (additive marker only)',
          untestedSet.every(p => /\n\*\*Provenance:\*\* untested\n/.test(readVault(p))), bf.out.slice(-200));
    check('--apply never rewrites other content',
          untestedSet.every(p => readVault(p).replace('**Provenance:** untested\n', '') === before[p])
          && readVault(LENS_OK) === before[LENS_OK] && readVault(LENS_DRAFT) === before[LENS_DRAFT]);

    const manifestsAfter = fs.readdirSync(ROOT).filter(f => /^provenance-backfill-.*\.json$/.test(f));
    const newManifests = manifestsAfter.filter(f => !manifestsBefore.has(f));
    check('a manifest was written', newManifests.length === 1, newManifests.join(', '));
    const manifestPath = path.join(ROOT, newManifests[0] || '');
    const manifest = newManifests[0] ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : { entries: [] };
    check('the manifest lists every touched path + its prior front-matter',
          untestedSet.every(p => manifest.entries.some(e =>
            e.path === p && /Status:\*\* active/.test(e.prior_frontmatter || ''))),
          JSON.stringify((manifest.entries || []).map(e => e.path)));

    // Keep the FIRST manifest — the idempotent re-run rewrites the same-day
    // name, so copy it BEFORE re-running.
    const manifestCopy = manifestPath + '.suite-copy';
    fs.copyFileSync(manifestPath, manifestCopy);

    bf = backfill('--apply');   // idempotent re-run
    check('re-running --apply is idempotent (no duplicate markers, no new touches)',
          bf.code === 0 && bf.out.includes('marked 0 lens file(s)')
          && untestedSet.every(p => (readVault(p).match(/\*\*Provenance:\*\* untested/g) || []).length === 1),
          bf.out.slice(-200));

    // Idempotent the other way: real evidence appears -> the marker clears.
    // Add the refs AROUND the marker (overwriting the file would erase the
    // marker and test nothing).
    const noneMarked = readVault(LENS_NONE);
    const noneEvidenced = noneMarked.replace(
      '**Status:** active\n',
      `**Status:** active\n**First emission:** ${EM_NONE}\n**Test session:** ${METHOD_OK}\n`);
    if (noneEvidenced === noneMarked) { console.log('  (fixture bug: marker-preserving replace did not match)'); fail++; }
    await apiPost('/file', { path: LENS_NONE, is_private: true, content: noneEvidenced });
    bf = backfill('--apply');
    check('once evidence exists, re-running CLEARS the marker',
          bf.code === 0 && bf.out.includes('cleared 1 marker(s)')
          && !/\*\*Provenance:\*\* untested/.test(readVault(LENS_NONE)), bf.out.slice(-200));

    bf = backfill('--rollback', '--manifest', manifestCopy);
    check('--rollback exits 0', bf.code === 0, bf.out.slice(-200));
    check('--rollback removes the marker where nothing diverged',
          [LENS_LOW, LENS_DANGLE, LENS_SE].every(p => readVault(p) === before[p]), bf.out);
    check('--rollback restores a diverged file from the pre-pass snapshot',
          readVault(LENS_NONE) === before[LENS_NONE], readVault(LENS_NONE).slice(0, 120));
  } finally {
    for (const p of ALL_FIXTURES) await apiDel('/file?path=' + encodeURIComponent(p));
    // Remove any manifest THIS suite created (and its copy).
    for (const f of fs.readdirSync(ROOT).filter(f => /^provenance-backfill-.*\.json(\.suite-copy)?$/.test(f))) {
      try { fs.unlinkSync(path.join(ROOT, f)); } catch {}
    }
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('T-02: shelving to active is gated on resolvable test-light evidence; chips tell tested from untested-active; the backfill is dry-run/rollback/idempotent.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });