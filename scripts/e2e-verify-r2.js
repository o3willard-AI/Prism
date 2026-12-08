// Prism end-to-end regression test — R-02: retire the lens-welded generation routes.
//
// POST /requirements/from-genesis and POST /hypotheses/from-epiphany (and the
// sibling /rationalizations/from-gibberish that shared the handler) baked lens
// identity into the route shape. One generic route replaces them:
//
//     POST /lenses/from-seed  {lens, seed[, title, outcome_delta, unratified]}
//
// The legacy routes answer 410 with a pointer for one release window, then
// delete. This suite proves:
//   - the 410 behaviour on ALL THREE legacy routes (status + pointer message)
//   - the generic route generates for every lens — including the bare
//     {lens, seed} contract (title derived from the seed's H1)
//   - invalid lens / missing seed are refused with guidance
//   - the app and the suites call the generic route, never the legacy ones
//   - the CHANGELOG documents the deprecation
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-r2.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const script = fs.readFileSync(path.join(ROOT, 'prism', 'app.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'prism', 'api-server.py'), 'utf8');
const changelogPath = path.join(ROOT, 'CHANGELOG.md');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 'r2seed' + Date.now().toString(36);
const LEGACY = ['/requirements/from-genesis',
                '/hypotheses/from-epiphany',
                '/rationalizations/from-gibberish'];

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(r => r.json());
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const postRaw = (p, body) => fetch(FRONT + '/prism/api' + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const toDelete = [];

(async () => {
  // ── 0. Static shape ────────────────────────────────────────────────────────
  section('Static shape');
  check('the app calls the ONE generic route, never a lens-welded one',
        /apiPost\(cfg\.endpoint, \{ lens: lensKey/.test(script) &&
        !/from-genesis|from-epiphany|from-gibberish/.test(script));
  check('every LENS_CONFIGS endpoint is the generic route',
        (script.match(/endpoint: '\/lenses\/from-seed'/g) || []).length === 3);
  check('the server serves /lenses/from-seed and 410s the legacy routes',
        /elif path == "\/lenses\/from-seed":/.test(serverSrc) &&
        /send_json\(410/.test(serverSrc) &&
        /\/requirements\/from-genesis",\s*\n\s*"\/hypotheses\/from-epiphany",\s*\n\s*"\/rationalizations\/from-gibberish"/.test(serverSrc));
  check('the CHANGELOG documents the deprecation',
        fs.existsSync(changelogPath) &&
        /from-seed/.test(fs.readFileSync(changelogPath, 'utf8')) &&
        /410/.test(fs.readFileSync(changelogPath, 'utf8')));

  // ── 1. The legacy routes are RETIRED — 410 with a pointer ──────────────────
  section('410 on the legacy routes');
  for (const route of LEGACY) {
    const lens = route.split('/')[1];
    const r = await postRaw(route, { title: 'r2-should-not-exist', artifact_path: 'nope.md' });
    const body = await r.json().catch(() => ({}));
    check(`${route} answers 410`, r.status === 410, `status=${r.status}`);
    check(`${route} says it is gone and points at /lenses/from-seed`,
          body.gone === true && /\/lenses\/from-seed/.test(body.message || '') &&
          body.message.includes(`"lens": "${lens}"`),
          JSON.stringify(body).slice(0, 140));
  }

  // ── 2. The generic route generates for EVERY lens ──────────────────────────
  section('One generic route, every lens');
  const ing = await apiPost('/ingest', {
    type: 'unordered', title: `${TOKEN} thought`,
    content: `We keep blocking on the review queue. ${TOKEN}: one route to generate them all.`,
    is_private: true,
  });
  if (ing.path) toDelete.push(ing.path);
  check('a seed artifact exists to generate from', !!ing.path, JSON.stringify(ing).slice(0, 120));

  // requirements: the BARE {lens, seed} contract — no title, derived from H1.
  const req = await apiPost('/lenses/from-seed', { lens: 'requirements', seed: ing.path });
  if (req.path) toDelete.push(req.path);
  check('requirements generates through the generic route',
        req.ok && String(req.path || '').startsWith('requirements/'), JSON.stringify(req).slice(0, 140));
  const reqDoc = req.path ? await api('/file?path=' + encodeURIComponent(req.path)) : null;
  check('the bare {lens, seed} contract derived a real title (from the seed H1)',
        reqDoc && new RegExp(`# .*${TOKEN} thought`).test(reqDoc.content),
        reqDoc && reqDoc.content.slice(0, 80));
  check('and the seed origin is recorded', reqDoc && reqDoc.content.includes(ing.path));

  // hypotheses: with an explicit title (the legacy body shape still works).
  const hyp = await apiPost('/lenses/from-seed', {
    lens: 'hypotheses', title: `${TOKEN} belief`, seed: ing.path,
    outcome_delta: 'the r2 suite can prove all three lenses generate',
  });
  if (hyp.path) toDelete.push(hyp.path);
  check('hypotheses generates through the generic route',
        hyp.ok && String(hyp.path || '').startsWith('hypotheses/'), JSON.stringify(hyp).slice(0, 140));
  const hypDoc = hyp.path ? await api('/file?path=' + encodeURIComponent(hyp.path)) : null;
  check('the hypotheses template carries the delta (T-01 behaviour survived)',
        hypDoc && hypDoc.content.includes('**Outcome delta:** the r2 suite can prove all three lenses generate'));

  // rationalizations: the sibling that shared the old handler.
  const rat = await apiPost('/lenses/from-seed', { lens: 'rationalizations', title: `${TOKEN} why`, seed: ing.path });
  if (rat.path) toDelete.push(rat.path);
  check('rationalizations generates through the generic route',
        rat.ok && String(rat.path || '').startsWith('rationalizations/'), JSON.stringify(rat).slice(0, 140));

  // ── 3. Bad input is refused with guidance ──────────────────────────────────
  section('Bad input');
  const badLens = await postRaw('/lenses/from-seed', { lens: 'vibes', seed: ing.path });
  check('an unknown lens is refused (400)', badLens.status === 400, `status=${badLens.status}`);
  const noSeed = await postRaw('/lenses/from-seed', { lens: 'requirements' });
  check('a missing seed is refused (400)', noSeed.status === 400, `status=${noSeed.status}`);
  const ghostSeed = await postRaw('/lenses/from-seed', { lens: 'requirements', seed: 'ingestion/unprocessed/does-not-exist.md' });
  check('a ghost seed is a 404, not a silent success', ghostSeed.status === 404, `status=${ghostSeed.status}`);

  // cleanup
  for (const p of toDelete) { try { await apiDel('/file?path=' + encodeURIComponent(p)); } catch (e) {} }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('R-02: one generic POST /lenses/from-seed generates every lens; the lens-welded routes 410 with a pointer; the CHANGELOG documents the deprecation.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });