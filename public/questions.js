// Question front door, session follow-ups, and metadata node discovery.
// Question and node-search text live in memory only: they are sent as POST
// bodies and are never placed in URLs, history, storage, logs, or cookies.

const $ = (id) => document.getElementById(id);

const QUESTION_LIMIT = 500;
const STAGES = [
  { key: "search", label: "Searching indexed and live sources" },
  { key: "retrieve", label: "Retrieving the source rows" },
  { key: "validate", label: "Checking columns, coverage and licence" },
  { key: "calculate", label: "Calculating the answer" },
];
const STAGE_LABEL = Object.fromEntries(STAGES.map((s) => [s.key, s.label]));

const MTYPES = [
  ["measure", "Measure"],
  ["dimension", "Dimension"],
  ["unit", "Unit"],
  ["geography", "Geography"],
  ["period", "Period"],
  ["population", "Population covered"],
  ["rowMeaning", "Row meaning"],
];
const CONCEPT_TYPE_LABEL = Object.fromEntries(MTYPES);
const RELATION_WORD = {
  same: "Same concept",
  related: "Related concept",
  unresolved: "Unresolved",
  "not-applicable": "Not applicable",
};
const EDGE_LABEL = {
  maps_to: "maps to",
  has_distribution: "has distribution",
  in_dataset: "in dataset",
  has_field: "has field",
  in_distribution: "in distribution",
  broader: "broader",
  narrower: "narrower",
  related: "related",
  duplicate_of: "duplicate of",
};
const KIND_LABEL = { concept: "Concept", dataset: "Dataset", distribution: "Distribution", field: "Field" };
const SLOT_LABELS = {
  operation: "Operation",
  measure: "Measure",
  dimensions: "Dimension",
  geography: "Geography",
  period: "Period",
  population: "Population covered",
  unit: "Unit",
  rowMeaning: "Row meaning",
  rank: "Ranking",
  filters: "Filters",
};
const SLOT_ORDER = Object.keys(SLOT_LABELS);
// Kept in one place so a state label is never color-only.
const OUTCOME_COPY = {
  empty: {
    label: "Empty source",
    detail: "The source was reachable and readable, but it holds no data rows.",
  },
  partial: {
    label: "Incomplete coverage",
    detail: "Only known-incomplete data was available, so no complete ranking, total or figure is shown.",
  },
  "no-qualifying-rows": {
    label: "No qualifying rows",
    detail: "The source was readable, but none of its rows match the stated filters.",
  },
  "source-unavailable": {
    label: "Source unavailable",
    detail: "The publisher's resource could not be reached or refused the request. No figure is shown.",
  },
  "unsupported-by-available-data": {
    label: "Not supported by the available data",
    detail: "The matching metadata or columns cannot support this measure, place, period or calculation. No figure is shown.",
  },
  "ineligible-licence": {
    label: "Licence does not allow an answer",
    detail: "The publisher's terms are unknown or do not permit this use, so its rows were not fetched and no other source was substituted.",
  },
  "not-found-in-searchable-sources": {
    label: "Not found in searchable sources",
    detail: "No indexed or live-searched source covers this question. No substitute source was used.",
  },
};

// ---------------------------------------------------------------------------
// Small DOM and formatting helpers
// ---------------------------------------------------------------------------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k === "value") el.value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function reducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function fmtWhen(iso) {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso);
  try {
    return new Date(t).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(iso);
  }
}

function whenNode(iso) {
  if (!iso) return h("span", { class: "muted" }, "—");
  return h("span", { title: String(iso) }, fmtWhen(iso));
}

function fmtNumber(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n ?? "—");
  try {
    return v.toLocaleString();
  } catch {
    return String(v);
  }
}

function fmtNumberOr(n, fallback) {
  return n == null ? fallback : fmtNumber(n);
}

function labelize(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase());
}

function conceptTypeLabel(t) {
  return CONCEPT_TYPE_LABEL[t] || labelize(t || "Concept");
}

function safeToken(s) {
  return String(s || "").replace(/[^a-z0-9-]/gi, "");
}

function formatText(v) {
  if (v == null) return "—";
  if (Array.isArray(v)) return v.length ? v.map(formatText).join(" · ") : "none";
  if (typeof v === "object") {
    if (typeof v.label === "string") return v.label;
    if (typeof v.title === "string" && Object.keys(v).length <= 4) return v.title;
    return Object.entries(v)
      .map(([k, val]) => `${labelize(k)}: ${formatText(val)}`)
      .join("; ");
  }
  return String(v);
}

function formatGap(g) {
  if (g == null) return "";
  if (typeof g === "string") return g;
  if (typeof g === "object") {
    const code = g.code || g.type || g.reason || g.name || null;
    const bits = Object.entries(g)
      .filter(([k]) => k !== "code" && k !== "type" && k !== "reason" && k !== "name")
      .map(([k, v]) => `${labelize(k)}: ${typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}`);
    return [code, bits.join(", ")].filter(Boolean).join(" — ") || JSON.stringify(g);
  }
  return String(g);
}

function urlLink(s) {
  if (typeof s === "string" && /^https?:\/\//i.test(s) && s.length < 2000) {
    return h("a", { href: s, target: "_blank", rel: "noopener noreferrer" }, s);
  }
  return String(s);
}

function copyBtn(text, label, toastMsg) {
  return h(
    "button",
    { type: "button", class: "btn ghost small copy-btn", onclick: () => copyText(text, toastMsg || "Copied") },
    label || "Copy"
  );
}

let qToast = null;
function toast(msg) {
  if (!qToast) {
    qToast = h("div", { class: "toast", role: "status", "aria-live": "polite" });
    document.body.append(qToast);
  }
  qToast.textContent = msg;
  qToast.classList.add("show");
  clearTimeout(qToast._t);
  qToast._t = setTimeout(() => qToast.classList.remove("show"), 2400);
}

async function copyText(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(msg || "Copied");
  } catch {
    const ta = h("textarea", { class: "offscreen" });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(msg || "Copied");
    } catch {
      toast("Could not copy");
    }
    ta.remove();
  }
}

async function postJson(path, payload) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
  });
  const ct = res.headers.get("content-type") || "";
  let body = null;
  if (ct.includes("json")) body = await res.json().catch(() => null);
  else body = await res.text().catch(() => "");
  return { res, body };
}

function problemCard(status, body, title, detail) {
  const b = body && typeof body === "object" ? body : {};
  const name = title || b.title || "Request failed";
  const text = detail || b.detail || "The request could not be completed.";
  const code = b.code || null;
  const card = h(
    "div",
    { class: "problem" },
    h(
      "div",
      { class: "problem-head" },
      h("strong", {}, name),
      code && String(code) !== String(name) ? h("span", { class: "badge bad" }, String(code)) : null
    ),
    h("p", {}, text),
    status ? h("div", { class: "meta-line" }, `HTTP ${status}`) : null
  );
  const extra = { ...b };
  for (const k of ["type", "title", "status", "detail", "code"]) delete extra[k];
  if (Object.keys(extra).length) {
    card.append(h("details", { class: "mini" }, h("summary", {}, "Details"), h("pre", {}, JSON.stringify(extra, null, 2))));
  }
  return card;
}

function fact(label, val) {
  const v = val === true ? "yes" : val === false ? "no" : "unknown";
  const cls = val === true ? "yes" : val === false ? "no" : "unknown";
  return h(
    "span",
    { class: `fact fact-${cls}` },
    h("span", { class: "fact-k" }, label),
    " ",
    h("span", { class: "fact-v" }, v)
  );
}

function factsRow(st) {
  const s = st && typeof st === "object" ? st : {};
  return h(
    "span",
    { class: "facts" },
    fact("Indexed", s.indexed),
    fact("Searched live", s.searchedLive),
    fact("Reachable", s.reachable),
    fact("Queryable", s.queryable)
  );
}

function licenceNode(lic) {
  const l = lic && typeof lic === "object" ? lic : {};
  const id = l.id || l.normalizedId || l.status || null;
  const parts = [];
  if (id) parts.push(h("code", {}, String(id)));
  if (l.url) {
    if (parts.length) parts.push(" ");
    parts.push(h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, "terms"));
  }
  return parts.length ? h("span", {}, ...parts) : "—";
}

function licenceWord(status) {
  if (status === "confirmed-open") return "Open licence confirmed";
  if (status === "ineligible") return "Licence not open";
  if (status === "unresolved" || status === "unknown") return "Licence unresolved";
  return status ? `Licence: ${formatText(status)}` : "Licence not reported";
}

function triWord(v, yes = "allowed", no = "not allowed") {
  if (v === true) return yes;
  if (v === false) return no;
  return "unknown";
}

function jsonInline(v) {
  if (v == null) return h("span", { class: "muted" }, "—");
  if (typeof v !== "object") return String(v);
  return h("pre", { class: "inline-pre" }, JSON.stringify(v, null, 2));
}

function pagedTable(cols, rows, opts = {}) {
  const sizes = [50, 100, 250, 500];
  let pageSize = opts.pageSize || 100;
  let page = 0;
  const tbody = h("tbody");
  const table = h(
    "table",
    {},
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        ...cols.map((c) =>
          h("th", { scope: "col" }, c.name || "", c.type ? h("span", { class: "th-type" }, c.type) : null)
        )
      )
    ),
    tbody
  );
  const scroller = h(
    "div",
    { class: "table-wrap", role: "region", "aria-label": opts.label || "Result rows", tabindex: "0" },
    table
  );
  const info = h("span", { class: "pager-info", role: "status", "aria-live": "polite" });
  const prev = h("button", { type: "button", class: "btn ghost small", "aria-label": "Previous rows" }, "← Previous");
  const next = h("button", { type: "button", class: "btn ghost small", "aria-label": "Next rows" }, "Next →");
  const pageInput = h("input", {
    type: "number",
    min: "1",
    value: "1",
    class: "page-num",
    "aria-label": "Page number",
    inputmode: "numeric",
  });
  const pageTotal = h("span", { class: "pager-of" });
  const pageWrap = h("span", { class: "pager-page" }, "Page ", pageInput, pageTotal);
  const sizeSel = h(
    "select",
    { "aria-label": "Rows per page" },
    ...sizes.map((s) => h("option", { value: String(s), selected: s === pageSize ? true : null }, `${s} per page`))
  );
  const pager = h("div", { class: "pager" }, prev, pageWrap, next, h("span", { class: "pager-gap" }), info, sizeSel);

  function draw() {
    const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
    if (page > pageCount - 1) page = pageCount - 1;
    if (page < 0) page = 0;
    const start = page * pageSize;
    const slice = rows.slice(start, start + pageSize);
    tbody.replaceChildren(
      ...slice.map((r) =>
        h(
          "tr",
          {},
          ...cols.map((c, i) => {
            const raw = Array.isArray(r) ? r[i] : r && typeof r === "object" ? r[c.name] : null;
            return h("td", {}, cellNode(raw));
          })
        )
      )
    );
    info.textContent = rows.length
      ? `Rows ${fmtNumber(start + 1)}–${fmtNumber(Math.min(start + pageSize, rows.length))} of ${fmtNumber(rows.length)}`
      : "No rows";
    prev.disabled = page === 0;
    next.disabled = page >= pageCount - 1;
    pageInput.value = String(page + 1);
    pageInput.max = String(pageCount);
    pageTotal.textContent = ` of ${fmtNumber(pageCount)}`;
  }
  prev.addEventListener("click", () => {
    page -= 1;
    draw();
  });
  next.addEventListener("click", () => {
    page += 1;
    draw();
  });
  pageInput.addEventListener("change", () => {
    const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
    const n = Math.max(1, Math.min(pageCount, Math.floor(Number(pageInput.value) || 1)));
    page = n - 1;
    draw();
  });
  sizeSel.addEventListener("change", () => {
    const firstRow = page * pageSize;
    pageSize = Number(sizeSel.value) || 100;
    page = Math.floor(firstRow / pageSize);
    draw();
  });
  draw();
  const frag = document.createDocumentFragment();
  frag.append(scroller);
  if (rows.length > pageSize) frag.append(pager);
  else if (!rows.length) frag.append(h("p", { class: "hint" }, "No rows."));
  return frag;
}

function cellNode(v) {
  if (v == null) return h("span", { class: "muted" }, "—");
  if (typeof v === "object") return h("code", {}, JSON.stringify(v));
  return String(v);
}

// ---------------------------------------------------------------------------
// Ask: session, slots, and turns
// ---------------------------------------------------------------------------

const ask = {
  thread: null,
  prevSlots: null,
  turns: [],
  seq: 0,
  pending: false,
};

function fmtSlotVal(v, key) {
  if (v == null) return "unset";
  if (key === "filters" && typeof v === "object" && !Array.isArray(v)) {
    const entries = Object.entries(v);
    return entries.length
      ? entries.map(([k, val]) => `${k}=${Array.isArray(val) ? val.join("|") : formatText(val)}`).join("; ")
      : "none";
  }
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "object") {
    if (v.year != null) return String(v.year);
    if (v.date) return String(v.date);
    if (v.start || v.end) return `${v.start || "?"}–${v.end || "?"}`;
    if (v.n != null) return `top ${v.n}${v.ensureTies ? ", ties included" : ""}`;
    return Object.keys(v).length ? JSON.stringify(v) : "none";
  }
  return String(v);
}

function emptySlotValue(v, key) {
  if (v == null || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

function diffSlots(prev, next) {
  if (!prev || !next || typeof prev !== "object" || typeof next !== "object") return [];
  const keys = new Set([...SLOT_ORDER, ...Object.keys(prev), ...Object.keys(next)]);
  const out = [];
  for (const k of keys) {
    const a = prev[k];
    const b = next[k];
    if (emptySlotValue(a, k) && emptySlotValue(b, k)) continue;
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    out.push(`${SLOT_LABELS[k] || labelize(k)}: ${fmtSlotVal(a, k)} → ${fmtSlotVal(b, k)}`);
  }
  return out;
}

function formatChange(c) {
  if (typeof c === "string") return c;
  if (c && typeof c === "object") {
    if (typeof c.label === "string") return c.label;
    const key = c.slot || c.field || c.key || c.name;
    if (key) {
      const label = SLOT_LABELS[key] || c.label || labelize(key);
      if ("from" in c || "to" in c) {
        return `${label}: ${fmtSlotVal(c.from, key)} → ${fmtSlotVal(c.to, key)}`;
      }
      if ("value" in c) return `${label}: ${fmtSlotVal(c.value, key)}`;
    }
    return JSON.stringify(c);
  }
  return String(c);
}

function ensureThreadUI() {
  const view = $("view-ask");
  if (view) view.classList.add("has-thread");
  const head = $("thread-head");
  if (head) head.hidden = false;
}

function setPending(pending) {
  ask.pending = pending;
  const btn = $("ask-submit");
  if (btn) {
    // Keep focus on the control while the request runs; the submit handler
    // guards re-entry, so aria-disabled is honest and less disruptive.
    btn.textContent = pending ? "Working…" : "Ask";
    btn.setAttribute("aria-disabled", pending ? "true" : "false");
  }
  const so = $("start-over");
  if (so) so.disabled = pending;
}

function announce(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function startOver() {
  if (ask.pending) {
    toast("Wait for the current question to finish.");
    return;
  }
  ask.thread = null;
  ask.prevSlots = null;
  ask.turns = [];
  ask.seq = 0;
  const thread = $("thread");
  if (thread) thread.replaceChildren();
  const head = $("thread-head");
  if (head) head.hidden = true;
  const view = $("view-ask");
  if (view) view.classList.remove("has-thread");
  const input = $("ask-input");
  if (input) {
    input.value = "";
    input.focus();
  }
  toast("Started over — nothing was saved");
}

function submitQuestion(rawText, opts = {}) {
  const text = String(rawText || "").trim().slice(0, QUESTION_LIMIT);
  if (!text) {
    toast("Type a question first");
    return false;
  }
  if (ask.pending) {
    toast("Still working on the last question…");
    return false;
  }
  const context = ask.thread && !opts.fresh ? ask.thread : null;
  const payload = { question: text, stream: true };
  if (context) payload.context = context;
  if (opts.candidateId) payload.source = { candidateId: opts.candidateId };
  const kind = opts.kind || (context ? "followup" : "ask");
  const turn = {
    id: ++ask.seq,
    question: text,
    kind,
    note: opts.note || null,
    usedCandidateId: opts.candidateId || null,
    beforeSlots: ask.prevSlots,
    afterSlots: null,
    status: "loading",
    stage: null,
    stageElapsed: {},
    stagesSeen: [],
    response: null,
    problem: null,
    replay: null,
    replaySlot: null,
  };
  ask.turns.push(turn);
  ensureThreadUI();
  const el = h("article", { class: "turn status-loading", dataset: { turn: String(turn.id) }, "aria-busy": "true" });
  turn.el = el;
  const thread = $("thread");
  if (thread) thread.append(el);
  paintTurn(turn);
  setPending(true);
  announce("ask-live", STAGE_LABEL.search);
  if (el.scrollIntoView) {
    try {
      el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    } catch {
      /* ignore */
    }
  }
  runQuestion(turn, payload).finally(() => setPending(false));
  return true;
}

async function readNdjson(res, onEvent) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) onEvent(JSON.parse(trimmed));
    }
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
  buffer += decoder.decode();
  const tail = buffer.trim();
  if (tail) {
    for (const line of tail.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) onEvent(JSON.parse(trimmed));
    }
  }
}

function stageLiveText(turn) {
  const activeKey = turn.stage || "search";
  const activeIdx = Math.max(0, STAGES.findIndex((s) => s.key === activeKey));
  const active = STAGES[activeIdx];
  const elapsedNow = turn.stageElapsed[activeKey];
  return `${active.label}${elapsedNow != null ? ` — ${(elapsedNow / 1000).toFixed(1)} s elapsed` : "…"}`;
}

function fillStageList(turn, list) {
  const activeKey = turn.stage || "search";
  const activeIdx = Math.max(0, STAGES.findIndex((s) => s.key === activeKey));
  list.replaceChildren();
  STAGES.forEach((st, i) => {
    const elapsed = turn.stageElapsed[st.key];
    let state = "waiting";
    let word = "waiting";
    if (st.key === activeKey) {
      state = "active";
      word = "in progress";
    } else if (i < activeIdx || elapsed != null) {
      state = "done";
      word = "done";
    }
    list.append(
      h(
        "li",
        { class: `stage-item stage-${state}` },
        h("span", { class: "stage-name" }, st.label),
        h("span", { class: "stage-state" }, word + (state === "active" && elapsed != null ? ` · ${(elapsed / 1000).toFixed(1)} s` : ""))
      )
    );
  });
}

function applyStage(turn, evt) {
  const stage = evt.stage;
  if (!STAGE_LABEL[stage]) return;
  if (stage !== (turn.stage || "search")) announce("ask-live", STAGE_LABEL[stage]);
  turn.stage = stage;
  if (typeof evt.elapsedMs === "number") turn.stageElapsed[stage] = evt.elapsedMs;
  if (!turn.stagesSeen.includes(stage)) turn.stagesSeen.push(stage);
  // Keep the changing timer visual. Only stage transitions go to the persistent live region.
  if (turn.status === "loading" && turn.stageLiveEl && turn.el && turn.el.contains(turn.stageLiveEl)) {
    turn.stageLiveEl.textContent = stageLiveText(turn);
    if (turn.stageListEl) fillStageList(turn, turn.stageListEl);
  } else {
    paintTurn(turn);
  }
}

function applyEnvelope(turn, env) {
  turn.response = env;
  turn.status = "done";
  if (env.thread && typeof env.thread === "object") ask.thread = env.thread;
  // The thread slots are the session state; plan slots can be partial (e.g. a
  // clarification), so prefer the thread when comparing turns.
  const threadSlots = env.thread && env.thread.slots;
  const planSlots = env.plan && env.plan.slots;
  const slots =
    (threadSlots && typeof threadSlots === "object" && Object.keys(threadSlots).length ? threadSlots : null) ||
    (planSlots && typeof planSlots === "object" ? planSlots : null);
  if (slots) {
    turn.afterSlots = slots;
    ask.prevSlots = slots;
  }
  paintTurn(turn);
  if (env.outcome === "answered" && env.answer) {
    const n = Array.isArray(env.answer.rows) ? env.answer.rows.length : 0;
    announce("ask-live", `Answer ready — ${fmtNumber(n)} row${n === 1 ? "" : "s"} with evidence available.`);
  } else if (env.outcome === "clarification") {
    announce("ask-live", "One detail is needed before this question can be answered.");
  } else {
    const copy = OUTCOME_COPY[env.outcome];
    announce("ask-live", `No answer: ${copy ? copy.label : env.outcome}.`);
  }
}

async function runQuestion(turn, payload) {
  try {
    const res = await fetch("/dcp/questions", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson, application/json" },
      body: JSON.stringify(payload),
    });
    const ct = res.headers.get("content-type") || "";
    if (!res.ok) {
      let body = null;
      if (ct.includes("json")) body = await res.json().catch(() => null);
      else body = await res.text().catch(() => "");
      const b = body && typeof body === "object" ? body : null;
      turn.status = "error";
      turn.problem = {
        status: res.status,
        body: b,
        title: (b && b.title) || "Request failed",
        detail: (b && b.detail) || "The request could not be completed.",
      };
      paintTurn(turn);
      return;
    }
    let envelope = null;
    let problem = null;
    if (ct.includes("ndjson")) {
      await readNdjson(res, (evt) => {
        if (!evt || typeof evt !== "object") return;
        if (evt.event === "stage") applyStage(turn, evt);
        else if (evt.event === "result") envelope = evt.body;
        else if (evt.event === "problem") problem = evt;
      });
    } else {
      envelope = await res.json().catch(() => null);
    }
    if (problem) {
      turn.status = "error";
      turn.problem = {
        status: 200,
        body: problem,
        title: problem.title || "Request failed",
        detail: problem.detail || "The request could not be completed.",
      };
      paintTurn(turn);
      return;
    }
    if (!envelope || typeof envelope !== "object" || !envelope.outcome) {
      turn.status = "error";
      turn.problem = {
        title: "Empty response",
        detail: "The answer stream ended before a result arrived. Try asking again.",
      };
      paintTurn(turn);
      return;
    }
    applyEnvelope(turn, envelope);
  } catch {
    turn.status = "error";
    turn.problem = {
      title: "Network error",
      detail: "The request did not complete. Check the connection and try again.",
      network: true,
    };
    paintTurn(turn);
  } finally {
    if (turn.el) turn.el.setAttribute("aria-busy", "false");
  }
}

function retryTurn(turn) {
  if (ask.pending) return;
  const { question, kind, note, usedCandidateId } = turn;
  if (turn.el) turn.el.remove();
  ask.turns = ask.turns.filter((t) => t.id !== turn.id);
  submitQuestion(question, {
    kind: kind === "source" ? "source" : kind === "clarify" ? "clarify" : undefined,
    candidateId: usedCandidateId || undefined,
    note,
  });
}

function paintTurn(turn) {
  const el = turn.el;
  if (!el) return;
  el.className = `turn status-${turn.status}`;
  el.setAttribute("aria-busy", turn.status === "loading" ? "true" : "false");
  turn.replaySlot = null;
  const kids = [];
  kids.push(
    h(
      "div",
      { class: "turn-head" },
      turn.kind !== "ask"
        ? h(
            "p",
            { class: "turn-label" },
            turn.kind === "source" ? "Follow-up · different source" : turn.kind === "clarify" ? "Follow-up · clarification" : "Follow-up"
          )
        : null,
      h("h2", { class: "turn-q" }, turn.question),
      turn.note ? h("p", { class: "turn-note" }, turn.note) : null
    )
  );
  if (turn.status === "loading") kids.push(loadingBlock(turn));
  else if (turn.status === "error") kids.push(errorBlock(turn));
  else kids.push(responseBlock(turn));
  el.replaceChildren(...kids);
  if (turn.status === "done") paintReplayInto(turn);
}

function loadingBlock(turn) {
  const liveEl = h("p", { class: "stage-live" }, stageLiveText(turn));
  const listEl = h("ol", { class: "stage-list" });
  fillStageList(turn, listEl);
  turn.stageLiveEl = liveEl;
  turn.stageListEl = listEl;
  return h(
    "div",
    { class: "loading-box" },
    liveEl,
    listEl,
    h("p", { class: "hint" }, "Large sources can take a few seconds. The stages above update as the work moves along.")
  );
}

function errorBlock(turn) {
  const p = turn.problem || {};
  const card = problemCard(p.status, p.body, p.title, p.detail);
  announce("ask-live", `Request failed: ${p.title || "the request could not be completed"}.`);
  if (p.network) {
    card.append(
      h("div", { class: "receipt-actions" }, h("button", { type: "button", class: "btn ghost small", onclick: () => retryTurn(turn) }, "Try again"))
    );
  }
  return card;
}

function responseBlock(turn) {
  const env = turn.response || {};
  const wrap = h("div", { class: "turn-body" });
  const scope = scopeBlock(turn, env);
  if (scope) wrap.append(scope);
  const outcome = env.outcome;
  if (outcome === "clarification") {
    wrap.append(clarificationBlock(env));
    const lim = limitationList(env.limitations);
    if (lim) wrap.append(lim);
  } else if (outcome === "answered" && env.answer) {
    wrap.append(answerBlock(env));
    const lim = limitationList(env.limitations);
    if (lim) wrap.append(lim);
    const ev = evidenceBlock(env);
    if (ev) wrap.append(ev);
    const cands = candidatesBlock(turn, env);
    if (cands) wrap.append(cands);
    const acts = actionsBlock(turn, env);
    if (acts) wrap.append(acts);
  } else {
    wrap.append(nonAnswerBlock(env));
    const ev = evidenceBlock(env);
    if (ev) wrap.append(ev);
    const cands = candidatesBlock(turn, env);
    if (cands) wrap.append(cands);
    const acts = actionsBlock(turn, env);
    if (acts) wrap.append(acts);
  }
  turn.replaySlot = h("div", { class: "replay-slot" });
  wrap.append(turn.replaySlot);
  return wrap;
}

function scopeBlock(turn, env) {
  const plan = env.plan || {};
  const scope = env.scope || {};
  const wrap = h("div", { class: "scope-block" });
  if (plan.interpretation) {
    wrap.append(h("p", { class: "interpretation" }, h("span", { class: "interp-label" }, "Interpreted as "), String(plan.interpretation)));
  }
  const changes = [];
  if (Array.isArray(plan.changes)) {
    for (const c of plan.changes) changes.push(formatChange(c));
  }
  if (!changes.length && turn.beforeSlots && turn.afterSlots) {
    changes.push(...diffSlots(turn.beforeSlots, turn.afterSlots));
  }
  if (changes.length) {
    wrap.append(h("p", { class: "change-line" }, h("strong", {}, "Changed this turn: "), changes.join(" · ")));
  }
  const unresolved = Array.isArray(plan.unresolved) ? plan.unresolved : [];
  if (unresolved.length) {
    wrap.append(
      h("p", { class: "unresolved-line" }, "Not pinned down: ", unresolved.map((u) => (typeof u === "string" ? u : formatText(u))).join(", "))
    );
  }
  const dl = h("dl", { class: "scope-grid" });
  let count = 0;
  const add = (label, val) => {
    if (val == null || val === "") return;
    if (Array.isArray(val) && !val.length) return;
    if (typeof val === "object" && !Array.isArray(val) && !Object.keys(val).length) return;
    dl.append(h("div", {}, h("dt", {}, label), h("dd", {}, formatText(val))));
    count += 1;
  };
  add("Measure", scope.measure);
  add("Geography", scope.geography);
  add("Period", scope.period);
  add("Filters", scope.filters);
  add("Ranking", scope.ranking);
  add("Source", scope.source);
  if (count) wrap.append(dl);
  return wrap.childNodes.length ? wrap : null;
}

function limitationList(limitations) {
  const lim = Array.isArray(limitations) ? limitations : [];
  if (!lim.length) return null;
  return h(
    "div",
    { class: "turn-notes" },
    h("p", { class: "notes-label" }, "Notes"),
    h("ul", { class: "plain-list" }, ...lim.map((x) => h("li", {}, formatText(x))))
  );
}

function answerBlock(env) {
  const a = env.answer || {};
  const cols = Array.isArray(a.columns) ? a.columns : [];
  const rows = Array.isArray(a.rows) ? a.rows : [];
  const rowCount = Number.isFinite(Number(a.rowCount)) ? Number(a.rowCount) : rows.length;
  const head = h(
    "div",
    { class: "result-head" },
    h("h3", {}, "Answer"),
    h("div", { class: "result-meta" }, h("span", {}, `${fmtNumber(rowCount)} row${rowCount === 1 ? "" : "s"}`))
  );
  const block = h("section", { class: "turn-section answer-section" }, head);
  if (!cols.length) {
    block.append(h("p", { class: "hint" }, "The response did not include a table."));
    return block;
  }
  block.append(pagedTable(cols, rows, { label: "Answer rows" }));
  if (rowCount > rows.length) {
    block.append(
      h("p", { class: "hint" }, `The response reported ${fmtNumber(rowCount)} rows and included ${fmtNumber(rows.length)}.`)
    );
  }
  return block;
}

function clarificationBlock(env) {
  const c = env.plan && env.plan.clarification;
  const text =
    typeof c === "string"
      ? c
      : (c && (c.question || c.prompt || c.message || c.text)) ||
        "This question needs one more detail before it can be answered.";
  const card = h(
    "div",
    { class: "outcome-card outcome-clarify" },
    h("p", { class: "outcome-label" }, "One detail needed"),
    h("p", { class: "clarify-q" }, text)
  );
  const options = c && Array.isArray(c.options) ? c.options : [];
  if (options.length) {
    const list = h("div", { class: "clarify-options" });
    for (const opt of options) {
      const label = typeof opt === "string" ? opt : opt && (opt.label || opt.title || opt.value);
      if (!label) continue;
      const value = typeof opt === "string" ? opt : opt && (opt.value || opt.label || opt.title || String(label));
      const row = h("div", { class: "clarify-opt-row" });
      row.append(
        h(
          "button",
          { type: "button", class: "btn ghost small clarify-opt", onclick: () => submitQuestion(String(value), { kind: "clarify" }) },
          String(label)
        )
      );
      if (opt && typeof opt === "object" && opt.description) row.append(h("span", { class: "hint" }, formatText(opt.description)));
      list.append(row);
    }
    card.append(list);
  } else {
    card.append(h("p", { class: "hint" }, "Answer in the question box above to continue."));
  }
  return h("section", { class: "turn-section" }, card);
}

function nonAnswerBlock(env) {
  const copy = OUTCOME_COPY[env.outcome] || { label: "No answer", detail: "No answer could be produced for this question." };
  const card = h(
    "div",
    { class: "outcome-card outcome-none" },
    h("p", { class: "outcome-label" }, copy.label),
    h("p", { class: "outcome-detail" }, copy.detail)
  );
  const lim = Array.isArray(env.limitations) ? env.limitations : [];
  if (lim.length) {
    card.append(h("ul", { class: "plain-list" }, ...lim.map((x) => h("li", {}, formatText(x)))));
  }
  return h("section", { class: "turn-section" }, card);
}

function evidenceBlock(env) {
  const items = Array.isArray(env.evidence) ? env.evidence : [];
  if (!items.length) return null;
  const section = h("section", { class: "turn-section evidence-section" }, h("h3", {}, `Evidence${items.length > 1 ? ` (${items.length})` : ""}`));
  for (const e of items) section.append(evidenceItem(e));
  return section;
}

function evidenceItem(e) {
  e = e && typeof e === "object" ? e : {};
  const lic = e.licence && typeof e.licence === "object" ? e.licence : {};
  const summary = h(
    "summary",
    {},
    h("span", { class: "ev-title" }, h("strong", {}, e.publisher || "Publisher"), " — ", e.dataset || "dataset"),
    h(
      "span",
      { class: "ev-sub" },
      [e.period ? `Period ${e.period}` : null, lic.id ? `Licence ${lic.id}` : null, e.freshOrTemporary || null]
        .filter(Boolean)
        .join(" · ")
    )
  );
  const body = h("div", { class: "ev-body" });
  const kv = h("dl", { class: "kv" });
  const add = (k, v) => {
    if (v == null || v === "") return;
    kv.append(h("div", {}, h("dt", {}, k), h("dd", {}, v)));
  };
  add("Publisher", e.publisher || "—");
  add("Dataset", e.dataset || "—");
  if (e.resourceUrl) add("Resource", urlLink(e.resourceUrl));
  add("Retrieved", whenNode(e.retrievedAt));
  if (e.period) add("Period", String(e.period));
  if (e.filters != null) add("Filters", formatText(e.filters));
  if (e.freshOrTemporary) {
    add("Freshness", e.freshOrTemporary === "fresh" ? "Freshly retrieved" : `Temporary copy (${e.freshOrTemporary})`);
  }
  if (e.cacheStatus) add("Cache", String(e.cacheStatus));
  if (e.sourceStatus) add("Source status", factsRow(e.sourceStatus));
  add("Licence", licenceNode(lic));
  add("Commercial use", triWord(lic.commercial));
  add("Share-alike", triWord(lic.shareAlike, "yes", "no"));
  add("Credit", e.credit || lic.credit || "—");
  const rq = e.reproducibleQuery || (e.calculation && e.calculation.reproducibleQuery) || null;
  if (rq) {
    add(
      "Reproducible query",
      h(
        "details",
        { class: "mini" },
        h("summary", {}, "Show query"),
        h("pre", {}, JSON.stringify(rq, null, 2)),
        copyBtn(JSON.stringify(rq, null, 2), "Copy query", "Reproducible query copied")
      )
    );
  }
  body.append(kv);

  if (e.calculation && typeof e.calculation === "object") {
    const calc = e.calculation;
    const cdl = h("dl", { class: "kv" });
    const cadd = (k, v) => {
      if (v == null || v === "") return;
      cdl.append(h("div", {}, h("dt", {}, k), h("dd", {}, v)));
    };
    cadd("Operation", calc.operation ? h("code", {}, String(calc.operation)) : null);
    cadd("Parameters", calc.params != null ? jsonInline(calc.params) : null);
    cadd("Inputs", calc.inputs != null ? jsonInline(calc.inputs) : null);
    cadd("Ties", calc.ties != null ? jsonInline(calc.ties) : null);
    cadd("Deduplication", calc.deduplication != null ? jsonInline(calc.deduplication) : null);
    cadd("Partial", calc.partial === true ? "yes — figures are incomplete" : calc.partial === false ? "no" : null);
    const known = ["operation", "params", "inputs", "ties", "deduplication", "partial", "reproducibleQuery"];
    for (const k of Object.keys(calc)) {
      if (!known.includes(k)) cadd(labelize(k), jsonInline(calc[k]));
    }
    body.append(
      h("details", { class: "mini calc" }, h("summary", {}, "Calculation"), cdl)
    );
  }

  const changes = Array.isArray(e.changes) ? e.changes : [];
  if (changes.length) {
    body.append(
      h(
        "div",
        { class: "ev-block" },
        h("h4", {}, "Changes from the publisher's version"),
        h("ul", { class: "plain-list" }, ...changes.map((c) => h("li", {}, formatText(c))))
      )
    );
  }
  const lim = Array.isArray(e.limitations) ? e.limitations : [];
  if (lim.length) {
    body.append(h("div", { class: "ev-block" }, h("h4", {}, "Limitations"), h("ul", { class: "plain-list" }, ...lim.map((c) => h("li", {}, formatText(c))))));
  }
  return h("details", { class: "ev-item" }, summary, body);
}

function candidatesBlock(turn, env) {
  const search = env.search;
  if (!search || typeof search !== "object") return null;
  const cands = Array.isArray(search.candidates) ? search.candidates : [];
  const section = h(
    "section",
    { class: "turn-section sources-section" },
    h("h3", {}, `Sources & search${cands.length ? ` (${cands.length})` : ""}`)
  );
  section.append(h("div", { class: "facts" }, fact("Index searched", search.indexed), fact("Live searched", search.searchedLive)));

  const live = search.liveOutcome;
  if (live && typeof live === "object") {
    const searched = Array.isArray(live.searchedSources)
      ? live.searchedSources
      : Array.isArray(live.sources)
        ? live.sources
        : null;
    const box = h("div", { class: "live-box" });
    if (searched && searched.length) {
      box.append(h("p", { class: "ev-sub" }, "Live metadata search:"));
      const ul = h("ul", { class: "plain-list" });
      for (const s of searched) {
        if (typeof s === "string") {
          ul.append(h("li", {}, s));
          continue;
        }
        if (!s || typeof s !== "object") continue;
        const name = s.source || s.portal || s.name || "portal";
        const status = s.status || s.outcome || "reported";
        const bits = [];
        if (s.hits != null) bits.push(`${s.hits} hit${s.hits === 1 ? "" : "s"}`);
        if (s.added != null) bits.push(`${s.added} added`);
        if (s.reason) bits.push(formatText(s.reason));
        ul.append(h("li", {}, `${name}: ${status}${bits.length ? ` — ${bits.join(", ")}` : ""}`));
      }
      box.append(ul);
    } else {
      box.append(h("p", { class: "ev-sub" }, `Live metadata search: ${formatText(live)}`));
    }
    section.append(box);
  }

  if (!cands.length) {
    section.append(h("p", { class: "hint" }, "No candidate sources were returned for this question."));
  } else {
    const ul = h("ul", { class: "cand-list" });
    for (const c of cands) ul.append(candidateItem(turn, c));
    section.append(ul);
  }
  return section;
}

function candidateItem(turn, c) {
  c = c && typeof c === "object" ? c : {};
  const st = c.searchStatus || {};
  const li = h("li", { class: "cand" });
  li.append(
    h(
      "div",
      { class: "cand-head" },
      h(
        "div",
        { class: "cand-name" },
        h("strong", {}, c.title || c.candidateId || "Untitled source"),
        c.publisher ? h("span", { class: "cand-pub" }, c.publisher) : null
      ),
      h("span", { class: "licence-word" }, licenceWord(c.licenceStatus))
    )
  );
  const body = h("div", { class: "cand-body" });
  body.append(
    h("div", { class: "facts" }, fact("Indexed", st.indexed), fact("Searched live", st.searchedLive), fact("Reachable", st.reachable), fact("Queryable", st.queryable))
  );
  if (Array.isArray(st.reasons) && st.reasons.length) {
    body.append(h("p", { class: "cand-reasons" }, `Reasons: ${st.reasons.map(formatText).join("; ")}`));
  }
  const ev = Array.isArray(c.conceptEvidence) ? c.conceptEvidence : [];
  if (ev.length) {
    const ul = h("ul", { class: "evidence-quotes" });
    for (const x of ev) {
      const cid = x.conceptId || "";
      const meta = h("span", { class: "ev-meta" });
      if (x.conceptType) meta.append(conceptTypeLabel(x.conceptType));
      if (x.conceptType && (cid || x.relation || x.sourcePath)) meta.append(" ");
      if (cid) meta.append(h("code", {}, String(cid)));
      const tail = [];
      if (x.relation) tail.push(x.relation);
      if (x.sourcePath) tail.push(`from ${x.sourcePath}`);
      if (tail.length) meta.append(` (${tail.join(" · ")})`);
      const item = h("li", {});
      if (x.quote) item.append(h("q", { class: "ev-quote" }, String(x.quote)), " ");
      item.append(meta);
      ul.append(item);
    }
    body.append(ul);
  }
  const dup = Array.isArray(c.duplicates) ? c.duplicates : [];
  if (dup.length) {
    body.append(h("p", { class: "cand-dup" }, h("strong", {}, "Also listed as: "), dup.map(formatText).join("; ")));
  }
  const scores = [];
  if (typeof c.answerScore === "number") scores.push(`answer score ${c.answerScore}`);
  if (typeof c.discoveryScore === "number") scores.push(`discovery score ${c.discoveryScore}`);
  if (scores.length) body.append(h("p", { class: "cand-scores" }, scores.join(" · ")));
  if (c.candidateId) {
    const actions = h("div", { class: "cand-actions" });
    if (turn.usedCandidateId && turn.usedCandidateId === c.candidateId) {
      actions.append(h("span", { class: "in-use" }, "Selected source"));
    } else {
      actions.append(
        h(
          "button",
          { type: "button", class: "btn ghost small", title: "Re-ask the same question using this source", onclick: () => changeSource(turn, c) },
          "Use this source"
        )
      );
    }
    body.append(actions);
  }
  li.append(body);
  return li;
}

function changeSource(turn, c) {
  if (ask.pending) {
    toast("Still working on the last question…");
    return;
  }
  const label = c.title || c.candidateId;
  submitQuestion(turn.question, {
    kind: "source",
    candidateId: c.candidateId,
    note: `Same question, evaluated with a different source: ${label}`,
  });
}

function findReproducibleQuery(env) {
  const ev = Array.isArray(env.evidence) ? env.evidence : [];
  for (const e of ev) {
    if (e && e.reproducibleQuery) return e.reproducibleQuery;
    if (e && e.calculation && e.calculation.reproducibleQuery) return e.calculation.reproducibleQuery;
  }
  if (env.replay && env.replay.query) return env.replay.query;
  return null;
}

function actionsBlock(turn, env) {
  const actions = h("div", { class: "turn-actions" });
  const rq = findReproducibleQuery(env);
  if (rq) {
    actions.append(
      h(
        "button",
        { type: "button", class: "btn ghost small", onclick: () => copyText(JSON.stringify(rq, null, 2), "Reproducible query copied") },
        "Copy reproducible query"
      )
    );
  }
  const token = env.replay && env.replay.token;
  if (token) {
    const btn = h("button", { type: "button", class: "btn ghost small", onclick: () => runReplay(turn, token, btn) }, "Replay this answer");
    actions.append(btn);
    actions.append(h("span", { class: "hint" }, "Replays fresh from the publisher; cached rows are bypassed."));
  }
  if (!actions.childNodes.length) return null;
  return h("div", { class: "turn-section turn-actions-wrap" }, actions);
}

async function runReplay(turn, token, btn) {
  if (turn.replay && turn.replay.loading) return;
  turn.replay = { loading: true };
  if (btn) btn.setAttribute("aria-disabled", "true");
  paintReplayInto(turn);
  try {
    const res = await fetch(`/dcp/questions/replay/${encodeURIComponent(token)}`, { headers: { accept: "application/json" } });
    const ct = res.headers.get("content-type") || "";
    const body = ct.includes("json") ? await res.json().catch(() => null) : await res.text().catch(() => "");
    if (!res.ok) {
      turn.replay = { error: true, status: res.status, body: body && typeof body === "object" ? body : null };
    } else {
      turn.replay = { result: body && typeof body === "object" ? body : {} };
    }
  } catch {
    turn.replay = {
      error: true,
      status: 0,
      body: { title: "Network error", detail: "The replay request did not complete." },
    };
  }
  if (btn) btn.setAttribute("aria-disabled", "false");
  paintReplayInto(turn);
}

function paintReplayInto(turn) {
  const slot = turn.replaySlot;
  if (!slot) return;
  slot.replaceChildren();
  const r = turn.replay;
  if (!r) return;
  if (r.loading) {
    slot.append(h("p", { class: "replay-loading", role: "status" }, "Replaying from the publisher — cached rows bypassed…"));
    return;
  }
  if (r.error) {
    const body = r.body && typeof r.body === "object" ? r.body : {};
    slot.append(problemCard(r.status, body, "Replay could not run", body.detail || "The replay request could not be completed."));
    return;
  }
  const res = r.result || {};
  const statusWord =
    res.replayStatus === "unchanged"
      ? "Unchanged"
      : res.replayStatus === "changed"
        ? "Changed"
        : res.replayStatus === "unavailable"
          ? "Unavailable"
          : res.replayStatus || "Reported";
  announce("ask-live", `Replay ${statusWord.toLowerCase()}.${res.originalRetrievedAt ? ` Original retrieval ${fmtWhen(res.originalRetrievedAt)}.` : ""}`);
  const card = h(
    "div",
    { class: "replay-card" },
    h(
      "div",
      { class: "replay-head" },
      h("strong", {}, `Replay: ${statusWord}`),
      res.originalRetrievedAt ? h("span", { class: "hint" }, `Original retrieval ${fmtWhen(res.originalRetrievedAt)}`) : null
    )
  );
  const kv = h("dl", { class: "kv" });
  const add = (k, v) => {
    if (v == null || v === "") return;
    kv.append(h("div", {}, h("dt", {}, k), h("dd", {}, v)));
  };
  if (res.originalRetrievedAt) add("Original retrieval", whenNode(res.originalRetrievedAt));
  if (res.replayedAt) add("Replayed", whenNode(res.replayedAt));
  if (res.outcome) add("Outcome", String(res.outcome));
  card.append(kv);
  const diffs = Array.isArray(res.differences) ? res.differences : [];
  if (diffs.length) {
    card.append(
      h(
        "div",
        { class: "ev-block" },
        h("h4", {}, "Differences"),
        h("ul", { class: "plain-list" }, ...diffs.map((d) => h("li", {}, formatText(d))))
      )
    );
  } else if (res.replayStatus === "unchanged") {
    card.append(h("p", { class: "hint" }, "Recomputed values match the original answer."));
  }
  const ans = res.answer;
  if (ans && Array.isArray(ans.columns) && Array.isArray(ans.rows)) {
    card.append(
      h(
        "details",
        { class: "mini" },
        h("summary", {}, `Recomputed answer (${fmtNumber(ans.rowCount ?? ans.rows.length)} rows)`),
        pagedTable(ans.columns, ans.rows, { label: "Recomputed answer rows" })
      )
    );
  }
  slot.append(card);
}

// ---------------------------------------------------------------------------
// Discover: node search, source status, coverage, and node detail
// ---------------------------------------------------------------------------

const nodes = {
  snapshot: null,
  handle: null,
  results: [],
  nextCursor: null,
  totalMatched: null,
  lowerBound: false,
  sources: [],
  gaps: [],
  lastSearch: null,
  stale: false,
  searching: false,
  detail: null,
  history: [],
  manifest: null,
  manifestAttempted: false,
  manifestLoading: false,
  manifestError: null,
};

function currentNodeFilters() {
  const kinds = Array.from(document.querySelectorAll('#node-search-form input[name="kind"]:checked')).map((x) => x.value);
  return kinds.length ? { kinds } : null;
}

function setNodeStatus(node) {
  const host = $("node-status");
  if (!host) return;
  host.replaceChildren();
  if (node) host.append(node);
}

function setNodeSearchBusy(busy, append) {
  const btn = $("node-search-btn");
  if (btn) {
    btn.textContent = busy && !append ? "Searching…" : "Search";
    btn.setAttribute("aria-disabled", busy ? "true" : "false");
  }
  const form = $("node-search-form");
  if (form) form.setAttribute("aria-busy", busy ? "true" : "false");
  const more = $("node-more-btn");
  if (more) more.disabled = busy || nodes.stale;
}

function setNodePlaceholder(text) {
  const ph = $("node-results-placeholder");
  if (!ph) return;
  ph.hidden = false;
  ph.replaceChildren(h("p", {}, text));
}

function clearNodeResults() {
  nodes.results = [];
  nodes.nextCursor = null;
  nodes.totalMatched = null;
  nodes.lowerBound = false;
  nodes.sources = [];
  nodes.gaps = [];
  nodes.detail = null;
  nodes.history = [];
  const ol = $("node-results");
  if (ol) ol.replaceChildren();
  const head = $("node-results-head");
  if (head) head.hidden = true;
  const meta = $("node-results-meta");
  if (meta) meta.replaceChildren();
  setNodePlaceholder("Search results will appear here.");
  const src = $("node-sources");
  if (src) src.replaceChildren();
  updateNodeMore();
  renderNodeDetail();
}

function edgeDirection(e, selfId) {
  if (e.direction === "outbound" || e.direction === "inbound") return e.direction;
  const fromId = e.from && e.from.nodeId;
  if (fromId === selfId) return "outbound";
  if (e.to && e.to.nodeId === selfId) return "inbound";
  return "outbound";
}

async function runNodeSearch(body, opts = {}) {
  if (nodes.searching) return;
  const append = opts.append === true;
  if (!append || !nodes.lastSearch) {
    nodes.lastSearch = { query: body.query, filters: body.filters || null, limit: body.limit };
  }
  nodes.searching = true;
  setNodeSearchBusy(true, append);
  if (!append) {
    nodes.stale = false;
    clearNodeResults();
    setNodeStatus(h("p", { class: "hint" }, "Searching the metadata graph…"));
  } else {
    setNodeStatus(h("p", { class: "hint" }, "Loading more results…"));
  }
  try {
    const { res, body: data } = await postJson("/dcp/search_nodes", body);
    if (!res.ok) {
      handleSearchProblem(res, data, append);
      return;
    }
    if (!data || !Array.isArray(data.results) || !data.snapshot) {
      setNodeStatus(
        problemCard(res.status, { title: "Unexpected response", detail: "The node search returned an unrecognised shape." })
      );
      announce("node-live", "Node search failed: unexpected response.");
      return;
    }
    applySearchResponse(data, append);
    setNodeStatus(null);
  } catch {
    setNodeStatus(problemCard(0, { title: "Network error", detail: "The node search did not complete. Check the connection and try again." }));
    announce("node-live", "Node search failed: network error.");
  } finally {
    nodes.searching = false;
    setNodeSearchBusy(false);
    updateNodeMore();
  }
}

function rerunSearch() {
  if (nodes.searching || !nodes.lastSearch) return;
  const s = nodes.lastSearch;
  const body = { query: s.query, limit: s.limit };
  if (s.filters) body.filters = s.filters;
  runNodeSearch(body, { append: false });
}

function staleCard() {
  return h(
    "div",
    { class: "problem", role: "alert" },
    h("div", { class: "problem-head" }, h("strong", {}, "This snapshot has expired"), h("span", { class: "badge bad" }, "snapshot-expired")),
    h(
      "p",
      {},
      "The snapshot or live metadata overlay from this search can no longer be read. Rerun the search to inspect nodes again — nothing is refreshed automatically."
    ),
    h("div", { class: "receipt-actions" }, h("button", { type: "button", class: "btn primary small", onclick: rerunSearch }, "Rerun search"))
  );
}

function handleSearchProblem(res, data, append) {
  const b = data && typeof data === "object" ? data : {};
  const code = b.code || null;
  if (res.status === 409 || code === "snapshot-expired") {
    nodes.stale = true;
    for (const btn of document.querySelectorAll(".node-hit-btn")) btn.disabled = true;
    updateNodeMore();
    setNodeStatus(staleCard());
    announce("node-live", "Snapshot expired. Rerun the search to inspect nodes again.");
    return;
  }
  const card = problemCard(res.status, b);
  if (append && (code === "invalid-handle" || res.status === 400)) {
    card.append(
      h("div", { class: "receipt-actions" }, h("button", { type: "button", class: "btn ghost small", onclick: rerunSearch }, "Rerun search"))
    );
  }
  setNodeStatus(card);
  announce("node-live", `Node search failed${code ? `: ${code}` : ""}.`);
}

function applySearchResponse(data, append) {
  const snap = data.snapshot && typeof data.snapshot === "object" ? data.snapshot : {};
  nodes.snapshot = snap;
  nodes.handle = snap.handle || nodes.handle;
  if (!append) {
    nodes.results = [];
    nodes.sources = [];
    nodes.gaps = [];
  }
  const seen = new Set(nodes.results.map((r) => r.nodeId));
  for (const r of Array.isArray(data.results) ? data.results : []) {
    if (!r || !r.nodeId) continue;
    if (seen.has(r.nodeId)) continue;
    seen.add(r.nodeId);
    nodes.results.push(r);
  }
  const page = data.page || {};
  nodes.nextCursor = page.nextCursor || null;
  nodes.totalMatched = page.totalMatched != null ? page.totalMatched : nodes.results.length;
  nodes.lowerBound = page.totalMatchedIsLowerBound === true;
  if (Array.isArray(data.sources)) nodes.sources = data.sources;
  if (Array.isArray(data.gaps)) nodes.gaps = data.gaps;
  nodes.stale = false;
  renderSearchResults();
  renderNodeSources();
  updateNodeMore();
  const n = nodes.results.length;
  announce("node-live", `${n} node${n === 1 ? "" : "s"} shown${nodes.nextCursor ? ", more available" : ""}.`);
}

function snapshotLine(snap) {
  if (!snap || typeof snap !== "object") return "";
  const bits = [];
  if (snap.snapshotId) bits.push(`snapshot ${snap.snapshotId}`);
  if (snap.generatedAt) bits.push(`built ${fmtWhen(snap.generatedAt)}`);
  if (snap.overlay && snap.overlay.expiresAt) {
    const expired = Date.parse(snap.overlay.expiresAt) < Date.now();
    bits.push(`live overlay ${expired ? "expired" : "expires"} ${fmtWhen(snap.overlay.expiresAt)}`);
  }
  return bits.join(" · ");
}

function fmtScore(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  return v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function whyDetails(r) {
  const w = r.why || {};
  const br = w.branches || {};
  const rows = [];
  if (br.lexical) {
    const lx = br.lexical;
    const bits = [];
    if (lx.rank != null) bits.push(`rank ${lx.rank}`);
    if (typeof lx.bm25 === "number") bits.push(`BM25 ${fmtScore(lx.bm25)}`);
    if (Array.isArray(lx.matchedFields) && lx.matchedFields.length) bits.push(`fields ${lx.matchedFields.join(", ")}`);
    if (lx.matchedTermCount != null) bits.push(`${lx.matchedTermCount} terms`);
    rows.push(`Lexical — ${bits.join(", ") || "matched"}`);
  }
  if (br.semantic) {
    const sm = br.semantic;
    const bits = [];
    if (sm.rank != null) bits.push(`rank ${sm.rank}`);
    if (typeof sm.cosine === "number") bits.push(`cosine ${fmtScore(sm.cosine)}`);
    if (Array.isArray(sm.matchedConceptIds) && sm.matchedConceptIds.length) bits.push(`concepts ${sm.matchedConceptIds.join(", ")}`);
    rows.push(`Semantic — ${bits.join(", ") || "matched"}`);
  }
  if (br.graph) {
    const gr = br.graph;
    const bits = [];
    if (gr.rank != null) bits.push(`rank ${gr.rank}`);
    if (gr.relation) bits.push(`via ${gr.relation}`);
    if (gr.seedNodeId) bits.push(`from ${gr.seedNodeId}`);
    if (gr.viaNodeId) bits.push(`through ${gr.viaNodeId}`);
    rows.push(`Graph — ${bits.join(", ") || "expanded"}`);
  }
  if (w.rrf) rows.push(`Fused — RRF k=${w.rrf.k ?? 60}, score ${fmtScore(w.rrf.score)}`);
  if (!rows.length) return null;
  return h(
    "details",
    { class: "why" },
    h("summary", {}, "Why this matched"),
    h(
      "div",
      { class: "why-body" },
      h("p", { class: "hint" }, h("code", {}, r.nodeId)),
      h("ul", { class: "plain-list" }, ...rows.map((t) => h("li", {}, t)))
    )
  );
}

function nodeHitItem(r, index) {
  const li = h("li", { class: "node-hit" });
  li.append(
    h(
      "button",
      {
        type: "button",
        class: "linkbtn node-hit-btn",
        title: "Open this node",
        disabled: nodes.stale ? true : null,
        onclick: () => openNode(r.nodeId, { fromLink: false }),
      },
      h("span", { class: "node-rank" }, `${r.rank ?? index + 1}.`),
      h("span", { class: "node-label" }, r.label || r.nodeId)
    )
  );
  const meta = [];
  meta.push(h("span", { class: "kind-tag" }, KIND_LABEL[r.kind] || r.kind || "Node"));
  meta.push(h("span", {}, r.source ? `source ${r.source}` : "no catalog source"));
  meta.push(h("span", {}, r.origin === "live" ? "live metadata" : "indexed snapshot"));
  if (r.labelLang) meta.push(h("span", {}, r.labelLang));
  li.append(
    h(
      "p",
      { class: "node-hit-meta" },
      ...meta.flatMap((m, i) => (i ? [h("span", { class: "meta-sep", "aria-hidden": "true" }, "·"), m] : [m]))
    )
  );
  const why = whyDetails(r);
  if (why) li.append(why);
  return li;
}

function renderSearchResults() {
  const head = $("node-results-head");
  const ol = $("node-results");
  const meta = $("node-results-meta");
  if (!ol || !head || !meta) return;
  ol.replaceChildren();
  meta.replaceChildren();
  if (!nodes.results.length) {
    head.hidden = true;
    setNodePlaceholder("No nodes matched that search. Try broader words or fewer kind filters.");
    return;
  }
  const ph = $("node-results-placeholder");
  if (ph) ph.hidden = true;
  head.hidden = false;
  const total = nodes.totalMatched != null ? `${fmtNumber(nodes.totalMatched)}${nodes.lowerBound ? "+" : ""}` : null;
  meta.append(
    h(
      "span",
      {},
      total
        ? `Showing ${nodes.results.length} of ${total} match${nodes.totalMatched === 1 ? "" : "es"}`
        : `Showing ${nodes.results.length} match${nodes.results.length === 1 ? "" : "es"}`
    )
  );
  if (nodes.stale) meta.append(h("span", { class: "badge warn" }, "snapshot expired"));
  const sl = snapshotLine(nodes.snapshot);
  if (sl) meta.append(h("span", { class: "hint" }, sl));
  nodes.results.forEach((r, i) => ol.append(nodeHitItem(r, i)));
}

function renderNodeSources() {
  const host = $("node-sources");
  if (!host) return;
  host.replaceChildren();
  if (!nodes.results.length && !nodes.sources.length && !nodes.gaps.length) return;
  const srcs = Array.isArray(nodes.sources) ? nodes.sources : [];
  const gaps = Array.isArray(nodes.gaps) ? nodes.gaps : [];
  const section = h("section", { class: "discover-sources" }, h("h3", {}, "Sources in this search"));
  if (srcs.length) {
    const ul = h("ul", { class: "src-list" });
    for (const s of srcs) {
      const name = s.source || s.name || "source";
      const live = s.live && typeof s.live === "object" ? s.live : {};
      const bits = [];
      bits.push(`indexed: ${s.indexed === true ? "yes" : s.indexed === false ? "no" : "not reported"}`);
      bits.push(`searched live: ${s.searchedLive === true ? "yes" : s.searchedLive === false ? "no" : "not reported"}`);
      // A catalog responding to search says nothing about the resource itself.
      for (const key of ["reachable", "queryable"]) {
        bits.push(`data ${key}: ${s[key] === true ? "yes" : s[key] === false ? "no" : "not checked"}`);
      }
      if (Number.isSafeInteger(live.duplicates) && live.duplicates > 0) {
        bits.push(`${fmtNumber(live.duplicates)} duplicate${live.duplicates === 1 ? "" : "s"} found live`);
      }
      if (s.indexStatus) bits.push(`index ${s.indexStatus}`);
      if (s.exhaustive != null) bits.push(s.exhaustive ? "exhaustive" : "not exhaustive");
      if (s.sampled != null || s.catalogTotal != null) {
        bits.push(`${fmtNumberOr(s.sampled, "?")} of ${fmtNumberOr(s.catalogTotal, "?")} records`);
      }
      if (s.hits != null) bits.push(`${fmtNumber(s.hits)} hit${s.hits === 1 ? "" : "s"}`);
      if (live.status && live.status !== "not-attempted") {
        bits.push(`live ${live.status}${live.added != null ? `, ${fmtNumber(live.added)} added` : ""}${live.reason ? ` (${formatText(live.reason)})` : ""}`);
      }
      if (s.harvestedAt) bits.push(`harvested ${fmtWhen(s.harvestedAt)}`);
      const sg = Array.isArray(s.gaps) ? s.gaps : [];
      const row = h("li", { class: "src-row" }, h("strong", {}, name), h("span", { class: "src-meta" }, bits.join(" · ")));
      if (sg.length) row.append(h("p", { class: "src-gap" }, `Gaps: ${sg.map(formatGap).join("; ")}`));
      ul.append(row);
    }
    section.append(ul);
  }
  if (gaps.length) {
    section.append(h("p", { class: "src-gap" }, h("strong", {}, "Search caps and gaps: "), gaps.map(formatGap).join("; ")));
  }
  host.append(section);
}

function updateNodeMore() {
  const wrap = $("node-more");
  const btn = $("node-more-btn");
  if (!wrap || !btn) return;
  if (nodes.nextCursor && nodes.results.length) {
    wrap.hidden = false;
    btn.disabled = nodes.searching || nodes.stale;
  } else {
    wrap.hidden = true;
  }
}

function renderNodeDetail() {
  const host = $("node-detail");
  if (!host) return;
  host.replaceChildren();
  const d = nodes.detail;
  if (!d) {
    host.append(
      h(
        "div",
        { class: "placeholder" },
        h(
          "p",
          {},
          "Pick a node to see its full metadata, all seven mapping types, and every direct inbound and outbound relationship. Linked nodes open in place."
        )
      )
    );
    return;
  }
  const inner = h("div", { class: "node-detail-inner" });
  inner.append(detailToolbar());
  if (d.loading) {
    inner.append(h("div", { class: "placeholder" }, h("p", { role: "status" }, "Loading node…")));
    host.append(inner);
    return;
  }
  if (d.error) {
    inner.append(nodeDetailError(d));
    host.append(inner);
    return;
  }
  const resp = d.response || {};
  const node = resp.node || {};
  const rel = resp.relationships || {};
  inner.append(
    h(
      "header",
      { class: "node-head" },
      h("p", { class: "eyebrow" }, KIND_LABEL[node.kind] || "Node"),
      h("h2", { class: "node-title" }, node.label || node.nodeId || "Node"),
      h("div", { class: "node-id-row" }, h("code", { class: "node-id" }, node.nodeId || ""), copyBtn(node.nodeId || "", "Copy node ID", "Node ID copied")),
      h(
        "div",
        { class: "facts" },
        fact("Indexed", node.indexed),
        fact("Searched live", node.searchedLive),
        h("span", { class: "fact" }, h("span", { class: "fact-k" }, "Origin"), " ", h("span", { class: "fact-v" }, node.origin === "live" ? "live metadata" : "indexed snapshot")),
        node.source ? h("span", { class: "fact" }, h("span", { class: "fact-k" }, "Source"), " ", h("span", { class: "fact-v" }, String(node.source))) : null
      )
    )
  );
  inner.append(provenanceSection(node.provenance));
  const attrs = node.attributes;
  if (attrs && typeof attrs === "object") inner.append(attributesSection(attrs));
  inner.append(mappingsSection(node));
  inner.append(relationshipsSection(d, node));
  inner.append(completenessSection(resp));
  host.append(inner);
}

function detailToolbar() {
  const bar = h("div", { class: "detail-toolbar" });
  if (nodes.history.length) {
    bar.append(h("button", { type: "button", class: "btn ghost small", id: "detail-back", onclick: goBack }, "← Back"));
  }
  bar.append(h("span", { class: "detail-toolbar-spacer" }));
  bar.append(h("button", { type: "button", class: "btn ghost small", onclick: closeDetail }, "Close"));
  return bar;
}

function goBack() {
  if (!nodes.history.length) return;
  const prev = nodes.history.pop();
  openNode(prev, { back: true });
}

function closeDetail() {
  nodes.detail = null;
  nodes.history = [];
  renderNodeDetail();
}

function nodeDetailError(d) {
  const p = d.error || {};
  const expired = p.expired || p.code === "snapshot-expired";
  const title = expired ? "Snapshot expired" : p.title || "Could not load node";
  const detail =
    expired
      ? p.detail || "The snapshot or live metadata overlay used for this view is no longer available. Rerun the search to inspect nodes again."
      : p.detail || "The node detail could not be loaded.";
  const card = problemCard(p.status, p.body, title, detail);
  if (expired || p.code === "invalid-handle") {
    card.append(
      h("div", { class: "receipt-actions" }, h("button", { type: "button", class: "btn ghost small", onclick: rerunSearch }, "Rerun search"))
    );
  } else if (p.code === "node-not-found") {
    card.append(h("p", { class: "hint" }, "This node is not recorded in the current snapshot. Another search result may still open."));
  } else if (!p.code && d.nodeId) {
    card.append(
      h(
        "div",
        { class: "receipt-actions" },
        h("button", { type: "button", class: "btn ghost small", onclick: () => openNode(d.nodeId, { back: true }) }, "Try again")
      )
    );
  }
  return card;
}

function provenanceSection(prov) {
  if (!prov || typeof prov !== "object") return h("span", {});
  const summary = `Provenance — ${prov.basis || "declared"}${prov.source ? ` · ${prov.source}` : ""}`;
  const dl = h("dl", { class: "kv" });
  const add = (k, v) => {
    if (v == null || v === "") return;
    dl.append(h("div", {}, h("dt", {}, k), h("dd", {}, v)));
  };
  add("Basis", prov.basis === "observed" ? "observed (metadata-only probe)" : prov.basis === "declared" ? "declared by the publisher or catalog" : formatText(prov.basis));
  add("Source", prov.source ? String(prov.source) : null);
  add("Path", prov.sourcePath ? h("code", {}, String(prov.sourcePath)) : null);
  if (prov.retrievedAt) add("Retrieved", whenNode(prov.retrievedAt));
  if (prov.harvestedAt) add("Harvested", whenNode(prov.harvestedAt));
  if (prov.probe) add("Probe", jsonInline(prov.probe));
  return h("section", { class: "detail-section provenance-section" }, h("details", { class: "mini" }, h("summary", {}, summary), dl));
}

function attrLabel(k) {
  return labelize(k);
}

function attrValue(v, key) {
  if (v == null || v === "") return h("span", { class: "muted" }, "—");
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return urlLink(v);
  if (Array.isArray(v)) {
    if (!v.length) return h("span", { class: "muted" }, "none");
    if (key === "columns") return columnListNode(v);
    if (key === "prefLabels" || key === "altLabels") return labelListNode(v);
    if (v.every((x) => x == null || typeof x !== "object")) return v.map((x) => (x == null ? "—" : String(x))).join(", ");
    return h("details", { class: "mini" }, h("summary", {}, `${v.length} entries`), h("pre", {}, JSON.stringify(v, null, 2)));
  }
  if (typeof v === "object") {
    if (key === "licenceClaim") return licenceClaimNode(v);
    return h("details", { class: "mini attr-json" }, h("summary", {}, "Show details"), h("pre", {}, JSON.stringify(v, null, 2)));
  }
  return String(v);
}

function columnListNode(cols) {
  const ul = h("ul", { class: "plain-list col-list" });
  for (const c of cols) {
    if (c == null) continue;
    if (typeof c === "string") {
      ul.append(h("li", {}, h("code", {}, c)));
      continue;
    }
    const name = c.name || c.columnName || c.id || "(unnamed)";
    const ord = c.ordinal != null ? c.ordinal : c.columnOrdinal;
    const li = h("li", {});
    if (ord != null) li.append(h("span", { class: "col-ord" }, `#${ord} `));
    li.append(h("code", {}, String(name)));
    const type = c.type || c.dataType;
    if (type) li.append(" ", h("span", { class: "hint" }, String(type)));
    if (c.description) li.append(" — ", String(c.description));
    const extra = { ...c };
    for (const k of ["name", "columnName", "type", "dataType", "description", "ordinal", "columnOrdinal"]) delete extra[k];
    if (Object.keys(extra).length) {
      li.append(" ", h("details", { class: "mini inline-mini" }, h("summary", {}, "more"), h("pre", {}, JSON.stringify(c, null, 2))));
    }
    ul.append(li);
  }
  return ul;
}

function labelListNode(labels) {
  const ul = h("ul", { class: "plain-list label-list" });
  for (const l of labels) {
    if (l == null) continue;
    if (typeof l === "string") {
      ul.append(h("li", {}, l));
      continue;
    }
    const val = l.value || l.label || "";
    const lang = l.language || l.lang || "";
    ul.append(h("li", {}, String(val), lang ? h("span", { class: "ev-meta" }, ` (${lang})`) : null));
  }
  return ul;
}

function licenceClaimNode(lc) {
  const wrap = h("span", { class: "licence-claim" });
  const statusWord =
    lc.status === "confirmed-open"
      ? "confirmed open licence"
      : lc.status === "ineligible"
        ? "not eligible"
        : "licence unresolved";
  wrap.append(h("span", { class: "licence-word" }, statusWord));
  if (lc.normalizedId) wrap.append(" ", h("code", {}, String(lc.normalizedId)));
  if (lc.url) wrap.append(" ", h("a", { href: lc.url, target: "_blank", rel: "noopener noreferrer" }, "terms"));
  const bits = [
    lc.commercial === true ? "commercial use allowed" : lc.commercial === false ? "commercial use not allowed" : "commercial use unknown",
    lc.shareAlike === true ? "share-alike applies" : lc.shareAlike === false ? "no share-alike" : null,
  ].filter(Boolean);
  if (bits.length) wrap.append(" ", h("span", { class: "hint" }, bits.join(" · ")));
  if (lc.evidenceUrl && lc.evidenceUrl !== lc.url) {
    wrap.append(" ", h("a", { href: lc.evidenceUrl, target: "_blank", rel: "noopener noreferrer" }, "evidence"));
  }
  return wrap;
}

function attributesSection(attrs) {
  const keys = Object.keys(attrs);
  const sec = h("section", { class: "detail-section" }, h("h3", {}, "Metadata"));
  if (!keys.length) {
    sec.append(h("p", { class: "hint" }, "No attributes were returned."));
    return sec;
  }
  const dl = h("dl", { class: "kv attrs" });
  const claim = findLicenceClaim(attrs);
  if (claim) {
    dl.append(h("div", { class: "licence-claim-row" }, h("dt", {}, "Licence claim"), h("dd", {}, licenceClaimNode(claim))));
  }
  for (const k of keys) {
    if (k === "licenceClaim" && claim) continue;
    dl.append(h("div", {}, h("dt", {}, attrLabel(k)), h("dd", {}, attrValue(attrs[k], k))));
  }
  sec.append(dl);
  return sec;
}

function findLicenceClaim(attrs) {
  if (!attrs || typeof attrs !== "object") return null;
  if (attrs.licenceClaim && typeof attrs.licenceClaim === "object") return attrs.licenceClaim;
  for (const wrapper of ["record", "distribution"]) {
    const inner = attrs[wrapper];
    if (inner && typeof inner === "object" && inner.licenceClaim && typeof inner.licenceClaim === "object") {
      return inner.licenceClaim;
    }
  }
  return null;
}

function nodeLink(nodeId, label, kindLabel) {
  return h(
    "button",
    { type: "button", class: "linkbtn node-link", title: nodeId, onclick: () => openNode(nodeId, { fromLink: true }) },
    kindLabel ? h("span", { class: "link-kind" }, kindLabel) : null,
    h("span", { class: "link-label" }, label || nodeId)
  );
}

function bindingVal(v) {
  if (v == null || v === "") return null;
  if (typeof v === "string") {
    if (/^(dataset|distribution|field|concept):/.test(v)) {
      const kind = v.split(":")[0];
      return nodeLink(v, v, KIND_LABEL[kind] || kind);
    }
    return urlLink(v);
  }
  if (typeof v === "object") {
    if (typeof v.nodeId === "string") {
      const kind = v.nodeId.split(":")[0];
      return nodeLink(v.nodeId, v.label || v.nodeId, KIND_LABEL[kind] || kind);
    }
    return jsonInline(v);
  }
  return String(v);
}

function bindingBlock(b) {
  const dl = h("dl", { class: "kv binding" });
  const add = (label, v) => {
    if (v == null || v === "") return;
    dl.append(h("div", {}, h("dt", {}, label), h("dd", {}, bindingVal(v))));
  };
  add("Source", b.source);
  add("Dataset", b.datasetNodeId);
  add("Distribution", b.distributionNodeId);
  add("Field", b.fieldNodeId);
  add("Field path", b.fieldPath);
  add("Unit", b.unit);
  add("Scope", b.scope);
  add("Transformation", b.transformation);
  add("Validation", b.validationStatus);
  if (!dl.childNodes.length) return null;
  return h("details", { class: "mini binding-details" }, h("summary", {}, "Data binding"), dl);
}

function mappingEntry(entry, typeKey) {
  const relation = entry.relation || "unresolved";
  const head = h("div", { class: "map-head" });
  head.append(h("span", { class: `relation-word relation-${safeToken(relation)}` }, RELATION_WORD[relation] || relation));
  const concept = entry.concept;
  if (concept) {
    const cid = concept.nodeId || (concept.conceptId ? `concept:${concept.conceptId}` : null);
    if (cid) head.append(" ", nodeLink(cid, concept.label || concept.conceptId || cid, ""));
    if (concept.conceptId) head.append(" ", h("code", { class: "tiny-code" }, concept.conceptId));
  } else {
    head.append(" ", h("span", { class: "muted" }, "No concept assigned"));
    if (entry.reason) head.append(" ", h("span", { class: "hint" }, `— ${formatText(entry.reason)}`));
  }
  const body = h("div", { class: "map-body" });
  const ev = entry.evidence;
  if (ev && (ev.quote || ev.sourcePath)) {
    const p = h("p", { class: "map-evidence" });
    if (ev.quote) p.append(h("q", { class: "ev-quote" }, String(ev.quote)), " ");
    const bits = [];
    if (ev.quoteLanguage) bits.push(`lang ${ev.quoteLanguage}`);
    if (ev.sourcePath) bits.push(`from ${ev.sourcePath}`);
    if (ev.retrievedAt) bits.push(`retrieved ${fmtWhen(ev.retrievedAt)}`);
    if (bits.length) p.append(h("span", { class: "ev-meta" }, bits.join(" · ")));
    body.append(p);
  } else {
    body.append(h("p", { class: "map-evidence muted" }, ev === null ? "No evidence quoted." : ""));
  }
  const meta = [];
  if (entry.confidenceRule) meta.push(entry.confidenceRule);
  const prov = entry.provenance;
  if (prov) {
    meta.push(`provenance: ${prov.basis || "declared"}${prov.source ? ` · ${prov.source}` : ""}${prov.sourcePath ? ` · ${prov.sourcePath}` : ""}`);
  }
  if (entry.mappingId) meta.push(`mapping ${entry.mappingId}`);
  if (meta.length) body.append(h("p", { class: "map-meta" }, meta.join(" · ")));
  if (entry.binding && typeof entry.binding === "object") {
    const bb = bindingBlock(entry.binding);
    if (bb) body.append(bb);
  }
  if (prov && (prov.evidence || prov.probe)) {
    body.append(h("details", { class: "mini" }, h("summary", {}, "Provenance detail"), h("pre", {}, JSON.stringify(prov, null, 2))));
  }
  return h("li", { class: "map-entry" }, head, body);
}

function mappingsSection(node) {
  const sec = h("section", { class: "detail-section mappings-section" }, h("h3", {}, "Data mappings"));
  if (node.mappings == null) {
    sec.append(h("p", { class: "hint" }, "Concepts carry ontology links rather than data mappings. See relationships below."));
    return sec;
  }
  const m = node.mappings && typeof node.mappings === "object" ? node.mappings : {};
  const byType = m.byType || {};
  const counts = m.counts || {};
  const countBits = [];
  if (counts.same != null) countBits.push(`${counts.same} same`);
  if (counts.related != null) countBits.push(`${counts.related} related`);
  if (counts.unresolved != null) countBits.push(`${counts.unresolved} unresolved`);
  if (counts.notApplicable != null) countBits.push(`${counts.notApplicable} not applicable`);
  if (countBits.length) sec.append(h("p", { class: "mapping-counts" }, countBits.join(" · ")));
  for (const [key, label] of MTYPES) {
    const entries = Array.isArray(byType[key]) ? byType[key] : [];
    const block = h("div", { class: "map-type" }, h("h4", {}, label, h("span", { class: "count" }, ` ${entries.length}`)));
    if (!entries.length) {
      block.append(h("p", { class: "hint" }, "No entry reported for this type."));
      sec.append(block);
      continue;
    }
    const ul = h("ul", { class: "map-list" });
    for (const entry of entries) ul.append(mappingEntry(entry, key));
    block.append(ul);
    sec.append(block);
  }
  return sec;
}

function edgeGroup(title, edges, fullCount, selfId) {
  const group = h("div", { class: "edge-group" }, h("h4", {}, title, h("span", { class: "count" }, fullCount != null ? ` ${fmtNumber(fullCount)}` : "")));
  if (!edges.length) {
    const msg =
      fullCount && fullCount > 0
        ? `No ${title.toLowerCase()} loaded yet — ${fmtNumber(fullCount)} recorded. Use “Load next links” to continue.`
        : `No ${title.toLowerCase()} recorded.`;
    group.append(h("p", { class: "hint" }, msg));
    return group;
  }
  const ul = h("ul", { class: "edge-list" });
  for (const e of edges) ul.append(edgeItem(e, selfId));
  group.append(ul);
  if (fullCount != null && fullCount > edges.length) {
    group.append(h("p", { class: "hint" }, `Loaded ${edges.length} of ${fmtNumber(fullCount)} — use “Load next links” to continue.`));
  }
  return group;
}

function edgeItem(e, selfId) {
  const dir = edgeDirection(e, selfId);
  const other = dir === "outbound" ? e.to : e.from;
  const otherId = other && other.nodeId;
  const head = h("div", { class: "edge-head" });
  head.append(h("span", { class: "edge-type" }, EDGE_LABEL[e.type] || e.type || "link"));
  if (otherId) {
    head.append(" ", nodeLink(otherId, (other && other.label) || otherId, KIND_LABEL[other.kind] || other.kind || "Node"));
  }
  if (e.relation) head.append(" ", h("span", { class: "relation-word" }, String(e.relation)));
  if (e.conceptType) head.append(" ", h("span", { class: "hint" }, conceptTypeLabel(e.conceptType)));
  const meta = [];
  if (e.status) meta.push(String(e.status));
  if (e.origin) meta.push(e.origin === "live" ? "live metadata" : "indexed snapshot");
  if (e.provenance && e.provenance.basis) meta.push(String(e.provenance.basis));
  if (e.provenance && e.provenance.source) meta.push(String(e.provenance.source));
  const body = h("div", { class: "edge-body" });
  if (meta.length) body.append(h("p", { class: "edge-meta" }, meta.join(" · ")));
  const prov = e.provenance;
  if (prov) {
    const bits = [];
    if (prov.sourcePath) bits.push(`path ${prov.sourcePath}`);
    if (prov.evidence && prov.evidence.quote) {
      bits.push(`quote “${prov.evidence.quote}”${prov.evidence.quoteLanguage ? ` (${prov.evidence.quoteLanguage})` : ""}`);
    }
    if (prov.evidence && prov.evidence.sourcePath && prov.evidence.sourcePath !== prov.sourcePath) {
      bits.push(`evidence path ${prov.evidence.sourcePath}`);
    }
    if (prov.probe) bits.push("metadata-only probe");
    if (e.edgeId) bits.push(`edge ${e.edgeId}`);
    if (e.mappingId) bits.push(`mapping ${e.mappingId}`);
    body.append(
      h(
        "details",
        { class: "mini edge-prov" },
        h("summary", {}, "Provenance"),
        h("p", { class: "ev-meta" }, bits.join(" · ") || "No further provenance detail."),
        prov.probe ? jsonInline(prov.probe) : null
      )
    );
  }
  if (e.binding && typeof e.binding === "object") {
    const bb = bindingBlock(e.binding);
    if (bb) body.append(bb);
  }
  return h("li", { class: "edge" }, h("div", { class: "edge-main" }, head), body);
}

function unresolvedItem(u) {
  const from = u.from;
  const toExp = u.toExpected;
  const bits = [];
  if (from && from.nodeId) bits.push(`from ${from.nodeId}${from.kind ? ` (${from.kind})` : ""}`);
  if (toExp) bits.push(toExp.nodeId ? `expected ${toExp.nodeId}` : `expected ${toExp.kind || "target"}`);
  if (u.reason) bits.push(`reason ${formatText(u.reason)}`);
  if (u.provenance && u.provenance.sourcePath) bits.push(`path ${u.provenance.sourcePath}`);
  if (u.evidence && u.evidence.quote) bits.push(`quote “${u.evidence.quote}”`);
  return h(
    "li",
    { class: "edge unresolved" },
    h(
      "div",
      { class: "edge-body" },
      h(
        "div",
        { class: "edge-head" },
        h("span", { class: "edge-type" }, EDGE_LABEL[u.type] || u.type || "link"),
        " ",
        h("span", { class: "relation-word" }, String(u.relation || u.status || "unresolved"))
      ),
      h("p", { class: "ev-meta" }, bits.join(" · ") || "No further detail.")
    )
  );
}

function relationshipsSection(d, node) {
  const rel = (d.response && d.response.relationships) || {};
  const counts = rel.counts || {};
  const sec = h("section", { class: "detail-section relationships-section" }, h("h3", {}, "Relationships"));
  const total = counts.total != null ? counts.total : d.edges.length;
  const countBits = [];
  if (counts.outbound != null) countBits.push(`Outbound ${fmtNumber(counts.outbound)}`);
  if (counts.inbound != null) countBits.push(`Inbound ${fmtNumber(counts.inbound)}`);
  countBits.push(`Total ${fmtNumber(total)}`);
  if (counts.byType && typeof counts.byType === "object") {
    const bt = Object.entries(counts.byType)
      .filter(([, n]) => n != null && Number(n) !== 0)
      .map(([t, n]) => `${EDGE_LABEL[t] || t} ${n}`);
    if (bt.length) countBits.push(bt.join(", "));
  }
  if (counts.unresolvedMappings != null) countBits.push(`${fmtNumber(counts.unresolvedMappings)} unresolved mappings`);
  if (counts.unresolvedRelations != null && Number(counts.unresolvedRelations) !== 0) {
    countBits.push(`${fmtNumber(counts.unresolvedRelations)} unresolved links`);
  }
  sec.append(h("p", { class: "rel-counts" }, countBits.join(" · ")));
  sec.append(
    h(
      "p",
      { class: "hint" },
      `Direct links only (depth ${rel.depth ?? 1}, no recursion). Showing ${d.edges.length} of ${fmtNumber(total)} recorded links.`
    )
  );
  const out = d.edges.filter((e) => edgeDirection(e, node.nodeId) === "outbound");
  const inn = d.edges.filter((e) => edgeDirection(e, node.nodeId) === "inbound");
  sec.append(edgeGroup("Outbound links", out, counts.outbound != null ? counts.outbound : out.length, node.nodeId));
  sec.append(edgeGroup("Inbound links", inn, counts.inbound != null ? counts.inbound : inn.length, node.nodeId));
  const unres = Array.isArray(rel.unresolved) ? rel.unresolved : [];
  if (unres.length) {
    const ug = h("div", { class: "edge-group" }, h("h4", {}, "Declared but unresolved", h("span", { class: "count" }, ` ${unres.length}`)));
    const ul = h("ul", { class: "edge-list" });
    for (const u of unres) ul.append(unresolvedItem(u));
    ug.append(ul);
    sec.append(ug);
  }
  if (d.nextCursor) {
    sec.append(
      h(
        "div",
        { class: "pager" },
        h(
          "button",
          { type: "button", class: "btn ghost small", id: "rel-more", disabled: d.paging ? true : null, onclick: loadMoreRelationships },
          d.paging ? "Loading…" : "Load next links"
        ),
        h("span", { class: "hint" }, `Showing ${d.edges.length} of ${fmtNumber(total)} recorded links.`)
      )
    );
  } else if (total > d.edges.length) {
    sec.append(h("p", { class: "hint" }, `Showing ${d.edges.length} of ${fmtNumber(total)} recorded links.`));
  }
  if (d.pagingError) {
    const pe = d.pagingError;
    const card = problemCard(pe.status, pe.body, pe.title, pe.detail);
    if (pe.code === "snapshot-expired" || pe.code === "invalid-handle") {
      card.append(
        h("div", { class: "receipt-actions" }, h("button", { type: "button", class: "btn ghost small", id: "rel-retry", onclick: rerunSearch }, "Rerun search"))
      );
    } else {
      card.append(
        h(
          "div",
          { class: "receipt-actions" },
          h("button", { type: "button", class: "btn ghost small", id: "rel-retry", onclick: loadMoreRelationships }, "Try again")
        )
      );
    }
    sec.append(card);
  }
  if (rel.page && rel.page.pageTruncated && !d.nextCursor) {
    sec.append(h("p", { class: "hint" }, "More links were reported, but no next page cursor was returned."));
  }
  return sec;
}

function completenessSection(resp) {
  const c = resp.completeness || {};
  const sec = h("section", { class: "detail-section completeness-section" }, h("h3", {}, "Completeness"));
  const dl = h("dl", { class: "kv" });
  const add = (k, v) => {
    if (v == null || v === "") return;
    dl.append(h("div", {}, h("dt", {}, k), h("dd", {}, v)));
  };
  add("Scope", c.scope ? String(c.scope) : null);
  add(
    "Direct links complete",
    c.relationshipsComplete === true
      ? "yes — for this snapshot"
      : c.relationshipsComplete === false
        ? "no — integrity problems reported"
        : null
  );
  add(
    "Page truncated",
    c.pageTruncated === true ? "yes — more links follow the cursor" : c.pageTruncated === false ? "no" : null
  );
  if (Array.isArray(c.coverage) && c.coverage.length) {
    const ul = h("ul", { class: "plain-list" });
    for (const cov of c.coverage) {
      const bits = [];
      if (cov.indexStatus) bits.push(`index ${cov.indexStatus}`);
      if (cov.exhaustive != null) bits.push(cov.exhaustive ? "exhaustive" : "not exhaustive");
      if (cov.sampled != null || cov.catalogTotal != null) {
        bits.push(`${fmtNumberOr(cov.sampled, "?")} of ${fmtNumberOr(cov.catalogTotal, "?")} records`);
      }
      const g = Array.isArray(cov.gaps) ? cov.gaps : [];
      if (g.length) bits.push(`gaps: ${g.map(formatGap).join("; ")}`);
      ul.append(h("li", {}, `${cov.source || "source"} — ${bits.join(" · ") || "no detail"}`));
    }
    add("Coverage", ul);
  } else if (Array.isArray(c.coverage)) {
    add("Coverage", "No source coverage entries reported.");
  }
  if (c.integrity && Array.isArray(c.integrity.problems) && c.integrity.problems.length) {
    add("Integrity", h("ul", { class: "plain-list" }, ...c.integrity.problems.map((p) => h("li", {}, formatText(p)))));
  }
  sec.append(dl);
  if (c.caveat) sec.append(h("p", { class: "caveat" }, String(c.caveat)));
  const snap = resp.snapshot && typeof resp.snapshot === "object" ? resp.snapshot : {};
  const sbits = [];
  if (snap.snapshotId) sbits.push(`snapshot ${snap.snapshotId}`);
  if (snap.indexVersion) sbits.push(`index ${snap.indexVersion}`);
  if (snap.generatedAt) sbits.push(`built ${fmtWhen(snap.generatedAt)}`);
  if (snap.ontologyVersion) sbits.push(`ontology ${snap.ontologyVersion}`);
  if (snap.overlay && snap.overlay.expiresAt) sbits.push(`live overlay expires ${fmtWhen(snap.overlay.expiresAt)}`);
  if (snap.handle) sbits.push(`handle ${snap.handle}`);
  sec.append(h("p", { class: "hint snap-line" }, sbits.join(" · ")));
  if (snap.handle) sec.append(h("div", { class: "receipt-actions" }, copyBtn(String(snap.handle), "Copy snapshot handle", "Snapshot handle copied")));
  return sec;
}

async function openNode(nodeId, opts = {}) {
  if (!nodeId) return;
  if (nodes.stale) {
    toast("Snapshot expired — rerun the search first.");
    return;
  }
  const handle = (nodes.snapshot && nodes.snapshot.handle) || nodes.handle;
  if (!handle) {
    toast("Search for nodes first");
    return;
  }
  if (opts.fromLink && nodes.detail && nodes.detail.nodeId && !nodes.detail.loading) {
    nodes.history.push(nodes.detail.nodeId);
    if (nodes.history.length > 30) nodes.history.shift();
  } else if (!opts.back) {
    nodes.history = [];
  }
  const d = {
    nodeId,
    handle,
    loading: true,
    error: null,
    edges: [],
    nextCursor: null,
    response: null,
    paging: false,
    pagingError: null,
  };
  nodes.detail = d;
  renderNodeDetail();
  if (window.matchMedia && window.matchMedia("(max-width: 980px)").matches) {
    const host = $("node-detail");
    if (host && host.scrollIntoView) {
      try {
        host.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
      } catch {
        /* ignore */
      }
    }
  }
  await loadNodePage(nodeId, handle, null, { initial: true });
}

async function loadNodePage(nodeId, handle, cursor, opts = {}) {
  const d = nodes.detail;
  if (!d || d.nodeId !== nodeId) return;
  if (opts.initial) {
    d.loading = true;
    d.error = null;
  } else {
    d.paging = true;
    d.pagingError = null;
  }
  renderNodeDetail();
  try {
    const payload = { nodeId, snapshot: handle };
    if (cursor) payload.cursor = cursor;
    const { res, body } = await postJson("/dcp/get_node", payload);
    if (nodes.detail !== d) return;
    if (!res.ok) {
      const b = body && typeof body === "object" ? body : {};
      const problem = {
        status: res.status,
        body: b,
        code: b.code || null,
        title: b.title || "Could not load node",
        detail: b.detail || "The node detail request could not be completed.",
      };
      if (res.status === 409 || problem.code === "snapshot-expired") {
        problem.expired = true;
        d.loading = false;
        d.paging = false;
        d.error = problem;
        markStale();
        renderNodeDetail();
        return;
      }
      if (opts.initial) {
        d.loading = false;
        d.error = problem;
        renderNodeDetail();
        announce("node-live", `Node detail failed: ${problem.title}.`);
      } else {
        d.paging = false;
        d.pagingError = problem;
        renderNodeDetail();
        const retry = $("rel-retry");
        if (retry) retry.focus();
        announce("node-live", `Loading more links failed: ${problem.title}.`);
      }
      return;
    }
    if (!body || !body.node || !body.relationships) {
      const problem = { title: "Unexpected response", detail: "The node detail returned an unrecognised shape." };
      if (opts.initial) {
        d.loading = false;
        d.error = problem;
      } else {
        d.paging = false;
        d.pagingError = problem;
      }
      renderNodeDetail();
      return;
    }
    const edges = Array.isArray(body.relationships.edges) ? body.relationships.edges : [];
    if (opts.initial) {
      d.response = body;
      d.edges = edges.slice();
      d.handle = (body.snapshot && body.snapshot.handle) || handle;
      d.nextCursor = (body.relationships.page && body.relationships.page.nextCursor) || null;
      nodes.snapshot = body.snapshot || nodes.snapshot;
    } else {
      const seen = new Set(d.edges.map((e) => e.edgeId || `${e.type}|${e.from && e.from.nodeId}|${e.to && e.to.nodeId}`));
      for (const e of edges) {
        const key = e.edgeId || `${e.type}|${e.from && e.from.nodeId}|${e.to && e.to.nodeId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        d.edges.push(e);
      }
      if (d.response) {
        d.response.relationships.page = body.relationships.page || d.response.relationships.page;
        d.response.relationships.counts = body.relationships.counts || d.response.relationships.counts;
        if (Array.isArray(body.relationships.unresolved)) d.response.relationships.unresolved = body.relationships.unresolved;
        if (body.snapshot) d.response.snapshot = body.snapshot;
        if (body.completeness) d.response.completeness = body.completeness;
      }
      d.nextCursor = (body.relationships.page && body.relationships.page.nextCursor) || null;
      if (body.snapshot) nodes.snapshot = body.snapshot;
    }
    d.loading = false;
    d.paging = false;
    d.pagingError = null;
    d.error = null;
    renderNodeDetail();
    if (opts.initial) {
      announce("node-live", `Node detail loaded: ${(body.node && (body.node.label || body.node.nodeId)) || nodeId}.`);
    }
    if (!opts.initial) {
      const more = $("rel-more");
      if (more) more.focus();
      else {
        const host = $("node-detail");
        if (host) {
          host.tabIndex = -1;
          host.focus({ preventScroll: true });
        }
      }
    }
  } catch {
    if (nodes.detail !== d) return;
    const problem = { title: "Network error", detail: "The node detail request did not complete." };
    if (opts.initial) {
      d.loading = false;
      d.error = problem;
    } else {
      d.paging = false;
      d.pagingError = problem;
    }
    renderNodeDetail();
    const retry = $("rel-retry");
    if (retry) retry.focus();
    announce("node-live", opts.initial ? "Node detail failed: network error." : "Loading more links failed: network error.");
  }
}

function loadMoreRelationships() {
  const d = nodes.detail;
  if (!d || !d.nextCursor || d.paging || !d.nodeId) return;
  loadNodePage(d.nodeId, d.handle, d.nextCursor, { initial: false });
}

function markStale() {
  nodes.stale = true;
  for (const btn of document.querySelectorAll(".node-hit-btn")) btn.disabled = true;
  updateNodeMore();
  setNodeStatus(staleCard());
  announce("node-live", "Snapshot expired. Rerun the search to inspect nodes again.");
  const d = nodes.detail;
  if (d && !(d.error && d.error.expired)) {
    d.error = {
      status: 409,
      code: "snapshot-expired",
      title: "Snapshot expired",
      detail: "The snapshot or live metadata overlay used for this view is no longer available. Rerun the search to inspect nodes again.",
      expired: true,
    };
    d.loading = false;
    d.paging = false;
    renderNodeDetail();
  }
}

// ---------------------------------------------------------------------------
// Coverage manifest
// ---------------------------------------------------------------------------

function manifestSources(m) {
  if (!m || typeof m !== "object") return [];
  const src = m.sources;
  if (Array.isArray(src)) return src;
  if (src && typeof src === "object") {
    return Object.entries(src).map(([id, v]) =>
      v && typeof v === "object" ? { id, ...v } : { id, status: String(v) }
    );
  }
  return [];
}

function isOlderThan(iso, days) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t) || !Number.isFinite(Number(days))) return false;
  return Date.now() - t > Number(days) * 86400000;
}

function manifestSourceItem(s) {
  const name = s.title || s.name || s.id || s.source || "source";
  const status = s.status || s.indexStatus || "unknown";
  const li = h("li", { class: "cov-row" });
  li.append(
    h(
      "div",
      { class: "cov-head" },
      h("strong", {}, String(name)),
      h("span", { class: `status-word status-${safeToken(status) || "unknown"}` }, formatText(status))
    )
  );
  const bits = [];
  const sampled = s.sampled != null ? s.sampled : s.records;
  if (sampled != null && s.catalogTotal != null) bits.push(`${fmtNumber(sampled)} of ${fmtNumber(s.catalogTotal)} records`);
  else if (sampled != null) bits.push(`${fmtNumber(sampled)} records`);
  else if (s.catalogTotal != null) bits.push(`catalog total ${fmtNumber(s.catalogTotal)}`);
  if (s.exhaustive != null) bits.push(s.exhaustive ? "exhaustive" : "not exhaustive");
  if (Number.isSafeInteger(s.duplicates?.recordsMerged) && s.duplicates.recordsMerged > 0) {
    const { groups, recordsMerged } = s.duplicates;
    bits.push(`${fmtNumber(recordsMerged)} duplicate record${recordsMerged === 1 ? "" : "s"} merged` +
      (Number.isSafeInteger(groups) ? ` in ${fmtNumber(groups)} group${groups === 1 ? "" : "s"}` : ""));
  }
  if (s.stalenessDays != null) bits.push(`freshness window ${s.stalenessDays} days`);
  if (s.harvestedAt) {
    bits.push(`harvested ${fmtWhen(s.harvestedAt)}`);
    const stale = s.stale === true || (s.stalenessDays != null && isOlderThan(s.harvestedAt, s.stalenessDays));
    if (stale) bits.push("stale");
  } else if (s.stale === true) {
    bits.push("stale");
  }
  if (s.lastAttemptAt) bits.push(`last attempt ${fmtWhen(s.lastAttemptAt)}`);
  if (bits.length) li.append(h("p", { class: "cov-meta" }, bits.join(" · ")));
  const gaps = [];
  if (Array.isArray(s.gaps)) gaps.push(...s.gaps);
  if (Array.isArray(s.failures)) gaps.push(...s.failures);
  if (s.error) gaps.push(s.error);
  if (s.gap) gaps.push(s.gap);
  if (gaps.length) li.append(h("p", { class: "src-gap" }, `Gaps: ${gaps.map(formatGap).join("; ")}`));
  const strata = Array.isArray(s.strata) ? s.strata : null;
  if (strata && strata.length) {
    const ul = h("ul", { class: "plain-list tiny-list" });
    for (const st of strata) {
      if (!st || typeof st !== "object") continue;
      ul.append(
        h(
          "li",
          {},
          `${formatText(st.facet ?? "stratum")}: ${formatText(st.value)} — ${fmtNumberOr(st.sampled, "?")} of ${fmtNumberOr(st.available, "?")} sampled`
        )
      );
    }
    li.append(h("details", { class: "mini" }, h("summary", {}, `Strata (${strata.length})`), ul));
  }
  return li;
}

function renderCoverage() {
  const host = $("coverage-body");
  if (!host) return;
  host.replaceChildren();
  if (nodes.manifestLoading) {
    host.append(h("p", { class: "hint" }, "Loading coverage…"));
    return;
  }
  if (nodes.manifestError) {
    host.append(
      h("p", { class: "hint" }, nodes.manifestError),
      h("div", { class: "receipt-actions" }, h("button", { type: "button", class: "btn ghost small", onclick: () => loadManifest(true) }, "Try again"))
    );
    return;
  }
  const m = nodes.manifest;
  if (!m || typeof m !== "object") {
    host.append(h("p", { class: "hint" }, "No coverage details have loaded yet."));
    return;
  }
  const meta = [];
  if (m.indexVersion) meta.push(`index ${m.indexVersion}`);
  if (m.generatedAt) meta.push(`built ${fmtWhen(m.generatedAt)}`);
  if (m.totalRecords != null) meta.push(`${fmtNumber(m.totalRecords)} records`);
  if (meta.length) host.append(h("p", { class: "hint" }, meta.join(" · ")));
  const srcs = manifestSources(m);
  if (srcs.length) {
    const ul = h("ul", { class: "cov-list" });
    for (const s of srcs) ul.append(manifestSourceItem(s));
    host.append(ul);
  }
  const gaps = [];
  for (const key of ["gaps", "failures", "coverageGaps"]) {
    if (Array.isArray(m[key])) gaps.push(...m[key]);
  }
  if (!srcs.length && !gaps.length) host.append(h("p", { class: "hint" }, "No coverage details were reported by the manifest."));
  if (gaps.length) {
    host.append(
      h(
        "div",
        { class: "cov-gaps" },
        h("strong", {}, "Gaps and failures"),
        h("ul", { class: "plain-list" }, ...gaps.map((g) => h("li", {}, formatGap(g))))
      )
    );
  }
  host.append(
    h(
      "p",
      { class: "caveat" },
      "The index is a bounded, stratified sample per portal — not a complete mirror. Coverage, failures and staleness are shown as the harvester reports them."
    )
  );
}

async function loadManifest(force = false) {
  if (!force && (nodes.manifestAttempted || nodes.manifestLoading)) return;
  nodes.manifestAttempted = true;
  nodes.manifestLoading = true;
  nodes.manifestError = null;
  renderCoverage();
  try {
    const res = await fetch("/dcp/questions/manifest", { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    nodes.manifest = body && typeof body === "object" ? body : null;
    nodes.manifestError = null;
  } catch {
    nodes.manifest = null;
    nodes.manifestError = "Coverage details are unavailable right now.";
  } finally {
    nodes.manifestLoading = false;
    renderCoverage();
  }
}

// ---------------------------------------------------------------------------
// View routing and wiring
// ---------------------------------------------------------------------------

const VIEW_IDS = { overview: "view-overview", ask: "view-ask", discover: "view-discover", explore: "view-explore" };
let currentView = "overview";

function hasDatasetHash() {
  try {
    return Boolean(new URLSearchParams(location.hash.replace(/^#/, "")).get("d"));
  } catch {
    return /^#.*(^|&)d=/.test(location.hash);
  }
}

function showView(name, opts = {}) {
  if (!VIEW_IDS[name]) return;
  currentView = name;
  for (const [key, id] of Object.entries(VIEW_IDS)) {
    const view = $(id);
    if (view) view.hidden = key !== name;
  }
  document.body.dataset.view = name;
  document.querySelectorAll(".navmode").forEach((btn) => {
    if (btn.dataset.view === name) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  if (name !== "explore" && !opts.preserveHash && hasDatasetHash()) {
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {
      /* ignore */
    }
  }
  if (name === "explore") {
    window.dispatchEvent(new CustomEvent("dcp:view-explore"));
  }
  if (name === "discover") loadManifest();
}

function bindAsk() {
  const form = $("ask-form");
  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("ask-input");
      if (!input) return;
      const text = input.value.trim();
      if (!text) {
        toast("Type a question first");
        input.focus();
        return;
      }
      if (submitQuestion(text)) input.value = "";
    });
  }
  const examples = $("ask-examples");
  if (examples) {
    examples.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target.closest(".example-btn") : null;
      if (!target || ask.pending) return;
      const q = target.dataset.example || target.textContent || "";
      if (submitQuestion(q)) {
        const input = $("ask-input");
        if (input) input.value = "";
      }
    });
  }
  const so = $("start-over");
  if (so) so.addEventListener("click", startOver);
}

function bindDiscover() {
  const form = $("node-search-form");
  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("node-query");
      if (!input) return;
      const query = input.value.trim();
      if (!query) {
        toast("Type something to search for");
        input.focus();
        return;
      }
      if (nodes.searching) return;
      const filters = currentNodeFilters();
      const limit = Math.max(1, Math.min(50, Number($("node-limit") && $("node-limit").value) || 10));
      const body = { query, limit };
      if (filters) body.filters = filters;
      runNodeSearch(body, { append: false });
    });
  }
  const more = $("node-more-btn");
  if (more) {
    more.addEventListener("click", () => {
      if (!nodes.nextCursor || nodes.searching || nodes.stale || !nodes.lastSearch) return;
      const body = { query: nodes.lastSearch.query, limit: nodes.lastSearch.limit };
      if (nodes.lastSearch.filters) body.filters = nodes.lastSearch.filters;
      body.cursor = nodes.nextCursor;
      runNodeSearch(body, { append: true });
    });
  }
  const cov = $("coverage-block");
  if (cov) {
    cov.addEventListener("toggle", () => {
      if (cov.open && !nodes.manifestAttempted) loadManifest();
    });
  }
}

function bindNav() {
  document.querySelectorAll(".navmode").forEach((btn) => {
    btn.addEventListener("click", () => showView(btn.dataset.view));
  });
  document.addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target.closest("[data-goto]") : null;
    if (target) showView(target.dataset.goto);
  });
}

function initQuestions() {
  bindAsk();
  bindDiscover();
  bindNav();
  window.addEventListener("dcp:dataset-selected", () => {
    if (currentView !== "explore") showView("explore", { preserveHash: true });
  });
  window.addEventListener("hashchange", () => {
    if (hasDatasetHash() && currentView !== "explore") showView("explore");
  });
  if (hasDatasetHash()) showView("explore");
  else showView("overview");
}

initQuestions();
