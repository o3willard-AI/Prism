// Prism end-to-end regression test — XW-07: emission format interface.
//
// The seam is stubbed, not the speculation: the format registry has ONE
// member ({markdown}), the serialization dispatch is the ONE place that
// knows how to serialize, unknown formats answer 422 with the supported
// list (the R-02 precedent), and the load-bearing property — RETRO-
// RENDERABILITY — is proven: the canonical emission object survives on
// disk and re-renders through the dispatch (in-suite emission AND the
// shipped historical record, which carries no envelope and still renders).
//
// MCP is PARKED: "expose as MCP resource" is a CHANNEL question (a future
// output-handling row, T-04 shape), carrying markdown bytes unchanged —
// not a format question. The axes are never re-conflated (asserted in the
// static checks below: no UI format control while the registry has one
// member — R-03 generalized).
//
// Prereqs: the Prism stack up (scripts/start.sh). Env from scripts/lib/env.js.
// Usage:  node scripts/e2e-verify-xw7.js     (exit 0 = all checks pass)

const fs = require('fs');
const path = require('path');

const { ROOT, API, FRONT, assertServiceUp } = require('./lib/env.js');
assertServiceUp(API, 'Prism API');

const serverSrc = fs.readFileSync(path.join(ROOT, 'prism', 'api-server.py'), 'utf8');
const script = fs.readFileSync(path.join(ROOT, 'prism', 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); pass++; }
  else { console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); fail++; }
}
function section(s) { console.log('\n' + s); }

const TOKEN = 'xw7em' + Date.now().toString(36);
const HISTORICAL = 'emissions/2026-08-23-can-ai-help-me-elder-parent-wellbeing.md';

const api = (p, opts) => fetch(FRONT + '/prism/api' + p, opts).then(r => r.json());
const apiPost = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiDel = (p) => fetch(FRONT + '/prism/api' + p, { method: 'DELETE' });
const postRaw = (p, body) => fetch(FRONT + '/prism/api' + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const toDelete = [];   // everything this suite creates is removed in `finally`

(async () => {
  // ── 0. Static shape ────────────────────────────────────────────────────────
  section('Static shape');
  check('the format registry is a single source with ONE member (F9)',
        /_EMISSION_FORMAT_SERIALIZERS = \{"markdown": _serialize_markdown\}/.test(serverSrc));
  check('ONE serialization dispatch exists and reads the registry',
        (serverSrc.match(/def serialize_emission\(/g) || []).length === 1 &&
        /_EMISSION_FORMAT_SERIALIZERS\.get\(/.test(serverSrc));
  check('the dispatch route is serviced (/emissions/render)',
        /elif path == "\/emissions\/render":/.test(serverSrc));
  check('unknown formats answer 422 with the supported list (F17)',
        /send_json\(422/.test(serverSrc) && /"supported": supported/.test(serverSrc));
  check('MCP is PARKED, recorded where the registry lives',
        /MCP is PARKED/.test(serverSrc));
  // R-03 generalized / F8: NO format control in the UI while the registry
  // has one member — the chip states the format FACTUALLY.
  check('the emission card carries the format as a FACT chip, not a control',
        /<span class="emit-format-chip"/.test(script) &&
        !/<select[^>]*emit-format/.test(script) &&
        !/id="emit-format"/.test(script) &&
        !/emit-format-select/.test(script));

  // ── 1. The envelope is written at CREATION ─────────────────────────────────
  section('Envelope at creation (/emit)');
  const ing = await apiPost('/ingest', {
    type: 'unordered', title: `${TOKEN} seed`,
    content: `The ${TOKEN} report export keeps failing on large reports. Lens it, emit it, render it back.`,
    is_private: true,
  });
  if (ing.path) toDelete.push(ing.path);
  check('a seed artifact exists', !!ing.path, JSON.stringify(ing).slice(0, 120));

  const lens = await apiPost('/lenses/from-seed', {
    lens: 'requirements', title: `${TOKEN} emission`, seed: ing.path,
    outcome_delta: `the ${TOKEN} team can render any historical emission back without recapturing`,
  });
  check('the lens was created', !!lens.ok && !!lens.path, JSON.stringify(lens).slice(0, 140));
  const lensPath = lens.path;
  const lensStem = lensPath.split('/').pop().replace(/\.md$/, '');

  const em = await apiPost('/emit', { lens: 'requirements', path: lensPath });
  check('emit succeeds and echoes the envelope facts',
        em.ok === true && !!em.emission_path &&
        em.format === 'markdown' && em.contract_ref === lensStem,
        JSON.stringify(em).slice(0, 160));

  const archived = `${em.emission_path}/${path.posix.basename(lensPath)}`;
  const rec = await api('/file?path=' + encodeURIComponent(archived));
  check('the emission record ON DISK names its format',
        /\*\*Format:\*\* markdown/.test(rec.content || ''), (rec.content || '').slice(0, 120));
  check('the emission record ON DISK names its contract_ref (the stable stem)',
        new RegExp(`\\*\\*Contract ref:\\*\\* ${lensStem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(rec.content || ''),
        (rec.content || '').slice(0, 160));

  // ── 2. The dispatch: markdown renders, unknown formats 422 ─────────────────
  section('One serialization dispatch');
  const md = await postRaw('/emissions/render', { path: archived, format: 'markdown' });
  const mdBody = await md.text();
  check('markdown renders 200 with the registry member honoured',
        md.status === 200 && md.headers.get('x-prism-format') === 'markdown',
        `status=${md.status}`);
  check('RETRO-RENDERABILITY: the in-suite emission re-renders BYTE-IDENTICAL',
        mdBody === (rec.content || ''), `rendered ${mdBody.length}b vs disk ${(rec.content || '').length}b`);

  const pdf = await postRaw('/emissions/render', { path: archived, format: 'pdf' });
  const pdfBody = await pdf.json().catch(() => ({}));
  check('an unknown format answers 422 (never a silent fallback)',
        pdf.status === 422, `status=${pdf.status}`);
  check('the 422 lists the supported formats (the honest pointer, R-02 precedent)',
        Array.isArray(pdfBody.supported) && JSON.stringify(pdfBody.supported) === JSON.stringify(['markdown']),
        JSON.stringify(pdfBody).slice(0, 140));
  const none = await postRaw('/emissions/render', { path: archived, format: '' });
  check('a missing format is the same honest 422', none.status === 422, `status=${none.status}`);
  const ghost = await postRaw('/emissions/render', { path: 'emissions/does-not-exist.md', format: 'markdown' });
  check('a ghost record is a 404, not a wrong-shape 200', ghost.status === 404, `status=${ghost.status}`);

  // ── 3. Retro-renderability of a HISTORICAL record ──────────────────────────
  section('Historical records render too');
  const histDoc = await api('/file?path=' + encodeURIComponent(HISTORICAL));
  check('the shipped historical record exists to render', !!histDoc.content);
  const hist = await postRaw('/emissions/render', { path: HISTORICAL, format: 'markdown' });
  const histBody = await hist.text();
  check('a historical emission (no envelope) re-renders through the dispatch',
        hist.status === 200 && histBody === (histDoc.content || ''),
        `status=${hist.status}, rendered ${histBody.length}b`);

  // ── 4. The T-05 ledger surfaces the envelope (additive, READ-ONLY) ─────────
  section('Ledger surfaces the envelope');
  const ledger = await api('/ledger');
  const entry = (ledger.entries || []).find(e => e.path === archived);
  check('the ledger entry for the emitted bundle carries format + contract_ref',
        !!entry && entry.format === 'markdown' && entry.contract_ref === lensStem,
        JSON.stringify(entry).slice(0, 160));
  const histEntry = (ledger.entries || []).find(e => e.path === HISTORICAL);
  check('a historical record surfaces empty strings — never invented values',
        !!histEntry && histEntry.format === '' && histEntry.contract_ref === '',
        JSON.stringify(histEntry).slice(0, 120));

  // cleanup: the archived bundle + the seed artifact. DELETE /file's allowed
  // roots are the lens folders + ingestion — archive/ is NOT deletable via
  // the API (by design), so the bundle goes through fs, the same way f29/f23
  // clean their own fixtures. rmdir only succeeds when EMPTY — a real bundle
  // never gets touched.
  const bundleDir = path.join(ROOT, 'prism', 'vault', em.emission_path);
  try {
    for (const name of fs.readdirSync(bundleDir)) {
      try { fs.unlinkSync(path.join(bundleDir, name)); } catch (e) { /* gone */ }
    }
    fs.rmdirSync(bundleDir);
  } catch (e) { /* not empty / gone */ }
  try { fs.rmdirSync(path.join(ROOT, 'prism', 'vault', 'archive', 'requirements')); } catch (e) { /* not empty / gone */ }
  // The seed artifact: /emit MOVED it into the bundle (via **Source:**), so
  // this delete is normally a no-op 404 — it covers the path if the move
  // never happened.
  for (const p of toDelete) { try { await apiDel('/file?path=' + encodeURIComponent(p)); } catch (e) {} }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
  console.log('XW-07: every emission names its format + contract_ref; the dispatch renders markdown and 422s the rest with the list; historical records re-render; no UI format control.');
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });