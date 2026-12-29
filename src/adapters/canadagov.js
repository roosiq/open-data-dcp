// Open Government catalogue of Canada (open.canada.ca, CKAN API) adapter.
// API: GET https://open.canada.ca/data/api/3/action/package_search?q=&rows=&start=&sort=

import { Problem } from "../lib.js";
import { fetchJson, sortRows, collect } from "./common.js";

function enTitle(s) {
  if (typeof s !== "string") return "";
  const parts = s.split(" | ");
  return parts[0].trim();
}

export function mapPkg(p) {
  const kw = p.keywords;
  let keywords = "";
  if (kw && typeof kw === "object") keywords = Array.isArray(kw.en) ? kw.en.join("; ") : enTitle(kw.en);
  else if (typeof kw === "string") keywords = kw;
  return {
    slug: p.name || "",
    title: enTitle(p.title || ""),
    org: enTitle(p.organization?.title || ""),
    keywords,
    resources: typeof p.num_resources === "number" ? p.num_resources : null,
    licence: p.license_id || "",
    modified: p.metadata_modified || p.date_modified || "",
    landing: p.name ? `https://open.canada.ca/data/en/dataset/${p.name}` : "https://open.canada.ca/en/open-data",
  };
}

function requestInit(q) {
  return { fetchImpl: q?.fetchImpl, signal: q?.signal };
}

function requestTimeout(q, fallbackMs) {
  const ms = Number(q?.timeoutMs);
  return Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
}

export async function run(ds, view, q) {
  if (view.name === "resources") return resources(view, q);
  const io = requestInit(q);
  const timeoutMs = requestTimeout(q, 25000);
  const f = q.filters || {};
  const qtext = (f.title || [])
    .filter((c) => c.op === "contains")
    .map((c) => String(c.value).trim())
    .filter(Boolean)
    .join(" ");

  const offset = q.offset || 0;
  const rowsWanted = Math.min(Math.max(1, q.limit), 100);
  const url = new URL("https://open.canada.ca/data/api/3/action/package_search");
  url.searchParams.set("q", qtext);
  url.searchParams.set("rows", String(rowsWanted));
  url.searchParams.set("start", String(offset));
  url.searchParams.set("sort", "metadata_modified desc");

  const data = await fetchJson(url.toString(), io, timeoutMs);
  const result = data.result || {};
  // `title contains` is pushed down as CKAN's own full-text search (q).
  let rows = (result.results || []).map(mapPkg);
  rows = sortRows(rows, q.order);
  const sliced = rows.slice(0, q.limit);
  const total = typeof result.count === "number" ? result.count : null;
  const hasMore = total != null ? offset + sliced.length < total : sliced.length === q.limit;
  return { rows: sliced, hasMore, sources: [url.toString()] };
}

async function resources(view, q) {
  const io = requestInit(q);
  const timeoutMs = requestTimeout(q, 25000);
  const names = collect((q.filters || {}).dataset, "eq", "in")
    .map((v) => String(v).trim())
    .filter(Boolean);
  if (!names.length) {
    throw new Problem(400, "invalid-query", "A resources query needs a dataset slug", "Filter dataset = '<slug>' (take the slug from canada:catalog#datasets).");
  }
  const rows = [];
  const sources = [];
  for (const name of names.slice(0, 5)) {
    const url = `https://open.canada.ca/data/api/3/action/package_show?id=${encodeURIComponent(name)}`;
    const data = await fetchJson(url, io, timeoutMs);
    sources.push(url);
    const pkgLicence = data.result?.license_id || "";
    for (const r of data.result?.resources || []) {
      rows.push({
        dataset: name,
        title: r.name || r.name_translated?.en || "",
        format: r.format || "",
        media_type: r.mimetype || "",
        url: r.url || "",
        licence: r.license_id || pkgLicence,
        size: Number.isFinite(Number(r.size)) && r.size !== "" && r.size != null ? Number(r.size) : null,
        last_modified: r.last_modified || "",
        datastore_active: Boolean(r.datastore_active),
      });
    }
  }
  const sorted = sortRows(rows, q.order);
  const offset = q.offset || 0;
  const sliced = sorted.slice(offset, offset + q.limit);
  return { rows: sliced, hasMore: offset + sliced.length < sorted.length, sources };
}
