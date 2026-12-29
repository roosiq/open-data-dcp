// Front end for the Open Data DCP demo. Vanilla ES module, no build step.
// It reads DCAT 3 JSON-LD from the Worker and posts DCP queries to /dcp/query.

const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const OP_LABELS = {
  eq: "= equals",
  ne: "≠ not equal",
  in: "in (comma list)",
  contains: "contains",
  gte: "≥ at least",
  lte: "≤ at most",
  gt: "> greater than",
  lt: "< less than",
  range: "between (min, max)",
  isNull: "is null",
};
const OP_PLACEHOLDER = {
  eq: "e.g. wd:Q183",
  ne: "value",
  in: "USA, DEU, JPN",
  contains: "open data",
  gte: "2010",
  lte: "2023",
  gt: "0",
  lt: "100",
  range: "2010, 2023",
  isNull: "true",
};

const EXAMPLES = {
  "worldbank:NY.GDP.PCAP.CD#gdp_per_capita": {
    select: ["country", "country_name", "year", "value"],
    filters: [
      { field: "country", op: "in", value: "USA, DEU, JPN" },
      { field: "year", op: "range", value: "2010, 2023" },
    ],
    limit: 100,
  },
  "worldbank:SP.POP.TOTL#population": {
    select: ["country", "country_name", "year", "value"],
    filters: [
      { field: "country", op: "in", value: "USA, IND, CHN" },
      { field: "year", op: "range", value: "2015, 2024" },
    ],
    limit: 100,
  },
  "eurostat:demo_gind#population": {
    select: ["geo", "geo_name", "year", "value"],
    filters: [
      { field: "geo", op: "in", value: "DE, FR, IT" },
      { field: "year", op: "range", value: "2015, 2024" },
    ],
    limit: 100,
  },
  "openalex:works#works": {
    select: ["id", "title", "year", "citations", "is_oa"],
    filters: [
      { field: "title", op: "contains", value: "open data" },
      { field: "year", op: "range", value: "2020, 2023" },
    ],
    limit: 25,
  },
  "datacite:dois#datasets": {
    select: ["doi", "title", "year", "publisher", "resource_type", "rights"],
    filters: [
      { field: "title", op: "contains", value: "open data" },
      { field: "year", op: "range", value: "2020, 2023" },
    ],
    limit: 25,
  },
  "usgov:catalog#datasets": {
    select: ["slug", "title", "publisher", "theme", "licence", "modified"],
    filters: [{ field: "title", op: "contains", value: "water" }],
    limit: 10,
  },
  "usgov:federal-register#documents": {
    select: ["document_number", "title", "type", "publication_date", "agency"],
    filters: [
      { field: "title", op: "contains", value: "water" },
      { field: "year", op: "range", value: "2024, 2026" },
    ],
    limit: 10,
  },
  "europa:catalog#datasets": {
    select: ["id", "title", "publisher", "catalog", "country", "licence"],
    filters: [{ field: "title", op: "contains", value: "water" }],
    limit: 10,
  },
  "canada:catalog#datasets": {
    select: ["slug", "title", "org", "resources", "licence", "modified"],
    filters: [{ field: "title", op: "contains", value: "water" }],
    limit: 10,
  },
  "statcan:cubes#tables": {
    select: ["product_id", "cansim_id", "title", "frequency_code", "released", "landing"],
    filters: [{ field: "title", op: "contains", value: "population" }],
    limit: 10,
  },
  "wikidata:triples#triples": {
    select: ["subject", "predicate", "object"],
    filters: [
      { field: "subject", op: "eq", value: "wd:Q183" },
      { field: "predicate", op: "eq", value: "wdt:P36" },
    ],
    limit: 20,
  },
};

const SQL_EXAMPLES = {
  "worldbank:NY.GDP.PCAP.CD#gdp_per_capita":
    "SELECT country, country_name, year, value\nFROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita\nWHERE country IN ('USA', 'DEU', 'JPN') AND year BETWEEN 2010 AND 2023\nORDER BY country, year\nLIMIT 20",
  "worldbank:SP.POP.TOTL#population":
    "SELECT country, country_name, year, value\nFROM worldbank:SP.POP.TOTL#population\nWHERE country IN ('USA', 'IND', 'CHN') AND year BETWEEN 2015 AND 2024\nORDER BY country, year\nLIMIT 20",
  "eurostat:demo_gind#population":
    "SELECT geo, geo_name, year, value\nFROM eurostat:demo_gind#population\nWHERE geo IN ('DE', 'FR', 'IT') AND year BETWEEN 2015 AND 2024\nORDER BY geo, year\nLIMIT 20",
  "openalex:works#works":
    "SELECT id, title, year, citations, is_oa\nFROM openalex:works#works\nWHERE title LIKE '%open data%' AND year BETWEEN 2020 AND 2023\nORDER BY citations DESC\nLIMIT 10",
  "datacite:dois#datasets":
    "SELECT doi, title, year, publisher, resource_type, rights\nFROM datacite:dois#datasets\nWHERE title LIKE '%open data%' AND year BETWEEN 2020 AND 2023\nORDER BY year DESC\nLIMIT 10",
  "usgov:catalog#datasets":
    "SELECT slug, title, publisher, theme, licence, modified\nFROM usgov:catalog#datasets\nWHERE title LIKE '%water%'\nLIMIT 10",
  "usgov:federal-register#documents":
    "SELECT document_number, title, type, publication_date, agency\nFROM usgov:federal-register#documents\nWHERE title LIKE '%water%' AND year BETWEEN 2024 AND 2026\nORDER BY publication_date DESC\nLIMIT 10",
  "europa:catalog#datasets":
    "SELECT id, title, publisher, catalog, country, licence\nFROM europa:catalog#datasets\nWHERE title LIKE '%water%'\nLIMIT 10",
  "canada:catalog#datasets":
    "SELECT slug, title, org, resources, licence\nFROM canada:catalog#datasets\nWHERE title LIKE '%water%'\nLIMIT 10",
  "statcan:cubes#tables":
    "SELECT product_id, cansim_id, title, frequency_code, released\nFROM statcan:cubes#tables\nWHERE title LIKE '%population%'\nORDER BY released DESC\nLIMIT 10",
  "wikidata:triples#triples":
    "SELECT subject, predicate, object\nFROM wikidata:triples#triples\nWHERE subject = 'wd:Q183' AND predicate = 'wdt:P36'\nLIMIT 20",
};

const state = {
  all: [],
  list: [],
  verified: [],
  verifiedCount: 0,
  selected: null,
  detail: null,
  view: null,
  viewName: null,
  columns: [],
  schema: null,
  builder: { select: new Set(), filters: [], limit: 100 },
  lastRequest: null,
  tab: "query",
};

let searchTimer = null;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

async function api(path, opts) {
  const res = await fetch(path, opts);
  const ct = res.headers.get("content-type") || "";
  let body;
  if (ct.includes("json")) body = await res.json().catch(() => null);
  else body = await res.text().catch(() => "");
  return { res, body };
}

let toastEl = null;
function toast(msg) {
  if (!toastEl) {
    toastEl = h("div", { class: "toast", role: "status", "aria-live": "polite" });
    document.body.append(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastEl._t);
  toastEl._t = setTimeout(() => toastEl.classList.remove("show"), 2200);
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

function csvEscape(v) {
  if (v == null) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function downloadCsv(body) {
  const cols = body.columns || [];
  const lines = [cols.map((c) => csvEscape(c.name)).join(",")];
  for (const r of body.rows || []) lines.push(r.map(csvEscape).join(","));
  const blob = new Blob([lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: (body.receipt?.dataset || "data").replace(/[^A-Za-z0-9._-]+/g, "-") + ".csv" });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------------------------------------------------------------------------
// Dataset list
// ---------------------------------------------------------------------------

function renderList() {
  const ul = $("dataset-list");
  ul.replaceChildren();
  for (const ds of state.list) {
    const btn = h(
      "button",
      {
        type: "button",
        class: "ds-item" + (state.selected === ds.id ? " active" : ""),
        "aria-current": state.selected === ds.id ? "true" : null,
        onclick: () => selectDataset(ds.id, null),
      },
      h(
        "span",
        { class: "ds-item-top" },
        h("strong", {}, ds.title),
        ds.verified ? h("span", { class: "badge" }, "verified") : null,
        ds.status === "excluded" ? h("span", { class: "badge bad" }, "excluded") : null
      ),
      h("span", { class: "ds-item-sub" }, ds.publisher || "—"),
      h(
        "span",
        { class: "ds-item-badges" },
        h("span", { class: "badge licence" }, ds.licence?.id || "licence"),
        ...(ds.views || []).map((v) => h("span", { class: "badge shape" }, v.shape)),
        ds.hasBulk ? h("span", { class: "badge" }, "bulk") : null
      )
    );
    ul.append(h("li", {}, btn));
  }
  const q = $("search").value.trim();
  if (!q && state.list.length) {
    const verified = state.list.filter((d) => d.verified).length;
    const core = state.list.length - verified;
    $("list-meta").textContent = verified
      ? `${core} registered source${core === 1 ? "" : "s"} · ${verified} verified connector${verified === 1 ? "" : "s"}`
      : `${state.list.length} data source${state.list.length === 1 ? "" : "s"}`;
  } else {
    $("list-meta").textContent = state.list.length
      ? `${state.list.length} data source${state.list.length === 1 ? "" : "s"}`
      : "No data sources match";
  }
}

async function onSearchInput() {
  const q = $("search").value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    if (!q) {
      state.list = state.all;
      renderList();
      return;
    }
    const { res, body } = await api("/dcp/search?q=" + encodeURIComponent(q));
    if (res.ok && body && Array.isArray(body.results)) {
      const needle = q.toLowerCase();
      const verified = state.verified.filter((ds) =>
        [ds.title, ds.publisher, ds.datasetTitle, ds.source, ds.licenceId]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(needle))
      );
      state.list = [...body.results, ...verified];
      renderList();
    }
  }, 160);
}

// ---------------------------------------------------------------------------
// Dataset panel
// ---------------------------------------------------------------------------

function setTab(tab) {
  state.tab = tab;
  const map = { preview: "tab-preview", query: "tab-query", sql: "tab-sql", open: "tab-open", json: "tab-json" };
  for (const [name, panelId] of Object.entries(map)) {
    const btn = $("tab-btn-" + name);
    const panel = $(panelId);
    if (btn) btn.setAttribute("aria-selected", String(name === tab));
    if (panel) panel.hidden = name !== tab;
  }
}

function updateHash() {
  if (!state.selected) return;
  const p = new URLSearchParams();
  p.set("d", state.selected);
  if (state.viewName) p.set("v", state.viewName);
  history.replaceState(null, "", "#" + p.toString());
}

function licenceNode(ds) {
  const lic = ds.licence || {};
  return h(
    "span",
    {},
    h("code", {}, lic.id || "licence"),
    " ",
    lic.url ? h("a", { href: lic.url, target: "_blank", rel: "noopener noreferrer" }, "terms") : null
  );
}

function renderHeader() {
  const d = state.detail;
  const ds = state.all.find((x) => x.id === state.selected) || {};
  $("ds-eyebrow").textContent = ds.verified
    ? `Verified connector${ds.source ? " · " + ds.source : ""}`
    : d["dct:identifier"] || state.selected;
  $("ds-title").textContent = d["dct:title"] || "";
  $("ds-desc").textContent = d["dct:description"] || "";

  const badges = $("ds-badges");
  badges.replaceChildren();
  badges.append(h("span", { class: "badge licence" }, ds.licence?.id || "licence"));
  for (const v of ds.views || []) badges.append(h("span", { class: "badge shape" }, v.shape));
  if (ds.hasBulk) badges.append(h("span", { class: "badge" }, "bulk"));
  if (ds.status === "excluded") badges.append(h("span", { class: "badge bad" }, "excluded"));

  const meta = $("ds-meta");
  meta.replaceChildren();
  const item = (label, value) => meta.append(h("div", {}, h("dt", {}, label), h("dd", {}, value)));
  const pub = d["dct:publisher"];
  item("Publisher", typeof pub === "object" && pub ? pub["foaf:name"] || pub["@id"] || "—" : pub || "—");
  item("Licence", licenceNode(ds));
  item("Version", d["dcat:version"] || "—");
  item("Modified", d["dct:modified"] || "—");
  const temp = d["dct:temporal"];
  item(
    "Temporal",
    temp
      ? `${temp["dcat:startDate"] || "?"} → ${temp["dcat:endDate"] || "?"}${d["dcat:temporalResolution"] ? " · " + d["dcat:temporalResolution"] : ""}`
      : "—"
  );
  item(
    "Landing page",
    d["dcat:landingPage"]
      ? h("a", { href: d["dcat:landingPage"], target: "_blank", rel: "noopener noreferrer" }, d["dcat:landingPage"])
      : "—"
  );
}

function renderExcluded(ds) {
  const note = $("excluded-note");
  note.replaceChildren(
    h("strong", {}, "Excluded: free to read is not open"),
    h("span", {}, ds.excludedReason || "This source does not pass the open-licence test."),
    h(
      "div",
      { class: "receipt-actions" },
      h(
        "button",
        { type: "button", class: "btn", onclick: () => runExcludedDemo(ds) },
        "Show the refusal"
      ),
      h(
        "a",
        { href: ds.licence?.url || "#", target: "_blank", rel: "noopener noreferrer" },
        "Licence terms"
      )
    )
  );
}

async function runExcludedDemo(ds) {
  state.lastRequest = { view: `${ds.id}#refusal-demo`, limit: 1 };
  const { res, body } = await api("/dcp/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state.lastRequest),
  });
  setTab("query");
  $("result-block").hidden = false;
  renderResult(res, body, null);
}

async function selectDataset(id, viewName) {
  const { res, body } = await api("/dcp/datasets/" + encodeURIComponent(id));
  if (!res.ok) {
    toast("Could not load that dataset");
    return;
  }
  state.selected = id;
  state.detail = body;
  const ds = state.all.find((x) => x.id === id) || {};
  $("explore-intro").hidden = true;
  $("panel").hidden = false;
  window.dispatchEvent(new CustomEvent("dcp:dataset-selected"));
  renderList();
  renderHeader();
  $("jsonld").textContent = JSON.stringify(body, null, 2);

  const dists = body["dcat:distribution"] || [];
  const views = dists.filter((d) => d["dcp:shape"]);
  const bulks = dists.filter((d) => d["dcat:downloadURL"]);

  $("excluded-note").hidden = ds.status !== "excluded";
  if (ds.status === "excluded") renderExcluded(ds);
  else $("excluded-note").replaceChildren();

  $("view-block").hidden = views.length === 0;
  $("bulk-block").hidden = bulks.length === 0;
  $("result-block").hidden = true;
  $("result").replaceChildren();
  $("result-meta").replaceChildren();
  if (bulks.length) renderBulk(bulks);

  if (views.length) {
    const chosen = views.find((v) => v["dct:title"] === viewName) || views[0];
    await setView(chosen, views);
  } else {
    state.view = null;
    state.viewName = null;
    state.columns = [];
    updateHash();
  }
  for (const t of ["preview", "sql"]) $("tab-btn-" + t).hidden = views.length === 0;
  setTab(views.length ? "preview" : "query");
}

function renderBulk(bulks) {
  const host = $("bulk-block");
  host.replaceChildren(h("h3", {}, "Bulk download"));
  host.append(
    h("p", { class: "hint" }, "This source has no query view — only a bulk distribution you can download directly.")
  );
  for (const b of bulks) {
    host.append(
      h(
        "div",
        { class: "bulk-item" },
        h(
          "div",
          {},
          h("strong", {}, b["dct:title"] || "Bulk file"),
          h("div", { class: "hint" }, `${b["dct:format"] || ""} · ${b["dcat:mediaType"] || ""}`)
        ),
        h(
          "a",
          { class: "btn", href: b["dcat:downloadURL"], target: "_blank", rel: "noopener noreferrer" },
          "Download"
        )
      )
    );
  }
}

function renderViewBar(views) {
  const bar = $("view-bar");
  bar.replaceChildren();
  if (views.length > 1) {
    for (const v of views) {
      bar.append(
        h(
          "button",
          {
            type: "button",
            class: "view-pill",
            "aria-pressed": v["dct:title"] === state.viewName ? "true" : "false",
            onclick: () => setView(v, views),
          },
          `${v["dct:title"]} · ${v["dcp:shape"]}`
        )
      );
    }
  } else if (views.length === 1) {
    const v = views[0];
    bar.append(
      h("span", {}, "View ", h("code", {}, v["dct:title"]), " ", h("span", { class: "badge shape" }, v["dcp:shape"]))
    );
  }
}

async function setView(viewDist, views) {
  state.view = viewDist;
  state.viewName = viewDist["dct:title"];
  renderViewBar(views);

  const { res, body } = await api(viewDist["dcp:schema"]);
  state.columns = res.ok && body && Array.isArray(body.fields) ? body.fields : [];
  state.schema = res.ok ? body : null;

  const ref = `${state.selected}#${state.viewName}`;
  const ex = EXAMPLES[ref];
  const maxPage = Number(viewDist["dcp:maxPageSize"]) || 500;
  if (ex) {
    state.builder = { select: new Set(ex.select), filters: ex.filters.map((f) => ({ ...f })), limit: ex.limit };
  } else {
    state.builder = { select: new Set(state.columns.map((c) => c.name)), filters: [], limit: Math.min(100, maxPage) };
  }

  $("shape-hint").textContent = `shape: ${viewDist["dcp:shape"]} · max ${maxPage} rows per page`;
  $("limit").max = String(maxPage);
  $("limit").value = String(state.builder.limit);
  $("result-block").hidden = true;
  $("result").replaceChildren();
  $("result-meta").replaceChildren();
  renderColumns();
  renderFilters();
  updateRequestJSON();
  updateHash();

  $("sql-input").value = sqlExampleFor(`${state.selected}#${state.viewName}`, state.viewName);
  $("sql-translated").textContent = "";
  $("sql-result-block").hidden = true;
  $("sql-result").replaceChildren();
  $("sql-result-meta").replaceChildren();
  loadPreview();
}

function allowedOps(col) {
  const ops = [...(col.filters || [])];
  if (ops.includes("gte") && ops.includes("lte") && !ops.includes("range")) ops.push("range");
  return ops;
}

function renderColumns() {
  const box = $("columns");
  box.replaceChildren();
  for (const c of state.columns) {
    const cb = h("input", {
      type: "checkbox",
      checked: state.builder.select.has(c.name) ? true : null,
      onchange: (e) => {
        if (e.target.checked) state.builder.select.add(c.name);
        else state.builder.select.delete(c.name);
        updateRequestJSON();
      },
    });
    const meta = h("span", { class: "col-meta" }, h("span", { class: "badge" }, c.type));
    if (c.role) meta.append(h("span", { class: "badge" }, c.role));
    if (c.unit) meta.append(h("span", { class: "badge" }, c.unit));
    if (c.filters && c.filters.length) meta.append(h("span", { class: "hint" }, c.filters.join(" · ")));
    box.append(
      h(
        "label",
        { class: "col", title: c.description || "" },
        cb,
        h("span", { class: "col-body" }, h("span", { class: "col-name" }, c.name), meta)
      )
    );
  }
}

function filterableColumns() {
  return state.columns.filter((c) => (c.filters || []).length);
}

function renderFilters() {
  const box = $("filters");
  box.replaceChildren();
  if (!state.builder.filters.length) {
    box.append(h("p", { class: "hint" }, "No filters — the whole view, up to the row limit."));
    return;
  }
  state.builder.filters.forEach((f, idx) => {
    const cols = filterableColumns();
    if (!cols.length) return;
    if (!cols.some((c) => c.name === f.field)) {
      f.field = cols[0].name;
      f.op = allowedOps(cols[0])[0];
    }
    const col = cols.find((c) => c.name === f.field);
    const ops = allowedOps(col);
    if (!ops.includes(f.op)) f.op = ops[0];

    const fieldSel = h(
      "select",
      {
        "aria-label": "Filter field",
        onchange: (e) => {
          f.field = e.target.value;
          const nc = cols.find((c) => c.name === f.field);
          const no = allowedOps(nc);
          if (!no.includes(f.op)) f.op = no[0];
          renderFilters();
          updateRequestJSON();
        },
      },
      ...cols.map((c) => h("option", { value: c.name, selected: c.name === f.field ? true : null }, c.name))
    );
    const opSel = h(
      "select",
      {
        "aria-label": "Filter operator",
        onchange: (e) => {
          f.op = e.target.value;
          renderFilters();
          updateRequestJSON();
        },
      },
      ...ops.map((op) => h("option", { value: op, selected: op === f.op ? true : null }, OP_LABELS[op] || op))
    );
    const input = h("input", {
      type: "text",
      "aria-label": "Filter value",
      placeholder: OP_PLACEHOLDER[f.op] || "value",
      value: f.value || "",
      oninput: (e) => {
        f.value = e.target.value;
        updateRequestJSON();
      },
    });
    const remove = h(
      "button",
      {
        type: "button",
        class: "remove",
        "aria-label": `Remove filter on ${f.field}`,
        onclick: () => {
          state.builder.filters.splice(idx, 1);
          renderFilters();
          updateRequestJSON();
        },
      },
      "×"
    );
    box.append(h("div", { class: "filter-row" }, fieldSel, opSel, input, remove));
  });
}

function addFilter() {
  const cols = filterableColumns();
  if (!cols.length) {
    toast("This view has no filterable columns");
    return;
  }
  const col = cols[0];
  state.builder.filters.push({ field: col.name, op: allowedOps(col)[0], value: "" });
  renderFilters();
  updateRequestJSON();
}

function loadExample() {
  const ref = `${state.selected}#${state.viewName}`;
  const ex = EXAMPLES[ref];
  if (!ex) {
    toast("No example for this view — the defaults are already loaded");
    return;
  }
  const maxPage = Number(state.view?.["dcp:maxPageSize"]) || 500;
  state.builder = {
    select: new Set(ex.select),
    filters: ex.filters.map((f) => ({ ...f })),
    limit: Math.min(ex.limit, maxPage),
  };
  $("limit").value = String(state.builder.limit);
  renderColumns();
  renderFilters();
  updateRequestJSON();
  toast("Example loaded");
}

function buildQuery() {
  if (!state.view) return null;
  const select = state.columns.map((c) => c.name).filter((n) => state.builder.select.has(n));
  const filter = {};
  for (const f of state.builder.filters) {
    if (!f.field || f.value == null || String(f.value).trim() === "") continue;
    const col = state.columns.find((c) => c.name === f.field);
    if (!col) continue;
    let val;
    if (f.op === "in") val = String(f.value).split(",").map((s) => s.trim()).filter(Boolean);
    else if (f.op === "range") val = String(f.value).split(",").map((s) => s.trim());
    else if (f.op === "contains") val = String(f.value);
    else if (f.op === "isNull") val = String(f.value).trim().toLowerCase() !== "false";
    else if (col.type === "boolean") val = String(f.value).trim().toLowerCase() === "true";
    else if (col.type === "integer" || col.type === "number") {
      const n = Number(f.value);
      val = Number.isFinite(n) ? n : String(f.value).trim();
    } else val = String(f.value).trim();
    filter[f.field] = filter[f.field] || {};
    filter[f.field][f.op] = val;
  }
  const limit = Math.max(1, Math.min(Number($("limit").value) || 100, Number(state.view["dcp:maxPageSize"]) || 500));
  const q = { view: `${state.selected}#${state.viewName}`, select, filter, limit };
  if (!Object.keys(filter).length) delete q.filter;
  if ($("req-commercial").checked) q.licence = { requireCommercial: true };
  return q;
}

function updateRequestJSON() {
  const q = buildQuery();
  $("request-json").textContent = q ? JSON.stringify(q, null, 2) : "";
}

// ---------------------------------------------------------------------------
// Query, result and receipt
// ---------------------------------------------------------------------------

async function runQuery(query) {
  $("run").disabled = true;
  const t0 = performance.now();
  try {
    state.lastRequest = query;
    const { res, body } = await api("/dcp/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(query),
    });
    renderResult(res, body, Math.round(performance.now() - t0));
  } finally {
    $("run").disabled = false;
  }
}

function openUrlInTab(url) {
  $("open-url").value = url;
  setTab("open");
  runOpen();
}

function cell(v, colName) {
  if (v === null || v === undefined) return h("span", { class: "muted" }, "—");
  if (typeof v === "boolean") return String(v);
  if (typeof v === "object") {
    const s = JSON.stringify(v);
    return h("code", { title: s }, s.length > 120 ? s.slice(0, 117) + "…" : s);
  }
  const s = String(v);
  if (/^https?:\/\//.test(s) && s.length < 400) {
    const link = h("a", { href: s, target: "_blank", rel: "noopener noreferrer" }, s);
    const nonTabular = /\.(jpe?g|png|gif|webp|svg|pdf|zip|xlsx?|docx?|pptx?|html?|xml|kml|kmz)(\?|$)/i.test(s);
    const tabular = /\.(csv|tsv|json|geojson|ndjson)(\?|$)/i.test(s) || /\/download\//i.test(s);
    const urlCol = /(url|landing|access|download)/i.test(colName || "");
    const openable = s.startsWith("https://") && !nonTabular && (tabular || urlCol);
    if (!openable) return link;
    return h("span", { class: "url-cell" }, link, " ", h("button", { type: "button", class: "mini", title: "Fetch and read this URL as rows", onclick: () => openUrlInTab(s) }, "open rows"));
  }
  return s;
}

function fmtCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n == null ? "—" : n);
  try {
    return v.toLocaleString();
  } catch {
    return String(v);
  }
}

// Client-side paged table: every row is reachable (subject to fetch caps);
// nothing is silently clipped beyond a hard-coded prefix.
function resultTable(body) {
  const cols = body.columns || [];
  const rows = body.rows || [];
  const sizes = [50, 100, 250, 500];
  let pageSize = 100;
  let page = 0;

  const table = h("table");
  table.append(
    h("thead", {}, h("tr", {}, ...cols.map((c) => h("th", { scope: "col" }, c.name, h("span", { class: "th-type" }, c.type)))))
  );
  const tbody = h("tbody");
  table.append(tbody);
  const frag = document.createDocumentFragment();
  frag.append(h("div", { class: "table-wrap", role: "region", "aria-label": "Result rows", tabindex: "0" }, table));
  if (!rows.length) {
    frag.append(h("p", { class: "hint" }, "No rows."));
    return frag;
  }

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
    const end = Math.min(start + pageSize, rows.length);
    tbody.replaceChildren();
    for (let r = start; r < end; r++) {
      const row = rows[r] || [];
      const tr = h("tr");
      for (let i = 0; i < cols.length; i++) tr.append(h("td", {}, cell(row[i], cols[i] && cols[i].name)));
      tbody.append(tr);
    }
    info.textContent = `Rows ${fmtCount(start + 1)}–${fmtCount(end)} of ${fmtCount(rows.length)}`;
    prev.disabled = page === 0;
    next.disabled = page >= pageCount - 1;
    pageInput.value = String(page + 1);
    pageInput.max = String(pageCount);
    pageTotal.textContent = ` of ${fmtCount(pageCount)}`;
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
    page = Math.max(1, Math.min(pageCount, Math.floor(Number(pageInput.value) || 1))) - 1;
    draw();
  });
  sizeSel.addEventListener("change", () => {
    const firstRow = page * pageSize;
    pageSize = Number(sizeSel.value) || 100;
    page = Math.floor(firstRow / pageSize);
    draw();
  });
  draw();
  if (rows.length > pageSize) frag.append(pager);
  return frag;
}

function receiptBlock(body) {
  const r = body.receipt || {};
  const dl = h("dl", { class: "receipt-grid" });
  const item = (label, node) => dl.append(h("div", {}, h("dt", {}, label), h("dd", {}, node)));
  item("Dataset", r.dataset || "—");
  item("Publisher", r.publisher || "—");
  item("Fetched", r.fetchedAt || "—");
  item(
    "Licence",
    r.licence
      ? h(
          "span",
          {},
          h("code", {}, r.licence.id || ""),
          " ",
          r.licence.url
            ? h("a", { href: r.licence.url, target: "_blank", rel: "noopener noreferrer" }, "terms")
            : null
        )
      : "—"
  );
  item("Credit", r.credit || "—");
  item("Commercial use", r.licence ? (r.licence.commercial === true ? "allowed" : r.licence.commercial === false ? "not allowed" : "unknown") : "—");
  item("Share-alike", r.licence ? (r.licence.shareAlike === true ? "yes" : r.licence.shareAlike === false ? "no" : "unknown") : "—");
  item("Changes", r.changes && r.changes.length ? r.changes.join("; ") : "none");
  item("Cache", r.cache || "—");
  item(
    "Source request",
    h(
      "span",
      { class: "receipt-sources" },
      ...(r.sources || []).map((u) => h("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, u))
    )
  );
  item(
    "Canonical link",
    r.canonical ? h("a", { href: r.canonical, target: "_blank", rel: "noopener noreferrer" }, r.canonical) : "—"
  );
  const actions = h("div", { class: "receipt-actions" });
  if (r.canonical) {
    actions.append(
      h("button", { type: "button", class: "btn ghost", onclick: () => copyText(r.canonical, "Canonical link copied") }, "Copy canonical link")
    );
  }
  actions.append(h("button", { type: "button", class: "btn ghost", onclick: () => downloadCsv(body) }, "Download CSV"));
  return h("div", { class: "receipt" }, h("h4", {}, "Receipt"), dl, actions);
}

function problemCard(status, body) {
  const b = body && typeof body === "object" ? body : {};
  const card = h(
    "div",
    { class: "problem" },
    h(
      "div",
      { class: "problem-head" },
      h("strong", {}, b.title || "Request failed"),
      h("span", { class: "badge bad" }, b.code || String(status))
    ),
    h("p", {}, b.detail || "The request could not be completed."),
    h("div", { class: "meta-line" }, `HTTP ${status}${b.type ? " · " + b.type : ""}`)
  );
  if (b.licence) {
    card.append(
      h("div", { class: "meta-line" }, `Licence: ${b.licence.id || ""}${b.licence.url ? " — " + b.licence.url : ""}`)
    );
  }
  if (b.code === "rate-limited" && String(b.upstream || "").includes("openalex")) {
    card.append(
      h(
        "p",
        { class: "hint" },
        "OpenAlex keyless requests share a small daily budget per network IP, and Cloudflare's shared edge IPs often use it up. Add a free OpenAlex key as the Worker secret OPENALEX_API_KEY to lift the limit."
      )
    );
  }
  const extra = { ...b };
  for (const k of ["type", "title", "status", "detail", "code", "licence"]) delete extra[k];
  if (Object.keys(extra).length) {
    card.append(h("details", {}, h("summary", {}, "Details"), h("pre", {}, JSON.stringify(extra, null, 2))));
  }
  return card;
}

async function runOpen(cursor) {
  const url = $("open-url").value.trim();
  if (!url) {
    toast("Paste a resource URL first");
    return;
  }
  state.lastOpenUrl = url;
  const limit = Math.max(1, Math.min(Number($("open-limit").value) || 25, 500));
  const payload = { url, limit };
  if (cursor) payload.cursor = cursor;
  $("run-open").disabled = true;
  const t0 = performance.now();
  try {
    const { res, body } = await api("/dcp/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    renderResultInto(ui("open"), res, body, Math.round(performance.now() - t0), (next) => runOpen(next));
    if (res.ok && body && body.truncated) {
      ui("open").meta.append(h("span", { class: "badge warn", title: "The resource has more rows than the opener keeps" }, "first rows only"));
    }
    if (res.ok && body && body.view) {
      const view = body.view;
      ui("open").meta.append(
        h(
          "button",
          {
            type: "button",
            class: "btn ghost",
            onclick: () => {
              $("sql-input").value = `SELECT * FROM ${view} LIMIT 50`;
              setTab("sql");
              runSql();
            },
          },
          "Query with SQL"
        )
      );
      ui("open").meta.append(h("button", { type: "button", class: "btn ghost", onclick: () => copyText(view, "View id copied") }, "Copy view id"));
    }
  } finally {
    $("run-open").disabled = false;
  }
}

function ui(kind) {
  if (kind === "preview") return { block: $("preview-block"), host: $("preview-result"), meta: $("preview-meta") };
  if (kind === "sql") return { block: $("sql-result-block"), host: $("sql-result"), meta: $("sql-result-meta") };
  if (kind === "open") return { block: $("open-result-block"), host: $("open-result"), meta: $("open-result-meta") };
  return { block: $("result-block"), host: $("result"), meta: $("result-meta") };
}

function renderResultInto(target, res, body, ms, onNext) {
  target.block.hidden = false;
  target.host.replaceChildren();
  target.meta.replaceChildren();

  if (!res.ok) {
    target.meta.append(h("span", { class: "badge bad" }, body && body.code ? body.code : `HTTP ${res.status}`));
    target.host.append(problemCard(res.status, body));
    return;
  }

  const n = body.rowCount ?? (body.rows || []).length;
  target.meta.append(h("span", {}, `${n} row${n === 1 ? "" : "s"}`));
  target.meta.append(h("span", { class: "badge" }, `cache: ${body.receipt?.cache || "?"}`));
  if (ms != null) target.meta.append(h("span", {}, `${ms} ms`));
  if (body.next && onNext) {
    target.meta.append(
      h("button", { type: "button", class: "btn ghost", onclick: () => onNext(body.next) }, "Next page")
    );
  }
  if (n === 0) {
    target.host.append(h("p", { class: "hint" }, "No rows matched. Try a wider filter or a different statement."));
  } else {
    target.host.append(resultTable(body));
  }
  target.host.append(receiptBlock(body));
}

function renderResult(res, body, ms) {
  renderResultInto(ui("query"), res, body, ms, (next) => runQuery({ ...state.lastRequest, cursor: next }));
}

function exampleToWireFilter(ex) {
  const filter = {};
  for (const f of ex.filters || []) {
    filter[f.field] = filter[f.field] || {};
    if (f.op === "in") {
      filter[f.field].in = String(f.value).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (f.op === "range") {
      const [a, b] = String(f.value).split(",").map((s) => s.trim());
      filter[f.field].gte = Number.isFinite(Number(a)) ? Number(a) : a;
      filter[f.field].lte = Number.isFinite(Number(b)) ? Number(b) : b;
    } else {
      filter[f.field][f.op] = f.value;
    }
  }
  return filter;
}

async function loadPreview() {
  if (!state.view) return;
  const target = ui("preview");
  const ref = `${state.selected}#${state.viewName}`;
  const cols = state.columns.slice(0, 5).map((c) => c.name);
  const q = { view: ref, select: cols, limit: 10 };
  // An RDF triples view needs at least one subject/predicate/object filter to be useful.
  if (state.view["dcp:shape"] === "rdf" && EXAMPLES[ref]) q.filter = exampleToWireFilter(EXAMPLES[ref]);
  if ($("req-commercial").checked) q.licence = { requireCommercial: true };
  target.meta.replaceChildren(h("span", {}, "Loading preview…"));
  target.host.replaceChildren();
  const t0 = performance.now();
  const { res, body } = await api("/dcp/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(q),
  });
  if (!state.view || q.view !== `${state.selected}#${state.viewName}`) return;
  renderResultInto(target, res, body, Math.round(performance.now() - t0), null);
}

function sqlExampleFor(ref, viewName) {
  if (SQL_EXAMPLES[ref]) return SQL_EXAMPLES[ref];
  const cols = state.columns.map((c) => c.name).join(", ");
  return `SELECT ${cols}\nFROM ${ref}\nLIMIT 100`;
}

async function runSql(sqlOverride, cursor) {
  const sql = typeof sqlOverride === "string" ? sqlOverride : $("sql-input").value;
  if (!sql.trim()) {
    toast("Write a query first");
    return;
  }
  state.lastSql = sql;
  const payload = { sql };
  if ($("req-commercial").checked) payload.licence = { requireCommercial: true };
  if (cursor) payload.cursor = cursor;
  $("run-sql").disabled = true;
  const t0 = performance.now();
  try {
    const { res, body } = await api("/dcp/sql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    $("sql-translated").textContent = body && body.query ? JSON.stringify(body.query, null, 2) : "";
    renderResultInto(ui("sql"), res, body, Math.round(performance.now() - t0), (next) => runSql(state.lastSql, next));
  } finally {
    $("run-sql").disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function bind() {
  $("search").addEventListener("input", onSearchInput);
  $("add-filter").addEventListener("click", addFilter);
  $("example-btn").addEventListener("click", loadExample);
  $("limit").addEventListener("input", () => {
    state.builder.limit = Number($("limit").value) || 100;
    updateRequestJSON();
  });
  $("req-commercial").addEventListener("change", updateRequestJSON);
  $("copy-request").addEventListener("click", () => {
    const q = buildQuery();
    if (q) copyText(JSON.stringify(q, null, 2), "Request JSON copied");
  });
  $("run").addEventListener("click", () => {
    const q = buildQuery();
    if (q) runQuery(q);
  });
  $("tab-btn-preview").addEventListener("click", () => setTab("preview"));
  $("tab-btn-query").addEventListener("click", () => setTab("query"));
  $("tab-btn-sql").addEventListener("click", () => setTab("sql"));
  $("tab-btn-json").addEventListener("click", () => setTab("json"));
  $("tab-btn-open").addEventListener("click", () => setTab("open"));
  $("run-open").addEventListener("click", () => runOpen());
  $("preview-to-builder").addEventListener("click", () => setTab("query"));
  $("run-sql").addEventListener("click", () => runSql());
  $("sql-example").addEventListener("click", () => {
    const ref = `${state.selected}#${state.viewName}`;
    const ex = sqlExampleFor(ref, state.viewName);
    $("sql-input").value = ex;
    runSql(ex);
  });
  $("copy-sql").addEventListener("click", () => copyText($("sql-input").value, "SQL copied"));
  // Keep the legacy explorer deep link (#d=…&v=…) in step when the Ask/Discover
  // view router returns to the explorer with a dataset already selected.
  window.addEventListener("dcp:view-explore", () => {
    if (state.selected) updateHash();
  });
}

async function loadOverviewStats() {
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  const fmt = (value) => (Number.isFinite(Number(value)) ? Number(value).toLocaleString("en-US") : "—");
  try {
    const [catalog, manifest] = await Promise.all([
      api("/dcp/datasets"),
      api("/assets/v1/manifest.json"),
    ]);
    if (catalog.res.ok && catalog.body) {
      if (Array.isArray(catalog.body.datasets)) set("stat-sources", fmt(catalog.body.datasets.length));
      if (catalog.body.verifiedCount != null) set("stat-verified", fmt(catalog.body.verifiedCount));
    }
    if (manifest.res.ok && manifest.body && manifest.body.totals) {
      const totals = manifest.body.totals;
      if (totals.datasetRecords != null) set("stat-records", fmt(totals.datasetRecords));
      if (totals.distributions != null) set("stat-distributions", fmt(totals.distributions));
    }
  } catch {
    /* Leave placeholders in place; counts are not invented. */
  }
}

async function init() {
  bind();
  loadOverviewStats();
  try {
    const { res, body } = await api("/dcp/datasets");
    if (!res.ok) throw new Error("list");
    const registered = body.datasets || [];
    state.verified = body.verifiedDatasets || [];
    state.verifiedCount = Number.isFinite(body.verifiedCount) ? body.verifiedCount : state.verified.length;
    state.all = [...registered, ...state.verified];
    state.list = state.all;
    renderList();
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    const d = params.get("d");
    if (d) await selectDataset(d, params.get("v") || null);
  } catch (e) {
    $("list-meta").textContent = "Could not load data sources";
  }
}

init();
