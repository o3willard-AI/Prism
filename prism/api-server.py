"""
Prism API Server
Raw input → focused clarity for product managers.
Python stdlib only — no pip required.
Port: 8082
"""

import http.server
import json
import os
import re
import socketserver
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote

# F21: the document extractor is a sibling module, not an installed package.
# Prism ships no build step and no site-packages, so the script's own
# directory has to be importable regardless of the working directory the
# server was started from — otherwise `python3 prism/api-server.py` from the
# repo root and from prism/ behave differently.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract import UnsupportedDocument, extract_document  # noqa: E402
import agentic  # noqa: E402
import provenance  # noqa: E402  (T-02: the one test-light evidence resolver)
import adjudicate  # noqa: E402
import interrogate  # noqa: E402
import thresholds  # noqa: E402

# REL-06: process start, for the /status liveness route's honest uptime.
_PRISM_START = time.monotonic()

PORT = 8082
# Data directory lives next to this script
DATA_ROOT = Path(__file__).parent / "vault"

INGEST_TYPES = {
    "formatted",
    "unordered",
    "media",
    "application",
    "code",
    "dictation",
}

# F21: external document ingest. Two independent caps, and both matter.
#
# UPLOAD_MAX bounds what the server will read off the socket. The request is
# read whole into memory before it is parsed, so an unbounded body is an
# unbounded allocation from an unauthenticated local client — cheap to
# trigger, and there is no streaming parser underneath to relieve it.
#
# EXTRACT_MAX bounds what will be staged. A 200MB text dump is not an
# "artifact to refract", it is a file the person put in the wrong place, and
# it would then be copied, diffed and rendered on every subsequent view. The
# refusal message says so, rather than truncating silently — a truncated
# document that looks complete is worse than a refused one.
UPLOAD_MAX = 32 * 1024 * 1024        # 32 MB on the wire
EXTRACT_MAX = 2 * 1024 * 1024         # 2 MB of extracted text

# Formats the client should offer in the file picker. This is UI convenience
# only — the server's extension dispatch plus magic-byte sniffing is what
# actually decides, so a file arriving by any other route still works.
INGEST_ACCEPT = ".md,.txt,.csv,.json,.rtf,.html,.htm,.pdf,.docx,.xlsx,.pptx"



# ── Helpers ──────────────────────────────────────────────────────────────────

def safe_path(rel: str) -> Path | None:
    """Resolve a relative path inside DATA_ROOT. Returns None if escape attempt."""
    try:
        resolved = (DATA_ROOT / rel).resolve()
    except (OSError, ValueError, RuntimeError):
        # RuntimeError: symlink loop. ValueError: not a path. OSError: bad name.
        return None
    try:
        resolved.relative_to(DATA_ROOT.resolve())
    except ValueError:
        return None
    return resolved


def read_file(rel: str) -> tuple[str | None, str | None]:
    """Return (content, error)."""
    p = safe_path(rel)
    if p is None:
        return None, "Path not allowed"
    if not p.exists():
        return None, "File not found"
    return p.read_text(encoding="utf-8"), None


def write_file(rel: str, content: str) -> str | None:
    """Write content. Returns error string or None."""
    p = safe_path(rel)
    if p is None:
        return "Path not allowed"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    return None


def move_file(src_rel: str, dest_rel: str) -> str | None:
    """Move src to dest within the vault. Returns error string or None."""
    src = safe_path(src_rel)
    dst = safe_path(dest_rel)
    if src is None or dst is None:
        return "Path not allowed"
    if not src.exists():
        return f"Source not found: {src_rel}"
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)
    return None


def build_tree(root: Path, base: Path) -> list:
    """Recursive directory tree as list of dicts."""
    items = []
    try:
        entries = sorted(root.iterdir(), key=lambda e: (e.is_file(), e.name.lower()))
    except PermissionError:
        return items
    for entry in entries:
        rel = str(entry.relative_to(base)).replace("\\", "/")
        if entry.is_dir():
            items.append({"name": entry.name, "path": rel, "type": "dir",
                          "children": build_tree(entry, base)})
        elif entry.suffix == ".md":
            # Session sidecars are machinery, not light — keep them out of
            # lens lists and the vault tree (F3).
            if entry.name.endswith(("-pause.md", "-chat.md")):
                continue
            items.append({"name": entry.name, "path": rel, "type": "file"})
    return items


def parse_frontmatter(content: str) -> dict:
    """Generic **Key:** Value parser for Prism markdown files."""
    meta = {}
    for line in content.splitlines():
        m = re.match(r"\*\*([^*]+):\*\*\s*(.+)", line)
        if not m:
            continue
        key   = m.group(1).strip().lower().replace(" ", "_")
        value = m.group(2).split("<!--")[0].strip()
        # Normalise common fields
        if key in ("status", "type", "priority", "influence_level", "relationship_health"):
            value = value.split()[0].lower()  # first word, lowercase
        elif key == "confidence":
            try:
                value = float(value)
            except ValueError:
                continue
        elif key in ("last_updated", "date", "created"):
            dm = re.search(r"\d{4}-\d{2}-\d{2}", value)
            value = dm.group(0) if dm else value
        # Store under the key, plus convenience aliases
        meta[key] = value
    # Aliases for legacy callers
    if "influence_level"      in meta: meta.setdefault("influence", meta["influence_level"])
    if "relationship_health"  in meta: meta.setdefault("health",    meta["relationship_health"])
    if "last_updated"         in meta: meta.setdefault("date",      meta["last_updated"])
    if "created"              in meta: meta.setdefault("date",      meta["created"])
    return meta


# ── Lens registry (one call replaces N+1 /status + /list fan-out) ───────────

LENS_FOLDERS = ["requirements", "hypotheses", "rationalizations"]


# ── Capability match (T-03) ────────────────────────────────────────────────
# A lens's front matter declares the cognitive demand floor it carries
# (lenscraft/02-intelligence-rating.md: "**Minimum agent:** L3 · ~30B
# parameters"). An agent config declares what its runner can handle
# ("**Capability:** L3"). The comparison lives HERE — one function — so
# /lenses, /search, /capability and /agent-invoke can never disagree with
# each other (F9). Nothing is inferred from model names: qwen3.8,
# inkling2-mini and every other runner state an honest floor, and an
# undeclared floor or capability yields "not comparable" — never a faked
# match.

_DEMAND_FIELD = "minimum_agent"   # **Minimum agent:** — the lens side

def _level(raw) -> str | None:
    """First L1-L4 token in a free-text value, normalised, or None."""
    m = re.search(r"\bL([1-4])\b", str(raw or ""), re.I)
    return "L" + m.group(1) if m else None

def _demand_of(meta) -> str | None:
    return _level(meta.get(_DEMAND_FIELD, ""))

def _capability_of(cfg) -> str | None:
    return _level(cfg.get("capability", ""))

def _active_claimants(lens: str) -> list[dict]:
    """Active agent configs that claim this lens. A config may claim the
    lens folder ('requirements') or its default workflow ('requirements-
    default') — both are honest ways to say 'I serve this lens'."""
    try:
        configs = agentic.list_configs()
    except Exception:
        return []
    wanted = {lens, lens + "-default"}
    return [c for c in configs
            if c.get("status") == "active" and wanted & set(c.get("lenses") or [])]

def _best_claimant(lens: str):
    """The claiming runner with the highest declared capability, or (None,
    None) when no active claimant declares one."""
    best = (None, None)
    for c in _active_claimants(lens):
        cap = _capability_of(c)
        if cap and (best[1] is None or int(cap[1]) > int(best[1][1])):
            best = (c["name"], cap)
    return best

def _verdict(demand: str | None, capability: str | None):
    """'match' | 'mismatch' | None. None is the honest state: floor not
    declared, runner capability not declared, or no claiming runner."""
    if not demand or not capability:
        return None
    return "match" if int(capability[1]) >= int(demand[1]) else "mismatch"

def _lens_files(lens: str):
    """The lens folder's real items — the same walk list_lenses uses."""
    folder = DATA_ROOT / lens
    if not folder.exists():
        return []
    out = []
    for f in sorted(folder.glob("*.md")):
        name = f.name
        if name.startswith("_") or name.endswith("-pause.md") or name.endswith("-chat.md"):
            continue
        out.append(f)
    return out

# ── Emissions ledger (T-05) — READ-ONLY over emissions/, decisions/, archive/ ─
#
# The vault keeps its light in three folders with no UI surface: emissions/
# (verdict docs), decisions/ (decision docs) and archive/ (emitted lenses —
# where T-04's File-it door lands them). The ledger lists them with the four
# things a human scans for: lens, judge, channel, date. It NEVER writes —
# the route is GET-only and touches nothing but reads (the suite asserts the
# three dirs are byte-identical after ledger traffic).

_LEDGER_JUDGE_FALLBACK = re.compile(r"\*\*(?:Judged by|Judge):\*\*\s*(.+)", re.I)

def _ledger_head_fields(text: str) -> dict:
    return parse_frontmatter("\n".join(text.splitlines()[:25]))

def _ledger_judge(text: str):
    """WHO judged this (F26) — the canonical **Judged:** marker first, then
    the plain **Judged by:**/**Judge:** forms. None when nobody did: the
    ledger says 'unjudged', it never invents a judge."""
    head = "\n".join(text.splitlines()[:25])
    m = provenance._JUDGED_RE.search(head)
    if m:
        who = m.group("who").strip()
        if "unjudged" not in m.group("verdict").lower() and who:
            return who
    m = _LEDGER_JUDGE_FALLBACK.search(head)
    if m and m.group(1).strip():
        return m.group(1).strip()
    return None

def _ledger_title(text: str, fallback: str) -> str:
    for line in text.splitlines()[:5]:
        if line.startswith("# "):
            return line[2:].strip()
    return fallback

def _ledger_date(meta: dict, rel: str) -> str:
    for k in ("date", "created", "last_updated"):
        if meta.get(k):
            return str(meta[k])
    m = re.match(r"(\d{4}-\d{2}-\d{2})", Path(rel).name)
    return m.group(1) if m else ""

def _ledger_is_noise(name: str) -> bool:
    return (name.startswith("_") or name == "README.md"
            or name.endswith("-pause.md") or name.endswith("-chat.md")
            or name.endswith("-session.json"))

def build_ledger(limit: int = 200) -> list[dict]:
    entries = []
    # emissions/ + decisions/: the verdict and decision docs.
    for folder, kind, channel in (("emissions", "emission", "emitted"),
                                  ("decisions", "decision", "decision")):
        d = DATA_ROOT / folder
        if not d.exists():
            continue
        for f in sorted(d.glob("*.md")):
            if _ledger_is_noise(f.name):
                continue
            try:
                text = f.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            meta = _ledger_head_fields(text)
            rel = f"{folder}/{f.name}"
            entries.append({
                "path": rel,
                "kind": kind,
                "channel": channel,
                "lens": meta.get("lens", ""),
                "title": _ledger_title(text, f.stem),
                "judge": _ledger_judge(text),
                "verdict": meta.get("verdict", "") or meta.get("status", ""),
                "date": _ledger_date(meta, rel),
                # XW-07: additive — records that carry the envelope surface
                # it; historical records simply have empty strings. The
                # ledger stays READ-ONLY either way.
                "format": meta.get("format", ""),
                "contract_ref": meta.get("contract_ref", ""),
            })
    # archive/<lens>/…: emitted lenses — T-04's File-it destination. The lens
    # comes from the PATH (the folder it was filed under), not the file.
    adir = DATA_ROOT / "archive"
    if adir.exists():
        for lens_dir in sorted(adir.iterdir()):
            if not lens_dir.is_dir():
                continue
            for f in sorted(lens_dir.rglob("*.md")):
                if _ledger_is_noise(f.name):
                    continue
                try:
                    text = f.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                meta = _ledger_head_fields(text)
                rel = f.relative_to(DATA_ROOT).as_posix()
                entries.append({
                    "path": rel,
                    "kind": "filed",
                    "channel": "filed",
                    "lens": lens_dir.name,
                    "title": _ledger_title(text, f.stem),
                    "judge": _ledger_judge(text),
                    "verdict": meta.get("status", ""),
                    "date": _ledger_date(meta, rel),
                    # XW-07: additive — emitted bundles carry the envelope;
                    # historical filings surface empty strings.
                    "format": meta.get("format", ""),
                    "contract_ref": meta.get("contract_ref", ""),
                })
    # Newest first; undated entries sink to the bottom of their day, never
    # fabricated with a fake date.
    entries.sort(key=lambda e: (e["date"] or "", e["path"]), reverse=True)
    return entries[:limit]


# ── XW-07: emission format interface ────────────────────────────────────────
#
# The format registry is the SINGLE source ({markdown} only). The dispatch
# below is the ONE place that knows how to serialize an emission; nothing
# duplicates the member list (F9). Unknown formats answer 422 with the
# supported list — an honest pointer (the R-02 precedent), never a silent
# fallback, never a 200 with the wrong shape.
#
# The load-bearing property is RETRO-RENDERABILITY: the canonical emission
# object (the sealed contract) survives on disk, so ANY format imagined
# later renders from retained contracts without recapturing anything.
# Future formats are NOT enumerated here — the seam is stubbed, not the
# speculation.
#
# MCP is PARKED, deliberately: "expose as MCP resource" is a CHANNEL
# question (a future output-handling row, T-04 shape — a door with a
# serviced route that appears only when an operator wires a server),
# carrying markdown bytes UNCHANGED. It is NOT a format question. The
# axes must never be re-conflated.

def _serialize_markdown(emission: str) -> bytes:
    """markdown: the canonical object renders as ITSELF — the retained
    record IS the bytes. No transformation: retro-renderability is the
    reason the record survives on disk in the first place."""
    return emission.encode("utf-8")

# The registry == the serializer map == the single source (F9).
_EMISSION_FORMAT_SERIALIZERS = {"markdown": _serialize_markdown}

def serialize_emission(emission: str, fmt: str):
    """The ONE serialization dispatch: (emission record text, format) ->
    bytes. Reads the registry — one source, one dispatch. Returns
    (bytes, None) on success, or (None, supported) for an unknown format;
    the route answers the latter with 422 + the list (F17)."""
    ser = _EMISSION_FORMAT_SERIALIZERS.get((fmt or "").strip().lower())
    if ser is None:
        return None, sorted(_EMISSION_FORMAT_SERIALIZERS)
    return ser(emission), None


def _derive_seed_delta(content: str) -> str:
    """XW-03: the honest fallback derivation — the seed's own opening line.

    Prism's synthesis provides the real derived delta (the interpreted
    outcome); a programmatic caller omitting `outcome_delta` gets this, so a
    record is never blank-by-accident (F17). It QUOTES the seed — it never
    invents a judgment — and caps the line. Returns "" only when the seed
    has no content line at all (a hollow template), which is an honest
    emptiness, not an accident.
    """
    lines = content.splitlines()
    # The seed artifact's body sits BETWEEN its dividers (front matter ---
    # body --- trailing annotation divider). Take that section; fall back to
    # after the first divider, or to the whole file, when the shape differs.
    dash_indices = [i for i, line in enumerate(lines) if line.strip() == "---"]
    if len(dash_indices) >= 2:
        body = lines[dash_indices[0] + 1:dash_indices[1]]
    elif dash_indices:
        body = lines[dash_indices[0] + 1:]
    else:
        body = lines
    for line in body:
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("<!--") or s.startswith("**"):
            continue
        return s[:200]
    return ""


def _library_for_disposition() -> list:
    """The library the reuse-vs-new judgment runs over: every existing lens
    item, named + shaped + titled. Read-only, cheap, and the vault stays the
    single source (F9 — the judgment is the agent's, not a second retrieval
    system)."""
    out = []
    for lens in LENS_FOLDERS:
        for f in _lens_files(lens):
            try:
                text = f.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            title = ""
            for line in text.splitlines()[:5]:
                if line.startswith("# "):
                    title = line[2:].strip()
                    break
            out.append({"name": f.stem, "shape": lens,
                        "path": f.relative_to(DATA_ROOT).as_posix(),
                        "title": title})
    return out


def capability_check(lens: str, path: str | None = None) -> dict:
    """Compare a lens's demand floor against the configured runner's
    capability. With `path`: that one item. Without: the folder's highest
    demanded floor (the honest worst case a runner would face here)."""
    demand, floor_raw = None, ""
    if path:
        p = safe_path(path)
        if p is not None and p.is_file():
            try:
                meta = parse_frontmatter(p.read_text(encoding="utf-8"))
            except OSError:
                meta = {}
            demand = _demand_of(meta)
            floor_raw = meta.get(_DEMAND_FIELD, "")
    else:
        for f in _lens_files(lens):
            try:
                meta = parse_frontmatter(f.read_text(encoding="utf-8"))
            except OSError:
                continue
            d = _demand_of(meta)
            if d and (demand is None or int(d[1]) > int(demand[1])):
                demand, floor_raw = d, meta.get(_DEMAND_FIELD, "")

    runner = capability = None
    match = warning = None
    if demand:
        runner, capability = _best_claimant(lens)
        match = _verdict(demand, capability)
        if match == "mismatch":
            warning = (
                f"This lens demands {demand} ({floor_raw or 'floor'}); the best "
                f"configured runner ({runner}) declares {capability}. Output may "
                "fall short of what the lens needs — you can still continue."
            )
    return {"lens": lens, "path": path, "demand": demand, "runner": runner,
            "capability": capability, "match": match, "warning": warning}


def list_lenses() -> dict:
    """One consolidated view of every thought lens: items, statuses, paused
    sessions, and the counts the sidebar badges show."""
    lenses = {}
    paused = []
    counts = {}

    for lens in LENS_FOLDERS:
        folder = DATA_ROOT / lens
        items, lens_counts = [], {}
        if folder.exists():
            for f in sorted(folder.glob("*.md")):
                name = f.name
                if name.startswith("_"):
                    continue
                # Session sidecars belong to the session, not the lens list
                if name.endswith("-pause.md") or name.endswith("-chat.md"):
                    if name.endswith("-pause.md"):
                        meta = parse_frontmatter(f.read_text(encoding="utf-8"))
                        # T-01: the delta anchors the session card, so the
                        # paused entry carries it — read from the lens file
                        # the session belongs to (the sidecar is not the lens).
                        delta = ""
                        lens_file = DATA_ROOT / f"{lens}/{name[:-9]}.md"
                        if lens_file.exists():
                            try:
                                delta = parse_frontmatter(
                                    lens_file.read_text(encoding="utf-8")
                                ).get("outcome_delta", "")
                            except OSError:
                                pass
                        paused.append({
                            "lens":     lens,
                            "path":     f"{lens}/{name[:-9]}.md",  # strip '-pause.md', add '.md'
                            "name":     name[:-9],
                            "step":     meta.get("step", ""),
                            "paused_at": meta.get("paused", ""),
                            "outcome_delta": delta,
                        })
                    continue
                meta = parse_frontmatter(f.read_text(encoding="utf-8"))
                status = meta.get("status", "draft")
                lens_counts[status] = lens_counts.get(status, 0) + 1
                items.append({
                    "name":   name[:-3],
                    "path":   f"{lens}/{name}",
                    "status": status,
                    "title":  meta.get("title", ""),
                    "created": meta.get("created", ""),
                    "last_updated": meta.get("last_updated", ""),
                    # R-01: the LensBrowser renders list rows straight from
                    # this payload, so the fields the three retired views
                    # showed (requirement priority, hypothesis confidence,
                    # rationalization context/date) ride along here — one
                    # source, no per-lens /file fan-out.
                    "priority":   meta.get("priority", ""),
                    "confidence": meta.get("confidence", ""),
                    "context":    meta.get("context", ""),
                    "date":       meta.get("date", ""),
                    # T-03: the lens's declared demand floor and how it sits
                    # against the best claiming runner's declared capability.
                    "demand":     _demand_of(meta),
                    # T-01: the outcome delta — the anchor shown on rows and
                    # session cards, the Checkpoint-A ratification object.
                    "outcome_delta": meta.get("outcome_delta", ""),
                    # T-02: test-light provenance. 'active' lenses carry
                    # 'tested' (both refs resolve to real evidence) or
                    # 'untested' (Checkpoint B invisible — rendered as a
                    # warning chip). Other statuses are exempt (null).
                    "provenance": None,
                })
        # T-03: per-item match, computed against ONE best-claimant lookup
        # per lens (not one config scan per row).
        runner, cap = _best_claimant(lens)
        for it in items:
            it["runner"] = runner if it["demand"] else None
            it["capability"] = cap if it["demand"] else None
            it["match"] = _verdict(it["demand"], cap)
            # T-02: the chip data, from the SAME resolver the transition gate
            # and the backfill pass use (F9: one definition of evidence).
            if it["status"] == "active":
                it["provenance"] = (
                    "tested" if provenance.lens_evidence(DATA_ROOT, it["path"])["evidence"]
                    else "untested")
        lenses[lens] = items
        counts[lens] = lens_counts

    # Badge semantics (kept identical to the old /status-based wiring):
    #   hyp badge = total hypotheses in flight
    #   req badge = requirements awaiting review
    #   rat badge = rationalizations still in draft
    badges = {
        "hypotheses":      sum(counts.get("hypotheses", {}).values()),
        "requirements":    counts.get("requirements", {}).get("review", 0),
        "rationalizations": counts.get("rationalizations", {}).get("draft", 0),
    }
    # T-03: folder-level capability state for the Lens Library rows — the
    # same capability_check() the /capability route and /agent-invoke warn
    # with, so the chip, the warning and the ledger can never disagree.
    capability = {lens: capability_check(lens) for lens in LENS_FOLDERS}
    # T-07: the clarity bars at PICK TIME. The F23 per-lens confidence
    # thresholds ride the SAME /lenses response the library rows already
    # read — the bars are data from one route (F9), not static markup, and
    # thresholds.load_thresholds() stays the one source the desk, the
    # prompt-block, and these bars all render from. The vault table keys
    # carry the -default suffix; LENS_FOLDERS does not.
    thr = thresholds.load_thresholds()
    clarity = {}
    for lens in LENS_FOLDERS:
        info = thr.get(lens + "-default") or thr.get(lens) or {}
        clarity[lens] = {"threshold": info.get("threshold", thresholds.DEFAULT_THRESHOLD),
                         "source": info.get("source", "default"),
                         "note": info.get("note", "")}
    return {"lenses": lenses, "paused": paused, "counts": counts,
            "badges": badges, "capability": capability, "clarity": clarity}


# ── Paste-back verification (F2) ─────────────────────────────────────────────
# Deterministic shape checks against the output contracts already written in
# the skill files. The machine verifies structure; the human steers content.
# See lenscraft/04-ui-friction-audit.md (F2) and GN-009.

VERIFY_SHAPES = {
    # From skills/prd-gate.md — 95% certainty rule, two labelled output kinds
    "prd-gate": {
        "label": "PRD Gate",
        "kinds": {
            "inquiry": {
                "label": "Inquiry (clarifying questions)",
                "required": [
                    ("certainty statement", r"(?i)certainty.{0,80}below 95\s*%|I have identified"),
                    ("numbered question list", r"(?m)^\s*(?:1[\.\)]|-\s+\d+[\.\)])\s+\S"),
                ],
            },
            "execution": {
                "label": "Execution (developer-ready PRD)",
                "required": [
                    ("clarity confirmation", r"(?i)scope clarity confirmed|95\s*%\+|95%\+"),
                    ("Executive Summary", r"(?i)executive\s+summary"),
                    ("Success Metrics", r"(?i)success\s+metrics"),
                    ("User Personas", r"(?i)user\s+personas?"),
                    ("Functional Requirements (MoSCoW)", r"(?i)functional\s+requirements"),
                    ("Technical Architecture", r"(?i)technical\s+architecture"),
                    ("Acceptance Criteria (Given/When/Then)", r"(?i)acceptance\s+criteria"),
                    ("Risks & Assumptions", r"(?i)risks?\s*[&and]*\s*assumptions?"),
                ],
            },
        },
    },
    # From skills/intent-synth.md — Five Intention Blocks
    "intent-synth": {
        "label": "Intent Synthesizer",
        "kinds": {
            "blocks": {
                "label": "Five Intention Blocks",
                "required": [
                    ("Core Objective & Problem Statement", r"(?i)core\s+objective"),
                    ("Primary Intentions (Functional)", r"(?i)primary\s+intentions?"),
                    ("Technical & Architectural Constraints", r"(?i)(technical|architectural)\s+.{0,30}constraints?"),
                    ("Edge Cases & Sidetrack Insights", r"(?i)edge\s+cases?"),
                    ("Identified Ambiguities", r"(?i)identified\s+ambiguities?|ambiguities\s+identified"),
                ],
            },
        },
    },
    # From skills/conv-synth.md — Five Actionable Blocks
    "conv-synth": {
        "label": "Conversation Synthesizer",
        "kinds": {
            "blocks": {
                "label": "Five Actionable Blocks",
                "required": [
                    ("Executive Summary", r"(?i)executive\s+summary"),
                    ("Key Initiatives & Deliverables", r"(?i)key\s+initiatives?"),
                    ("Operational & Budgetary Constraints", r"(?i)(operational|budgetary)\s+.{0,30}constraints?|constraints?"),
                    ("Secondary Considerations & Future Items", r"(?i)secondary\s+considerations?"),
                    ("Open Questions & Ambiguities", r"(?i)open\s+questions?"),
                ],
            },
        },
    },
    # Structured Account sections (rationalizations-from-gibberish template)
    "structured-account": {
        "label": "Structured Account",
        "kinds": {
            "account": {
                "label": "Structured Account sections",
                "required": [
                    ("Context", r"(?im)^\s*#+\s*context\s*$|\*\*context\*\*"),
                    ("Reasoning", r"(?im)^\s*#+\s*reasoning\s*$|\*\*reasoning\*\*"),
                    ("Constraints", r"(?im)^\s*#+\s*constraints\s*$|\*\*constraints\*\*"),
                    ("Trade-offs Accepted", r"(?i)trade-?offs?\s+accepted"),
                    ("Secondary Considerations", r"(?i)secondary\s+considerations?"),
                    ("Revisit Trigger", r"(?i)revisit\s+trigger"),
                ],
            },
        },
    },
    # From skills/doc-synth.md — Five Synthesis Blocks
    "doc-synth": {
        "label": "Document Synthesizer",
        "kinds": {
            "blocks": {
                "label": "Five Synthesis Blocks",
                "required": [
                    ("Core Subject & Context", r"(?i)core\s+subject"),
                    ("Key Assertions & Primary Points", r"(?i)key\s+assertions?"),
                    ("Constraints & Dependencies", r"(?i)constraints?\s*(?:[&and]*\s*dependencies?)?|dependencies?"),
                    ("Tangents & Secondary Insights", r"(?i)tangents?"),
                    ("Identified Ambiguities", r"(?i)identified\s+ambiguities?|ambiguities\s+identified"),
                ],
            },
        },
    },
    # From skills/clarification-gate.md Framework C — Hypothesis brief
    # (two output kinds, same 95% certainty rule as PRD Gate)
    "hypothesis-brief": {
        "label": "Clarification Gate (Hypothesis)",
        "kinds": {
            "inquiry": {
                "label": "Inquiry (clarifying questions)",
                "required": [
                    ("certainty statement", r"(?i)certainty.{0,80}below 95\s*%|I have identified"),
                    ("numbered question list", r"(?m)^\s*(?:1[\.\)]|-\s+\d+[\.\)])\s+\S"),
                ],
            },
            "brief": {
                "label": "Hypothesis brief",
                "required": [
                    ("Hypothesis Statement", r"(?i)hypothesis\s+statement|we\s+believe\s+that"),
                    ("Basis", r"(?i)\bBasis\b"),
                    ("Success Signal", r"(?i)success\s+signal"),
                    ("Failure Signal", r"(?i)failure\s+signal"),
                    ("Test Approach", r"(?i)test\s+approach"),
                    ("Assumptions", r"(?i)assumptions?"),
                ],
            },
        },
    },
    # From skills/ux-bridge.md — UX Hand-off Specification.
    #
    # UX Bridge is the one ITERATIVE skill: it interviews the PM one question
    # at a time until (validated fields / 11) >= 95%, and only then compiles
    # the spec. So its shape has two very different outputs, discriminated by
    # STRUCTURE rather than by a self-declared label:
    #   - "question": still interviewing. The human pastes their ANSWER back
    #     and the loop continues — so this kind is NOT terminal and must never
    #     be written into the lens file.
    #   - "spec": confidence reached 95% and all 11 sections were compiled.
    #     Terminal — written into the file with status ux-ready.
    #
    # The 11 section patterns deliberately require the NUMBERED headings from
    # the skill's output format. That is what distinguishes a real spec from a
    # document that merely discusses accessibility, and it is why the shape
    # check can be trusted to gate the write.
    "ux-handoff-spec": {
        "label": "UX Hand-off Specification",
        "kinds": {
            "question": {
                "label": "Clarifying question (interview in progress)",
                "required": [
                    ("a question", r"\?"),
                    ("why it is being asked", r"(?i)\bso that\b|\bto (?:ensure|clarify|confirm|let|define|specify)\b"),
                ],
            },
            "spec": {
                "label": "UX Hand-off Specification",
                "required": [
                    ("spec heading",              r"(?i)UX\s*[-–]?\s*Hand[-\s]?off\s*Specification"),
                    ("1. Problem Statement",      r"(?im)^#+\s*1\.\s*Problem\s+Statement"),
                    ("2. User Stories (INVEST)",  r"(?im)^#+\s*2\.\s*User\s+Stor"),
                    ("3. Acceptance Criteria",     r"(?im)^#+\s*3\.\s*Acceptance\s+Criter"),
                    ("4. User Scenarios and Flows", r"(?im)^#+\s*4\.\s*Key\s+User\s+Scenarios"),
                    ("5. Error States and Edge Cases", r"(?im)^#+\s*5\.\s*Error\s+States"),
                    ("6. Accessibility",          r"(?im)^#+\s*6\.\s*Accessibility"),
                    ("7. Dependencies and Assumptions", r"(?im)^#+\s*7\.\s*Dependencies\s+and\s+Assumptions"),
                    ("8. Open Questions",         r"(?im)^#+\s*8\.\s*Open\s+Questions"),
                    ("9. Users or Personas",      r"(?im)^#+\s*9\.\s*Users\s+or\s+Personas"),
                    ("10. Business Goals",        r"(?im)^#+\s*10\.\s*Business\s+Goals"),
                    ("11. Constraints",           r"(?im)^#+\s*11\.\s*Constraints"),
                ],
            },
        },
    },
}


# Precompile every verify pattern at import time. Python 3.11+ rejects
# inline global flags mid-expression (e.g. "(?im)…|(?i)…"), so a bad
# pattern must crash the server at startup — never on a user's request.
_VERIFY_PATTERNS = {}
for _sk, _shape in VERIFY_SHAPES.items():
    for _kk, _spec in _shape["kinds"].items():
        for _name, _pat in _spec["required"]:
            _VERIFY_PATTERNS[(_sk, _kk, _name)] = re.compile(_pat)


def verify_output(shape_key: str, content: str) -> dict:
    """Check pasted agent output against the declared output shape.

    Returns a verdict the chat UI renders: which kind matched, which
    structural markers are present/missing, and steering advice. No LLM —
    pure deterministic shape matching."""
    shape = VERIFY_SHAPES.get(shape_key)
    if shape is None:
        return {"ok": False, "error": f"unknown shape: {shape_key}"}
    if not (content or "").strip():
        return {"ok": False, "error": "content required"}

    best_kind, best_hits, best_checks = None, 0, []
    kinds = {}
    for kind_key, spec in shape["kinds"].items():
        checks = []
        for name, pattern in spec["required"]:
            compiled = _VERIFY_PATTERNS[(shape_key, kind_key, name)]
            checks.append({"name": name, "present": bool(compiled.search(content))})
        hits = sum(1 for c in checks if c["present"])
        kinds[kind_key] = {"label": spec["label"], "checks": checks, "hits": hits,
                           "total": len(checks)}
        if hits > best_hits or (hits == best_hits and best_kind is None):
            best_kind, best_hits, best_checks = kind_key, hits, checks

    total = len(best_checks)
    ratio = best_hits / total if total else 0
    if ratio >= 0.8:
        verdict = "match"          # shape is recognisably there
    elif ratio >= 0.4:
        verdict = "partial"        # close — surface what's missing, human decides
    else:
        verdict = "unrecognized"   # does not look like the expected output

    missing = [c["name"] for c in best_checks if not c["present"]]

    if verdict == "match":
        advice = f"Output matches the {shape['label']} contract ({best_hits}/{total} structural markers). Structure verified — content is yours to steer."
    elif verdict == "partial":
        advice = (f"Output partially matches the {shape['label']} contract "
                  f"({best_hits}/{total} markers). Missing: {'; '.join(missing)}. "
                  f"You can accept it anyway, or re-run the skill with a note about the missing sections.")
    else:
        advice = (f"This does not look like {shape['label']} output "
                  f"({best_hits}/{total} markers found). It may be the wrong skill's "
                  f"output, or free-form text. Accept it as context, or re-run.")

    return {
        "ok": True,
        "shape": shape_key,
        "verdict": verdict,
        "kind": best_kind,
        "kind_label": shape["kinds"][best_kind]["label"] if best_kind else None,
        "hits": best_hits,
        "total": total,
        "missing": missing,
        "advice": advice,
    }


# ── Crafting Methods (LCM provenance) ──────────────────────────────────────
# A Crafting Method is the complete conversation record of crafting ONE
# thought lens. Historical asset, not a living document: written once at
# the end of the crafting session, content immutable afterwards. Every
# lens carries pointer metadata to its method (frontmatter). Methods stay
# in the library forever — even after the lens they produced is emitted —
# because the use case is learning from the past as it happened, and
# rationalizing lens sprawl needs ALL of them in one place.
# Spec: lenscraft/06-crafting-methods.md

METHODS_DIR = DATA_ROOT / "knowledge" / "resources" / "crafting-methods"
METHOD_STATUS_FIELDS = ("Status", "Deprecation marker")


def safe_lens_slug(name: str) -> str | None:
    """Sanitise a lens name into a filesystem slug. None if unusable."""
    slug = re.sub(r"[^\w\-]", "-", (name or "").strip().lower()).strip("-")
    return slug[:60] or None


def write_crafting_method(body: dict) -> tuple[int, dict]:
    """Write a crafting method. Write-once: existing method → 409.

    Returns (http_code, response_dict)."""
    lens_name = (body.get("lens") or "").strip()
    if not lens_name:
        return 400, {"error": "lens name required"}
    conversation = body.get("conversation")
    if not conversation:
        return 400, {"error": "conversation record required"}
    if isinstance(conversation, list):
        conversation = "\n\n".join(
            f"**{m.get('role', 'voice')}:** {m.get('text', '')}"
            for m in conversation if isinstance(m, dict))
    conversation = str(conversation).strip()
    if not conversation:
        return 400, {"error": "conversation record required"}

    slug = safe_lens_slug(lens_name)
    if not slug:
        return 400, {"error": "lens name unusable as filename"}

    METHODS_DIR.mkdir(parents=True, exist_ok=True)
    method_path = METHODS_DIR / f"{slug}-method.md"
    rel_path = method_path.relative_to(DATA_ROOT).as_posix()
    if method_path.exists():
        return 409, {"error": "crafting method already exists — it is a historical asset, not a living document",
                     "path": rel_path}

    lens_path = (body.get("lens_path") or "").strip()
    date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    crafted_by = (body.get("crafted_by") or "unrecorded").strip()
    outcome = (body.get("outcome") or "").strip() or "<!-- what this lens does — the single-best result it produced -->"
    decisions = (body.get("decisions") or "").strip() or "<!-- key craft decisions and their rationale -->"

    lens_line = (f"**Lens:** [{lens_path}]({lens_path})" if lens_path
                 else f"**Lens:** {lens_name} (not yet shelved)")
    content = f"""# Crafting Method: {lens_name}

{lens_line}
**Crafted:** {date_str}
**Crafted by:** {crafted_by}
**Status:** active

---

## Outcome

{outcome}

## Conversation record

<!-- The complete conversation log of the crafting session, verbatim.
     Historical asset: this content is never edited. Deprecation and
     supersession are marked in the frontmatter, never here. -->

{conversation}

## Craft decisions

{decisions}
"""
    err = write_file(rel_path, content)
    if err:
        return 400, {"error": err}

    # Attach the pointer to the lens file itself, if it exists in the vault
    attached = False
    if lens_path:
        lens_content, lerr = read_file(lens_path)
        if lerr is None and "Crafting method" not in lens_content:
            pointer = f"**Crafting method:** [{rel_path}]({rel_path})"
            # Insert after the last frontmatter field, before the first ---
            lines = lens_content.splitlines()
            insert_at = None
            for i, line in enumerate(lines):
                if line.strip() == "---":
                    insert_at = i
                    break
            if insert_at is not None:
                lines.insert(insert_at, pointer)
                if not write_file(lens_path, "\n".join(lines) + "\n"):
                    attached = True

    return 200, {"ok": True, "path": rel_path, "pointer_attached": attached}


def list_crafting_methods() -> list:
    """Every method in the library, newest first, with its frontmatter."""
    if not METHODS_DIR.exists():
        return []
    methods = []
    for f in sorted(METHODS_DIR.glob("*.md")):
        if f.name == "README.md":
            continue
        meta = parse_frontmatter(f.read_text(encoding="utf-8"))
        methods.append({
            "name": f.stem.replace("-method", ""),
            "path": f.relative_to(DATA_ROOT).as_posix(),
            "lens": meta.get("lens", ""),
            "crafted": meta.get("crafted", ""),
            "status": meta.get("status", "active"),
        })
    methods.sort(key=lambda m: m["crafted"], reverse=True)
    return methods


def set_method_status(body: dict) -> tuple[int, dict]:
    """Mark a method superseded/deprecated (fork 5: 'we will not return
    here'). Content stays immutable — only the status fields change.

    T-02: this is also the lens-shelving path — when a LENS file is moved
    INTO `active` (from any other status), both test-light provenance refs
    must resolve, or the transition is rejected naming the missing ref(s).
    Exits from active, and transitions on crafting methods, are untouched:
    the rule gates entry into active, not exits, and retired artifacts may
    legitimately lack provenance."""
    rel = (body.get("path") or "").strip()
    status = (body.get("status") or "").strip().lower()
    if status not in ("active", "superseded", "deprecated"):
        return 400, {"error": "status must be active, superseded, or deprecated"}
    content, err = read_file(rel)
    if err:
        return 404, {"error": err}

    # T-02: gate the ENTRY into active for lens files. ref_verdict() — not
    # lens_evidence(): the standing-state exemption (drafts need no evidence)
    # must not blind the gate at the moment of entry.
    top = rel.split("/")[0]
    if status == "active" and top in provenance.LENS_FOLDERS:
        prior = parse_frontmatter(content).get("status", "draft").lower()
        if prior != "active":   # already active: not a transition, no gate
            verdict = provenance.ref_verdict(DATA_ROOT, rel)
            if not verdict["evidence"]:
                return 400, {
                    "error": "shelving to active requires both test-light "
                             "provenance refs to resolve: " + "; ".join(verdict["missing"]),
                    "missing": verdict["missing"],
                }

    lines = content.splitlines()
    for i, line in enumerate(lines):
        if line.startswith("**Status:**"):
            lines[i] = f"**Status:** {status}"
            break
    else:
        return 400, {"error": "method has no Status field"}
    marker = (body.get("marker") or "").strip()
    if status in ("superseded", "deprecated"):
        date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        marker_line = f"**Deprecation marker:** {date_str}" + (f" — {marker}" if marker else "")
        for i, line in enumerate(lines):
            if line.startswith("**Deprecation marker:**"):
                lines[i] = marker_line
                break
        else:
            # insert right after Status
            for i, line in enumerate(lines):
                if line.startswith("**Status:**"):
                    lines.insert(i + 1, marker_line)
                    break
    write_file(rel, "\n".join(lines) + "\n")
    return 200, {"ok": True, "path": rel, "status": status}


def _search_snippet(content: str, terms: list, width: int = 160) -> str:
    """Excerpt around the first term hit, whitespace-collapsed to one line."""
    lower = content.lower()
    best = -1
    for t in terms:
        i = lower.find(t)
        if i >= 0 and (best == -1 or i < best):
            best = i
    if best < 0:
        return ""
    # Prefer starting at the line containing the hit when it's close by
    nl = content.rfind("\n", 0, best)
    if nl >= 0 and best - nl <= 60:
        start = nl + 1
    else:
        start = max(0, best - 40)
    snippet = re.sub(r"\s+", " ", content[start:start + width]).strip()
    return ("…" if start > 0 else "") + snippet


def search_vault(q: str, scope: str | None = None, limit: int = 30) -> dict:
    """Deterministic full-text search over the vault (F5).

    Every term must appear somewhere in a file (AND semantics). Scoring:
    term in filename +8, in frontmatter head +4, +1 per content occurrence
    (capped at 5). Session sidecars and _templates are machinery, not
    light — never searchable. No LLM, no index: the vault is small enough
    to scan directly, which keeps it honest."""
    terms = [t for t in (q or "").lower().split() if t]
    if not terms:
        return {"query": q or "", "results": [], "count": 0}
    scopes = {s.strip() for s in scope.split(",") if s.strip()} if scope else None

    results = []
    for f in DATA_ROOT.rglob("*.md"):
        rel = f.relative_to(DATA_ROOT).as_posix()
        top = rel.split("/")[0]
        name = f.name
        if name.startswith("_"):
            continue
        if name.endswith(("-pause.md", "-chat.md")):
            continue
        if scopes and top not in scopes:
            continue
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        name_l, text_l = name.lower(), text.lower()
        head = "\n".join(text.splitlines()[:15]).lower()
        score, matched_all = 0, True
        for t in terms:
            hit = False
            if t in name_l:
                score += 8
                hit = True
            if t in head:
                score += 4
                hit = True
            cnt = text_l.count(t)
            if cnt:
                score += min(cnt, 5)
                hit = True
            if not hit:
                matched_all = False
                break
        if not matched_all:
            continue
        meta = parse_frontmatter(text)
        hit = {
            "name": name[:-3],
            "path": rel,
            "folder": top,
            "status": meta.get("status") or None,
            "score": score,
            "snippet": _search_snippet(text, terms),
        }
        # T-03: lens hits carry the chip data — the demand floor and the
        # verdict against the best claiming runner, from the SAME helpers
        # the library rows use (one comparison, one truth).
        if top in LENS_FOLDERS:
            hit["demand"] = _demand_of(meta)
            if hit["demand"]:
                _rn, _cap = _best_claimant(top)
                hit["runner"] = _rn
                hit["capability"] = _cap
                hit["match"] = _verdict(hit["demand"], _cap)
        results.append(hit)
    results.sort(key=lambda r: (-r["score"], r["path"]))
    return {"query": q, "results": results[:limit], "count": len(results)}


def classify_artifact(content: str, filename: str = "") -> dict:
    """Infer the artifact type from raw input (F10).

    Classification is lens work — asking the human to classify their own
    thought is the machine pushing its bookkeeping onto the user. Pure
    deterministic heuristics, every verdict carries its basis so the
    human can confirm or override at a glance. No LLM."""
    text = content or ""
    lower = text.lower()
    name = (filename or "").lower()
    ext = name.rsplit(".", 1)[-1] if "." in name else ""
    reasons = []
    score = {"unordered": 0, "formatted": 0, "code": 0,
             "dictation": 0, "media": 0, "application": 0}

    def bump(kind, pts, why):
        score[kind] += pts
        reasons.append(f"{kind} +{pts}: {why}")

    # ── Filename hints (strongest signal — the human already named it) ──
    if ext in ("mp3", "mp4", "wav", "mov", "avi", "png", "jpg", "jpeg",
               "gif", "webp", "svg", "m4a", "ogg"):
        bump("media", 10, f"media extension .{ext}")
    elif ext in ("ppt", "pptx", "xls", "xlsx", "pdf", "sketch", "fig", "ai"):
        bump("application", 10, f"application extension .{ext}")
    elif ext in ("js", "ts", "py", "go", "rb", "java", "css", "html",
                 "json", "yaml", "yml", "sh", "c", "cpp", "rs"):
        bump("code", 8, f"code extension .{ext}")
    elif ext in ("csv", "tsv"):
        bump("formatted", 8, f"tabular extension .{ext}")
    for hint in ("dictation", "transcript", "voice", "speech", "audio-log"):
        if hint in name:
            bump("dictation", 9, f"filename mentions '{hint}'")
            break

    # ── Content signals ─────────────────────────────────────────────────
    lines = [l for l in text.splitlines()]
    nonblank = [l for l in lines if l.strip()]
    n = len(nonblank)

    # Code markers
    code_markers = 0
    for l in nonblank[:60]:
        s = l.strip()
        if s.startswith(("#!", "//", "/*", "*", "import ", "from ", "def ",
                         "class ", "function ", "const ", "var ", "let ",
                         "package ", "#include", "<", "<?")):
            code_markers += 1
        if s.endswith(("{", "}", ";", ":", ")")) and ("=" in s or "(" in s):
            code_markers += 0.5
    if code_markers >= 4:
        bump("code", 4 + min(code_markers, 6), f"{code_markers:.0f} code-shaped lines")

    # CSV-ish: repeated delimited rows
    if n >= 3:
        comma_rows = sum(1 for l in nonblank[:40] if l.count(",") >= 2)
        tab_rows = sum(1 for l in nonblank[:40] if "\t" in l)
        if comma_rows / min(n, 40) >= 0.7 and comma_rows >= 3:
            bump("formatted", 8, f"{comma_rows} comma-delimited rows")
        elif tab_rows / min(n, 40) >= 0.7 and tab_rows >= 3:
            bump("formatted", 8, f"{tab_rows} tab-delimited rows")

    # Markdown-ish structure → formatted
    md_headers = sum(1 for l in nonblank[:40] if l.startswith("#"))
    md_bullets = sum(1 for l in nonblank[:40] if l[:2] in ("- ", "* ") or l[:3] in ("1. ", "2. "))
    if md_headers >= 2 or (md_headers >= 1 and md_bullets >= 2):
        bump("formatted", 6, f"{md_headers} headers, {md_bullets} list items")

    # Numbered/ordered lines → formatted
    numbered = sum(1 for l in nonblank[:40] if re.match(r"^\s*\d+[.)]\s", l))
    if numbered >= 3:
        bump("formatted", 5, f"{numbered} numbered lines")

    # Prose → unordered (or dictation if conversational). Works on the
    # whole text, not per line — a brain dump is often one long line.
    sentences = re.findall(r"[.!?]+(?:\s|$)", text)
    total_chars = len(text.strip())
    fillers = sum(lower.count(w) for w in
                  (" um,", " uh,", " you know,", " like,", " so yeah", " anyways"))
    if fillers >= 2:
        bump("dictation", 7, f"{fillers} spoken-fillers ('um', 'uh', …)")
    if n >= 2:
        avg_len = len(text) / n
        lowercase_starts = sum(1 for l in nonblank[:40]
                               if l[:1].isalpha() and l[:1].islower())
        if lowercase_starts / min(n, 40) >= 0.5 and avg_len > 60:
            bump("dictation", 5, "most lines start lowercase (spoken flow)")
    if len(sentences) >= 3 and total_chars >= 120 and md_headers == 0 and code_markers < 2:
        bump("unordered", 5, f"{len(sentences)} prose sentences, no structure")

    if not reasons:
        return {"type": "unordered", "confidence": "default",
                "basis": ["no strong signals — defaulting to unordered text"]}

    # Pick winner; ties break toward the least specific (unordered)
    order = ["unordered", "formatted", "code", "dictation", "media", "application"]
    best = max(order, key=lambda k: score[k])
    if score[best] == 0:
        best = "unordered"
    confidence = "high" if score[best] >= 8 else ("medium" if score[best] >= 4 else "low")
    # Only report reasons for the winning kind
    basis = [r for r in reasons if r.startswith(best)] or reasons[:2]
    return {"type": best, "confidence": confidence, "basis": basis}


# ── Request Handler ───────────────────────────────────────────────────────────

class PrismHandler(http.server.BaseHTTPRequestHandler):
    # HTTP/1.1 keeps connections alive — prevents Caddy's pool from using stale
    # HTTP/1.0 connections and causing ~2-minute timeout hangs on page load.
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"  {self.address_string()} {fmt % args}")

    # ── Same-origin enforcement ────────────────────────────────────────────
    # Prism is always served same-origin behind the front door (Caddy or
    # Apache), so it needs no CORS at all. The old wildcard
    # "Access-Control-Allow-Origin: *" meant any web page open in a browser
    # on this machine could POST to the API and write into the vault —
    # including the skill library, which is prompt text the user's own agent
    # later executes. Read access leaked the vault the same way.
    #
    # Browsers always send Origin; non-browser clients (curl, the e2e
    # harnesses) send none. So: a request with NO Origin is a local tool and
    # is allowed; a request with an Origin must match the host it was sent
    # to, which is exactly what same-origin means for a browser.
    # (SameSite-style CSRF protection, at the only layer that sees both
    # headers.)

    # A browser Origin is always scheme://host[:port]. Prism is a local app, so
    # the only origins it legitimately serves are loopback/local hosts.
    LOCAL_HOST_RE = re.compile(
        r"^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$", re.I)
    # Port-insensitive form, used ONLY to recognise loopback-ness on both sides.
    _local_bare = re.compile(
        r"^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$", re.I)

    def _local_hosts(self) -> set:
        """Every host the app legitimately answers on: the request's own
        Host, plus the Host/Origin the front door forwarded.

        Depending on the front door (ProxyPreserveHost On, or Caddy's
        default) the Host the backend sees is the front door's address; if
        that flag were ever turned off it becomes 127.0.0.1:8082 instead.
        Either way the page and the API live on the same local host, so
        accept a loopback Origin and require a non-loopback one to match
        Host exactly. That keeps the guard correct under both proxy
        configurations rather than silently breaking the app.
        """
        hosts = set()
        for value in (self.headers.get("Host"), self.headers.get("X-Forwarded-Host")):
            if value:
                hosts.add(value.strip().lower())
        return hosts

    def _origin_allowed(self) -> bool:
        origin = self.headers.get("Origin")
        if not origin:
            return True                      # not a browser — cannot be CSRF'd
        try:
            parsed = urlparse(origin)
        except ValueError:
            return False
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return False
        netloc = parsed.netloc.lower()

        hosts = self._local_hosts()
        if netloc in hosts:
            return True                      # exactly the host we were called on

        # Origin names a *different* local host than the request's Host. That
        # is only legitimate if BOTH sides are loopback/local — i.e. the page
        # and the API are the same machine reached by different names (page
        # at localhost:8080, proxy reached as 127.0.0.1:8082). The scheme must
        # be http, since Prism is local-only.
        #
        # The Host side matters as much as the Origin side: a request that
        # arrived addressed to a remote host must never be exempted by a
        # loopback Origin, or a spoofed X-Forwarded-Host could smuggle one
        # past the exact-match rule above.
        #
        # The PORT matters too, and this is the subtle one: origin is
        # scheme://host:port, so a page served from 127.0.0.1:8092 is a
        # DIFFERENT origin from the API on 127.0.0.1:8090 even though both are
        # loopback. Treating "loopback" as sufficient would let any other
        # local process — or any page another local app serves — write to the
        # vault. So the two sides may differ by NAME (localhost vs 127.0.0.1,
        # which is what a proxy hop looks like) but not by PORT. The port of
        # the Origin must equal the port of the Host it is being compared to.
        if parsed.scheme != "http" or not hosts:
            return False
        if not self.LOCAL_HOST_RE.match(netloc):
            return False
        if not all(self._local_bare.match(h.rsplit(":", 1)[0]
                                         if h.count(":") == 1 else h)
                   for h in hosts):
            return False
        origin_port = parsed.port or 80
        # Every Host we were reached on must agree with the Origin's port.
        for h in hosts:
            host_port = self._port_of(h)
            if host_port is not None and host_port != origin_port:
                return False
        return True

    @staticmethod
    def _port_of(netloc: str):
        """Port from a netloc, or None when it carries none."""
        try:
            return urlparse("//" + netloc).port
        except ValueError:
            return None

    def _drain_body(self):
        """Consume the request body so the connection stays usable.

        Without this, a rejected request leaves its body bytes in the socket;
        the next request on that keep-alive connection is then parsed starting
        mid-body and the server answers 400. (Symptom seen only with clients
        that reuse connections — Node's fetch — not with curl.)
        """
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            return
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 65536))
            if not chunk:
                break
            remaining -= len(chunk)

    def _reject_cross_origin(self) -> bool:
        """Guard every mutating method. Returns True if the request was
        rejected and the caller should stop."""
        if self._origin_allowed():
            return False
        self._drain_body()
        self.send_json(403, {
            "error": "Cross-origin request refused — Prism accepts same-origin only",
        })
        return True

    def send_json(self, code: int, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        # Echo the origin only when it is ours; never a wildcard. Without
        # this header a foreign page cannot read the response body either.
        origin = self.headers.get("Origin")
        if origin and self._origin_allowed():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, code: int, msg: str):
        self.send_json(code, {"error": msg})

    def do_OPTIONS(self):
        if self._reject_cross_origin():
            return
        self.send_response(200)
        origin = self.headers.get("Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_DELETE(self):
        if self._reject_cross_origin():
            return
        parsed = urlparse(self.path)
        path   = parsed.path.rstrip("/")
        qs     = parse_qs(parsed.query)

        if path == "/file":
            rel = unquote(qs.get("path", [""])[0])
            if not rel:
                return self.send_error_json(400, "path required")
            p = safe_path(rel)
            if p is None:
                return self.send_error_json(403, "Path not allowed")
            if not p.exists():
                return self.send_error_json(404, "File not found")
            # Safety: only allow deletion inside lens folders and ingestion
            allowed_roots = {"requirements", "hypotheses",
                             "rationalizations", "ingestion"}
            top = rel.split("/")[0]
            if top not in allowed_roots:
                return self.send_error_json(403, "Deletion not permitted for this folder")
            p.unlink()
            self.send_json(200, {"deleted": rel})
        else:
            self.send_error_json(404, "Not found")

    def handle_ingest_document(self, stage=True):
        """F21: extract text from an uploaded document.

        With stage=True the extracted text is filed as an artifact in
        ingestion/unprocessed/. With stage=False only the text comes back —
        that is the chat-attachment path, where reading a document must not
        quietly create a file in the vault as a side effect.

        The contract with the human matters more than the plumbing. When a
        document cannot be read, the response carries the extractor's own
        explanation — "it is a scan, paste the text in instead" — rather than
        a generic 400. A person who just dropped a scanned PDF needs to be
        told what to do next, not told the request was invalid.
        """
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except (TypeError, ValueError):
            return self.send_error_json(400, "Could not read the upload size.")

        if length <= 0:
            return self.send_error_json(400, "No file was sent.")
        if length > UPLOAD_MAX:
            return self.send_error_json(
                413,
                f"That file is {length // (1024 * 1024)} MB. Prism's limit is "
                f"{UPLOAD_MAX // (1024 * 1024)} MB — if it really is a document "
                "to refract, open it and paste the relevant text in instead."
            )

        raw = self.rfile.read(length)
        if len(raw) != length:
            return self.send_error_json(400, "The upload was cut short — try again.")

        try:
            filename = unquote(self.headers.get("X-File-Name", "") or "")
        except Exception:
            filename = ""
        if not filename:
            return self.send_error_json(
                400, "Prism could not tell what file that was — the name is missing."
            )

        # ---- extraction -------------------------------------------------
        try:
            text, extractor = extract_document(raw, filename)
        except UnsupportedDocument as exc:
            # 422: the request was well-formed, the document was not readable.
            # The distinction is worth keeping — 400 would tell the human the
            # upload was malformed, which is not true and not actionable.
            return self.send_error_json(422, str(exc))
        except MemoryError:
            return self.send_error_json(
                413, "That document was too large for Prism to open safely."
            )
        except Exception as exc:  # a parser bug must not read as a bad file
            return self.send_error_json(
                500,
                f"Prism hit an unexpected error reading that document ({type(exc).__name__}). "
                "The file was not staged.",
            )

        if not text.strip():
            return self.send_error_json(
                422,
                "Prism read that file but it contained no text. If it is a scan or "
                "an image document, Prism cannot read it — paste the text in instead.",
            )
        if len(text) > EXTRACT_MAX:
            return self.send_error_json(
                413,
                f"That document extracted to {len(text) // 1024} KB of text, over Prism's "
                f"{EXTRACT_MAX // 1024} KB limit. Prism did not stage it, because a "
                "truncated document that looks complete is worse than none. Paste the "
                "relevant section instead.",
            )

        result = {
            "ok": True,
            "extractor": extractor,
            "chars": len(text),
            "bytes": len(raw),
            "filename": filename,
            "text": text,
        }

        if not stage:
            # Extraction only — no vault write. The chat path wants the words,
            # not an artifact.
            return self.send_json(200, result)

        # ---- stage it ---------------------------------------------------
        title = filename.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
        if "." in title:
            title = title.rsplit(".", 1)[0]
        title = title.strip() or "untitled"

        artifact_type = self.headers.get("X-Artifact-Type", "").strip().lower()
        if artifact_type not in INGEST_TYPES:
            artifact_type = "application"      # an imported document
        is_private = (self.headers.get("X-Private", "") or "").lower() in ("1", "true", "yes")

        date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        safe_title = re.sub(r"[^\w\-]", "-", title.lower())[:40].strip("-")
        privacy_suffix = "-private" if is_private else ""
        stored_name = f"{date_str}-{safe_title}{privacy_suffix}.md"
        rel_path = f"ingestion/unprocessed/{stored_name}"

        source_note = (f"`{filename}` · extracted with the {extractor} reader · "
                       f"{len(raw):,} bytes in, {len(text):,} characters out")

        file_content = f"""# {title}

**Type:** {artifact_type}
**Date:** {date_str}
**Private:** {"yes" if is_private else "no"}
**Source document:** {source_note}
**Status:** unprocessed

---

{text}

---

## Observations
<!-- Direct quotes, factual claims -->

## Interpretations
<!-- Agent or PM framing of above -->

## Hypotheses
<!-- Testable beliefs surfaced -->
"""
        err = write_file(rel_path, file_content)
        if err:
            return self.send_error_json(400, err)

        self.send_json(200, {**result, "path": rel_path, "type": artifact_type})

    def handle_agent_invoke(self):
        """F22: send a prepared prompt to a configured agent integration.

        Every call is recorded in the vault before the request goes out, not
        after it returns. That ordering is deliberate: if the call hangs, is
        killed, or the server dies mid-flight, there is still a record that it
        was attempted — which is the fact you would want when reconciling a
        subscription bill.
        """
        body = self.read_body()
        if not body:
            return self.send_error_json(400, "Invalid JSON")
        rel = (body.get("agent") or "").strip()
        prompt = (body.get("prompt") or "").strip()
        if not rel:
            return self.send_error_json(400, "No agent integration named.")
        if not prompt:
            return self.send_error_json(400, "No prompt to send.")

        try:
            cfg = agentic.load_config(rel)
        except agentic.AgentConfigError as exc:
            return self.send_error_json(400, str(exc))

        # T-03: warn, never block. When the caller names the lens this call
        # serves, compare its demand floor against this runner's declared
        # capability. A mismatch is information, not a gate: the human asked
        # for the call, the call proceeds, and the warning travels with the
        # response AND the ledger entry so the record shows it was known.
        cap_warn = None
        lens_arg = (body.get("lens") or "").strip()
        if lens_arg:
            chk = capability_check(lens_arg)
            cap_warn = chk.get("warning")

        # Record the attempt BEFORE calling, so an interrupted call is still
        # visible in the ledger.
        date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        safe = re.sub(r"[^\w\-]", "-", cfg["name"].lower())[:40].strip("-") or "agent"
        log_rel = f"ingestion/agent-calls/{date_str}-{safe}-{int(time.time())}.md"
        started = datetime.now(timezone.utc).strftime("%H:%M:%S")
        write_file(log_rel, f"""# Agent call — {cfg['title']}

**Agent:** {cfg['name']}
**Started:** {started}
**Status:** in progress
{f'**Capability warning:** {cap_warn}' if cap_warn else ''}

---

{prompt}
""")

        try:
            result = agentic.invoke(cfg, prompt)
        except agentic.AgentConfigError as exc:
            # 502: Prism reached the endpoint and it refused or failed. The
            # message is the human's next action. A capability warning still
            # travels with the failure — it was known before the call went
            # out, and the ledger already says so.
            if cap_warn:
                return self.send_json(502, {"ok": False, "error": str(exc),
                                            "warning": cap_warn,
                                            "log_path": log_rel})
            return self.send_error_json(502, str(exc))

        # Close the ledger entry with what came back.
        try:
            with (DATA_ROOT / log_rel).open("a", encoding="utf-8") as fh:
                fh.write(
                    f"\n---\n\n**Status:** completed  \n"
                    f"**Elapsed:** {result['elapsed_ms']} ms  \n"
                    f"**Model:** {result['model'] or '—'}\n\n"
                    f"## Response\n\n{result['text']}\n"
                )
        except OSError:
            # The call succeeded and the ledger append is best-effort; losing
            # the transcript must not turn a good result into an error.
            pass

        self.send_json(200, {
            "ok": True,
            "text": result["text"],
            "model": result["model"],
            "elapsed_ms": result["elapsed_ms"],
            "request_id": result["request_id"],
            "usage": result["usage"],
            "log_path": log_rel,
            **({"warning": cap_warn} if cap_warn else {}),
        })

    def handle_interrogate(self):
        """Ask the agent what the human actually wants, BEFORE a lens is chosen.

        The counterpart to handle_adjudicate. That one runs after an artifact
        exists and can only say yes or no; this one runs first and shapes what
        gets built. A lens is a contract with every downstream agent that will
        read it, so a lens written from one paragraph with nobody asked is a
        guess — and the agent is the one who can see the gaps.

        Returns the agent's proposed shape, what it thinks the outcome is, and
        the questions it needs answered. An unconfigured agent is reported as
        UNAVAILABLE rather than approximated: substituting a deterministic guess
        here would recreate exactly the bug that /classify represents.
        """
        body = self.read_body()
        if body is None:
            return self.send_error_json(400, "Invalid JSON")
        raw = (body.get("raw") or body.get("content") or "").strip()
        if not raw:
            return self.send_error_json(400, "raw thought required")
        answers = body.get("answers") or []
        if not isinstance(answers, list):
            return self.send_error_json(400, "answers must be a list")
        lens_hint = (body.get("lens") or "").strip()

        try:
            result = interrogate.interrogate(raw, answers, lens_hint)
        except agentic.AgentConfigError as exc:
            result = {
                "ok": False, "asked": False, "verdict": "unavailable",
                "selection": {"selection": "none", "why": ""},
                "agent_error": str(exc), "questions": [],
            }
        except Exception as exc:            # never 500 a human's own typing
            result = {
                "ok": False, "asked": False, "verdict": "unavailable",
                "selection": {"selection": "none", "why": ""},
                "agent_error": f"unexpected error interrogating: {type(exc).__name__}",
                "questions": [],
            }

        # The answers travel with the reply so the client holds the exchange and
        # not just the last turn.
        result["answers"] = answers
        self.send_json(200, result)

    def handle_adjudicate(self):
        """F24: ask the AGENT whether a pasted artifact meets the bar.

        Returns both the agent's judgment and the structural floor, and is
        explicit about which one is which. The floor is demoted: it is
        context for the human, never an approval. The old design let a regex
        ratio decide, which meant a document full of "TBD" passed and a good
        one with unusual headings failed.
        """
        body = self.read_body()
        if not body:
            return self.send_error_json(400, "Invalid JSON")
        artifact = (body.get("artifact") or "").strip()
        lens = (body.get("lens") or "").strip()
        shape = (body.get("shape") or "").strip()
        if not artifact:
            return self.send_error_json(400, "No artifact to judge.")
        if not lens:
            return self.send_error_json(400, "No lens named.")

        thr = thresholds.get_threshold(lens)

        # The structural floor. Runs regardless, and is reported as a FLOOR.
        floor = None
        if shape:
            try:
                if shape not in VERIFY_SHAPES:
                    floor = {"error": f"unknown shape {shape!r}"}
                else:
                    floor = verify_output(shape, artifact)
            except Exception as exc:
                floor = {"error": f"structural check failed: {type(exc).__name__}"}

        # The judgment. Absent an integration, this is honestly absent — and
        # the response says so rather than substituting the floor for it.
        judgment = None
        agent_error = None
        # Why THIS agent judged this lens, so the human can see the choice
        # instead of inferring it. F26 writes the judge into every artifact, so
        # an arbitrary judge became legible — this makes it correctable.
        selection = {"selection": "none", "why": "no judgment was attempted"}
        try:
            cfg, selection = adjudicate.select_config(lens)
            if cfg is None:
                agent_error = (
                    f"{selection['why']} Nothing was judged. The structural "
                    "check below is a floor only — it cannot approve an "
                    "artifact."
                )
            else:
                judgment = adjudicate.judge(artifact, lens, cfg)
        except agentic.AgentConfigError as exc:
            agent_error = str(exc)
        except Exception as exc:
            agent_error = f"unexpected error judging: {type(exc).__name__}"

        # Two different absences, and conflating them would be a lie in one
        # direction or the other. `judgment is None` means Prism could not ask
        # anyone — no integration, service down, bad key. A judgment whose
        # verdict is UNCERTAIN means the agent WAS asked and said it cannot
        # tell. The first is a gap in setup; the second is an opinion.
        if judgment is None:
            verdict = adjudicate.UNJUDGED
        else:
            verdict = judgment["verdict"]

        self.send_json(200, {
            "ok": True,
            "lens": lens,
            "threshold": thr,
            "verdict": verdict,
            "asked": judgment is not None,
            "judgment": judgment,
            "agent_error": agent_error,
            "selection": selection,
            "floor": floor,
            "record": (adjudicate.format_for_record(judgment, selection)
                       if judgment else None),
        })

    def read_body(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length)
            return json.loads(raw)
        except Exception:
            return None

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")
        qs = parse_qs(parsed.query)

        if path == "/status":
            # REL-06: the liveness route scripts/start.sh's readiness probe
            # has always pointed at (curl -sf :8082/status) — the Prism
            # backend never had it, so the probe could NEVER succeed and
            # start.sh always fell through to "did not become ready". This
            # makes the probe honest: a trivial 200 whenever the process is
            # alive. Mirrors the healthcheck backend's /status shape, via
            # send_json like every other route (F9: no duplicated response
            # plumbing). No vault reads, no heavy work — it must answer fast.
            self.send_json(200, {
                "ok": True,
                "service": "prism",
                "uptime_seconds": int(time.monotonic() - _PRISM_START),
            })

        elif path == "/thresholds":
            # F23: per-lens confidence thresholds, and the default for a lens
            # that has never been configured. Read-only — the file is edited
            # in the vault, so there is exactly one source of truth.
            self.send_json(200, {
                "ok": True,
                "default": thresholds.DEFAULT_THRESHOLD,
                "min": thresholds.MIN_THRESHOLD,
                "max": thresholds.MAX_THRESHOLD,
                "path": thresholds.THRESHOLD_PATH,
                "thresholds": thresholds.load_thresholds(),
            })

        elif path == "/threshold-block":
            # The exact text that goes into a prompt for one lens. Built here
            # so the string exists in exactly one place: restating it in
            # app.js is how the F9 drift happened, and a threshold that exists
            # in two copies is a threshold that will disagree with itself.
            lens = (qs.get("lens", [""])[0] or "").strip()
            self.send_json(200, {
                "ok": True,
                "lens": lens,
                "threshold": thresholds.get_threshold(lens),
                "block": thresholds.threshold_block(lens),
                "line": thresholds.threshold_line(lens),
            })

        elif path == "/agent-configs":
            # F22: which agent integrations exist, and which are callable now.
            # `has_key` reports whether the named env var is set WITHOUT ever
            # returning its value — the key itself never leaves the server.
            self.send_json(200, {"ok": True, "agents": agentic.list_configs()})

        elif path == "/capability":
            # T-03: the lens demand floor vs the configured runner's declared
            # capability. Read-only; the one comparison lives in
            # capability_check() so every surface renders the same verdict.
            lens = (qs.get("lens", [""])[0] or "").strip()
            if not lens:
                return self.send_error_json(400, "lens required")
            rel = (qs.get("path", [""])[0] or "").strip() or None
            self.send_json(200, capability_check(lens, rel))

        elif path == "/ledger":
            # T-05: the emissions ledger — READ-ONLY over emissions/,
            # decisions/ and archive/. GET-only by construction: the handler
            # never writes (the suite asserts the three dirs are untouched).
            self.send_json(200, {"ok": True, "entries": build_ledger()})

        elif path == "/provenance":
            # T-02: the test-light evidence verdict for one lens file, from
            # the SAME resolver the chips and the transition gate render
            # from (F9). The backfill pass queries this route, so the pass
            # and the product can never disagree about what counts.
            rel = (qs.get("path", [""])[0] or "").strip()
            if not rel:
                return self.send_error_json(400, "path required")
            self.send_json(200, provenance.lens_evidence(DATA_ROOT, rel))

        elif path == "/tree":
            self.send_json(200, build_tree(DATA_ROOT, DATA_ROOT))

        elif path == "/file":
            rel = unquote(qs.get("path", [""])[0])
            if not rel:
                return self.send_error_json(400, "path required")
            content, err = read_file(rel)
            if err:
                return self.send_error_json(404, err)
            self.send_json(200, {"path": rel, "content": content})

        elif path == "/list":
            # List files in a folder (non-recursive)
            rel = unquote(qs.get("path", [""])[0])
            p = safe_path(rel) if rel else DATA_ROOT
            if p is None or not p.is_dir():
                return self.send_error_json(404, "Folder not found")
            files = [
                {"name": f.name,
                 "path": str(f.relative_to(DATA_ROOT)).replace("\\", "/"),
                 "type": "dir" if f.is_dir() else "file",
                 # F29: modification time, so a client can order a list by when
                 # a thing actually arrived. Filenames carry a date but no
                 # time and a random id, so two files created on the same day
                 # had NO defined order — "newest first" silently degraded to
                 # "highest random id". The fact belongs here, where it is
                 # known, rather than being guessed in the browser. Only for
                 # files: a directory's mtime means something else entirely.
                 **({} if f.is_dir() else {"modified": int(f.stat().st_mtime)})}
                for f in sorted(p.iterdir(), key=lambda e: (e.is_file(), e.name.lower()))
                if f.is_dir() or f.suffix == ".md"
            ]
            self.send_json(200, files)

        elif path == "/lenses":
            self.send_json(200, list_lenses())

        elif path == "/search":
            q = qs.get("q", [""])[0].strip()
            scope = qs.get("scope", [None])[0]
            self.send_json(200, search_vault(q, scope))

        elif path == "/methods":
            self.send_json(200, {"methods": list_crafting_methods()})

        elif path == "/method":
            rel = unquote(qs.get("path", [""])[0])
            if not rel:
                return self.send_error_json(400, "path required")
            content, err = read_file(rel)
            if err:
                return self.send_error_json(404, err)
            self.send_json(200, {"path": rel, "content": content})

        elif path == "/workflows":
            wf_dir = DATA_ROOT / "workflows"
            result = []
            if wf_dir.exists():
                for entry in sorted(wf_dir.iterdir()):
                    if not entry.is_dir():
                        continue
                    readme = entry / "README.md"
                    meta   = {}
                    if readme.exists():
                        meta = parse_frontmatter(readme.read_text(encoding="utf-8"))
                    result.append({
                        "id":          entry.name,
                        "name":        meta.get("name",        entry.name.replace("-", " ").title()),
                        "description": meta.get("description", ""),
                        "for_lenses":  meta.get("for_lenses",  "all"),
                    })
            self.send_json(200, result)

        else:
            self.send_error_json(404, "Not found")

    def _generate_requirements(self, body):
        # R-02: the generation implementation, moved VERBATIM from the retired
        # /requirements/from-genesis route. Lens identity is a field on
        # /lenses/from-seed now — the route shape no longer bakes it in.
        # R-02: the dispatcher (/lenses/from-seed) has already read the body
        # and validated lens + seed; title and artifact_path are guaranteed.
        title         = (body.get("title") or "").strip()
        artifact_path = (body.get("artifact_path") or "").strip()
        # T-01: the outcome delta — "what must now be possible downstream
        # that isn't today?". The Desk requires it before lens commitment;
        # the API persists it when given (other callers may create lenses
        # without one — the desk is where the requirement lives). It is
        # the Checkpoint-A ratification object and the measurable at
        # test-light time (lenscraft/01-grind-loop.md).
        # XW-03: outcome_delta is OPTIONAL — exactly one release window
        # (v1.1.0), then deleted (the retirement issue mirrors #49). Prism's
        # own synthesis ALWAYS provides the derived delta; a programmatic
        # caller omitting it gets the honest fallback below — the seed's own
        # opening line — so a record is never blank-by-accident (F17).
        outcome_delta = (body.get("outcome_delta") or "").strip()
        # O-03: the desk gate (delta + interrogation) has exactly one
        # bypass — the "I'm sure — pick for me" override. A lens opened
        # through it carries the honest mark, logged here.
        unratified    = bool(body.get("unratified"))
        unratified_fm = ('**Ratification:** unratified — the desk gate (outcome delta + '
                         'interrogation) was bypassed by override.\n') if unratified else ""
        # XW-05: a lens created through this route IS the create disposition
        # — a fact the endpoint knows, not a judgment it defers. The record
        # rides the head, beside the envelope: every completed contract names
        # its lens disposition (create | lend).
        disposition_fm = "**Disposition:** create\n"

        artifact_content, err = read_file(artifact_path)
        if err:
            return self.send_error_json(404, err)
        # XW-03: omitted parameter -> the synthesis-derived fallback (F17:
        # never blank-by-accident; the derivation is the seed's own words,
        # never an invented judgment).
        if not outcome_delta:
            outcome_delta = _derive_seed_delta(artifact_content)
        delta_fm      = f"**Outcome delta:** {outcome_delta}\n" if outcome_delta else ""

        meta          = parse_frontmatter(artifact_content)
        artifact_type = meta.get("type", "unknown").lower()

        SUPPORTED = {"formatted", "unordered", "dictation"}
        TYPE_LABELS = {
            "formatted":   "Formatted or Ordered Text",
            "unordered":   "Unordered Text",
            "dictation":   "Dictation",
            "media":       "Media",
            "application": "Application Specific",
            "code":        "Code",
        }

        if artifact_type not in SUPPORTED:
            label = TYPE_LABELS.get(artifact_type, artifact_type.title())
            return self.send_json(200, {
                "ok": False,
                "unsupported": True,
                "artifact_type": label,
                "message": f"Requirement from {label} not yet available"
            })

        # Extract the raw body — content after the second "---" divider
        lines = artifact_content.splitlines()
        dash_count, genesis_start = 0, 0
        for i, line in enumerate(lines):
            if line.strip() == "---":
                dash_count += 1
                if dash_count == 2:
                    genesis_start = i + 1
                    break
        genesis_body = "\n".join(lines[genesis_start:]).strip()
        # Strip the trailing annotation sections (Observations etc.)
        for marker in ["## Observations", "## Interpretations", "## Hypotheses", "## Assumptions"]:
            if marker in genesis_body:
                genesis_body = genesis_body[:genesis_body.index(marker)].strip()

        date_str   = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        safe_title = re.sub(r"[^\w\-]", "-", title.lower())[:40].strip("-")
        req_path   = f"requirements/{date_str}-{safe_title}.md"

        type_note = {
            "formatted": "Formatted / ordered text",
            "unordered": "Unordered text",
            "dictation": "Dictation → unordered text",
        }[artifact_type]

        req_content = f"""# {title}

**Status:** draft
**Priority:** must
**Created:** {date_str}
**Last updated:** {date_str}
**Source:** [{artifact_path}]({artifact_path})
{delta_fm}{unratified_fm}{disposition_fm}
---

## Genesis

> **Origin:** `{artifact_path}`
> **Artifact type:** {type_note}

{genesis_body}

---

## Problem Statement

<!-- Distill the Genesis above into one clear sentence. -->

---

## User Stories

<!-- As a [persona], I want to [action], so that [outcome]. -->

-

---

## Acceptance Criteria

<!-- Gherkin format: Given / When / Then -->

```
Given
When
Then
```

---

## Dependencies & Assumptions

| Item | Type | Notes |
|---|---|---|
| | dependency | |

---

## Open Questions

<!-- Blockers that must be resolved before this can be approved. -->

-
"""
        write_err = write_file(req_path, req_content)
        if write_err:
            return self.send_error_json(400, write_err)

        self.send_json(200, {
            "ok": True,
            "path": req_path,
            "artifact_type": artifact_type
        })


    def _generate_hypothesis_or_rationalization(self, lens, body):
        # R-02: the generation implementation, moved VERBATIM from the retired
        # /hypotheses/from-epiphany and /rationalizations/from-gibberish routes
        # (they shared one body; the lens is a parameter now, not a route).
        # R-02: the dispatcher (/lenses/from-seed) has already read the body
        # and validated lens + seed; title and artifact_path are guaranteed.
        title         = (body.get("title") or "").strip()
        artifact_path = (body.get("artifact_path") or "").strip()
        # T-01: see /requirements/from-genesis — the outcome delta is the
        # Checkpoint-A ratification object and the test-light measurable.
        # O-03: the override is the only bypass past the desk gate; a lens
        # opened through it carries the honest unratified mark.
        # XW-03: outcome_delta is OPTIONAL — exactly one release window
        # (v1.1.0), then deleted (the retirement issue mirrors #49). Prism's
        # own synthesis ALWAYS provides the derived delta; a programmatic
        # caller omitting it gets the honest fallback below — the seed's own
        # opening line — so a record is never blank-by-accident (F17).
        outcome_delta = (body.get("outcome_delta") or "").strip()
        unratified    = bool(body.get("unratified"))
        unratified_fm = ('**Ratification:** unratified — the desk gate (outcome delta + '
                         'interrogation) was bypassed by override.\n') if unratified else ""
        # XW-05: a lens created through this route IS the create disposition
        # — a fact the endpoint knows, not a judgment it defers. The record
        # rides the head, beside the envelope: every completed contract names
        # its lens disposition (create | lend).
        disposition_fm = "**Disposition:** create\n"

        artifact_content, err = read_file(artifact_path)
        if err:
            return self.send_error_json(404, err)
        # XW-03: omitted parameter -> the synthesis-derived fallback (F17:
        # never blank-by-accident; the derivation is the seed's own words,
        # never an invented judgment).
        if not outcome_delta:
            outcome_delta = _derive_seed_delta(artifact_content)
        delta_fm      = f"**Outcome delta:** {outcome_delta}\n" if outcome_delta else ""

        meta          = parse_frontmatter(artifact_content)
        artifact_type = meta.get("type", "unknown").lower()

        SUPPORTED = {"formatted", "unordered", "dictation"}
        TYPE_LABELS = {
            "formatted":   "Formatted or Ordered Text",
            "unordered":   "Unordered Text",
            "dictation":   "Dictation",
            "media":       "Media",
            "application": "Application Specific",
            "code":        "Code",
        }
        TYPE_NOTE = {
            "formatted": "Formatted / ordered text",
            "unordered": "Unordered text",
            "dictation": "Dictation → unordered text",
        }

        if artifact_type not in SUPPORTED:
            label    = TYPE_LABELS.get(artifact_type, artifact_type.title())
            noun = {"hypotheses": "Hypothesis",
                    "rationalizations": "Rationalization"}[lens]
            return self.send_json(200, {
                "ok": False,
                "unsupported": True,
                "artifact_type": label,
                "message": f"{noun} from {label} not yet available"
            })

        # Extract raw body — content after the second "---" divider
        lines = artifact_content.splitlines()
        dash_count, seed_start = 0, 0
        for i, line in enumerate(lines):
            if line.strip() == "---":
                dash_count += 1
                if dash_count == 2:
                    seed_start = i + 1
                    break
        seed_body = "\n".join(lines[seed_start:]).strip()
        for marker in ["## Observations", "## Interpretations", "## Hypotheses", "## Assumptions"]:
            if marker in seed_body:
                seed_body = seed_body[:seed_body.index(marker)].strip()

        date_str   = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        safe_title = re.sub(r"[^\w\-]", "-", title.lower())[:40].strip("-")
        type_note  = TYPE_NOTE[artifact_type]

        if lens == "hypotheses":
            out_path = f"hypotheses/{date_str}-{safe_title}.md"
            file_content = f"""# Hypothesis: {title}

**Status:** candidate
**Confidence:** 0.0
**Created:** {date_str}
**Last updated:** {date_str}
**Source:** [{artifact_path}]({artifact_path})
{delta_fm}{unratified_fm}{disposition_fm}
---

## Epiphany

> **Origin:** `{artifact_path}`
> **Artifact type:** {type_note}

{seed_body}

---

## The Belief

> In one sentence: what do we believe is true?

---

## Risk Areas

### Value
**Evidence for:**
**Evidence against:**
**Open questions:**

### Usability
**Evidence for:**
**Evidence against:**
**Open questions:**

### Feasibility
**Evidence for:**
**Evidence against:**
**Open questions:**

### Viability
**Evidence for:**
**Evidence against:**
**Open questions:**

---

## What Would Promote This

## What Would Demote This

## Evidence Log

| Date | Type | Summary | Provenance |
|---|---|---|---|
| | observation | | |
"""

        else:  # rationalizations
            out_path = f"rationalizations/{date_str}-{safe_title}.md"
            file_content = f"""# {title}

**Status:** draft
**Type:** {artifact_type}
**Created:** {date_str}
**Last updated:** {date_str}
**Source:** [{artifact_path}]({artifact_path})
{delta_fm}{unratified_fm}{disposition_fm}
---

## Gibberish

> **Origin:** `{artifact_path}`
> **Artifact type:** {type_note}

{seed_body}

---

## Context

<!-- What situation or constraint led to this decision or stance? -->

---

## Reasoning

<!-- The structured argument: why this made sense given what was known. -->

---

## Trade-offs Accepted

<!-- What was consciously given up or deferred? -->

---

## Constraints

<!-- Hard limits — technical, legal, org, or resource — that shaped this decision. -->

---

## Secondary Considerations

<!-- Adjacent factors, known risks, or open questions that did not block the decision but are worth tracking. -->

---

## Revisit Trigger

<!-- Under what conditions should this rationalization be challenged? -->
"""

        write_err = write_file(out_path, file_content)
        if write_err:
            return self.send_error_json(400, write_err)

        self.send_json(200, {
            "ok": True,
            "path": out_path,
            "artifact_type": artifact_type
        })


    def do_POST(self):
        if self._reject_cross_origin():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")

        if path == "/file":
            body = self.read_body()
            if not body or "path" not in body or "content" not in body:
                return self.send_error_json(400, "path and content required")
            err = write_file(body["path"], body["content"])
            if err:
                return self.send_error_json(400, err)
            self.send_json(200, {"ok": True, "path": body["path"]})

        elif path == "/ingest-document":
            # F21: external document ingest. The browser sends the raw bytes
            # and this server extracts the text, so the extraction logic lives
            # in exactly one place and the client stays a thin uploader.
            self.handle_ingest_document(stage=True)

        elif path == "/extract-document":
            # F21: extraction WITHOUT staging. The chat attachment path needs
            # the text to show the agent, but it must not drop a file in the
            # vault as a side effect of someone attaching a document to a
            # message — that would create artifacts nobody asked for. Reading
            # a document and filing it are two different acts.
            self.handle_ingest_document(stage=False)

        elif path == "/ingest":
            body = self.read_body()
            if not body:
                return self.send_error_json(400, "Invalid JSON")
            artifact_type = body.get("type", "formatted").lower()
            if artifact_type not in INGEST_TYPES:
                artifact_type = "formatted"
            title = body.get("title", "untitled").strip()
            content = body.get("content", "").strip()
            is_private = bool(body.get("is_private", False))

            if not content:
                return self.send_error_json(400, "content required")

            date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            safe_title = re.sub(r"[^\w\-]", "-", title.lower())[:40].strip("-")
            privacy_suffix = "-private" if is_private else ""
            filename = f"{date_str}-{safe_title}{privacy_suffix}.md"

            # All ingests land in unprocessed/ first (gitignored — local queue)
            rel_path = f"ingestion/unprocessed/{filename}"

            # Build provenance header
            file_content = f"""# {title}

**Type:** {artifact_type}
**Date:** {date_str}
**Private:** {"yes" if is_private else "no"}
**Provenance:** [source/{artifact_type}s/{filename}]
**Status:** unprocessed

---

{content}

---

## Observations
<!-- Direct quotes, factual claims -->

## Interpretations
<!-- Agent or PM framing of above -->

## Hypotheses
<!-- Testable beliefs surfaced -->

## Assumptions
<!-- Implicit claims worth flagging -->
"""
            err = write_file(rel_path, file_content)
            if err:
                return self.send_error_json(400, err)

            # Immutable source copy — skipped for private files
            source_rel = None
            if not is_private:
                source_rel = f"source/{artifact_type}s/{filename}"
                write_file(source_rel, f"# SOURCE (immutable)\n\n{content}\n")

            self.send_json(200, {
                "ok": True,
                "path": rel_path,
                "source": source_rel,
                "private": is_private
            })

        elif path == "/lenses/from-seed":
            # R-02: the ONE lens-generation route. {lens, seed} — the lens is
            # a FIELD, not a route shape. The lens-welded routes below are
            # retired (410 with a pointer) for one release window, then delete.
            body = self.read_body()
            if not body:
                return self.send_error_json(400, "Invalid JSON")
            lens = (body.get("lens") or "").strip().lower()
            if lens not in ("requirements", "hypotheses", "rationalizations"):
                return self.send_error_json(400,
                    "lens must be one of: requirements, hypotheses, rationalizations")
            seed = (body.get("seed") or "").strip()
            if not seed:
                return self.send_error_json(400,
                    "seed required — the path of the ingested seed artifact")
            if not (body.get("title") or "").strip():
                # {lens, seed} is the whole contract: derive the title from the
                # seed document's H1, else its filename stem.
                seed_content, seed_err = read_file(seed)
                if seed_err:
                    return self.send_error_json(404, seed_err)
                m = re.search(r"^#\s+(.+)$", seed_content, re.M)
                body["title"] = (m.group(1).strip() if m
                                 else seed.rsplit("/", 1)[-1][:-3])
            body["artifact_path"] = seed
            if lens == "requirements":
                return self._generate_requirements(body)
            return self._generate_hypothesis_or_rationalization(lens, body)

        elif path in ("/requirements/from-genesis",
                      "/hypotheses/from-epiphany",
                      "/rationalizations/from-gibberish"):
            # R-02: RETIRED for one release window — 410 with a pointer to the
            # generic route, then delete. Lens identity no longer bakes into
            # the route shape (chrome disease in API form).
            # The body is CONSUMED before answering: this server speaks
            # HTTP/1.1 and proxies pool connections, so an unread request
            # body would desynchronise the next request on that connection
            # (its bytes would land on the next request line).
            try:
                _len = int(self.headers.get("Content-Length", 0))
                if _len > 0:
                    self.rfile.read(_len)
            except (ValueError, OSError):
                pass
            return self.send_json(410, {
                "ok": False,
                "gone": True,
                "retired": True,
                "message": ("POST " + path + " is retired — lens identity no "
                            "longer bakes into the route shape. Use "
                            "POST /lenses/from-seed with {\"lens\": \""
                            + path.strip("/").split("/")[0] + "\", \"seed\": \"<ingested "
                            "artifact path>\"} instead."),
            })

        elif path == "/adjudicate":
            # F24: ask the configured agent whether a pasted artifact meets
            # this lens's clarity bar, and record the answer.
            self.handle_adjudicate()

        elif path == "/interrogate":
            # F31: the agent asks the human what they actually want, BEFORE a
            # lens is chosen. The other half of the agent's job in Prism.
            self.handle_interrogate()

        elif path == "/verify":
            body = self.read_body()
            if not body or not (body.get("content") or "").strip():
                return self.send_error_json(400, "content required")
            shape_key = (body.get("shape") or "").strip()
            if shape_key not in VERIFY_SHAPES:
                return self.send_error_json(400, f"shape must be one of: {', '.join(sorted(VERIFY_SHAPES))}")
            self.send_json(200, verify_output(shape_key, body["content"]))

        elif path == "/classify":
            # F10: infer the artifact type from raw input. Deterministic
            # heuristics — classification is lens work, not the human's.
            # R-03: advisory XHR only (machine-to-machine), never behind a
            # human-facing control — the boundary is asserted by
            # scripts/e2e-verify-r3.js.
            body = self.read_body()
            if body is None:
                return self.send_error_json(400, "Invalid JSON")
            content = body.get("content", "") or ""
            filename = body.get("filename", "") or ""
            self.send_json(200, classify_artifact(content, filename))

        elif path == "/method":
            # LCM provenance: write the crafting method at the end of a
            # crafting session. Write-once — historical asset (fork 3).
            body = self.read_body()
            if body is None:
                return self.send_error_json(400, "Invalid JSON")
            code, resp = write_crafting_method(body)
            self.send_json(code, resp)

        elif path == "/method/status":
            # Fork 5: supersession/deprecation markers ("we will not
            # return here"). Content stays immutable.
            body = self.read_body()
            if body is None:
                return self.send_error_json(400, "Invalid JSON")
            code, resp = set_method_status(body)
            self.send_json(code, resp)

        elif path == "/agent-configs":
            # F22: which agent integrations exist, and which are callable now.
            # `has_key` reports whether the named env var is set WITHOUT ever
            # returning its value.
            self.send_json(200, {"ok": True, "agents": agentic.list_configs()})

        elif path == "/agent-invoke":
            self.handle_agent_invoke()

        elif path == "/prompt":
            # File a prepared prompt into vault/prompts/ (delivery channel 2:
            # filesystem handoff). See lenscraft/05-delivery-channels.md and
            # prism/vault/prompts/README.md.
            body = self.read_body()
            if not body or not (body.get("prompt") or "").strip():
                return self.send_error_json(400, "prompt required")

            prompt   = body["prompt"].strip()
            lens     = (body.get("lens") or "").strip()
            step     = (body.get("step") or "").strip()
            title    = (body.get("title") or "prompt").strip()

            date_str   = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            safe_title = re.sub(r"[^\w\-]", "-", title.lower())[:40].strip("-") or "prompt"
            filename   = f"{date_str}-{safe_title}.md"
            rel_path   = f"prompts/{filename}"
            # Never overwrite — append a counter if the name is taken
            n = 1
            while (DATA_ROOT / rel_path).exists():
                rel_path = f"prompts/{date_str}-{safe_title}-{n}.md"
                n += 1

            prompt_content = f"""**Lens:** {lens or "—"}
**Step:** {step or "—"}
**Status:** prepared
**Prepared:** {date_str}

---

{prompt}
"""
            err = write_file(rel_path, prompt_content)
            if err:
                return self.send_error_json(400, err)
            self.send_json(200, {"ok": True, "path": rel_path})

        elif path == "/emit":
            body = self.read_body()
            if not body:
                return self.send_error_json(400, "Invalid JSON")

            lens      = body.get("lens", "").strip()
            lens_path = body.get("path", "").strip()

            VALID_LENSES = {"hypotheses", "requirements", "rationalizations"}
            if lens not in VALID_LENSES:
                return self.send_error_json(400, f"lens must be one of: {', '.join(sorted(VALID_LENSES))}")
            if not lens_path:
                return self.send_error_json(400, "path required")

            content, err = read_file(lens_path)
            if err:
                return self.send_error_json(404, err)

            # Derive emission folder name from the lens filename (strip folder prefix)
            filename   = Path(lens_path).stem          # e.g. "2026-05-23-allow-pdf-export"
            date_str   = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            # Use the filename as-is if it starts with a date, otherwise prepend today
            if re.match(r"\d{4}-\d{2}-\d{2}", filename):
                emission_name = filename
            else:
                emission_name = f"{date_str}-{filename}"

            emission_dir = f"archive/{lens}/{emission_name}"
            dest_lens    = f"{emission_dir}/{Path(lens_path).name}"

            # Move lens file → archive
            move_err = move_file(lens_path, dest_lens)
            if move_err:
                return self.send_error_json(400, move_err)

            moved = [dest_lens]

            # XW-07: the envelope — written at CREATION, into the emission
            # record itself. The contract ref is the lens document's stable
            # stem (its EXISTING identity — not a new invented id scheme);
            # it survives the move into the archive, so any future format
            # renders from the retained contract (retro-renderability). The
            # format is the registry's one member — a fact named on disk,
            # not a choice offered to anyone.
            contract_ref = Path(lens_path).stem
            dest_abs = safe_path(dest_lens)
            if dest_abs is not None:
                try:
                    rec = dest_abs.read_text(encoding="utf-8")
                    lines = rec.splitlines()
                    # Into the head block — before the first '---' divider,
                    # where every other head field lives (parse_frontmatter
                    # and the ledger read exactly there).
                    idx = next((i for i, l in enumerate(lines)
                                if l.strip() == "---"), len(lines))
                    lines[idx:idx] = ["**Format:** markdown",
                                      f"**Contract ref:** {contract_ref}"]
                    dest_abs.write_text("\n".join(lines) + "\n", encoding="utf-8")
                except OSError:
                    pass   # the envelope is additive; never fail the emit over it

            # Session sidecars travel with the lens into the emission so no
            # ghost paused-session entries survive an emit (F3).
            lens_abs = safe_path(lens_path)
            if lens_abs is not None:
                for suffix in ("-pause.md", "-chat.md", "-session.json"):
                    sidecar = lens_abs.with_name(lens_abs.stem + suffix)
                    if sidecar.exists():
                        rel_sidecar = f"{Path(lens_path).parent}/{sidecar.name}"
                        dest_sidecar = f"{emission_dir}/{sidecar.name}"
                        if not move_file(rel_sidecar, dest_sidecar):
                            moved.append(dest_sidecar)

            # Find and move the source artifact if it exists and is in the vault
            meta = parse_frontmatter(content)
            source_raw = meta.get("source", "")
            # Source field is markdown link format: [path](path) — extract path
            src_match = re.search(r"\(([^)]+)\)", source_raw)
            if src_match:
                source_path = src_match.group(1).strip()
            else:
                source_path = source_raw.strip()

            if source_path:
                src_abs = safe_path(source_path)
                if src_abs and src_abs.exists():
                    dest_src = f"{emission_dir}/{Path(source_path).name}"
                    mv_err = move_file(source_path, dest_src)
                    if not mv_err:
                        moved.append(dest_src)

            self.send_json(200, {
                "ok": True,
                "emission_path": emission_dir,
                "moved": moved,
                # XW-07: the envelope facts, echoed for the UI and the suite.
                "format": "markdown",
                "contract_ref": contract_ref,
            })

        elif path == "/contract/disposition":
            # XW-02/05: the reuse-vs-new determination — the SAME judgment
            # class the interrogation loop makes, over the library. Silent
            # judgment: no human-facing classification (F31/R-03); the UI
            # surfaces the OUTCOME, never the phase.
            body = self.read_body()
            if not body:
                return self.send_error_json(400, "Invalid JSON")
            raw = (body.get("raw") or "").strip()
            if not raw:
                return self.send_error_json(400, "raw required")
            self.send_json(200, interrogate.disposition(raw, _library_for_disposition()))

        elif path == "/contract/seal":
            # XW-05: the lending path SEALS with the existing lens reference.
            # The disposition is recorded in the judgment record on the
            # contract's durable artifact — auditability without user burden.
            # The head-block insertion is the same pattern /emit's envelope
            # uses (one place that knows the record shape).
            body = self.read_body()
            if not body:
                return self.send_error_json(400, "Invalid JSON")
            lens_path = (body.get("lens_path") or "").strip()
            if not lens_path:
                return self.send_error_json(400, "lens_path required")
            content, err = read_file(lens_path)
            if err:
                return self.send_error_json(404, err)
            reason = (body.get("reason") or "").strip()
            date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            lines = content.splitlines()
            idx = next((i for i, l in enumerate(lines) if l.strip() == "---"), len(lines))
            head = ["**Disposition:** lend", f"**Contract sealed:** {date_str}"]
            if reason:
                head.append(f"**Reason:** {reason}")
            lines[idx:idx] = head
            write_err = write_file(lens_path, "\n".join(lines) + "\n")
            if write_err:
                return self.send_error_json(400, write_err)
            self.send_json(200, {"ok": True, "path": lens_path,
                                 "disposition": "lend", "sealed": date_str})

        elif path == "/emissions/render":
            # XW-07: the serialization dispatch's HTTP surface — the ONE
            # route that renders a retained emission record for a requested
            # format. Unknown format -> 422 with the supported list (F17:
            # an honest pointer, the R-02 precedent — never a silent
            # fallback, never a 200 with the wrong shape).
            body = self.read_body()
            if not body:
                return self.send_error_json(400, "Invalid JSON")
            rel = (body.get("path") or "").strip()
            fmt = (body.get("format") or "").strip()
            if not rel:
                return self.send_error_json(400, "path required")
            content, err = read_file(rel)
            if err:
                return self.send_error_json(404, err)
            data, supported = serialize_emission(content, fmt)
            if data is None:
                return self.send_json(422, {
                    "ok": False,
                    "error": f"Unknown emission format: {fmt or '(none)'}",
                    "supported": supported,
                    "message": "The format registry is the single source. "
                               "Registered formats: " + ", ".join(supported) + ".",
                })
            self.send_response(200)
            self.send_header("Content-Type", "text/markdown; charset=utf-8")
            self.send_header("X-Prism-Format", fmt.lower())
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        else:
            self.send_error_json(404, "Not found")

# ── Entry Point ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    if not DATA_ROOT.exists():
        print(f"ERROR: vault/ directory not found at {DATA_ROOT}")
        sys.exit(1)

    class ReusableServer(socketserver.ThreadingTCPServer):
        # Survive rapid restarts: don't fail bind on lingering TIME_WAIT
        allow_reuse_address = True

    server = ReusableServer(("127.0.0.1", PORT), PrismHandler)
    server.daemon_threads = True   # don't block shutdown on in-flight requests
    print(f"Prism API listening on http://127.0.0.1:{PORT} (threaded)")
    print(f"Vault root: {DATA_ROOT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
