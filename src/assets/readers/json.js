// Generic JSON / NDJSON table reader.
//
// parseJsonTable(bytesOrText, options) -> {
//   columns: [names],
//   rows: [[values]],
//   totalRows,
//   truncated,
//   issues,
// }
//
// Supported shapes:
//   1. Top-level array of objects (stable first-seen field order union).
//   2. Top-level object with a single unambiguous array-of-objects column, or
//      an explicit options.path / options.tablePath (dot path or segment array).
//   3. NDJSON (one JSON object per line), auto-detected when whole-document
//      JSON parsing fails, or forced with options.format === 'ndjson' /
//      options.ndjson === true.
//
// Missing fields are returned as null. Nested objects/arrays are stored as
// JSON strings and reported with a 'nested-value' issue rather than silently
// flattened. Caps (rows, columns, bytes, issue count) are reported on the
// returned table; parsing never throws for malformed input.

const DEFAULT_LIMITS = Object.freeze({
  maxRows: 50000,
  maxColumns: 60,
  maxBytes: 12 * 1024 * 1024,
  maxIssues: 100,
});

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function proposedInt(value, fallback, { allowZero = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const int = Math.floor(n);
  if (allowZero ? int < 0 : int < 1) return fallback;
  return int;
}

function normalizeLimitOptions(options) {
  const opts = isPlainObject(options) ? options : {};
  const nested = isPlainObject(opts.limits) ? opts.limits : {};
  return {
    maxRows: proposedInt(
      opts.maxRows ?? nested.maxRows ?? nested.rows,
      DEFAULT_LIMITS.maxRows
    ),
    maxColumns: proposedInt(
      opts.maxColumns ?? nested.maxColumns ?? nested.columns,
      DEFAULT_LIMITS.maxColumns
    ),
    maxBytes: proposedInt(
      opts.maxBytes ?? nested.maxBytes ?? nested.bytes,
      DEFAULT_LIMITS.maxBytes
    ),
    maxIssues: proposedInt(
      opts.maxIssues ?? nested.maxIssues ?? nested.issues,
      DEFAULT_LIMITS.maxIssues,
      { allowZero: true }
    ),
  };
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function resolvePath(root, path) {
  const segments = Array.isArray(path)
    ? path.map((part) => String(part))
    : String(path).split('.').filter((part) => part !== '');
  let current = root;
  for (const segment of segments) {
    if (current === null || current === undefined) {
      return { found: false, segment };
    }
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      const idx = Number(segment);
      if (idx < 0 || idx >= current.length) return { found: false, segment };
      current = current[idx];
      continue;
    }
    if (isPlainObject(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
      continue;
    }
    return { found: false, segment };
  }
  return { found: true, value: current };
}

function parseNdjsonLines(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const records = [];
  const issues = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw.trim() === '') continue;
    const lineNumber = i + 1;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      issues.push({
        code: 'malformed-line',
        message: `Line ${lineNumber} is not valid JSON: ${err.message}`,
        line: lineNumber,
      });
      continue;
    }
    if (!isPlainObject(parsed)) {
      issues.push({
        code: 'non-object-line',
        message: `Line ${lineNumber} is not a JSON object and cannot form a table row.`,
        line: lineNumber,
        valueType: Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed,
      });
      continue;
    }
    records.push(parsed);
  }
  return { records, issues };
}

function serializeNestedValue(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : text;
  } catch {
    return String(value);
  }
}

function buildTableFromRecords(records, limits, addIssue) {
  const totalRows = records.length;
  let truncated = false;

  let work = records;
  if (records.length > limits.maxRows) {
    work = records.slice(0, limits.maxRows);
    truncated = true;
    addIssue({
      code: 'row-limit',
      message: `Row limit of ${limits.maxRows} reached; ${records.length - limits.maxRows} rows omitted.`,
      limit: limits.maxRows,
      omitted: records.length - limits.maxRows,
      totalRows,
    });
  }

  const columns = [];
  const columnIndex = new Map();
  const omittedColumns = new Set();
  for (const record of work) {
    for (const key of Object.keys(record)) {
      if (columnIndex.has(key)) continue;
      if (columns.length >= limits.maxColumns) {
        omittedColumns.add(key);
        continue;
      }
      columnIndex.set(key, columns.length);
      columns.push(key);
    }
  }
  if (omittedColumns.size > 0) {
    truncated = true;
    const omittedList = [...omittedColumns];
    addIssue({
      code: 'column-limit',
      message: `Column limit of ${limits.maxColumns} reached; ${omittedList.length} fields omitted.`,
      limit: limits.maxColumns,
      omittedCount: omittedList.length,
      omittedColumns: omittedList.slice(0, 10),
    });
  }

  const rows = [];
  for (let r = 0; r < work.length; r += 1) {
    const record = work[r];
    const row = new Array(columns.length);
    for (let c = 0; c < columns.length; c += 1) {
      const key = columns[c];
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        row[c] = null;
        continue;
      }
      const value = record[key];
      if (value === null || value === undefined) {
        row[c] = null;
        continue;
      }
      if (typeof value === 'object') {
        row[c] = serializeNestedValue(value);
        const kind = Array.isArray(value) ? 'array' : 'object';
        addIssue({
          code: 'nested-value',
          message: `Column "${key}" row ${r} contains a nested ${kind}; stored as a JSON string.`,
          column: key,
          row: r,
          valueType: kind,
        });
        continue;
      }
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        row[c] = value;
      } else {
        row[c] = String(value);
      }
    }
    rows.push(row);
  }

  return { columns, rows, totalRows, truncated };
}

function buildTableFromArray(array, limits, addIssue) {
  if (array.length === 0) {
    return { columns: [], rows: [], totalRows: 0, truncated: false };
  }
  if (array.every(isPlainObject)) {
    return buildTableFromRecords(array, limits, addIssue);
  }
  const objects = [];
  for (let i = 0; i < array.length; i += 1) {
    const item = array[i];
    if (isPlainObject(item)) {
      objects.push(item);
      continue;
    }
    addIssue({
      code: 'non-object-row',
      message: `Row ${i} is not a JSON object and was skipped.`,
      row: i,
      valueType: Array.isArray(item) ? 'array' : item === null ? 'null' : typeof item,
    });
  }
  if (objects.length === 0) {
    return { columns: [], rows: [], totalRows: 0, truncated: false };
  }
  return buildTableFromRecords(objects, limits, addIssue);
}

function buildTableFromObject(root, path, limits, addIssue) {
  const hasPath = path !== undefined && path !== null &&
    (Array.isArray(path) ? path.length > 0 : String(path).trim() !== '');

  if (hasPath) {
    const resolved = resolvePath(root, path);
    if (!resolved.found) {
      addIssue({
        code: 'path-not-found',
        message: `No value found at path "${Array.isArray(path) ? path.join('.') : path}".`,
        path,
        segment: resolved.segment,
      });
      return { columns: [], rows: [], totalRows: 0, truncated: false };
    }
    if (!Array.isArray(resolved.value)) {
      addIssue({
        code: 'not-an-array',
        message: `The value at path "${Array.isArray(path) ? path.join('.') : path}" is not an array.`,
        path,
      });
      return { columns: [], rows: [], totalRows: 0, truncated: false };
    }
    return buildTableFromArray(resolved.value, limits, addIssue);
  }

  const arrayKeys = Object.keys(root).filter((key) => Array.isArray(root[key]));
  if (arrayKeys.length === 0) {
    addIssue({
      code: 'unsupported-shape',
      message: 'Top-level object has no array field containing table records.',
    });
    return { columns: [], rows: [], totalRows: 0, truncated: false };
  }

  const objectArrayKeys = arrayKeys.filter((key) => root[key].every(isPlainObject));
  const nonEmptyObjectArrayKeys = objectArrayKeys.filter((key) => root[key].length > 0);

  if (nonEmptyObjectArrayKeys.length === 1) {
    return buildTableFromArray(root[nonEmptyObjectArrayKeys[0]], limits, addIssue);
  }
  if (nonEmptyObjectArrayKeys.length > 1) {
    addIssue({
      code: 'ambiguous-array',
      message: `Top-level object has multiple array-of-object fields (${nonEmptyObjectArrayKeys.join(', ')}); specify options.path.`,
      arrays: nonEmptyObjectArrayKeys,
    });
    return { columns: [], rows: [], totalRows: 0, truncated: false };
  }
  // No non-empty array of objects: allow a single empty array field as an
  // explicitly unambiguous empty table.
  if (objectArrayKeys.length === 1) {
    return buildTableFromArray(root[objectArrayKeys[0]], limits, addIssue);
  }
  if (objectArrayKeys.length > 1) {
    addIssue({
      code: 'ambiguous-array',
      message: `Top-level object has multiple array fields (${objectArrayKeys.join(', ')}); specify options.path.`,
      arrays: objectArrayKeys,
    });
    return { columns: [], rows: [], totalRows: 0, truncated: false };
  }
  addIssue({
    code: 'unsupported-shape',
    message: `Top-level object array field(s) do not contain objects: ${arrayKeys.join(', ')}.`,
    arrays: arrayKeys,
  });
  return { columns: [], rows: [], totalRows: 0, truncated: false };
}

/**
 * Parse JSON or NDJSON bytes/text into a table.
 *
 * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView} bytesOrText
 * @param {object} [options]
 * @param {string|string[]} [options.path] Explicit path to the table array.
 * @param {string|string[]} [options.tablePath] Alias for options.path.
 * @param {string} [options.format] 'ndjson' forces line-delimited parsing.
 * @param {boolean} [options.ndjson] True forces line-delimited parsing.
 * @param {number} [options.maxRows]
 * @param {number} [options.maxColumns]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxIssues]
 * @param {object} [options.limits] Nested { maxRows, maxColumns, maxBytes, maxIssues }.
 */
export function parseJsonTable(bytesOrText, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const limits = normalizeLimitOptions(opts);
  const issues = [];
  let droppedIssues = 0;

  const addIssue = (issue) => {
    if (issues.length < limits.maxIssues) {
      issues.push(issue);
      return true;
    }
    droppedIssues += 1;
    return false;
  };

  const finish = (table) => {
    if (droppedIssues > 0) {
      issues.push({
        code: 'issue-limit',
        message: `Issue limit of ${limits.maxIssues} reached; ${droppedIssues} additional issues omitted.`,
        limit: limits.maxIssues,
        omitted: droppedIssues,
      });
    }
    return {
      columns: table.columns,
      rows: table.rows,
      totalRows: table.totalRows,
      truncated: table.truncated === true,
      issues,
    };
  };

  const empty = (truncated = false) => ({
    columns: [],
    rows: [],
    totalRows: 0,
    truncated,
  });

  let bytes = null;
  let byteTruncated = false;
  if (typeof bytesOrText === 'string') {
    bytes = TEXT_ENCODER.encode(bytesOrText);
  } else {
    bytes = toUint8Array(bytesOrText);
  }
  if (!bytes) {
    addIssue({
      code: 'invalid-input',
      message: 'Input must be a string or byte buffer.',
    });
    return finish(empty(false));
  }
  if (bytes.byteLength > limits.maxBytes) {
    const originalBytes = bytes.byteLength;
    bytes = bytes.subarray(0, limits.maxBytes);
    byteTruncated = true;
    addIssue({
      code: 'byte-limit',
      message: `Byte limit of ${limits.maxBytes} reached; input truncated from ${originalBytes} bytes.`,
      limit: limits.maxBytes,
      bytes: originalBytes,
    });
  }

  const text = TEXT_DECODER.decode(bytes).replace(/^\uFEFF/, '');
  if (text.trim() === '') return finish(empty(byteTruncated));

  const forceNdjson = opts.ndjson === true ||
    String(opts.format ?? opts.kind ?? '').trim().toLowerCase() === 'ndjson';
  if (forceNdjson) {
    const { records, issues: lineIssues } = parseNdjsonLines(text);
    for (const issue of lineIssues) addIssue(issue);
    const table = buildTableFromRecords(records, limits, addIssue);
    return finish({ ...table, truncated: table.truncated || byteTruncated });
  }

  let parsed;
  let parseError = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    parseError = err;
  }

  if (parseError === null) {
    if (Array.isArray(parsed)) {
      const table = buildTableFromArray(parsed, limits, addIssue);
      return finish({ ...table, truncated: table.truncated || byteTruncated });
    }
    if (isPlainObject(parsed)) {
      const path = opts.path ?? opts.tablePath;
      const table = buildTableFromObject(parsed, path, limits, addIssue);
      return finish({ ...table, truncated: table.truncated || byteTruncated });
    }
    addIssue({
      code: 'unsupported-shape',
      message: 'Top-level JSON value is not an array or an object.',
      valueType: Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed,
    });
    return finish(empty(byteTruncated));
  }

  // Whole-document JSON.parse failed. Try NDJSON when there is more than one
  // non-empty line and at least one line yields a JSON object.
  const nonEmptyLineCount = text.split(/\r\n|\n|\r/).filter((line) => line.trim() !== '').length;
  if (nonEmptyLineCount > 1) {
    const { records, issues: lineIssues } = parseNdjsonLines(text);
    if (records.length > 0) {
      for (const issue of lineIssues) addIssue(issue);
      const table = buildTableFromRecords(records, limits, addIssue);
      return finish({ ...table, truncated: table.truncated || byteTruncated });
    }
  }

  addIssue({
    code: 'invalid-json',
    message: `Input is not valid JSON: ${parseError.message}`,
  });
  return finish(empty(byteTruncated));
}

export default parseJsonTable;
