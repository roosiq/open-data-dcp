// Data.europa.eu (EU open data portal, aggregated EU + national + regional catalogs) adapter.
// API: GET https://data.europa.eu/api/hub/search/search?q=&limit=&page=&filter=dataset

import { Problem } from "../lib.js";
import { fetchJson, collect, sortRows } from "./common.js";

function firstUrl(v) {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    for (const x of v) {
      const u = firstUrl(x);
      if (u) return u;
    }
    return "";
  }
  if (typeof v === "object") return v.resource || v.access_url || v.url || v.id || "";
  return "";
}

function pickEn(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return pickEn(v[0]);
  if (typeof v === "object") return v.en || v.label || (Object.values(v).find((x) => typeof x === "string") ?? "");
  return String(v);
}

export function mapItem(it) {
  const dists = Array.isArray(it.distributions) ? it.distributions : [];
  const lic = dists.map((d) => pickEn(d?.license?.label) || pickEn(d?.license?.id)).find(Boolean) || "";
  const cat = it.catalog || {};
  return {
    id: it.id || "",
    title: pickEn(it.title),
    publisher: it.publisher?.name || pickEn(it.publisher) || "",
    catalog: pickEn(cat.title) || cat.id || "",
    country: it.country?.label || "",
    licence: lic,
    modified: it.modified || it.catalog_record?.modified || "",
    landing: firstUrl(it.landing_page) || (it.id ? `https://data.europa.eu/data/datasets/${it.id}` : "https://data.europa.eu/"),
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
  if (view.name === "distributions") return distributions(view, q);
  const io = requestInit(q);
  const timeoutMs = requestTimeout(q, 30000);
  const f = q.filters || {};
  const qtext = (f.title || [])
    .filter((c) => c.op === "contains")
    .map((c) => String(c.value).trim())
    .filter(Boolean)
    .join(" ");

  const perPage = Math.min(Math.max(1, q.limit), 20);
  const offset = q.offset || 0;
  const page = Math.floor(offset / perPage) + 1;
  const skip = offset % perPage;

  const url = new URL("https://data.europa.eu/api/hub/search/search");
  url.searchParams.set("q", qtext);
  url.searchParams.set("limit", String(perPage));
  url.searchParams.set("page", String(page));
  url.searchParams.set("filter", "dataset");

  const data = await fetchJson(url.toString(), io, timeoutMs);
  const result = data.result || {};
  // `title contains` is pushed down as the portal's own full-text search (q).
  const rows = (result.results || []).map(mapItem);
  const sliced = rows.slice(skip, skip + q.limit);
  const total = typeof result.count === "number" ? result.count : null;
  const hasMore = total != null ? offset + sliced.length < total : sliced.length === q.limit;
  return { rows: sliced, hasMore, sources: [url.toString()] };
}

function pickFormat(f) {
  if (!f) return "";
  if (typeof f === "string") return f;
  const t = (f.format_types || [])[0];
  return (t && (pickEn(t.label) || t.id)) || pickEn(f.label) || f.resource || "";
}

async function distributions(view, q) {
  const io = requestInit(q);
  const timeoutMs = requestTimeout(q, 30000);
  const ids = collect((q.filters || {}).dataset, "eq", "in")
    .map((v) => String(v).trim())
    .filter(Boolean);
  if (!ids.length) {
    throw new Problem(400, "invalid-query", "A distributions query needs a dataset id", "Filter dataset = '<id>' (take the id from europa:catalog#datasets).");
  }
  const rows = [];
  const sources = [];
  for (const id of ids.slice(0, 5)) {
    const url = new URL("https://data.europa.eu/api/hub/search/search");
    url.searchParams.set("q", id);
    url.searchParams.set("limit", "5");
    url.searchParams.set("filter", "dataset");
    const data = await fetchJson(url.toString(), io, timeoutMs);
    sources.push(url.toString());
    const rec = (data.result?.results || []).find((r) => r.id === id);
    if (!rec) continue;
    for (const d of rec.distributions || []) {
      rows.push({
        dataset: id,
        title: pickEn(d.title) || "",
        url: firstUrl(d.download_url) || firstUrl(d.access_url) || "",
        access_url: firstUrl(d.access_url) || "",
        format: pickFormat(d.format),
        media_type: d.media_type || "",
        licence: pickEn(d.license?.label) || pickEn(d.license?.id) || "",
        modified: d.modified || "",
      });
    }
  }
  const sorted = sortRows(rows, q.order);
  const offset = q.offset || 0;
  const sliced = sorted.slice(offset, offset + q.limit);
  return { rows: sliced, hasMore: offset + sliced.length < sorted.length, sources };
}
