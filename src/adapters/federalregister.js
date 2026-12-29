// US Federal Register documents adapter.
// API: GET https://www.federalregister.gov/api/v1/documents.json (keyless JSON)

import { fetchJson, toArr, sortRows } from "./common.js";

const FIELDS = ["document_number", "title", "type", "publication_date", "agencies", "citation", "html_url"];

export function mapDoc(d) {
  const agencies = Array.isArray(d.agencies) ? d.agencies : [];
  const first = agencies[0] || {};
  return {
    document_number: d.document_number || "",
    title: d.title || "",
    type: d.type || "",
    publication_date: d.publication_date || "",
    year: d.publication_date ? Number(String(d.publication_date).slice(0, 4)) : null,
    agency: first.name || first.raw_name || "",
    citation: d.citation || "",
    html_url: d.html_url || (d.document_number ? `https://www.federalregister.gov/d/${d.document_number}` : ""),
  };
}

function yearCond(c) {
  const list = toArr(c.value).map(Number).filter(Number.isFinite);
  if (!list.length) return null;
  if (c.op === "eq" || c.op === "in") return { gte: Math.min(...list), lte: Math.max(...list) };
  if (c.op === "gte" || c.op === "gt") return { gte: Math.min(...list) };
  if (c.op === "lte" || c.op === "lt") return { lte: Math.max(...list) };
  return null;
}

export async function run(ds, view, q) {
  const f = q.filters || {};
  const term = (f.title || [])
    .filter((c) => c.op === "contains")
    .map((c) => String(c.value).trim())
    .filter(Boolean)
    .join(" ");

  const perPage = Math.min(Math.max(1, q.limit), 200);
  const offset = q.offset || 0;
  const page = Math.floor(offset / perPage) + 1;
  const skip = offset % perPage;

  let minYear = null;
  let maxYear = null;
  for (const c of f.year || []) {
    const y = yearCond(c);
    if (!y) continue;
    if (y.gte != null) minYear = minYear == null ? y.gte : Math.max(minYear, y.gte);
    if (y.lte != null) maxYear = maxYear == null ? y.lte : Math.min(maxYear, y.lte);
  }

  const url = new URL("https://www.federalregister.gov/api/v1/documents.json");
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(page));
  url.searchParams.set("order", "newest");
  if (term) url.searchParams.set("conditions[term]", term);
  for (const c of f.type || []) {
    for (const v of toArr(c.value)) url.searchParams.append("conditions[type][]", String(v).toUpperCase());
  }
  if (minYear != null) url.searchParams.set("conditions[publication_date][gte]", `${minYear}-01-01`);
  if (maxYear != null) url.searchParams.set("conditions[publication_date][lte]", `${maxYear}-12-31`);
  for (const field of FIELDS) url.searchParams.append("fields[]", field);

  const data = await fetchJson(url.toString(), {}, 25000);
  let rows = (data.results || []).map(mapDoc);
  // `title contains` is pushed down as the portal's term search (conditions[term]).
  rows = rows.filter(
    (r) => !f.year || !f.year.length || ((minYear == null || r.year >= minYear) && (maxYear == null || r.year <= maxYear))
  );
  rows = sortRows(rows, q.order);
  const sliced = rows.slice(skip, skip + q.limit);
  const count = typeof data.count === "number" ? data.count : null;
  const hasMore = count != null ? offset + sliced.length < count : sliced.length === q.limit;
  return { rows: sliced, hasMore, sources: [url.toString()] };
}
