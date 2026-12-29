// DataCite adapter: REST JSON:API, nested records exposed as rows.
// API: https://api.datacite.org/dois?query=...&resource-type-id=dataset&page[size]=&page[number]=

import { fetchJson, toArr, yearMatch, sortRows } from "./common.js";

export async function run(ds, view, q) {
  const f = q.filters || {};
  const parts = [];

  for (const c of f.title || []) {
    if (c.op === "contains") {
      const v = String(c.value ?? "").replace(/["\\]/g, " ").trim();
      if (v) parts.push(`titles.title:("${v}")`);
    }
  }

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
  if (gte != null || lte != null) {
    if (gte != null && lte != null) parts.push(`publicationYear:[${gte} TO ${lte}]`);
    else if (gte != null) parts.push(`publicationYear:[${gte} TO *]`);
    else parts.push(`publicationYear:[* TO ${lte}]`);
  }

  const url = new URL("https://api.datacite.org/dois");
  if (parts.length) url.searchParams.set("query", parts.join(" AND "));
  for (const c of f.resource_type || []) {
    if (c.op === "eq" && String(c.value || "").trim()) {
      url.searchParams.set("resource-type-id", String(c.value).trim().toLowerCase());
    }
  }

  const perPage = Math.min(Math.max(1, q.limit), 200);
  const offset = q.offset || 0;
  const page = Math.floor(offset / perPage) + 1;
  const skip = offset % perPage;
  url.searchParams.set("page[size]", String(perPage));
  url.searchParams.set("page[number]", String(page));

  // DataCite's query endpoint is slow (7-13 s observed); allow more than the 15 s default.
  const data = await fetchJson(url.toString(), {}, 25000);
  const items = data.data || [];
  let rows = items.map((it) => {
    const a = it.attributes || {};
    const rightsList = Array.isArray(a.rightsList) ? a.rightsList : [];
    const creators = Array.isArray(a.creators) ? a.creators : [];
    return {
      doi: a.doi || it.id || "",
      title: Array.isArray(a.titles) && a.titles[0] ? a.titles[0].title || "" : "",
      year: a.publicationYear != null ? Number(a.publicationYear) : null,
      publisher: a.publisher || a.client?.name || a.provider?.name || "",
      resource_type: a.types?.resourceTypeGeneral || a.types?.resourceType || "",
      rights: rightsList.map((r) => r.rights || r.rightsUri || "").filter(Boolean).join("; "),
      version: a.version || "",
      creator: creators[0]?.name || "",
      url: a.url || "",
    };
  });

  const yearConds = f.year || [];
  const titleConds = (f.title || []).filter((c) => c.op === "contains");
  rows = rows.filter(
    (r) =>
      yearMatch(r.year, yearConds) &&
      titleConds.every((c) => r.title.toLowerCase().includes(String(c.value).toLowerCase()))
  );
  rows = sortRows(rows, q.order);

  const sliced = rows.slice(skip, skip + q.limit);
  const total = data.meta?.total ?? null;
  const hasMore = total != null ? offset + sliced.length < total : sliced.length === q.limit;
  return { rows: sliced, hasMore, sources: [url.toString()] };
}
