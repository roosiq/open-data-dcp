// Fail-closed rights resolution for harvested open-data distributions.
//
// A harvested licenceClaim is metadata only. It never grants content-read
// permission here. Permission is granted only by a validated, reviewed evidence
// record whose exact scope covers the asset (or a clearly defined publisher or
// host policy). Missing, ambiguous, malformed, denied, restricted, or mismatched
// evidence resolves to allowed=false.

import licencesData from "../../data/licences.json" with { type: "json" };

export const EVIDENCE_SET_VERSION = 1;
export const VALID_SCOPE_TYPES = Object.freeze(["asset", "publisher", "host"]);
export const VALID_EVIDENCE_STATUSES = Object.freeze(["confirmed-open", "denied"]);
export const REQUIRED_PERMISSIONS = Object.freeze([
  "commercialUse",
  "redistribution",
  "modification",
]);

const DISTRIBUTION_CLAIM_STATUSES = new Set(["confirmed-open", "unknown", "ineligible"]);
const EVIDENCE_SET_FIELDS = new Set(["version", "updatedAt", "evidence"]);
const EVIDENCE_FIELDS = new Set([
  "evidenceId",
  "licenceId",
  "status",
  "scope",
  "evidenceUrl",
  "evidenceQuote",
  "evidenceHash",
  "retrievedAt",
  "permissions",
  "reviewer",
  "ruleId",
]);
const SCOPE_FIELDS = Object.freeze({
  asset: new Set(["type", "assetKey", "datasetKey", "publisher", "publisherId", "host"]),
  publisher: new Set(["type", "publisher", "publisherId", "host"]),
  host: new Set(["type", "host", "publisher", "publisherId"]),
});
const PERMISSION_FIELDS = new Set([
  "commercialUse",
  "redistribution",
  "modification",
  "attribution",
  "shareAlike",
]);
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ISO_TS_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function normUrl(value) {
  if (!nonEmptyString(value)) return null;
  try {
    const url = new URL(value.trim());
    url.hash = "";
    return url.toString().replace(/\/+$/, "").toLowerCase();
  } catch {
    return null;
  }
}

// Known restricted entries from the read-only licence catalogue are denied even
// if a malformed evidence record claims otherwise. The catalogue itself is not
// used as an allow-list or as a fallback.
function buildRestrictedLicenceCatalog(data) {
  const restricted = new Set();
  const entries = Array.isArray(data?.licences) ? data.licences : [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (entry.commercial === true && entry.noDerivatives !== true) continue;
    for (const token of [
      entry.normalizedId,
      ...(Array.isArray(entry.ids) ? entry.ids : []),
      ...(Array.isArray(entry.labels) ? entry.labels : []),
    ]) {
      if (nonEmptyString(token)) restricted.add(normText(token));
    }
    for (const token of [entry.url, ...(Array.isArray(entry.urls) ? entry.urls : [])]) {
      const normalized = normUrl(token);
      if (normalized) restricted.add(normalized);
    }
  }
  return restricted;
}

const RESTRICTED_LICENCE_TOKENS = buildRestrictedLicenceCatalog(licencesData);

function isRestrictedLicenceId(licenceId) {
  if (!nonEmptyString(licenceId)) return true;
  const text = licenceId.trim();
  if (RESTRICTED_LICENCE_TOKENS.has(normText(text))) return true;
  const normalizedUrl = normUrl(text);
  if (normalizedUrl && RESTRICTED_LICENCE_TOKENS.has(normalizedUrl)) return true;
  if (/(^|[^a-z])(nc|nd)([^a-z]|$)/i.test(text)) return true;
  if (/non[-\s]?commercial|no[-\s]?derivatives|all rights reserved|proprietary/i.test(text)) {
    return true;
  }
  return false;
}

function isIsoTimestamp(value) {
  return (
    typeof value === "string" &&
    ISO_TS_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isIsoDateOrTimestamp(value) {
  if (typeof value !== "string") return false;
  if (ISO_DATE_RE.test(value)) {
    const parsed = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(parsed);
  }
  return isIsoTimestamp(value);
}

function isValidScopeHost(value) {
  return typeof value === "string" && value === value.trim() && HOST_RE.test(value);
}

function isValidHttpsUrl(value) {
  if (!nonEmptyString(value)) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function pushError(errors, path, code, message) {
  errors.push({ path, code, message });
}

function validateScope(scope, path, errors) {
  if (!isPlainObject(scope)) {
    pushError(errors, path, "scope-expected-object", "scope must be an object");
    return;
  }
  if (!VALID_SCOPE_TYPES.includes(scope.type)) {
    pushError(
      errors,
      `${path}.type`,
      "invalid-scope-type",
      `scope.type must be one of ${VALID_SCOPE_TYPES.join(", ")}`
    );
    return;
  }

  const allowedFields = SCOPE_FIELDS[scope.type];
  for (const key of Object.keys(scope)) {
    if (!allowedFields.has(key)) {
      pushError(
        errors,
        `${path}.${key}`,
        "unexpected-scope-field",
        `scope field "${key}" is not allowed for scope type ${scope.type}`
      );
    }
  }

  if (scope.type === "asset") {
    if (!nonEmptyString(scope.assetKey)) {
      pushError(errors, `${path}.assetKey`, "missing-asset-key", "asset scope requires an exact assetKey");
    }
    if (scope.datasetKey !== undefined && !nonEmptyString(scope.datasetKey)) {
      pushError(errors, `${path}.datasetKey`, "invalid-dataset-key", "datasetKey must be a non-empty string");
    }
  }

  if (scope.type === "publisher" && !nonEmptyString(scope.publisher)) {
    pushError(errors, `${path}.publisher`, "missing-publisher", "publisher scope requires an exact publisher");
  }

  if (scope.type === "host" && !isValidScopeHost(scope.host)) {
    pushError(
      errors,
      `${path}.host`,
      "invalid-host",
      "host scope requires an exact lowercase hostname without scheme, port, path, or wildcard"
    );
  }

  if (scope.publisher !== undefined && !nonEmptyString(scope.publisher)) {
    pushError(errors, `${path}.publisher`, "invalid-publisher", "publisher must be a non-empty string");
  }
  if (scope.publisherId !== undefined && !nonEmptyString(scope.publisherId)) {
    pushError(errors, `${path}.publisherId`, "invalid-publisher-id", "publisherId must be a non-empty string");
  }
  if (scope.host !== undefined && !isValidScopeHost(scope.host)) {
    pushError(
      errors,
      `${path}.host`,
      "invalid-host",
      "host must be an exact lowercase hostname without scheme, port, path, or wildcard"
    );
  }
}

function validatePermissions(permissions, path, errors) {
  if (!isPlainObject(permissions)) {
    pushError(errors, path, "permissions-expected-object", "permissions must be an object");
    return;
  }
  for (const key of Object.keys(permissions)) {
    if (!PERMISSION_FIELDS.has(key)) {
      pushError(errors, `${path}.${key}`, "unexpected-permission-field", `unknown permission field "${key}"`);
    }
  }
  for (const key of REQUIRED_PERMISSIONS) {
    if (typeof permissions[key] !== "boolean") {
      pushError(errors, `${path}.${key}`, "invalid-permission", `${key} must be a boolean`);
    }
  }
  for (const key of ["attribution", "shareAlike"]) {
    if (permissions[key] !== undefined && typeof permissions[key] !== "boolean") {
      pushError(errors, `${path}.${key}`, "invalid-permission", `${key} must be a boolean when present`);
    }
  }
}

/**
 * Validate one reviewed licence-evidence record.
 * Returns { valid, errors }. Never throws.
 */
export function validateEvidenceRecord(record, index = null) {
  const path = index === null ? "$" : `evidence[${index}]`;
  const errors = [];
  if (!isPlainObject(record)) {
    pushError(errors, path, "evidence-expected-object", "evidence record must be an object");
    return { valid: false, errors };
  }

  for (const key of Object.keys(record)) {
    if (!EVIDENCE_FIELDS.has(key)) {
      pushError(errors, `${path}.${key}`, "unexpected-field", `unknown evidence field "${key}"`);
    }
  }

  if (record.evidenceId !== undefined && !nonEmptyString(record.evidenceId)) {
    pushError(errors, `${path}.evidenceId`, "invalid-evidence-id", "evidenceId must be a non-empty string when present");
  }
  if (!nonEmptyString(record.licenceId)) {
    pushError(errors, `${path}.licenceId`, "missing-licence-id", "licenceId must be a non-empty string");
  }
  if (!VALID_EVIDENCE_STATUSES.includes(record.status)) {
    pushError(
      errors,
      `${path}.status`,
      "invalid-status",
      `status must be one of ${VALID_EVIDENCE_STATUSES.join(", ")}`
    );
  }

  validateScope(record.scope, `${path}.scope`, errors);

  if (!isValidHttpsUrl(record.evidenceUrl)) {
    pushError(
      errors,
      `${path}.evidenceUrl`,
      "invalid-evidence-url",
      "evidenceUrl must be an absolute HTTPS URL without credentials"
    );
  }

  let hasQuote = false;
  let hasHash = false;
  if (record.evidenceQuote !== undefined) {
    if (!nonEmptyString(record.evidenceQuote)) {
      pushError(errors, `${path}.evidenceQuote`, "invalid-evidence-quote", "evidenceQuote must be a non-empty string");
    } else {
      hasQuote = true;
    }
  }
  if (record.evidenceHash !== undefined) {
    if (typeof record.evidenceHash !== "string" || !SHA256_RE.test(record.evidenceHash)) {
      pushError(
        errors,
        `${path}.evidenceHash`,
        "invalid-evidence-hash",
        "evidenceHash must be a lowercase sha256:<64 hex> digest"
      );
    } else {
      hasHash = true;
    }
  }
  if (!hasQuote && !hasHash) {
    pushError(
      errors,
      `${path}.evidenceQuote`,
      "evidence-quote-or-hash-required",
      "at least one of evidenceQuote or evidenceHash is required"
    );
  }

  if (!isIsoTimestamp(record.retrievedAt)) {
    pushError(
      errors,
      `${path}.retrievedAt`,
      "invalid-retrieved-at",
      "retrievedAt must be an ISO 8601 timestamp with timezone"
    );
  }

  validatePermissions(record.permissions, `${path}.permissions`, errors);

  if (!nonEmptyString(record.reviewer)) {
    pushError(errors, `${path}.reviewer`, "missing-reviewer", "reviewer must be a non-empty string");
  }
  if (!nonEmptyString(record.ruleId)) {
    pushError(errors, `${path}.ruleId`, "missing-rule-id", "ruleId must be a non-empty string");
  }

  if (record.status === "confirmed-open") {
    if (
      isPlainObject(record.permissions) &&
      REQUIRED_PERMISSIONS.some((key) => record.permissions[key] !== true)
    ) {
      pushError(
        errors,
        `${path}.permissions`,
        "confirmed-open-requires-all-permissions",
        "confirmed-open evidence requires commercialUse, redistribution, and modification to be true"
      );
    }
    if (nonEmptyString(record.licenceId) && isRestrictedLicenceId(record.licenceId)) {
      pushError(
        errors,
        `${path}.licenceId`,
        "restricted-licence-not-open",
        "noncommercial, no-derivatives, or restricted licence identifiers cannot be confirmed-open"
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validate a reviewed evidence set. The whole set is rejected if any record is
 * malformed, so a bad ledger entry can never silently disappear while another
 * entry grants access.
 * Returns { valid, errors, count }. Never throws.
 */
export function validateEvidenceSet(evidenceSet) {
  const errors = [];
  if (!isPlainObject(evidenceSet)) {
    pushError(errors, "$", "evidence-set-expected-object", "evidence set must be an object");
    return { valid: false, errors, count: 0 };
  }
  for (const key of Object.keys(evidenceSet)) {
    if (!EVIDENCE_SET_FIELDS.has(key)) {
      pushError(errors, `$.${key}`, "unexpected-field", `unknown evidence-set field "${key}"`);
    }
  }
  if (evidenceSet.version !== EVIDENCE_SET_VERSION) {
    pushError(
      errors,
      "$.version",
      "unsupported-version",
      `evidence set version must be ${EVIDENCE_SET_VERSION}`
    );
  }
  if (evidenceSet.updatedAt !== undefined && !isIsoDateOrTimestamp(evidenceSet.updatedAt)) {
    pushError(
      errors,
      "$.updatedAt",
      "invalid-updated-at",
      "updatedAt must be an ISO 8601 date or timestamp"
    );
  }
  if (!Array.isArray(evidenceSet.evidence)) {
    pushError(errors, "$.evidence", "evidence-expected-array", "evidence must be an array");
    return { valid: false, errors, count: 0 };
  }
  evidenceSet.evidence.forEach((record, index) => {
    const result = validateEvidenceRecord(record, index);
    errors.push(...result.errors);
  });
  return { valid: errors.length === 0, errors, count: evidenceSet.evidence.length };
}

function firstNonEmptyString(values) {
  for (const value of values) {
    if (nonEmptyString(value)) return value.trim();
  }
  return null;
}

function hostFromAsset(asset) {
  for (const candidate of [asset?.url, asset?.accessUrl]) {
    if (!nonEmptyString(candidate)) continue;
    try {
      const url = new URL(candidate.trim());
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      if (host) return host;
    } catch {
      // Try the next URL-bearing field.
    }
  }
  return null;
}

function claimStatusOf(container) {
  if (!isPlainObject(container) || !Object.prototype.hasOwnProperty.call(container, "licenceClaim")) {
    return "missing";
  }
  const claim = container.licenceClaim;
  if (claim === null || claim === undefined) return "missing";
  if (!isPlainObject(claim)) return "malformed";
  return DISTRIBUTION_CLAIM_STATUSES.has(claim.status) ? claim.status : "malformed";
}

function buildAssetContext(asset, dataset) {
  const assetObject = isPlainObject(asset) ? asset : null;
  const datasetObject = isPlainObject(dataset) ? dataset : null;
  const assetKey = firstNonEmptyString([assetObject?.key]);
  const datasetKey = firstNonEmptyString([datasetObject?.key, assetObject?.recordKey]);
  return {
    validAsset: Boolean(assetObject && assetKey),
    assetKey,
    datasetKey,
    publisher: firstNonEmptyString([datasetObject?.publisher, assetObject?.publisher]),
    publisherId: firstNonEmptyString([datasetObject?.publisherId, assetObject?.publisherId]),
    host: assetObject ? hostFromAsset(assetObject) : null,
    claimStatus: assetObject ? claimStatusOf(assetObject) : "missing",
    datasetClaimStatus: datasetObject ? claimStatusOf(datasetObject) : "missing",
  };
}

function permissionsPermitOpenUse(permissions) {
  return (
    isPlainObject(permissions) &&
    REQUIRED_PERMISSIONS.every((key) => permissions[key] === true)
  );
}

function scopeMatches(scope, context) {
  if (!isPlainObject(scope)) return false;
  if (scope.type === "asset") {
    if (!context.assetKey || scope.assetKey !== context.assetKey) return false;
    if (scope.datasetKey !== undefined && scope.datasetKey !== context.datasetKey) return false;
    if (
      scope.publisher !== undefined &&
      (!context.publisher || normText(scope.publisher) !== normText(context.publisher))
    ) {
      return false;
    }
    if (scope.publisherId !== undefined && scope.publisherId !== context.publisherId) return false;
    if (scope.host !== undefined && scope.host !== context.host) return false;
    return true;
  }
  if (scope.type === "publisher") {
    if (!context.publisher || normText(scope.publisher) !== normText(context.publisher)) {
      return false;
    }
    if (scope.publisherId !== undefined && scope.publisherId !== context.publisherId) return false;
    if (scope.host !== undefined && scope.host !== context.host) return false;
    return true;
  }
  if (scope.type === "host") {
    if (!context.host || scope.host !== context.host) return false;
    if (
      scope.publisher !== undefined &&
      (!context.publisher || normText(scope.publisher) !== normText(context.publisher))
    ) {
      return false;
    }
    if (scope.publisherId !== undefined && scope.publisherId !== context.publisherId) return false;
    return true;
  }
  return false;
}

function evidenceView(record) {
  return {
    evidenceId: record.evidenceId ?? null,
    licenceId: record.licenceId,
    status: record.status,
    scope: { ...record.scope },
    evidenceUrl: record.evidenceUrl,
    evidenceQuote: record.evidenceQuote ?? null,
    evidenceHash: record.evidenceHash ?? null,
    retrievedAt: record.retrievedAt,
    permissions: { ...record.permissions },
    reviewer: record.reviewer,
    ruleId: record.ruleId,
  };
}

/**
 * Resolve whether a distribution may have its content read.
 *
 * @param {object} asset harvested distribution record
 * @param {object} dataset parent harvested dataset record
 * @param {object} evidenceSet reviewed evidence set (see data/licence-evidence)
 * @returns {object} { allowed, status, reason, ...evidence context }
 *
 * allowed is true only when the evidence set validates and a matching
 * confirmed-open record permits commercial use, redistribution, and
 * modification under an exact asset, publisher, or host scope. Harvested
 * licenceClaim values are reported for accounting but are never trusted as
 * permission.
 */
export function resolveRights(asset, dataset, evidenceSet) {
  const context = buildAssetContext(asset, dataset);
  const base = {
    allowed: false,
    status: "unknown",
    reason: "no-evidence",
    assetKey: context.assetKey,
    datasetKey: context.datasetKey,
    publisher: context.publisher,
    publisherId: context.publisherId,
    host: context.host,
    claimStatus: context.claimStatus,
    datasetClaimStatus: context.datasetClaimStatus,
    licenceId: null,
    matchedEvidenceId: null,
    matchedScopeType: null,
    evidence: null,
  };

  if (!context.validAsset) {
    return { ...base, status: "denied", reason: "invalid-asset" };
  }
  if (dataset !== undefined && dataset !== null && !isPlainObject(dataset)) {
    return { ...base, status: "denied", reason: "invalid-dataset" };
  }
  if (evidenceSet === undefined || evidenceSet === null) {
    return base;
  }

  const validation = validateEvidenceSet(evidenceSet);
  if (!validation.valid) {
    return {
      ...base,
      status: "denied",
      reason: "invalid-evidence-set",
      validationErrors: validation.errors,
    };
  }
  if (validation.count === 0) {
    return base;
  }

  const matches = evidenceSet.evidence.filter((record) => scopeMatches(record.scope, context));
  if (matches.length === 0) {
    return { ...base, status: "unknown", reason: "scope-mismatch" };
  }

  // An explicit denial always wins over an allow for the same asset.
  const denied = matches.find((record) => record.status === "denied");
  if (denied) {
    return {
      ...base,
      status: "denied",
      reason: "evidence-denied",
      licenceId: denied.licenceId,
      matchedEvidenceId: denied.evidenceId ?? null,
      matchedScopeType: denied.scope.type,
      evidence: evidenceView(denied),
    };
  }

  // Defensive re-check: validation already enforces these conditions.
  const allowed = matches.find(
    (record) =>
      record.status === "confirmed-open" &&
      permissionsPermitOpenUse(record.permissions) &&
      !isRestrictedLicenceId(record.licenceId)
  );
  if (!allowed) {
    return { ...base, status: "denied", reason: "not-open-evidence" };
  }

  return {
    ...base,
    allowed: true,
    status: "allowed",
    reason: "evidence-confirmed-open",
    licenceId: allowed.licenceId,
    matchedEvidenceId: allowed.evidenceId ?? null,
    matchedScopeType: allowed.scope.type,
    evidence: evidenceView(allowed),
  };
}

/**
 * Summarize a list of resolveRights() results for reporting.
 * Counts are assertions over the supplied array; malformed entries count as
 * denied so callers cannot accidentally inflate allowed totals.
 */
export function summarizeRights(results) {
  const summary = {
    total: 0,
    allowed: 0,
    denied: 0,
    unknown: 0,
    byStatus: { allowed: 0, denied: 0, unknown: 0 },
    byReason: {},
    byClaimStatus: {},
  };
  const list = Array.isArray(results) ? results : [];
  for (const result of list) {
    summary.total += 1;
    const allowed = result?.allowed === true && result?.status === "allowed";
    const status = allowed ? "allowed" : result?.status === "denied" ? "denied" : "unknown";
    if (allowed) summary.allowed += 1;
    else if (status === "denied") summary.denied += 1;
    else summary.unknown += 1;
    summary.byStatus[status] += 1;

    const reason = typeof result?.reason === "string" ? result.reason : "unknown";
    summary.byReason[reason] = (summary.byReason[reason] ?? 0) + 1;

    const claimStatus =
      typeof result?.claimStatus === "string" ? result.claimStatus : "missing";
    summary.byClaimStatus[claimStatus] = (summary.byClaimStatus[claimStatus] ?? 0) + 1;
  }
  return summary;
}
