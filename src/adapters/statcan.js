// Statistics Canada WDS cube catalogue adapter.
// Source: GET https://www150.statcan.gc.ca/t1/wds/rest/getAllCubesListLite (~8,276 tables, ~5 MB, no upstream filters).
// Filters and paging are applied locally over the cached list.

import { fetchJson, sortRows, textMatch } from "./common.js";

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function mapCube(c) {
  return {
    product_id: toInt(c.productId),
    cansim_id: c.cansimId || "",
    title: c.cubeTitleEn || "",
    frequency_code: toInt(c.frequencyCode),
    start_date: c.cubeStartDate ? String(c.cubeStartDate).slice(0, 10) : "",
    end_date: c.cubeEndDate ? String(c.cubeEndDate).slice(0, 10) : "",
    released: c.issueDate ? String(c.issueDate).slice(0, 10) : "",
    subject_code: toInt(c.subjectCode),
    survey_code: toInt(c.surveyCode),
    archived: toInt(c.archived),
    landing: c.productId ? `https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=${c.productId}` : "https://www150.statcan.gc.ca/",
  };
}

function matchNum(value, conds) {
  for (const c of conds || []) {
    const v = Number(c.value);
    if (c.op === "eq" && value !== v) return false;
    if (c.op === "in" && !(Array.isArray(c.value) ? c.value : [c.value]).some((x) => Number(x) === value)) return false;
  }
  return true;
}

export async function run(ds, view, q) {
  const f = q.filters || {};
  const data = await fetchJson("https://www150.statcan.gc.ca/t1/wds/rest/getAllCubesListLite", {}, 30000);
  let rows = (Array.isArray(data) ? data : []).map(mapCube);
  rows = rows.filter(
    (r) =>
      textMatch(r.title, f.title || []) &&
      matchNum(r.frequency_code, f.frequency_code || []) &&
      matchNum(r.subject_code, f.subject_code || []) &&
      matchNum(r.survey_code, f.survey_code || []) &&
      matchNum(r.archived, f.archived || [])
  );
  rows = sortRows(rows, q.order);
  const offset = q.offset || 0;
  const sliced = rows.slice(offset, offset + q.limit);
  return {
    rows: sliced,
    hasMore: offset + sliced.length < rows.length,
    sources: ["https://www150.statcan.gc.ca/t1/wds/rest/getAllCubesListLite"],
  };
}
