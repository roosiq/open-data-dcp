// Deterministic, bounded schema profiler for tabular asset readers.
//
// Input:
//   profileTable({ columns, rows, issues }, context, options)
//
// - `columns` is preserved exactly, including duplicates and order.
// - `rows` may be arrays aligned to columns or plain objects keyed by name.
//   `undefined` / absent values count as missing; explicit `null` counts as
//   null. Neither is coerced or dropped.
// - `issues` from the reader are carried forward (bounded and sanitized).
// - The returned profile never contains raw sample values or row bodies.
// - `checksum` is SHA-256 over the sorted schema/type information only, so it
//   is stable across row order and column order and changes when inferred
//   types or column names change.
//
// Output shape:
//   {
//     schemaVersion: 1,
//     sampleSize, rowCount, columnCount,
//     complete, truncated,
//     columns: [{
//       name, index, type, types, conflict, conflicts,
//       nullCount, missingCount, nonNullCount,
//       distinct, distinctCapped, distinctLimit
//     }],
//     issues, context, checksum
//   }

export const PROFILE_DEFAULTS = Object.freeze({
  maxRows: 50000,
  maxDistinct: 1000,
  maxIssues: 1000,
});

const INT_RE = /^[+-]?(?:0|[1-9]\d*)$/;
const NUM_RE = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)$/;
const TRUNCATION_CODES = new Set([
  "byte-cap",
  "row-cap",
  "feature-cap",
  "column-cap",
  "issues-truncated",
]);
const RAW_ISSUE_KEYS = new Set([
  "value",
  "values",
  "sample",
  "samples",
  "samplevalue",
  "samplevalues",
  "raw",
  "rawvalue",
  "rowvalues",
  "example",
  "examples",
  "rows",
  "content",
  "body",
]);

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function sha256Hex(value) {
  const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
  const len = bytes.length;
  const bitLen = len * 8;
  const total = (((len + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(total - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  let hex = "";
  for (const byte of out) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeLimit(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.floor(number));
}

function inferStringType(value) {
  if (value === "true" || value === "false") return "boolean";
  if (INT_RE.test(value)) {
    return Number.isFinite(Number(value)) ? "integer" : "string";
  }
  if (NUM_RE.test(value)) {
    return Number.isFinite(Number(value)) ? "number" : "string";
  }
  return "string";
}

function inferType(value) {
  if (value === null) return "null";
  if (value === undefined) return "missing";
  const kind = typeof value;
  if (kind === "boolean") return "boolean";
  if (kind === "number") {
    if (!Number.isFinite(value)) return "number";
    return Number.isInteger(value) ? "integer" : "number";
  }
  if (kind === "bigint") return "integer";
  if (kind === "string") return inferStringType(value);
  if (Array.isArray(value)) return "array";
  if (kind === "object") return "object";
  return "string";
}

function stableStringify(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    if (typeof value === "number" && !Number.isFinite(value)) return JSON.stringify(String(value));
    if (typeof value === "undefined") return '"undefined"';
    return JSON.stringify(value);
  }
  if (seen.has(value)) return '"__cycle__"';
  seen.add(value);
  let result;
  if (Array.isArray(value)) {
    result = `[${value.map((entry) => stableStringify(entry, seen)).join(",")}]`;
  } else {
    const keys = Object.keys(value).sort(compareStrings);
    result = `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(",")}}`;
  }
  seen.delete(value);
  return result;
}

function distinctKey(value) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "undefined") return "undefined";
  if (kind === "number") return `n:${Object.is(value, -0) ? "-0" : String(value)}`;
  if (kind === "string") return `s:${value}`;
  if (kind === "boolean") return `b:${value}`;
  if (kind === "bigint") return `i:${value}`;
  try {
    return `o:${stableStringify(value)}`;
  } catch {
    return `o:${String(value)}`;
  }
}

function sanitizeIssueValue(value, depth = 0) {
  if (depth > 6) return "[truncated]";
  if (Array.isArray(value)) return value.map((entry) => sanitizeIssueValue(entry, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (RAW_ISSUE_KEYS.has(key.toLowerCase())) continue;
      out[key] = sanitizeIssueValue(child, depth + 1);
    }
    return out;
  }
  if (typeof value === "function" || typeof value === "symbol") return String(value);
  return value;
}

function sanitizeIssue(issue) {
  if (!isPlainObject(issue)) return sanitizeIssueValue(issue);
  return sanitizeIssueValue(issue);
}

function normalizeContext(value, depth = 0) {
  if (depth > 8) return null;
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "function" || typeof value === "symbol") return String(value);
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => normalizeContext(entry, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    if (value instanceof Date) return value.toISOString();
    return String(value);
  }
  const out = {};
  for (const key of Object.keys(value).sort(compareStrings)) {
    const child = value[key];
    if (child === undefined) continue;
    out[key] = normalizeContext(child, depth + 1);
  }
  return out;
}

function resolveColumnType(observedTypes) {
  const types = [...observedTypes].sort(compareStrings);
  if (types.length === 0) {
    return { type: "unknown", types, conflict: false, conflicts: [] };
  }
  if (types.length === 1) {
    return { type: types[0], types, conflict: false, conflicts: [] };
  }
  if (types.length === 2 && types.includes("integer") && types.includes("number")) {
    return { type: "number", types, conflict: false, conflicts: [] };
  }
  return { type: "mixed", types, conflict: true, conflicts: types.slice() };
}

function normalizeColumnName(column) {
  if (typeof column === "string") return column;
  if (isPlainObject(column) && typeof column.name === "string") return column.name;
  return String(column);
}

export function profileTable(input, context = {}, options = {}) {
  if (!isPlainObject(input)) throw new TypeError("profileTable input must be an object");
  if (!Array.isArray(input.columns)) throw new TypeError("profileTable input.columns must be an array");
  if (!Array.isArray(input.rows)) throw new TypeError("profileTable input.rows must be an array");

  const contextArg = isPlainObject(context) ? context : {};
  const tableOptions = isPlainObject(input.options) ? input.options : {};
  const opts = { ...PROFILE_DEFAULTS, ...tableOptions };
  for (const key of ["maxRows", "maxDistinct", "maxIssues"]) {
    if (input[key] !== undefined) opts[key] = input[key];
    if (contextArg[key] !== undefined) opts[key] = contextArg[key];
  }
  if (isPlainObject(options)) {
    for (const key of ["maxRows", "maxDistinct", "maxIssues"]) {
      if (options[key] !== undefined) opts[key] = options[key];
    }
  }
  const maxRows = normalizeLimit(opts.maxRows, PROFILE_DEFAULTS.maxRows);
  const maxDistinct = normalizeLimit(opts.maxDistinct, PROFILE_DEFAULTS.maxDistinct);
  const maxIssues = normalizeLimit(opts.maxIssues, PROFILE_DEFAULTS.maxIssues);

  const rawInputIssues = Array.isArray(input.issues) ? input.issues : [];
  const issues = [];
  let suppressedIssues = 0;
  let issueCapHit = false;
  const addIssue = (issue) => {
    if (issues.length < maxIssues) issues.push(issue);
    else suppressedIssues += 1;
  };
  for (const issue of rawInputIssues) {
    if (issues.length < maxIssues) issues.push(sanitizeIssue(issue));
    else {
      suppressedIssues += 1;
      issueCapHit = true;
    }
  }

  const columns = input.columns.map(normalizeColumnName);
  const rows = input.rows;
  const rowCount = rows.length;
  const sampleRows = rows.slice(0, Math.min(rowCount, maxRows));
  const sampleSize = sampleRows.length;

  let truncated = Boolean(input.truncated) || rowCount > maxRows ||
    rawInputIssues.some((issue) => isPlainObject(issue) && TRUNCATION_CODES.has(issue.code));
  if (rowCount > maxRows) {
    addIssue({
      code: "row-cap",
      limit: maxRows,
      totalRows: rowCount,
      message: `Input has ${rowCount} rows; only the first ${maxRows} were profiled.`,
    });
  }

  // Detect duplicate columns without discarding any of them.
  const firstIndexByName = new Map();
  for (let index = 0; index < columns.length; index += 1) {
    const name = columns[index];
    if (firstIndexByName.has(name)) {
      const firstIndex = firstIndexByName.get(name);
      const alreadyReported = rawInputIssues.some((issue) =>
        isPlainObject(issue) &&
        (issue.code === "duplicate-header" || issue.code === "duplicate-column") &&
        issue.name === name &&
        issue.index === index
      );
      if (!alreadyReported) {
        addIssue({
          code: "duplicate-column",
          column: name,
          name,
          index,
          firstIndex,
          message: `Duplicate column "${name}" at index ${index}; first seen at index ${firstIndex}.`,
        });
      }
    } else {
      firstIndexByName.set(name, index);
    }
  }

  const states = columns.map(() => ({
    types: new Set(),
    nullCount: 0,
    missingCount: 0,
    nonNullCount: 0,
    distinctSet: new Set(),
    distinctCapped: false,
  }));

  for (const row of sampleRows) {
    const rowIsArray = Array.isArray(row);
    const rowIsObject = isPlainObject(row);
    for (let index = 0; index < columns.length; index += 1) {
      const state = states[index];
      let present = false;
      let value;
      if (rowIsArray) {
        if (index < row.length) {
          present = true;
          value = row[index];
        }
      } else if (rowIsObject) {
        const name = columns[index];
        if (hasOwn(row, name)) {
          present = true;
          value = row[name];
        }
      }
      if (!present || value === undefined) {
        state.missingCount += 1;
        continue;
      }
      if (value === null) {
        state.nullCount += 1;
        continue;
      }
      state.nonNullCount += 1;
      state.types.add(inferType(value));
      if (!state.distinctCapped) {
        const key = distinctKey(value);
        if (!state.distinctSet.has(key)) {
          if (state.distinctSet.size < maxDistinct) state.distinctSet.add(key);
          else state.distinctCapped = true;
        }
      }
    }
  }

  const columnProfiles = columns.map((name, index) => {
    const state = states[index];
    const resolved = resolveColumnType(state.types);
    return {
      name,
      index,
      type: resolved.type,
      types: resolved.types,
      conflict: resolved.conflict,
      conflicts: resolved.conflicts,
      nullCount: state.nullCount,
      missingCount: state.missingCount,
      nonNullCount: state.nonNullCount,
      distinct: state.distinctSet.size,
      distinctCapped: state.distinctCapped,
      distinctLimit: maxDistinct,
    };
  });

  if (suppressedIssues > 0 || issueCapHit) {
    issues.push({
      code: "issues-truncated",
      limit: maxIssues,
      suppressed: suppressedIssues,
      message: `${suppressedIssues} additional issue(s) were suppressed after the issue cap.`,
    });
  }

  // Checksum covers sorted schema/type information only. Row order,
  // column order, counts, and context do not affect it.
  const schemaInfo = columnProfiles
    .map((column) => ({
      name: column.name,
      type: column.type,
      types: column.types,
      conflict: column.conflict,
    }))
    .sort((left, right) =>
      compareStrings(left.name, right.name) ||
      compareStrings(left.type, right.type) ||
      compareStrings(left.types.join("\u0000"), right.types.join("\u0000")) ||
      compareStrings(String(left.conflict), String(right.conflict))
    );
  const checksum = sha256Hex(stableStringify(schemaInfo));

  const mergedContext = {};
  if (isPlainObject(input.context)) {
    for (const [key, value] of Object.entries(input.context)) mergedContext[key] = value;
  }
  for (const [key, value] of Object.entries(contextArg)) {
    if (key === "maxRows" || key === "maxDistinct" || key === "maxIssues") continue;
    mergedContext[key] = value;
  }
  if (isPlainObject(options)) {
    for (const [key, value] of Object.entries(options.context ?? {})) mergedContext[key] = value;
  }

  const complete = !truncated;

  return {
    schemaVersion: 1,
    sampleSize,
    rowCount,
    columnCount: columns.length,
    complete,
    truncated,
    columns: columnProfiles,
    issues,
    context: normalizeContext(mergedContext),
    checksum,
  };
}

export const profileSchema = profileTable;
export default profileTable;
