// Open a catalog resource URL and read it as a table (CSV, TSV, JSON, GeoJSON).
// This is the "connect to the item" step: a catalog record points at a distribution URL;
// POST /dcp/open turns that URL into columns + rows (bounded, cached, no auth).

import { validateFetchUrl, createDohResolver, resolvePublicAddresses } from "./safe-fetch.js";
import { Problem, b64urlEncode, b64urlDecode, stableStringify } from "./lib.js";
import { resourceCacheKey as versionedCacheKey, CACHE_VERSIONS } from "./resource-cache.js";

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_ROWS = 50000;
const MAX_COLS = 60;
const MAX_ARRAY_ELEMENTS = 1000;
const MAX_OBJECT_KEYS = 200;
const COERCION_RULE_VERSION = "open-legacy-1";
export const PARSER_VERSION = "open-parser-2";
const UA = "open-data-dcp-demo/0.1 (https://open-data-dcp.r-k-cook.workers.dev)";

/** https only; refuse localhost, internal names and IP literals. */
export function checkUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new Problem(400, "invalid-query", "Invalid URL", "Send a full https:// URL.");
  }
  // Only the explicit legacy opener accepts a caller-selected HTTPS origin.
  return validateFetchUrl(u.href, null, { requireRegistered: false });
}

// Bump CACHE_VERSION whenever parsing rules or caps change, so previously cached tables are ignored.
export const CACHE_VERSION = Number(CACHE_VERSIONS.cacheVersion);

export function resourceCacheKey(origin, url) {
  return versionedCacheKey(origin, url, { cacheKind: "legacy-open", cacheVersion: String(CACHE_VERSION) });
}

/** RFC 4180-ish CSV parser with configurable delimiter. */
export function parseCsv(text, delim = ",") {
  const rows = [];
  let row = [];
  let field = "";
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQ = false;
      } else field += ch;
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === delim) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function findHeader(rows) {
  let best = 0;
  let bestScore = -1;
  const limit = Math.min(rows.length, 15);
  const widthFreq = new Map();
  for (let i = 0; i < limit; i++) {
    const w = rows[i].length;
    widthFreq.set(w, (widthFreq.get(w) || 0) + 1);
  }
  for (let i = 0; i < limit; i++) {
    const cells = rows[i].map((c) => String(c).trim());
    const nonEmpty = cells.filter((c) => c !== "").length;
    const uniq = new Set(cells).size;
    let score = nonEmpty + (uniq === nonEmpty ? 0.5 : 0) + (widthFreq.get(rows[i].length) || 0);
    // A header row is followed by data; avoid a wider trailing ragged row
    // being mistaken for the header.
    if (rows.length > 1 && i === rows.length - 1) score -= 1.5;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

function isLosslessNumberString(value) {
  const t = String(value).trim();
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(t)) return false;
  const n = Number(t);
  if (!Number.isFinite(n)) return false;
  if (Number.isInteger(n) && !Number.isSafeInteger(n)) return false;
  return true;
}

function inferType(values) {
  let n = 0;
  let num = 0;
  let bool = 0;
  for (const v of values) {
    if (v === null || v === undefined || v === "") continue;
    n++;
    if (typeof v === "number") {
      if (Number.isFinite(v)) num++;
    } else if (typeof v === "boolean") {
      bool++;
    } else if (typeof v === "string") {
      const t = v.trim();
      if (isLosslessNumberString(t)) num++;
      else if (t.toLowerCase() === "true" || t.toLowerCase() === "false") bool++;
    }
  }
  if (n === 0) return "string";
  if (num === n) return "number";
  if (bool === n) return "boolean";
  return "string";
}

function newCoercion() {
  return { ruleVersion: COERCION_RULE_VERSION, appliedRows: 0, rejectedRows: 0, markers: {}, lossy: false };
}

const MARKER_VALUES = new Set(["..", "x", "n/a", "na", "s", "c", "\u2014", "-", "null"]);

function noteMarker(coercion, value) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed) return;
  if (MARKER_VALUES.has(trimmed.toLowerCase())) {
    coercion.markers[trimmed] = (coercion.markers[trimmed] || 0) + 1;
  }
}

function coerceValue(v, type, coercion) {
  if (v === null || v === undefined || v === "") return null;
  if (type === "number") {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && isLosslessNumberString(v)) return Number(v.trim());
    coercion.rejectedRows++;
    coercion.lossy = true;
    return null;
  }
  if (type === "boolean") {
    if (typeof v === "boolean") return v;
    const s = String(v).trim().toLowerCase();
    if (s === "true") return true;
    if (s === "false") return false;
    coercion.rejectedRows++;
    coercion.lossy = true;
    return null;
  }
  return v;
}

function finalizeTable({
  columns,
  rows,
  truncated = false,
  truncationReasons = [],
  columnsDropped = 0,
  arrayCapHits = 0,
  lateJsonKeys = [],
  keysDiscoveredAfterData = false,
  raggedRows = 0,
  coercion = newCoercion(),
}) {
  const reasons = [...new Set(truncationReasons.filter(Boolean))];
  if (truncated && reasons.length === 0) reasons.push("row-cap");
  const isTruncated = Boolean(truncated) || reasons.length > 0;
  const complete =
    !isTruncated &&
    columnsDropped === 0 &&
    arrayCapHits === 0 &&
    raggedRows === 0 &&
    !coercion.lossy;
  return {
    columns,
    rows,
    truncated: isTruncated,
    truncationReasons: reasons,
    columnsDropped,
    arrayCapHits,
    lateJsonKeys,
    keysDiscoveredAfterData,
    raggedRows,
    coercion,
    complete,
    dataRows: rows.length,
  };
}

export function tableFromCsv(text) {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== "") || "";
  const delim = [
    ["\t", firstLine.split("\t").length - 1],
    [";", firstLine.split(";").length - 1],
    [",", firstLine.split(",").length - 1],
  ].sort((a, b) => b[1] - a[1])[0][0];

  const raw = parseCsv(text, delim).map((r) => r.map((c) => c.trim()));
  const headerIdx = findHeader(raw);
  const header = raw[headerIdx] || [];
  const width = Math.max(1, header.length);
  const columnsDropped = Math.max(0, header.length - MAX_COLS);
  const reasons = [];
  if (columnsDropped > 0) reasons.push("column-cap");

  const seen = {};
  const names = [];
  for (let i = 0; i < Math.min(width, MAX_COLS); i++) {
    let n = String(header[i] || "").trim() || `col_${i + 1}`;
    seen[n] = (seen[n] || 0) + 1;
    if (seen[n] > 1) n = `${n}_${seen[n]}`;
    names.push(n);
  }

  const data = [];
  let truncated = false;
  let raggedRows = 0;
  for (let r = headerIdx + 1; r < raw.length; r++) {
    const src = raw[r];
    if (!src.some((c) => c !== "")) continue;
    if (data.length >= MAX_ROWS) {
      truncated = true;
      reasons.push("row-cap");
      break;
    }
    if (src.length > width && src.slice(width).some((c) => c !== "")) raggedRows++;
    const out = new Array(names.length).fill(null);
    for (let i = 0; i < names.length; i++) {
      const v = src[i];
      out[i] = v === undefined || v === "" ? null : v;
    }
    data.push(out);
  }

  const coercion = newCoercion();
  for (const row of data) for (const cell of row) noteMarker(coercion, cell);
  const columns = names.map((name, i) => {
    const type = inferType(data.map((r) => r[i]));
    if (type !== "string") {
      let applied = false;
      for (const row of data) {
        const before = row[i];
        if (before === null || before === "") continue;
        row[i] = coerceValue(before, type, coercion);
        if (row[i] !== before) applied = true;
      }
      if (applied) coercion.appliedRows++;
    }
    return { name, type };
  });

  return finalizeTable({
    columns,
    rows: data,
    truncated,
    truncationReasons: reasons,
    columnsDropped,
    raggedRows,
    coercion,
  });
}

function inspectJsonCaps(value, stats, depth = 0) {
  if (depth > 64) return;
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ELEMENTS) stats.arrayCapHits++;
    for (const item of value) inspectJsonCaps(item, stats, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_KEYS) stats.objectKeyCapHits++;
    for (const k of keys) inspectJsonCaps(value[k], stats, depth + 1);
  }
}

function capValueForStorage(value) {
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ELEMENTS).map(capValueForStorage);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).slice(0, MAX_OBJECT_KEYS)) out[k] = capValueForStorage(value[k]);
    return out;
  }
  return value;
}

function coerceColumns(data, columns, coercion) {
  for (const row of data) for (const cell of row) noteMarker(coercion, cell);
  return columns.map((name, i) => {
    const values = data.map((r) => r[i]);
    const type = inferType(values);
    if (type !== "string") {
      let applied = false;
      for (const row of data) {
        const before = row[i];
        if (before === null || before === undefined || before === "" || typeof before === "object") continue;
        row[i] = coerceValue(before, type, coercion);
        if (row[i] !== before) applied = true;
      }
      if (applied) coercion.appliedRows++;
    }
    return { name, type };
  });
}

export function tableFromJson(obj) {
  let arr = null;
  if (Array.isArray(obj)) arr = obj;
  else if (obj && typeof obj === "object") {
    for (const key of ["data", "results", "rows", "records", "items", "features", "values"]) {
      if (Array.isArray(obj[key])) {
        arr = obj[key];
        break;
      }
    }
  }
  if (!arr) {
    throw new Problem(422, "unsupported-resource", "JSON is not a table", "Expected an array of objects, or an object with a data, results, rows, records or features array.");
  }

  const capStats = { arrayCapHits: 0, objectKeyCapHits: 0 };
  for (const item of arr) inspectJsonCaps(item, capStats);

  const isGeoJson = Boolean(arr.length && arr[0] && arr[0].type === "Feature" && arr[0].properties);
  const workRows = isGeoJson
    ? arr.map((f) => ({
        ...(f.properties || {}),
        geometry: f.geometry ? JSON.stringify(capValueForStorage(f.geometry)) : null,
      }))
    : arr;

  const reasons = [];
  let truncated = false;
  let columnsDropped = 0;
  let raggedRows = 0;
  let lateJsonKeys = [];
  let keysDiscoveredAfterData = false;
  const coercion = newCoercion();
  let columns = [];
  let data = [];

  const hasObjectRows = workRows.some((item) => item && typeof item === "object" && !Array.isArray(item));

  if (hasObjectRows) {
    const keys = [];
    const keySet = new Set();
    const lateSet = new Set();
    let firstObjectSeen = false;
    for (const item of workRows) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const itemKeys = Object.keys(item);
      if (itemKeys.length > MAX_OBJECT_KEYS) capStats.objectKeyCapHits++;
      const isFirst = !firstObjectSeen;
      if (isFirst) firstObjectSeen = true;
      for (const k of itemKeys) {
        if (!keySet.has(k)) {
          keySet.add(k);
          keys.push(k);
          if (!isFirst && !lateSet.has(k)) {
            lateSet.add(k);
            lateJsonKeys.push(k);
          }
        }
      }
    }
    if (lateJsonKeys.length > 0) keysDiscoveredAfterData = true;
    columnsDropped = Math.max(0, keys.length - MAX_COLS);
    if (columnsDropped > 0) reasons.push("column-cap");
    const cols = keys.slice(0, MAX_COLS);
    if (workRows.length > MAX_ROWS) {
      truncated = true;
      reasons.push("row-cap");
    }
    data = workRows.slice(0, MAX_ROWS).map((item) =>
      cols.map((k) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const v = item[k];
        if (v === undefined || v === null) return null;
        return capValueForStorage(v);
      })
    );
    columns = coerceColumns(data, cols, coercion);
  } else if (arr.length && Array.isArray(arr[0])) {
    const headerRaw = workRows[0];
    const header = headerRaw.slice(0, MAX_COLS);
    columnsDropped = Math.max(0, headerRaw.length - MAX_COLS);
    if (columnsDropped > 0) reasons.push("column-cap");
    const rowItems = workRows.slice(1);
    if (rowItems.length > MAX_ROWS) {
      truncated = true;
      reasons.push("row-cap");
    }
    data = rowItems.slice(0, MAX_ROWS).map((r) => {
      if (!Array.isArray(r)) {
        raggedRows++;
        return header.map(() => null);
      }
      if (r.length !== headerRaw.length) raggedRows++;
      return header.map((_, i) => {
        const v = r[i];
        if (v === undefined || v === null) return null;
        return capValueForStorage(v);
      });
    });
    columns = header.map((h, i) => ({ name: String(h ?? `col_${i + 1}`), type: "string" }));
  } else {
    if (arr.length > MAX_ROWS) {
      truncated = true;
      reasons.push("row-cap");
    }
    const values = arr.slice(0, MAX_ROWS).map((v) => {
      if (v === undefined || v === null) return null;
      return capValueForStorage(v);
    });
    const type = inferType(values);
    if (type !== "string") {
      let applied = false;
      const rows = values.map((v) => {
        const before = v;
        const out = v === null || v === undefined || v === "" ? null : coerceValue(v, type, coercion);
        if (out !== before) applied = true;
        return [out];
      });
      if (applied) coercion.appliedRows++;
      data = rows;
    } else {
      data = values.map((v) => [v]);
    }
    columns = [{ name: "value", type }];
  }

  if (capStats.arrayCapHits > 0) {
    reasons.push("array-cap");
    truncated = true;
  }
  if (capStats.objectKeyCapHits > 0) {
    reasons.push("object-key-cap");
    truncated = true;
  }

  return finalizeTable({
    columns,
    rows: data,
    truncated,
    truncationReasons: reasons,
    columnsDropped,
    arrayCapHits: capStats.arrayCapHits,
    lateJsonKeys,
    keysDiscoveredAfterData,
    raggedRows,
    coercion,
  });
}

function looksLikeTable(text) {
  const head = text.slice(0, 2000);
  const lines = head.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return false;
  return lines.slice(0, 5).some((l) => l.includes(",") || l.includes("\t") || l.includes(";"));
}

async function readBytesLimited(res, maxBytes) {
  const declared = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Problem(413, "too-large", "Resource too large", `The resource is larger than ${maxBytes} bytes and cannot be opened here. Download it directly instead.`);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Problem(413, "too-large", "Resource too large", `The resource is larger than ${maxBytes} bytes and cannot be opened here. Download it directly instead.`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        throw new Problem(413, "too-large", "Resource too large", `The resource is larger than ${maxBytes} bytes and cannot be opened here. Download it directly instead.`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      /* ignore */
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function openTable(url) {
  const u = checkUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let res;
  let current = u;
  const resolve = createDohResolver(globalThis.fetch, { signal: ctrl.signal });
  try {
    for (let hops = 0; ; hops++) {
      await resolvePublicAddresses(resolve, current.hostname, current.href);
      res = await fetch(current.href, {
        headers: { "user-agent": UA, accept: "text/csv, application/json, application/geo+json, text/tab-separated-values, text/plain;q=0.8, */*;q=0.1" },
        signal: ctrl.signal,
        redirect: "manual",
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      await res.body?.cancel();
      const location = res.headers.get("location");
      if (!location || hops >= 3) throw new Problem(502, "upstream-unavailable", "Invalid redirect", "Missing redirect location or too many redirects.");
      current = checkUrl(new URL(location, current).href);
    }
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem(502, "upstream-unavailable", "Resource unavailable", "The resource could not be fetched or timed out.");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", `The resource returned HTTP ${res.status}.`, {
      upstream_status: res.status,
      upstream: u.toString(),
    });
  }
  const buf = await readBytesLimited(res, MAX_BYTES);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const charset = ((ct.match(/charset=([^;]+)/) || [])[1] || "utf-8").trim();
  let text;
  try {
    text = new TextDecoder(charset, { fatal: false }).decode(buf);
  } catch {
    text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  }
  const finalUrl = res.url || current.href;
  const cacheControl = res.headers.get("cache-control") || "";

  const extOk = /\.(csv|tsv|json|geojson)(\?|$)/i.test(finalUrl);
  const textual = ct === "" || ct.startsWith("text/") || ct.includes("json") || ct.includes("csv") || ct.includes("tab-separated") || ct.includes("xml");
  const binaryType = /^(image|audio|video)\//.test(ct) || /(pdf|zip|ms-excel|spreadsheetml|msword|officedocument|octet-stream)/.test(ct);

  let table;
  if (ct.includes("json") || (textual && /^\s*[[{]/.test(text.slice(0, 120)))) {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      throw new Problem(422, "unsupported-resource", "Invalid JSON", "The resource looked like JSON but could not be parsed.");
    }
    table = tableFromJson(obj);
  } else if ((binaryType && !extOk) || !textual) {
    throw new Problem(422, "unsupported-resource", "Unsupported resource type", `Only CSV, TSV, JSON and GeoJSON text resources can be opened here (got ${ct || "an unknown content type"}). Use the link to download it directly.`);
  } else if (ct.includes("csv") || ct.includes("tab-separated") || extOk || looksLikeTable(text)) {
    table = tableFromCsv(text);
  } else {
    throw new Problem(422, "unsupported-resource", "Unsupported resource type", `Only CSV, TSV, JSON and GeoJSON resources can be opened here (got ${ct || "an unknown content type"}). Use the link to download it directly.`);
  }

  if (!table.rows.length) {
    throw new Problem(422, "unsupported-resource", "No rows found", "The resource was fetched but no tabular rows could be read from it.");
  }

  const rows = table.rows.slice(0, MAX_ROWS);
  const truncated = Boolean(table.truncated);
  const truncationReasons = Array.isArray(table.truncationReasons) ? table.truncationReasons : [];
  const columnsDropped = Number.isFinite(Number(table.columnsDropped)) ? Number(table.columnsDropped) : 0;
  const arrayCapHits = Number.isFinite(Number(table.arrayCapHits)) ? Number(table.arrayCapHits) : 0;
  const lateJsonKeys = Array.isArray(table.lateJsonKeys) ? table.lateJsonKeys : [];
  const keysDiscoveredAfterData = Boolean(table.keysDiscoveredAfterData);
  const raggedRows = Number.isFinite(Number(table.raggedRows)) ? Number(table.raggedRows) : 0;
  const coercion = table.coercion && typeof table.coercion === "object" ? table.coercion : newCoercion();
  const complete =
    typeof table.complete === "boolean"
      ? table.complete
      : !truncated &&
        truncationReasons.length === 0 &&
        columnsDropped === 0 &&
        arrayCapHits === 0 &&
        raggedRows === 0 &&
        !coercion.lossy;
  const retrievedAt = new Date().toISOString();

  return {
    source: { url: finalUrl, requested: u.toString(), contentType: ct || "text/plain", bytes: buf.byteLength },
    contentType: ct || "text/plain",
    bytes: buf.byteLength,
    httpStatus: res.status,
    requestedUrl: u.toString(),
    url: finalUrl,
    parserVersion: PARSER_VERSION,
    retrievedAt,
    cacheControl,
    columns: table.columns,
    rows,
    dataRows: rows.length,
    truncated,
    truncationReasons,
    columnsDropped,
    arrayCapHits,
    lateJsonKeys,
    keysDiscoveredAfterData,
    raggedRows,
    coercion,
    complete,
  };
}


// ---------------------------------------------------------------------------
// An opened resource becomes an ephemeral dataset: open:<base64url({u:url})>
// ---------------------------------------------------------------------------

export function openDatasetId(url) {
  return "open:" + b64urlEncode(stableStringify({ u: String(url) }));
}

export function openUrlFromId(id) {
  if (typeof id !== "string" || !id.startsWith("open:")) return null;
  try {
    const p = JSON.parse(b64urlDecode(id.slice(5)));
    if (p && typeof p.u === "string" && p.u) return p.u;
  } catch {
    /* invalid token */
  }
  return null;
}

export function openDatasetSlug(id) {
  return String(id).replace(/[^A-Za-z0-9._-]+/g, "-");
}

const OPEN_FILTERS = ["eq", "ne", "in", "contains", "gt", "gte", "lt", "lte", "range", "isNull"];

export function buildOpenDataset(url, table) {
  const id = openDatasetId(url);
  const src = table.source?.url || url;
  let host = "";
  let tail = "";
  try {
    const u = new URL(src);
    host = u.hostname;
    tail = u.pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    /* keep blanks */
  }
  const columns = table.columns.map((c) => ({ name: c.name, type: c.type, filters: OPEN_FILTERS }));
  return {
    id,
    title: `Opened resource: ${host}${tail ? "/" + tail : ""}`,
    description: `Rows read from ${src} (${table.source?.contentType || "text/plain"}, ${table.source?.bytes ?? "?"} bytes). Ephemeral dataset: the URL is encoded in the id, and the parsed table is cached for one hour.`,
    publisher: host || "resource",
    licence: { id: "see-resource", url: src, commercial: null, shareAlike: null, credit: "Licence and credit follow the catalog record that points at this resource." },
    version: "ephemeral",
    modified: new Date().toISOString().slice(0, 10),
    landingPage: src,
    keywords: ["opened", "resource", host],
    status: "open",
    views: [
      {
        name: "rows",
        shape: "table",
        adapter: "opener",
        maxPageSize: 500,
        columns,
      },
    ],
    _table: table,
  };
}
