// Query planning, validation, execution and dataset search.

import { b64urlEncode, b64urlDecode, stableStringify, Problem } from "./lib.js";
import { DATASETS, findDataset, findViewByRef, viewRef, summary } from "./registry.js";
import * as worldbank from "./adapters/worldbank.js";
import * as eurostat from "./adapters/eurostat.js";
import * as openalex from "./adapters/openalex.js";
import * as wikidata from "./adapters/wikidata.js";
import * as datacite from "./adapters/datacite.js";
import * as datagov from "./adapters/datagov.js";
import * as europa from "./adapters/europa.js";
import * as canadagov from "./adapters/canadagov.js";
import * as statcan from "./adapters/statcan.js";
import * as federalregister from "./adapters/federalregister.js";
import * as opener from "./adapters/opener.js";
import * as verified from "./adapters/verified.js";
import * as huggingface from "./adapters/huggingface.js";
import * as kaggle from "./adapters/kaggle.js";

const ADAPTERS = { worldbank, eurostat, openalex, wikidata, datacite, datagov, europa, canadagov, statcan, federalregister, opener, verified, huggingface, kaggle };
const OPS = new Set(["eq", "ne", "in", "gt", "gte", "lt", "lte", "contains", "isNull", "bbox", "range"]);

function toArr(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function coerce(v, col) {
  if (v == null) return v;
  if (col.type === "integer") {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  if (col.type === "number") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  if (col.type === "boolean") {
    if (v === true || v === "true") return true;
    if (v === false || v === "false") return false;
  }
  return typeof v === "string" ? v.trim() : v;
}

function wireFilter(filters) {
  const out = {};
  for (const [field, conds] of Object.entries(filters)) {
    out[field] = {};
    for (const c of conds) out[field][c.op] = c.value;
  }
  return out;
}

/**
 * Validate a query and turn it into a plan.
 * Accepts { view: "datasetId#viewName", select, filter, order, limit, cursor, licence }.
 */
export function parseQueryInput(input, options = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Problem(400, "invalid-query", "Query must be a JSON object", "Send a JSON object with a view and optional select, filter, order and limit.");
  }

  let datasetId;
  let viewName;
  if (typeof input.view === "string" && input.view.includes("#")) {
    const i = input.view.indexOf("#");
    datasetId = input.view.slice(0, i);
    viewName = input.view.slice(i + 1);
  } else if (input.dataset && typeof input.view === "string") {
    datasetId = String(input.dataset);
    viewName = String(input.view);
  } else {
    throw new Problem(400, "invalid-query", "Missing view", 'Set view to "datasetId#viewName" (or give dataset and view).');
  }

  const dataset = options.dataset && options.dataset.id === datasetId ? options.dataset : findDataset(datasetId);
  if (!dataset) {
    throw new Problem(404, "dataset-not-found", "Unknown dataset", `No dataset with id "${datasetId}".`, { suggestions: [] });
  }
  if (dataset.status === "excluded") {
    throw new Problem(403, "licence-denied", "Dataset is excluded from the open layer", dataset.excludedReason || "This dataset does not pass the open-licence test.", {
      dataset: dataset.id,
      licence: { id: dataset.licence.id, url: dataset.licence.url, commercial: dataset.licence.commercial, shareAlike: dataset.licence.shareAlike },
    });
  }

  const lic = input.licence;
  if (lic && typeof lic === "object") {
    if (lic.requireCommercial === true && dataset.licence.commercial === false) {
      throw new Problem(403, "licence-denied", "Licence does not allow commercial use", `Dataset ${dataset.id} is ${dataset.licence.id}.`, {
        dataset: dataset.id,
        licence: { id: dataset.licence.id, url: dataset.licence.url },
      });
    }
    if (lic.allowShareAlike === false && dataset.licence.shareAlike) {
      throw new Problem(403, "licence-denied", "Licence requires share-alike", `Dataset ${dataset.id} is ${dataset.licence.id}.`, {
        dataset: dataset.id,
        licence: { id: dataset.licence.id, url: dataset.licence.url },
      });
    }
  }

  // Look up the view on the resolved dataset (covers ephemeral/opened datasets that are not in the static registry).
  const view = (dataset.views || []).find((x) => x.name === viewName);
  if (!view) {
    throw new Problem(404, "dataset-not-found", "Unknown view", `Dataset "${dataset.id}" has no view "${viewName}".`, {
      dataset: dataset.id,
      available: (dataset.views || []).map((v) => v.name),
    });
  }
  const colNames = view.columns.map((c) => c.name);

  let select = input.select == null ? colNames : toArr(input.select).map(String);
  if (select.length === 0) select = colNames;
  for (const s of select) {
    if (!colNames.includes(s)) {
      throw new Problem(400, "field-unknown", "Unknown field", `Field "${s}" is not in view "${view.name}".`, { field: s, available: colNames });
    }
  }

  const order = [];
  for (const o of toArr(input.order)) {
    if (typeof o === "string") {
      let field = o;
      let dir = "asc";
      if (field.startsWith("-")) {
        dir = "desc";
        field = field.slice(1);
      }
      if (!colNames.includes(field)) throw new Problem(400, "field-unknown", "Unknown field", `Order field "${field}" is not in view "${view.name}".`, { field });
      order.push({ field, dir });
    } else if (o && typeof o === "object" && o.field) {
      if (!colNames.includes(String(o.field))) throw new Problem(400, "field-unknown", "Unknown field", `Order field "${o.field}" is not in view "${view.name}".`, { field: String(o.field) });
      order.push({ field: String(o.field), dir: String(o.dir || "asc").toLowerCase() === "desc" ? "desc" : "asc" });
    }
  }

  const filters = {};
  if (input.filter != null) {
    if (typeof input.filter !== "object" || Array.isArray(input.filter)) {
      throw new Problem(400, "invalid-query", "Invalid filter", "filter must be an object keyed by field name.");
    }
    for (const [field, spec] of Object.entries(input.filter)) {
      const col = view.columns.find((c) => c.name === field);
      if (!col) {
        throw new Problem(400, "field-unknown", "Unknown field", `Filter field "${field}" is not in view "${view.name}".`, { field, available: colNames });
      }
      const ops = col.filters || [];
      const entries = spec && typeof spec === "object" && !Array.isArray(spec) ? Object.entries(spec) : [["eq", spec]];
      filters[field] = filters[field] || [];
      for (const [op, value] of entries) {
        if (!OPS.has(op)) {
          throw new Problem(400, "filter-not-allowed", "Filter not allowed", `Operator "${op}" is not supported.`, { field, supported: ops });
        }
        if (op === "range") {
          if (!(ops.includes("range") || (ops.includes("gte") && ops.includes("lte")))) {
            throw new Problem(400, "filter-not-allowed", "Filter not allowed", `View "${view.name}" does not allow "range" on "${field}".`, { field, supported: ops });
          }
          const parts = Array.isArray(value) ? value : String(value).split(",");
          if (parts.length !== 2) throw new Problem(400, "invalid-query", "Invalid range", 'range needs two values, for example "2010, 2023".', { field });
          filters[field].push({ op: "gte", value: coerce(parts[0], col) }, { op: "lte", value: coerce(parts[1], col) });
          continue;
        }
        if (!ops.includes(op)) {
          throw new Problem(400, "filter-not-allowed", "Filter not allowed", `View "${view.name}" does not allow "${op}" on "${field}".`, { field, supported: ops });
        }
        if (op === "in") {
          const list = Array.isArray(value) ? value : String(value).split(",").map((s) => s.trim()).filter(Boolean);
          if (!list.length) throw new Problem(400, "invalid-query", "Empty in list", `Give one or more values for "${field}".`, { field });
          filters[field].push({ op: "in", value: list.map((v) => coerce(v, col)) });
        } else if (op === "isNull") {
          filters[field].push({ op, value: value !== false });
        } else {
          filters[field].push({ op, value: coerce(value, col) });
        }
      }
    }
  }

  let limit = input.limit == null ? 100 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Problem(400, "invalid-query", "Invalid limit", "limit must be a positive integer.");
  if (limit > view.maxPageSize) {
    throw new Problem(400, "too-large", "Limit too large", `View "${view.name}" returns at most ${view.maxPageSize} rows per page.`, { maxPageSize: view.maxPageSize });
  }

  let offset = 0;
  if (input.cursor != null) {
    try {
      const c = JSON.parse(b64urlDecode(String(input.cursor)));
      if (!Number.isInteger(c.o) || c.o < 0) throw new Error("bad cursor");
      offset = c.o;
    } catch {
      throw new Problem(400, "invalid-query", "Invalid cursor", "The cursor is not valid. Request the first page without a cursor.");
    }
  }

  return {
    dataset,
    view,
    select,
    filters,
    order,
    limit,
    offset,
    key: {
      view: viewRef(dataset, view),
      select,
      filter: Object.keys(filters).length ? wireFilter(filters) : null,
      order,
      limit,
      licence: input.licence ?? null,
      cursor: input.cursor ?? null,
    },
  };
}

export function canonicalToken(plan) {
  return b64urlEncode(stableStringify({ v: 1, ...plan.key }));
}

function compareValues(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function sortRows(rows, order) {
  if (!order.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { field, dir } of order) {
      const c = compareValues(a[field], b[field]);
      if (c !== 0) return dir === "desc" ? -c : c;
    }
    return 0;
  });
}

export async function execute(plan, origin, env) {
  const adapter = ADAPTERS[plan.view.adapter];
  if (!adapter) throw new Problem(500, "internal-error", "Internal error", `No adapter "${plan.view.adapter}".`);
  const q = { filters: plan.filters, limit: plan.limit, offset: plan.offset, order: plan.order };
  const res = await adapter.run(plan.dataset, plan.view, q, env);

  const rows = plan.order.length ? sortRows(res.rows, plan.order) : res.rows;
  const cols = plan.select.map((name) => {
    const c = plan.view.columns.find((x) => x.name === name);
    return { name, type: c.type };
  });
  const outRows = rows.map((r) => cols.map((c) => (r[c.name] === undefined ? null : r[c.name])));
  const token = canonicalToken(plan);
  const next = res.hasMore ? b64urlEncode(stableStringify({ o: plan.offset + rows.length })) : null;

  const opened = plan.dataset._table;
  const coverage = opened ? {
    truncated: Boolean(opened.truncated), complete: opened.complete,
    truncationReasons: opened.truncationReasons || [],
  } : {};
  const result = {
    ...coverage,
    columns: cols,
    rows: outRows,
    rowCount: outRows.length,
    next,
    receipt: {
      dataset: plan.dataset.id,
      publisher: plan.dataset.publisher,
      sources: res.sources,
      fetchedAt: opened?.retrievedAt ?? new Date().toISOString(),
      ...coverage,
      ...(opened ? { temporaryCopy: opened.cache === "hit" } : {}),
      licence: {
        id: plan.dataset.licence.id,
        url: plan.dataset.licence.url,
        commercial: plan.dataset.licence.commercial,
        shareAlike: plan.dataset.licence.shareAlike,
      },
      credit: plan.dataset.licence.credit,
      changes: [],
      canonical: `${origin}/dcp/q/${token}`,
      cache: opened?.cache ?? "miss",
    },
  };
  return { result, token };
}

/** Tiny catalogue search over titles, descriptions, keywords, views and columns. */
export function searchDatasets(q) {
  const query = String(q || "").toLowerCase().trim();
  const tokens = query.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const ds of DATASETS) {
    const title = ds.title.toLowerCase();
    const desc = ds.description.toLowerCase();
    const keywords = (ds.keywords || []).join(" ").toLowerCase();
    const rest = [
      ...(ds.views || []).map((v) => v.name),
      ...(ds.views || []).flatMap((v) => v.columns.map((c) => c.name)),
      ds.publisher,
    ]
      .join(" ")
      .toLowerCase();
    let score = tokens.length ? 0 : 1;
    let ok = true;
    for (const t of tokens) {
      if (!(title.includes(t) || desc.includes(t) || keywords.includes(t) || rest.includes(t))) {
        ok = false;
        break;
      }
      if (title.includes(t)) score += 5;
      if (keywords.includes(t)) score += 3;
      if (desc.includes(t)) score += 2;
      if (rest.includes(t)) score += 1;
    }
    if (ok && score > 0) scored.push({ score, ds });
  }
  scored.sort((a, b) => b.score - a.score || a.ds.title.localeCompare(b.ds.title));
  return scored.map((x) => summary(x.ds));
}