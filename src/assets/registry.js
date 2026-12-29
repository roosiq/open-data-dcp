// Verified asset profile registry.
//
// A profile is a plain JSON record that describes one verified data asset
// (distribution). Eligibility is always read from explicit profile fields;
// nothing is inferred from a URL, a catalogue claim, or a schema shape.

const STATUS_ORDER = Object.freeze([
  "active",
  "pending",
  "quarantined",
  "rights-blocked",
  "unavailable",
  "unsupported",
]);

const STATUS_SET = new Set(STATUS_ORDER);
const LICENCE_STATUSES = new Set(["confirmed-open", "ineligible", "unknown", "pending"]);
const HEX64_RE = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = cloneValue(child);
    return out;
  }
  return value;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function parseHttpsUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  return url;
}

function parseHttpsOrigin(value) {
  const url = parseHttpsUrl(value);
  if (!url) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url;
}

function isValidTimestamp(value) {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validateFieldList(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  for (const [index, entry] of value.entries()) {
    if (typeof entry === "string") {
      if (!isNonEmptyString(entry)) throw new Error(`${label}[${index}] must be a non-empty string`);
    } else if (isPlainObject(entry)) {
      if (!isNonEmptyString(entry.name)) throw new Error(`${label}[${index}].name must be a non-empty string`);
      if (entry.type !== undefined && !isNonEmptyString(entry.type)) {
        throw new Error(`${label}[${index}].type must be a non-empty string when present`);
      }
    } else {
      throw new Error(`${label}[${index}] must be a string or a plain field object`);
    }
  }
}

function hasField(record, field) {
  return Object.prototype.hasOwnProperty.call(record, field) && record[field] !== undefined;
}

function validateLicenceEvidence(evidence) {
  if (evidence === null) return;
  if (!isPlainObject(evidence)) throw new Error("licenceEvidence must be an object or null");
  if (!LICENCE_STATUSES.has(evidence.status)) {
    throw new Error("licenceEvidence.status must be confirmed-open, ineligible, unknown or pending");
  }
  if (evidence.evidenceUrl !== null && evidence.evidenceUrl !== undefined) {
    if (!parseHttpsUrl(evidence.evidenceUrl)) {
      throw new Error("licenceEvidence.evidenceUrl must be an HTTPS URL or null");
    }
  }
  if (evidence.status === "confirmed-open") {
    if (!parseHttpsUrl(evidence.evidenceUrl)) {
      throw new Error("licenceEvidence with status confirmed-open requires an HTTPS evidenceUrl");
    }
    if (evidence.commercial !== undefined && evidence.commercial !== true) {
      throw new Error("licenceEvidence with status confirmed-open cannot set commercial false");
    }
  }
  if (evidence.commercial !== undefined && typeof evidence.commercial !== "boolean") {
    throw new Error("licenceEvidence.commercial must be a boolean when present");
  }
  if (evidence.shareAlike !== undefined && typeof evidence.shareAlike !== "boolean") {
    throw new Error("licenceEvidence.shareAlike must be a boolean when present");
  }
}

function validateOrigin(origin) {
  if (origin === null) return;
  if (!isPlainObject(origin)) throw new Error("origin must be an object or null");
  if (!parseHttpsOrigin(origin.url)) {
    throw new Error("origin.url must be an HTTPS origin (no path, query or fragment)");
  }
  if (typeof origin.reviewed !== "boolean") {
    throw new Error("origin.reviewed must be an explicit boolean");
  }
}

function validateQuarantineFields(record) {
  if (record.quarantineReason !== undefined && record.quarantineReason !== null) {
    if (!isNonEmptyString(record.quarantineReason)) {
      throw new Error("quarantineReason must be a non-empty string or null");
    }
  }
  if (record.quarantinedAt !== undefined && record.quarantinedAt !== null) {
    if (!isValidTimestamp(record.quarantinedAt)) {
      throw new Error("quarantinedAt must be an ISO timestamp or null");
    }
  }
  if (record.previousStatus !== undefined && record.previousStatus !== null) {
    if (!STATUS_SET.has(record.previousStatus)) {
      throw new Error("previousStatus must be a known status or null");
    }
  }
}

const REQUIRED_FIELDS = [
  "assetKey",
  "datasetKey",
  "status",
  "adapter",
  "canonicalUrl",
  "origin",
  "columns",
  "observedFields",
  "licenceEvidence",
  "checkedAt",
  "expiresAt",
  "schemaComplete",
  "checksum",
];

/**
 * Validate a plain profile record and return a deeply frozen canonical copy.
 * All required fields must be present; nulls are explicit where allowed.
 */
export function validateProfile(record) {
  if (!isPlainObject(record)) throw new Error("profile must be a plain object");

  for (const field of REQUIRED_FIELDS) {
    if (!hasField(record, field)) throw new Error(`profile is missing required field: ${field}`);
  }

  if (!isNonEmptyString(record.assetKey)) throw new Error("assetKey must be a non-empty string");
  if (!isNonEmptyString(record.datasetKey)) throw new Error("datasetKey must be a non-empty string");
  if (!STATUS_SET.has(record.status)) {
    throw new Error(`status must be one of: ${STATUS_ORDER.join(", ")}`);
  }
  if (record.adapter !== null && !isNonEmptyString(record.adapter)) {
    throw new Error("adapter must be a non-empty string or null");
  }

  let canonicalUrl = null;
  if (record.canonicalUrl !== null) {
    canonicalUrl = parseHttpsUrl(record.canonicalUrl);
    if (!canonicalUrl) throw new Error("canonicalUrl must be an HTTPS URL or null");
  }

  validateOrigin(record.origin);
  if (canonicalUrl && record.origin !== null) {
    const originUrl = parseHttpsOrigin(record.origin.url);
    if (!originUrl || originUrl.origin !== canonicalUrl.origin) {
      throw new Error("origin.url must match the canonicalUrl origin");
    }
  }

  validateFieldList(record.columns, "columns");
  validateFieldList(record.observedFields, "observedFields");

  validateLicenceEvidence(record.licenceEvidence);

  if (!isValidTimestamp(record.checkedAt)) throw new Error("checkedAt must be an ISO timestamp");
  if (!isValidTimestamp(record.expiresAt)) throw new Error("expiresAt must be an ISO timestamp");
  if (!(Date.parse(record.expiresAt) > Date.parse(record.checkedAt))) {
    throw new Error("expiresAt must be later than checkedAt");
  }

  if (typeof record.schemaComplete !== "boolean") {
    throw new Error("schemaComplete must be a boolean");
  }
  if (record.checksum !== null) {
    if (typeof record.checksum !== "string" || !HEX64_RE.test(record.checksum)) {
      throw new Error("checksum must be a 64-character lowercase hex SHA-256 string or null");
    }
  }

  validateQuarantineFields(record);

  return deepFreeze(cloneValue(record));
}

function resolveNow(value) {
  const source =
    value && typeof value === "object" && !(value instanceof Date) && Object.prototype.hasOwnProperty.call(value, "now")
      ? value.now
      : value;
  if (source === undefined || source === null) return Date.now();
  if (typeof source === "function") return resolveNow(source());
  if (source instanceof Date) {
    const ms = source.getTime();
    if (!Number.isFinite(ms)) throw new Error("now Date is invalid");
    return ms;
  }
  if (typeof source === "number") {
    if (!Number.isFinite(source)) throw new Error("now must be a finite number");
    return source;
  }
  if (typeof source === "string") {
    const ms = Date.parse(source);
    if (!Number.isFinite(ms)) throw new Error("now string is not a valid timestamp");
    return ms;
  }
  throw new Error("now must be a function, Date, number, ISO timestamp or {now}");
}

/**
 * Automatic eligibility check. Returns true only when every gate is explicitly
 * present and valid; malformed input returns false rather than throwing.
 */
export function isEligible(record, nowOption) {
  try {
    if (!isPlainObject(record)) return false;
    const nowMs = resolveNow(nowOption);

    if (record.status !== "active") return false;
    if (!isNonEmptyString(record.assetKey) || !isNonEmptyString(record.datasetKey)) return false;
    if (!isNonEmptyString(record.adapter)) return false;

    const canonicalUrl = parseHttpsUrl(record.canonicalUrl);
    if (!canonicalUrl) return false;

    if (!isPlainObject(record.origin) || record.origin.reviewed !== true) return false;
    const originUrl = parseHttpsOrigin(record.origin.url);
    if (!originUrl || originUrl.origin !== canonicalUrl.origin) return false;

    if (record.schemaComplete !== true) return false;
    validateFieldList(record.columns, "columns");
    validateFieldList(record.observedFields, "observedFields");
    if (record.observedFields.length === 0) return false;

    if (typeof record.checksum !== "string" || !HEX64_RE.test(record.checksum)) return false;

    const evidence = record.licenceEvidence;
    if (!isPlainObject(evidence)) return false;
    if (evidence.status !== "confirmed-open") return false;
    if (!parseHttpsUrl(evidence.evidenceUrl)) return false;
    if (evidence.commercial === false) return false;

    if (!isValidTimestamp(record.checkedAt) || !isValidTimestamp(record.expiresAt)) return false;
    const checkedMs = Date.parse(record.checkedAt);
    const expiresMs = Date.parse(record.expiresAt);
    if (!(expiresMs > checkedMs)) return false;
    if (!(expiresMs > nowMs)) return false;

    return true;
  } catch {
    return false;
  }
}

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedObject(entries) {
  const out = {};
  for (const [key, value] of entries) out[key] = value;
  return Object.freeze(out);
}

/**
 * Build a deterministic immutable-by-default registry from plain profile
 * records. Options: { now } where now is a clock function, Date, number or ISO
 * timestamp. Duplicate assetKey values are rejected. Profiles may share a
 * datasetKey; dataset lookups return them sorted by assetKey.
 */
export function createRegistry(records, options = {}) {
  if (!Array.isArray(records)) throw new Error("records must be an array");
  if (!isPlainObject(options)) throw new Error("options must be a plain object");

  const nowSource = hasField(options, "now") ? options.now : Date.now;
  const clock = () => resolveNow(nowSource);
  // Fail early on an invalid fixed clock value.
  clock();

  const byAsset = new Map();
  const datasetKeys = new Map();

  for (const raw of records) {
    const profile = validateProfile(raw);
    if (byAsset.has(profile.assetKey)) {
      throw new Error(`duplicate assetKey: ${profile.assetKey}`);
    }
    byAsset.set(profile.assetKey, profile);
  }

  const orderedAssets = [...byAsset.keys()].sort(compareKeys);
  for (const assetKey of orderedAssets) {
    const datasetKey = byAsset.get(assetKey).datasetKey;
    let list = datasetKeys.get(datasetKey);
    if (!list) {
      list = [];
      datasetKeys.set(datasetKey, list);
    }
    list.push(assetKey);
  }
  for (const list of datasetKeys.values()) list.sort(compareKeys);

  for (const key of datasetKeys.keys()) Object.freeze(datasetKeys.get(key));

  const assetOrder = Object.freeze([...orderedAssets]);

  function lookupByAssetKey(assetKey) {
    if (typeof assetKey !== "string") return null;
    return byAsset.get(assetKey) || null;
  }

  function lookupByDatasetKey(datasetKey) {
    if (typeof datasetKey !== "string") return Object.freeze([]);
    const keys = datasetKeys.get(datasetKey);
    if (!keys) return Object.freeze([]);
    return Object.freeze(keys.map((key) => byAsset.get(key)).filter(Boolean));
  }

  function lookup(assetKey) {
    return lookupByAssetKey(assetKey);
  }

  function eligibleCheck(recordOrKey, at) {
    const record =
      typeof recordOrKey === "string" ? byAsset.get(recordOrKey) : recordOrKey;
    if (!record) return false;
    return isEligible(record, at === undefined ? clock() : at);
  }

  function activeProfiles() {
    const nowMs = clock();
    const active = [];
    for (const assetKey of assetOrder) {
      const profile = byAsset.get(assetKey);
      if (isEligible(profile, nowMs)) active.push(profile);
    }
    return Object.freeze(active);
  }

  function quarantine(assetKey, reason, at) {
    if (typeof assetKey !== "string" || !byAsset.has(assetKey)) {
      throw new Error(`unknown assetKey: ${assetKey}`);
    }
    if (!isNonEmptyString(reason)) throw new Error("quarantine reason must be a non-empty string");
    const whenMs = at === undefined ? clock() : resolveNow(at);
    const previous = byAsset.get(assetKey);
    const next = {
      ...cloneValue(previous),
      status: "quarantined",
      quarantineReason: reason,
      quarantinedAt: new Date(whenMs).toISOString(),
    };
    if (previous.status !== "quarantined") next.previousStatus = previous.status;
    const frozen = validateProfile(next);
    byAsset.set(assetKey, frozen);
    return frozen;
  }

  function profiles() {
    return Object.freeze(assetOrder.map((key) => byAsset.get(key)));
  }

  function stats(at) {
    const nowMs = at === undefined ? clock() : resolveNow(at);
    const counts = {};
    for (const status of STATUS_ORDER) counts[status] = 0;
    let eligible = 0;
    let expired = 0;
    for (const assetKey of assetOrder) {
      const profile = byAsset.get(assetKey);
      counts[profile.status] += 1;
      if (Date.parse(profile.expiresAt) <= nowMs) expired += 1;
      if (isEligible(profile, nowMs)) eligible += 1;
    }
    return Object.freeze({
      total: assetOrder.length,
      eligible,
      expired,
      byStatus: sortedObject(STATUS_ORDER.map((status) => [status, counts[status]])),
    });
  }

  return Object.freeze({
    lookup,
    lookupByAssetKey,
    lookupByDatasetKey,
    lookupDataset: lookupByDatasetKey,
    isEligible: (recordOrKey, at) => eligibleCheck(recordOrKey, at),
    activeProfiles,
    quarantine,
    profiles,
    stats,
  });
}

export { STATUS_ORDER };
