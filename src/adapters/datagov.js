// Data.gov (US federal/state/local/tribal) catalog adapter.
// API: GET https://catalog.data.gov/search?q=&per_page=&after=<cursor>  (keyless JSON search)
// Pagination is cursor-based ("after"); to honour an offset we walk pages and slice.

import { Problem } from "../lib.js";
import { fetchJson, sortRows, collect } from "./common.js";

function firstStr(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length) return firstStr(v[0]);
  if (v && typeof v === "object") return v.label || v.name || v.title || "";
  return "";
}

export function mapItem(it) {
  const dcat = it.dcat || {};
  return {
    slug: it.slug || "",
    title: it.title || dcat.title || "",
    publisher: typeof it.publisher === "string" ? it.publisher : it.publisher?.name || it.organization?.name || dcat.publisher?.name || "",
    theme: firstStr(it.theme) || firstStr(dcat.theme),
    licence: firstStr(dcat.license) || firstStr(it.license),
    modified: dcat.modified || it.last_harvested_date || "",
    landing: it.slug ? `https://catalog.data.gov/dataset/${it.slug}` : "https://catalog.data.gov/",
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

  const perPage = Math.min(Math.max(1, q.limit), 50);
  const offset = q.offset || 0;
  const want = offset + q.limit;
  let after = null;
  let collected = [];
  const sources = [];

  for (let guard = 0; guard < 25 && collected.length < want; guard++) {
    const url = new URL("https://catalog.data.gov/search");
    url.searchParams.set("q", qtext);
    url.searchParams.set("per_page", String(perPage));
    if (after) url.searchParams.set("after", after);
    const data = await fetchJson(url.toString(), io, timeoutMs);
    sources.push(url.toString());
    const items = data.results || [];
    collected.push(...items.map(mapItem));
    if (!data.after || items.length < perPage) {
      after = null;
      break;
    }
    after = data.after;
  }

  const rows = sortRows(collected, q.order);
  const sliced = rows.slice(offset, offset + q.limit);
  const hasMore = Boolean(after) && collected.length >= want;
  return { rows: sliced, hasMore, sources };
}

async function resources(view, q) {
  const io = requestInit(q);
  const timeoutMs = requestTimeout(q, 25000);
  const slugs = collect((q.filters || {}).dataset, "eq", "in")
    .map((v) => String(v).trim())
    .filter(Boolean);
  if (!slugs.length) {
    throw new Problem(400, "invalid-query", "A resources query needs a dataset slug", "Filter dataset = '<slug>' (take the slug from usgov:catalog#datasets).");
  }
  const rows = [];
  const sources = [];
  for (const slug of slugs.slice(0, 5)) {
    const url = `https://catalog.data.gov/api/dataset/${encodeURIComponent(slug)}`;
    const data = await fetchJson(url, io, timeoutMs);
    sources.push(url);
    const it = (data.results || [])[0];
    if (!it) continue;
    const dcat = it.dcat || {};
    for (const d of dcat.distribution || []) {
      rows.push({
        dataset: slug,
        title: d.title || it.title || "",
        url: d.downloadURL || d.accessURL || "",
        access_url: d.accessURL || "",
        media_type: d.mediaType || "",
        format: d.format || "",
        licence: d.license || dcat.license || "",
        description: d.description || "",
      });
    }
  }
  const sorted = sortRows(rows, q.order);
  const offset = q.offset || 0;
  const sliced = sorted.slice(offset, offset + q.limit);
  return { rows: sliced, hasMore: offset + sliced.length < sorted.length, sources };
}
