#!/usr/bin/env node
// T-02: the one-time test-light provenance backfill pass.
//
// Marks existing `**Status:** active` lenses that carry NO resolvable
// test-light evidence with a single additive front-matter marker:
//
//     **Provenance:** untested
//
// It NEVER rewrites lens/method content (the crafting-method law: content is
// immutable — only additive markers and **Status:** change). It is:
//
//   reversible  — --rollback reverses the manifest; a file that diverged
//                 from the manifest is restored from the pre-pass snapshot
//                 bytes recorded in it;
//   idempotent  — re-running with real evidence now present CLEARS the
//                 marker; re-running without evidence does not duplicate it;
//   observable  — --dry-run prints the exact set that would be marked and
//                 changes nothing; --apply first calls snapshotVault() and
//                 writes provenance-backfill-<UTC-date>.json listing every
//                 touched file path + its prior front-matter value.
//
// Evidence comes from the RUNNING SERVER's /provenance route, which is the
// one resolver (prism/provenance.py) — the chip, the transition gate and
// this pass can never disagree (F9). A missing server is a SETUP fault:
// exit 2, per the CI exit-code contract.
//
// Usage:
//   node scripts/backfill-provenance.js --dry-run            # print the set, change nothing
//   node scripts/backfill-provenance.js --apply              # snapshot + manifest + markers
//   node scripts/backfill-provenance.js --rollback [--manifest <path>]
//
// Exit codes: 0 ok · 1 real problem · 2 environment not ready.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ROOT, API } = require('./lib/env.js');
const { snapshotVault } = require('./lib/vault-snapshot.js');

const VAULT = path.join(ROOT, 'prism', 'vault');
const LENS_DIRS = ['requirements', 'hypotheses', 'rationalizations'];
const MARKER_RE = /^\*\*Provenance:\*\*\s*untested\s*$/m;

const args = process.argv.slice(2);
const mode = args.includes('--dry-run') ? 'dry-run'
           : args.includes('--apply') ? 'apply'
           : args.includes('--rollback') ? 'rollback' : null;

if (!mode) {
  console.error('Usage: backfill-provenance.js --dry-run | --apply | --rollback [--manifest <path>]');
  process.exit(2);
}

// ── helpers ─────────────────────────────────────────────────────────────────

function activeLensFiles() {
  const out = [];
  for (const dir of LENS_DIRS) {
    const full = path.join(VAULT, dir);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full).sort()) {
      if (name.startsWith('_') || name.endsWith('-pause.md') || name.endsWith('-chat.md')) continue;
      if (!name.endsWith('.md')) continue;
      const rel = `${dir}/${name}`;
      const text = fs.readFileSync(path.join(VAULT, rel), 'utf8');
      const m = text.match(/^\*\*Status:\*\*\s*(\S+)/m);
      if (m && m[1].toLowerCase() === 'active') out.push({ rel, text });
    }
  }
  return out;
}

async function evidenceFor(rel) {
  const r = await fetch(`${API}/provenance?path=${encodeURIComponent(rel)}`);
  if (!r.ok) throw new Error(`/provenance failed for ${rel}: HTTP ${r.status}`);
  return r.json();
}

function frontMatterOf(text) {
  // The leading **Key:** value run — the manifest records exactly this.
  const lines = text.split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\*\*[^*]+:\*\*/.test(line)) out.push(line);
    else if (out.length && line.trim() === '') out.push(line);   // tolerate blanks inside
    else if (out.length) break;
  }
  return out.join('\n');
}

function addMarker(text) {
  const lines = text.split('\n');
  const i = lines.findIndex(l => /^\*\*Status:\*\*/.test(l));
  const marker = '**Provenance:** untested';
  if (i >= 0) lines.splice(i + 1, 0, marker);
  else lines.unshift(marker);
  return lines.join('\n');
}

function removeMarker(text) {
  return text.split('\n').filter(l => !MARKER_RE.test(l)).join('\n');
}

function latestManifest() {
  const files = fs.readdirSync(ROOT)
    .filter(f => /^provenance-backfill-.*\.json$/.test(f))
    .sort();
  return files.length ? path.join(ROOT, files[files.length - 1]) : null;
}

// ── rollback (synchronous; needs no server) ────────────────────────────────

if (mode === 'rollback') {
  const mi = args.indexOf('--manifest');
  const manifestPath = mi >= 0 && args[mi + 1]
    ? path.resolve(args[mi + 1])
    : latestManifest();
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    console.error('rollback: no manifest found (pass --manifest <path>).');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let reversed = 0, restored = 0, skipped = 0;
  for (const entry of manifest.entries || []) {
    const full = path.join(VAULT, entry.path);
    if (!fs.existsSync(full)) { skipped++; console.log(`rollback: gone already, skipped: ${entry.path}`); continue; }
    const current = fs.readFileSync(full, 'utf8');
    const currentFm = frontMatterOf(current);
    const expectedMarkedFm = addMarker(entry.prior_frontmatter);
    if (currentFm === expectedMarkedFm) {
      // The only change is our marker — reverse it.
      fs.writeFileSync(full, removeMarker(current));
      reversed++;
      console.log(`rollback: marker removed: ${entry.path}`);
    } else {
      // Diverged from the manifest — restore the pre-pass snapshot bytes.
      fs.writeFileSync(full, entry.prior_content);
      restored++;
      console.log(`rollback: diverged — restored from pre-pass snapshot: ${entry.path}`);
    }
  }
  console.log(`rollback: ${reversed} reversed, ${restored} restored, ${skipped} skipped (${manifestPath}).`);
  process.exit(0);
}

// ── dry-run / apply (need the running resolver) ────────────────────────────

(async () => {
  // Environment contract: the resolver lives behind the running server.
  try {
    await fetch(`${API}/workflows`, { signal: AbortSignal.timeout(2000) });
  } catch {
    console.error(`\nThe Prism API is not answering at ${API} — start the stack\n` +
                  `(scripts/start.sh). A missing service is a setup fault, exit 2.\n`);
    process.exit(2);
  }

  const actives = activeLensFiles();

  if (mode === 'dry-run') {
    if (!actives.length) {
      console.log('dry-run: no active lens files found — nothing to consider.');
      console.log('dry-run: no files were changed.');
      process.exit(0);
    }
    const would = [];
    for (const f of actives) {
      const v = await evidenceFor(f.rel);
      if (!v.evidence) would.push({ rel: f.rel, missing: v.missing });
    }
    if (!would.length) {
      console.log('dry-run: every active lens already carries resolvable test-light evidence — nothing to mark.');
    } else {
      console.log(`dry-run: ${would.length} active lens file(s) would be marked **Provenance:** untested:`);
      for (const w of would) {
        console.log(`  ${w.rel}`);
        for (const m of w.missing) console.log(`      missing: ${m}`);
      }
    }
    console.log('dry-run: no files were changed.');
    process.exit(0);
  }

  // apply — snapshot FIRST (the required pre-pass baseline).
  const snapshot = snapshotVault();
  const manifest = {
    generated: new Date().toISOString(),
    note: 'T-02 test-light provenance backfill. Rollback: reverse entries — remove the added marker line; if a file diverged from prior_frontmatter, restore prior_content (the pre-pass snapshot bytes).',
    entries: [],
  };
  const touched = [];
  const cleared = [];

  for (const f of actives) {
    const v = await evidenceFor(f.rel);
    const hasMarker = MARKER_RE.test(f.text);
    if (!v.evidence) {
      if (hasMarker) continue;                       // idempotent: already marked
      const full = path.join(VAULT, f.rel);
      if (!snapshot.has(f.rel)) {
        console.error(`refusing to touch a file outside the snapshot scope: ${f.rel}`);
        process.exit(1);
      }
      manifest.entries.push({
        path: f.rel,
        prior_frontmatter: frontMatterOf(f.text),
        prior_content_sha256: crypto.createHash('sha256').update(f.text).digest('hex'),
        prior_content: f.text,                       // snapshot bytes for restore
      });
      fs.writeFileSync(full, addMarker(f.text));
      touched.push(f.rel);
    } else if (hasMarker) {
      // Idempotent the other way: real evidence now exists — clear the marker.
      const full = path.join(VAULT, f.rel);
      fs.writeFileSync(full, removeMarker(f.text));
      cleared.push(f.rel);
    }
  }

  const manifestPath = path.join(ROOT, `provenance-backfill-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  console.log(`apply: snapshot taken (${snapshot.size} files in scope).`);
  console.log(`apply: marked ${touched.length} lens file(s): ${touched.join(', ') || 'none'}`);
  console.log(`apply: cleared ${cleared.length} marker(s) where evidence now exists: ${cleared.join(', ') || 'none'}`);
  console.log(`apply: manifest written: ${path.relative(ROOT, manifestPath)}`);
  process.exit(0);
})().catch(e => { console.error('BACKFILL ERROR:', e.message); process.exit(1); });