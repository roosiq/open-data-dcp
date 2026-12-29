// Deterministic coverage reporting for the asset verification ledger.
//
// Pure module: no filesystem, network, or process access. One ledger entry is
// one distribution (asset); dataset records are reconciled from the distinct
// dataset keys attached to those entries.
//
// Canonical entry shape (aliases are accepted for integration with earlier
// harvester records):
//   {
//     key: "source:record#distribution", // or distributionKey / assetKey / id
//     datasetKey: "source:record",        // or recordKey / dataset / datasetId
//     source: "data.gov",                 // or sourceId / portal
//     classification: "tabular-file",     // string or { status | kind }
//     rights: "confirmed-open",           // string or { status }; also
//                                         // rightsStatus / licence.status
//     reachability: "reachable",          // string or { status }
//     verification: "verified",           // string or { status }
//     disposition: "active-connector"     // top-level field (or { status })
//   }
//
// Unknown status strings are kept in the counts (no silent coercion) and
// reported as structured warnings. Reconciliation mismatches are returned in
// `reconciliation`, not thrown, so a report can still be printed.

export const SCHEMA_VERSION = 1;

export const KNOWN_STATUSES = Object.freeze({
  byClassification: new Set([
    "tabular-file",
    "paged-api",
    "geospatial",
    "archive",
    "document",
    "unavailable",
    "unknown",
    "tabular",
    "api",
    "non-tabular",
    "spreadsheet",
  ]),
  byRights: new Set([
    "confirmed-open",
    "confirmed",
    "denied",
    "ineligible",
    "restricted",
    "pending",
    "unknown",
    "not-checked",
  ]),
  byReachability: new Set([
    "reachable",
    "unavailable",
    "unreachable",
    "pending",
    "not-probed",
    "skipped",
    "unknown",
    "blocked",
    "transient-failure",
  ]),
  byVerification: new Set([
    "verified",
    "unverified",
    "pending",
    "failed",
    "partial",
    "quarantined",
    "skipped",
    "not-started",
    "unsupported",
  ]),
  byDisposition: new Set([
    "active-connector",
    "verified-non-tabular",
    "metadata-only",
    "rights-blocked",
    "unavailable",
    "unsupported",
    "quarantined",
    "no-resource-url",
    "download-only",
    "non-tabular",
    "unknown",
  ]),
});

export class LedgerValidationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "LedgerValidationError";
    this.code = code;
    this.details = details;
  }
}

function compareStrings(a, b) {
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function trimString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function firstString(...values) {
  for (const value of values) {
    const text = trimString(value);
    if (text) return text;
  }
  return null;
}

function statusFrom(value) {
  if (typeof value === "string") return trimString(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of ["status", "state", "kind", "value", "result", "outcome"]) {
      const text = trimString(value[key]);
      if (text) return text;
    }
  }
  return null;
}

function readAssetKey(entry) {
  return firstString(
    entry.distributionKey,
    entry.assetKey,
    entry.key,
    entry.id,
  );
}

function readDatasetKey(entry) {
  return firstString(
    entry.datasetKey,
    entry.recordKey,
    entry.dataset,
    entry.datasetId,
  );
}

function readSource(entry) {
  return firstString(entry.source, entry.sourceId, entry.portal);
}

function readField(entry, field) {
  switch (field) {
    case "byClassification":
      return statusFrom(
        entry.classification ??
          entry.classificationStatus ??
          entry.classClass,
      );
    case "byRights":
      return (
        statusFrom(entry.rights) ??
        statusFrom(entry.rightsStatus) ??
        statusFrom(entry.licence) ??
        statusFrom(entry.license) ??
        statusFrom(entry.licenceClaim)
      );
    case "byReachability":
      return (
        statusFrom(entry.reachability) ??
        statusFrom(entry.reachabilityStatus) ??
        statusFrom(entry.reach)
      );
    case "byVerification":
      return (
        statusFrom(entry.verification) ??
        statusFrom(entry.verificationStatus) ??
        statusFrom(entry.verify)
      );
    case "byDisposition":
      return (
        statusFrom(entry.disposition) ??
        statusFrom(entry.dispositionStatus) ??
        statusFrom(entry.topLevelDisposition)
      );
    default:
      return null;
  }
}

function sortedObject(map) {
  const out = {};
  for (const key of Object.keys(map).sort(compareStrings)) {
    out[key] = map[key];
  }
  return out;
}

function bump(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

function normalizeExpected(expected) {
  if (expected === undefined || expected === null) {
    return { datasetRecords: null, distributions: null };
  }
  if (typeof expected !== "object" || Array.isArray(expected)) {
    throw new LedgerValidationError(
      "invalid-expected",
      "expected must be an object with optional datasetRecords and distributions counts",
    );
  }

  const datasetRecords =
    expected.datasetRecords ?? expected.datasets ?? expected.records ?? null;
  const distributions =
    expected.distributions ?? expected.assets ?? expected.totalAssets ?? null;
  const datasetRecordsWithAssets =
    expected.datasetRecordsWithAssets ?? null;
  const datasetRecordsWithoutDistributions =
    expected.datasetRecordsWithoutDistributions ?? null;

  for (const [name, value] of [
    ["datasetRecords", datasetRecords],
    ["distributions", distributions],
    ["datasetRecordsWithAssets", datasetRecordsWithAssets],
    ["datasetRecordsWithoutDistributions", datasetRecordsWithoutDistributions],
  ]) {
    if (value === null || value === undefined) continue;
    if (!Number.isInteger(value) || value < 0) {
      throw new LedgerValidationError(
        "invalid-expected",
        `expected.${name} must be a non-negative integer`,
        { field: name, value },
      );
    }
  }

  return {
    datasetRecords: datasetRecords ?? null,
    distributions: distributions ?? null,
    datasetRecordsWithAssets,
    datasetRecordsWithoutDistributions,
  };
}

function readDatasetRecordKey(item) {
  if (typeof item === "string") return trimString(item);
  if (item && typeof item === "object" && !Array.isArray(item)) {
    return firstString(item.key, item.datasetKey, item.recordKey, item.dataset, item.datasetId);
  }
  return null;
}

const STATUS_FIELDS = [
  "byClassification",
  "byRights",
  "byReachability",
  "byVerification",
  "byDisposition",
];

function warningKey(field, value) {
  return `${field}\u0000${value === null ? "\u0001" : value}`;
}

function buildWarnings(warningMap) {
  return [...warningMap.values()]
    .map((warning) => ({
      code: warning.code,
      field: warning.field,
      value: warning.value,
      count: warning.count,
      entryKeys: [...warning.entryKeys].sort(compareStrings),
    }))
    .sort((a, b) => {
      return (
        compareStrings(a.field, b.field) ||
        compareStrings(a.value === null ? "" : a.value, b.value === null ? "" : b.value) ||
        compareStrings(a.code, b.code)
      );
    });
}

function addWarning(warningMap, code, field, value, assetKey) {
  const key = warningKey(field, value);
  let warning = warningMap.get(key);
  if (!warning) {
    warning = { code, field, value, count: 0, entryKeys: [] };
    warningMap.set(key, warning);
  }
  warning.code = code;
  warning.count += 1;
  warning.entryKeys.push(assetKey);
}

/**
 * Summarize a verification ledger.
 *
 * @param {Array<object>|Iterable<object>} entries One entry per distribution.
 * @param {{expected?: {datasetRecords?: number, distributions?: number,
 *   datasets?: number, assets?: number}}} [options]
 * @returns {object} deterministic summary, including reconciliation result
 *   and structured warnings.
 * @throws {LedgerValidationError} for missing duplicate keys, invalid entries,
 *   missing dataset keys, or invalid expected counts.
 */
export function summarizeLedger(entries, options = {}) {
  if (
    entries === null ||
    entries === undefined ||
    typeof entries === "string" ||
    typeof entries[Symbol.iterator] !== "function"
  ) {
    throw new LedgerValidationError(
      "invalid-entries",
      "entries must be an array or iterable of ledger entry objects",
    );
  }
  const list = Array.isArray(entries) ? entries : Array.from(entries);
  const expected = normalizeExpected(options?.expected);

  const counts = {
    bySource: {},
    byClassification: {},
    byRights: {},
    byReachability: {},
    byVerification: {},
    byDisposition: {},
  };
  const seenKeys = new Map();
  const datasetKeys = new Set();
  const warningMap = new Map();

  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new LedgerValidationError(
        "invalid-entry",
        `Ledger entry at index ${index} is not an object`,
        { index },
      );
    }

    const assetKey = readAssetKey(entry);
    if (!assetKey) {
      throw new LedgerValidationError(
        "missing-key",
        `Ledger entry at index ${index} has no asset/distribution key`,
        { index },
      );
    }
    if (seenKeys.has(assetKey)) {
      throw new LedgerValidationError(
        "duplicate-key",
        `Duplicate asset key "${assetKey}" at entries ${seenKeys.get(assetKey) + 1} and ${index + 1}`,
        { key: assetKey, firstIndex: seenKeys.get(assetKey), duplicateIndex: index },
      );
    }
    seenKeys.set(assetKey, index);

    const datasetKey = readDatasetKey(entry);
    if (!datasetKey) {
      throw new LedgerValidationError(
        "missing-dataset-key",
        `Ledger entry "${assetKey}" has no dataset key`,
        { key: assetKey, index },
      );
    }
    datasetKeys.add(datasetKey);

    const source = readSource(entry);
    if (source) {
      bump(counts.bySource, source);
    } else {
      bump(counts.bySource, "unknown");
      addWarning(warningMap, "missing-value", "source", null, assetKey);
    }

    for (const field of STATUS_FIELDS) {
      let status = readField(entry, field);
      if (!status) {
        status = "unknown";
        addWarning(warningMap, "missing-status", field, null, assetKey);
      } else if (!KNOWN_STATUSES[field].has(status)) {
        addWarning(warningMap, "unknown-status", field, status, assetKey);
      }
      bump(counts[field], status);
    }
  }

  const actual = {
    datasetRecords: datasetKeys.size,
    distributions: list.length,
  };

  // Optional index dataset-record coverage. The harvested index is the source
  // of truth for total dataset records (including records with zero
  // distributions); the ledger accounts for which of those records have
  // verified asset entries. Fall back to ledger-derived dataset counts when
  // the supplied index has no overlapping keys (for example isolated tests or
  // fixture ledgers), unless explicitly disabled.
  let indexCoverage = null;
  const suppliedDatasets =
    options?.datasets !== undefined ? options.datasets : options?.datasetRecords;
  if (suppliedDatasets !== undefined && suppliedDatasets !== null) {
    if (
      typeof suppliedDatasets === "string" ||
      typeof suppliedDatasets[Symbol.iterator] !== "function"
    ) {
      throw new LedgerValidationError(
        "invalid-datasets",
        "datasets must be an array or iterable of dataset records",
      );
    }
    const indexKeys = new Set();
    for (const item of Array.from(suppliedDatasets)) {
      const key = readDatasetRecordKey(item);
      if (!key) {
        throw new LedgerValidationError(
          "invalid-dataset-record",
          "Each dataset record must have a non-empty key",
        );
      }
      indexKeys.add(key);
    }
    if (indexKeys.size > 0) {
      let overlap = 0;
      for (const key of indexKeys) {
        if (datasetKeys.has(key)) overlap += 1;
      }
      const useCoverage =
        options?.requireIndexOverlap === false || overlap > 0;
      if (useCoverage) {
        indexCoverage = {
          datasetRecords: indexKeys.size,
          datasetRecordsWithAssets: overlap,
          datasetRecordsWithoutDistributions: indexKeys.size - overlap,
          unmatchedLedgerDatasetRecords: datasetKeys.size - overlap,
        };
      }
    }
  }

  if (indexCoverage) {
    actual.datasetRecords = indexCoverage.datasetRecords;
    actual.datasetRecordsWithAssets = indexCoverage.datasetRecordsWithAssets;
    actual.datasetRecordsWithoutDistributions =
      indexCoverage.datasetRecordsWithoutDistributions;
  }

  const mismatches = [];
  if (
    expected.datasetRecords !== null &&
    expected.datasetRecords !== actual.datasetRecords
  ) {
    mismatches.push({
      metric: "datasetRecords",
      expected: expected.datasetRecords,
      actual: actual.datasetRecords,
    });
  }
  if (
    expected.distributions !== null &&
    expected.distributions !== actual.distributions
  ) {
    mismatches.push({
      metric: "distributions",
      expected: expected.distributions,
      actual: actual.distributions,
    });
  }
  if (
    indexCoverage &&
    expected.datasetRecordsWithAssets !== null &&
    expected.datasetRecordsWithAssets !== actual.datasetRecordsWithAssets
  ) {
    mismatches.push({
      metric: "datasetRecordsWithAssets",
      expected: expected.datasetRecordsWithAssets,
      actual: actual.datasetRecordsWithAssets,
    });
  }
  if (
    indexCoverage &&
    expected.datasetRecordsWithoutDistributions !== null &&
    expected.datasetRecordsWithoutDistributions !==
      actual.datasetRecordsWithoutDistributions
  ) {
    mismatches.push({
      metric: "datasetRecordsWithoutDistributions",
      expected: expected.datasetRecordsWithoutDistributions,
      actual: actual.datasetRecordsWithoutDistributions,
    });
  }

  const expectedOut = {
    datasetRecords: expected.datasetRecords,
    distributions: expected.distributions,
  };
  if (expected.datasetRecordsWithAssets !== null) {
    expectedOut.datasetRecordsWithAssets = expected.datasetRecordsWithAssets;
  }
  if (expected.datasetRecordsWithoutDistributions !== null) {
    expectedOut.datasetRecordsWithoutDistributions =
      expected.datasetRecordsWithoutDistributions;
  }

  const totals = {
    assets: list.length,
    distributions: list.length,
    datasetRecords: actual.datasetRecords,
  };
  if (indexCoverage) {
    totals.datasetRecordsWithAssets = actual.datasetRecordsWithAssets;
    totals.datasetRecordsWithoutDistributions =
      actual.datasetRecordsWithoutDistributions;
  }

  const datasetRollup = {
    source: indexCoverage ? "index" : "ledger",
    datasetRecords: actual.datasetRecords,
    datasetRecordsWithAssets: indexCoverage
      ? actual.datasetRecordsWithAssets
      : datasetKeys.size,
    datasetRecordsWithoutDistributions: indexCoverage
      ? actual.datasetRecordsWithoutDistributions
      : null,
    distributions: list.length,
    dispositions: sortedObject(counts.byDisposition),
  };
  if (indexCoverage) {
    datasetRollup.unmatchedLedgerDatasetRecords =
      indexCoverage.unmatchedLedgerDatasetRecords;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    totals,
    datasetRollup,
    counts: {
      bySource: sortedObject(counts.bySource),
      byClassification: sortedObject(counts.byClassification),
      byRights: sortedObject(counts.byRights),
      byReachability: sortedObject(counts.byReachability),
      byVerification: sortedObject(counts.byVerification),
      byDisposition: sortedObject(counts.byDisposition),
    },
    reconciliation: {
      ok: mismatches.length === 0,
      expected: expectedOut,
      actual,
      mismatches,
    },
    warnings: buildWarnings(warningMap),
  };
}

/**
 * Parse ledger text as a JSON array/object or NDJSON.
 * JSON may be an array of entries, a single entry object, or
 * `{entries: [...], expected?: {...}}`.
 *
 * @param {string} text
 * @param {{source?: string}} [options]
 * @returns {{entries: Array<object>, expected: object|null}}
 */
export function parseLedgerText(text, options = {}) {
  const label = options.source ? ` in ${options.source}` : "";
  const trimmed = String(text ?? "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { entries: [], expected: null };

  let parsed = null;
  let parsedAsWhole = false;
  try {
    parsed = JSON.parse(trimmed);
    parsedAsWhole = true;
  } catch {
    parsedAsWhole = false;
  }

  if (parsedAsWhole) {
    if (Array.isArray(parsed)) {
      return { entries: parsed, expected: null };
    }
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.entries)) {
        const expected =
          parsed.expected && typeof parsed.expected === "object"
            ? parsed.expected
            : null;
        return { entries: parsed.entries, expected };
      }
      return { entries: [parsed], expected: null };
    }
    throw new LedgerValidationError(
      "invalid-ledger",
      `Ledger JSON must be an array, entry object, or {entries} object${label}`,
    );
  }

  const entries = [];
  const lines = trimmed.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new LedgerValidationError(
        "invalid-ledger",
        `Invalid NDJSON on line ${index + 1}${label}: ${error.message}`,
        { line: index + 1 },
      );
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new LedgerValidationError(
        "invalid-ledger",
        `NDJSON line ${index + 1} is not an entry object${label}`,
        { line: index + 1 },
      );
    }
    entries.push(value);
  }
  return { entries, expected: null };
}

const TABLE_SECTIONS = [
  ["Sources", "bySource"],
  ["Classification", "byClassification"],
  ["Rights", "byRights"],
  ["Reachability", "byReachability"],
  ["Verification", "byVerification"],
  ["Disposition", "byDisposition"],
];

function formatCountSection(title, map) {
  const lines = [title];
  const keys = Object.keys(map).sort(compareStrings);
  if (keys.length === 0) {
    lines.push("  (none)");
    return lines;
  }
  const width = Math.max(...keys.map((key) => key.length), "value".length);
  lines.push(`  ${"value".padEnd(width)}  count`);
  for (const key of keys) {
    lines.push(`  ${key.padEnd(width)}  ${map[key]}`);
  }
  return lines;
}

/**
 * Render a summary as a deterministic human-readable table.
 *
 * @param {object} summary result from summarizeLedger
 * @returns {string}
 */
export function formatTable(summary) {
  const lines = [];
  lines.push("Asset coverage report");
  lines.push("=====================");
  lines.push("");
  lines.push("Totals");
  lines.push("------");
  lines.push(`  distributions   ${summary.totals.distributions}`);
  lines.push(`  dataset records ${summary.totals.datasetRecords}`);
  if (summary.totals.datasetRecordsWithAssets !== undefined) {
    lines.push(
      `  dataset records with assets            ${summary.totals.datasetRecordsWithAssets}`,
    );
    lines.push(
      `  dataset records without distributions  ${summary.totals.datasetRecordsWithoutDistributions}`,
    );
  }
  lines.push("");
  const rec = summary.reconciliation;
  lines.push(`Reconciliation: ${rec.ok ? "OK" : "FAILED"}`);
  if (rec.expected.datasetRecords !== null) {
    lines.push(`  expected dataset records  ${rec.expected.datasetRecords}`);
  }
  if (rec.expected.distributions !== null) {
    lines.push(`  expected distributions    ${rec.expected.distributions}`);
  }
  for (const mismatch of rec.mismatches) {
    lines.push(
      `  mismatch ${mismatch.metric}: expected ${mismatch.expected}, actual ${mismatch.actual}`,
    );
  }

  for (const [title, key] of TABLE_SECTIONS) {
    lines.push("");
    lines.push(...formatCountSection(title, summary.counts[key]));
  }

  lines.push("");
  lines.push("Warnings");
  lines.push("--------");
  if (summary.warnings.length === 0) {
    lines.push("  (none)");
  } else {
    for (const warning of summary.warnings) {
      const value = warning.value === null ? "(missing)" : warning.value;
      lines.push(
        `  ${warning.code} ${warning.field}=${value} count=${warning.count}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Render a summary as deterministic JSON.
 *
 * @param {object} summary
 * @returns {string}
 */
export function formatJson(summary) {
  return `${JSON.stringify(summary, null, 2)}\n`;
}
