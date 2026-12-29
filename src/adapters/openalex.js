// OpenAlex adapter: REST JSON, nested shape exposed as rows with dotted columns.

import { fetchJson, toArr, yearMatch, sortRows } from "./common.js";

export async function run(ds, view, q, env) {
  const f = q.filters || {};
  const url = new URL("https://api.openalex.org/works");
  url.searchParams.set("select", "id,title,publication_year,cited_by_count,doi,open_access");
  // Keyless requests share a small daily budget per network IP; a free key lifts it.
  if (env && env.OPENALEX_API_KEY) url.searchParams.set("api_key", String(env.OPENALEX_API_KEY));

  for (const c of f.title || []) {
    if (c.op === "contains" && String(c.value || "").trim()) url.searchParams.set("search", String(c.value).trim());
  }

  const filters = [];
  let gte = null;
  let lte = null;
  const exactYears = [];
  for (const c of f.year || []) {
    if (c.op === "eq") exactYears.push(Number(c.value));
    if (c.op === "in") exactYears.push(...toArr(c.value).map(Number));
    if (c.op === "gte") gte = gte == null ? Number(c.value) : Math.max(gte, Number(c.value));
    if (c.op === "lte") lte = lte == null ? Number(c.value) : Math.min(lte, Number(c.value));
  }
  if (exactYears.length) {
    gte = Math.min(...exactYears);
    lte = Math.max(...exactYears);
  }
  if (gte != null || lte != null) filters.push(`publication_year:${gte ?? 1000}-${lte ?? 2100}`);
  for (const c of f.is_oa || []) {
    if (c.op === "eq") filters.push(`is_oa:${c.value === true || c.value === "true"}`);
  }
  if (filters.length) url.searchParams.set("filter", filters.join(","));

  const perPage = Math.min(Math.max(1, q.limit), 200);
  const offset = q.offset || 0;
  const page = Math.floor(offset / perPage) + 1;
  const skip = offset % perPage;
  url.searchParams.set("per-page", String(perPage));
  url.searchParams.set("page", String(page));

  const data = await fetchJson(url.toString());
  const results = data.results || [];
  let rows = results.map((r) => ({
    id: r.id,
    title: r.title ?? "",
    year: r.publication_year ?? null,
    citations: r.cited_by_count ?? null,
    doi: r.doi ?? null,
    is_oa: r.open_access?.is_oa ?? null,
    open_access: r.open_access ?? null,
  }));
  rows = rows.filter((r) => yearMatch(r.year, f.year || []));
  for (const c of f.is_oa || []) {
    if (c.op === "eq") rows = rows.filter((r) => r.is_oa === (c.value === true || c.value === "true"));
  }
  rows = sortRows(rows, q.order);

  const sliced = rows.slice(skip, skip + q.limit);
  const total = data.meta?.count ?? null;
  const nextOffset = offset + sliced.length;
  const hasMore = total != null ? nextOffset < total : sliced.length === q.limit;
  return { rows: sliced, hasMore, sources: [url.toString()] };
}
