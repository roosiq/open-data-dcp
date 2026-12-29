// Read-only runtime for the published verified-asset registry.
//
// Published artifacts live under public/assets/v1/ and are read through the
// existing env.ASSETS binding:
//   /assets/v1/manifest.json
//   /assets/v1/profiles/<shard>.json
//
// All loading is request-scoped: a runtime instance created for one request
// memoizes the manifest and shards it reads, so repeated lookups in that
// request share work. Nothing is cached at module scope, so a republished
// manifest is picked up by the next request instead of going stale.
//
// Runtime resolution is strict: only active, unexpired and registry-eligible
// profiles are exposed as query datasets. Rejected profiles fail with a clear
// Problem before any publisher fetch is attempted.

import { Problem, b64urlEncode, b64urlDecode, stableStringify } from "../lib.js";
import { isEligible } from "./registry.js";

export const ASSETS_BASE_PATH = "/assets/v1";
export const MANIFEST_PATH = `${ASSETS_BASE_PATH}/manifest.json`;
export const VERIFIED_DATASET_PREFIX = "verified:";
export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 500;

export const VERIFIED_FILTERS = Object.freeze([
  "eq",
  "ne",
  "in",
  "contains",
  "gt",
  "gte",
  "lt",
  "lte",
  "range",
  "isNull",
]);

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function assetsUnavailable(detail = "The published verified-asset registry is not available.") {
  return new Problem(503, "assets-unavailable", "Asset registry unavailable", detail);
}

function assetUrlFor(origin, relativePath) {
  if (typeof relativePath !== "string" || !relativePath.trim()) {
    throw assetsUnavailable("The published asset path is missing.");
  }
  const baseOrigin = origin || "https://dcp.invalid";
  const base = new URL(`${ASSETS_BASE_PATH}/`, baseOrigin);
  const url = relativePath.startsWith("/")
    ? new URL(relativePath, baseOrigin)
    : new URL(relativePath, base);
  if (!url.pathname.startsWith(`${ASSETS_BASE_PATH}/`)) {
    throw assetsUnavailable("The published asset path escapes the asset registry.");
  }
  return url.href;
}

function normalizeLimits(input) {
  if (input === undefined || input === null || input === "") {
    return DEFAULT_LIST_LIMIT;
  }
  const n = Number(input);
  if (!Number.isInteger(n) || n < 1) {
    throw new Problem(400, "invalid-query", "Invalid limit", "limit must be a positive integer.");
  }
  if (n > MAX_LIST_LIMIT) {
    throw new Problem(
      400,
      "too-large",
      "Limit too large",
      `The asset list returns at most ${MAX_LIST_LIMIT} profiles per page.`,
      { maxPageSize: MAX_LIST_LIMIT }
    );
  }
  return n;
}

function decodeOffsetCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  try {
    const decoded = JSON.parse(b64urlDecode(String(cursor)));
    if (!decoded || !Number.isInteger(decoded.o) || decoded.o < 0) throw new Error("bad cursor");
    return decoded.o;
  } catch {
    throw new Problem(
      400,
      "invalid-query",
      "Invalid cursor",
      "The cursor is not valid for this resource. Request the first page without a cursor."
    );
  }
}

function encodeOffsetCursor(offset) {
  return b64urlEncode(stableStringify({ o: offset }));
}

/** Dataset ID for a verified asset key: verified:<base64url(assetKey)>. */
export function verifiedDatasetId(assetKey) {
  if (!isNonEmptyString(assetKey)) return null;
  return `${VERIFIED_DATASET_PREFIX}${b64urlEncode(String(assetKey))}`;
}

export function isVerifiedDatasetId(id) {
  return typeof id === "string" && id.startsWith(VERIFIED_DATASET_PREFIX);
}

/** Decode a verified dataset ID into its assetKey, or null when malformed. */
export function assetKeyFromVerifiedDatasetId(id) {
  if (!isVerifiedDatasetId(id)) return null;
  const encoded = id.slice(VERIFIED_DATASET_PREFIX.length);
  if (!encoded) return null;
  try {
    const decoded = b64urlDecode(encoded);
    return isNonEmptyString(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function normalizeShardPath(shard) {
  if (shard && typeof shard === "object") {
    if (typeof shard.path === "string" && shard.path.trim()) return shard.path;
    if (typeof shard.id === "string" && shard.id.trim()) return `profiles/${shard.id}.json`;
  }
  if (typeof shard === "string" && shard.trim()) return shard;
  return null;
}

function hostOfUrl(raw) {
  try {
    return new URL(String(raw)).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function verifiedColumns(fields) {
  const out = [];
  const seen = new Set();
  for (const field of Array.isArray(fields) ? fields : []) {
    let name = null;
    let type = "string";
    if (typeof field === "string") {
      name = field;
    } else if (field && typeof field === "object" && typeof field.name === "string") {
      name = field.name;
      if (typeof field.type === "string" && field.type.trim()) type = field.type.trim();
    }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, type, filters: VERIFIED_FILTERS });
  }
  return out;
}

function eligibilityProblem(profile, assetKey, nowMs) {
  if (!profile || typeof profile !== "object") {
    return new Problem(404, "dataset-not-found", "Unknown dataset", `No asset with key "${assetKey}".`, {
      assetKey,
    });
  }
  const status = typeof profile.status === "string" && profile.status ? profile.status : "unknown";
  if (profile.status !== "active") {
    const reason = status === "quarantined" ? "quarantined" : status === "pending" ? "pending" : `status-${status}`;
    return new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${assetKey}" has status "${status}" and cannot be queried.`,
      { assetKey, assetStatus: status, reason }
    );
  }
  const expiresMs = Date.parse(profile.expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${assetKey}" has no valid expiry timestamp and cannot be queried.`,
      { assetKey, assetStatus: status, reason: "invalid-expiry" }
    );
  }
  if (!(expiresMs > nowMs)) {
    return new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${assetKey}" expired at ${profile.expiresAt} and cannot be queried.`,
      { assetKey, assetStatus: status, reason: "expired", expiredAt: profile.expiresAt }
    );
  }
  if (!profile.origin || profile.origin.reviewed !== true) {
    return new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${assetKey}" has an unreviewed publisher origin and cannot be queried.`,
      { assetKey, assetStatus: status, reason: "unreviewed-origin" }
    );
  }
  if (!isEligible(profile, nowMs)) {
    return new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${assetKey}" does not satisfy the verified-connector eligibility gates and cannot be queried.`,
      { assetKey, assetStatus: status, reason: "ineligible" }
    );
  }
  const columns = verifiedColumns(
    Array.isArray(profile.observedFields) && profile.observedFields.length
      ? profile.observedFields
      : profile.columns
  );
  if (columns.length === 0) {
    return new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${assetKey}" has no verified columns and cannot be queried.`,
      { assetKey, assetStatus: status, reason: "no-columns" }
    );
  }
  return null;
}

/** Compact Explore-catalog summary for a verified profile. */
export function verifiedDatasetSummary(profile) {
  if (!profile || typeof profile !== "object") return null;
  const assetKey = typeof profile.assetKey === "string" ? profile.assetKey : "";
  if (!assetKey) return null;
  const id = verifiedDatasetId(assetKey);
  const evidence =
    profile.licenceEvidence && typeof profile.licenceEvidence === "object"
      ? profile.licenceEvidence
      : null;
  const licenceUrl =
    (evidence && isNonEmptyString(evidence.evidenceUrl) && evidence.evidenceUrl) ||
    (isNonEmptyString(profile.landing) && profile.landing) ||
    profile.canonicalUrl ||
    null;
  return {
    id,
    assetKey,
    datasetKey: profile.datasetKey ?? null,
    title:
      (isNonEmptyString(profile.title) && profile.title) ||
      (isNonEmptyString(profile.datasetTitle) && profile.datasetTitle) ||
      assetKey,
    datasetTitle: isNonEmptyString(profile.datasetTitle) ? profile.datasetTitle : null,
    publisher:
      (isNonEmptyString(profile.publisher) && profile.publisher) ||
      (isNonEmptyString(profile.source) && profile.source) ||
      hostOfUrl(profile.canonicalUrl) ||
      "verified-asset",
    source: profile.source ?? null,
    licence: {
      id:
        (isNonEmptyString(profile.licenceId) && profile.licenceId) ||
        (evidence && evidence.status === "confirmed-open" ? "confirmed-open" : "see-evidence"),
      url: licenceUrl,
      commercial: evidence && typeof evidence.commercial === "boolean" ? evidence.commercial : null,
      shareAlike: evidence && typeof evidence.shareAlike === "boolean" ? evidence.shareAlike : null,
    },
    format: profile.format ?? null,
    rowCount: Number.isInteger(profile.rowCount) ? profile.rowCount : null,
    verified: true,
    adapter: profile.adapter ?? "verified",
    landingPage:
      (isNonEmptyString(profile.landing) && profile.landing) || profile.canonicalUrl || null,
    views: [{ name: "rows", shape: "table" }],
  };
}

/** Build the ephemeral query dataset for an eligible verified profile. */
export function buildVerifiedDataset(profile, options = {}) {
  const assetKey = profile.assetKey;
  const id = verifiedDatasetId(assetKey);
  const fields =
    Array.isArray(profile.observedFields) && profile.observedFields.length
      ? profile.observedFields
      : profile.columns;
  const columns = verifiedColumns(fields);
  const host = hostOfUrl(profile.canonicalUrl);
  const publisher =
    (isNonEmptyString(profile.publisher) && profile.publisher) ||
    (isNonEmptyString(profile.source) && profile.source) ||
    host ||
    "verified-asset";
  const evidence =
    profile.licenceEvidence && typeof profile.licenceEvidence === "object"
      ? profile.licenceEvidence
      : null;
  const licenceUrl =
    (evidence && isNonEmptyString(evidence.evidenceUrl) && evidence.evidenceUrl) ||
    (isNonEmptyString(profile.landing) && profile.landing) ||
    profile.canonicalUrl ||
    null;
  const licenceId =
    (isNonEmptyString(profile.licenceId) && profile.licenceId) ||
    (evidence && evidence.status === "confirmed-open" ? "confirmed-open" : "see-evidence");
  const checkedAt = isNonEmptyString(profile.checkedAt) ? profile.checkedAt : null;
  const modified = checkedAt && checkedAt.length >= 10 ? checkedAt.slice(0, 10) : checkedAt;
  const title =
    (isNonEmptyString(profile.title) && profile.title) ||
    (isNonEmptyString(profile.datasetTitle) && profile.datasetTitle) ||
    `Verified asset ${assetKey}`;
  const source = isNonEmptyString(profile.source) ? profile.source : null;
  const adapter = isNonEmptyString(profile.adapter) ? profile.adapter : "verified";
  const format = isNonEmptyString(profile.format) ? profile.format : null;

  return {
    id,
    title,
    description: `Verified data asset from ${publisher}${source ? ` (${source})` : ""}. Rows are fetched on demand from the canonical publisher URL and cached briefly.`,
    publisher,
    licence: {
      id: licenceId,
      url: licenceUrl,
      commercial: evidence && typeof evidence.commercial === "boolean" ? evidence.commercial : null,
      shareAlike: evidence && typeof evidence.shareAlike === "boolean" ? evidence.shareAlike : null,
      credit:
        evidence && evidence.status === "confirmed-open"
          ? `${publisher}; licence evidence: ${evidence.evidenceUrl || licenceUrl || "linked profile"}`
          : `${publisher}; see the verified asset profile for licence evidence.`,
    },
    version: null,
    modified,
    landingPage:
      (isNonEmptyString(profile.landing) && profile.landing) || profile.canonicalUrl || null,
    keywords: ["verified", "connector", source, adapter, format].filter(
      (value) => typeof value === "string" && value
    ),
    status: "open",
    views: [
      {
        name: "rows",
        shape: "table",
        adapter: "verified",
        maxPageSize: 500,
        columns,
      },
    ],
    _assetKey: assetKey,
    _verifiedProfile: profile,
    _origin: options.origin || "https://dcp.invalid",
    _ctx: options.ctx || {},
    _cache: options.cache,
  };
}

/**
 * Create a request-scoped asset runtime.
 *
 * options: { env, ctx, origin, now, cache }
 *   env.ASSETS   existing static-assets binding
 *   now          clock function/number/ISO (default Date.now)
 *   cache        optional Worker cache for publisher tables (passed to adapter)
 */
export function createAssetRuntime(options = {}) {
  const env = options.env;
  const ctx = options.ctx || {};
  const origin = options.origin || "https://dcp.invalid";
  const cache = options.cache;
  const nowFn = (() => {
    const value = options.now;
    if (typeof value === "function") return () => Number(value());
    if (typeof value === "number" && Number.isFinite(value)) return () => value;
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
      return () => Date.parse(value);
    }
    if (value instanceof Date && Number.isFinite(value.getTime())) return () => value.getTime();
    return () => Date.now();
  })();

  let manifestPromise = null;
  let allProfilesPromise = null;
  const shardPromises = new Map();

  async function fetchJson(relativePath, { noCache = false } = {}) {
    if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== "function") {
      throw assetsUnavailable("The published asset registry binding is not configured.");
    }
    const href = assetUrlFor(origin, relativePath);
    const headers = new Headers({ accept: "application/json" });
    if (noCache) {
      headers.set("cache-control", "no-cache");
      headers.set("pragma", "no-cache");
    }
    let response;
    try {
      response = await env.ASSETS.fetch(
        new Request(href, {
          method: "GET",
          headers,
          ...(noCache ? { cache: "no-store" } : {}),
        })
      );
    } catch {
      throw assetsUnavailable("The published asset registry could not be read.");
    }
    if (!response || !response.ok) {
      const status = response ? response.status : 0;
      throw assetsUnavailable(
        `The published asset registry file is unavailable${status ? ` (HTTP ${status})` : ""}.`
      );
    }
    let text;
    try {
      text = await response.text();
    } catch {
      throw assetsUnavailable("The published asset registry file could not be read.");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw assetsUnavailable("The published asset registry file is not valid JSON.");
    }
  }

  function getManifest({ refresh = false } = {}) {
    if (!manifestPromise || refresh) {
      manifestPromise = fetchJson(MANIFEST_PATH, { noCache: true }).then((manifest) => {
        if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
          throw assetsUnavailable("The published asset manifest is not valid.");
        }
        if (!Array.isArray(manifest.shards)) {
          throw assetsUnavailable("The published asset manifest has no shard list.");
        }
        return manifest;
      });
    }
    return manifestPromise;
  }

  function loadShard(shard) {
    const relativePath = normalizeShardPath(shard);
    if (!relativePath) {
      return Promise.reject(assetsUnavailable("The published asset manifest references an invalid shard."));
    }
    if (!shardPromises.has(relativePath)) {
      shardPromises.set(
        relativePath,
        fetchJson(relativePath).then((data) => {
          let profiles;
          if (Array.isArray(data)) profiles = data;
          else if (data && Array.isArray(data.profiles)) profiles = data.profiles;
          else if (data && Array.isArray(data.records)) profiles = data.records;
          else throw assetsUnavailable("A published asset shard is not valid.");
          const byKey = new Map();
          for (const profile of profiles) {
            if (profile && typeof profile.assetKey === "string" && !byKey.has(profile.assetKey)) {
              byKey.set(profile.assetKey, profile);
            }
          }
          return { profiles, byKey };
        })
      );
    }
    return shardPromises.get(relativePath);
  }

  async function getAllProfiles() {
    if (!allProfilesPromise) {
      allProfilesPromise = (async () => {
        const manifest = await getManifest();
        const loaded = await Promise.all(manifest.shards.map((shard) => loadShard(shard)));
        const out = [];
        for (const shard of loaded) out.push(...shard.profiles);
        return out;
      })();
    }
    return allProfilesPromise;
  }

  async function getAsset(assetKey) {
    if (typeof assetKey !== "string" || assetKey.length === 0) return null;
    const manifest = await getManifest();
    for (const shard of manifest.shards) {
      if (typeof shard.firstAssetKey === "string" && assetKey < shard.firstAssetKey) continue;
      if (typeof shard.lastAssetKey === "string" && assetKey > shard.lastAssetKey) continue;
      const loaded = await loadShard(shard);
      if (loaded.byKey.has(assetKey)) return loaded.byKey.get(assetKey);
    }
    return null;
  }

  async function listAssets(params = {}) {
    const status = typeof params.status === "string" && params.status !== "" ? params.status : null;
    const source = typeof params.source === "string" && params.source !== "" ? params.source : null;
    const limit = normalizeLimits(params.limit);
    const offset = decodeOffsetCursor(params.cursor);
    const profiles = await getAllProfiles();
    const matched = profiles.filter((profile) => {
      if (!profile || typeof profile !== "object") return false;
      if (status !== null && profile.status !== status) return false;
      if (source !== null && profile.source !== source) return false;
      return true;
    });
    matched.sort((a, b) => compareKeys(String(a.assetKey || ""), String(b.assetKey || "")));
    const page = matched.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const manifest = await getManifest();
    return {
      schemaVersion: 1,
      generatedAt: typeof manifest.generatedAt === "string" ? manifest.generatedAt : null,
      total: matched.length,
      count: page.length,
      limit,
      offset,
      next: nextOffset < matched.length ? encodeOffsetCursor(nextOffset) : null,
      filters: { status, source },
      assets: page,
    };
  }

  async function listVerifiedDatasets() {
    const profiles = await getAllProfiles();
    const nowMs = nowFn();
    const out = [];
    for (const profile of profiles) {
      if (!profile || typeof profile !== "object") continue;
      if (profile.status !== "active") continue;
      const expiresMs = Date.parse(profile.expiresAt);
      if (!Number.isFinite(expiresMs) || !(expiresMs > nowMs)) continue;
      const summary = verifiedDatasetSummary(profile);
      if (summary) out.push(summary);
    }
    out.sort((a, b) => compareKeys(String(a.assetKey), String(b.assetKey)));
    return out;
  }

  async function resolveVerifiedDataset(id) {
    const assetKey = assetKeyFromVerifiedDatasetId(id);
    if (assetKey === null) {
      throw new Problem(
        400,
        "invalid-query",
        "Invalid verified dataset id",
        `"${String(id)}" is not a valid verified asset dataset id.`
      );
    }
    const profile = await getAsset(assetKey);
    if (!profile) {
      throw new Problem(404, "dataset-not-found", "Unknown dataset", `No dataset with id "${id}".`, {
        suggestions: [],
      });
    }
    const problem = eligibilityProblem(profile, assetKey, nowFn());
    if (problem) throw problem;
    return buildVerifiedDataset(profile, { origin, ctx, cache });
  }

  return Object.freeze({
    getManifest,
    getAsset,
    listAssets,
    listVerifiedDatasets,
    resolveVerifiedDataset,
    verifiedDatasetId,
    assetKeyFromVerifiedDatasetId,
    isVerifiedDatasetId,
  });
}

export default createAssetRuntime;
