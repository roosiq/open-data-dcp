// World Bank adapter: REST JSON, table shape.
// API: https://api.worldbank.org/v2/country/{ISO3;ISO3|all}/indicator/{code}?format=json&date=from:to&page&per_page

import { Problem } from "../lib.js";
import { fetchJson, collect, yearMatch, sortRows } from "./common.js";

export async function run(ds, view, q) {
  const f = q.filters || {};
  const countryVals = [...collect(f.country, "eq"), ...collect(f.country, "in")]
    .map((v) => String(v).trim().toUpperCase())
    .filter(Boolean)
    .map((c) => encodeURIComponent(c));

  const yearConds = f.year || [];
  let gte = null;
  let lte = null;
  const exactYears = [];
  for (const c of yearConds) {
    if (c.op === "eq") exactYears.push(Number(c.value));
    if (c.op === "in") exactYears.push(...(Array.isArray(c.value) ? c.value : [c.value]).map(Number));
    if (c.op === "gte") gte = gte == null ? Number(c.value) : Math.max(gte, Number(c.value));
    if (c.op === "lte") lte = lte == null ? Number(c.value) : Math.min(lte, Number(c.value));
  }

  let dateParam = "";
  if (exactYears.length) {
    dateParam = `${Math.min(...exactYears)}:${Math.max(...exactYears)}`;
  } else if (gte != null || lte != null) {
    dateParam = `${gte ?? 1960}:${lte ?? 2026}`;
  }

  const countries = countryVals.length ? countryVals.join(";") : "all";
  const perPage = 1000;
  const offset = q.offset || 0;
  const page = Math.floor(offset / perPage) + 1;
  const skip = offset % perPage;

  const url = new URL(`https://api.worldbank.org/v2/country/${countries}/indicator/${encodeURIComponent(view.params.indicator)}`);
  url.searchParams.set("format", "json");
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", String(perPage));
  if (dateParam) url.searchParams.set("date", dateParam);

  const data = await fetchJson(url.toString());
  if (!Array.isArray(data) || data.length < 2 || !Array.isArray(data[1])) {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", "World Bank API returned an unexpected shape.", { upstream: url.toString() });
  }
  const meta = data[0] || {};
  const items = data[1] || [];

  let rows = items.map((r) => ({
    country: r.countryiso3code || r.country?.id || "",
    country_name: r.country?.value ?? "",
    year: Number(r.date),
    value: r.value,
  }));
  rows = rows.filter((r) => yearMatch(r.year, yearConds));
  rows = sortRows(rows, q.order);

  const sliced = rows.slice(skip, skip + q.limit);
  const morePages = typeof meta.pages === "number" && meta.pages > page;
  const hasMore = Boolean(morePages || skip + sliced.length < rows.length);
  return { rows: sliced, hasMore, sources: [url.toString()] };
}
