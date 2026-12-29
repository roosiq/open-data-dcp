// Versioned resource table cache boundary.
// Keys carry cache kind/versions + resource URL only (never question text).
// Envelopes preserve truncation/parser completeness fields and original
// retrievedAt; incomplete/legacy/version-mismatched entries are misses.

import { b64urlEncode, stableStringify } from "./lib.js";
import { LIMITS } from "./questions/limits.js";

export const CACHE_KINDS = Object.freeze({
  legacyOpen: "legacy-open",
  questionSemantic: "question-semantic",
});

export const CACHE_VERSIONS = Object.freeze({
  cacheVersion: "4",
  parserVersion: "open-parser-2",
  policyVersion: "1",
  validationVersion: "1",
});

function pickVersions(options = {}) {
  return {
    cacheKind: options.cacheKind || CACHE_KINDS.legacyOpen,
    cacheVersion: String(options.cacheVersion ?? CACHE_VERSIONS.cacheVersion),
    parserVersion: String(options.parserVersion ?? CACHE_VERSIONS.parserVersion),
    policyVersion: String(options.policyVersion ?? CACHE_VERSIONS.policyVersion),
    validationVersion: String(options.validationVersion ?? CACHE_VERSIONS.validationVersion),
  };
}

/**
 * Versioned cache key. Only whitelisted identity/version fields are included;
 * arbitrary options (including any question text a caller might pass) are
 * deliberately ignored.
 */
export function resourceCacheKey(origin, url, options = {}) {
  const v = pickVersions(options);
  const base = String(origin || "https://dcp.invalid").replace(/\/+$/, "");
  const payload = {
    kind: v.cacheKind,
    v: v.cacheVersion,
    parser: v.parserVersion,
    policy: v.policyVersion,
    validation: v.validationVersion,
    url: String(url),
  };
  return `${base}/dcp/open/c/${b64urlEncode(stableStringify(payload))}`;
}

export const cacheKey = resourceCacheKey;

export function parseCacheControl(value) {
  const out = {};
  if (!value) return out;
  for (const part of String(value).split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const key = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    if (!key) continue;
    if (eq === -1) {
      out[key] = true;
    } else {
      let val = trimmed.slice(eq + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      out[key] = val;
    }
  }
  return out;
}

export function effectiveTtlSeconds(table, options = {}) {
  const requestedRaw = options.ttlSeconds ?? options.cacheTtlSeconds ?? LIMITS.cacheSeconds;
  let ttl = Number(requestedRaw);
  if (!Number.isFinite(ttl)) ttl = LIMITS.cacheSeconds;
  ttl = Math.max(0, Math.min(LIMITS.cacheSeconds, Math.floor(ttl)));

  const upstream =
    table?.cacheControl ?? table?.source?.cacheControl ?? options.cacheControl ?? options.upstreamCacheControl ?? "";
  const cc = parseCacheControl(upstream);

  if (
    cc["no-store"] !== undefined ||
    cc.private !== undefined ||
    table?.private === true ||
    table?.noStore === true ||
    table?.cacheable === false
  ) {
    return 0;
  }
  if (cc["max-age"] !== undefined) {
    const maxAge = Number(cc["max-age"]);
    if (Number.isFinite(maxAge)) {
      if (maxAge <= 0) return 0;
      ttl = Math.min(ttl, Math.floor(maxAge));
    }
  }
  return Math.max(0, Math.min(LIMITS.cacheSeconds, ttl));
}

function normalizeCoercion(value) {
  if (value && typeof value === "object") return value;
  return { ruleVersion: "unknown", appliedRows: 0, rejectedRows: 0, markers: {}, lossy: false };
}

function normalizeTable(table, url) {
  const t = table && typeof table === "object" ? table : {};
  const rows = Array.isArray(t.rows) ? t.rows : [];
  const columns = Array.isArray(t.columns) ? t.columns : [];
  const retrievedAt =
    typeof t.retrievedAt === "string" && t.retrievedAt ? t.retrievedAt : new Date().toISOString();
  const truncated = Boolean(t.truncated);
  const truncationReasons = Array.isArray(t.truncationReasons)
    ? [...t.truncationReasons]
    : truncated
      ? ["row-cap"]
      : [];
  if (truncated && truncationReasons.length === 0) truncationReasons.push("row-cap");
  const columnsDropped = Number.isFinite(Number(t.columnsDropped)) ? Number(t.columnsDropped) : 0;
  const arrayCapHits = Number.isFinite(Number(t.arrayCapHits)) ? Number(t.arrayCapHits) : 0;
  const lateJsonKeys = Array.isArray(t.lateJsonKeys) ? [...t.lateJsonKeys] : [];
  const keysDiscoveredAfterData = Boolean(t.keysDiscoveredAfterData);
  const coercion = normalizeCoercion(t.coercion);
  const raggedRows = Number.isFinite(Number(t.raggedRows)) ? Number(t.raggedRows) : 0;
  const complete =
    typeof t.complete === "boolean"
      ? t.complete
      : !truncated &&
        truncationReasons.length === 0 &&
        columnsDropped === 0 &&
        arrayCapHits === 0 &&
        raggedRows === 0 &&
        !coercion.lossy;
  const source =
    t.source && typeof t.source === "object" ? t.source : { url: String(url), requested: String(url) };
  return {
    ...t,
    source,
    columns,
    rows,
    truncated,
    truncationReasons,
    columnsDropped,
    arrayCapHits,
    lateJsonKeys,
    keysDiscoveredAfterData,
    coercion,
    raggedRows,
    complete,
    retrievedAt,
    dataRows: Number.isFinite(Number(t.dataRows)) ? Number(t.dataRows) : rows.length,
  };
}

function isCompleteEnvelope(data, expected) {
  if (!data || typeof data !== "object") return false;
  if (data.cacheKind !== expected.cacheKind) return false;
  if (String(data.cacheVersion) !== expected.cacheVersion) return false;
  if (String(data.parserVersion) !== expected.parserVersion) return false;
  if (String(data.policyVersion) !== expected.policyVersion) return false;
  if (String(data.validationVersion) !== expected.validationVersion) return false;
  if (typeof data.retrievedAt !== "string" || !data.retrievedAt) return false;
  if (typeof data.truncated !== "boolean") return false;
  if (!Array.isArray(data.truncationReasons)) return false;
  if (typeof data.columnsDropped !== "number") return false;
  if (typeof data.arrayCapHits !== "number") return false;
  if (!Array.isArray(data.lateJsonKeys)) return false;
  if (typeof data.keysDiscoveredAfterData !== "boolean") return false;
  if (!data.coercion || typeof data.coercion !== "object") return false;
  if (typeof data.complete !== "boolean") return false;
  if (!data.source || typeof data.source !== "object") return false;
  if (!Array.isArray(data.columns) || !Array.isArray(data.rows)) return false;
  return true;
}

function hitResult(envelope, versions) {
  const {
    cacheKind: _cacheKind,
    cacheVersion: _cacheVersion,
    parserVersion: _parserVersion,
    validationVersion: _validationVersion,
    policyVersion: _policyVersion,
    url: _url,
    ttlSeconds,
    ...rest
  } = envelope;
  return {
    ...rest,
    ttlSeconds,
    cacheKind: versions.cacheKind,
    cacheVersion: versions.cacheVersion,
    parserVersion: versions.parserVersion,
    policyVersion: versions.policyVersion,
    validationVersion: versions.validationVersion,
    cacheStatus: "hit",
    cache: "hit",
  };
}

/**
 * Load a table through the versioned cache boundary.
 *
 * load() is called only on a miss (or when replay/bypassCache is requested).
 * options: { origin, cache, ctx, cacheKind, cacheVersion, parserVersion,
 *   validationVersion, policyVersion, ttlSeconds, bypassCache, replay }
 */
export async function cachedTable(url, load, options = {}) {
  if (typeof load !== "function") throw new TypeError("cachedTable requires a load function");

  const cache = options.cache ?? (typeof caches !== "undefined" && caches.default ? caches.default : null);
  const origin = options.origin || "https://dcp.invalid";
  const versions = pickVersions(options);
  const replay = options.replay === true;
  const bypassRead = replay || options.bypassCache === true;
  const bypassWrite = replay || options.noCacheWrite === true;
  const keyUrl = resourceCacheKey(origin, url, versions);
  const cacheKeyRequest = new Request(keyUrl, { method: "GET" });

  if (cache && !bypassRead) {
    try {
      const hit = await cache.match(cacheKeyRequest);
      if (hit) {
        try {
          const data = await hit.json();
          if (isCompleteEnvelope(data, versions)) {
            return hitResult(data, versions);
          }
        } catch {
          /* corrupt entry -> miss */
        }
      }
    } catch {
      /* cache read failure -> miss */
    }
  }

  const table = normalizeTable(await load(), url);
  const ttlSeconds = effectiveTtlSeconds(table, options);
  const out = {
    ...table,
    cache: "miss",
    ttlSeconds,
    cacheKind: versions.cacheKind,
    cacheVersion: versions.cacheVersion,
    parserVersion: versions.parserVersion,
    policyVersion: versions.policyVersion,
    validationVersion: versions.validationVersion,
  };
  if (options.cacheStatus) out.cacheStatus = options.cacheStatus;
  else if (!out.cacheStatus) out.cacheStatus = "miss";

  if (!cache || bypassWrite || ttlSeconds <= 0) return out;

  const envelope = {
    ...table,
    cacheKind: versions.cacheKind,
    cacheVersion: versions.cacheVersion,
    parserVersion: versions.parserVersion,
    policyVersion: versions.policyVersion,
    validationVersion: versions.validationVersion,
    url: String(url),
    ttlSeconds,
  };
  delete envelope.cache;
  delete envelope.cacheStatus;

  const stored = new Response(JSON.stringify(envelope), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${ttlSeconds}`,
    },
  });
  try {
    const put = Promise.resolve(cache.put(cacheKeyRequest, stored)).catch(() => {});
    if (options.ctx && typeof options.ctx.waitUntil === "function") options.ctx.waitUntil(put);
    await put;
  } catch {
    /* cache write failure must not fail the read */
  }
  return out;
}
