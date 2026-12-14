const API = '/prism/api';
let _status = null;
let _currentFile = null;
let _editMode = false;

// ── Markdown rendering (F14) ───────────────────────────────────────────────
// marked v15 does not sanitize: raw HTML in a vault file is passed through
// verbatim, and `javascript:` URLs survive into an href. Both outputs land in
// innerHTML, so a vault file carrying `<img src=x onerror=…>` would execute in
// the Prism origin. Today the vault is not a trust boundary — the only writer
// is the human and their own agent, and the F12 same-origin guard stops any
// web page from writing at all — but that is a property of who writes today,
// not of the renderer, and it stops being true the moment a shared or
// third-party document lands in the vault.
//
// Rather than pull in a sanitizer dependency (which would reopen the "one
// vendored library" position F13 just settled), harden marked's own extension
// point. Two rules, applied through the renderer:
//
//   1. Raw HTML is dropped, not escaped. Vault markdown is written in
//      markdown; anything else is either noise or an injection attempt.
//   2. Link schemes are restricted. An href may be http(s), protocol-relative,
//      or site-relative (leading /, # or ?) — all of which stay inside Prism's
//      own origin. Anything with an explicit scheme that is not http(s)
//      (javascript:, data:, vbscript:, file:) renders as plain text, so the
//      words survive but the navigation does not.
//
// Measured blast radius across all 49 vault files: 8 render differently, and
// every one only loses an invisible HTML comment. No vault file relies on
// raw HTML. See scripts/e2e-verify-f16.js, which locks that baseline down.
const _SAFE_SCHEME = /^(https?:)?\/\/|^[/#?]/i;

function _mdRenderer() {
  return {
    // Inline and block HTML both route here; drop the token entirely.
    html() { return ''; },
    link(token) {
      const href = (token && (token.href
        || (token.tokens && token.tokens[0] && token.tokens[0].href))) || '';
      const text = marked.Parser.parseInline(token.tokens);
      return _SAFE_SCHEME.test(href)
        ? `<a href="${escHtml(href)}">${text}</a>`
        : `<span class="md-link-blocked" title="blocked link scheme">${text}</span>`;
    },
  };
}

let _mdReady = false;
function renderMarkdown(md) {
  if (!_mdReady && window.marked) {
    window.marked.use({ renderer: _mdRenderer() });
    _mdReady = true;
  }
  return window.marked.parse(md || '');
}

// ── API helpers ────────────────────────────────────────────────────────────

async function apiFetch(path, opts = {}) {
  const res = await fetch(API + path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiGet(path) { return apiFetch(path); }

async function apiPost(path, body) {
  return apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// ── Toast ──────────────────────────────────────────────────────────────────

function toast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.className = '', 2800);
}

// ── Navigation ─────────────────────────────────────────────────────────────

const VIEW_TITLES = {
  dashboard: 'Transmit',
  knowledge: 'Knowledge Base', workflows: 'Workflows', library: 'Lens Library',
  ledger: 'Emissions Ledger',
  hypotheses: 'Hypotheses',
  requirements: 'Requirements',
  rationalizations: 'Rationalizations'
};

// O-01: the three founding lens views are deep-link aliases of the Lens
// Library — a link named ?view=requirements (or an old gotoView call) lands
// on the library scoped by that lens, and highlights the ONE Library nav
// item rather than a nav item that no longer exists.
function _navKeyFor(view) {
  return (typeof LENS_CONFIGS !== 'undefined' && view in LENS_CONFIGS) ? 'library' : view;
}

function nav(el, view) {
  view = view || (el && el.dataset.view);
  const navKey = _navKeyFor(view);
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  const target = (el && el.closest) ? el : document.querySelector(`[data-view="${navKey}"]`);
  if (target) target.classList.add('active');
  document.getElementById('topbar-title').textContent = VIEW_TITLES[view] || view;
  document.getElementById('topbar-actions').innerHTML = '';
  renderView(view);
}

// Awaitable nav — search results must not race the view render (F5).
async function gotoView(view) {
  const navKey = _navKeyFor(view);
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  const target = document.querySelector(`[data-view="${navKey}"]`);
  if (target) target.classList.add('active');
  document.getElementById('topbar-title').textContent = VIEW_TITLES[view] || view;
  document.getElementById('topbar-actions').innerHTML = '';
  await renderView(view);
}

// ── F5: Global search (Ctrl+K) ─────────────────────────────────────────────
// Findability is the dominant friction as lenses and emissions accumulate.
// One palette over the whole vault; every hit routes to its own surface.

const _SEARCH_ROUTE = {
  hypotheses:       { icon: '🔬', view: 'hypotheses',       open: p => openLensInPanel('hypotheses', p) },
  requirements:     { icon: '📋', view: 'requirements',     open: p => openLensInPanel('requirements', p) },
  rationalizations: { icon: '🧩', view: 'rationalizations', open: p => openLensInPanel('rationalizations', p) },
  workflows:        { icon: '⚙️', view: 'workflows',        open: p => openWorkflowFile(p) },
  knowledge:        { icon: '📚', view: 'knowledge',        open: p => openFile(p, 'knowledge-content') },
};
const _SEARCH_FALLBACK = { icon: '📄', view: 'knowledge', open: p => openFile(p, 'knowledge-content') };
const _SEARCH_ICONS = { emissions: '⬡', prompts: '📝', ingestion: '📂', decisions: '🧭',
  archive: '🗄', experiments: '🧪', maintenance: '🔧', source: '📦', stakeholders: '👥' };

let _search = { results: [], raw: [], sel: 0, timer: null, open: false, lenses: null };

function openSearchPalette() {
  const overlay = document.getElementById('search-overlay');
  overlay.style.display = 'flex';
  _search.open = true;
  _search.sel = 0;
  const input = document.getElementById('search-input');
  input.value = '';
  _searchRenderHint();
  input.focus();
}

function closeSearchPalette() {
  document.getElementById('search-overlay').style.display = 'none';
  _search.open = false;
  _search.results = [];
  _search.raw = [];
  _search.sel = 0;
}

// T-08: query syntax — `lens:<name>` and `status:<value>` tokens filter the
// /search results CLIENT-SIDE. The backend contract is untouched: the filter
// tokens are stripped before the request, the remaining words go to /search
// as plain terms, and the response is filtered here. Multiple tokens in one
// dimension are OR; the dimensions compose (AND). Chips and syntax are two
// views of the same state — a chip click rewrites the input's tokens.
function _searchParseQuery(q) {
  const terms = [], lens = [], status = [];
  for (const tok of (q || '').split(/\s+/).filter(Boolean)) {
    const m = tok.match(/^(lens|status):(.+)$/i);
    if (!m) { terms.push(tok); continue; }
    const val = m[2].toLowerCase();
    if (!val) continue;
    if (m[1].toLowerCase() === 'lens') { if (!lens.includes(val)) lens.push(val); }
    else if (!status.includes(val)) status.push(val);
  }
  return { terms, lens, status };
}

function _searchMatchesFilters(hit, f) {
  if (f.lens.length && !f.lens.includes((hit.folder || '').toLowerCase())) return false;
  if (f.status.length && !f.status.includes((hit.status || '').toLowerCase())) return false;
  return true;
}

function _searchOnInput() {
  clearTimeout(_search.timer);
  const q = document.getElementById('search-input').value.trim();
  if (!q) { _search.results = []; _search.sel = 0; _searchRenderHint(); return; }
  _search.timer = setTimeout(() => _searchRunQuery(q), 150);
}

async function _searchRunQuery(q) {
  const f = _searchParseQuery(q);
  try {
    // T-08: only the TEXT terms reach /search — the filter tokens are
    // applied here, over the results. Filters with no words cannot scan
    // the vault (search needs terms); that is stated, not faked.
    let raw = [];
    if (f.terms.length) {
      const data = await apiGet(`/search?q=${encodeURIComponent(f.terms.join(' '))}`);
      raw = data.results || [];
    }
    // Debounce race: a newer query may have replaced us
    if (document.getElementById('search-input').value.trim() !== q) return;
    _search.raw = raw;
    _search.results = raw.filter(r => _searchMatchesFilters(r, f));
    _search.sel = 0;
    _searchRenderHits(q);
  } catch (e) {
    document.getElementById('search-results').innerHTML =
      `<div class="search-empty">⚠️ ${escHtml(e.message)}</div>`;
  }
}

function _searchRenderHint() {
  document.getElementById('search-results').innerHTML =
    `<div class="search-empty">Type to search lens files, knowledge, workflows, prompts, and emissions.</div>`;
  const chips = document.getElementById('search-chips');
  if (chips) { chips.innerHTML = ''; chips.style.display = 'none'; }
}

function _searchHighlight(text, terms) {
  let out = escHtml(text);
  for (const t of terms) {
    const safe = escHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!safe) continue;
    try { out = out.replace(new RegExp(safe, 'gi'), m => `<mark>${m}</mark>`); } catch (e) {}
  }
  return out;
}

function _searchRenderHits(q) {
  const box = document.getElementById('search-results');
  _searchRenderChips(q);
  const f = _searchParseQuery(q);
  const hasFilters = !!(f.lens.length || f.status.length);
  if (!_search.results.length) {
    if (!_search.raw.length && hasFilters && !f.terms.length) {
      box.innerHTML = `<div class="search-empty">Filters narrow a search — add words to search the vault.</div>`;
    } else if (_search.raw.length) {
      box.innerHTML = `<div class="search-empty">${_search.raw.length} match${_search.raw.length === 1 ? '' : 'es'} for “${escHtml(f.terms.join(' '))}”, none pass the filter — adjust or remove a chip.</div>`;
    } else {
      box.innerHTML = `<div class="search-empty">No matches for “${escHtml(q)}” in the vault.</div>`;
    }
    return;
  }
  // Highlight only the TEXT terms — filter tokens are syntax, not content.
  const terms = f.terms;
  const filterNote = hasFilters
    ? `<div class="search-count">${_search.results.length} of ${_search.raw.length} match the filter</div>`
    : '';
  box.innerHTML = filterNote + _search.results.map((r, i) => {
    const route = _SEARCH_ROUTE[r.folder] || _SEARCH_FALLBACK;
    const icon = _SEARCH_ROUTE[r.folder] ? route.icon : (_SEARCH_ICONS[r.folder] || route.icon);
    const title = r.name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ');
    return `<div class="search-hit${i === _search.sel ? ' sel' : ''}" data-idx="${i}"
        onclick="_searchOpen(${i})" onmousemove="_searchHover(${i})">
      <span class="sh-icon">${icon}</span>
      <div class="sh-body">
        <div class="sh-title">${_searchHighlight(title, terms)}</div>
        <div class="sh-meta">${escHtml(r.path)}</div>
        ${r.snippet ? `<div class="sh-snippet">${_searchHighlight(r.snippet, terms)}</div>` : ''}
      </div>
      ${r.status ? `<span class="sh-status badge-status badge-${escHtml(r.status)}">${escHtml(r.status)}</span>` : ''}
      ${_capChip(r.match, r.demand, r.capability)}
    </div>`;
  }).join('');
}

// T-08: the filter chips. Lens chips render from /lenses (a serviced route —
// no hardcoded lens list); status chips come from the results at hand, the
// data the filters act on. A chip click rewrites the query's tokens — the
// syntax and the chips are one mechanism, not two (F9).
async function _searchRenderChips(q) {
  const box = document.getElementById('search-chips');
  if (!box) return;
  const f = _searchParseQuery(q);
  if (!_search.lenses) {
    try { const d = await apiGet('/lenses'); _search.lenses = Object.keys(d.lenses || {}); }
    catch (e) { _search.lenses = []; }
  }
  const statuses = [...new Set((_search.raw || []).map(r => r.status).filter(Boolean))].sort();
  const chip = (kind, val, active) =>
    `<button class="search-chip${active ? ' on' : ''}" `
    + `onclick="_searchToggleFilter('${kind}','${val}')" `
    + `title="${active ? 'Remove' : 'Add'} the ${kind}:${val} filter">${kind}:${val}</button>`;
  let html = '';
  for (const l of (_search.lenses || [])) html += chip('lens', l, f.lens.includes(l));
  for (const s of statuses) html += chip('status', s, f.status.includes(s));
  box.innerHTML = html;
  box.style.display = html ? 'flex' : 'none';
}

// T-08: toggle one filter token. The input is the single source of truth —
// the chip rewrites its tokens and re-runs the query through the normal path.
function _searchToggleFilter(kind, val) {
  const input = document.getElementById('search-input');
  if (!input) return;
  const f = _searchParseQuery(input.value);
  const has = kind === 'lens' ? f.lens.includes(val) : f.status.includes(val);
  const kept = [];
  if (!has) kept.push(`${kind}:${val}`);
  for (const l of f.lens) if (!(kind === 'lens' && l === val)) kept.push(`lens:${l}`);
  for (const s of f.status) if (!(kind === 'status' && s === val)) kept.push(`status:${s}`);
  input.value = [...f.terms, ...kept].join(' ');
  _searchOnInput();
}

function _searchHover(i) {
  if (_search.sel === i) return;
  _search.sel = i;
  document.querySelectorAll('.search-hit').forEach((el, j) =>
    el.classList[j === i ? 'add' : 'remove']('sel'));
}

function _searchOnKeydown(e) {
  if (e.key === 'Escape') { e.preventDefault(); closeSearchPalette(); return; }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (_search.results.length) _searchHover((_search.sel + 1) % _search.results.length);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (_search.results.length) _searchHover((_search.sel - 1 + _search.results.length) % _search.results.length);
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (_search.results.length) _searchOpen(_search.sel);
    return;
  }
}

async function _searchOpen(idx) {
  const hit = _search.results[idx];
  if (!hit) return;
  closeSearchPalette();
  const route = _SEARCH_ROUTE[hit.folder] || _SEARCH_FALLBACK;
  await gotoView(route.view);
  await route.open(hit.path);
  // Generic files (emissions, prompts, ingestion…) land in the knowledge
  // viewer — retitle the topbar to the file's real home (GN-009).
  if (!_SEARCH_ROUTE[hit.folder]) {
    const label = hit.folder.charAt(0).toUpperCase() + hit.folder.slice(1);
    document.getElementById('topbar-title').textContent = label;
  }
}

// Global keyboard entry point: Ctrl+K / Cmd+K opens the palette from
// anywhere, unless the user is already typing somewhere.
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault();
    if (_search.open) { document.getElementById('search-input').focus(); }
    else openSearchPalette();
  }
});

// ── Views ──────────────────────────────────────────────────────────────────

async function renderView(view) {
  const area = document.getElementById('content-area');
  area.innerHTML = '<div class="loading-block"><div class="spinner"></div></div>';

  try {
    if (view === 'dashboard')    await renderDashboard(area);
    else if (view === 'library')      await renderLensLibrary(area);
    else if (view === 'ledger')       await renderLedger(area);
    else if (view === 'knowledge')    await renderKnowledge(area);
    else if (view === 'workflows')    await renderWorkflows(area);
    else if (view in LENS_CONFIGS)        await renderLensBrowser(area, view);
    // R-05: the orphan 'workflow-chat' view is DELETED, not surfaced. The chat
    // is entered through the crafting flow (desk submit, interrogation
    // handoff, resume) — each with a real artifact and config. A bare chat
    // view had no nav entry, no row action, and no caller: it existed only to
    // be deep-linked into, and doing so WIPED the live session into an empty
    // generic one. F15 precedent: a view with neither a nav entry nor a row
    // action is a defect. The deep link now answers with the honest empty
    // state below, like every other retired view.
    else area.innerHTML = `<div class="empty-state"><p>View not found.</p></div>`;
  } catch (e) {
    area.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
  }
}

// The staged queue's in-memory state, declared before the render that
// assigns it — see the note on _deskQueueFilter for why filtering
// matches on content as well as filename.
//
// `per` and `page` are the PAGINATION the person asked for. The first attempt
// had a single "Show N older more" button that rendered all N at once, which
// turned 20 rows into 500 scrollable ones and was correctly called out as not
// being pagination. One page at a time, with a choice of page size.
const _deskQueue = {
  all: [], bodies: new Map(), filter: '', scanToken: 0,
  per: 20, page: 1,
};
const _DESK_QUEUE_PER_OPTIONS = [20, 40, 100];

// Kept as a name because renderDesk's template referenced it; the default page
// size now lives in _deskQueue.per so the pager and the list cannot disagree.
const QUEUE_PAGE = _deskQueue.per;

// ── Transmit: the Refraction Desk (F7 redesign) ─────────────────────
// One input surface — "bring fog, get focus." Not a status board.
// Renamed from "Front Door" 25 Aug 2026: it sits under Workflows, below
// Thought Lenses — users use lenses far more often than they craft them.

let _desk = { content: '', type: 'unordered', lens: null, fileLoaded: null, delta: '', unratified: false };

async function renderDashboard(area) {
  await renderDesk(area);
}

async function renderDesk(area) {
  // One call for the whole desk: items, badges, paused sessions (GET /lenses
  // replaces the old /status + 3×/list fan-out).
  let lensData = { lenses: {}, paused: [], counts: {}, badges: {} };
  try { lensData = await apiGet('/lenses'); } catch (e) {}
  _status = lensData;
  updateBadges(lensData);

  // F23: the per-lens clarity bars. Read here so Transmit can show
  // what the agent will be held to BEFORE the human commits to a lens. A
  // failure is non-fatal — the panel simply does not render, and the prompts
  // fall back to the skills' stated defaults.
  const thrMeta = await _wfLoadThresholds(true);
  const thrInfo = thrMeta ? thrMeta.thresholds : null;

  // Paused sessions to resume (machine prepares; human steers — GN-009)
  let pausedRows = '';
  const pauses = lensData.paused || [];
  if (pauses.length) {
    pausedRows = `
      <div class="card" style="margin-top:20px">
        <div class="section-header" style="margin-bottom:10px">
          <h3 style="font-size:14px">Paused sessions</h3>
          <span style="font-size:12px;color:var(--text-secondary)">pick up where you left off</span>
        </div>
        ${pauses.map(p => {
          const label = p.name.split('/').pop().replace('.md','').replace(/^\d{4}-\d{2}-\d{2}-/,'').replace(/-/g,' ');
          return `<div class="desk-continue-row">
            <span class="desk-pause-tag">⏸ paused</span>
            <div style="flex:1;min-width:0">
              <span style="font-size:13.5px;font-weight:600">${escHtml(label)}</span>
              ${p.outcome_delta ? `<div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px">⚖ ${escHtml(p.outcome_delta)}</div>` : ''}
            </div>
            <button class="desk-door" onclick="continueWorkflow('${escHtml(p.path)}','${p.lens}','desk-content')">Resume →</button>
          </div>`;
        }).join('')}
      </div>`;
  }

  // The staged queue. Until now ingestion/unprocessed/ was write-only: the
  // Ingest page could fill it and the retired wizard was the only thing that
  // could read it. With both gone, the desk lists it here — otherwise staging
  // is a place raw thought goes to be lost.
  //
  // Three things this has to get right, each of them found by a person using
  // it against a large queue rather than by a test:
  //
  //   1. NEWEST FIRST. /list returns directory order, which put the item you
  //      staged thirty seconds ago at the very bottom of 476. Staging is an
  //      inbox: you put something down and come back to it later. Oldest-first
  //      makes the newest item the hardest to reach.
  //   2. A LOCAL FILTER. Vault search indexes this directory but caps at 30
  //      results, so with a real backlog most of the queue is unreachable by
  //      searching. The filter here is unbounded and scoped to the queue.
  //   3. COLLAPSE, not pagination. A queue is read top-down; page controls are
  //      for documents you page through. The newest N, with the rest one click
  //      away, is what the shape of the task wants.
  const QUEUE_PAGE = 20;
  let queuedRows = '';
  let queued = [];
  try {
    const list = await apiGet('/list?path=' + encodeURIComponent('ingestion/unprocessed'));
    queued = (list || []).filter(f => f.type === 'file' && f.name.endsWith('.md')
                                     && !f.name.startsWith('_'));
    // T-06: OLDEST FIRST. The queue is a fog bank: the thought that has been
    // waiting longest is the one that needs the nudge, so it is the one you
    // see first. (F29's bug was the ABSENCE of a defined order; this is a
    // defined order with a purpose.) Modification time is the fact the server
    // knows — filenames carry a date but no time. Ties (files written in the
    // same second) fall back to the name, so the order stays deterministic.
    queued.sort((a, b) => {
      const am = Number(a.modified) || 0;
      const bm = Number(b.modified) || 0;
      if (am && bm && am !== bm) return am - bm;
      return (a.name || '').localeCompare(b.name || '');
    });
  } catch (e) { /* queue is local and may not exist yet — not an error */ }

  // Hand the sorted list to the filter/expand helpers. Kept as module state
  // rather than re-fetched per keystroke.
  _deskQueue.all = queued;
  _deskQueue.page = 1;
  _deskQueue.bodies.clear();

  if (queued.length) {
    const per = _deskQueue.per;
    const pages = Math.max(1, Math.ceil(queued.length / per));
    queuedRows = `
      <div class="card desk-queue" style="margin-top:20px">
        <div class="section-header" style="margin-bottom:10px;align-items:baseline">
          <h3 style="font-size:14px">In the queue</h3>
          <span class="desk-queue-count" data-queue-count>
            ${queued.length} staged · oldest first · local only, never synced
          </span>
        </div>
        <input class="desk-queue-filter" id="desk-queue-filter" type="search"
               placeholder="Filter ${queued.length} staged thoughts…"
               oninput="_deskQueueFilter(this.value)"
               aria-label="Filter staged thoughts">
        <div class="desk-queue-list" id="desk-queue-list">
          ${queued.slice(0, per).map(f => _deskQueueRow(f)).join('')}
        </div>
        <div class="desk-queue-pager" id="desk-queue-pager"
             data-total="${queued.length}" data-per="${per}" data-page="1">
          ${_deskQueuePagerHtml(queued.length)}
        </div>
      </div>`;
  }

  // F29b: these are the SHAPES an artifact can take, not processes the human
  // must choose up front. "Craft as a Requirement" reads as a destination; the
  // old "Requirement → developer-ready PRD" read as a tool the thought gets
  // pushed through, which is the framing that made this feel like a dispatcher
  // rather than a workbench.
  // O-03: the doors are RENDERED locked until the gate opens (delta named AND
  // interrogation output exists). A locked door still renders — hidden doors
  // would leave the human with no idea the step exists — but it does not act.
  const gateLocked = _deskGateLocked();
  const lensDoors = [
    { key: 'requirements',     icon: '📋', label: 'Requirement',     hint: 'something to build' },
    { key: 'hypotheses',       icon: '🔬', label: 'Hypothesis',      hint: 'a belief worth testing' },
    { key: 'rationalizations', icon: '🧩', label: 'Rationalization', hint: 'why it went that way' },
  ].map(d => `
    <button class="desk-door${gateLocked ? ' desk-door-locked' : ''}" data-lens="${d.key}" onclick="deskLensDoor('${d.key}')"${gateLocked ? ' disabled' : ''}
      style="flex-direction:column;align-items:flex-start;gap:2px;min-width:170px;text-align:left">
      <span style="font-weight:600">${d.icon} ${d.label}</span>
      <span style="font-size:11.5px;color:var(--text-secondary);font-weight:400">${d.hint}</span>
    </button>`).join('');

  // F23: the clarity bar, shown before the human commits to a lens. The
  // threshold is stated in the prompt regardless, but a control the human has
  // never seen is a control they will never change — and the whole point is
  // that this is THEIR decision, per lens. Editing happens in the vault file
  // (one source of truth); this reads it and says where.
  // thrInfo is a MAP keyed by lens, so Object.entries, not .map. Getting this
  // wrong is a total render failure rather than a missing panel, because
  // renderDesk builds its whole innerHTML in one template.
  const thrRows = Object.entries(thrInfo || {}).map(([lens, info]) => {
      const configured = info.source === 'config';
      return `<div style="display:flex;align-items:center;gap:8px;padding:3px 0">
        <span style="font-size:12px;color:var(--text-secondary);min-width:132px">
          ${lens.replace(/-default$/, '')}</span>
        <span style="font-size:12.5px;font-weight:600;min-width:44px">${info.threshold}%</span>
        <span style="font-size:11px;color:var(--text-secondary)">
          ${configured ? 'set by you' : 'Prism default'}</span>
      </div>`;
    }).join('');
  const thresholdPanel = thrRows ? `
    <details style="margin-top:12px">
      <summary class="form-label" style="font-size:12px;cursor:pointer">
        Clarity bar (confidence threshold) — the agent stops asking at this level
      </summary>
      <div style="margin-top:8px;padding:10px 12px;border:1px solid var(--border);border-radius:8px">
        ${thrRows}
        <div style="font-size:11.5px;color:var(--text-secondary);margin-top:9px;line-height:1.5">
          You set this per lens, before each interview. Higher means more questions
          before any output; 100% means "ask me about everything".<br>
          Change it in <code>${escHtml((thrMeta && thrMeta.path) || 'knowledge/process/confidence-thresholds.md')}</code> —
          takes effect the next time you start a lens.
        </div>
      </div>
    </details>` : '';

  area.innerHTML = `
    <div style="max-width:720px">
      <div style="margin-bottom:18px">
        <h2 style="font-size:20px;font-weight:700;margin-bottom:4px">Bring fog. Get focus.</h2>
        <p style="font-size:13.5px;color:var(--text-secondary);margin:0">
          Drop in raw thought — a brain dump, a transcript, a half-formed idea.
          Prism refracts it into focused, agent-ready context.
        </p>
      </div>

      <div class="card">
        <textarea class="desk-textarea" id="desk-content"
          placeholder="Paste or type the raw thought here. Fog included — that's the point…"
          oninput="_desk.content = this.value">${escHtml(_desk.content)}</textarea>

        <div class="desk-drop" id="desk-drop" onclick="document.getElementById('desk-file').click()">
          <input type="file" id="desk-file" accept=".md,.txt,.csv,.json,.rtf,.html,.htm,.pdf,.docx,.xlsx,.pptx"
            style="display:none" onchange="deskFileSelect(this.files)">
          <span id="desk-drop-label">📂 or drop / browse a file instead — text, PDF, or Office documents</span>
        </div>

        <!-- R-03 / F31: classification is the machine's job, and the boundary
             is real — there is NO human-facing type control here. /classify
             runs as an advisory XHR (machine-to-machine) and its verdict
             renders as the chip below. A control that asks the human to
             state a type "would recreate exactly the bug that /classify
             represents" (the backend's own words, /interrogate). -->
        <div style="margin-top:14px">
          <div class="form-label" style="font-size:12px">Input shape (auto-detected from the text)</div>
          <div id="desk-type-hint" style="font-size:11.5px;color:var(--text-secondary);margin-top:6px"></div>
        </div>

        <label style="display:flex;align-items:center;gap:8px;margin-top:12px;cursor:pointer;font-size:12.5px;color:var(--text-secondary);user-select:none">
          <input type="checkbox" id="desk-private" onchange="_deskPrivate = this.checked"
            style="width:auto;accent-color:#f59e0b">
          🔒 Private — exclude from source copies and repo pushes
        </label>

        <!-- T-01: the outcome delta — Checkpoint-A history, the test-light
             measurable, and the anchor on the lens. XW-06 moved the
             ratification GATE to the contract confirmation (yes + the
             clarity bar); the delta keeps flowing internally until XW-03
             retires the field from the human-facing surface. -->
        <div style="margin-top:16px">
          <label class="form-label" for="desk-delta" style="font-size:12.5px">
            Outcome delta — what must now be possible downstream that isn’t today?
          </label>
          <input type="text" class="form-input" id="desk-delta" style="width:100%;margin-top:6px"
            placeholder="e.g. The team can decide X without waiting on Y…"
            value="${escHtml(_desk.delta || '')}" oninput="_desk.delta = this.value; _deskUpdateLensGate()">
          <div style="font-size:11.5px;color:var(--text-secondary);margin-top:5px">
            Flows with the lens: Checkpoint-A history, the measurable at
            test-light time, and the anchor shown on the lens. The
            ratification gate is now the contract confirmation — yes + the
            clarity bar.
          </div>
        </div>

        <!-- XW-04: the contract step — ONE primary button, the ONLY path
             into contract state (F7). The old ask-the-agent prompt is GONE
             from the UI: the button IS the ask now. It triggers the SERVICED
             agent-driven synthesis (the interrogation entry point — F8) and
             produces the input contract of lenscraft/00 component 2,
             field-for-field. The human's only gate is confirmation, never
             taxonomy (F31 / R-03 generalized). -->
        <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--border)">
          <button class="desk-door desk-door-primary" id="desk-contract-btn"
            onclick="deskCreateContract()"
            title="Trigger the agent-driven synthesis and create the lens's input contract — the human's only gate is confirmation">
            ✦ Create the contract
          </button>
          <div style="font-size:11.5px;color:var(--text-secondary);margin-top:5px">
            A lens is a contract between scattered input and focused output
            (lenscraft/00). This creates that contract — explicit and minimal —
            from what you have written, and asks the agent what you are actually
            building along the way.
          </div>
          <div id="desk-interrogate-out"></div>
          <div id="desk-contract-out"></div>
        </div>

        <div class="form-label" style="margin-top:18px;margin-bottom:8px">Route it through a lens:</div>
        <div class="desk-doors" id="desk-doors">${lensDoors}</div>
        <!-- O-03: the gate. The doors above stay locked until the interrogation
             output AND the delta both exist; this note says why, and the
             override below is the ONLY bypass — anything it opens is logged on
             the lens as unratified. -->
        <div id="desk-gate-note" style="font-size:12px;color:#b45309;margin-top:8px;${gateLocked ? '' : 'display:none'}">${gateLocked ? escHtml(_deskGateReason()) : ''}</div>
        <button class="btn btn-ghost btn-sm" id="desk-override-btn" onclick="deskOverridePick()"
          style="display:${gateLocked ? 'inline-block' : 'none'};margin-top:8px"
          title="The only way past the gate — the lens will be marked unratified">
          🙋 I'm sure — pick for me
        </button>
        ${thresholdPanel}

        <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">
          <button class="btn btn-ghost btn-sm" onclick="deskStageOnly()"
            title="Save to the unprocessed queue without creating a lens — refract it later">
            📥 Not yet — just hold it in the queue
          </button>
          <div style="font-size:11.5px;color:var(--text-secondary);margin-top:5px">
            Raw thought can arrive faster than you can lens it. Staging keeps it local
            (<code>ingestion/unprocessed/</code>, never synced) until you are ready.
          </div>
        </div>
        <div id="desk-error" style="color:#dc2626;font-size:13px;margin-top:10px"></div>
      </div>

      ${queuedRows}
      ${pausedRows}
    </div>`;

  const zone = document.getElementById('desk-drop');
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', e => {
    e.preventDefault(); zone.classList.remove('drag-over'); deskFileSelect(e.dataTransfer.files);
  });

  // F10: auto-classify desk input as it is typed or file-loaded. R-03:
  // advisory only — no human control; the verdict lands in state via
  // onClassified and renders as the hint chip.
  _classifySurfaces.desk = {
    contentId: 'desk-content', hintId: 'desk-type-hint',
    filename: _desk.fileLoaded || '', seq: 0, timer: null, lastKey: null,
    onClassified: v => { _desk.type = v; },
  };
  _classifyWire(_classifySurfaces.desk);
  _deskContractRender();   // XW-04: restore a parked contract across desk re-renders
}

function deskFileSelect(files) {
  if (!files?.length) return;
  const file = files[0];
  // F21: a binary document (docx/xlsx/pptx/pdf) cannot be read as text — the
  // bytes would arrive mangled and the server would be asked to parse mojibake.
  // Route those through the document reader instead, which stages the file
  // directly and reports what the extractor made of it.
  if (_isBinaryDocument(file.name)) {
    deskUploadDocument(file);
    return;
  }
  readTextFile(file, (content) => {
    _desk.content = content;
    _desk.fileLoaded = file.name;
    document.getElementById('desk-content').value = content;
    document.getElementById('desk-drop-label').textContent = '✅ ' + file.name + ' loaded';
    // F10: infer the type from filename + content. Sticky human override.
    const surface = _classifySurfaces.desk;
    if (surface) { surface.filename = file.name; _classifyTrigger(surface); }
  });
}

// F21: upload a document, stage it, and report honestly. On refusal the
// server's own message is shown — "it is a scan, paste the text in" is the
// only useful thing to say, and it is written to be read by a person.
async function deskUploadDocument(file) {
  const label = document.getElementById('desk-drop-label');
  if (label) label.textContent = '⏳ Reading ' + file.name + '…';
  try {
    const res = await ingestDocument(file, {
      is_private: _deskPrivate,
      type: _desk.type,
    });
    // The extracted text goes into the desk, not straight to the queue: the
    // human still chooses a lens. Staging a document without showing what was
    // extracted would make the reader a black box.
    _desk.content = '';
    _desk.fileLoaded = file.name;
    _desk.documentStaged = res;
    const ta = document.getElementById('desk-content');
    if (ta) ta.value = '';
    if (label) {
      label.textContent = '✅ ' + file.name + ' staged (' +
        res.chars.toLocaleString() + ' characters, ' + res.extractor + ')';
    }
    _deskLoadQueued();
    toast('Staged from ' + file.name + ' — ' + res.chars.toLocaleString() +
          ' characters via the ' + res.extractor + ' reader. Choose a lens to refract it.');
  } catch (err) {
    if (label) label.textContent = '⚠️ ' + file.name + ' could not be read';
    toast(err.message, true);
  }
}

// ── O-03 + XW-06: the desk gate is ENFORCED, not just laid out ──────────
// XW-06 moved the gate: it now keys on CONTRACT CONFIRMATION — the human's
// yes/no AND the clarity bar (the minimum-context gate). The outcome delta
// keeps flowing internally (XW-03 retires the field from the human-facing
// surface); the GATE itself no longer keys on it. The override door remains
// the ONLY bypass past the gate, and anything it opens is logged unratified
// on the lens (the creation endpoints persist the mark).
function _deskGateUnlocked() {
  if (_desk.unratified) return true;                       // the only bypass
  return !!(_contract && _contract.confirmed);             // XW-06: confirmed
}
function _deskGateReason() {
  if (_desk.unratified) return null;
  if (!_contract) {
    return 'Create the contract first — the lens doors open once the '
      + 'interpreted outcome is confirmed (yes + the clarity bar).';
  }
  if (_contract.status === 'held') {
    return _contract.holdReason ||
      'The clarity bar is not met yet — the context is not sufficient.';
  }
  if (!_contract.confirmed) {
    return 'Confirm the interpreted outcome — yes or no — before committing a lens.';
  }
  return null;
}
function _deskGateLocked() { return _deskGateReason() !== null; }
function _deskUpdateLensGate() {
  const locked = _deskGateLocked();
  document.querySelectorAll('.desk-doors .desk-door[data-lens]').forEach(b => {
    b.disabled = locked;
    b.classList.toggle('desk-door-locked', locked);
  });
  const note = document.getElementById('desk-gate-note');
  if (note) { note.textContent = locked ? (_deskGateReason() || '') : ''; note.style.display = locked ? 'block' : 'none'; }
  const ov = document.getElementById('desk-override-btn');
  if (ov) ov.style.display = locked ? 'inline-block' : 'none';
}
// The manual override — the only bypass past the gate. It does not pretend
// the gate was satisfied: the lens carries the unratified mark.
function deskOverridePick() {
  _desk.unratified = true;
  toast('🙋 Override noted — the lens will be marked unratified');
  _deskUpdateLensGate();
}

function deskLensDoor(lensKey) {
  // A door is an action: pick the lens, go (one click, no start button).
  // O-03: a locked door does not act — the gate (delta + interrogation)
  // stands between the human and lens commitment, with the override as the
  // only way past.
  const reason = _deskGateReason();
  if (reason) {
    const errEl = document.getElementById('desk-error');
    if (errEl) errEl.textContent = reason; else toast(reason, true);
    return;
  }
  _desk.lens = lensKey;
  deskSubmit();
}

// ── Staged queue ───────────────────────────────────────────────────────────
// Load a staged artifact back into the desk so it can be lensed, or discard it.
// These live on the desk because the Ingest page (the only other surface) is
// retired, and the wizard that used to read the queue is gone — without these
// the queue is write-only and staged thought is lost.

// Unwrap a staged ingest document back to the raw thought. A queued artifact
// is a full ingest file:
//
//     # title
//     **Type:** … **Date:** … **Private:** … **Provenance:** … **Status:** …
//     ---            <- opening divider, after the provenance header
//     <raw thought>
//     ---            <- closing divider
//     ## Observations   (empty annotation stubs)
//
// The raw thought is BETWEEN the two dividers, so take the text after the
// FIRST divider and stop at the next one. Feeding the whole wrapper back into
// the desk would double-wrap it on re-submit. This mirrors what the backend
// does when scaffolding a lens from an artifact.
function _rawIngestBody(content) {
  const lines = String(content || '').split('\n');
  const open = lines.findIndex(l => l.trim() === '---');
  if (open < 0) return String(content || '');   // not a wrapper — take it as-is
  const close = lines.findIndex((l, i) => i > open && l.trim() === '---');
  const body = close < 0 ? lines.slice(open + 1) : lines.slice(open + 1, close);
  return body.join('\n').trim();
}

// ── The staged queue: row rendering, filtering, expanding ────────────────
//
// The queue holds the full list in memory after the desk renders. A person
// filtering it is asking "where is the thought about X", and they remember X
// by its CONTENT — "the checkout one" — not by the generated filename. So the
// filter matches both the label and the first line of the body. Bodies are
// fetched lazily and cached, because pulling 476 files over HTTP on every
// keystroke would be worse than the bug.

// T-06: the stale-fog nudge. A queued thought older than this many days has
// been waiting — it gets emphasised and carries the delta-or-discard door.
const STALE_AFTER_DAYS = 7;

/** How many days old a queued item is: mtime first (the fact the server
 *  knows — /list reports epoch SECONDS), the filename date as fallback.
 *  null when neither exists, so an unstatable item is never claimed stale. */
function _deskQueueAgeDays(f) {
  let ms = 0;
  const m = Number(f.modified);
  if (m) ms = m * 1000;
  if (!ms) {
    const d = (f.name || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (d) ms = Date.parse(d[1] + '-' + d[2] + '-' + d[3] + 'T00:00:00Z');
  }
  if (!ms) return null;
  return Math.floor((Date.now() - ms) / 86400000);
}

function _deskQueueRow(f) {
  const label = f.name.replace('.md', '').replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ');
  const day = (f.name.match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
  // T-06: stale items (> STALE_AFTER_DAYS) get the emphasis, the age chip,
  // and the "why is this still here" door — delta-or-discard. The door's
  // actions ride the SERVED routes the row already uses (GET /file to load,
  // DELETE /file to discard) — F8: nothing renders that cannot act.
  const age = _deskQueueAgeDays(f);
  const stale = age !== null && age > STALE_AFTER_DAYS;
  const wid = 'why-' + f.path.replace(/[^a-z0-9]/gi, '_');
  return `<div class="desk-queue-item" data-queue-path="${escHtml(f.path)}">
    <div class="desk-continue-row${stale ? ' desk-queue-stale' : ''}"
         data-queue-path="${escHtml(f.path)}" data-queue-name="${escHtml(f.name)}" data-queue-label="${escHtml(label)}">
      <span class="desk-queue-day">${escHtml(day)}${
        stale ? ` <span class="desk-queue-age" title="Waiting ${age} days">${age}d old</span>` : ''}</span>
      <span class="desk-queue-label">${escHtml(label)}</span>
      ${stale ? `<button class="btn btn-ghost btn-sm" onclick="_deskQueueWhy('${escHtml(f.path)}')"
          title="This thought has been waiting — name a delta to keep it, or let the fog go">
          ❓ Why is this still here?</button>` : ''}
      <button class="btn btn-ghost btn-sm" onclick="_deskLoadQueued('${escHtml(f.path)}')"
        aria-label="Load this staged thought">Load →</button>
      <button class="btn btn-ghost btn-sm" onclick="_deskDiscardQueued('${escHtml(f.path)}')"
        title="Delete from the queue" aria-label="Delete from the queue">🗑</button>
    </div>
    ${stale ? `<div class="desk-queue-why" id="${wid}" style="display:none">
      <div class="desk-queue-why-q">Why is this still here? Name the outcome delta
        that makes it worth keeping — or discard it and let the fog go.</div>
      <input type="text" class="form-input" id="${wid}-delta"
        placeholder="e.g. The team can decide X without waiting on Y…"
        onkeydown="if(event.key==='Enter')_deskQueueKeep('${escHtml(f.path)}')">
      <div class="desk-queue-why-row">
        <button class="btn btn-sm" onclick="_deskQueueKeep('${escHtml(f.path)}')">Keep it — load with this delta</button>
        <button class="btn btn-ghost btn-sm" onclick="_deskDiscardQueued('${escHtml(f.path)}')">Discard</button>
        <span id="${wid}-err" style="display:none;color:#dc2626;font-size:12px">Name the delta first — that is what makes it worth keeping.</span>
      </div>
    </div>` : ''}
  </div>`;
}

/** T-06: open/close the delta-or-discard panel on a stale row. */
function _deskQueueWhy(path) {
  const panel = document.getElementById('why-' + path.replace(/[^a-z0-9]/gi, '_'));
  if (!panel) return;
  panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
}

/** T-06 delta-or-discard: "keep" means the delta rides into the desk and the
 *  thought goes through the ONE creation path (deskSubmit -> /lenses/from-seed
 *  with outcome_delta). The queue file itself is never rewritten: the fog
 *  leaves the queue by becoming a lens, or by being discarded. */
async function _deskQueueKeep(path) {
  const wid = 'why-' + path.replace(/[^a-z0-9]/gi, '_');
  const el = document.getElementById(wid + '-delta');
  const err = document.getElementById(wid + '-err');
  const delta = ((el && el.value) || '').trim();
  if (!delta) { if (err) err.style.display = 'inline'; return; }
  if (err) err.style.display = 'none';
  await _deskLoadQueued(path, delta);
}

async function _deskQueueBody(path) {
  if (_deskQueue.bodies.has(path)) return _deskQueue.bodies.get(path);
  let text = '';
  try {
    const { content } = await apiGet('/file?path=' + encodeURIComponent(path));
    // Only the body, and only the first chunk — enough to match a phrase
    // against without holding 477 whole thoughts in memory.
    //
    // `_rawIngestBody` is the same unwrapper _deskLoadQueued uses. This
    // originally called a `_deskUnwrap` that does not exist, and the catch
    // below turned that ReferenceError into an empty string — so every one of
    // the 477 bodies silently cached as blank and content search matched
    // nothing, with no error anywhere. The catch now logs, because a filter
    // that quietly finds nothing is worse than one that fails visibly.
    text = _rawIngestBody(content).slice(0, 600).toLowerCase();
  } catch (e) {
    console.warn('queue: could not read ' + path + ' — ' + e.message);
    text = '';
  }
  _deskQueue.bodies.set(path, text);
  return text;
}

/** Re-render the list for the current filter. */
async function _deskQueueFilter(q) {
  const next = (q || '').trim().toLowerCase();
  // Typing a new filter starts at page 1; paging keeps its place.
  if (next !== _deskQueue.filter) _deskQueue.page = 1;
  _deskQueue.filter = next;
  const list = document.getElementById('desk-queue-list');
  if (!list) return;

  // A stale filter's scan must not repaint the list when it finally finishes.
  // Scanning 477 files took long enough that an earlier keystroke was still in
  // flight when the next one landed, and the older result overwrote the newer.
  const token = ++_deskQueue.scanToken;

  const all = _deskQueue.all;
  let items;
  if (_deskQueue.filter) {
    items = await _deskQueueMatches(_deskQueue.filter, token);
    if (token !== _deskQueue.scanToken) return;   // superseded
  } else {
    items = all;
  }

  // A filter starts from the first page: narrowing the list and then landing
  // on page 14 of the previous result set is disorienting.
  const total = items.length;
  const per = _deskQueue.per;
  const pages = Math.max(1, Math.ceil(total / per));
  if (_deskQueue.page > pages) _deskQueue.page = pages;
  const start = (_deskQueue.page - 1) * per;
  const pageItems = items.slice(start, start + per);

  list.innerHTML = pageItems.length
    ? pageItems.map(f => _deskQueueRow(f)).join('')
    : `<div class="desk-queue-empty">Nothing staged matches “${escHtml(_deskQueue.filter)}”.</div>`;

  const countEl = document.querySelector('[data-queue-count]');
  if (countEl) {
    countEl.textContent = _deskQueue.filter
      ? `${total} of ${all.length} match “${_deskQueue.filter}” · local only, never synced`
      : `${all.length} staged · oldest first · local only, never synced`;
  }

  const pager = document.getElementById('desk-queue-pager');
  if (pager) pager.innerHTML = _deskQueuePagerHtml(total);
}

/**
 * Find every queued item matching `needle`, by name OR by content.
 *
 * The bodies are fetched in BOUNDS of 40 at a time, and only for files not
 * already cached. Scanning 477 sequentially took longer than a person's pause
 * between keystrokes, which is how an older scan could repaint the list after
 * a newer one. Batching keeps it to a handful of round trips.
 */
async function _deskQueueMatches(needle, token) {
  const all = _deskQueue.all;
  const hits = [];
  const needBody = [];
  for (const f of all) {
    const name = (f.name || '').toLowerCase();
    const label = name.replace(/\.md$/, '').replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ');
    if (name.includes(needle) || label.includes(needle)) hits.push(f);
    else needBody.push(f);
  }
  if (!needle || !needBody.length) return hits;

  const BATCH = 40;
  for (let i = 0; i < needBody.length; i += BATCH) {
    if (token !== _deskQueue.scanToken) return hits;
    const slice = needBody.slice(i, i + BATCH);
    const bodies = await Promise.all(slice.map(f => _deskQueueBody(f.path)));
    slice.forEach((f, n) => { if (bodies[n].includes(needle)) hits.push(f); });
  }
  // Keep the queue's oldest-first order rather than name-then-content order.
  const order = new Map(all.map((f, n) => [f.path, n]));
  return hits.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));
}

/**
 * The pager: page size, page N of M, prev/next, and a jump.
 *
 * `total` is the number of items the CURRENT filter matched, not the queue
 * length -- so the pager describes what is on screen.
 */
function _deskQueuePagerHtml(total) {
  const per = _deskQueue.per;
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(_deskQueue.page, pages);
  const first = total === 0 ? 0 : (page - 1) * per + 1;
  const last = Math.min(total, page * per);

  const sizes = _DESK_QUEUE_PER_OPTIONS.map(n =>
    `<option value="${n}"${n === per ? ' selected' : ''}>${n}</option>`).join('');

  // All is offered only when it is a real choice; with a small queue it is
  // simply the current state, and offering it would be noise.
  const allSize = per === total && total > 0 ? '' :
    `<option value="all"${per >= total ? ' selected' : ''}>All</option>`;

  return `
    <div class="desk-queue-pager-row">
      <span class="desk-queue-range">${first}–${last} of ${total}</span>
      <label class="desk-queue-size">
        Show
        <select onchange="_deskQueueSetPer(this.value)">${sizes}${allSize}</select>
        per page
      </label>
    </div>
    <div class="desk-queue-pager-row">
      <button class="btn btn-ghost btn-sm" onclick="_deskQueuePage(1)"
        ${page === 1 ? 'disabled' : ''} aria-label="First page">« First</button>
      <button class="btn btn-ghost btn-sm" onclick="_deskQueuePage(${page - 1})"
        ${page === 1 ? 'disabled' : ''} aria-label="Previous page">‹ Prev</button>
      <span class="desk-queue-pageno">Page ${page} of ${pages}</span>
      <button class="btn btn-ghost btn-sm" onclick="_deskQueuePage(${page + 1})"
        ${page === pages ? 'disabled' : ''} aria-label="Next page">Next ›</button>
      <button class="btn btn-ghost btn-sm" onclick="_deskQueuePage(${pages})"
        ${page === pages ? 'disabled' : ''} aria-label="Last page">Last »</button>
    </div>`;
}

/** Go to a page, clamped to the available range. */
function _deskQueuePage(n) {
  _deskQueue.page = Math.max(1, n);
  _deskQueueFilter(_deskQueue.filter);
  const list = document.getElementById('desk-queue-list');
  // Bring the queue into view: clicking "Next" at the bottom of page 1 must
  // not leave the person staring at where they were.
  const card = document.querySelector('.desk-queue');
  if (card) card.scrollIntoView({ block: 'nearest' });
}

/** Change the page size and return to page 1 — page 7 of 20 is meaningless
 *  once the page size changes. */
function _deskQueueSetPer(v) {
  _deskQueue.per = v === 'all' ? Math.max(1, _deskQueue.all.length) : Number(v) || 20;
  _deskQueue.page = 1;
  _deskQueueFilter(_deskQueue.filter);
}

async function _deskLoadQueued(path, delta = '') {
  try {
    const { content } = await apiGet('/file?path=' + encodeURIComponent(path));
    const raw = _rawIngestBody(content);
    const name = path.split('/').pop().replace(/^\d{4}-\d{2}-\d{2}-/,'').replace(/\.md$/,'');
    // T-06: the delta-or-discard door hands its delta straight to the desk —
    // the same T-01 field, the same single creation path.
    _desk = { content: raw, type: 'unordered', lens: null, fileLoaded: name, unratified: false, delta: delta || '' };
    _contract = null;   // XW-04: a new thought on the Table parks no stale contract
    document.getElementById('topbar-title').textContent = 'Transmit';
    await renderDesk(document.getElementById('content-area'));
    // The old hint was "pick a lens to refract it, or stage it again", which
    // walked a person straight back into the picker they were trying to avoid.
    // Loading a thought is the FIRST step of crafting: the raw material is now
    // in front of you on the Table, which is where the work happens.
    toast('📥 Loaded — this is your raw material. Craft it below.');
    // Bring the input into view rather than leaving the person at the queue.
    const ta = document.getElementById('desk-content');
    if (ta) ta.focus({ preventScroll: true });
    ta?.scrollIntoView({ block: 'center' });
  } catch (e) {
    toast('Could not load that artifact: ' + e.message, true);
  }
}

async function _deskDiscardQueued(path) {
  const name = path.split('/').pop();
  if (!confirm(`Discard "${name.replace(/^\d{4}-\d{2}-\d{2}-/,'').replace(/\.md$/,'')}" from the queue?\n\nThis cannot be undone.`)) return;
  try {
    await apiFetch('/file?path=' + encodeURIComponent(path), { method: 'DELETE' });
    // A private artifact was never mirrored into source/, so nothing else to
    // clean up. A public one has an immutable source copy that DELETE cannot
    // reach — say so rather than pretending the delete was total.
    toast('🗑 Discarded from the queue' + (name.includes('-private') ? '' : ' (source copy retained)'));
    await renderDesk(document.getElementById('content-area'));
  } catch (e) {
    toast('Could not discard: ' + e.message, true);
  }
}

// Returns the staged artifact's path, or null. Callers that only want the toast
// ignore it; the interrogation handoff needs it, because the workflow re-reads
// the artifact from its path on every start and will not accept a preload.
async function deskStageOnly({ quiet = false } = {}) {
  // Ingest without processing. The Ingest page used to be the only way to
  // stop here; it is retired, so the desk owns this. Useful when raw thought
  // arrives faster than it can be lensed — hold it, refract it later.
  const errEl = document.getElementById('desk-error');
  const content = _desk.content.trim();
  errEl.textContent = '';
  if (!content) {
    if (!quiet) errEl.textContent = 'Add the raw thought first — even staged, it needs to be something.';
    return null;
  }

  let res = null;
  try {
    res = await ingestArtifact({
      type: _desk.type,
      title: autoName('seed'),
      content,
      is_private: _deskPrivate,
    });
  } catch (e) {
    if (!quiet) errEl.textContent = e.message;
    return null;
  }

  _desk = { content: '', type: 'unordered', lens: null, fileLoaded: null, unratified: false };
  _contract = null;   // XW-04: staging clears the desk's contract state with it
  _deskPrivate = false;
  // A quiet stage is a step inside another action (the interrogation handoff),
  // not a thing the human asked for — a toast about it would be noise.
  if (!quiet) toast('📥 Staged in the queue — refract it when you are ready');
  await renderDesk(document.getElementById('content-area'));
  return (res && (res.path || (res.artifact && res.artifact.path))) || null;
}

async function deskSubmit() {
  const cfg = LENS_CONFIGS[_desk.lens];
  const errEl = document.getElementById('desk-error');
  const content = _desk.content.trim();
  errEl.textContent = '';
  if (!content) { errEl.textContent = 'Add the raw thought first — the lens needs light to refract.'; return; }

  // XW-06: the gate keys on CONTRACT CONFIRMATION (yes + the clarity bar),
  // not on the outcome-delta field. The delta keeps flowing internally — the
  // input, the payload, and the persistence are untouched until XW-03 retires
  // the field from the human-facing surface. The override remains the only
  // bypass, and a lens opened through it is logged unratified below.
  const unrat = !!_desk.unratified;
  const delta = (_desk.delta || '').trim();   // T-01: flows internally for now
  if (!unrat) {
    const gate = _deskGateReason();
    if (gate) { errEl.textContent = gate; return; }
  }

  const lensKey = _desk.lens;
  const ingType = _desk.type;

  // 1. Ingest the fog into the unprocessed queue — through the ONE shared
  //    path (F9), with the desk's own visible private decision.
  let ing;
  try {
    ing = await ingestArtifact({
      type: ingType,
      title: autoName(cfg.seedWord),
      content,
      is_private: _deskPrivate,
    });
  } catch (e) { errEl.textContent = e.message; return; }

  // 2. Create the lens item from the ingested artifact
  let r;
  try {
    // R-02: the ONE generation route — the lens is a field, not a route shape.
    r = await apiPost(cfg.endpoint, { lens: lensKey, title: autoName(cfg.seedWord), seed: ing.path, outcome_delta: delta, unratified: unrat });
  } catch (e) { errEl.textContent = e.message; return; }
  if (!r.ok) { errEl.textContent = r.message || 'Could not create the lens item.'; return; }

  // 3. Clear the desk and launch straight into the workflow chat (no wizard)
  const lensPath = r.path;
  const lensTitle = lensPath.split('/').pop().replace('.md','').replace(/^\d{4}-\d{2}-\d{2}-/,'');
  _desk = { content: '', type: 'unordered', lens: null, fileLoaded: null, delta: '', unratified: false };
  _contract = null;   // XW-04: a committed lens consumed its contract
  _deskPrivate = false;   // F9: private decision resets with the desk
  toast('✅ ' + cfg.noun + ' created');
  renderWorkflowChat(document.getElementById('content-area'), {
    title:         cfg.noun + ' Workflow',
    workflowId:    cfg.defaultWorkflow || 'ad-hoc',
    lensKey:       lensKey,
    artifactPath:  lensPath,
    gibberishPath: ing.path,
    artifactTitle: lensTitle,
    subAssets:     [],
    outcomeDelta:  delta,   // T-01: rides into the session so the delta is
                            // visible through the draft-to-active transition
    agentGreeting: 'Your ' + cfg.noun.toLowerCase() + ' is created at `' + lensPath +
      '`. Checkpoint-A ratification object: “' + delta + '”. Loading the seed…' +
      (unrat ? ' Note: the desk gate was overridden — this lens is marked unratified.' : ''),
  });
}

// ── (Legacy dwell-bar dashboard removed in the F7 redesign — the front door
//    is the refraction desk now. See lenscraft/04-ui-friction-audit.md.) ──

function updateBadges(s) {
  // Badges now come straight from GET /lenses (single source of truth).
  //
  // A badge count of 0 is a real count, not "no data". `b.x || '–'` rendered a
  // dash for every empty lens, so a fresh install showed three dashes where it
  // should have shown three zeros. Only null/undefined/'' mean "not loaded".
  //
  // O-01: the sidebar has ONE Lens Library item, so its badge is the total
  // across whatever lenses /lenses reports — summed, not hardcoded to the
  // founding three.
  const b = s.badges || {};
  const vals = Object.values(b).filter(v => v !== null && v !== undefined && v !== '');
  const total = vals.length ? vals.reduce((sum, v) => sum + Number(v), 0) : null;
  document.getElementById('badge-lenses').textContent = total === null ? '–' : String(total);
}

// ── F9: one ingest path, one private decision ──────────────────────────────
// Three surfaces (Refraction Desk, Ingest page, wizard quick-ingest) each
// used to build their own /ingest payload — and had already silently
// diverged: two hardcoded is_private:false, dropping the privacy boundary
// the user never saw. F17 retired two of the three; the survivor is the
// Transmit, and it still has exactly one builder.
//
// Per-surface private state; each owns a visible control.
// F17 retired both the wizard and the standalone Ingest page, so Transmit
// is the only ingest surface left and this is its flag.
let _deskPrivate = false;

async function ingestArtifact({ type, title, content, is_private }) {
  if (!content || !content.trim()) throw new Error('Content cannot be empty.');
  if (!title   || !title.trim())   throw new Error('Please add a title.');
  return apiPost('/ingest', {
    type, title: title.trim(), content: content.trim(), is_private: !!is_private,
  });
}

// Shared dropped-file loader — every ingest surface reads files the same way
// (F9: three inline FileReader copies were the raw material the drift came
// from; one loader means they can't diverge again).
function readTextFile(file, onLoad) {
  const reader = new FileReader();
  reader.onload = e => onLoad(e.target.result, file);
  reader.onerror = () => toast('Could not read file.', true);
  reader.readAsText(file);
}

// F21: extensions that are text as stored. Anything outside this set is
// BINARY and must go through ingestDocument() as raw bytes — reading a .docx
// or .pdf as text and shipping those "characters" to the server is how you
// end up with mojibake in the vault and no idea why.
const _TEXT_EXT = /\.(md|markdown|txt|text|csv|tsv|json|log|ya?ml|html?|rtf)$/i;

// True when the file needs the document reader rather than a text read.
function _isBinaryDocument(name) {
  return !_TEXT_EXT.test(name || '');
}

// Upload a document for server-side extraction. Returns the parsed response,
// or throws with the server's own explanation so the surface can show the
// human what to do next rather than a generic failure.
async function ingestDocument(file, { is_private, type, stage = true } = {}) {
  if (!file) throw new Error('No file selected.');

  // Read as ArrayBuffer: the bytes must survive the trip intact.
  const buf = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = e => resolve(e.target.result);
    r.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    r.readAsArrayBuffer(file);
  });

  // stage=false is the read-only path (chat attachments): the server returns
  // the extracted text without filing an artifact, so attaching a document to
  // a message does not create a file in the vault behind the user's back.
  const url = stage ? '/prism/api/ingest-document' : '/prism/api/extract-document';

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
      'X-Private': is_private ? 'true' : 'false',
      'X-Artifact-Type': type || '',
    },
    body: buf,
  });

  let body = null;
  try { body = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok) {
    // Surface the server's reason verbatim — it is written for the human,
    // and it is the only thing that tells someone with a scanned PDF what
    // to do next. A generic "upload failed" would be strictly less useful.
    throw new Error((body && body.error) || `Upload failed (${res.status}).`);
  }
  return body;
}

// ── Knowledge ──────────────────────────────────────────────────────────────

async function renderKnowledge(area) {
  const tree = await apiGet('/tree');
  const knowledgeNode = tree.find(n => n.name === 'knowledge');

  area.innerHTML = `<div class="split-layout">
    <div class="tree-panel">
      <h3>Knowledge Base</h3>
      <div id="knowledge-tree"></div>
    </div>
    <div class="view-panel" id="knowledge-content">
      <div class="empty-state">
        <div class="es-icon">📚</div>
        <p style="max-width:320px;text-align:center">Select a file to view or edit.<br>
        <span style="font-size:12px;color:var(--text-secondary)">Product · Process · Research · Resources · Integrations</span></p>
      </div>
    </div>
  </div>`;

  const treeEl = document.getElementById('knowledge-tree');
  if (knowledgeNode) renderTreeNode(treeEl, knowledgeNode.children || [], 'knowledge-content');
  else treeEl.innerHTML = '<div style="padding:8px;font-size:12px;color:var(--text-secondary)">No files yet.</div>';
}

async function renderWorkflows(area) {
  const tree = await apiGet('/tree');
  const wfNode = tree.find(n => n.name === 'workflows');

  area.innerHTML = `<div class="split-layout">
    <div class="tree-panel">
      <h3>Workflows</h3>
      <div id="workflows-tree"></div>
    </div>
    <div class="view-panel" id="workflows-content">
      <div class="empty-state">
        <div class="es-icon">⚙️</div>
        <p style="max-width:340px;text-align:center">Select a workflow to view its definition.<br>
        <span style="font-size:12px;color:var(--text-secondary)">Skills · Documents · Products · Integrations</span></p>
      </div>
    </div>
  </div>`;

  const treeEl = document.getElementById('workflows-tree');
  if (!wfNode) {
    treeEl.innerHTML = '<div style="padding:8px;font-size:12px;color:var(--text-secondary)">No workflows yet.</div>';
    return;
  }

  // Render workflow folders with ⚙️ icon, files with 📄
  renderWorkflowTree(treeEl, wfNode.children || []);
}

function renderWorkflowTree(container, nodes) {
  nodes.forEach(node => {
    const el = document.createElement('div');
    if (node.type === 'dir') {
      const label = node.name.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      el.innerHTML = `<div class="tree-item is-dir"><span class="t-icon">⚙️</span>${label}</div>`;
      const children = document.createElement('div');
      children.className = 'tree-children';
      el.querySelector('.tree-item').addEventListener('click', () => {
        children.style.display = children.style.display === 'none' ? 'block' : 'none';
      });
      renderWorkflowTree(children, node.children || []);
      el.appendChild(children);
      // Auto-expand top-level workflow folders
      children.style.display = 'block';
    } else {
      const label = node.name.replace('.md', '');
      el.innerHTML = `<div class="tree-item"><span class="t-icon">📄</span>${label}</div>`;
      el.querySelector('.tree-item').addEventListener('click', async (e) => {
        document.querySelectorAll('.tree-item').forEach(t => t.classList.remove('active'));
        e.currentTarget.classList.add('active');
        await openWorkflowFile(node.path);
      });
    }
    container.appendChild(el);
  });
}

async function openWorkflowFile(relPath) {
  const panel = document.getElementById('workflows-content');
  panel.innerHTML = '<div class="loading-block"><div class="spinner"></div></div>';
  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(relPath)}`);
    // Parse frontmatter header lines (top of file, before ---)
    const lines = content.split('\n');
    const meta = {};
    for (const line of lines) {
      const m = line.match(/^\*\*([^*]+):\*\*\s*(.+)/);
      if (!m) break;
      meta[m[1].trim().toLowerCase()] = m[2].trim();
    }
    const bodyStart = lines.findIndex(l => l.startsWith('---'));
    const body = bodyStart >= 0 ? lines.slice(bodyStart + 1).join('\n') : content;

    const headerHtml = meta['name'] ? `
      <div class="card" style="margin-bottom:16px;border-left:3px solid var(--accent)">
        <h3 style="margin:0 0 6px">${meta['name']}</h3>
        ${meta['description'] ? `<p style="margin:0 0 8px;color:var(--text-secondary)">${meta['description']}</p>` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:8px;font-size:12px">
          ${_wfRunnerBadge(relPath)}
          ${meta['for lenses'] ? `<span class="badge">🔍 ${meta['for lenses']}</span>` : ''}
          ${meta['type'] ? `<span class="badge">⚡ ${meta['type']}</span>` : ''}
        </div>
        ${meta['skills'] ? `<div style="margin-top:8px;font-size:12px;color:var(--text-secondary)"><strong>Skills:</strong> ${meta['skills']}</div>` : ''}
        ${meta['documents'] ? `<div style="margin-top:4px;font-size:12px;color:var(--text-secondary)"><strong>Documents:</strong> ${meta['documents']}</div>` : ''}
        ${meta['integrations'] ? `<div style="margin-top:4px;font-size:12px;color:var(--text-secondary)"><strong>Integrations:</strong> ${meta['integrations']}</div>` : ''}
      </div>` : '';

    renderFileViewer(panel, relPath, content, 'workflows-content');
    // Prepend the rich header before the rendered markdown
    if (headerHtml) panel.insertAdjacentHTML('afterbegin', headerHtml);
  } catch (e) {
    panel.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
  }
}

// ── Runner status (D) ──────────────────────────────────────────────────────
// A workflow definition is not a runnable workflow. Since the Lens Wizard's
// step-3 picker is retired, the Workflows view is the only place a reader
// learns which definitions actually have a runner in app.js — so it says so
// explicitly. A definition without a runner is labelled, not silently listed
// as if it worked (GN-005: declaring the missing focal point).
//
// This is the same door-state discipline F8 applied to the integration
// option: a workflow becomes runnable when its runner is written, and the
// badge clears by itself because both sides read _WF_RUNNERS.
//
// NOTE on the title text: it is built as a single-line string deliberately.
// Splitting it across source lines with a trailing `+` puts a literal newline
// INSIDE the HTML attribute, and the browser then ends the attribute value at
// the line break — so the tooltip silently truncates. Only a rendered DOM
// shows this; the source reads fine. (F19 caught it.)

const _WF_NOT_RUNNABLE_TITLE =
  'Defined in the vault, but app.js has no runner for it yet — Transmit ' +
  'cannot launch it. Writing the runner makes it runnable.';

function _wfIdFromPath(relPath) {
  // workflows/<id>/README.md  ->  <id>
  const m = String(relPath || '').match(/^workflows\/([^/]+)\//);
  return m ? m[1] : '';
}

function _wfRunnerBadge(relPath) {
  const id = _wfIdFromPath(relPath);
  if (!id) return '';
  if (_wfHasRunner(id)) {
    return `<span class="badge ok" title="app.js has a runner for this workflow">▶ runnable</span>`;
  }
  return `<span class="badge warn" title="${escHtml(_WF_NOT_RUNNABLE_TITLE)}">` +
    `⚠️ defined, not yet runnable</span>`;
}

function renderTreeNode(container, nodes, contentId) {
  nodes.forEach(node => {
    const el = document.createElement('div');
    if (node.type === 'dir') {
      el.innerHTML = `<div class="tree-item is-dir"><span class="t-icon">📁</span>${node.name}</div>`;
      const children = document.createElement('div');
      children.className = 'tree-children';
      children.style.display = 'none';
      el.querySelector('.tree-item').addEventListener('click', () => {
        children.style.display = children.style.display === 'none' ? 'block' : 'none';
      });
      renderTreeNode(children, node.children || [], contentId);
      el.appendChild(children);
      // Auto-expand first level
      children.style.display = 'block';
    } else {
      el.innerHTML = `<div class="tree-item"><span class="t-icon">📄</span>${node.name.replace('.md','')}</div>`;
      el.querySelector('.tree-item').addEventListener('click', async (e) => {
        document.querySelectorAll('.tree-item').forEach(t => t.classList.remove('active'));
        e.currentTarget.classList.add('active');
        await openFile(node.path, contentId);
      });
    }
    container.appendChild(el);
  });
}

// ── File viewer / editor ───────────────────────────────────────────────────

async function openFile(relPath, contentId) {
  _currentFile = relPath;
  _editMode = false;
  const panel = document.getElementById(contentId);
  panel.innerHTML = '<div class="loading-block"><div class="spinner"></div></div>';

  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(relPath)}`);
    renderFileViewer(panel, relPath, content, contentId);
  } catch (e) {
    panel.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
  }
}

function _extractMethodPointer(content) {
  // Resolved pointer: **Crafting method:** [label](path)
  const m = content.match(/\*\*Crafting method:\*\*\s*\[([^\]]+)\]\(([^)]+)\)/);
  if (m) return { label: m[1], path: m[2] };
  // Honest pre-LCM mark: no affordance to offer (GN-006)
  if (/\*\*Crafting method:\*\*\s*not recorded/i.test(content)) return { pre: true };
  return null;
}

async function openCraftingMethod(lensRelPath, contentId) {
  // Crafting methods are historical assets — read-only by design. The only
  // live affordances here are viewing and going back.
  const panel = document.getElementById(contentId);
  panel.innerHTML = '<div class="loading-block"><div class="spinner"></div></div>';
  try {
    const lensDoc = await apiGet(`/file?path=${encodeURIComponent(lensRelPath)}`);
    const ptr = _extractMethodPointer(lensDoc.content);
    if (!ptr || !ptr.path) { toast('No crafting method recorded for this lens.', true); return; }
    const { content } = await apiGet(`/method?path=${encodeURIComponent(ptr.path)}`);
    panel.innerHTML = `
      <div class="editor-toolbar">
        <span class="editor-filename">${escHtml(ptr.path)}</span>
        <button class="btn btn-ghost btn-sm" onclick="openFile('${lensRelPath}','${contentId}')">← Back to lens</button>
        <span class="badge" style="font-size:11px">📜 historical asset — read-only</span>
      </div>
      <div class="md-viewer">${renderMarkdown(content)}</div>`;
  } catch (e) {
    panel.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
  }
}

function renderFileViewer(panel, relPath, content, contentId) {
  const lensMap = {
    hypotheses:      'hypotheses',
    requirements:    'requirements',
    rationalizations:'rationalizations',
  };
  const topFolder = relPath.split('/')[0];
  const isLens    = topFolder in lensMap && !relPath.includes('_template');

  // F-provenance: method button only when the pointer resolves to a real
  // path (GN-006 — pre-LCM lenses get no dead button).
  const methodPtr = _extractMethodPointer(content);
  const methodBtn = methodPtr && methodPtr.path
    ? `<button class="btn btn-ghost btn-sm" onclick="openCraftingMethod('${relPath}','${contentId}')">📜 Crafting method</button>`
    : '';

  const emitBtn = isLens
    ? `<button class="btn btn-sm" style="background:#f0fdf4;color:#15803d;border:1px solid #bbf7d0"
         onclick="confirmEmit('${relPath}','${topFolder}','${contentId}')">⬡ Emit &amp; Archive</button>`
    : '';

  const actionBtns = isLens
    ? `${emitBtn}
       <button class="btn btn-primary btn-sm" onclick="continueWorkflow('${relPath}','${topFolder}','${contentId}')">▶ Continue Workflow</button>
       ${methodBtn}
       <button class="btn btn-ghost btn-sm" style="color:#dc2626;border-color:#fca5a5"
         onclick="confirmDeleteThought('${relPath}','${topFolder}','${contentId}')">🗑 Delete</button>`
    : `${emitBtn}
       ${methodBtn}
       <button class="btn btn-ghost btn-sm" id="edit-toggle-btn" onclick="toggleEdit('${relPath}','${contentId}')">✏️ Edit</button>
       <button class="btn btn-primary btn-sm" id="save-btn" style="display:none" onclick="saveFile('${relPath}','${contentId}')">💾 Save</button>
       <button class="btn btn-ghost btn-sm" id="cancel-btn" style="display:none" onclick="openFile('${relPath}','${contentId}')">Cancel</button>`;

  panel.innerHTML = `
    <div class="editor-toolbar">
      <span class="editor-filename">${relPath}</span>
      ${actionBtns}
    </div>
    <div id="file-view-area">
      <div class="md-viewer" id="md-rendered">${renderMarkdown(content)}</div>
      <textarea class="md-editor" id="md-raw" style="display:none">${escHtml(content)}</textarea>
    </div>`;
}

function toggleEdit(relPath, contentId) {
  _editMode = !_editMode;
  document.getElementById('md-rendered').style.display = _editMode ? 'none' : 'block';
  document.getElementById('md-raw').style.display      = _editMode ? 'block' : 'none';
  document.getElementById('edit-toggle-btn').style.display = _editMode ? 'none' : 'inline-flex';
  document.getElementById('save-btn').style.display    = _editMode ? 'inline-flex' : 'none';
  document.getElementById('cancel-btn').style.display  = _editMode ? 'inline-flex' : 'none';
}

async function saveFile(relPath, contentId) {
  const content = document.getElementById('md-raw').value;
  try {
    await apiPost('/file', { path: relPath, content });
    toast('✅ Saved');
    await openFile(relPath, contentId);
  } catch (e) {
    toast(e.message, true);
  }
}

// ── Continue Workflow ───────────────────────────────────────────────────────

async function continueWorkflow(relPath, lensKey, contentId) {
  const cfg    = LENS_CONFIGS[lensKey] || {};
  const name   = relPath.split('/').pop().replace('.md','').replace(/-/g,' ');
  const wfName = cfg.defaultWorkflow
    ? cfg.defaultWorkflow.replace(/-/g,' ').replace(/\b\w/g, c => c.toUpperCase())
    : `${cfg.noun || 'Lens'} Workflow`;

  // T-03: warn at invoke time in the UI — a mismatch toast is shown, then
  // the workflow opens anyway. Warn, never block.
  try {
    const cap = await apiGet(`/capability?lens=${encodeURIComponent(lensKey)}&path=${encodeURIComponent(relPath)}`);
    if (cap.warning) toast('⚠️ ' + cap.warning, true);
  } catch { /* a missing check must never block the workflow */ }

  // T-01: pick the outcome delta back up from the lens front matter so the
  // resumed session carries it through the draft-to-active transition.
  let outcomeDelta = null;
  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(relPath)}`);
    outcomeDelta = parseMarkdownMeta(content).outcome_delta || null;
  } catch { /* the workflow opens regardless */ }

  renderWorkflowChat(document.getElementById('content-area'), {
    title:         wfName,
    workflowId:    cfg.defaultWorkflow || 'ad-hoc',
    lensKey:       lensKey,
    artifactPath:  relPath,
    artifactTitle: name,
    subAssets:     [],
    outcomeDelta:  outcomeDelta,
    agentGreeting: `Resuming workflow for **"${name}"** (\`${relPath}\`).` +
      (outcomeDelta ? `\n\nCheckpoint-A ratification object: “${outcomeDelta}”.` : '') +
      `\n\nReading artifact… one moment.`,
    resuming:      true,
  });
}

// ── Delete Thought ──────────────────────────────────────────────────────────

function confirmDeleteThought(relPath, lensKey, contentId) {
  const name  = relPath.split('/').pop().replace('.md','').replace(/-/g,' ');
  const panel = document.getElementById(contentId);
  panel.innerHTML = `
    <div style="max-width:480px">
      <div class="card" style="border-color:#dc2626;background:#fef2f2">
        <div style="font-size:20px;margin-bottom:10px">🗑 Delete this thought?</div>
        <h3 style="font-size:15px;font-weight:700;margin-bottom:8px">${escHtml(name)}</h3>
        <p style="font-size:13.5px;color:#7f1d1d;line-height:1.6;margin-bottom:20px">
          This will permanently delete <code>${escHtml(relPath)}</code> from Prism.<br>
          This action <strong>cannot be undone</strong>. The file will not be archived.
        </p>
        <div style="display:flex;gap:10px">
          <button class="btn btn-sm" style="background:#dc2626;color:#fff;border:none"
            onclick="deleteThought('${relPath}','${lensKey}')">Yes, delete permanently</button>
          <button class="btn btn-ghost btn-sm"
            onclick="openFile('${relPath}','${contentId}')">Cancel — keep it</button>
        </div>
      </div>
    </div>`;
}

async function deleteThought(relPath, lensKey) {
  try {
    const data = await apiFetch(`/file?path=${encodeURIComponent(relPath)}`, { method: 'DELETE' });
    // F3: session sidecars die with their lens — no ghost paused entries.
    for (const suffix of ['-pause.md', '-chat.md', '-session.json']) {
      const sidecar = relPath.replace(/\.md$/, suffix);
      await apiFetch(`/file?path=${encodeURIComponent(sidecar)}`, { method: 'DELETE' }).catch(() => {});
    }
    toast('🗑 Thought deleted');
    const cfg = LENS_CONFIGS[lensKey] || {};
    if (cfg.navKey) await renderView(cfg.navKey);
  } catch(e) {
    toast(e.message, true);
  }
}



async function confirmEmit(relPath, lens, contentId) {
  const lensLabels = {
    hypotheses:      { noun: 'Hypothesis',     seed: 'Epiphany' },
    requirements:    { noun: 'Requirement',    seed: 'Genesis'  },
    rationalizations:{ noun: 'Rationalization',seed: 'Gibberish'},
  };
  const cfg   = lensLabels[lens] || { noun: 'Item', seed: '' };
  const name  = relPath.split('/').pop().replace('.md','').replace(/^\d{4}-\d{2}-\d{2}-/,'').replace(/-/g,' ');
  const panel = document.getElementById(contentId);

  // T-04 (Component 7 — where the light lands next): the output-handling
  // row. Doors render ONLY when the backend services them (F8): the Send-to-
  // agent door needs an active, keyed agent from /agent-configs; the Chain
  // door needs at least one other workflow from /workflows. File it is the
  // default focal point (05-delivery-channels) and IS the Confirm action —
  // no separate handler, no dead door.
  let usableAgents = [];
  try {
    const ac = await apiGet('/agent-configs');
    usableAgents = (ac.agents || []).filter(a => a.status === 'active' && a.has_key && !a.error);
  } catch { /* not serviced -> door not offered */ }
  let nextWorkflows = [];
  try {
    const wfs = await apiGet('/workflows');
    const current = (LENS_CONFIGS[lens] || {}).defaultWorkflow;
    nextWorkflows = (wfs || []).filter(w => w.id !== current);
  } catch { /* not serviced -> door not offered */ }

  // The concrete File-it destination, computed the way /emit computes it:
  // the filename as-is when it starts with a date, else date-prefixed.
  const stem = relPath.split('/').pop().replace(/\.md$/, '');
  const emissionName = /^\d{4}-\d{2}-\d{2}/.test(stem)
    ? stem : `${new Date().toISOString().slice(0, 10)}-${stem}`;

  const sendDoor = usableAgents.length ? `
      <button class="emit-door" onclick="_emitSendToAgent('${relPath}','${lens}','${contentId}')"
        title="File the output as a prepared prompt, then hand it to the configured agent (channel 2 — filesystem handoff)">
        <span class="emit-door-name">🤖 Send to agent</span>
        <span class="emit-door-dest">→ ${escHtml(usableAgents[0].title)} — filed as a prompt first</span>
      </button>` : '';
  const chainDoor = nextWorkflows.length ? `
      <button class="emit-door" onclick="_emitChainNext('${relPath}','${lens}','${contentId}')"
        title="Hand this output to the next lens — the queued next step (GN-009)">
        <span class="emit-door-name">🔗 Chain to next lens</span>
        <span class="emit-door-dest">→ pick from ${nextWorkflows.length} workflow${nextWorkflows.length === 1 ? '' : 's'}, output pre-loaded</span>
      </button>` : '';
  // T-05: the deep link INTO the ledger — scoped by this lens, rows link
  // back here. The /ledger route is always serviced, so this door always
  // renders (F8: it is never dead).
  const ledgerDoor = `
      <button class="emit-door" onclick="_ledgerOpen('${lens}')"
        title="See where this lens's light landed — the read-only ledger over emissions/, decisions/ and archive/">
        <span class="emit-door-name">📒 View in ledger</span>
        <span class="emit-door-dest">→ scoped to ${lens} — ledger rows link back to this card</span>
      </button>`;

  panel.innerHTML = `
    <div style="max-width:520px">
      <div class="card" style="border-color:#15803d;background:#f0fdf4">
        <div style="font-size:20px;margin-bottom:10px">⬡ Emit &amp; Archive</div>
        <h3 style="font-size:16px;font-weight:700;margin-bottom:8px">${cfg.noun}: ${name}
          <!-- XW-07: the format FACT — a chip, not a control. The registry
               has one member; while it does, no format selector exists
               (R-03 generalized, F8/GN-006). "Expose as MCP resource" would
               be a CHANNEL door (T-04 shape), never a format option here. -->
          <span class="emit-format-chip"
            title="Emission records are markdown — the format registry's one member (XW-07). This chip states a fact; there is no format choice here.">markdown</span>
        </h3>
        <p style="font-size:13.5px;color:var(--text-secondary);margin-bottom:20px;line-height:1.6">
          This ${cfg.noun.toLowerCase()} will exit Prism. Its file and the associated
          ${cfg.seed} artifact will be moved to
          <code style="font-size:12px;background:#dcfce7;padding:2px 6px;border-radius:4px">archive/${lens}/</code>
          and removed from the active workspace.
          <br><br>
          <strong>This cannot be undone from the UI.</strong> Files will be in the archive folder.
        </p>
        <div class="form-group" style="margin-bottom:16px">
          <label class="form-label">Emission note <span style="font-weight:400;color:var(--text-secondary)">(optional — what came out of this?)</span></label>
          <textarea class="form-textarea" id="emit-note" style="min-height:80px"
            placeholder="e.g. Converted to Jira epic PROD-142 · Sent to eng lead for review · Informed Q3 roadmap decision"></textarea>
        </div>

        <!-- T-04: the output-handling row (Component 7) — where the light
             lands next, with each door's concrete destination. -->
        <div class="emit-handling">
          <div class="form-label" style="font-size:12.5px">Where the light lands next</div>
          <div class="emit-door-row">
            <div class="emit-door emit-door-default">
              <span class="emit-door-name">📁 File it <span class="emit-default-tag">default</span></span>
              <span class="emit-door-dest">→ archive/${lens}/${emissionName}/ — the focal point (05-delivery-channels)</span>
            </div>
            ${sendDoor}
            ${chainDoor}
            ${ledgerDoor}
          </div>
          ${_emitJudgeLine(relPath)}
        </div>

        <div style="display:flex;gap:10px">
          <button class="btn btn-ghost" onclick="openFile('${relPath}','${contentId}')">Cancel</button>
          <button class="btn btn-sm" style="background:#15803d;color:#fff;padding:7px 16px;font-size:13px"
            title="Files it — the default door"
            onclick="emitAndArchive('${relPath}','${lens}','${contentId}')">⬡ File it — Emit &amp; Archive</button>
        </div>
      </div>
    </div>`;
}

// T-04: WHO judged this output (F26) — shown on the emission card when a
// judgment is on record for it. Unjudged is stated honestly; it is never a
// pass and never a fabricated judge.
function _emitJudgeLine(relPath) {
  const v = (_chat && _chat.artifactPath === relPath && _chat.messages)
    ? [..._chat.messages].reverse().find(m => m.verify) : null;
  const res = v && v.verify ? v.verify.judgment : null;
  if (!res) {
    return `<div class="emit-judge emit-judge-none">⚖ No judgment on record for this output — nobody judged it. Unjudged is honest; it is never a pass.</div>`;
  }
  const j = res.judgment || {};
  const who = j.agent_title || j.agent || 'the agent';
  const lbl = { at_threshold: 'at threshold', below_threshold: 'below threshold', uncertain: 'uncertain' }[res.verdict] || res.verdict || 'judged';
  return `<div class="emit-judge">⚖ Judged by <strong>${escHtml(who)}</strong> — ${escHtml(lbl)}${res.threshold ? ` (${escHtml(String(res.threshold))}% bar)` : ''}.</div>`;
}

// T-04 door: Send to agent. Channel 2 (filesystem handoff —
// 05-delivery-channels): the output is filed as a prepared prompt FIRST
// (/prompt — the handoff becomes provable), named for the configured agent.
// The agent list is the backend's own; the door only rendered because
// /agent-configs serviced one (F8), and it re-checks at click time.
async function _emitSendToAgent(relPath, lens, contentId) {
  try {
    const ac = await apiGet('/agent-configs');
    const usable = (ac.agents || []).filter(a => a.status === 'active' && a.has_key && !a.error);
    if (!usable.length) {
      toast('No agent is configured any more — the door is not offered.', true);
      await confirmEmit(relPath, lens, contentId);
      return;
    }
    const agent = usable[0];
    const { content } = await apiGet(`/file?path=${encodeURIComponent(relPath)}`);
    const r = await apiPost('/prompt', {
      prompt: content,
      lens:   lens,
      step:   'emission',
      title:  relPath.split('/').pop().replace(/\.md$/, ''),
    });
    toast(`✅ ${agent.title} — output filed for it at vault/${r.path}`);
  } catch (e) { toast(e.message, true); }
}

// T-04 door: Chain to next lens — the queued next step (GN-009: the machine
// prepares, the human steers). The picker lists the concrete next lenses
// from /workflows (the same list Option C uses); a pick files the handoff
// prompt (/prompt) and launches that workflow with the output pre-loaded.
async function _emitChainNext(relPath, lens, contentId) {
  try {
    const wfs = await apiGet('/workflows');
    const current = (LENS_CONFIGS[lens] || {}).defaultWorkflow;
    const others = (wfs || []).filter(w => w.id !== current);
    if (!others.length) { toast('No other workflows to chain to.', true); return; }
    const panel = document.getElementById(contentId);
    panel.innerHTML = `
      <div style="max-width:560px">
        <div class="card">
          <h3 style="font-size:16px;font-weight:700;margin-bottom:6px">Chain to next lens</h3>
          <p style="font-size:13.5px;color:var(--text-secondary);margin-bottom:16px">
            This output will be pre-loaded as the input to whichever you pick —
            and the handoff is filed as a prompt first, so it is provable.
          </p>
          ${others.map(w => `
            <button class="desk-door" data-wf="${escHtml(w.id)}"
              onclick="_emitChainSend('${relPath}','${lens}','${contentId}','${escHtml(w.id)}')"
              style="flex-direction:column;align-items:flex-start;gap:2px;width:100%;text-align:left;margin-bottom:8px">
              <span style="font-weight:600">${escHtml(w.name)}</span>
              <span style="font-size:11.5px;color:var(--text-secondary);font-weight:400">${escHtml(w.description || '')}</span>
            </button>`).join('')}
          <button class="btn btn-ghost btn-sm" onclick="confirmEmit('${relPath}','${lens}','${contentId}')"
            style="margin-top:8px">← Back to the emission card</button>
        </div>
      </div>`;
  } catch (e) { toast(e.message, true); }
}

async function _emitChainSend(relPath, lens, contentId, workflowId) {
  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(relPath)}`);
    const r = await apiPost('/prompt', {
      prompt: content,
      lens:   workflowId,
      step:   'chain',
      title:  relPath.split('/').pop().replace(/\.md$/, ''),
    });
    toast(`🔗 Handoff filed at vault/${r.path} — chaining to ${workflowId}`);
    const cfg = LENS_CONFIGS[lens] || {};
    renderWorkflowChat(document.getElementById('content-area'), {
      title:         cfg.noun ? cfg.noun + ' Workflow' : 'Workflow',
      workflowId:    workflowId,
      lensKey:       lens,
      artifactPath:  relPath,
      artifactTitle: relPath.split('/').pop().replace('.md','').replace(/^\d{4}-\d{2}-\d{2}-/,'').replace(/-/g,' '),
      subAssets:     [],
      agentGreeting: `Chaining this output to the **${workflowId}** workflow. Loading the input…`,
    });
  } catch (e) { toast(e.message, true); }
}async function emitAndArchive(relPath, lens, contentId) {
  const note = document.getElementById('emit-note')?.value.trim() || '';
  const btn  = document.querySelector('[onclick*="emitAndArchive"]');
  if (btn) { btn.textContent = 'Archiving…'; btn.disabled = true; }

  try {
    // Append emission note to the file before archiving
    if (note) {
      const { content } = await apiGet(`/file?path=${encodeURIComponent(relPath)}`);
      const date = new Date().toISOString().slice(0,10);
      const updated = content.trimEnd() + `\n\n---\n\n## Emission Note\n\n> ${date}: ${note}\n`;
      await apiPost('/file', { path: relPath, content: updated });
    }

    const r = await apiPost('/emit', { lens, path: relPath });
    toast(`⬡ Emitted successfully`);
    await nav(null, 'dashboard');
  } catch(e) {
    toast(e.message, true);
    if (btn) { btn.textContent = '⬡ Confirm Emit & Archive'; btn.disabled = false; }
  }
}

function escHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function autoName(seedWord) {
  const pool = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const guid5 = Array.from({length: 5}, () => pool[Math.floor(Math.random() * pool.length)]).join('');
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const now = new Date();
  const day   = String(now.getDate()).padStart(2, '0');
  const month = months[now.getMonth()];
  return `${guid5}-${seedWord}-${day}${month}${now.getFullYear()}`;
}

// ── The one door ───────────────────────────────────────────────────────────
// Creating a lens happens at Transmit, nowhere else. These views are
// for working on lenses that already exist — opening one, continuing its
// workflow, emitting or deleting it. The wizard that used to sit behind the
// "＋ New …" buttons is retired; the desk is the single entry point.
//
// The pointer is a link rather than a second creation path on purpose: a lens
// view must still hand the human a next action (GN-006), and "go to the door"
// is one, but it does not re-scatter entry points.

function _craftingTablePointer(noun) {
  return `<button class="btn btn-primary" style="margin-top:16px" onclick="gotoView('dashboard')">
    ◈ Go to Transmit to add a ${escHtml(noun.toLowerCase())}</button>`;
}

// ── Lens Library (O-01) ─────────────────────────────────────────────────
// The sidebar used to hardcode the founding three lenses as three nav items,
// each its own view. The Library is ONE nav item fed by GET /lenses: rows
// are whatever lenses the server knows about — the three originals are
// ordinary entries, not special-cased (a fourth lens folder shows up here
// with zero markup change).
//
// Each row carries the lens's status badges (from the /lenses counts) and a
// reserved clarity-bar slot — T-07 attaches the real bar to that slot, so
// the row geometry does not shift when it lands. Clicking a row opens the
// lens's scoped view (the LensBrowser from R-01), which is also where the
// ?view=<lens> deep links land.

async function renderLensLibrary(area) {
  setTopbarAction(`<button class="btn btn-ghost btn-sm" onclick="gotoView('dashboard')">◈ Transmit</button>`);

  const data = await apiGet('/lenses');
  const lensNames = Object.keys(data.lenses || {});

  if (lensNames.length === 0) {
    area.innerHTML = `
      <div class="empty-state">
        <div class="es-icon">🗂</div>
        <p>No lenses yet. Bring a raw thought to Transmit and it becomes one.</p>
        ${_craftingTablePointer('lens')}
      </div>`;
    return;
  }

  const rows = lensNames.map(lens => {
    const cfg   = LENS_CONFIGS[lens] || {};
    const icon  = cfg.icon || '🔹';   // unknown lens: neutral icon, still an ordinary entry
    const items = data.lenses[lens] || [];
    const counts = (data.counts || {})[lens] || {};
    const label = lens.charAt(0).toUpperCase() + lens.slice(1);
    const statusBadges = Object.entries(counts)
      .map(([status, n]) => `<span class="badge-status badge-${escHtml(status)}">${escHtml(status)} ${n}</span>`)
      .join('');
    return `
      <div class="record-row" onclick="gotoView('${lens}')">
        <span class="t-icon">${icon}</span>
        <div style="flex:1;min-width:0">
          <div class="rr-title">${escHtml(label)}</div>
          <div class="rr-meta" style="margin-top:4px">${items.length} item${items.length === 1 ? '' : 's'}</div>
        </div>
        ${statusBadges}
        ${_capChip((data.capability || {})[lens]?.match,
                   (data.capability || {})[lens]?.demand,
                   (data.capability || {})[lens]?.capability,
                   (data.capability || {})[lens]?.warning)}
        ${_clarityChip((data.clarity || {})[lens])}
        <span class="badge" style="font-size:11px">Open →</span>
      </div>`;
  }).join('');

  area.innerHTML = `
    <div class="split-layout">
      <div class="view-panel">
        <div class="file-list" id="lens-library">${rows}</div>
      </div>
    </div>`;
}

// ── Emissions Ledger (T-05) ───────────────────────────────────────────────
// Where the light landed: a READ-ONLY view over emissions/, decisions/ and
// archive/ — the /ledger route never writes. Rows carry the four things a
// human scans for (lens, judge, channel, date) and filter by all three.
//
// Deep links, both ways (the task's two-way law):
//   • emission card -> ledger: the card's "View in ledger" door scopes the
//     ledger by the lens (_ledgerOpen) and highlights its rows;
//   • ledger row -> back: a row opens the emission file itself (the record
//     it IS), and its lens chip returns to that lens's working surface —
//     for filed (archived) entries the note says plainly that the lens has
//     exited, so there is never a dead door (F8).

let _ledgerFilters = { lens: '', judge: '', channel: '' };
let _ledgerEntries = [];
let _ledgerArea = null;

// Emission card -> ledger, scoped by lens (the deep link's first half).
function _ledgerOpen(lens) {
  _ledgerFilters = { lens: lens || '', judge: '', channel: '' };
  gotoView('ledger');
}

function _ledgerSetFilter(key, value) {
  _ledgerFilters[key] = value || '';
  if (_ledgerArea) renderLedger(_ledgerArea);
}

async function renderLedger(area) {
  _ledgerArea = area;
  setTopbarAction(`<button class="btn btn-ghost btn-sm" onclick="gotoView('dashboard')">◈ Transmit</button>`);

  let entries = [];
  try {
    entries = (await apiGet('/ledger')).entries || [];
  } catch (e) {
    area.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
    return;
  }
  _ledgerEntries = entries;

  if (!entries.length) {
    area.innerHTML = `
      <div class="empty-state">
        <div class="es-icon">📒</div>
        <p>No light filed yet. The ledger fills itself as lenses are emitted, sent, or chained — it starts at Transmit.</p>
        ${_craftingTablePointer('emission')}
      </div>`;
    return;
  }

  const distinct = (key) => [...new Set(entries.map(e => e[key]).filter(Boolean))].sort();
  const filterSelect = (key, label, values) => `
    <label style="font-size:11.5px;color:var(--text-secondary);display:flex;flex-direction:column;gap:3px">
      ${label}
      <select class="form-select" onchange="_ledgerSetFilter('${key}', this.value)" style="max-width:220px">
        <option value="">All</option>
        ${values.map(v => `<option value="${escHtml(v)}"${_ledgerFilters[key] === v ? ' selected' : ''}>${escHtml(v)}</option>`).join('')}
      </select>
    </label>`;

  const shown = entries.filter(e =>
    (!_ledgerFilters.lens    || e.lens === _ledgerFilters.lens) &&
    (!_ledgerFilters.judge   || e.judge === _ledgerFilters.judge) &&
    (!_ledgerFilters.channel || e.channel === _ledgerFilters.channel));

  const rows = shown.map(e => {
    const icon = e.channel === 'filed' ? '⬡' : e.channel === 'decision' ? '🧭' : '⚖️';
    const hl = _ledgerFilters.lens && e.lens === _ledgerFilters.lens ? ' ledger-row-hl' : '';
    const judge = e.judge
      ? `<span style="font-size:12px">⚖ ${escHtml(e.judge)}</span>`
      : `<span class="ledger-unjudged" title="Nobody judged this — the ledger never invents a judge (F26)">unjudged</span>`;
    return `
      <div class="record-row${hl}" id="ledger-row-${escHtml(e.path)}" onclick="_ledgerOpenEntry('${escHtml(e.path)}')">
        <span class="t-icon">${icon}</span>
        <div style="flex:1;min-width:0">
          <div class="rr-title">${escHtml(e.title)}</div>
          <div class="rr-meta" style="margin-top:4px">${escHtml(e.path)}</div>
        </div>
        ${e.lens ? `<span class="badge-status badge-${escHtml(e.lens)}">${escHtml(e.lens)}</span>` : ''}
        ${e.format ? `<span class="ledger-format" title="format: ${escHtml(e.format)}${e.contract_ref ? ` · contract: ${escHtml(e.contract_ref)}` : ''} (XW-07 envelope — a fact, not a choice)">${escHtml(e.format)}</span>` : ''}
        ${judge}
        <span class="ledger-channel ledger-channel-${escHtml(e.channel)}">${escHtml(e.channel)}</span>
        <span style="font-size:12px;color:var(--text-secondary)">${escHtml(e.date || '—')}</span>
      </div>`;
  }).join('');

  area.innerHTML = `
    <div class="split-layout">
      <div class="view-panel">
        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:14px;align-items:flex-end">
          ${filterSelect('lens', 'Lens', distinct('lens'))}
          ${filterSelect('judge', 'Judge', distinct('judge'))}
          ${filterSelect('channel', 'Channel', distinct('channel'))}
          <span style="font-size:12px;color:var(--text-secondary)">${shown.length} of ${entries.length} entries · read-only</span>
        </div>
        <div class="file-list" id="ledger-rows">${rows || '<div class="empty-state"><p>No entries match these filters.</p></div>'}</div>
        <div id="ledger-panel" style="margin-top:16px"></div>
      </div>
    </div>`;
}

// Ledger row -> back (the deep link's second half): open the emission file
// itself — the record it IS — with a header that links back to the ledger
// and, when the lens still has a working surface, to that lens's view.
async function _ledgerOpenEntry(path) {
  const panel = document.getElementById('ledger-panel');
  panel.innerHTML = '<div class="loading-block"><div class="spinner"></div></div>';
  try {
    await openFile(path, 'ledger-panel');
    const entry = _ledgerEntries.find(e => e.path === path) || {};
    const lensBack = entry.lens
      ? `<button class="btn btn-ghost btn-sm" onclick="gotoView('${escHtml(entry.lens)}')">⬡ ${escHtml(entry.lens)} lens view</button>`
      : '';
    const filedNote = entry.channel === 'filed'
      ? `<span style="font-size:12px;color:var(--text-secondary)">Filed via the emission card — its lens has exited the active workspace; this file IS the emission.</span>`
      : '';
    panel.innerHTML = `
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
        <button class="btn btn-ghost btn-sm" onclick="renderLedger(_ledgerArea)">← Back to ledger</button>
        ${lensBack}
        ${filedNote}
      </div>` + panel.innerHTML;
  } catch (e) {
    panel.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
  }
}

// ── LensBrowser: one browser for all three thought lenses (R-01) ──────────
//
// renderHypotheses / renderRequirements / renderRationalizations were three
// near-copies of the same list → open-in-panel pattern — a live divergence
// risk (F9: one path, not three). They are now ONE parameterized browser fed
// from GET /lenses, which already returns every lens' items, statuses,
// counts, badges and paused sessions in a single call. The per-lens
// differences (icon, empty-state copy, status ordering) live in LENS_CONFIGS
// below, so a lens is described by one config line, never a new renderer.
//
// Feature parity across the three retired views (locked by f2's parity
// matrix): list · open-in-panel · status badges · priority badges · resume.

function _lensRowTitle(name) {
  return name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ').replace(/\.md$/, '');
}

// T-07: the clarity bar on library rows — the F23 confidence threshold, at
// pick time. F31-consistent BY CONSTRUCTION: it is an advisory indicator,
// rendered from the /lenses response (server-sourced numbers, one route —
// the same response the capability chip reads), never a control: no input,
// no confirm, nothing the human must act on. No data -> no bar, the honest
// state (like the capability chip).
function _clarityChip(info) {
  if (!info || typeof info.threshold !== 'number') return '';
  const configured = info.source === 'config';
  const pct = Math.max(0, Math.min(100, Math.round(info.threshold)));
  const tip = `Clarity bar ${pct}% — the agent stops asking below this confidence level `
            + `(${configured ? 'set by you' : 'Prism default'}). Advisory only — nothing to confirm.`;
  return `<span class="clarity-slot clarity-bar" title="${escHtml(tip)}">
    <span class="clarity-bar-track" aria-hidden="true"><span class="clarity-bar-fill" style="width:${pct}%"></span></span>
    <span class="clarity-bar-pct">${pct}%</span>
  </span>`;
}

// T-03: the MATCH / MISMATCH chip. The verdict is ALWAYS the server's —
// api-server.py's capability_check() is the one comparison, and /lenses,
// /search and /capability all render from it. No verdict means "not
// comparable" (no floor declared, or no claiming runner with a declared
// capability): no chip is the honest state, never a faked match.
function _capChip(match, demand, capability, warning) {
  if (match !== 'match' && match !== 'mismatch') return '';
  const ok = match === 'match';
  const tip = warning || `Lens demands ${demand || '—'}; runner declares ${capability || '—'}.`;
  return `<span class="cap-chip ${ok ? 'cap-match' : 'cap-mismatch'}" title="${escHtml(tip)}">${match.toUpperCase()}</span>`;
}

// T-02: the test-light provenance chip. The verdict is the server's —
// prism/provenance.py is the one evidence resolver, and /lenses renders
// from it. 'untested' = shelved ACTIVE with no resolvable test-light
// evidence (Checkpoint B invisible) — a warning, never a silent pass.
// Non-active statuses are exempt and render no chip.
function _provChip(provenance) {
  if (provenance === 'tested') {
    return `<span class="cap-chip cap-tested" title="Test-light provenance: **First emission:** and **Test session:** both resolve to real evidence.">TESTED</span>`;
  }
  if (provenance === 'untested') {
    return `<span class="cap-chip cap-untested" title="Active WITHOUT test-light evidence — the **First emission:** / **Test session:** refs are missing or dangling. Shelving to active now requires both to resolve.">UNTESTED-ACTIVE</span>`;
  }
  return '';
}

function _lensPriorityBadge(priority) {
  const colors = { must: '#15803d', should: '#2563eb', could: '#7c3aed', wont: '#9ca3af' };
  return `<span class="badge-status" style="background:${colors[priority] || '#6b7280'};color:#fff">${escHtml(priority)}</span>`;
}

async function renderLensBrowser(area, lens) {
  const cfg = LENS_CONFIGS[lens];
  if (!cfg) { area.innerHTML = `<div class="empty-state"><p>View not found.</p></div>`; return; }

  setTopbarAction(`<button class="btn btn-ghost btn-sm" onclick="gotoView('library')">← Lens Library</button>
    <button class="btn btn-ghost btn-sm" onclick="gotoView('dashboard')">◈ Transmit</button>`);

  // One call for the whole browser: items, counts, badges, paused sessions.
  const data = await apiGet('/lenses');
  const items = (data.lenses && data.lenses[lens]) || [];

  if (items.length === 0) {
    area.innerHTML = `
      <div class="empty-state">
        <div class="es-icon">${cfg.icon}</div>
        <p>${cfg.emptyMsg}</p>
        ${_craftingTablePointer(cfg.noun)}
      </div>`;
    return;
  }

  // Sort by the lens' own status order — the orders the per-lens renderers
  // used, kept verbatim in LENS_CONFIGS so behaviour does not shift.
  const order = cfg.statusOrder;
  items.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));

  area.innerHTML = `
    <div class="split-layout">
      <div class="view-panel">
        <div class="file-list" id="lens-list-${lens}">
          ${items.map(it => `
            <div class="record-row" onclick="openLensInPanel('${lens}','${it.path}')">
              <div>
                <div class="rr-title">${escHtml(_lensRowTitle(it.name))}</div>
                <div class="rr-meta" style="margin-top:4px">${escHtml(it.outcome_delta || (lens === 'rationalizations' ? (it.context || it.path) : it.path))}</div>
              </div>
              <span class="badge-status badge-${escHtml(it.status)}">${escHtml(it.status)}</span>
              ${it.priority ? _lensPriorityBadge(it.priority) : ''}
              ${_capChip(it.match, it.demand, it.capability)}
              ${_provChip(it.provenance)}
              ${it.confidence ? `<span style="font-size:12px;color:var(--text-secondary)">conf: ${escHtml(String(it.confidence))}</span>` : ''}
              ${lens === 'rationalizations' && it.date ? `<span class="rr-meta">${escHtml(it.date)}</span>` : ''}
            </div>`).join('')}
        </div>
        <div id="${cfg.contentId}" style="margin-top:16px"></div>
      </div>
    </div>`;
}

// One open-in-panel for every lens. The old requirements panel was the rich
// one (badges + meta + actions); the hypotheses/rationalizations panels were
// bare file views. This is the rich card for all three — a superset, so the
// parity matrix holds on one code path: list, open-in-panel, status badge,
// priority badge, resume (Continue Workflow), plus emit / view / delete.
async function openLensInPanel(lens, path) {
  const cfg = LENS_CONFIGS[lens] || {};
  const contentId = cfg.contentId || 'lens-content';
  const panel = document.getElementById(contentId);
  panel.innerHTML = '<div class="loading-block"><div class="spinner"></div></div>';
  try {
    const [{ content }, cap] = await Promise.all([
      apiGet(`/file?path=${encodeURIComponent(path)}`),
      // T-03: warn at pick time — the same capability_check() verdict the
      // chips render from. A mismatch is information, not a gate: the panel
      // opens either way.
      apiGet(`/capability?lens=${encodeURIComponent(lens)}&path=${encodeURIComponent(path)}`).catch(() => ({})),
    ]);
    const meta  = parseMarkdownMeta(content);
    const name  = _lensRowTitle(path.split('/').pop());
    const status = meta.status || 'draft';
    const priority = meta.priority || '';

    const capBanner = cap.warning ? `
          <div class="cap-banner" role="status">
            ⚠️ <strong>Capability mismatch.</strong> ${escHtml(cap.warning)}
          </div>` : '';

    panel.innerHTML = `
      <div style="max-width:600px;margin-top:8px">
        <div class="card" style="padding:16px 20px">
          ${capBanner}
          <!-- Row 1: title + badges -->
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
            <div style="font-size:15px;font-weight:700;flex:1;min-width:0">${escHtml(name)}</div>
            <span class="badge-status badge-${escHtml(status)}">${escHtml(status)}</span>
            ${priority ? _lensPriorityBadge(priority) : ''}
          </div>
          <!-- Row 2: meta snippets -->
          <div style="display:flex;gap:20px;flex-wrap:wrap;font-size:12.5px;color:var(--text-secondary)">
            ${meta.outcome_delta ? `<span style="flex-basis:100%">⚖ Outcome delta: ${escHtml(meta.outcome_delta)}</span>` : ''}
            ${meta.test_session ? `<span>🧪 Test session: ${escHtml(meta.test_session)}</span>` : ''}
            ${meta.first_emission ? `<span>⬡ First emission: ${escHtml(meta.first_emission)}</span>` : ''}
            ${meta.created   ? `<span>📅 Created: ${escHtml(meta.created)}</span>` : ''}
            ${meta.artifact  ? `<span>📄 Artifact: <code style="font-size:11px">${escHtml(meta.artifact)}</code></span>` : ''}
            ${meta.owner     ? `<span>👤 ${escHtml(meta.owner)}</span>` : ''}
            ${meta.context   ? `<span>🧩 ${escHtml(meta.context)}</span>` : ''}
            ${meta.confidence ? `<span>🎯 conf: ${escHtml(String(meta.confidence))}</span>` : ''}
          </div>
          <!-- Actions -->
          <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">
            <button class="btn btn-primary btn-sm" onclick="continueWorkflow('${path}','${lens}','${contentId}')">▶ Continue Workflow</button>
            <button class="btn btn-sm" style="background:#f0fdf4;color:#15803d;border:1px solid #bbf7d0"
              onclick="confirmEmit('${path}','${lens}','${contentId}')">⬡ Emit &amp; Archive</button>
            <button class="btn btn-ghost btn-sm" onclick="openFile('${path}','${contentId}')">📄 View full file</button>
            <button class="btn btn-ghost btn-sm" style="color:#dc2626;border-color:#fca5a5"
              onclick="confirmDeleteThought('${path}','${lens}','${contentId}')">🗑 Delete</button>
          </div>
        </div>
      </div>`;
    if (panel.scrollIntoView) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    panel.innerHTML = `<div class="card" style="color:#dc2626">⚠️ ${e.message}</div>`;
  }
}

// ── Lens configuration ─────────────────────────────────────────────────────
// Per-lens vocabulary and the default workflow each lens routes through.
// This was the header of the (now retired) Lens Wizard; the config itself is
// still the single source of truth for noun, seed word, creation endpoint and
// default workflow — Transmit and every workflow runner read it.
//
// Creating a lens happens at Transmit only. The wizard's step 3
// (choose a non-default workflow) is gone with it; see _wfRunnerFor() and the
// runner-status badge in the Workflows view for how a workflow without a
// runner is surfaced.
//
// R-01: LENS_CONFIGS also drives the LensBrowser — icon, empty-state copy
// and status ordering are per-lens DATA, which is what let three per-lens
// renderers collapse into one parameterized browser.

const LENS_CONFIGS = {
  hypotheses:      { noun: 'Hypothesis',      seedWord: 'Epiphany',  endpoint: '/lenses/from-seed',                navKey: 'hypotheses',      contentId: 'hyp-content', placeholder: 'e.g. Users churn because onboarding is too long',   defaultWorkflow: 'hypotheses-default',      icon: '🔬', emptyMsg: 'No hypotheses yet. Bring a raw thought to Transmit and it becomes one.', statusOrder: ['validated','proposed','candidate','demoted','archived'] },
  requirements:    { noun: 'Requirement',     seedWord: 'Genesis',   endpoint: '/lenses/from-seed',                navKey: 'requirements',    contentId: 'req-content', placeholder: 'e.g. User can export report as PDF',               defaultWorkflow: 'requirements-default',    icon: '📋', emptyMsg: 'No requirements yet. Bring a raw thought to Transmit and it becomes one.', statusOrder: ['review','draft','approved','deprecated'] },
  rationalizations:{ noun: 'Rationalization', seedWord: 'Gibberish', endpoint: '/lenses/from-seed',                navKey: 'rationalizations',contentId: 'rat-content', placeholder: 'e.g. Why we did not ship feature X',             defaultWorkflow: 'rationalizations-default', icon: '🧩', emptyMsg: 'No rationalizations yet. Bring the reasoning behind a choice to Transmit.', statusOrder: ['draft','review','approved','deprecated'] },
};

// ── Workflow Chat ───────────────────────────────────────────────────────────
//
// Reusable user↔agent chat surface. Not yet surfaced in the nav — workflows
// will call renderWorkflowChat(area, config) to launch it. Supports:
//   • Text input (multi-line, Enter-to-send, Shift+Enter for newline)
//   • File attachment (any file; shown as chips in the message)
//   • Speech-to-text via Web Speech API (🎤 button, interim + final results)

let _chat = {
  workflowId:    null,
  title:         'Workflow',
  messages:      [],      // { role, text, attachments: [{name, content}] }
  pending:       [],      // attachments staged for next send
  speechRecog:   null,
  speechOn:      false,
  // workflow runner state
  artifactPath:  null,
  artifactTitle: null,
  subAssets:     [],
  wfStep:        'init',  // init | routing | inquiry | post-processing
  artifactContent: null,
  artifactMeta:  null,
  pendingVerify: null,    // F2: awaiting Accept/Re-run decision on a verdict card
};

function renderWorkflowChat(area, config = {}) {
  console.log('[renderWorkflowChat] called, workflowId:', config.workflowId, 'area:', area?.id);
  _chat.workflowId      = config.workflowId    || 'default';
  _chat.title           = config.title         || 'Workflow';
  _chat.messages        = [];
  _chat.pending         = [];
  _chat.speechOn        = false;
  _chat.artifactPath    = config.artifactPath  || null;
  _chat.gibberishPath   = config.gibberishPath || null;
  _chat.artifactTitle   = config.artifactTitle || null;
  _chat.subAssets       = config.subAssets     || [];
  _chat.lensKey         = config.lensKey       || null;
  // T-01: the outcome delta rides with the session — it is the Checkpoint-A
  // ratification object and must stay visible through the draft-to-active
  // transition (the post-processing menu where a draft decides its fate).
  _chat.outcomeDelta    = config.outcomeDelta  || null;
  _chat.wfStep          = 'init';
  _chat.artifactContent = null;
  _chat.artifactMeta    = null;
  if (_chat.speechRecog) { try { _chat.speechRecog.abort(); } catch(e){} _chat.speechRecog = null; }
  _chat.pendingVerify = null;

  const greeting = config.agentGreeting ||
    'Hello! I\'m ready to assist. You can type your message, attach a document, or speak using the 🎤 button.';

  _chat.messages.push({ role: 'agent', text: greeting, attachments: [] });

  document.getElementById('topbar-title').textContent = _chat.title;
  setTopbarAction('');
  _chatRender(area);

  // Hand off to the runner for this workflow, if one exists. A workflow with
  // a definition but no runner (e.g. ux-bridge-default) still gets the chat
  // surface — it just does not drive a state machine. The Workflows view
  // labels those explicitly rather than letting them look live.
  const init = _wfRunnerFor(_chat.workflowId, 'Init');
  if (_chat.artifactPath && init) init();
}

// ── Workflow runner registry ────────────────────────────────────────────────
// The single place that knows which workflow ids have a runner in app.js.
// Three dispatch sites previously hardcoded the same three ids inline; the
// Workflows view needs the same knowledge to label a workflow honestly, so it
// lives here once. Adding a runner means adding one line here — and the
// "defined, not yet runnable" badge disappears on its own.
const _WF_RUNNERS = {
  'requirements-default':     { Init: '_wfReqInit', Respond: '_wfReqRespond', PostProcess: '_wfReqPostProcessMsg' },
  'rationalizations-default': { Init: '_wfRatInit', Respond: '_wfRatRespond', PostProcess: '_wfRatPostProcessMsg' },
  'hypotheses-default':       { Init: '_wfHypInit', Respond: '_wfHypRespond', PostProcess: '_wfHypPostProcessMsg' },
  'ux-bridge-default':        { Init: '_wfUxInit', Respond: '_wfUxRespond', PostProcess: '_wfUxPostProcessMsg' },
};

function _wfRunnerFor(workflowId, kind) {
  const entry = _WF_RUNNERS[workflowId];
  if (!entry || !entry[kind]) return null;
  const fn = window[entry[kind]];
  return typeof fn === 'function' ? fn : null;
}

function _wfHasRunner(workflowId) {
  return Object.prototype.hasOwnProperty.call(_WF_RUNNERS, workflowId);
}

function _chatRender(area) {
  console.log('[_chatRender] called, area:', area?.id, 'messages:', _chat.messages.length);
  area.innerHTML = `
    <div class="wf-chat-wrap">
      <div class="wf-chat-thread" id="wf-thread">
        ${_chat.messages.map(_chatBubbleHtml).join('')}
      </div>
      <div class="wf-input-bar">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;padding:0 2px">
          <span id="wf-save-status" style="font-size:11px;color:var(--text-secondary);font-style:italic"></span>
          ${_chat.artifactPath
            ? `<button class="btn btn-ghost btn-sm" style="font-size:12px;padding:4px 10px"
                 onclick="wfPauseHere()" title="Save progress and return to Dashboard">⏸ Pause Here</button>`
            : ''}
        </div>
        <div class="wf-pending-attachments" id="wf-pending"></div>
        <div class="wf-input-row">
          <button class="wf-icon-btn" title="Attach file" onclick="_chatPickFile()">📎
            <input type="file" id="wf-file-input" multiple style="position:absolute;inset:0;opacity:0;cursor:pointer;width:100%"
              onchange="_chatHandleFiles(this.files)">
          </button>
          <button class="wf-icon-btn" id="wf-mic-btn" title="Speak" onclick="_chatToggleSpeech()">🎤</button>
          <textarea class="wf-textarea" id="wf-input" rows="1"
            placeholder="Type or speak your message…"
            onkeydown="_chatKeydown(event)"
            oninput="_chatAutoResize(this)"></textarea>
          <button class="btn btn-primary wf-send-btn" onclick="_chatSend()">Send ↑</button>
        </div>
      </div>
    </div>`;
  _chatScrollBottom();
  // F22: resolve which agent integrations are callable, so the Send-to-agent
  // door is present the first time a prompt is rendered rather than needing a
  // re-render. Fire-and-forget: a failure here must not block the thread.
  _wfEnsureAgentTargets();
}

function _chatBubbleHtml(msg, idx) {
  const label = msg.role === 'agent' ? '🤖 Agent' : '👤 You';
  const chips  = (msg.attachments || []).map(a =>
    `<span class="wf-attach-chip">📎 ${escHtml(a.name)}</span>`
  ).join('');

  // Render markdown-ish bold + newlines for agent messages
  let bodyHtml = msg.role === 'agent'
    ? escHtml(msg.text)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code style="background:rgba(0,0,0,.08);padding:1px 4px;border-radius:3px">$1</code>')
        .replace(/\n/g, '<br>')
    : escHtml(msg.text).replace(/\n/g, '<br>');

  // Staging area: prepared prompt, editable, with a door row.
  // Delivery channels — see lenscraft/05-delivery-channels.md:
  //   File it (channel 2, DEFAULT) · Copy (channel 1) ·
  //   Send to agent (channel 3) — appears when an integration is configured.
  //
  // F22 made filing the DEFAULT. Copy-paste was always available and always
  // worked, but it made the human the courier for every prompt, and it left
  // vault/prompts/ empty — the one path an agent can actually read on its own.
  // The agent is a required participant in every workflow (see README), so
  // the door that hands it work without a human carrying it is the one that
  // should be easiest to walk through.
  let codeHtml = '';
  if (msg.codeBlock) {
    const doors = [];
    if (msg.stageSavedPath) {
      doors.push(
        `<span class="wf-stage-saved">✓ vault/${escHtml(msg.stageSavedPath)}</span>`,
        `<button class="wf-stage-open" onclick="_stageOpen(${idx})">open</button>`
      );
    } else {
      // Primary: file it. Labeled as the default so the choice is visible.
      doors.push(
        `<button class="wf-door wf-door-primary" id="wf-stage-save-${idx}" onclick="_stageSave(${idx})">💾 File it — agent-ready</button>`
      );
    }
    doors.push(
      `<button class="wf-door" id="wf-stage-copy-${idx}" onclick="_stageCopy(${idx})">📋 Copy</button>`
    );
    // Channel 3: only when an integration is actually configured AND has a key.
    // A door that cannot open is worse than no door (F8, GN-006).
    //
    // Read from the module-level cache rather than being attached to each
    // message at every one of the ~10 places a prompt is prepared — that is
    // exactly the drift F9 came to fix, and the cache is already refreshed
    // by _wfEnsureAgentTargets() below.
    const targets = _agentTargets || [];
    if (targets.length) {
      const opts = targets
        .map(a => `<option value="${escHtml(a.path)}">${escHtml(a.title)}</option>`)
        .join('');
      doors.push(
        `<select class="wf-agent-pick" id="wf-stage-agent-${idx}" onchange="_stageSendToAgent(${idx}, this.value)">` +
        `<option value="">🤖 Send to agent…</option>` + opts + `</select>`
      );
    }
    codeHtml = `
      <div class="wf-stage">
        <div class="wf-stage-head">
          <span class="wf-stage-label">📋 Prepared prompt</span>
          <span class="wf-stage-hint">editable — steering welcome</span>
        </div>
        <textarea class="wf-stage-text" id="wf-stage-${idx}" spellcheck="false"
          oninput="_stageEdit(${idx}, this)">${escHtml(msg.codeBlock)}</textarea>
        <div class="wf-stage-doors">${doors.join('')}</div>
      </div>`;
  }

  // Post-processing option buttons
  const isPostProc = msg.role === 'agent' && _chat.wfStep === 'post-processing'
    && msg === _chat.messages[_chat.messages.length - 1];
  // Option E (emit to integration) removed — no integration is configured,
  // so the door does not exist yet (F8, GN-006: no dead affordances).
  const postProcHtml = isPostProc
    ? `<div style="margin-top:12px;display:flex;flex-direction:column;gap:8px">
         <button class="btn btn-sm" style="background:#f0fdf4;color:#15803d;border:1px solid #bbf7d0;text-align:left" onclick="wfOptA()">A — Archive &amp; Emit (no further steps)</button>
         <button class="btn btn-ghost btn-sm" style="text-align:left" onclick="wfOptB()">B — Re-run synthesis with additional input</button>
         <button class="btn btn-ghost btn-sm" style="text-align:left" onclick="wfOptC()">C — Send to additional workflow</button>
         <button class="btn btn-ghost btn-sm" style="text-align:left" onclick="wfOptD()">D — Return to Unprocessed queue</button>
       </div>`
    : '';

  // F2 verdict card (structure check on pasted agent output)
  const verifyHtml = msg.verify ? _verifyCardHtml(idx) : '';

  return `
    <div class="wf-bubble-row ${msg.role}">
      <div class="wf-bubble-label">${label}</div>
      <div class="wf-bubble ${msg.role}">${bodyHtml}${chips ? `<div class="wf-attach-list">${chips}</div>` : ''}${codeHtml}${verifyHtml}${postProcHtml}</div>
    </div>`;
}

function _chatKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); _chatSend(); }
}

function _chatAutoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

// ── F23: the confidence threshold ──────────────────────────────────────────
//
// The bar is the agent's judgment, not a computation — but WHICH bar is the
// human's decision, and it has to be stated in the prompt to be real. An
// agent mid-interview will not open a config file, and a threshold that is
// merely documented is a threshold that is quietly ignored.
//
// The block text is built server-side (/threshold-block) so there is exactly
// one copy. Restating it in app.js is how F9's three ingest paths diverged.
let _thresholdCache = {};   // lens -> block string
let _thresholdMeta = null;  // {default,min,max,path,thresholds}

async function _wfLoadThresholds(force) {
  if (!force && _thresholdMeta) return _thresholdMeta;
  try {
    _thresholdMeta = await apiGet('/thresholds');
  } catch (e) {
    // No thresholds endpoint (older server): the prompts simply carry no
    // threshold block and the agent falls back to the skill's stated default.
    // That is the pre-F23 behaviour and it is safe.
    _thresholdMeta = null;
  }
  return _thresholdMeta;
}

// The block to splice into a prompt, or '' when unavailable. Never throws: a
// missing threshold must degrade to the old behaviour, not break the workflow.
async function _wfThresholdBlock(lens) {
  if (_thresholdCache[lens] !== undefined) return _thresholdCache[lens];
  try {
    const r = await apiGet('/threshold-block?lens=' + encodeURIComponent(lens));
    _thresholdCache[lens] = r.block || '';
  } catch (e) {
    _thresholdCache[lens] = '';
  }
  return _thresholdCache[lens];
}

function _wfThresholdValue(lens) {
  const t = _thresholdMeta && _thresholdMeta.thresholds && _thresholdMeta.thresholds[lens];
  return t ? t.threshold : (_thresholdMeta ? _thresholdMeta.default : 95);
}

// F23: splice the threshold into a built prompt, in ONE place.
//
// There are eight prompt builders across the four runners. Editing each one
// to append a threshold is exactly the drift F9 fixed in the ingest paths:
// the sixth builder gets forgotten, or gets a differently-worded block, and
// the agent receives two different instructions about the same bar. So the
// builders stay untouched and every prompt goes through here on its way to
// the message.
//
// `_chat.workflowId` is the lens; the block is empty when the server has no
// thresholds, which degrades to the pre-F23 behaviour rather than breaking.
function _wfWithThreshold(promptText) {
  const lens = _chat.workflowId;
  if (!lens) return promptText;
  const block = _thresholdCache[lens];
  if (!block) return promptText;
  // After the skill pointer, which is where the agent finishes reading setup
  // and starts being told what to do.
  return `${promptText}\n\n${block}`;
}

// ── F23: prompt builders are wrapped once, here ────────────────────────────
//
// Each real builder above is renamed to *Raw and exposed under its original
// name by a wrapper that appends this lens's confidence threshold. That is
// the whole mechanism, and it is here rather than at each of the eighteen
// places a codeBlock is attached because eighteen call sites is eighteen
// chances to forget one — the F9 pattern, in a new costume.
//
// A builder called before the thresholds have loaded returns its text
// unchanged, which is exactly the pre-F23 behaviour. The gate is not load-
// bearing on the fetch succeeding.

const _wfReqPrdGatePrompt = (...a) => _wfWithThreshold(_wfReqPrdGatePromptRaw(...a));
const _wfReqIntentSynthPrompt = (...a) => _wfWithThreshold(_wfReqIntentSynthPromptRaw(...a));
const _wfRatIntentSynthPrompt = (...a) => _wfWithThreshold(_wfRatIntentSynthPromptRaw(...a));
const _wfRatConvSynthPrompt = (...a) => _wfWithThreshold(_wfRatConvSynthPromptRaw(...a));
const _wfRatStructurePrompt = (...a) => _wfWithThreshold(_wfRatStructurePromptRaw(...a));
const _wfHypGatePrompt = (...a) => _wfWithThreshold(_wfHypGatePromptRaw(...a));
const _wfHypDocSynthPrompt = (...a) => _wfWithThreshold(_wfHypDocSynthPromptRaw(...a));
const _wfUxBridgePrompt = (...a) => _wfWithThreshold(_wfUxBridgePromptRaw(...a));

// ── Staging area door handlers (lenscraft/05-delivery-channels.md) ─────────

function _stageEdit(idx, el) {
  // Steering: edits to the prepared prompt update the message in place.
  if (_chat.messages[idx]) _chat.messages[idx].codeBlock = el.value;
}

async function _stageCopy(idx) {
  // Channel 1 — human handoff via clipboard.
  const msg = _chat.messages[idx];
  if (!msg) return;
  try {
    await navigator.clipboard.writeText(msg.codeBlock);
    toast('✅ Prompt copied — paste it into your AI agent');
  } catch (e) {
    // Fallback: select the staging text so Ctrl+C works.
    const ta = document.getElementById('wf-stage-' + idx);
    if (ta) { ta.focus(); ta.select(); toast('Clipboard blocked — prompt selected, press Ctrl+C', true); }
  }
}

async function _stageSave(idx) {
  // Channel 2 — filesystem handoff: file the prompt into vault/prompts/.
  const msg = _chat.messages[idx];
  if (!msg) return;
  const btn = document.getElementById('wf-stage-save-' + idx);
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const r = await apiPost('/prompt', {
      prompt: msg.codeBlock,
      lens:   _chat.workflowId || '',
      step:   _chat.wfStep || '',
      title:  (_chat.artifactTitle || 'prompt'),
    });
    msg.stageSavedPath = r.path;
    toast('✅ Filed to vault/' + r.path);
    const t = document.getElementById('wf-thread');
    if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
    _chatScheduleSave();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '💾 Save as file'; }
    toast(e.message, true);
  }
}

function _stageOpen(idx) {
  // Point at the filed prompt in the file viewer.
  const msg = _chat.messages[idx];
  if (msg && msg.stageSavedPath) openFile(msg.stageSavedPath, 'content-area');
}

// ── F22: channel 3 — send a prepared prompt to a configured agent ──────────
//
// The agent is a REQUIRED participant in every workflow, not an optional
// convenience. UX Bridge cannot proceed without something judging whether an
// answer fills a field; Prism holds the state and prompts the turn, and the
// agent supplies the judgment. Channel 1 (copy) and channel 2 (file) both
// leave the human carrying light by hand. This door does not.

// Which integrations can actually be called right now: active, with a key
// present in the environment. Cached briefly because this is fetched on every
// prepared prompt and a key lookup is a syscall.
let _agentTargets = null;
let _agentTargetsAt = 0;

async function _wfLoadAgentTargets(force) {
  if (!force && _agentTargets && (Date.now() - _agentTargetsAt) < 30000) {
    return _agentTargets;
  }
  try {
    const r = await apiGet('/agent-configs');
    _agentTargets = (r.agents || []).filter(a =>
      a.status === 'active' && a.has_key && !a.error
    );
  } catch (e) {
    // No integrations, or the endpoint is unavailable: the door simply does
    // not appear. This is a normal state, not an error to shout about.
    _agentTargets = [];
  }
  _agentTargetsAt = Date.now();
  return _agentTargets;
}

// Refresh the integration list and re-render, so the door appears or
// disappears as soon as a config changes. Called once when a workflow starts
// and whenever a prepared prompt is first shown.
async function _wfEnsureAgentTargets() {
  await _wfLoadAgentTargets(true);
  const t = document.getElementById('wf-thread');
  if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
}

async function _stageSendToAgent(idx, agentPath) {
  const msg = _chat.messages[idx];
  const sel = document.getElementById('wf-stage-agent-' + idx);
  if (!msg || !agentPath) {
    if (sel) sel.value = '';
    return;
  }
  // Reset the picker immediately so the same agent can be chosen again.
  if (sel) sel.value = '';

  const agent = (msg.agentTargets || []).find(a => a.path === agentPath);
  const label = agent ? agent.title : 'the agent';

  const status = document.createElement('div');
  status.className = 'wf-agent-status';
  status.textContent = '⏳ Sending to ' + label + '…';
  const row = sel ? sel.parentElement : null;
  if (row) row.appendChild(status);

  try {
    const r = await apiPost('/agent-invoke', {
      agent: agentPath,
      prompt: msg.codeBlock,
      // T-03: name the lens this call serves so the server can warn (never
      // block) when the runner's declared capability is below the lens's
      // demand floor. The warning rides back on the response AND the ledger.
      lens: _chat.lensKey || '',
    });
    if (r.warning) toast('⚠️ ' + r.warning, true);
    // The reply lands as a normal agent message. Prism treats an integrated
    // agent exactly as it always treated a pasted one — same thread, same
    // verification, same downstream steps. Integration changes WHERE the work
    // goes, not what Prism does with the answer.
    _chat.messages.push({ role: 'agent', text: r.text, from: agent ? agent.title : 'agent' });
    _chatScheduleSave();
    const t = document.getElementById('wf-thread');
    if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
    toast('✅ ' + label + ' replied in ' + r.elapsed_ms + ' ms — logged to ' + r.log_path);
  } catch (e) {
    // The server's message is the actionable one ("no API key — set X and
    // restart", "HTTP 401", "could not reach"). Show it as-is.
    toast(e.message, true);
  } finally {
    if (status && status.parentElement) status.parentElement.removeChild(status);
  }
}

function _chatSend() {
  const el   = document.getElementById('wf-input');
  const text = el ? el.value.trim() : '';
  if (!text && _chat.pending.length === 0) return;

  _chat.messages.push({ role: 'user', text, attachments: [..._chat.pending] });
  _chat.pending = [];
  el.value = '';
  el.style.height = 'auto';
  _chatScheduleSave();

  const thread = document.getElementById('wf-thread');
  if (thread) {
    thread.innerHTML = _chat.messages.map(_chatBubbleHtml).join('') + _chatTypingHtml();
    _chatScrollBottom();
  }

  // Route to the active workflow handler
  setTimeout(() => _wfDispatch(text), 600);
}

// ── F24: the clarity-answers loop ──────────────────────────────────────────

// Which prompt builder re-runs a given shape. One table, so the loop works
// for every lens and a new shape is a one-line addition rather than a branch
// somewhere in a Respond function.
const _WF_CLARITY_BUILDERS = {
  'intent-synth':      (name, content) => _wfReqIntentSynthPrompt(_chat.artifactPath, 'unordered', content),
  'prd-gate':          (name, content) => _wfReqPrdGatePrompt(_chat.artifactPath, name, content),
  'conv-synth':        (name, content) => _wfRatConvSynthPrompt(_chat.artifactPath, 'unordered', content),
  'structured-account':(name, content) => _wfRatStructurePrompt(_chat.artifactPath, name, content),
  'doc-synth':         (name, content) => _wfHypDocSynthPrompt(_chat.artifactPath, 'unordered', content),
  'hypothesis-brief':  (name, content) => _wfHypGatePrompt(_chat.artifactPath, name, content),
  'ux-handoff-spec':   (name, content) => _wfUxBridgePrompt(_chat.artifactPath, name, content),
};

function _wfBuilderForShape(shape) {
  return _WF_CLARITY_BUILDERS[shape] || null;
}

// The agent said the output was short and named specific gaps. The human has
// answered; re-run the same skill with the answers folded into the context.
//
// The previous output is included, because the agent cannot judge a revision
// without seeing what it originally produced. The agent's questions are
// included too, with the human's answer under each — so the next pass
// inherits the whole exchange rather than just the latest message.
function _wfClarityAnswerStep(userText) {
  const shape = _chat.pendingShape || '';
  const qs = _chat.pendingQuestions || [];
  const prev = _chat.clarityPrevOutput || '';
  const builder = _wfBuilderForShape(shape);

  // Clear the pending state FIRST. A builder miss, an exception, or a user who
  // pastes something enormous must not leave the workflow stuck in a step that
  // will swallow every subsequent message.
  _chat.wfStep = _chat.pendingReturnStep || _chat.wfStep;
  _chat.pendingQuestions = null;
  _chat.pendingShape = null;
  _chat.clarityPrevOutput = '';
  _chat.pendingReturnStep = null;

  if (!builder) {
    _chatAgentSay(
      'Your answers were recorded, but Prism does not know how to re-run this step. '
      + 'Add them to the prompt above manually and paste the new output back here.');
    return;
  }

  const name = _chat.artifactTitle
    || (_chat.artifactPath || '').split('/').pop().replace('.md', '');

  const answered = qs.length
    ? qs.map((q, i) => `Q${i + 1}: ${q}\nA: `).join('\n')
    : '(the agent named no specific gaps)';

  const enriched =
    (_chat.artifactContent || '')
    + '\n\n--- Previous agent output, judged below threshold ---\n' + prev
    + '\n--- The agent asked, the user answered ---\n'
    + answered + '\n' + userText + '\n';

  _chat.messages.push({
    role: 'agent',
    text: 'Answers recorded — re-running the skill with them. Prism will judge the new '
        + 'output against the same bar.',
    attachments: [],
    codeBlock: builder(name, enriched),
  });
  const t = document.getElementById('wf-thread');
  if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
  _chatScheduleSave();
}

function _wfDispatch(userText) {
  // F24: the clarity-answers step is the SAME for every lens — the agent named
  // gaps, the human answered, re-run the skill and judge again. Intercepting
  // here rather than in each of the four Respond functions is the F23 lesson
  // applied again: one place means a fifth lens cannot forget it.
  if (_chat.wfStep === 'clarity-answers') {
    _wfClarityAnswerStep(userText);
    return;
  }
  const respond = _wfRunnerFor(_chat.workflowId, 'Respond');
  if (respond) { respond(userText); return; }
  // No runner for this workflow. Say so plainly and point at the door that
  // would fix it, rather than implying the agent is merely "being configured"
  // (F8/GN-006: no dead affordances, and no pretending a door opens).
  _chatAgentSay(
    `No runner is wired up for **${_chat.title || _chat.workflowId}** yet, so I can't ` +
    `drive this workflow — the chat surface is here, but the steps are unimplemented.\n\n` +
    `Its definition and skills are in the vault under \`workflows/${_chat.workflowId}/\`. ` +
    `Writing the runner is the work that makes it runnable.`
  );
}

function _chatAgentSay(text, html) {
  _chat.messages.push({ role: 'agent', text: text || '', attachments: [], html });
  const t = document.getElementById('wf-thread');
  if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
  _chatScheduleSave();
}

// ── Requirements Default Workflow Runner ────────────────────────────────────

async function _wfReqInit() {
  // F23: load this lens's threshold BEFORE any prompt is built, so the very
  // first prompt already carries the bar. The builder wrapper reads a cache,
  // and an unfilled cache produces no block — which would make the setting
  // apply from the second turn onwards instead of the first.
  await _wfLoadThresholds();
  await _wfThresholdBlock(_chat.workflowId);

  // F3: shared resume — replays the real session and restores the paused step
  if (await _wfResumeFromPause()) return;

  // Load artifact content fresh
  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(_chat.artifactPath)}`);
    _chat.artifactContent = content;
    _chat.artifactMeta    = parseMarkdownMeta(content);
  } catch(e) {
    _chatAgentSay(`⚠️ Could not load artifact at \`${_chat.artifactPath}\`: ${e.message}`);
    return;
  }

  const meta = _chat.artifactMeta;
  const type = (meta.type || '').toLowerCase();
  const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');

  const unsupported = ['media','application','code'];
  if (unsupported.includes(type)) {
    _chatAgentSay(
      `⚠️ Artifact type **"${type}"** cannot be processed by the Requirements Default workflow.\n\n` +
      `Please convert it to **formatted** or **unordered** text first, or select a different workflow.`
    );
    _chat.wfStep = 'blocked';
    return;
  }

  let routeMsg;
  if (type === 'formatted') {
    routeMsg = `**Step 1 complete — artifact type detected: \`formatted\`**\n\nThis artifact goes directly to the **PRD Gate**.\n\nBelow is the prompt to run through your AI agent. Paste the output back here when ready.`;
    _chat.wfStep = 'awaiting-prd-gate';
  } else {
    routeMsg = `**Step 1 complete — artifact type detected: \`${type || 'unordered'}\`**\n\nThis artifact goes to **Intent Synthesizer → PRD Gate**.\n\nBelow is the Intent Synthesizer prompt. Paste the output back here when ready.`;
    _chat.wfStep = 'awaiting-intent-synth';
  }

  // Build the skill prompt block
  const skillPrompt = type === 'formatted'
    ? _wfReqPrdGatePrompt(_chat.artifactPath, name, _chat.artifactContent)
    : _wfReqIntentSynthPrompt(_chat.artifactPath, type || 'unordered', _chat.artifactContent);

  // Show the routing message + prompt block as a single agent turn
  _chat.messages[_chat.messages.length - 1] = {
    role: 'agent',
    text: routeMsg,
    attachments: [],
    codeBlock: skillPrompt,
  };
  const t = document.getElementById('wf-thread');
  if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
}

function _wfReqRespond(userText) {
  const step = _chat.wfStep;

  if (step === 'awaiting-intent-synth') {
    // F2: verify the pasted Intent Synthesizer output before advancing.
    _wfVerifyPasted(userText, 'intent-synth');
    return;
  }

  if (step === 'awaiting-prd-gate') {
    // F2: verify the pasted PRD Gate output (Inquiry vs Execution) before
    // advancing — silent advancement on garbage was the bug (lenscraft/04).
    _wfVerifyPasted(userText, 'prd-gate');
    return;
  }

  if (step === 'post-processing') {
    // User typed instead of clicking a button — acknowledge and re-show options
    _chatAgentSay('Please choose one of the options above to continue. You can also type additional context if you want to re-run the PRD Gate (choose Option B first).');
    return;
  }

  if (step === 'inquiry') {
    // User answering PRD Gate clarifying questions — reissue PRD Gate with enriched context
    const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');
    const enriched = (_chat.artifactContent || '') + '\n\n--- Additional context from user ---\n' + userText;
    const prdPrompt = _wfReqPrdGatePrompt(_chat.artifactPath, name, enriched);
    _chat.wfStep = 'awaiting-prd-gate';
    _chat.messages.push({ role: 'agent', text: 'Re-running **PRD Gate** with your additional context. Paste the new output back here.', attachments: [], codeBlock: prdPrompt });
    const t = document.getElementById('wf-thread');
    if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
    return;
  }

  // Fallback
  _chatAgentSay('Type a message or use the buttons above to choose the next step.');
}

function _wfReqPostProcessMsg() {
  return `✅ PRD Gate output received. Choose how to proceed:\n\n` +
    `Use the action buttons below to continue.` + _wfDeltaAnchor();
}

// T-01: the outcome delta, shown at the draft-to-active transition — the
// post-processing menu is where a draft lens decides its fate toward the
// shelf, so the Checkpoint-A ratification object / test-light measurable
// must be visible there. Empty (older lenses crafted before T-01) -> nothing
// rendered, never a placeholder.
function _wfDeltaAnchor() {
  const d = ((_chat.outcomeDelta) || '').trim();
  return d
    ? `\n\n**Outcome delta** (Checkpoint-A ratification object · test-light measurable): ${d}`
    : '';
}

// Called by post-processing option buttons
function wfOptA() {
  _chat.wfStep = 'done';
  if (_chat.artifactPath) {
    const lensKey = _chat.lensKey || _chat.artifactPath.split('/')[0];
    confirmEmit(_chat.artifactPath, lensKey, 'content-area');
  } else {
    _chatAgentSay('✅ Proceeding to Emit & Archive. No artifact path found — please emit manually from the lens list.');
  }
}
function wfOptB() {
  _chat.wfStep = 'inquiry';
  _chatAgentSay('Please provide additional context below (type, attach a file, or dictate). When ready, send it and I will re-run the synthesis with your enriched input.');
}
function wfOptC() {
  // Option C — hand the finished artifact to another workflow.
  //
  // This used to re-open the Lens Wizard at step 3 so the human could pick a
  // downstream workflow. The wizard is retired (Transmit is the one
  // door), so the picker moved here: the list is read from GET /workflows,
  // and the chosen workflow launches with the current artifact pre-loaded.
  _chat.wfStep = 'done';
  const lensKey = _chat.lensKey || 'requirements';
  const cfg = LENS_CONFIGS[lensKey] || {};
  const area = document.getElementById('content-area');

  apiGet('/workflows').then(wfs => {
    const others = wfs.filter(w => w.id !== _chat.workflowId);
    if (!others.length) {
      _chatAgentSay('No other workflows are available to hand this to.');
      return;
    }
    area.innerHTML = `
      <div style="max-width:560px">
        <div class="card">
          <h3 style="font-size:16px;font-weight:700;margin-bottom:6px">Send to another workflow</h3>
          <p style="font-size:13.5px;color:var(--text-secondary);margin-bottom:16px">
            <strong>${escHtml(_chat.artifactTitle || cfg.noun || 'Artifact')}</strong> will be pre-loaded
            as the input to whichever you pick.
          </p>
          ${others.map((w, i) => `
            <button class="desk-door" data-wf="${escHtml(w.id)}"
              onclick="_wfOptCSend('${escHtml(w.id)}')"
              style="flex-direction:column;align-items:flex-start;gap:2px;width:100%;text-align:left;margin-bottom:8px">
              <span style="font-weight:600">${escHtml(w.name)}</span>
              <span style="font-size:11.5px;color:var(--text-secondary);font-weight:400">${escHtml(w.description || '')}</span>
            </button>`).join('')}
          <button class="btn btn-ghost btn-sm" onclick="renderDesk(document.getElementById('content-area'))"
            style="margin-top:8px">← Back to Transmit</button>
        </div>
      </div>`;
  }).catch(e => {
    _chatAgentSay('Could not load the workflow list: ' + e.message);
  });
}

function _wfOptCSend(workflowId) {
  const lensKey = _chat.lensKey || 'requirements';
  const cfg = LENS_CONFIGS[lensKey] || {};
  renderWorkflowChat(document.getElementById('content-area'), {
    title:         cfg.noun ? cfg.noun + ' Workflow' : 'Workflow',
    workflowId:    workflowId,
    lensKey:       lensKey,
    artifactPath:  _chat.artifactPath,
    gibberishPath: _chat.gibberishPath,
    artifactTitle: _chat.artifactTitle,
    subAssets:     _chat.subAssets || [],
    agentGreeting: `Handing **${_chat.artifactTitle || 'the artifact'}** to the **${workflowId}** workflow. Loading the input…`,
  });
}
async function wfOptD() {
  _chat.wfStep = 'done';
  if (_chat.artifactPath) {
    try {
      const { content } = await apiGet(`/file?path=${encodeURIComponent(_chat.artifactPath)}`);
      const filename = _chat.artifactPath.split('/').pop();
      await apiPost('/file', { path: `ingestion/unprocessed/${filename}`, content });
      toast('📥 Sent to Unprocessed queue');
    } catch(e) {
      toast(`⚠️ Could not send to queue: ${e.message}`, true);
    }
  }
  // Option D returns the artifact to the staged queue. The Ingest page used to
  // be where the human landed to see it; that surface is retired and the queue
  // is now listed on Transmit, so that is where we go.
  await renderView('dashboard');
}
// wfOptE removed with its button (F8) — the integration door does not exist
// until an integration is configured; see vault/knowledge/integrations/.

function _wfReqPrdGatePromptRaw(path, name, content) {
  return `ARTIFACT TYPE:    formatted\nARTIFACT PATH:    ${path}\nREQUIREMENT NAME: ${name}\nSEED CONTENT:\n---\n${content}\n---\n\nSkill: vault/knowledge/resources/skills/prd-gate.md`;
}
function _wfReqIntentSynthPromptRaw(path, type, content) {
  return `ARTIFACT TYPE:    ${type}\nARTIFACT PATH:    ${path}\nLENS NAME:        Requirement\nSEED WORD:        Genesis\nRAW CONTENT:\n---\n${content}\n---\n\nSkill: vault/knowledge/resources/skills/intent-synth.md`;
}


// ── Rationalizations Default Workflow Runner ────────────────────────────────

async function _wfRatInit() {
  // F23: load this lens's threshold before any prompt is built, so the very
  // first prompt already carries the bar. An unfilled cache produces no
  // block, which would make the setting apply from the second turn onward.
  await _wfLoadThresholds();
  await _wfThresholdBlock(_chat.workflowId);

  console.log('[_wfRatInit] starting, artifactPath:', _chat.artifactPath, 'gibberishPath:', _chat.gibberishPath);
  // F3: shared resume — rationalizations previously ignored the pause file
  // entirely (every resume re-ran routing from scratch). Now it replays.
  if (await _wfResumeFromPause()) return;
  try {
    // Load the lens file to get type metadata
    const { content: lensContent } = await apiGet(`/file?path=${encodeURIComponent(_chat.artifactPath)}`);
    _chat.artifactMeta = parseMarkdownMeta(lensContent);

    // Load the actual gibberish source content for synthesis (fall back to lens file if not available)
    const sourcePath = _chat.gibberishPath || _chat.artifactPath;
    const { content } = await apiGet(`/file?path=${encodeURIComponent(sourcePath)}`);
    console.log('[_wfRatInit] source loaded from:', sourcePath, 'length:', content?.length);
    _chat.artifactContent = content;
  } catch(e) {
    console.error('[_wfRatInit] file load error:', e);
    _chatAgentSay(`⚠️ Could not load artifact at \`${_chat.artifactPath}\`: ${e.message}`);
    return;
  }

  try {
    const meta = _chat.artifactMeta;
    const type = (meta.artifact_type || meta.type || '').toLowerCase().split(/[\s/]/)[0];
    console.log('[_wfRatInit] type detected:', type, 'meta:', meta);
    const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');

    const blocked = ['media','application','code'];
    if (blocked.includes(type)) {
      _chatAgentSay(
        `⚠️ Artifact type **"${type}"** cannot be processed by the Rationalizations Default workflow.\n\n` +
        `Please convert it to **formatted**, **unordered**, or **dictation** first, or select a different workflow.`
      );
      _chat.wfStep = 'blocked';
      return;
    }

    let routeMsg, skillPrompt;
    if (type === 'transcript' || type === 'conversation') {
      routeMsg = `**Step 1 complete — artifact type detected: \`${type}\`**\n\nThis artifact goes to **Conv Synth** to extract structured insights from the discussion.\n\nBelow is the Conv Synth prompt. Run it through your AI agent and paste the output back here.`;
      _chat.wfStep = 'awaiting-conv-synth';
      skillPrompt = _wfRatConvSynthPrompt(_chat.artifactPath, type, _chat.artifactContent);
    } else if (type === 'formatted') {
      routeMsg = `**Step 1 complete — artifact type detected: \`formatted\`**\n\nThis artifact is already structured text. It can be mapped directly to a Structured Account.\n\nBelow is the structure prompt. Run it through your AI agent and paste the output back here.`;
      _chat.wfStep = 'awaiting-structure';
      skillPrompt = _wfRatStructurePrompt(_chat.artifactPath, name, _chat.artifactContent);
    } else {
      routeMsg = `**Step 1 complete — artifact type detected: \`${type || 'unordered'}\`**\n\nThis artifact goes to **Intent Synth** to extract structured intent blocks.\n\nBelow is the Intent Synth prompt. Run it through your AI agent and paste the output back here.`;
      _chat.wfStep = 'awaiting-intent-synth';
      skillPrompt = _wfRatIntentSynthPrompt(_chat.artifactPath, type || 'unordered', _chat.artifactContent);
    }

    _chat.messages[_chat.messages.length - 1] = {
      role: 'agent',
      text: routeMsg,
      attachments: [],
      codeBlock: skillPrompt,
    };
    const t = document.getElementById('wf-thread');
    if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
  } catch(e) {
    _chatAgentSay(`⚠️ Workflow routing error: ${e.message}. Please reload and try again.`);
  }
}

function _wfRatRespond(userText) {
  const step = _chat.wfStep;

  if (step === 'awaiting-intent-synth') {
    _wfVerifyPasted(userText, 'intent-synth');
    return;
  }
  if (step === 'awaiting-conv-synth') {
    _wfVerifyPasted(userText, 'conv-synth');
    return;
  }
  if (step === 'awaiting-structure') {
    _wfVerifyPasted(userText, 'structured-account');
    return;
  }

  if (step === 'post-processing') {
    _chatAgentSay('Please choose one of the options above to continue. You can also type additional context if you want to re-run the synthesis (choose Option B first).');
    return;
  }

  if (step === 'inquiry') {
    const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');
    const enriched = (_chat.artifactContent || '') + '\n\n--- Additional context from user ---\n' + userText;
    const prompt = _wfRatIntentSynthPrompt(_chat.artifactPath, 'unordered', enriched);
    _chat.wfStep = 'awaiting-intent-synth';
    _chat.messages.push({ role: 'agent', text: 'Re-running **Intent Synth** with your additional context. Paste the new output back here.', attachments: [], codeBlock: prompt });
    const t = document.getElementById('wf-thread');
    if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
    return;
  }

  _chatAgentSay('Type a message or use the buttons above to choose the next step.');
}

function _wfRatPostProcessMsg() {
  return `✅ Synthesis output received. Choose how to proceed:\n\nUse the action buttons below to continue.` + _wfDeltaAnchor();
}

function _wfRatIntentSynthPromptRaw(path, type, content) {
  return `ARTIFACT TYPE:    ${type}\nARTIFACT PATH:    ${path}\nLENS NAME:        Rationalization\nSEED WORD:        Gibberish\nRAW CONTENT:\n---\n${content}\n---\n\nSkill: vault/knowledge/resources/skills/intent-synth.md`;
}
function _wfRatConvSynthPromptRaw(path, type, content) {
  return `ARTIFACT TYPE:    ${type}\nARTIFACT PATH:    ${path}\nLENS NAME:        Rationalization\nSEED WORD:        Gibberish\nRAW CONTENT:\n---\n${content}\n---\n\nSkill: vault/knowledge/resources/skills/conv-synth.md`;
}
function _wfRatStructurePromptRaw(path, name, content) {
  return `ARTIFACT TYPE:    formatted\nARTIFACT PATH:    ${path}\nRATIONALIZATION NAME: ${name}\nSEED CONTENT:\n---\n${content}\n---\n\nTask: Structure this formatted content into a complete Structured Account with the following sections: Context, Reasoning, Constraints, Trade-offs Accepted, Secondary Considerations, Revisit Trigger.`;
}


// ── Hypotheses Default Workflow Runner ─────────────────────────────────────
// Chain per skills/clarification-gate.md ("When to Use" table):
//   formatted          → Clarification Gate directly
//   unordered/dictation→ Document Synthesizer → Clarification Gate
// Output: a hypothesis brief (Framework C) written into the lens file.

async function _wfHypInit() {
  // F23: load this lens's threshold before any prompt is built, so the very
  // first prompt already carries the bar. An unfilled cache produces no
  // block, which would make the setting apply from the second turn onward.
  await _wfLoadThresholds();
  await _wfThresholdBlock(_chat.workflowId);

  // F3: shared resume (previously only post-processing was restored)
  if (await _wfResumeFromPause()) return;

  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(_chat.artifactPath)}`);
    _chat.artifactContent = content;
    _chat.artifactMeta    = parseMarkdownMeta(content);
  } catch(e) {
    _chatAgentSay(`⚠️ Could not load artifact at \`${_chat.artifactPath}\`: ${e.message}`);
    return;
  }

  const meta = _chat.artifactMeta;
  const type = (meta.artifact_type || meta.type || '').toLowerCase().split(/[\s/]/)[0];
  const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');

  const blocked = ['media','application','code'];
  if (blocked.includes(type)) {
    _chatAgentSay(
      `⚠️ Artifact type **"${type}"** cannot be processed by the Hypotheses Default workflow.\n\n` +
      `Please convert it to **formatted** or **unordered** text first, or select a different workflow.`
    );
    _chat.wfStep = 'blocked';
    return;
  }

  let routeMsg, skillPrompt;
  if (type === 'formatted') {
    routeMsg = `**Step 1 complete — artifact type detected: \`formatted\`**\n\nThis artifact goes directly to the **Clarification Gate**.\n\nBelow is the Clarification Gate prompt. Run it through your AI agent and paste the output back here.`;
    _chat.wfStep = 'awaiting-clarification';
    skillPrompt = _wfHypGatePrompt(_chat.artifactPath, name, _chat.artifactContent);
  } else {
    routeMsg = `**Step 1 complete — artifact type detected: \`${type || 'unordered'}\`**\n\nThis artifact goes to **Document Synthesizer → Clarification Gate**.\n\nBelow is the Document Synthesizer prompt. Paste the output back here.`;
    _chat.wfStep = 'awaiting-doc-synth';
    skillPrompt = _wfHypDocSynthPrompt(_chat.artifactPath, type || 'unordered', _chat.artifactContent);
  }

  _chat.messages[_chat.messages.length - 1] = {
    role: 'agent',
    text: routeMsg,
    attachments: [],
    codeBlock: skillPrompt,
  };
  _wfRerenderThread();
}

function _wfHypRespond(userText) {
  const step = _chat.wfStep;

  if (step === 'awaiting-doc-synth') {
    _wfVerifyPasted(userText, 'doc-synth');
    return;
  }

  if (step === 'awaiting-clarification') {
    _wfVerifyPasted(userText, 'hypothesis-brief');
    return;
  }

  if (step === 'post-processing') {
    _chatAgentSay('Please choose one of the options above to continue. You can also type additional context if you want to re-run the gate (choose Option B first).');
    return;
  }

  if (step === 'inquiry') {
    const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');
    const enriched = (_chat.artifactContent || '') + '\n\n--- Additional context from user ---\n' + userText;
    const gatePrompt = _wfHypGatePrompt(_chat.artifactPath, name, enriched);
    _chat.wfStep = 'awaiting-clarification';
    _chat.messages.push({ role: 'agent', text: 'Re-running the **Clarification Gate** with your additional context. Paste the new output back here.', attachments: [], codeBlock: gatePrompt });
    _wfRerenderThread();
    return;
  }

  _chatAgentSay('Type a message or use the buttons above to choose the next step.');
}

function _wfHypPostProcessMsg() {
  return `✅ Hypothesis brief received and written into the lens file (status: review). Choose how to proceed:\n\nUse the action buttons below to continue.` + _wfDeltaAnchor();
}

function _wfHypGatePromptRaw(path, name, content) {
  return `ARTIFACT TYPE:    formatted\nARTIFACT PATH:    ${path}\nLENS NAME:        Hypothesis\nDOCUMENT NAME:    ${name}\nSEED CONTENT:\n---\n${content}\n---\n\nSkill: vault/knowledge/resources/skills/clarification-gate.md (Framework C — Hypothesis)`;
}

function _wfHypDocSynthPromptRaw(path, type, content) {
  return `ARTIFACT TYPE:    ${type}\nARTIFACT PATH:    ${path}\nLENS NAME:        Hypothesis\nSEED WORD:        Epiphany\nRAW CONTENT:\n---\n${content}\n---\n\nSkill: vault/knowledge/resources/skills/doc-synth.md`;
}


// ── UX Bridge Default Workflow Runner ─────────────────────────────────────
// The one ITERATIVE runner. UX Bridge does not take a shot and finish: it
// interviews the PM ONE QUESTION AT A TIME until (validated fields / 11) is
// >= 95%, then compiles the UX Hand-off Specification. So its step machine is
// a loop, not a ladder:
//
//   awaiting-bridge  → the agent asked a question; the human pastes their
//                      ANSWER back (not the agent's output — the agent's
//                      next question arrives in response)
//   interview        → the accumulated answers are re-sent; the agent either
//                      asks the next question or emits the spec
//   post-processing  → the spec was written into the file at status ux-ready
//
// The "ask one question at a time" rule is load-bearing and is stated in both
// the skill and the agent definition. Batching questions produces vaguer
// answers, so Prism asks the human to paste each answer individually rather
// than accepting a batch.

const UX_ANSWER_MARK = '## UX Interview (Prism log)';

// Answers on this path are NOT shape-verified (deliberately — an answer is not
// agent output; see _wfUxRespondMaybeSpec). This floor is the suspender: long
// enough that no real answer to a UX field is rejected, short enough to catch
// a stray keystroke or an accidental paste. Below it, Prism refuses and says
// why rather than letting a fragment become "a validated answer" the agent
// has been told to trust. 20 characters ≈ a short sentence, which is the
// shortest thing worth accepting as an answer or an explicit N/A.
const UX_MIN_ANSWER_CHARS = 20;

async function _wfUxInit() {
  // F23: load this lens's threshold before any prompt is built, so the very
  // first prompt already carries the bar. An unfilled cache produces no
  // block, which would make the setting apply from the second turn onward.
  await _wfLoadThresholds();
  await _wfThresholdBlock(_chat.workflowId);

  // F3: shared resume — replay the real session, restore the paused step.
  if (await _wfResumeFromPause()) return;

  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(_chat.artifactPath)}`);
    _chat.artifactContent = content;
    _chat.artifactMeta    = parseMarkdownMeta(content);
  } catch (e) {
    _chatAgentSay(`⚠️ Could not load artifact at \`${_chat.artifactPath}\`: ${e.message}`);
    return;
  }

  const meta = _chat.artifactMeta;
  const type = (meta.artifact_type || meta.type || '').toLowerCase().split(/[\s/]/)[0];
  const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md', '');

  // UX Bridge consumes the PM's words. A binary or code artifact has no
  // description to interview about.
  const blocked = ['media', 'application', 'code'];
  if (blocked.includes(type)) {
    _chatAgentSay(
      `⚠️ Artifact type **"${type}"** cannot be processed by the UX Bridge workflow.\n\n` +
      `UX Bridge interviews the PM about a feature description, so it needs ` +
      `**formatted**, **unordered** or **dictation** text. Convert it first, or ` +
      `send it through the Requirements workflow instead.`
    );
    _chat.wfStep = 'blocked';
    return;
  }

  _chat.wfStep = 'awaiting-bridge';
  _chat.messages[_chat.messages.length - 1] = {
    role: 'agent',
    text:
      `**Step 1 complete — artifact type detected: \`${type || 'unordered'}\`**\n\n` +
      `This goes to the **UX Bridge**, which interviews you one question at a time ` +
      `until all 11 mandatory UX fields are validated (≥95% confidence), then ` +
      `compiles the UX Hand-off Specification.\n\n` +
      `Run the prompt below through your agent. It will either ask its first ` +
      `question or — if your description is already complete — go straight to the spec.`,
    attachments: [],
    codeBlock: _wfUxBridgePrompt(_chat.artifactPath, name, _chat.artifactContent),
  };
  _wfRerenderThread();
}

function _wfUxRespond(userText) {
  const step = _chat.wfStep;

  // The interview loop, and it works differently from the other three runners.
  //
  // F2's paste-back verification assumes the human pastes AGENT OUTPUT — a
  // PRD, a brief — and checks its structure before advancing. In an interview
  // the human pastes their ANSWER to a question, which is neither of the
  // shape's kinds, so the check would return "unrecognized" and the loop
  // would stall on a red card forever.
  //
  // So the answer is appended to the interview and the bridge is simply
  // re-entered. There is nothing to verify: the machine cannot judge whether
  // an answer is any good, and it does not need to — the agent decides
  // whether the field is satisfied when it re-reads the log. Prism's job is
  // to carry the answer forward, not to grade it (GN-009).
  if (step === 'awaiting-bridge' || step === 'interview') {
    // An answer to the interview is not agent output, so it is not verified.
    // But the paste MIGHT be the finished spec — the agent replies with it
    // once confidence hits 95%. So check first: if this is a spec, run it
    // through the real shape check and the terminal write; otherwise treat it
    // as an answer and carry the interview forward.
    _wfUxRespondMaybeSpec(userText);
    return;
  }

  if (step === 'post-processing') {
    _chatAgentSay(
      'Please choose one of the options above to continue. To answer more interview ' +
      'questions instead, choose **B — Re-run with additional input**.'
    );
    return;
  }

  if (step === 'inquiry') {
    // Option B path: resume the interview with the extra context.
    const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md', '');
    const enriched = (_chat.artifactContent || '') + '\n\n--- Additional context from user ---\n' + userText;
    _chat.wfStep = 'interview';
    _chat.messages.push({
      role: 'agent',
      text: 'Resuming the **UX Bridge** interview with your additional context. Paste the agent’s next question or the finished spec back here.',
      attachments: [],
      codeBlock: _wfUxBridgePrompt(_chat.artifactPath, name, enriched),
    });
    _wfRerenderThread();
    return;
  }

  _chatAgentSay('Type a message or use the buttons above to choose the next step.');
}

async function _wfUxRespondMaybeSpec(userText) {
  // The paste is either the PM's answer to a question, or the agent's finished
  // specification. Cheap structural probe first: only a document carrying the
  // spec heading can possibly be a spec, so ordinary answers skip the
  // round-trip entirely.
  const looksLikeSpec = /UX\s*[-–]?\s*Hand[-\s]?off\s*Specification/i.test(userText || '');
  if (looksLikeSpec) {
    // It claims to be a spec — verify it properly, and let F2 handle the
    // verdict (match → written at ux-ready; partial/unrecognized → steering
    // doors).
    _wfVerifyPasted(userText, 'ux-handoff-spec');
    return;
  }
  // Suspenders on the answer path. The spec gate is the one that matters, and
  // it is strict; but answers bypass it by design, so the cheap failure modes
  // are checked here instead of trusting the agent to notice them:
  //
  //   empty    — the send button is reachable with no text at all
  //   too thin — a fragment that cannot be an answer to a real question
  //
  // Both are refused with an explanation rather than silently carried into
  // the answer log, where they would quietly become "a validated answer" the
  // agent has been told to trust. Anything longer is passed through: judging
  // answer QUALITY is the agent's call, not Prism's (GN-009).
  const answer = (userText || '').trim();
  if (answer.length === 0) {
    _chatAgentSay('That came through empty. The bridge is waiting on an **answer** to the ' +
      'last question — type or dictate one, or paste the finished specification if the ' +
      'agent has reached 95%.');
    _wfRerenderThread();
    return;
  }
  if (answer.length < UX_MIN_ANSWER_CHARS) {
    _chatAgentSay(
      `⚠️ That is only **${answer.length} characters**, which is too thin to be an answer ` +
      `to a UX field. It was not added to the interview log — the agent would treat it ` +
      `as a validated answer and build the spec on it.\n\n` +
      `If that really is everything the field needs, say so in a sentence and it will ` +
      `be accepted as an explicit N/A.`
    );
    _wfRerenderThread();
    return;
  }
  _wfUxAdvance();
}

function _wfUxAdvance() {
  // Carry the interview forward: re-issue the bridge prompt with every answer
  // so far. If the agent believes it is finished it replies with the spec,
  // which is verified and (if it holds up) written to the lens file.
  const name = _chat.artifactTitle
    || (_chat.artifactPath || '').split('/').pop().replace('.md', '');
  _chat.wfStep = 'interview';
  _chat.messages.push({
    role: 'agent',
    text:
      'Answer recorded — the interview is still open. Run the updated prompt ' +
      'below (it carries every answer so far) and paste the agent’s next ' +
      'question, or the finished specification if confidence has reached 95%.',
    attachments: [],
    codeBlock: _wfUxBridgePrompt(_chat.artifactPath, name, _chat.artifactContent || ''),
  });
  _wfRerenderThread();
  _chatScheduleSave();
}

function _wfUxPostProcessMsg() {
  return `✅ UX Hand-off Specification received and written into the file ` +
         `(status: \`ux-ready\`). It is now ready to hand to the UX team — ` +
         `no follow-up request should be needed.\n\nChoose how to proceed:` + _wfDeltaAnchor();
}

function _wfUxBridgePromptRaw(path, name, content) {
  // The answer log is appended to the PM description so the agent sees the
  // whole interview, not just the latest turn — the skill's loop is stateful,
  // and a stateless prompt would restart the interview every turn.
  const answers = _chat.messages
    .filter(m => m.role === 'user' && m.text)
    .map(m => m.text.trim())
    .filter(Boolean);
  const log = answers.length
    ? `\n\n${UX_ANSWER_MARK}\nThe PM has already given ${answers.length} ` +
      `answer(s) in this interview. Treat each as a validated answer, then ` +
      `continue from where you left off — do not re-ask anything already answered:\n\n` +
      answers.map((a, i) => `**Answer ${i + 1}:**\n${a}`).join('\n\n') + '\n'
    : '';
  return `ARTIFACT TYPE:    formatted
ARTIFACT PATH:    ${path}
LENS NAME:        Requirement
DOCUMENT NAME:    ${name}

PM DESCRIPTION:
---
${content}
---${log}
PRODUCT CONTEXT:
---
(no product documentation supplied — if none exists in vault/knowledge/product/, say so and adjust your questions accordingly)
---

UX REQUIREMENTS:  vault/knowledge/process/ux-information-requirements.md

Skill: vault/knowledge/resources/skills/ux-bridge.md

Ask ONE question per turn, and say which field it fills and why it matters.
Stop the moment confidence reaches 95% — do not ask for "just one more thing".
`;
}


// ── F2 — Paste-back verification ────────────────────────────────────────────
// The machine checks pasted agent output against the skill's declared output
// shape (POST /verify — deterministic, no LLM). Structure verified by the
// machine; content stays the human's to steer (GN-009). Silent advancement
// on garbage was scattered light (lenscraft/04 — F2).

// Shapes whose output is the workflow's FINISHED artifact: written into the
// lens file and the workflow moves to post-processing. A shape not listed
// here is either an intermediate step (intent-synth, doc-synth) or, for
// ux-handoff-spec, a shape whose *kind* decides — a clarifying question is
// intermediate, a compiled spec is terminal. That per-kind decision lives in
// _wfAdvanceVerified, and _wfApplyAccepted checks isInquiry before writing.
const _VERIFY_TERMINAL = {
  'prd-gate': true,
  'structured-account': true,
  'hypothesis-brief': true,
  'ux-handoff-spec': true,     // terminal only when kind === 'spec'
};

async function _wfVerifyPasted(userText, shape) {
  let v;
  try {
    v = await apiPost('/verify', { shape, content: userText });
  } catch (e) {
    // Verification unavailable — never block the flow on a failed check.
    v = { ok: true, verdict: 'match', kind: null, kind_label: 'unverified',
          hits: 0, total: 0, missing: [], shape,
          advice: 'Verification endpoint unreachable — advancing without a shape check.' };
  }
  if (!v.ok) {
    v = { ...v, verdict: 'match', kind: null, kind_label: 'unverified',
          hits: 0, total: 0, missing: [], shape, advice: v.error || 'Skipped shape check.' };
  }

  // F24: the structural check above is a FLOOR. Ask the agent whether the
  // artifact actually meets the bar, and let THAT decide the step.
  const res = await _wfAdjudicate(userText, shape);

  const idx = _chat.messages.length - 1;   // the user's paste

  // A judged at_threshold advances automatically, exactly as a structural
  // match used to. Everything else needs a human decision, and the doors now
  // explain WHY — the judgment, the reason, and the agent's own confidence.
  const judgedClear = res.ok && res.asked && res.verdict === 'at_threshold';

  const card = {
    ...v, shape, msgIdx: idx,
    accepted: false,
    judgment: res,
    // done means "the step has moved on". Only a clear judgment does that
    // on its own.
    done: judgedClear,
    clarity: res.verdict,
  };
  _chat.messages.push({ role: 'agent', text: '', attachments: [], verify: card });

  if (judgedClear) {
    // Pass the CARD, not the bare floor object. _wfApplyAccepted reads
    // v.judgment to record the agent, its confidence, and its reasoning in
    // the artifact; passing the pre-adjudication object silently lost all
    // three, so a past artifact recorded the threshold but not who cleared
    // it. F26's human walkthrough is what caught this.
    _wfAdvanceVerified(card, userText);
  } else if (res.ok && res.asked && res.verdict === 'below_threshold'
             && (res.judgment.questions || []).length) {
    // F24: the loop. The agent named specific gaps; show them and open the
    // answering step, so "below threshold" is a route forward rather than a
    // dead end.
    //
    // The previous output and the step we came from are captured so the
    // re-run can show the agent what it originally produced and return to the
    // right step afterwards. Both are cleared by _wfClarityAnswerStep.
    // `_chat.wfStep` IS the step we came from — _wfVerifyPasted has no local
    // copy, and by the time this runs the caller has not changed it.
    _chat.pendingReturnStep = _chat.wfStep;
    _chat.clarityPrevOutput = userText;
    _chat.wfStep = 'clarity-answers';
    _chat.pendingQuestions = res.judgment.questions;
    _chat.pendingShape = shape;
    _chatAgentSay(
      `${_wfJudgmentSummary(res)}\n\n`
      + `**Answer them below.** When you send your answers, Prism re-runs the skill `
      + `with them added to the context — it will judge the new output again against `
      + `the same ${res.threshold}% bar.`);
  }
  _wfRerenderThread();
  _chatScheduleSave();
}

function _verifyCardHtml(idx) {
  const v = _chat.messages[idx].verify;
  if (!v) return '';
  // F24: the agent's judgment is shown ABOVE the structural verdict, because
  // it is the thing that actually decided the step. The floor is demoted and
  // labelled as such — it is a hint about shape, not an assessment of clarity.
  const judgmentHtml = v.judgment ? _wfJudgmentSummary(v.judgment) : '';
  const cls = v.verdict === 'match' ? 'pass' : v.verdict === 'partial' ? 'partial' : 'fail';
  const icon = v.verdict === 'match' ? '✅' : v.verdict === 'partial' ? '🟡' : '🔴';
  const head = v.verdict === 'match'
    ? `Shape check — ${v.kind_label || 'structure recognised'}`
    : v.verdict === 'partial'
      ? `Shape partially recognised — ${v.kind_label || 'shape unclear'}`
      : 'Shape not recognised';
  const missing = (v.missing || []).length
    ? `<ul class="wf-verify-missing">${v.missing.map(m => `<li>${escHtml(m)}</li>`).join('')}</ul>`
    : '';
  const floorNote = judgmentHtml
    ? `<div class="wf-verify-floor-note">Structural floor only — it can catch a missing
       section, but it cannot judge clarity.</div>`
    : '';
  // A structural `match` no longer auto-advances on its own — only a judged
  // at_threshold does. So the doors appear for a structural match too when the
  // agent did not clear it, which is the whole point: the floor cannot approve.
  const needsDecision = !v.done;
  const doors = v.done
    ? `<div class="wf-verify-applied">${v.accepted ? '✓ accepted — workflow advanced' : '✓ re-run requested'}</div>`
    : needsDecision
      ? `<div class="wf-verify-doors">
           <button class="wf-door" onclick="_verifyAccept(${idx})">✓ Accept anyway</button>
           <button class="wf-door" onclick="_verifyRerun(${idx})">↻ Re-run the skill</button>
         </div>`
      : '';
  return `
    <div class="wf-verify ${cls}">
      ${judgmentHtml}
      <div class="wf-verify-head">${icon} ${head}
        <span class="wf-verify-score">${v.total ? v.hits + '/' + v.total + ' markers' : ''}</span>
      </div>
      <div class="wf-verify-body">
        ${escHtml(v.advice || '')}${missing}${floorNote}
      </div>
      ${doors}
    </div>`;
}

function _verifyAccept(idx) {
  const v = _chat.messages[idx].verify;
  if (!v || v.done) return;
  const userText = _chat.messages[v.msgIdx]?.text || '';
  v.done = true; v.accepted = true;
  _wfAdvanceVerified(v, userText);
  _wfRerenderThread();
  _chatScheduleSave();
}

function _verifyRerun(idx) {
  const v = _chat.messages[idx].verify;
  if (!v || v.done) return;
  v.done = true; v.accepted = false;
  // Re-issue the last prompt with the missing sections called out —
  // steering, not authorship: the human edits the prompt before re-sending.
  let lastPrompt = '';
  for (let i = _chat.messages.length - 1; i >= 0; i--) {
    if (_chat.messages[i].codeBlock) { lastPrompt = _chat.messages[i].codeBlock; break; }
  }
  const note = `\n\n[Prism steering — address these before regenerating]\nMissing structural sections in the previous output:\n${(v.missing || []).map(m => '- ' + m).join('\n')}\n`;
  _chat.messages.push({
    role: 'agent',
    text: `Re-run the skill with this steering note appended — it calls out the sections the previous output was missing.`,
    attachments: [],
    codeBlock: lastPrompt ? lastPrompt + note : `The previous output was missing: ${(v.missing || []).join('; ')}. Please regenerate.`,
  });
  _wfRerenderThread();
  _chatScheduleSave();
}

// ── F24: the agent's judgment, and the loop it drives ─────────────────────
//
// F2 verified PASTED OUTPUT against regex markers. That is a structural
// floor, and it is useful for catching a paste that is obviously the wrong
// shape. It is not a clarity gate, and the 95% it implied was never computed —
// the marker for "clarity" was the agent's own CLAIM that it had reached 95%.
//
// F24 asks the agent. This function is the seam: the structural check still
// runs and is still shown, but the DECISION — advance, ask, or hand back to
// the human — comes from the agent's judgment, and the human's configured
// threshold.
//
// Three failure states are kept distinct, because collapsing them is how the
// old gate lied:
//   judged at_threshold    → advance
//   judged below_threshold → loop: show the agent's DERIVED questions
//   no usable judgment     → the human decides, explicitly, with the reason
//
// "No usable judgment" is a real and common case (no integration configured,
// the service down, a reply we could not parse). It must NOT silently fall back
// to the structural verdict, because that is precisely what made the old gate
// indistinguishable from a real assessment.

async function _wfAdjudicate(userText, shape) {
  const lens = _chat.workflowId || '';
  let res = null;
  try {
    res = await apiPost('/adjudicate', {
      artifact: userText,
      lens: lens,
      shape: shape || '',
    });
  } catch (e) {
    return {
      ok: false,
      verdict: 'unjudged',
      asked: false,
      agent_error: 'Could not reach the clarity check — ' + e.message,
      floor: null,
    };
  }
  return { ...res, ok: true };
}

// The human-facing summary of a judgment. Shown in the verdict card so the
// number, the reason and the agent are all visible — the whole point is that
// a human can disagree with the judgment, which they cannot do if they cannot
// see it.
function _wfJudgmentSummary(res) {
  // Why THIS agent judged this lens, when the answer is not the obvious one.
  // An explicit route needs no commentary. A fallback or an unclaimed lens
  // does: F26 writes the judge into every artifact, so an arbitrary judge
  // became legible — this makes it correctable without a file edit to find out.
  // Declared first because the unjudged branch needs it too, and that is
  // precisely the case a wrong route produces.
  const sel = (res && res.selection) || {};
  const route = (sel.selection === 'fallback' || sel.selection === 'unclaimed')
    ? `<div class="wf-judge-route">🧭 <strong>Routing:</strong> ${escHtml(sel.why || '')}</div>`
    : '';

  if (!res || res.ok === false) {
    return `<div class="wf-judge wf-judge-none">`
      + `⚠️ <strong>Nothing was judged.</strong> `
      + escHtml((res && res.agent_error) || 'The clarity check could not run.')
      + ` The structural check below cannot assess clarity — it only looks at shape.`
      + `</div>`;
  }
  if (!res.asked) {
    return `<div class="wf-judge wf-judge-none">`
      + `⚠️ <strong>Unjudged — nobody was asked.</strong> `
      + escHtml(res.agent_error || 'No agent integration is configured.')
      + ` The structural check below is a floor only; it cannot approve an artifact.`
      + route
      + `</div>`;
  }

  const j = res.judgment || {};
  const thr = res.threshold;
  const who = j.agent_title || j.agent || 'the agent';
  const conf = j.confidence ? ` (its own confidence ${j.confidence}%)` : '';

  if (res.verdict === 'at_threshold') {
    return `<div class="wf-judge wf-judge-at">`
      + `✅ <strong>At threshold.</strong> `
      + `${escHtml(who)} judged this at ${thr}%${conf}. `
      + (j.reasoning ? `<em>${escHtml(j.reasoning)}</em>` : '')
      + route
      + `</div>`;
  }
  if (res.verdict === 'below_threshold') {
    const qs = (j.questions || [])
      .map(q => `<li>${escHtml(q)}</li>`).join('');
    return `<div class="wf-judge wf-judge-below">`
      + `🟡 <strong>Below threshold.</strong> `
      + `${escHtml(who)} judged this at ${thr}%${conf}. `
      + (j.reasoning ? `<em>${escHtml(j.reasoning)}</em>` : '')
      + (qs ? `<div class="wf-judge-gaps">Gaps it identified — answer these and it re-runs:</div><ul class="wf-judge-questions">${qs}</ul>` : '')
      + route
      + `</div>`;
  }
  // uncertain, or a reply we could not parse.
  const why = j.parse_failed
    ? `${escHtml(who)} replied with something Prism could not read, so no judgment was extracted.`
    : `${escHtml(who)} cannot tell${j.reasoning ? `: <em>${escHtml(j.reasoning)}</em>` : '.'}`;
  return `<div class="wf-judge wf-judge-uncertain">`
    + `🔵 <strong>Uncertain.</strong> ${why} `
    + `This is an opinion about its own confidence, not a pass.`
    + `</div>`;
}
// Single source of truth for "the paste was accepted" transitions — used by
// both auto-advance (match) and the Accept-anyway door (partial/fail).
function _wfAdvanceVerified(v, userText) {
  const isTerminal = !!_VERIFY_TERMINAL[v.shape];
  const isInquiry  = v.kind === 'inquiry';

  // Terminal output → write it into the lens file (Output Handling rule in
  // the skill files: "Save as the main content… Set **Status:** review").
  if (isTerminal && !isInquiry) _wfApplyAccepted(v, userText);

  if (_chat.workflowId === 'requirements-default') {
    if (v.shape === 'intent-synth') {
      const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');
      const prdPrompt = _wfReqPrdGatePrompt(_chat.artifactPath, name, userText);
      _chat.wfStep = 'awaiting-prd-gate';
      _chat.messages.push({ role: 'agent', text: 'Intent Synthesizer output accepted.\n\nNow run this through the **PRD Gate**. Paste the output back here.', attachments: [], codeBlock: prdPrompt });
    } else if (v.shape === 'prd-gate') {
      if (isInquiry) {
        _chat.wfStep = 'inquiry';
        _chat.messages.push({ role: 'agent', text: 'The PRD Gate has questions — its certainty is below 95%. Answer them below; when you send your answers Prism re-runs the gate with the enriched input.', attachments: [] });
      } else {
        _chat.wfStep = 'post-processing';
        _chat.messages.push({ role: 'agent', text: _wfReqPostProcessMsg(), attachments: [] });
      }
    }
  } else if (_chat.workflowId === 'rationalizations-default') {
    _chat.wfStep = 'post-processing';
    _chat.messages.push({ role: 'agent', text: _wfRatPostProcessMsg(), attachments: [] });
  } else if (_chat.workflowId === 'hypotheses-default') {
    if (v.shape === 'doc-synth') {
      const name = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');
      const gatePrompt = _wfHypGatePrompt(_chat.artifactPath, name, userText);
      _chat.wfStep = 'awaiting-clarification';
      _chat.messages.push({ role: 'agent', text: 'Synthesis Blocks accepted.\n\nNow run them through the **Clarification Gate** to produce the hypothesis brief. Paste the output back here.', attachments: [], codeBlock: gatePrompt });
    } else if (v.shape === 'hypothesis-brief') {
      if (isInquiry) {
        _chat.wfStep = 'inquiry';
        _chat.messages.push({ role: 'agent', text: 'The Clarification Gate has questions — its certainty is below 95%. Answer them below; when you send your answers Prism re-runs the gate with the enriched input.', attachments: [] });
      } else {
        _chat.wfStep = 'post-processing';
        _chat.messages.push({ role: 'agent', text: _wfHypPostProcessMsg(), attachments: [] });
      }
    }
  } else if (_chat.workflowId === 'ux-bridge-default') {
    // The interview loop. A QUESTION means the agent is still interviewing:
    // the human answered the previous question, so we re-enter the agent with
    // the accumulated answer log and wait for its next question or the spec.
    // A SPEC means confidence hit 95% and the spec was already written into
    // the file by _wfApplyAccepted (ux-handoff-spec is terminal).
    if (isInquiry) {
      _chat.wfStep = 'interview';
      _chat.messages.push({
        role: 'agent',
        text:
          'Answer recorded — the interview is still open. Run the updated prompt ' +
          'below (it carries every answer so far) and paste the agent’s next ' +
          'question, or the finished specification if confidence has reached 95%.',
        attachments: [],
        codeBlock: _wfUxBridgePrompt(
          _chat.artifactPath,
          _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md',''),
          _chat.artifactContent || ''),
      });
    } else {
      _chat.wfStep = 'post-processing';
      _chat.messages.push({ role: 'agent', text: _wfUxPostProcessMsg(), attachments: [] });
    }
  }
}

// Write accepted terminal agent output into the lens file.
async function _wfApplyAccepted(v, userText) {
  const lensPath = _chat.artifactPath;   // capture up front — may clear mid-flight
  if (!lensPath) return;
  try {
    const { content } = await apiGet(`/file?path=${encodeURIComponent(lensPath)}`);
    const lines = content.split('\n');
    // Preserve frontmatter (through the first ---), then the seed section
    // (Genesis / Epiphany / Gibberish provenance) through its closing ---.
    let dashCount = 0, provEnd = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === '---') {
        dashCount++;
        if (dashCount === 2) { provEnd = i; break; }
      }
    }
    const keep = (provEnd >= 0 ? lines.slice(0, provEnd + 1) : lines).join('\n');
    const today = new Date().toISOString().slice(0, 10);
    // UX Bridge's Output Handling rule is specific: the spec lands in
    // vault/requirements/ at status `ux-ready`, not the generic `review` every
    // other terminal shape uses. "ux-ready" is the signal the UX team reads.
    const isUxSpec = v.shape === 'ux-handoff-spec' && v.kind === 'spec';
    const nextStatus = isUxSpec ? 'ux-ready' : 'review';
    const updatedHead = keep
      .replace(/\*\*Status:\*\*.*/i, `**Status:** ${nextStatus}`)
      .replace(/\*\*Last updated:\*\*.*/i, `**Last updated:** ${today}`);
    const sectionLabel = ({
      'prd-gate': '## PRD (agent output, judged by the agent, shape-checked by Prism)',
      'structured-account': '## Structured Account (agent output, judged by the agent, shape-checked by Prism)',
      'hypothesis-brief': '## Hypothesis brief (agent output, judged by the agent, shape-checked by Prism)',
      'ux-handoff-spec': '## UX Hand-off Specification (agent output, judged by the agent, shape-checked by Prism)',
    })[v.shape] || '## Agent output (judged by the agent, shape-checked by Prism)';

    // F23: record the bar this artifact was produced under. Months later,
    // "why is this thinner than the last one?" is answerable from the file
    // rather than from memory — the threshold is a human decision that varies
    // per lens and over time, so an artifact without it is unexplainable.
    const thrLens = _chat.workflowId || '';
    const thrVal = _wfThresholdValue(thrLens);
    const thrEntry = _thresholdMeta && _thresholdMeta.thresholds
      ? _thresholdMeta.thresholds[thrLens] : null;
    const thrOrigin = thrEntry && thrEntry.source === 'config'
      ? 'set by the human' : 'Prism default';

    // F25: the JUDGMENT goes into the file too — the agent, its own
    // confidence, and its reasoning. The threshold alone records the bar; this
    // records who cleared it and why, which is the part that makes a past
    // artifact auditable rather than merely dated.
    //
    // Prefer the server's own `record` (adjudicate.format_for_record) so the
    // artifact and the on-screen card cannot drift apart — one formatter, not
    // two. Fall back to assembling it here for the Accept-anyway door, where
    // the card carries a judgment the server never scored.
    const clarityBlock = (() => {
      if (v.judgment && v.judgment.record) return `\n\n${v.judgment.record}\n`;
      const J = (v.judgment && v.judgment.judgment) || null;
      if (J) {
        const who = J.agent_title || J.agent || 'the agent';
        const label = {
          at_threshold: 'at threshold',
          below_threshold: 'below threshold (accepted by the human)',
          uncertain: 'uncertain (accepted by the human)',
        }[J.verdict] || J.verdict;
        let out = `\n\n**Clarity:** ${label} — judged at ${thrVal}% threshold`
          + (J.confidence ? ` (agent confidence ${J.confidence}%)` : '');
        out += `\n**Judged by:** ${who} — ${J.reasoning || 'no reasoning returned'}`;
        // The routing line is in the SERVER's record already (format_for_record
        // takes the selection), and the block below is written verbatim, so
        // there is deliberately nothing added here. A second formatter is how
        // the artifact and the on-screen card drifted apart in F26.
        if (J.questions && J.questions.length) {
          out += '\n\n**Gaps the agent identified at the time:**';
          for (const q of J.questions) out += `\n- ${q}`;
        }
        return out + '\n';
      }
      if (v.judgment && v.judgment.asked === false) {
        return '\n\n**Clarity:** unjudged — no agent was available to assess this. '
          + 'It was accepted on the human\'s judgement.\n';
      }
      return '';
    })();

    const thrLine = thrVal
      ? `\n\n**Confidence threshold:** ${thrVal}% (${thrOrigin} — set before this lens began)`
      : '';

    await apiPost('/file', {
      path: lensPath,
      content: `${updatedHead}\n\n${sectionLabel}${thrLine}${clarityBlock}\n\n${userText.trim()}\n`,
    });
    toast(isUxSpec
      ? '✓ UX Hand-off Specification written — status set to ux-ready'
      : '✓ Output written into the lens file — status set to review');
  } catch (e) {
    toast(`⚠️ Could not write output into the lens file: ${e.message}`, true);
  }
}

function _wfRerenderThread() {
  const t = document.getElementById('wf-thread');
  if (t) { t.innerHTML = _chat.messages.map(_chatBubbleHtml).join(''); _chatScrollBottom(); }
}


// ── F3 — Resume fidelity ────────────────────────────────────────────────────
// One resume path for all three workflow runners. Replay the real session
// from the machine-readable sidecar (messages, prepared prompts, verdict
// cards with live Accept/Re-run doors), restore the paused step, and hand
// the human exactly the prompt their step needs. No more context blob.

async function _wfResumeFromPause() {
  const pausePath = _chatPausePath();
  if (!pausePath) return false;

  let pauseContent;
  try {
    ({ content: pauseContent } = await apiGet(`/file?path=${encodeURIComponent(pausePath)}`));
  } catch (_) { return false; }   // no pause file — start fresh

  const pauseMeta = parseMarkdownMeta(pauseContent);
  if (pauseMeta.step) _chat.wfStep = pauseMeta.step;

  // 1) Replay the real messages from the sidecar.
  let replayed = false;
  const sessPath = _chatSessionPath();
  if (sessPath) {
    try {
      const { content: sessRaw } = await apiGet(`/file?path=${encodeURIComponent(sessPath)}`);
      const sess = JSON.parse(sessRaw);
      if (Array.isArray(sess.messages)) {
        _chat.messages = sess.messages.map(m => {
          const msg = {
            role: m.role === 'agent' ? 'agent' : 'user',
            text: m.text || '',
            attachments: (m.attachments || []).map(a => ({ name: a.name })),
          };
          if (m.codeBlock) msg.codeBlock = m.codeBlock;
          if (m.stageSavedPath) msg.stageSavedPath = m.stageSavedPath;
          if (m.verify) msg.verify = m.verify;   // doors stay live unless done
          return msg;
        });
        // Re-index verdict cards: msgIdx must point at the replayed positions.
        _chat.messages.forEach((m, i) => {
          if (m.verify && typeof m.verify.msgIdx === 'number') m.verify.msgIdx = i - 1;
        });
        replayed = true;
      }
    } catch (_) { /* sidecar missing or corrupt — fall back below */ }
  }
  if (!replayed) {
    // Legacy session (pre-F3): no replayable state. Surface the pause note,
    // then re-issue the step's prompt below — the human loses no forward
    // motion, only the old scrollback.
    const note = pauseContent.match(/## How to Resume\n\n[\s\S]*?\n\n---/)?.[0]
      ?.replace(/## How to Resume\n\n/, '').replace(/\n\n---/, '') || '';
    _chat.messages = [{
      role: 'agent',
      text: `🔄 **Resuming from saved checkpoint** (paused at step: \`${_chat.wfStep}\`)\n\nThis session was saved before replay support existed, so the old scrollback is available in the pause checkpoint file — the workflow itself picks up right here.\n\n${note ? '> ' + note : ''}`.trim(),
      attachments: [],
    }];
  }

  // 2) Make sure the artifact content is loaded — prompt re-issue and the
  //    legacy fallback both need it.
  if (!_chat.artifactContent && _chat.artifactPath) {
    try {
      const { content } = await apiGet(`/file?path=${encodeURIComponent(_chat.artifactPath)}`);
      _chat.artifactContent = content;
      _chat.artifactMeta    = parseMarkdownMeta(content);
    } catch (_) {}
  }

  // 3) Step-specific resume message. For awaiting-* steps the skill prompt
  //    is the thing in hand — replay it if the scrollback doesn't end with
  //    one (covers legacy sessions and any session whose last message was
  //    a user paste).
  const step = _chat.wfStep;
  const name = _chat.artifactTitle || (_chat.artifactPath || '').split('/').pop().replace('.md','');
  const type = ((_chat.artifactMeta && _chat.artifactMeta.type) || 'unordered').toLowerCase();
  // The scrollback already hands the human the next action when it ends with
  // a prepared prompt OR a verdict card whose doors are still live (Accept /
  // Re-run re-issue the prompt themselves — a duplicate would be noise).
  const lastMsg = _chat.messages[_chat.messages.length - 1] || {};
  const endsWithPrompt = !!lastMsg.codeBlock
    || (!!lastMsg.verify && !lastMsg.verify.done);
  const wf = _chat.workflowId;

  let resumeMsg = null;   // {text, codeBlock?} or null = scrollback suffices
  if (step === 'awaiting-prd-gate' && !endsWithPrompt) {
    resumeMsg = {
      text: '**Resuming at: PRD Gate**\n\nHere is the PRD Gate prompt. Run it through your AI agent and paste the output back here.',
      codeBlock: _wfReqPrdGatePrompt(_chat.artifactPath, name, _chat.artifactContent || ''),
    };
  } else if (step === 'awaiting-intent-synth' && !endsWithPrompt) {
    const prompt = wf === 'rationalizations-default'
      ? _wfRatIntentSynthPrompt(_chat.artifactPath, type, _chat.artifactContent || '')
      : _wfReqIntentSynthPrompt(_chat.artifactPath, type, _chat.artifactContent || '');
    resumeMsg = {
      text: '**Resuming at: Intent Synthesizer**\n\nHere is the Intent Synthesizer prompt. Paste the output back here.',
      codeBlock: prompt,
    };
  } else if (step === 'awaiting-conv-synth' && !endsWithPrompt) {
    resumeMsg = {
      text: '**Resuming at: Conversation Synthesizer**\n\nHere is the Conv Synth prompt. Paste the output back here.',
      codeBlock: _wfRatConvSynthPrompt(_chat.artifactPath, type, _chat.artifactContent || ''),
    };
  } else if (step === 'awaiting-structure' && !endsWithPrompt) {
    resumeMsg = {
      text: '**Resuming at: Structured Account**\n\nHere is the structure prompt. Paste the output back here.',
      codeBlock: _wfRatStructurePrompt(_chat.artifactPath, name, _chat.artifactContent || ''),
    };
  } else if (step === 'awaiting-doc-synth' && !endsWithPrompt) {
    resumeMsg = {
      text: '**Resuming at: Document Synthesizer**\n\nHere is the Document Synthesizer prompt. Paste the output back here.',
      codeBlock: _wfHypDocSynthPrompt(_chat.artifactPath, type, _chat.artifactContent || ''),
    };
  } else if (step === 'awaiting-clarification' && !endsWithPrompt) {
    resumeMsg = {
      text: '**Resuming at: Clarification Gate**\n\nHere is the Clarification Gate prompt. Paste the output back here.',
      codeBlock: _wfHypGatePrompt(_chat.artifactPath, name, _chat.artifactContent || ''),
    };
  } else if ((step === 'awaiting-bridge' || step === 'interview') && !endsWithPrompt) {
    resumeMsg = {
      text: '**Resuming the UX Bridge interview**\n\nHere is the bridge prompt with every answer so far. Paste the agent’s next question, or the finished spec, back here.',
      codeBlock: _wfUxBridgePrompt(_chat.artifactPath, name, _chat.artifactContent || ''),
    };
  } else if (step === 'post-processing' && !endsWithPrompt) {
    resumeMsg = { text: wf === 'rationalizations-default' ? _wfRatPostProcessMsg()
                     : wf === 'hypotheses-default'         ? _wfHypPostProcessMsg()
                     : wf === 'ux-bridge-default'          ? _wfUxPostProcessMsg()
                     : _wfReqPostProcessMsg() };
  } else if (step === 'inquiry' && !endsWithPrompt) {
    resumeMsg = { text: 'The agent has questions (certainty below 95%). Answer them above — when you send your answers, Prism re-runs the skill with the enriched input.' };
  } else if (!replayed) {
    resumeMsg = { text: `Resumed. Current step: \`${step}\`. Send a message to continue.` };
  }

  if (resumeMsg) {
    _chat.messages.push({ role: 'agent', text: resumeMsg.text, attachments: [], ...(resumeMsg.codeBlock ? { codeBlock: resumeMsg.codeBlock } : {}) });
  }
  _wfRerenderThread();
  _chatScheduleSave();   // persist the resumed state immediately
  return true;
}





// ── Chat Auto-Save & Pause Checkpoint ──────────────────────────────────────

let _chatSaveTimer = null;

function _chatSavePath()  {
  if (!_chat.artifactPath) return null;
  return _chat.artifactPath.replace(/\.md$/, '-chat.md');
}
function _chatPausePath() {
  if (!_chat.artifactPath) return null;
  return _chat.artifactPath.replace(/\.md$/, '-pause.md');
}
// F3: machine-readable session sidecar — replays the real messages
// (code blocks, verdict cards, steering notes) instead of a text blob.
function _chatSessionPath() {
  if (!_chat.artifactPath) return null;
  return _chat.artifactPath.replace(/\.md$/, '-session.json');
}

function _chatSerializeMessages() {
  // Persist only what replay needs: role, text, prepared prompts, verdict
  // cards (pending Accept/Re-run decisions survive a pause), staging state.
  // Attachment payloads stay in the human-readable transcript, not here.
  return _chat.messages.map(m => ({
    role: m.role,
    text: m.text || '',
    codeBlock: m.codeBlock || null,
    stageSavedPath: m.stageSavedPath || null,
    verify: m.verify ? {
      ok: m.verify.ok, shape: m.verify.shape, verdict: m.verify.verdict,
      kind: m.verify.kind, kind_label: m.verify.kind_label,
      hits: m.verify.hits, total: m.verify.total,
      missing: m.verify.missing || [], advice: m.verify.advice || '',
      msgIdx: m.verify.msgIdx, accepted: m.verify.accepted, done: m.verify.done,
    } : null,
    attachments: (m.attachments || []).map(a => ({ name: a.name })),
  }));
}

function _chatScheduleSave() {
  if (!_chat.artifactPath) return;
  clearTimeout(_chatSaveTimer);
  _chatSaveTimer = setTimeout(_chatDoSave, 1200);
}

async function _chatDoSave() {
  const savePath = _chatSavePath();
  if (!savePath) return;
  const now = new Date();
  const stamp = now.toLocaleString('en-US', { month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit' });

  const lines = [
    `**Title:** ${escHtml(_chat.artifactTitle || savePath.split('/').pop().replace('.md',''))} — Workflow Session`,
    `**Workflow:** ${_chat.title}`,
    `**Artifact:** ${_chat.artifactPath}`,
    `**Step:** ${_chat.wfStep}`,
    `**Last saved:** ${stamp}`,
    ``,
    `---`,
    ``,
    `## Session Log`,
    ``,
    ..._chat.messages.filter(m => !m.verify || m.text).map(m => {
      const who = m.role === 'agent' ? '### 🤖 Agent' : '### 👤 You';
      const body = (m.text || '').replace(/\r?\n/g, '\n');
      const attach = (m.attachments || []).map(a => `> 📎 ${a.name}`).join('\n');
      const code   = m.codeBlock ? `\n\`\`\`\n${m.codeBlock}\n\`\`\`` : '';
      return `${who}\n\n${body}${attach ? '\n\n' + attach : ''}${code}\n`;
    }),
  ];

  try {
    await apiPost('/file', { path: savePath, content: lines.join('\n') });
    // F3: keep the machine-readable replay sidecar in lockstep so a resume
    // at any moment can restore the real session, not a blob.
    const sessPath = _chatSessionPath();
    if (sessPath) {
      try {
        await apiPost('/file', {
          path: sessPath,
          content: JSON.stringify({
            workflow: _chat.workflowId,
            step: _chat.wfStep,
            saved_at: now.toISOString(),
            messages: _chatSerializeMessages(),
          }, null, 2),
        });
      } catch (_) { /* sidecar is best-effort */ }
    }
    const el = document.getElementById('wf-save-status');
    if (el) el.textContent = `Auto-saved ${stamp}`;
  } catch(e) {
    const el = document.getElementById('wf-save-status');
    if (el) el.textContent = `⚠️ Save failed: ${e.message}`;
  }
}

async function wfPauseHere() {
  const pausePath = _chatPausePath();
  const savePath  = _chatSavePath();
  if (!pausePath) { await renderView('dashboard'); return; }

  // Build comprehensive pause checkpoint document
  const now = new Date();
  const stamp = now.toLocaleString('en-US', { month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit' });
  const name  = _chat.artifactTitle || _chat.artifactPath.split('/').pop().replace('.md','');

  const stepDescriptions = {
    'init':               'Workflow initialising — artifact not yet loaded.',
    'routing':            'Detecting artifact type and choosing agent path.',
    'clarity-answers': 'The agent judged the last output below threshold and named specific gaps. Answering them re-runs the skill.',
    'awaiting-doc-synth': 'Waiting for Document Synthesizer output from user.',
    'awaiting-bridge': 'UX Bridge interview — waiting for the agent’s next question or the finished spec.',
    'interview': 'UX Bridge interview in progress — the PM is answering questions.',
    'awaiting-clarification': 'Waiting for Clarification Gate output from user.',
    'awaiting-intent-synth': 'Waiting for Intent Synthesizer output from user.',
    'awaiting-conv-synth': 'Waiting for Conversation Synthesizer output from user.',
    'awaiting-structure':  'Waiting for Structured Account output from user.',
    'awaiting-prd-gate':  'Waiting for PRD Gate output from user.',
    'post-processing':    'Agent output received — awaiting post-processing choice.',
    'inquiry':            'Agent requested clarifications — collecting additional user input.',
    'done':               'Workflow complete.',
    'blocked':            'Workflow blocked — unsupported artifact type.',
  };
  const stepDesc = stepDescriptions[_chat.wfStep] || _chat.wfStep;

  const nextStepGuide = {
    'clarity-answers':     `Answer the agent's questions above, then send. Prism re-runs the skill with your answers and judges the new output against the same bar.`,
    'awaiting-intent-synth': `Run the **Intent Synthesizer** skill prompt shown in the last agent message above. Paste the output into the chat and send.`,
    'awaiting-conv-synth':   `Run the **Conversation Synthesizer** skill prompt shown above. Paste the output into the chat and send.`,
    'awaiting-structure':    `Run the **structure prompt** shown above. Paste the output into the chat and send.`,
    'awaiting-doc-synth':    `Run the **Document Synthesizer** skill prompt shown above. Paste the output into the chat and send.`,
    'awaiting-bridge':      `Run the **UX Bridge** prompt shown above. Paste the agent's next question — or the finished specification — into the chat and send.`,
    'interview':            `Answer the UX Bridge question above, then run the updated bridge prompt and paste the agent's next question (or the finished spec) back here.`,
    'awaiting-clarification':`Run the **Clarification Gate** skill prompt shown above. Paste the output into the chat and send.`,
    'awaiting-prd-gate':     `Run the **PRD Gate** skill prompt shown in the last agent message above. Paste the output into the chat and send.`,
    'post-processing':       `Choose one of the post-processing options presented in the last agent message.`,
    'inquiry':               `Type or attach the additional context requested by the agent, then send it.`,
  };
  const lensNoun = (LENS_CONFIGS[_chat.lensKey] || {}).noun || 'Lens';
  const nextGuide = nextStepGuide[_chat.wfStep] || `Resume the workflow from the ${lensNoun} lens and click Continue Workflow.`;

  // Summarise completed steps
  const completedSteps = [];
  const steps = _chat.wfStep;
  if (['awaiting-prd-gate','post-processing','inquiry','done'].includes(steps)) completedSteps.push('✅ Step 1 — Artifact type detected and routed');
  if (['post-processing','inquiry','done'].includes(steps)) completedSteps.push('✅ Step 2 — PRD Gate processing complete');
  if (steps === 'awaiting-intent-synth') completedSteps.push('✅ Step 1 — Artifact type detected (unordered/dictation)');
  if (completedSteps.length === 0) completedSteps.push('⏳ No steps completed yet');

  const transcriptLines = _chat.messages.map(m => {
    const who  = m.role === 'agent' ? '#### 🤖 Agent' : '#### 👤 You';
    const body = (m.text || '').replace(/\r?\n/g, '\n');
    const code = m.codeBlock ? `\n\`\`\`\n${m.codeBlock}\n\`\`\`` : '';
    return `${who}\n\n${body}${code}`;
  }).join('\n\n---\n\n');

  const pauseDoc = [
    `**Title:** ${name} — Pause Checkpoint`,
    `**Workflow:** ${_chat.title}`,
    `**Artifact:** ${_chat.artifactPath}`,
    `**Step:** ${_chat.wfStep}`,
    `**Paused:** ${stamp}`,
    ``,
    `---`,
    ``,
    `## Task at Hand`,
    ``,
    `Processing the ${lensNoun.toLowerCase()} **"${name}"** through the **${_chat.title}** workflow.`,
    `The session artifact lives at \`${_chat.artifactPath}\`.`,
    ``,
    `---`,
    ``,
    `## Progress So Far`,
    ``,
    ...completedSteps.map(s => `- ${s}`),
    ``,
    `**Current state:** ${stepDesc}`,
    ``,
    `---`,
    ``,
    `## How to Resume`,
    ``,
    `1. Open the **${lensNoun}** lens from the left navigation.`,
    `2. Click on **"${name}"** in the list.`,
    `3. Click **▶ Continue Workflow**.`,
    `4. ${nextGuide}`,
    ``,
    `---`,
    ``,
    `## Artifact Reference`,
    ``,
    `- **Path:** \`${_chat.artifactPath}\``,
    `- **Type:** ${_chat.artifactMeta?.type || 'unknown'}`,
    ...(savePath ? [`- **Session log:** \`${savePath}\``] : []),
    ``,
    `---`,
    ``,
    `## Full Session Transcript`,
    ``,
    transcriptLines,
  ].join('\n');

  try {
    // Save the pause checkpoint, the human-readable transcript, and the
    // machine-readable replay sidecar simultaneously (F3).
    const sessPath = _chatSessionPath();
    await Promise.all([
      apiPost('/file', { path: pausePath, content: pauseDoc }),
      savePath ? apiPost('/file', { path: savePath, content: await _chatBuildTranscript(stamp) }) : Promise.resolve(),
      sessPath ? apiPost('/file', { path: sessPath, content: JSON.stringify({
        workflow: _chat.workflowId,
        step: _chat.wfStep,
        saved_at: now.toISOString(),
        messages: _chatSerializeMessages(),
      }, null, 2) }) : Promise.resolve(),
    ]);
    toast('⏸ Progress saved — returning to Dashboard');
    setTimeout(() => renderView('dashboard'), 800);
  } catch(e) {
    toast(`⚠️ Could not save pause checkpoint: ${e.message}`, true);
  }
}

async function _chatBuildTranscript(stamp) {
  const lines = [
    `**Title:** ${_chat.artifactTitle || ''} — Workflow Session`,
    `**Workflow:** ${_chat.title}`,
    `**Artifact:** ${_chat.artifactPath}`,
    `**Step:** ${_chat.wfStep}`,
    `**Last saved:** ${stamp}`,
    ``,
    `---`,
    ``,
    `## Session Log`,
    ``,
    ..._chat.messages.filter(m => !m.verify || m.text).map(m => {
      const who  = m.role === 'agent' ? '### 🤖 Agent' : '### 👤 You';
      const body = (m.text || '').replace(/\r?\n/g, '\n');
      const code = m.codeBlock ? `\n\`\`\`\n${m.codeBlock}\n\`\`\`` : '';
      return `${who}\n\n${body}${code}\n`;
    }),
  ];
  return lines.join('\n');
}

function _chatTypingHtml() {
  return `<div class="wf-bubble-row agent">
    <div class="wf-bubble-label">🤖 Agent</div>
    <div class="wf-bubble agent wf-typing">
      <div class="wf-dot"></div><div class="wf-dot"></div><div class="wf-dot"></div>
    </div>
  </div>`;
}

function _chatScrollBottom() {
  requestAnimationFrame(() => {
    const t = document.getElementById('wf-thread');
    if (t) t.scrollTop = t.scrollHeight;
  });
}

// ── File attachment ─────────────────────────────────────────────────────────

function _chatPickFile() { /* native file input handles it */ }

function _chatHandleFiles(files) {
  if (!files || files.length === 0) return;
  Array.from(files).forEach(file => {
    // F21: attachments are read as text today, so a binary document would
    // arrive as mojibake. Route those through the document reader instead and
    // attach the EXTRACTED text — the agent should read the words, not the
    // container. The original filename is kept in the chip so provenance
    // survives the conversion.
    if (_isBinaryDocument(file.name)) {
      ingestDocument(file, { is_private: true, stage: false })
        .then(res => {
          _chat.pending.push({
            name: file.name,
            content: res.text || '',
            extracted: res.extractor,
          });
          _chatRenderPending();
          toast('Read ' + file.name + ' — ' +
                (res.chars || 0).toLocaleString() + ' characters via the ' +
                res.extractor + ' reader.');
        })
        .catch(err => toast(err.message, true));
      return;
    }
    const reader = new FileReader();
    reader.onload = e => {
      _chat.pending.push({ name: file.name, content: e.target.result });
      _chatRenderPending();
    };
    reader.onerror = () => toast(`Could not read ${file.name}`, true);
    reader.readAsText(file);
  });
  // Reset so the same file can be re-selected
  const inp = document.getElementById('wf-file-input');
  if (inp) inp.value = '';
}

function _chatRenderPending() {
  const el = document.getElementById('wf-pending');
  if (!el) return;
  el.innerHTML = _chat.pending.map((a, i) =>
    `<span class="wf-pending-chip">📎 ${escHtml(a.name)}<span class="rm" onclick="_chatRemoveAttachment(${i})">×</span></span>`
  ).join('');
}

function _chatRemoveAttachment(i) {
  _chat.pending.splice(i, 1);
  _chatRenderPending();
}

// ── Speech to text ──────────────────────────────────────────────────────────

function _chatToggleSpeech() {
  if (_chat.speechOn) {
    _chatStopSpeech();
  } else {
    _chatStartSpeech();
  }
}

function _chatStartSpeech() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { toast('Speech recognition is not available in this browser.', true); return; }

  const recog          = new SR();
  recog.continuous     = true;
  recog.interimResults = true;
  recog.lang           = 'en-US';

  let committed = ''; // text already appended to textarea before this session

  recog.onstart = () => {
    _chat.speechOn = true;
    const btn = document.getElementById('wf-mic-btn');
    if (btn) btn.classList.add('recording');
    const el = document.getElementById('wf-input');
    committed = el ? el.value : '';
  };

  recog.onresult = e => {
    let interim = '';
    let final   = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) final += e.results[i][0].transcript;
      else interim += e.results[i][0].transcript;
    }
    if (final) committed += (committed && !committed.endsWith(' ') ? ' ' : '') + final.trim();
    const el = document.getElementById('wf-input');
    if (el) {
      el.value = committed + (interim ? ' ' + interim : '');
      _chatAutoResize(el);
    }
  };

  recog.onerror = e => {
    if (e.error !== 'aborted') toast(`Speech error: ${e.error}`, true);
    _chatStopSpeech();
  };

  recog.onend = () => _chatStopSpeech();

  _chat.speechRecog = recog;
  recog.start();
}

function _chatStopSpeech() {
  _chat.speechOn = false;
  const btn = document.getElementById('wf-mic-btn');
  if (btn) btn.classList.remove('recording');
  if (_chat.speechRecog) {
    try { _chat.speechRecog.stop(); } catch(e) {}
    _chat.speechRecog = null;
  }
}

// ── Utilities ──────────────────────────────────────────────────────────────

function setTopbarAction(html) {
  document.getElementById('topbar-actions').innerHTML = html;
}

// ── F10: Auto-classification at ingest ────────────────────────────────────
// The lens system's own philosophy: classification is agent work. The UI
// used to ask the human to classify their own thought at every ingest
// surface. The machine infers from the text itself — and since R-03 there
// is NO human-facing type control at all: /classify is an advisory XHR
// (machine-to-machine), its verdict renders as a chip, and the boundary is
// enforced by e2e-verify-r3.js. A human-facing classification control
// "would recreate exactly the bug that /classify represents" (F31).
//
// Backend: POST /classify {content, filename} -> {type, confidence, basis}

// ═══ XW-04: THE CONTRACT STEP ═══════════════════════════════════════════
//
// ONE primary button — "Create the contract" — the ONLY path into contract
// state (F7: exactly one builder, no second door). Its object is the INPUT
// CONTRACT of lenscraft/00 component 2, verbatim: the artifact's type and
// path, the lens/seed-word identity, the raw content, and any load-bearing
// reference documents. Explicit and minimal — no extra required fields the
// doc does not name.
//
// The synthesis the button triggers is SERVICED (F8): the existing
// interrogation entry point — the agent-driven path — runs alongside, and
// its proposed shape fills the contract's identity fields when it arrives.
// The human's only gate is confirmation, never taxonomy (F31 / R-03
// generalized): the button triggers judgment; it asks nothing of the human
// but the thought itself. The yes/no confirmation loop lands with the next
// wave; until then the contract PARKS here — visible and held.
//
// The old ask-the-agent prompt is GONE from the UI: the button IS the ask.

let _contract = null;

async function deskCreateContract() {
  const raw = (_desk.content || document.getElementById('desk-content')?.value || '').trim();
  if (raw.length < 12) {
    _deskContractNote('Give me something to work with first — a sentence or two about what is on your mind.');
    return;
  }
  // THE contract object — field-for-field against lenscraft/00 component 2.
  // path is null until ingest assigns it (an honest future fact, not unspoken
  // context); the identity fields fill from the agent's proposal when it
  // arrives (the _deskContractSyncShape hook).
  _contract = {
    type: _desk.type || 'unordered',   // the artifact's type
    path: null,                        // the artifact's path — assigned at ingest
    lens: null,                        // the lens identity — the proposal fills it
    seed_word: null,                   // the seed-word identity — follows the lens
    content: raw,                      // the raw content
    references: [],                    // load-bearing reference documents — "any": none declared
  };
  _deskContractRender();
  // The agent-driven synthesis — the SERVICED path (F8). Its proposed shape
  // fills the contract's identity fields via the sync hook.
  await deskInterrogate();
  // XW-02/05: the reuse-vs-new determination rides the same synthesis —
  // SILENT judgment (F31/R-03): the agent judges over the library; the
  // human is never asked. The OUTCOME surfaces as a fact chip.
  await _deskDisposition();
}

// XW-02/05: the determination record rides the contract — the judgment
// record BESIDE it. The human never chooses: the agent judges reuse-vs-new
// over the library; the UI surfaces the OUTCOME ("Reusing: <lens>" /
// "New lens: <name>"), never the phase (Appendix A decision 1).
async function _deskDisposition() {
  if (!_contract) return;
  const raw = (_desk.content || '').trim();
  try {
    _contract.disposition = await apiPost('/contract/disposition', { raw });
  } catch (e) {
    // The determination unreachable: the honest default claims no reuse.
    _contract.disposition = { disposition: 'craft', judged: false,
      reason: 'The determination could not be reached: ' + e.message };
  }
  _deskContractRender();
}

// The chip's deep link: the lens's own row, opened the way the library and
// search open theirs (gotoView -> openLensInPanel — both serviced; the
// ledger two-way-link shape). No phantom links: the record carries the path
// only when the resolver confirmed the named lens against the library.
function _dispositionOpenLens() {
  const d = _contract && _contract.disposition;
  if (!d || !d.lens_path || !d.shape) return;
  gotoView(d.shape);
  openLensInPanel(d.shape, d.lens_path);
}

function _contractDispositionHtml() {
  const d = _contract && _contract.disposition;
  if (!d || !d.disposition) return '';
  if (d.disposition === 'lend' && d.lens) {
    // The OUTCOME as a fact — "Reusing: <lens>" — with the serviced deep
    // link. The word "lending" never enters the UI: the chip tells the
    // fact, not the phase.
    return `<div style="margin-top:10px">
      <button class="contract-disposition-chip" onclick="_dispositionOpenLens()"
        title="This input is served by an existing lens — open its row in the library">
        ⬡ Reusing: ${escHtml(d.lens)}</button>
      ${d.reason ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:4px">${escHtml(d.reason)}</div>` : ''}
    </div>`;
  }
  // The craft outcome: a new lens is warranted — the name it will carry.
  const lensKey = _contract.lens || d.shape || 'requirements';
  const cfg = LENS_CONFIGS[lensKey] || {};
  const name = autoName(cfg.seedWord || 'Genesis');
  return `<div style="margin-top:10px">
    <span class="contract-disposition-chip"
      title="No existing lens fits — a new lens is warranted">
      ⬡ New lens: ${escHtml(name)}</span>
    ${d.judged === false
      ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:4px">No agent was asked — nothing is claimed reused; the craft path is the honest default.</div>`
      : (d.reason ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:4px">${escHtml(d.reason)}</div>` : '')}
  </div>`;
}

// The agent's proposed shape fills the contract's identity fields — the
// contract is the desk's facts PLUS what the synthesis learned, never a
// second source. XW-06: the interpreted outcome (ONE sentence) rides along
// too, so the confirmation screen states it verbatim.
function _deskContractSyncShape() {
  if (!_contract) return;
  const r = _INTERROGATE_STATE.reply;
  if (!r || r.parse_failed || r.asked === false) return;
  let changed = false;
  const interp = (r.understanding || r.outcome || '').trim();
  if (interp && _contract.interpretation !== interp) {
    _contract.interpretation = interp;
    changed = true;
  }
  const shape = r.proposed_shape;
  if (shape && LENS_CONFIGS[shape] && _contract.lens !== shape) {
    _contract.lens = shape;
    _contract.seed_word = LENS_CONFIGS[shape].seedWord || null;
    changed = true;
  }
  if (changed) _deskContractRender();
}

function _deskContractNote(msg) {
  const out = document.getElementById('desk-contract-out');
  if (out) out.innerHTML =
    `<div style="color:#dc2626;font-size:12px;margin-top:8px">${escHtml(msg)}</div>`;
}

function _deskContractRender() {
  const out = document.getElementById('desk-contract-out');
  if (!out) return;
  if (!_contract) { out.innerHTML = ''; return; }
  const c = _contract;
  const row = (k, v) => `<div style="display:flex;gap:8px;padding:3px 0;font-size:12.5px">
    <span style="min-width:140px;color:var(--text-secondary)">${k}</span>
    <span style="min-width:0;word-break:break-word">${v}</span></div>`;
  out.innerHTML = `<div class="desk-contract" style="margin-top:12px;padding:12px 14px;border:1px solid var(--border);border-radius:8px;background:var(--bg-tertiary)">
    <div style="font-size:13px;font-weight:700;margin-bottom:4px">✦ The contract — ${
      c.status === 'ratified' ? 'ratified' : c.status === 'held' ? 'held (the bar is not met)' : 'parked'}</div>
    <div style="font-size:11.5px;color:var(--text-secondary);margin-bottom:8px;line-height:1.5">
      The lens's input contract (lenscraft/00 · component 2) — explicit and minimal.
      The human's only gate is confirmation; never taxonomy.</div>
    ${row('Artifact type', escHtml(String(c.type)))}
    ${row('Artifact path', c.path ? escHtml(c.path) : '<em>assigned at ingest</em>')}
    ${row('Lens', c.lens ? escHtml(c.lens) : '<em>the agent&rsquo;s proposal fills this</em>')}
    ${row('Seed word', c.seed_word ? escHtml(c.seed_word) : '<em>follows the lens</em>')}
    ${row('Raw content', escHtml(c.content.length > 140 ? c.content.slice(0, 140) + '…' : c.content))}
    ${row('Reference documents', c.references.length ? escHtml(c.references.join(', ')) : '<em>none declared</em>')}
    ${_contractDispositionHtml()}
    ${_deskContractConfirmHtml()}
  </div>`;
}

// XW-06: the confirmation screen — the interpreted outcome in ONE sentence,
// and the ONE question the human answers: yes or no. No free text, no
// multi-choice, no taxonomy (F31 / R-03 generalized). The clarity bar is
// EVIDENCE, read from its single source (confidence-thresholds.md via
// /thresholds) — never a control, and it never vetoes a yes by itself; but
// ratification requires BOTH yes AND threshold-pass (the bar is the
// minimum-context gate).
function _deskContractConfirmHtml() {
  const c = _contract;
  const r = _INTERROGATE_STATE.reply;
  const interpretation = (c.interpretation || (r && (r.understanding || r.outcome)) || '').trim();
  if (c.status === 'ratified') {
    return `<div class="desk-confirm desk-confirm-ratified" style="margin-top:12px;padding:10px 12px;border:1px solid #bbf7d0;border-radius:8px;background:#f0fdf4;font-size:12.5px">
      ✦ Ratified — your yes, and the clarity bar is met. The lens doors are open.</div>`;
  }
  if (interpretation && r && r.asked !== false && !r.parse_failed) {
    const lensKey = (c.lens || '') + '-default';
    const meta = _thresholdMeta;
    const bar = meta && meta.thresholds && meta.thresholds[lensKey]
      ? meta.thresholds[lensKey].threshold : (meta ? meta.default : null);
    const reached = r.verdict === 'ready';
    return `<div class="desk-confirm" style="margin-top:12px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--bg-tertiary)">
      <div style="font-size:12px;font-weight:700;margin-bottom:6px">✦ The interpreted outcome — one sentence:</div>
      <div style="font-size:13px;line-height:1.55;margin-bottom:8px">“${escHtml(interpretation)}”</div>
      <div style="font-size:11.5px;color:var(--text-secondary);margin-bottom:10px;line-height:1.5">
        Clarity bar: ${bar === null ? '—' : bar + '%'}${c.lens ? ` (${escHtml(c.lens)})` : ''} —
        ${reached ? 'the agent&rsquo;s synthesis reached it.' : 'the agent&rsquo;s synthesis has NOT reached it yet.'}
        Source: confidence-thresholds.md — the single source. The bar is evidence, not a control.</div>
      ${c.status === 'held' ? `<div style="font-size:12px;color:#b45309;margin-bottom:10px;line-height:1.5">${escHtml(c.holdReason || '')}</div>` : ''}
      <div class="desk-confirm-actions" style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-sm" onclick="deskConfirmYes()">Yes — that&rsquo;s what I&rsquo;m building</button>
        <button class="btn btn-ghost btn-sm" onclick="deskConfirmNo()">No — keep asking</button>
      </div>
    </div>`;
  }
  if (c.status === 'held') {
    return `<div class="desk-confirm" style="margin-top:12px;padding:10px 12px;border:1px solid #fde68a;border-radius:8px;background:#fffbeb;font-size:12px;color:#92400e;line-height:1.5">${escHtml(c.holdReason || 'The clarity bar is not met yet.')}</div>`;
  }
  return '';
}

// XW-06: the human authority. "Yes" ratifies ONLY with the bar met — the
// clarity bar is the minimum-context gate, read from its ONE source
// (confidence-thresholds.md via /thresholds); the agent's synthesis verdict
// is the loop's own judgment against the bar stated in every prompt
// (mechanics unchanged). Yes below the bar: an honest hold — the bar never
// vetoes a yes by itself, but ratification requires BOTH.
async function deskConfirmYes() {
  if (!_contract) return;
  const r = _INTERROGATE_STATE.reply;
  const meta = await _wfLoadThresholds();
  const lensKey = (_contract.lens || '') + '-default';
  const bar = meta && meta.thresholds && meta.thresholds[lensKey]
    ? meta.thresholds[lensKey].threshold : (meta ? meta.default : null);
  const passed = !!(r && r.asked !== false && !r.parse_failed &&
                    r.verdict === 'ready' && (_contract.interpretation || '').trim());
  if (passed) {
    _contract.confirmed = true;
    _contract.status = 'ratified';
    // XW-05: the lending path SEALS with the existing lens reference — the
    // disposition is recorded in the judgment record on the contract's
    // durable artifact. Silent: the human confirmed the outcome; the seal
    // is the record, not a question.
    const d = _contract.disposition;
    if (d && d.disposition === 'lend' && d.lens_path) {
      try {
        await apiPost('/contract/seal', { lens_path: d.lens_path, reason: d.reason || '' });
        _contract.sealed = true;
        toast(`⬡ Sealed — served by ${d.lens}`);
      } catch (e) {
        toast('⚠️ The seal record could not be written: ' + e.message, true);
      }
    }
    toast('✦ Ratified — yes, and the clarity bar is met');
  } else {
    _contract.confirmed = false;
    _contract.status = 'held';
    _contract.holdReason = r && r.asked !== false
      ? 'Your yes is noted — but the context is not yet sufficient: the agent\'s synthesis has not reached this lens\'s clarity bar'
        + (bar === null ? '' : ` (${bar}%)`) + '. Answer the open questions, or use the override — which marks the lens unratified.'
      : 'Your yes is noted — but the agent was never asked, so there is no synthesis to stand behind. The override remains the way past, and marks the lens unratified.';
  }
  _deskContractRender();
  _deskUpdateLensGate();
}

// XW-06: "No" re-enters the EXISTING one-question-at-a-time PM loop for
// refinement (F7: no new dialog machinery). Open questions come back; a
// ready synthesis without questions asks another round through the SAME
// entry point.
function deskConfirmNo() {
  if (!_contract) return;
  _contract.confirmed = false;
  _contract.status = 'refining';
  _deskContractRender();
  _deskUpdateLensGate();
  const r = _INTERROGATE_STATE.reply;
  if (r && r.questions && r.questions.length) {
    _deskInterrogateRender();   // the questions are already on the card
    _deskInterrogateNote('No — fine. Answer the questions and the interpretation refines.');
  } else {
    deskInterrogate();          // another round through the SAME loop
  }
}

// ═══ F31: INTERROGATION ═══════════════════════════════════════════
//
// The agent's half of the job. Until now Prism only ever asked an agent to
// JUDGE a finished artifact (/adjudicate), which meant the human picked a lens
// from a menu and filled it in before anyone knew what they were building. The
// agent saw the result and could only say yes or no.
//
// This inverts it. The agent reads the raw thought, says what it thinks the
// outcome is, proposes a shape with a reason, and asks for what it cannot infer.
// The human answers. Only then is there something worth writing down.
//
// Two rules this obeys without exception, both from things that went wrong:
//
//   1. NO AGENT MEANS NO INTERROGATION, NOT A FAKE ONE. If no agent is
//      configured the card says so plainly and the human may proceed anyway. It
//      never substitutes a heuristic for the agent's judgment — that
//      substitution is exactly what /classify does, and it is why this card sits
//      next to the doors instead of replacing them.
//
//   2. SILENCE IS NOT CONSENT. A reply we cannot parse is shown as unclear, not
//      treated as "ready". An unreadable answer must never advance a human's
//      work as though the agent had approved it.
//
// State lives on _desk so a re-render of the Table does not lose the exchange.

const _INTERROGATE_STATE = { busy: false, reply: null, answers: [], raw: '' };

// Ask one round. Re-renders the card in place; never navigates.
async function deskInterrogate() {
  const raw = (_desk.content || document.getElementById('desk-content')?.value || '').trim();
  if (raw.length < 12) {
    _deskInterrogateUnavailable(
      'Give me something to work with first — a sentence or two about what is on your mind.');
    return;
  }
  if (_INTERROGATE_STATE.busy) return;
  _INTERROGATE_STATE.busy = true;
  // The raw text is pinned: the human may keep typing while the agent thinks,
  // and this round was asked about what they had actually written.
  _INTERROGATE_STATE.raw = raw;
  _deskInterrogateRender();

  try {
    const r = await apiPost('/interrogate', {
      raw: _INTERROGATE_STATE.raw,
      answers: _INTERROGATE_STATE.answers,
    });
    _INTERROGATE_STATE.reply = r;
    if (r && r.asked === false) {
      _INTERROGATE_STATE.busy = false;
      _deskInterrogateRender();
      return;
    }
  } catch (e) {
    _INTERROGATE_STATE.busy = false;
    _INTERROGATE_STATE.reply = {
      asked: false, verdict: 'unavailable',
      agent_error: 'Could not reach Prism: ' + (e && e.message ? e.message : String(e)),
      questions: [],
    };
    _deskInterrogateRender();
    return;
  }
  _INTERROGATE_STATE.busy = false;
  _deskInterrogateRender();
  _deskContractSyncShape();   // XW-04: the proposal fills the contract's identity fields
}

// Collect the typed answers and ask the next round.
async function deskInterrogateAnswer() {
  const r = _INTERROGATE_STATE.reply;
  if (!r || !r.questions || !r.questions.length) return;
  const answered = [];
  for (let i = 0; i < r.questions.length; i++) {
    const el = document.getElementById('desk-interrogate-a' + i);
    const text = el ? el.value.trim() : '';
    // A skipped question is not an empty string. Dropping it keeps the next
    // round's prompt honest: the agent should not see a question the human
    // declined to answer as though it had been answered "no".
    if (text) answered.push({ question: r.questions[i], answer: text });
  }
  if (!answered.length) {
    _deskInterrogateNote('Answer at least one question, or use “Not now”.');
    return;
  }
  _INTERROGATE_STATE.answers = _INTERROGATE_STATE.answers.concat(answered);
  await deskInterrogate();
}

// The human opts out of interrogation and just picks a door.
function deskInterrogateSkip() {
  _INTERROGATE_STATE.reply = null;
  _INTERROGATE_STATE.answers = [];
  _deskInterrogateRender();
}

// Use the agent's proposed shape: walk the matching lens door.
function deskInterrogateUseShape() {
  const shape = _INTERROGATE_STATE.reply && _INTERROGATE_STATE.reply.proposed_shape;
  if (!shape) return;
  const door = document.querySelector(`.desk-doors [data-lens="${CSS.escape(shape)}"]`)
            || Array.from(document.querySelectorAll('.desk-doors .desk-door'))
                 .find(b => (b.dataset && b.dataset.lens) === shape);
  if (door) { door.click(); return; }
  // No door for it. Say so rather than silently doing nothing — the agent
  // suggested something the desk cannot currently build.
  _deskInterrogateNote(
    `The agent suggested "${shape}", but there is no lens door for it yet. ` +
    `The answer is kept — pick a door below, or create that lens.`);
}

function _deskInterrogateNote(msg) {
  let el = document.getElementById('desk-interrogate-note');
  if (!el) { _deskInterrogateRender(); el = document.getElementById('desk-interrogate-note'); }
  if (el) { el.textContent = msg; el.style.display = 'block'; }
}

function _deskInterrogateUnavailable(msg) {
  _INTERROGATE_STATE.reply = {
    asked: false, verdict: 'unavailable', agent_error: msg, questions: [],
  };
  _deskInterrogateRender();
}

function _deskInterrogateRender() {
  const out = document.getElementById('desk-interrogate-out');
  if (!out) return;
  const S = _INTERROGATE_STATE;

  if (S.busy) {
    out.innerHTML = `<div class="desk-interrogate"><div class="desk-interrogate-busy">
      🧭 The agent is reading what you wrote…</div></div>`;
    return;
  }
  const r = S.reply;
  if (!r) { out.innerHTML = ''; _deskUpdateLensGate(); return; }

  // ── No agent: say so, and get out of the way ──────────────────
  if (r.asked === false) {
    out.innerHTML = `<div class="desk-interrogate">
      <div class="desk-interrogate-head">
        <span class="desk-interrogate-who">The agent isn't available</span>
      </div>
      <div class="desk-interrogate-na">${escHtml(r.agent_error || '')}</div>
      <div class="desk-interrogate-actions">
        <button class="btn btn-ghost btn-sm" onclick="deskInterrogateSkip()">
          Carry on without it — the doors stay gated; the override is below
        </button>
      </div>
    </div>`;
    _deskUpdateLensGate();
    return;
  }

  // ── Unreadable agent output: NOT approval ──────────────────────
  if (r.parse_failed) {
    out.innerHTML = `<div class="desk-interrogate">
      <div class="desk-interrogate-head">
        <span class="desk-interrogate-who">The agent's reply could not be read</span>
        <span class="desk-interrogate-round">round ${r.round || 1}</span>
      </div>
      <div class="desk-interrogate-na">
        It answered with something this version of Prism cannot parse, so it is treated as
        <b>unclear</b> — not as agreement. Nothing has been approved and nothing has advanced.
      </div>
      <details style="margin-top:8px;font-size:12px">
        <summary style="cursor:pointer;color:var(--text-secondary)">What it actually said</summary>
        <pre style="white-space:pre-wrap;font-size:11.5px;color:var(--text-secondary);
             margin-top:6px">${escHtml(r.raw || '')}</pre>
      </details>
      <div class="desk-interrogate-actions">
        <button class="btn btn-ghost btn-sm" onclick="deskInterrogateSkip()">
          Carry on without it — the doors stay gated; the override is below
        </button>
        <button class="btn btn-ghost btn-sm" onclick="deskInterrogate()">Ask again</button>
      </div>
    </div>`;
    _deskUpdateLensGate();
    return;
  }

  const shapeNames = {
    requirements: 'a requirement — something to build',
    hypotheses: 'a hypothesis — a belief worth testing',
    rationalizations: 'a rationalization — why it went the way it went',
    'ux-bridge': 'a UX hand-off specification',
  };
  const questions = r.questions || [];
  const ready = r.verdict === 'ready' || !questions.length;
  const answeredCount = _INTERROGATE_STATE.answers.length;

  let html = `<div class="desk-interrogate">
    <div class="desk-interrogate-head">
      <span class="desk-interrogate-who">🧭 ${escHtml(r.agent_title || r.agent || 'The agent')}</span>
      <span class="desk-interrogate-round">round ${r.round || 1} of ${r.max_rounds || 4}${
        answeredCount ? ` · ${answeredCount} answered` : ''}</span>
    </div>`;

  if (r.understanding) {
    html += `<div class="desk-interrogate-heard">
      <b>Here's what I think this is:</b> ${escHtml(r.understanding)}</div>`;
  }
  if (r.outcome) {
    html += `<div class="desk-interrogate-outcome">
      <b>A later agent reading the finished lens must be able to:</b><br>
      ${escHtml(r.outcome)}</div>`;
  }

  if (r.verdict === 'unclear' && !questions.length) {
    html += `<div class="desk-interrogate-na">
      This does not cohere enough for me to aim at — and I'd rather say so than invent a
      requirement you never had.</div>`;
  }

  if (answeredCount) {
    html += `<div class="desk-interrogate-answers">`;
    for (const a of _INTERROGATE_STATE.answers) {
      html += `<div><em>${escHtml(a.question)}</em><br>→ ${escHtml(a.answer)}</div>`;
    }
    html += `</div>`;
  }

  if (questions.length) {
    if (r.reasoning) {
      html += `<div class="desk-interrogate-heard" style="color:var(--text-secondary)">
        ${escHtml(r.reasoning)}</div>`;
    }
    for (let i = 0; i < questions.length; i++) {
      html += `<div class="desk-interrogate-q">
        <label class="desk-interrogate-q-label" for="desk-interrogate-a${i}">
          ${escHtml(questions[i])}</label>
        <textarea id="desk-interrogate-a${i}"
          placeholder="In your own words — there is no wrong answer."></textarea>
      </div>`;
    }
    if (r.at_last_round) {
      html += `<div class="desk-interrogate-last">
        That's my last round — you know what you want better than I can extract from a text box.
        Carry on with a lens below, or tell me what to do with this.</div>`;
    }
    html += `<div class="desk-interrogate-actions">
      <button class="btn btn-sm" onclick="deskInterrogateAnswer()">Answer and ask again →</button>
      <button class="btn btn-ghost btn-sm" onclick="deskInterrogateSkip()">Not now</button>
    </div>`;
  } else {
    // Ready. Two ways on, because the interrogation is a conversation but the
    // finished artifact belongs with a lens — so the agent's shape is offered as
    // the primary door, and the workflow chat (which keeps asking as it goes) is
    // one click away for anyone who wants to keep going there instead.
    html += `<div class="desk-interrogate-actions">`;
    if (r.proposed_shape && shapeNames[r.proposed_shape]) {
      html += `<button class="btn btn-sm" onclick="deskInterrogateUseShape()">
        Use ${escHtml(shapeNames[r.proposed_shape])} →</button>`;
      html += `<button class="btn btn-ghost btn-sm"
        onclick="deskInterrogateHandoff('${escHtml(r.proposed_shape)}')">
        Keep going in the workflow chat →</button>`;
    }
    html += `<button class="btn btn-ghost btn-sm" onclick="deskInterrogateSkip()">
      Start over with a different thought</button></div>`;
  }

  if (r.proposed_shape && shapeNames[r.proposed_shape] && questions.length) {
    html += `<div class="desk-interrogate-shape">
      <b>My suggestion, once we've settled this:</b>
      ${escHtml(shapeNames[r.proposed_shape])}
      ${r.shape_reason ? `<br><span style="color:var(--text-secondary)">${escHtml(r.shape_reason)}</span>` : ''}
    </div>`;
  }
  if (r.selection && r.selection.why) {
    html += `<div class="desk-interrogate-last" style="opacity:.8">
      Asked ${escHtml(r.selection.selection || 'an agent')} — ${escHtml(r.selection.why)}</div>`;
  }
  html += `<div id="desk-interrogate-note" style="display:none;color:#dc2626;
           font-size:12px;margin-top:8px"></div>`;
  html += `</div>`;

  out.innerHTML = html;
  _deskUpdateLensGate();
  if (ready && questions.length === 0) { /* nothing to focus */ }
}

// ── The doorway into the workflow chat ──────────────────────────────
//
// The second half of "both". Once the interrogation has produced an outcome and
// a shape, the conversation belongs with the artifact: hand it to the lens,
// carrying the whole exchange so the agent that picks it up can see what was
// asked and why the shape was chosen.
async function deskInterrogateHandoff(lens) {
  const S = _INTERROGATE_STATE;
  if (!S.reply) return;
  // Capture everything up front. `deskStageOnly` re-renders the Table, which
  // rebuilds the DOM — and `_desk` is reset wholesale by the stage. Reading
  // `S.reply` or `S.answers` after that point reads whatever survived the
  // re-render, not the conversation the human just had, so the provenance
  // silently arrives empty.
  const reply = S.reply;
  const answers = S.answers.slice();
  const summary = [];
  if (reply.understanding) summary.push(`**Understood as:** ${reply.understanding}`);
  if (reply.outcome) summary.push(`**Must enable an agent to:** ${reply.outcome}`);
  if (reply.proposed_shape) {
    summary.push(`**Proposed shape:** ${reply.proposed_shape}`
      + (reply.shape_reason ? ` — ${reply.shape_reason}` : ''));
  }
  if (answers.length) {
    summary.push('', '**Interrogation:**');
    for (const a of answers) {
      summary.push(`- *${a.question}*`, `  → ${a.answer}`);
    }
  }
  // Prefer the PINNED raw text over the live textarea. The textarea is not a
  // reliable source here: an intervening round re-renders the Table, and a human
  // who edited or cleared the box in the meantime must not have their staged
  // artifact silently replaced. `S.raw` is what the interrogation was actually
  // asked about, so that is what belongs in the artifact — and it is the version
  // the agent's understanding refers to.
  const pre = document.getElementById('desk-content');
  const base = (S.raw && S.raw.trim()) || (pre ? pre.value : '');
  const body = base + (summary.length
    ? '\n\n---\n' + summary.join('\n') : '');
  _desk.content = body;

  // Preloading `_chat.artifactContent` does NOT work, and pretending it does is
  // how four assertions passed a review while the text went nowhere. The
  // workflow re-fetches the artifact from `_chat.artifactPath` on every start
  // (see the "Load artifact content fresh" block) and overwrites whatever was
  // set here — so a preload is discarded the moment the chat opens.
  //
  // The only thing that survives is a real file at a real path, which is also
  // the honest shape of the thing: an interrogation worth carrying is worth
  // keeping. Stage it in the queue, hand the workflow that path, and the
  // interrogation is both an input AND a durable record of why the lens was
  // shaped this way.
  const path = await deskStageOnly({ quiet: true });
  _INTERROGATE_STATE.stagedPath = path;

  const door = Array.from(document.querySelectorAll('.desk-doors .desk-door'))
    .find(b => (b.dataset && b.dataset.lens) === lens);
  if (door) { door.click(); return; }
  if (typeof continueWorkflow === 'function') {
    const cfg = (typeof LENS_CONFIGS !== 'undefined' && LENS_CONFIGS[lens]) || {};
    const p = path || (cfg.path || `knowledge/lenses/${lens}.md`);
    continueWorkflow(p, lens, 'desk-content');
  }
}

// Used by F31 to reset between assertions.
function _deskInterrogateReset() {
  _INTERROGATE_STATE.busy = false;
  _INTERROGATE_STATE.reply = null;
  _INTERROGATE_STATE.answers = [];
  _INTERROGATE_STATE.raw = '';
}

const _TYPE_ICONS = {
  unordered: '📝', formatted: '📄', dictation: '🎤',
  media: '🎬', application: '📦', code: '💻',
};

// One live state object per ingest surface (rebuilt each render).
let _classifySurfaces = {};

// Debounced classification per surface. state:
//   { contentId, hintId, seq, timer, lastKey }
// R-03: advisory only — there is no select to write to and no human
// override to respect; the verdict lands in state via onClassified.
async function _classifyRun(surface) {
  const contentEl = document.getElementById(surface.contentId);
  const content = contentEl ? contentEl.value : '';
  const filename = surface.filename || '';
  const key = content.length + ':' + content.slice(0, 200) + ':' + filename;
  if (key === surface.lastKey) return;   // nothing changed since last run
  surface.lastKey = key;

  // Skip near-empty input — don't classify ghosts
  if (content.trim().length < 12 && !filename) {
    _classifyHint(surface, '');
    return;
  }

  const mySeq = ++surface.seq;
  try {
    const r = await apiPost('/classify', { content, filename });
    if (mySeq !== surface.seq) return;   // a newer input superseded us
    if (!r.type) return;
    if (surface.onClassified) surface.onClassified(r.type);
    _classifyHint(surface, r);
  } catch (e) { /* classification is advisory — never block ingest */ }
}

function _classifyHint(surface, r) {
  const el = document.getElementById(surface.hintId);
  if (!el) return;
  if (!r || !r.type) { el.innerHTML = ''; return; }
  const icon = _TYPE_ICONS[r.type] || '📄';
  const conf = r.confidence === 'high' ? '' :
    ` <span style="opacity:.7">(${r.confidence})</span>`;
  const basis = (r.basis || []).map(b => escHtml(b.split(': ').slice(1).join(': '))).join(' · ');
  el.innerHTML = `${icon} detected <strong>${r.type}</strong>${conf}${basis ? ` — ${basis}` : ''}`;
}

function _classifyWire(surface, extra) {
  const fire = () => _classifyTrigger(surface);
  const contentEl = document.getElementById(surface.contentId);
  if (contentEl) contentEl.addEventListener('input', fire);
  // R-03: no select listener — there is no human-facing type control to
  // wire. The classification is advisory (machine-to-machine XHR).
  if (extra) extra(fire);
  fire();
}

function _classifyTrigger(surface) {
  clearTimeout(surface.timer);
  surface.timer = setTimeout(() => _classifyRun(surface), 350);
}

function parseMarkdownMeta(content) {
  const meta = {};
  for (const line of content.split('\n')) {
    const m = line.match(/^\*\*(\w[\w\s]+):\*\*\s*(.+)/);
    if (m) {
      const key = m[1].toLowerCase().replace(/\s+/g,'_');
      meta[key] = m[2].split('<!--')[0].trim();
    }
  }
  // Normalize status
  if (meta.status) {
    meta.status = meta.status.toLowerCase().split(/\s/)[0];
  }
  // Parse confidence
  if (meta.confidence) {
    meta.confidence = parseFloat(meta.confidence) || undefined;
  }
  return meta;
}

// ── REL-01: the version surface ─────────────────────────────────────────
// The number lives in exactly one place — the repo-root VERSION file — and
// is fetched at runtime through the EXISTING static front door: the
// Caddyfile's catch-all serves the repo root, and the page lives at
// /prism/, so ../VERSION resolves to it. NO new API route is added: the
// vault-confined /file route cannot serve a repo-root file (safe_path
// confines it to prism/vault/), and a door without a service is F8's
// defect. The footer degrades to "" — network error, 404, anything — and
// never breaks render. The literal is never duplicated here.
async function _loadVersion() {
  const el = document.getElementById('prism-version');
  if (!el) return;
  try {
    const r = await fetch('../VERSION');
    if (!r.ok) { el.textContent = ''; return; }
    el.textContent = (await r.text()).trim();
  } catch (e) {
    el.textContent = '';
  }
}

// ── Boot ───────────────────────────────────────────────────────────────────

(async () => {
  try {
    // REL-01: the version surface — fire-and-forget; _loadVersion never
    // throws, so it can never break the render it decorates.
    _loadVersion();
    // O-01: deep links. ?view=requirements (and the hypotheses /
    // rationalizations equivalents) keep working during the transition —
    // the legacy lens names resolve to the Lens Library scoped by that
    // lens; any other known view name renders directly.
    const v = new URLSearchParams(window.location.search).get('view');
    await gotoView(v || 'dashboard');
  } catch (e) {
    document.getElementById('content-area').innerHTML =
      `<div class="card" style="color:#dc2626;max-width:480px">
        <h3 style="margin-bottom:8px">⚠️ Cannot reach Prism API</h3>
        <p style="font-size:13.5px">Make sure the backend is running:<br>
        <code style="background:#f3f4f6;padding:2px 6px;border-radius:4px">python prism\\api-server.py</code></p>
      </div>`;
  }
})();
