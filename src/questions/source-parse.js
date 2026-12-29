// Generic tabular parsing with explicit loss detection.
// No publisher-specific branches and no Node built-ins (Workers-compatible).
//
// Supported inputs:
//   CSV / TSV (quoted fields, BOM, CRLF, embedded newlines)
//   JSON arrays of records (late key detection)
//   GeoJSON FeatureCollection (properties flattened)
//   JSON-stat 2.0 (and SDMX-JSON observation shape)
//   JSON arrays of arrays (first string row treated as header)
//
// Every cap or loss condition is reported on the returned table so validation
// can refuse to produce a complete figure instead of silently losing data.

import { LIMITS } from './limits.js';

export const COERCION_RULE_VERSION = 'coercion-1';

const MISSING_MARKERS = new Set([
  '', 'na', 'n/a', 'null', 'none', 'nan', '.', '..', '-', '—',
  'suppressed', 's', 'c', 'x', ':',
]);

export function isMissingValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number') return Number.isNaN(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return MISSING_MARKERS.has(trimmed.toLowerCase());
  }
  return false;
}

const NUMERIC_GRAMMAR = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

// Lossless numeric grammar: leading-zero identifiers and integers beyond the
// safe integer range stay strings instead of being coerced to an altered value.
export function parseNumericValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) && BigInt(n) === value ? n : NaN;
  }
  if (typeof value !== 'string') return NaN;
  let text = value.trim();
  if (!text) return NaN;
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replace(/,/g, '');
  if (!NUMERIC_GRAMMAR.test(text)) return NaN;
  const n = Number(text);
  if (!Number.isFinite(n)) return NaN;
  if (/^-?\d+$/.test(text) && !Number.isSafeInteger(n)) return NaN;
  return n;
}

function isBooleanLike(value) {
  if (typeof value === 'boolean') return true;
  if (typeof value !== 'string') return false;
  const t = value.trim().toLowerCase();
  return t === 'true' || t === 'false';
}

function isIntegerNumber(value) {
  if (typeof value === 'number') return Number.isInteger(value);
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!/^-?\d{1,3}(,\d{3})+$/.test(text) && !/^-?\d+$/.test(text)) return false;
  const n = parseNumericValue(text);
  return Number.isFinite(n) && Number.isInteger(n);
}

function isNumericLike(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && Number.isFinite(parseNumericValue(value));
}

function scalarCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function countLargeArrays(value, depth = 0) {
  if (depth > 6) return 0;
  if (Array.isArray(value)) {
    let hits = value.length > 1000 ? 1 : 0;
    if (depth > 0 && value.length > 1000) return hits; // do not walk massive payloads
    for (const item of value) hits += countLargeArrays(item, depth + 1);
    return hits;
  }
  if (value && typeof value === 'object') {
    let hits = 0;
    for (const item of Object.values(value)) hits += countLargeArrays(item, depth + 1);
    return hits;
  }
  return 0;
}

/**
 * Finalize raw columns/rows into the retrieval table shape:
 * type inference on the leading rows, coercion of the rest with loss records,
 * column/row caps, and completeness flags.
 */
export function finalizeTable({
  columnNames,
  rows,
  ragged = false,
  raggedRows = 0,
  lateJsonKeys = [],
  keysDiscoveredAfterData = false,
  arrayCapHits = 0,
  objectKeyCapHit = false,
  bytes = null,
  extra = {},
}) {
  const reasons = [];
  let truncated = false;
  const names = (columnNames || []).map((name) => String(name ?? '').trim());
  let columnsDropped = 0;
  if (names.length > LIMITS.columns) {
    columnsDropped = names.length - LIMITS.columns;
    names.length = LIMITS.columns;
    truncated = true;
    reasons.push('column-cap');
  }

  let workRows = (rows || []).map((row) => {
    const out = Array.isArray(row) ? row.slice(0, names.length) : [];
    while (out.length < names.length) out.push(null);
    return out.map(scalarCell);
  });
  if (workRows.length > LIMITS.rows) {
    workRows.length = LIMITS.rows;
    truncated = true;
    reasons.push('row-cap');
  }

  const markerCounts = {};
  for (const row of workRows) {
    for (const cell of row) {
      if (typeof cell === 'string') {
        const trimmed = cell.trim();
        const low = trimmed.toLowerCase();
        if (MISSING_MARKERS.has(low) && trimmed !== '') {
          markerCounts[trimmed] = (markerCounts[trimmed] || 0) + 1;
        }
      }
    }
  }

  const columns = [];
  const appliedRowIndexes = new Set();
  let rejectedRows = 0;
  for (let col = 0; col < names.length; col += 1) {
    const sample = [];
    for (let r = 0; r < Math.min(workRows.length, 100); r += 1) {
      const value = workRows[r][col];
      if (!isMissingValue(value)) sample.push(value);
    }
    let type = 'string';
    if (sample.length > 0 && sample.every(isNumericLike)) {
      type = sample.every(isIntegerNumber) ? 'integer' : 'number';
    } else if (sample.length > 0 && sample.every(isBooleanLike)) {
      type = 'boolean';
    }
    columns.push({ name: names[col], type });

    if (type === 'number' || type === 'integer') {
      for (let r = 0; r < workRows.length; r += 1) {
        const value = workRows[r][col];
        if (isMissingValue(value)) continue;
        const n = parseNumericValue(value);
        if (!Number.isFinite(n)) {
          rejectedRows += 1;
          continue;
        }
        if (typeof value !== 'number') {
          workRows[r][col] = n;
          appliedRowIndexes.add(r);
        }
      }
    } else if (type === 'boolean') {
      for (let r = 0; r < workRows.length; r += 1) {
        const value = workRows[r][col];
        if (isMissingValue(value) || typeof value === 'boolean') continue;
        const t = String(value).trim().toLowerCase();
        if (t === 'true' || t === 'false') {
          workRows[r][col] = t === 'true';
          appliedRowIndexes.add(r);
        } else {
          rejectedRows += 1;
        }
      }
    }
  }

  const coercion = {
    ruleVersion: COERCION_RULE_VERSION,
    appliedRows: appliedRowIndexes.size,
    rejectedRows,
    markers: markerCounts,
    lossy: rejectedRows > 0,
  };
  if (arrayCapHits > 0) {
    truncated = true;
    reasons.push('array-cap');
  }
  if (objectKeyCapHit === true) {
    truncated = true;
    reasons.push('object-key-cap');
  }
  const lateKeys = [...new Set((lateJsonKeys || []).filter(Boolean))];
  const keysDiscovered = keysDiscoveredAfterData === true || lateKeys.length > 0;
  const isRagged = ragged === true || Number(raggedRows || 0) > 0;
  const uniqueReasons = [...new Set(reasons)];
  const complete = !truncated && uniqueReasons.length === 0 && columnsDropped === 0 &&
    arrayCapHits === 0 && objectKeyCapHit !== true && lateKeys.length === 0 &&
    !keysDiscovered && !isRagged && !coercion.lossy &&
    columns.length <= LIMITS.columns && workRows.length <= LIMITS.rows;

  return {
    columns,
    rows: workRows,
    truncated,
    complete,
    truncationReasons: uniqueReasons,
    columnsDropped,
    arrayCapHits: Number(arrayCapHits || 0),
    ...(bytes !== null && bytes !== undefined ? { bytes: Number(bytes) } : {}),
    lateJsonKeys: lateKeys,
    keysDiscoveredAfterData: keysDiscovered,
    ragged: isRagged,
    raggedRows: Number(raggedRows || 0),
    coercion,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------

export function detectDelimiter(text, hint = '') {
  if (hint) {
    const h = String(hint).toLowerCase();
    if (h.includes('tab') || h === 'tsv') return '\t';
    if (h.includes('csv')) return ',';
  }
  const sample = text.slice(0, 4096);
  let commas = 0;
  let tabs = 0;
  for (const ch of sample) {
    if (ch === ',') commas += 1;
    else if (ch === '\t') tabs += 1;
  }
  return tabs > commas ? '\t' : ',';
}

function splitDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let touched = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      touched = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      touched = false;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      touched = false;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      touched = false;
      continue;
    }
    field += ch;
    touched = true;
  }
  if (field !== '' || row.length > 0 || touched) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function parseCsvText(text, delimiter = ',') {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const rawRows = splitDelimitedRows(source, delimiter).filter(
    (row) => !(row.length === 1 && row[0] === '')
  );
  if (rawRows.length === 0) {
    return { columnNames: [], rows: [], ragged: false, raggedRows: 0 };
  }
  const header = rawRows[0].map((name) => String(name).trim());
  const dataRows = [];
  let raggedRows = 0;
  for (const row of rawRows.slice(1)) {
    if (row.length !== header.length) raggedRows += 1;
    const aligned = row.slice(0, header.length).map(scalarCell);
    while (aligned.length < header.length) aligned.push(null);
    dataRows.push(aligned);
  }
  return { columnNames: header, rows: dataRows, ragged: raggedRows > 0, raggedRows };
}

// ---------------------------------------------------------------------------
// JSON-stat 2.0
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function looksJsonStat(data) {
  return isPlainObject(data) && Array.isArray(data.id) && Array.isArray(data.size) &&
    isPlainObject(data.dimension) && data.value !== undefined;
}

export function flattenJsonStat(data) {
  const dimIds = data.id.map(String);
  const sizes = data.size.map((n) => Number(n) || 0);
  if (!dimIds.length || dimIds.length !== sizes.length || sizes.some((n) => n < 0)) {
    throw new Error('jsonstat-invalid-dimensions');
  }
  const dimensions = dimIds.map((id, i) => {
    const size = sizes[i];
    const category = data.dimension?.[id]?.category;
    const index = category?.index;
    const labels = isPlainObject(category?.label) ? category.label : {};
    const codes = new Array(size);
    if (Array.isArray(index)) {
      for (let p = 0; p < size; p += 1) {
        if (index[p] !== undefined) codes[p] = String(index[p]);
      }
    } else if (isPlainObject(index)) {
      for (const [code, pos] of Object.entries(index)) {
        const p = Number(pos);
        if (Number.isInteger(p) && p >= 0 && p < size) codes[p] = String(code);
      }
    }
    if (codes.some((code) => code === undefined)) {
      const keys = Object.keys(labels);
      for (let p = 0; p < size; p += 1) {
        if (codes[p] === undefined) codes[p] = keys[p] !== undefined ? String(keys[p]) : String(p);
      }
    }
    return { id, size, codes, labels };
  });
  const strides = sizes.map((_, i) => sizes.slice(i + 1).reduce((acc, n) => acc * n, 1));

  const makeObservation = (flatIndex, rawValue) => {
    const coords = {};
    const labelMap = {};
    for (let i = 0; i < dimensions.length; i += 1) {
      const dim = dimensions[i];
      if (dim.size <= 0) continue;
      const pos = Math.floor(flatIndex / strides[i]) % dim.size;
      const code = dim.codes[pos] ?? String(pos);
      coords[dim.id] = code;
      if (dim.labels[code] !== undefined) labelMap[dim.id] = String(dim.labels[code]);
    }
    return { coords, labels: labelMap, value: scalarCell(rawValue) };
  };

  const observations = [];
  if (Array.isArray(data.value)) {
    for (let i = 0; i < data.value.length; i += 1) {
      const value = data.value[i];
      if (value !== null && value !== undefined) observations.push(makeObservation(i, value));
    }
  } else if (isPlainObject(data.value)) {
    for (const [key, value] of Object.entries(data.value)) {
      if (value === null || value === undefined) continue;
      const flatIndex = Number(key);
      if (!Number.isFinite(flatIndex)) continue;
      observations.push(makeObservation(flatIndex, value));
    }
  } else if (data.value !== null && data.value !== undefined) {
    observations.push(makeObservation(0, data.value));
  }
  return { dimensions, observations };
}

/**
 * Shape flattened JSON-stat observations into columns/rows.
 * Constant non-geo/time dimensions (for example freq or a selected indicator)
 * can be dropped when dropConstantOther is true.
 */
export function jsonStatColumnsAndRows(flat, { dropConstantOther = false } = {}) {
  const { dimensions, observations } = flat;
  const used = new Map();
  for (const dim of dimensions) used.set(dim.id, new Set());
  for (const obs of observations) {
    for (const dim of dimensions) {
      const code = obs.coords[dim.id];
      if (code !== undefined) used.get(dim.id).add(code);
    }
  }
  const keepTime = new Set(['geo', 'geography', 'country', 'time', 'year', 'date', 'period']);
  const specs = [];
  for (const dim of dimensions) {
    const usedCodes = used.get(dim.id);
    const isGeoTemporal = keepTime.has(dim.id.toLowerCase());
    if (dropConstantOther && !isGeoTemporal && usedCodes.size <= 1 && observations.length > 0) continue;
    const allCodes = observations.length ? [...usedCodes] : dim.codes;
    const isYear = dim.id.toLowerCase() === 'time' && allCodes.length > 0 &&
      allCodes.every((code) => /^\d{4}$/.test(code));
    const columnName = isYear ? 'year' : dim.id;
    specs.push({
      name: columnName,
      get: (obs) => obs.coords[dim.id] ?? null,
    });
    const labelDiffers = observations.some((obs) => {
      const code = obs.coords[dim.id];
      const label = obs.labels[dim.id];
      return label !== undefined && label !== code;
    });
    if (labelDiffers) {
      specs.push({
        name: `${columnName}_name`,
        get: (obs) => {
          const code = obs.coords[dim.id];
          return obs.labels[dim.id] ?? code ?? null;
        },
      });
    }
  }
  specs.push({ name: 'value', get: (obs) => obs.value });
  return {
    columnNames: specs.map((spec) => spec.name),
    rows: observations.map((obs) => specs.map((spec) => scalarCell(spec.get(obs)))),
  };
}

export function parseJsonStat(data, options = {}) {
  const flat = flattenJsonStat(data);
  const shaped = jsonStatColumnsAndRows(flat, options);
  return finalizeTable({
    columnNames: shaped.columnNames,
    rows: shaped.rows,
    bytes: options.bytes ?? null,
    extra: options.extra || {},
  });
}

// ---------------------------------------------------------------------------
// GeoJSON, SDMX-JSON, generic JSON
// ---------------------------------------------------------------------------

function recordsToRawTable(records) {
  const items = records.map((record) => {
    if (isPlainObject(record)) return record;
    if (Array.isArray(record)) return { value: record };
    return { value: record };
  });
  const columns = [];
  const index = new Map();
  const lateJsonKeys = [];
  let arrayCapHits = 0;
  let objectKeyCapHit = false;
  const cappedRecords = items.map((record) => {
    const keys = Object.keys(record);
    if (keys.length <= 200) return record;
    objectKeyCapHit = true;
    const limited = {};
    for (const key of keys.slice(0, 200)) limited[key] = record[key];
    return limited;
  });
  cappedRecords.forEach((record, rowIndex) => {
    for (const key of Object.keys(record)) {
      if (!index.has(key)) {
        index.set(key, columns.length);
        columns.push(key);
        if (rowIndex > 0) lateJsonKeys.push(key);
      }
      arrayCapHits += countLargeArrays(record[key]);
    }
  });
  const rows = cappedRecords.map((record) => columns.map((key) => scalarCell(record[key])));
  return {
    columnNames: columns,
    rows,
    lateJsonKeys: [...new Set(lateJsonKeys)],
    keysDiscoveredAfterData: lateJsonKeys.length > 0,
    arrayCapHits,
    objectKeyCapHit,
  };
}

function geojsonFeatures(data) {
  const features = Array.isArray(data.features) ? data.features : [];
  return features.map((feature) => {
    const record = {};
    if (feature && isPlainObject(feature.properties)) {
      for (const [key, value] of Object.entries(feature.properties)) record[key] = value;
    }
    if (feature && feature.id !== undefined && feature.id !== null) {
      if (!('feature_id' in record)) record.feature_id = feature.id;
    }
    if (feature && feature.geometry !== undefined && feature.geometry !== null) {
      record.geometry = typeof feature.geometry === 'string'
        ? feature.geometry
        : JSON.stringify(feature.geometry);
    }
    return record;
  });
}

function looksSdmxJson(data) {
  if (!isPlainObject(data)) return false;
  if (isPlainObject(data.structure) && isPlainObject(data.structure.dimensions) &&
      Array.isArray(data.dataSets)) return true;
  if (isPlainObject(data.data) && Array.isArray(data.data.structures) &&
      Array.isArray(data.data.dataSets)) return true;
  return false;
}

function sdmxIndexedValues(dim) {
  const values = Array.isArray(dim?.values) ? dim.values : [];
  return values.map((v, i) => {
    if (isPlainObject(v)) return String(v.id ?? v.value ?? v.name ?? i);
    return String(v);
  });
}

function parseSdmxJson(data) {
  const isV2 = isPlainObject(data.data);
  const root = isV2 ? data.data : data;
  const structures = isV2 ? root.structures : [root.structure];
  const structure = structures?.[0] || {};
  const datasetDimsRaw = structure.dimensions?.dataSet ?? structure.dimensions?.dataset ?? [];
  const obsDimsRaw = structure.dimensions?.observation ?? [];
  const datasetDims = datasetDimsRaw.map((d) => ({
    id: String(d.id ?? d.name ?? 'dataset_dim'),
    codes: sdmxIndexedValues(d),
  }));
  const obsDims = obsDimsRaw.map((d) => ({
    id: String(d.id ?? d.name ?? 'dim'),
    codes: sdmxIndexedValues(d),
  }));
  const dataSet = (root.dataSets || [])[0] || {};
  const observations = dataSet.observations || {};
  const records = [];
  for (const [key, rawValue] of Object.entries(observations)) {
    if (!Array.isArray(rawValue) || rawValue[0] === null || rawValue[0] === undefined) continue;
    const parts = String(key).split(':');
    const record = {};
    let cursor = 0;
    for (const dim of datasetDims) {
      const pos = Number(parts[cursor]);
      record[dim.id] = Number.isInteger(pos) ? (dim.codes[pos] ?? String(pos)) : null;
      cursor += 1;
    }
    for (const dim of obsDims) {
      const pos = Number(parts[cursor]);
      record[dim.id] = Number.isInteger(pos) ? (dim.codes[pos] ?? String(pos)) : null;
      cursor += 1;
    }
    record.value = rawValue[0];
    records.push(record);
  }
  return records;
}

function arraysToTable(arrays, extras) {
  if (!arrays.length) {
    return finalizeTable({ columnNames: [], rows: [], ...extras });
  }
  let header;
  let start = 0;
  if (arrays[0].every((v) => typeof v === 'string')) {
    header = arrays[0].map((v) => String(v).trim());
    start = 1;
  } else {
    const width = arrays.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0);
    header = Array.from({ length: width }, (_, i) => `column_${i + 1}`);
  }
  let raggedRows = 0;
  const rows = [];
  for (const row of arrays.slice(start)) {
    if (!Array.isArray(row)) {
      raggedRows += 1;
      rows.push(header.map(() => null));
      continue;
    }
    if (row.length !== header.length) raggedRows += 1;
    const aligned = row.slice(0, header.length).map(scalarCell);
    while (aligned.length < header.length) aligned.push(null);
    rows.push(aligned);
  }
  return finalizeTable({
    columnNames: header,
    rows,
    ragged: raggedRows > 0,
    raggedRows,
    ...extras,
  });
}

/**
 * Convert a parsed JSON document into a retrieval table with loss flags.
 */
export function parseJsonValue(data, extras = {}) {
  if (looksJsonStat(data)) {
    return parseJsonStat(data, { bytes: extras.bytes, extra: extras });
  }
  if (looksSdmxJson(data)) {
    const records = parseSdmxJson(data);
    const raw = recordsToRawTable(records);
    return finalizeTable({ ...raw, ...extras });
  }
  if (isPlainObject(data) && data.type === 'FeatureCollection' && Array.isArray(data.features)) {
    const raw = recordsToRawTable(geojsonFeatures(data));
    return finalizeTable({ ...raw, ...extras });
  }
  if (Array.isArray(data)) {
    if (data.length === 0) {
      return finalizeTable({ columnNames: [], rows: [], ...extras });
    }
    if (data.every((item) => Array.isArray(item))) {
      return arraysToTable(data, extras);
    }
    const raw = recordsToRawTable(data);
    return finalizeTable({ ...raw, ...extras });
  }
  if (isPlainObject(data)) {
    for (const key of ['records', 'rows', 'data']) {
      if (Array.isArray(data[key])) {
        const raw = recordsToRawTable(data[key]);
        return finalizeTable({ ...raw, ...extras });
      }
    }
    const raw = recordsToRawTable([data]);
    return finalizeTable({ ...raw, ...extras });
  }
  return finalizeTable({ columnNames: ['value'], rows: [[scalarCell(data)]], ...extras });
}

export function parseTextAsTable(text, { contentType = '', format = '', url = '', bytes = null } = {}) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  const fmt = String(format || '').trim().toLowerCase();
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return String(url || '').toLowerCase();
    }
  })();
  const trimmed = String(text ?? '').trimStart();
  const jsonLike = type === 'application/json' || type === 'application/geo+json' ||
    type === 'application/ld+json' || type === 'application/json-stat' ||
    type === 'application/vnd.json-stat' || type === 'application/vnd.sdmx+json' ||
    type === 'application/vnd.sdmx.data+json' || fmt === 'json' || fmt === 'geojson' ||
    fmt === 'json-stat' || path.endsWith('.json') || path.endsWith('.geojson') ||
    ((type === 'text/plain' || !type) && /^[{[]/.test(trimmed));
  if (jsonLike) {
    let parsed;
    try {
      parsed = JSON.parse(String(text ?? ''));
    } catch {
      throw new Error('invalid-json');
    }
    return parseJsonValue(parsed, { bytes });
  }
  const tabular = type === 'text/csv' || type === 'application/csv' ||
    type === 'text/tab-separated-values' || type === 'application/vnd.sdmx.data+csv' ||
    fmt === 'csv' || fmt === 'tsv' || path.endsWith('.csv') || path.endsWith('.tsv') ||
    (type === 'text/plain' && !/^\s*[{[<]/.test(String(text ?? '')));
  if (!tabular) {
    throw new Error('unsupported-content-type');
  }
  const delimiter = detectDelimiter(String(text ?? ''),
    type === 'text/tab-separated-values' || fmt === 'tsv' || path.endsWith('.tsv') ? 'tsv' : 'csv');
  const parsed = parseCsvText(text, delimiter);
  return finalizeTable({ ...parsed, bytes });
}

export { scalarCell, isPlainObject };
