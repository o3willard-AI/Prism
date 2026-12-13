# Changelog

All notable changes to Prism are documented here. Entries are added as the
changes land; this file is finalized at W7-SHIP.

## Unreleased

### Changed

- **XW-01 — the front door is renamed "Transmit" (was "Crafting Table").**
  Same door, same single-entry-point decision: the "one door" decision
  stands, the name did not. The view id `dashboard` is unchanged; dated
  decision records in `lenscraft/` keep the name they were decided under
  (append-only history — one amendment note appended to
  `lenscraft/04-ui-friction-audit.md`).

### BREAKING

- **XW-01 — UI copy changes:** "Crafting Table" no longer appears anywhere
  in the UI. Bookmarks/deep links keyed on the old label text are cosmetic
  (the view id `dashboard` is unchanged).

## 1.0.0 — 2026-12-08

### Deprecated

- **R-02 — lens-welded generation routes retired.**
  `POST /requirements/from-genesis`, `POST /hypotheses/from-epiphany`, and
  `POST /rationalizations/from-gibberish` baked lens identity into the route
  shape (chrome disease in API form). They now answer **410 Gone** with a
  pointer to the one generic route:

  ```
  POST /lenses/from-seed
  { "lens": "requirements" | "hypotheses" | "rationalizations",
    "seed": "<path of the ingested seed artifact>",
    "title": "<optional — derived from the seed's H1 when omitted>",
    "outcome_delta": "<optional>", "unratified": <optional> }
  ```

  The legacy routes stay in place for **exactly one release window** (this
  release) and will be deleted in the next. The 410 is honest, not a dead
  door: it names the live route and the exact `{lens, seed}` call for that
  lens (F8 + GN-006). All callers (the desk, the e2e suites) migrated to the
  generic route in the same change. Verified by `e2e-verify-r2` (410 + pointer
  on all three routes; the generic route generates for every lens).

### Added

The ship wave (PRs #31–#45) landed the following, each verified against the
laws (F7 / F8+GN-006 / F9 / F17 / F31 / local-first) and green under CI-00:

- **O-01 / O-02** — navigation reflects the live Lexicon (one Lens Library
  item); the sidebar is ordered by how often it is visited.
- **T-01** — a required outcome-delta field before lens commitment (the
  Checkpoint-A ratification object).
- **T-02** — test-light evidence gates shelving to active; a one-time
  provenance backfill (snapshot-first, idempotent, reversible — see the
  `scripts/backfill-provenance.js` manifest/rollback for criterion 4).
- **T-03** — a MATCH / MISMATCH capability chip, warn-not-block at invoke.
- **T-04** — an output-handling row on the emission card (file / send-to-agent
  / chain), each door backed by a serviced route.
- **T-05** — a read-only emissions ledger over `emissions/`, `decisions/`,
  `archive/` (deep-links both ways).
- **T-06** — a stale-fog nudge on the staged queue: oldest-first, >7-day
  emphasis, delta-or-discard doors.
- **T-07** — clarity bars at pick time on library rows (advisory, F31-
  consistent; data from the one `thresholds` source).
- **T-08** — `lens:` / `status:` filters + chips on search results, client-
  side; the `/search` contract is untouched (zero backend diff).
- **O-03** — the desk step order is enforced: the lens doors are gated on
  delta + interrogation, the override is the only bypass and is logged
  unratified.
- **R-03** — the `/classify` boundary is enforced; no human-facing type
  control.
- **R-04** — sidebar chrome reduction: a compact brand mark, the decorative
  dividers gone; the mobile rail geometry is unchanged (F6 closed by design).
- **R-05** — the orphan `workflow-chat` view is deleted; the retired deep
  link answers honestly instead of wiping the live session.

### Notes

- **Versioning.** Prism carries no version number — there is no `package.json`
  or `VERSION` in the repo (the one third-party dependency, `marked`, is
  vendored and pinned by sha256, not by a version the app declares). There is
  no version to bump at W7; a versioning convention would be new work, not a
  ship step.
- **Deploy.** Prism is local-first: it runs from a checkout behind the
  operator's front door (Caddy, or the shipped `server/apache-prism.conf`).
  There is no hosted target, no deploy script, and no release workflow — the
  only CI is the test gate (`ci.yml`) and the nightly (`nightly.yml`).
  "Shipping" a release is the operator pulling the branch behind their front
  door; there is no deploy procedure for this PR to run.
