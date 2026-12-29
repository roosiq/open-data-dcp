// Eurostat adapter: SDMX dissemination API returning JSON-stat (table shape).

import { Problem } from "../lib.js";
import { fetchJson, collect, yearMatch, sortRows } from "./common.js";

export async function run(ds, view, q) {
  const f = q.filters || {};
  const geos = [...collect(f.geo, "eq"), ...collect(f.geo, "in")]
    .map((v) => String(v).trim().toUpperCase())
    .filter(Boolean);

  const url = new URL(`https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/${view.params.dataset}`);
  url.searchParams.set("format", "JSON");
  url.searchParams.set("lang", "EN");
  url.searchParams.set("indic_de", view.params.indic_de);
  for (const g of geos) url.searchParams.append("geo", g);

  const data = await fetchJson(url.toString());
  const rows = decodeJsonStat(data);

  let out = rows.filter((r) => {
    if (geos.length && !geos.includes(String(r.geo).toUpperCase())) return false;
    return yearMatch(r.year, f.year || []);
  });
  out = sortRows(out, q.order);

  const offset = q.offset || 0;
  const sliced = out.slice(offset, offset + q.limit);
  return { rows: sliced, hasMore: offset + sliced.length < out.length, sources: [url.toString()] };
}

/** Turn a JSON-stat 2.0 response into rows: {geo, geo_name, year, value}. */
export function decodeJsonStat(data) {
  const dims = data.id || [];
  const sizes = data.size || [];
  if (!dims.length) {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", "Eurostat returned an unexpected JSON-stat shape.");
  }
  const strides = dims.map((_, i) => sizes.slice(i + 1).reduce((a, b) => a * b, 1));
  const codesAt = dims.map((d, i) => {
    const cat = data.dimension?.[d]?.category || {};
    const idx = cat.index || {};
    const arr = new Array(sizes[i] || 0);
    for (const [code, pos] of Object.entries(idx)) arr[pos] = code;
    return arr;
  });
  const geoIdx = dims.indexOf("geo");
  const timeIdx = dims.indexOf("time");
  const geoLabels = data.dimension?.geo?.category?.label || {};
  const rows = [];
  for (const [key, val] of Object.entries(data.value || {})) {
    const n = Number(key);
    const coord = dims.map((_, i) => Math.floor(n / strides[i]) % (sizes[i] || 1));
    const geo = geoIdx >= 0 ? codesAt[geoIdx][coord[geoIdx]] : "";
    const time = timeIdx >= 0 ? codesAt[timeIdx][coord[timeIdx]] : "";
    rows.push({
      geo,
      geo_name: geoLabels[geo] ?? geo,
      year: Number(time),
      value: typeof val === "number" ? val : Number(val),
    });
  }
  return rows;
}
