"""T-02: test-light provenance — the ONE resolver.

A lens is genuinely `active` only when BOTH provenance refs resolve to real
evidence (Checkpoint B, lenscraft/01-grind-loop.md: "no lens is shelved as
active until real light has passed through it"). This module is the single
definition of what counts; api-server.py renders the chips from it and
enforces it at the draft->active transition, so the chip, the gate and the
backfill pass can never disagree (F9).

Evidence definition (Heph tightening 2026-12-05) — concretely:

1. `**First emission:** <path>` must resolve to a real artifact under
   `emissions/` or `archive/` that:
     (a) exists,
     (b) its header names this lens (**Lens:** mentions the lens stem),
     (c) carries a judgment AT OR ABOVE threshold with a WHO-judged marker:
         **Judged:** <verdict> — <conf>% ≥ <thr>% · judged by <who>
     A below-threshold or `unjudged` emission does NOT count.

2. `**Test session:** <path>` must resolve to a crafting method
   (`*-method.md`) whose `## Conversation record` contains at least one
   completed clarity-loop iteration that came back above threshold
   (F25 semantics: judged -> gaps answered -> re-run -> judged -> artifact
   written):
         **Clarity loop iteration N — judged at threshold:** <conf>% ≥ <thr>% (judged by: <who>)
     An empty or `<!--`-placeholder record does NOT count.

NOT evidence: a front matter that merely DECLARES `Status: active`; refs
that are present but dangling (path does not resolve). A draft/superseded/
deprecated lens is EXEMPT — the rule gates the ENTRY into `active`, not
exits from it, and retired lenses may legitimately lack provenance.
"""

import re
from pathlib import Path

# Folders a real emission may live under.
EMISSION_DIRS = ("emissions/", "archive/")
LENS_FOLDERS = ("requirements", "hypotheses", "rationalizations")

# **Judged:** <verdict> — <conf>% ≥ <thr>% · judged by <who>
_JUDGED_RE = re.compile(
    r"\*\*Judged:\*\*\s*(?P<verdict>[^—\n(]+?)\s*[—-]\s*(?P<conf>\d+)%\s*(?:≥|>=)\s*(?P<thr>\d+)%\s*·\s*judged by\s+(?P<who>.+)$",
    re.IGNORECASE | re.MULTILINE,
)
# **Clarity loop iteration N — judged at threshold:** <conf>% ≥ <thr>% (judged by: <who>)
_CLARITY_RE = re.compile(
    r"\*\*Clarity loop iteration \d+ — judged at threshold:\*\*\s*(?P<conf>\d+)%\s*(?:≥|>=)\s*(?P<thr>\d+)%\s*\(judged by:\s*(?P<who>[^)]+)\)",
    re.IGNORECASE,
)
_REF_RE = re.compile(r"\*\*(?P<key>First emission|Test session):\*\*\s*(?P<val>.+)")


def _front_matter(text: str) -> dict:
    """The vault's **Key:** value convention — same parse as the server's,
    kept local so this module stays importable without the server."""
    meta = {}
    for line in text.splitlines():
        m = re.match(r"\*\*([^*]+):\*\*\s*(.+)", line)
        if m:
            meta[m.group(1).strip().lower().replace(" ", "_")] = m.group(2).split("<!--")[0].strip()
    return meta


def _ref_path(meta: dict, key: str):
    """The path a ref declares: markdown link target or raw value, or None."""
    raw = meta.get(key, "")
    if not raw:
        return None
    m = re.search(r"\]\(([^)]+)\)", raw)
    return (m.group(1) if m else raw).strip()


def _safe(vault_root: Path, rel: str):
    """Resolve rel under vault_root, refusing escapes. None if not allowed."""
    if not rel:
        return None
    p = (vault_root / rel).resolve()
    root = vault_root.resolve()
    if p == root or root in p.parents:
        return p
    return None


def _lens_stem_variants(lens_rel: str):
    """The stem and the date-stripped stem — an emission header names the
    lens by name, and product files carry a date prefix."""
    name = Path(lens_rel).name
    stem = name[:-3] if name.endswith(".md") else name
    stripped = re.sub(r"^\d{4}-\d{2}-\d{2}-", "", stem)
    return {v.lower() for v in (stem, stripped) if v}


def emission_evidence(vault_root: Path, lens_rel: str, emission_rel: str):
    """(ok, detail) for the **First emission:** ref."""
    if not emission_rel:
        return False, "no **First emission:** ref"
    p = _safe(vault_root, emission_rel)
    if p is None or not p.is_file():
        return False, f"emission ref does not resolve: {emission_rel}"
    if not emission_rel.startswith(EMISSION_DIRS):
        return False, f"emission ref is not under emissions/ or archive/: {emission_rel}"
    text = p.read_text(encoding="utf-8", errors="replace")
    head = "\n".join(text.splitlines()[:25])
    meta = _front_matter(head)
    lens_val = (meta.get("lens") or "").lower()
    if not any(v in lens_val for v in _lens_stem_variants(lens_rel)):
        return False, f"emission header does not name this lens: {emission_rel}"
    m = _JUDGED_RE.search(head)
    if not m:
        return False, f"emission carries no judged-at-threshold marker: {emission_rel}"
    if "unjudged" in m.group("verdict").lower():
        return False, f"emission is unjudged: {emission_rel}"
    if int(m.group("conf")) < int(m.group("thr")):
        return False, f"emission judged below threshold ({m.group('conf')}% < {m.group('thr')}%): {emission_rel}"
    if not m.group("who").strip():
        return False, f"emission judgment has no WHO marker: {emission_rel}"
    return True, emission_rel


def session_evidence(vault_root: Path, session_rel: str):
    """(ok, detail) for the **Test session:** ref."""
    if not session_rel:
        return False, "no **Test session:** ref"
    p = _safe(vault_root, session_rel)
    if p is None or not p.is_file():
        return False, f"session ref does not resolve: {session_rel}"
    if not session_rel.endswith("-method.md"):
        return False, f"session ref is not a crafting method (*-method.md): {session_rel}"
    text = p.read_text(encoding="utf-8", errors="replace")
    # The conversation record, not the whole file: a marker in the Outcome
    # prose must not pass as a clarity-loop iteration.
    m = re.search(r"## Conversation record\n([\s\S]*?)(?:\n## |\Z)", text)
    record = m.group(1) if m else ""
    # Placeholder comments are not a record.
    record_body = re.sub(r"<!--[\s\S]*?-->", "", record).strip()
    if not record_body:
        return False, f"session record is empty or a placeholder: {session_rel}"
    hits = _CLARITY_RE.findall(record_body)
    for conf, thr, who in hits:
        if int(conf) >= int(thr) and who.strip():
            return True, session_rel
    return False, f"session record has no completed clarity-loop iteration above threshold: {session_rel}"


def ref_verdict(vault_root, lens_rel: str) -> dict:
    """Evaluate the two provenance refs REGARDLESS of current status — this
    is the ENTRY verdict: what the draft->active gate uses. Exemption
    (draft/superseded/deprecated need no evidence) applies to the standing
    state, not to the act of entering active."""
    vault_root = Path(vault_root)
    out = {"path": lens_rel, "status": None, "exempt": False,
           "evidence": False, "missing": [], "emission": None, "session": None}
    p = _safe(vault_root, lens_rel)
    if p is None or not p.is_file():
        out["missing"] = ["lens file does not resolve"]
        return out
    meta = _front_matter(p.read_text(encoding="utf-8", errors="replace"))
    out["status"] = (meta.get("status") or "draft").lower()
    emission_ref = _ref_path(meta, "first_emission")
    session_ref = _ref_path(meta, "test_session")
    ok_e, detail_e = emission_evidence(vault_root, lens_rel, emission_ref)
    ok_s, detail_s = session_evidence(vault_root, session_ref)
    out["emission"], out["session"] = detail_e, detail_s
    if not ok_e:
        out["missing"].append(f"**First emission:** {detail_e}")
    if not ok_s:
        out["missing"].append(f"**Test session:** {detail_s}")
    out["evidence"] = ok_e and ok_s
    return out


def lens_evidence(vault_root, lens_rel: str) -> dict:
    """The full verdict for one lens file. `status` other than 'active' is
    EXEMPT: evidence is not required, and `exempt` says so honestly. The
    standing state — for chips and the backfill pass. Entry into active is
    gated by ref_verdict()."""
    verdict = ref_verdict(vault_root, lens_rel)
    if verdict["status"] in ("draft", "superseded", "deprecated"):
        verdict["exempt"] = True
        verdict["evidence"] = False
        verdict["missing"] = []
        verdict["emission"] = verdict["session"] = None
    return verdict