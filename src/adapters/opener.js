// Opener adapter: an ephemeral table that came from POST /dcp/open.
// The parsed table travels on the resolved dataset object (ds._table).

import { Problem } from "../lib.js";
import { filterRows, sortRows } from "./common.js";

export async function run(ds, view, q) {
  const table = ds._table;
  if (!table) throw new Problem(500, "internal-error", "Internal error", "The opened resource table was not loaded.");
  const columns = table.columns || [];
  const objects = table.rows.map((r) => {
    const o = {};
    columns.forEach((c, i) => {
      o[c.name] = r[i] === undefined ? null : r[i];
    });
    return o;
  });
  let out = filterRows(objects, q.filters || {}, columns);
  out = sortRows(out, q.order);
  const offset = q.offset || 0;
  const sliced = out.slice(offset, offset + q.limit);
  return {
    rows: sliced,
    hasMore: offset + sliced.length < out.length,
    sources: [table.source?.url].filter(Boolean),
  };
}
