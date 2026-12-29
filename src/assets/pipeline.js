// Resumable asset verification pipeline.
//
// This module integrates the Phase 1-5 building blocks (inventory, rights,
// probe, formats, readers, schema profiler, registry, and coverage report)
// into deterministic, resumable batch operations behind
// scripts/verify-assets.mjs.
//
// Safety invariants:
//   - HEAD reachability probes are metadata-only and use the exact candidate
//     origins derived from the inventory as their batch allowlist. This is a
//     reachability allowlist only: it lets the batch discover what is live, it
//     does NOT grant content-read permission.
//   - Content GETs (verify/profile) are gated on BOTH (a) rights.allowed from
//     resolveRights(asset, null, evidenceSet) AND (b) the exact URL origin
//     appearing in the reviewed data/publisher-origins.json allowlist. The
//     content GET call passes ONLY that reviewed origin list to probe.js.
//     Unreviewed origins and unknown/denied rights produce zero GET requests.
//   - Per-host pacing: at most one request start per second per host and at
//     most two in-flight requests per host. Global concurrency is configurable
//     and hard-capped at 32. Retry-After is honored by probe.js; timeouts and
//     size caps are inherited from probe.js/safe-fetch.js.
//   - The ledger is NDJSON with one JSON object per original distribution key,
//     written atomically (temp file + rename). Existing entries and network
//     check timestamps are preserved on resume. Response bodies, raw bytes,
//     sample values, and parsed rows are never stored in the ledger or in
//     published output.
//   - Publication is metadata-only and only writes when the caller passes an
//     explicit write flag; counts must reconcile to the expected totals.

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildInventory, canonicalizeUrl } from "./inventory.js";
import { probeReachability, verifyContent } from "./probe.js";
import { createDohResolver } from "../safe-fetch.js";
import { resolveRights } from "./rights.js";
import { profileTable } from "./profile.js";
import { sniffFormat } from "./formats.js";
import { parseDelimited } from "./readers/csv.js";
import { parseJsonTable } from "./readers/json.js";
import { parseGeoJSON } from "./readers/geojson.js";
import { validateProfile, STATUS_ORDER } from "./registry.js";
import {
  summarizeLedger,
  parseLedgerText,
  formatJson,
  formatTable,
} from "./report.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(MODULE_DIR, "../..");

export const DEFAULT_PATHS = Object.freeze({
  ledgerPath: path.join(REPO_ROOT, "data/asset-verification/ledger.jsonl"),
  evidencePath: path.join(REPO_ROOT, "data/licence-evidence/v1.json"),
  originsPath: path.join(REPO_ROOT, "data/publisher-origins.json"),
  indexDir: path.join(REPO_ROOT, "public/index/v1"),
  publishDir: path.join(REPO_ROOT, "public/assets/v1"),
});

export const EXPECTED_TOTALS = Object.freeze({
  datasetRecords: 813,
  distributions: 2120,
});

export const MAX_CONCURRENCY = 32;
export const DEFAULT_CONCURRENCY = 8;
export const MAX_PER_HOST_CONCURRENCY = 2;
export const DEFAULT_PER_HOST_CONCURRENCY = 2;
export const DEFAULT_PER_HOST_INTERVAL_MS = 1000;
export const ROBOTS_HOST_INTERVALS = Object.freeze({
  "www.opendata.maggioli.cloud": 10000,
  "dati.toscana.it": 10000,
});

export const TABULAR_KINDS = Object.freeze([
  "csv",
  "tsv",
  "json",
  "ndjson",
  "geojson",
]);
const TABULAR_KIND_SET = new Set(TABULAR_KINDS);

const NON_TABULAR_KINDS = new Set([
  "html",
  "pdf",
  "xml",
  "document",
  "text",
  "image",
  "audio",
  "video",
  "binary",
]);

const UNSUPPORTED_KINDS = new Set([
  "xlsx",
  "zip",
  "gzip",
  "executable",
  "unknown",
]);

export const DISPOSITIONS = Object.freeze([
  "active-connector",
  "verified-non-tabular",
  "metadata-only",
  "rights-blocked",
  "unavailable",
  "unsupported",
]);

const UNAVAILABLE_VERIFY_STATUSES = new Set([
  "unreachable",
  "http-error",
  "timeout",
  "blocked",
  "denied",
  "rate-limited",
  "transient-failure",
  "too-many-redirects",
  "error",
]);

const UNSUPPORTED_VERIFY_STATUSES = new Set([
  "unsupported",
  "content-mismatch",
  "executable",
  "too-large",
]);

const FORMAT_ADAPTER = Object.freeze({
  csv: "generic-csv",
  tsv: "generic-tsv",
  json: "generic-json",
  ndjson: "generic-ndjson",
  geojson: "generic-geojson",
});

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeClock(option) {
  if (option === undefined || option === null) return () => Date.now();
  if (typeof option === "function") {
    return () => {
      const value = option();
      if (value instanceof Date) return value.getTime();
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string") {
        const ms = Date.parse(value);
        if (Number.isFinite(ms)) return ms;
      }
      return Date.now();
    };
  }
  if (option instanceof Date) return () => option.getTime();
  if (typeof option === "number" && Number.isFinite(option)) return () => option;
  if (typeof option === "string") {
    const ms = Date.parse(option);
    if (Number.isFinite(ms)) return () => ms;
  }
  return () => Date.now();
}

function isoFromMs(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
}

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

async function readJsonIfExists(filePath, fallback) {
  let text;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON at ${filePath}: ${error.message}`);
  }
}

let tempCounter = 0;

/**
 * Atomic file write: write to a sibling temp file, then rename over target.
 * Creates parent directories as needed.
 */
export async function writeFileAtomic(filePath, content) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  tempCounter += 1;
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${tempCounter}.tmp`,
  );
  await fs.writeFile(tmpPath, content, "utf8");
  try {
    await fs.rename(tmpPath, resolved);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
  return resolved;
}

/** Remove a URL fragment. Returns null for an unparseable URL. */
export function wireUrlFor(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const url = new URL(rawUrl.trim());
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function originOfUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return null;
  }
}

export function hostOfUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function canonicalOrNull(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    return canonicalizeUrl(rawUrl);
  } catch {
    return null;
  }
}

function kindCategory(kind) {
  switch (kind) {
    case "csv":
    case "tsv":
    case "json":
    case "ndjson":
      return "tabular-file";
    case "geojson":
      return "geospatial";
    case "html":
    case "pdf":
    case "xml":
    case "document":
    case "text":
      return "document";
    case "zip":
    case "gzip":
      return "archive";
    case "xlsx":
      return "spreadsheet";
    case "image":
    case "audio":
    case "video":
    case "binary":
    case "executable":
      return "non-tabular";
    default:
      return "unknown";
  }
}

function classificationFromHeaders(contentType, wireUrl) {
  const format = sniffFormat({ contentType: contentType || "", url: wireUrl || "" });
  if (!format) return null;
  const kind = format === "ndjson" ? "ndjson" : format === "geojson" ? "geojson" : format;
  return {
    kind,
    detectedKind: kind,
    declaredKind: kind,
    contentType,
    mime: contentType || null,
    category: kindCategory(kind),
    classification: kindCategory(kind),
    fromHeaders: true,
  };
}

function summarizeClassification(classification) {
  if (!classification || typeof classification !== "object") return null;
  const detectedKind = classification.detectedKind || classification.kind || null;
  const category = classification.category || classification.classification || kindCategory(detectedKind);
  return {
    declaredKind: classification.declaredKind ?? null,
    declaredMime: classification.declaredMime ?? null,
    detectedKind,
    detectedMime: classification.detectedMime ?? classification.mime ?? null,
    detectedReason: classification.detectedReason ?? null,
    kind: detectedKind,
    contentType: classification.contentType ?? null,
    mime: classification.mime ?? null,
    category,
    classification: category,
    mismatch: classification.mismatch === true,
    htmlAsCsv: classification.htmlAsCsv === true,
    htmlAsTsv: classification.htmlAsTsv === true,
    disguisedAsData: classification.disguisedAsData === true,
    isTabular: TABULAR_KIND_SET.has(detectedKind),
    message: classification.message ?? null,
  };
}

// ---------------------------------------------------------------------------
// Shared limiter: global concurrency + per-host pacing/in-flight caps
// ---------------------------------------------------------------------------

/**
 * Create a request limiter.
 *
 * Options:
 *   concurrency            global in-flight cap (default 8, hard max 32)
 *   perHostConcurrency     in-flight cap per host (default 2, hard max 2)
 *   minHostIntervalMs      minimum spacing between request starts per host
 *                          (default 1000 ms)
 *   sleep, now             injectable for deterministic tests
 */
export function createLimiter(options = {}) {
  const requestedConcurrency = Number(options.concurrency);
  const concurrency =
    Number.isFinite(requestedConcurrency) && requestedConcurrency >= 1
      ? Math.min(MAX_CONCURRENCY, Math.floor(requestedConcurrency))
      : DEFAULT_CONCURRENCY;
  const requestedPerHost = Number(options.perHostConcurrency);
  const perHostConcurrency =
    Number.isFinite(requestedPerHost) && requestedPerHost >= 1
      ? Math.min(MAX_PER_HOST_CONCURRENCY, Math.floor(requestedPerHost))
      : DEFAULT_PER_HOST_CONCURRENCY;
  const requestedInterval = Number(
    options.minHostIntervalMs ?? options.perHostIntervalMs ?? options.hostIntervalMs,
  );
  const minHostIntervalMs =
    Number.isFinite(requestedInterval) && requestedInterval >= 0
      ? requestedInterval
      : DEFAULT_PER_HOST_INTERVAL_MS;
  const hostIntervals = {};
  for (const [host, value] of Object.entries(options.hostIntervals || {})) {
    const ms = Number(value);
    if (Number.isFinite(ms) && ms >= 0) hostIntervals[String(host).toLowerCase()] = ms;
  }
  const sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const now =
    typeof options.now === "function" ? options.now : makeClock(options.clock);

  const waiting = [];
  const hostActive = new Map();
  const hostNextStart = new Map();
  const hostWakeTimers = new Set();
  const hostPacingCleared = new Set();
  let activeGlobal = 0;

  function release() {
    activeGlobal = Math.max(0, activeGlobal - 1);
  }

  function pump() {
    while (activeGlobal < concurrency) {
      let started = false;
      const currentMs = now();
      for (let i = 0; i < waiting.length; i += 1) {
        const item = waiting[i];
        const hostInFlight = hostActive.get(item.host) || 0;
        if (hostInFlight >= perHostConcurrency) continue;
        const nextStart = hostNextStart.get(item.host) || 0;
        if (nextStart > currentMs && !hostPacingCleared.has(item.host)) {
          if (!hostWakeTimers.has(item.host)) {
            const delay = nextStart - currentMs;
            hostWakeTimers.add(item.host);
            Promise.resolve()
              .then(() => sleep(delay))
              .then(
                () => {
                  hostWakeTimers.delete(item.host);
                  hostPacingCleared.add(item.host);
                  pump();
                },
                () => {
                  hostWakeTimers.delete(item.host);
                },
              );
          }
          continue;
        }
        waiting.splice(i, 1);
        i -= 1;
        hostPacingCleared.delete(item.host);
        activeGlobal += 1;
        hostActive.set(item.host, hostInFlight + 1);
        hostNextStart.set(item.host, currentMs + (hostIntervals[item.host] ?? minHostIntervalMs));
        let result;
        try {
          result = item.fn();
        } catch (error) {
          hostActive.set(item.host, (hostActive.get(item.host) || 1) - 1);
          release();
          item.reject(error);
          started = true;
          continue;
        }
        Promise.resolve(result).then(
          (value) => {
            hostActive.set(item.host, Math.max(0, (hostActive.get(item.host) || 1) - 1));
            release();
            item.resolve(value);
            pump();
          },
          (error) => {
            hostActive.set(item.host, Math.max(0, (hostActive.get(item.host) || 1) - 1));
            release();
            item.reject(error);
            pump();
          },
        );
        started = true;
        if (activeGlobal >= concurrency) break;
      }
      if (!started) break;
    }
  }

  function run(host, fn) {
    const key = typeof host === "string" && host ? host.toLowerCase() : "__unknown__";
    return new Promise((resolve, reject) => {
      waiting.push({ host: key, fn, resolve, reject });
      pump();
    });
  }

  return {
    run,
    concurrency,
    perHostConcurrency,
    minHostIntervalMs,
    hostIntervals,
    active: () => activeGlobal,
    pending: () => waiting.length,
  };
}

function createPacedFetch(fetchImpl, limiter) {
  if (typeof fetchImpl !== "function") return fetchImpl;
  return (url, init = {}) => {
    const host = hostOfUrl(String(url)) || "__unknown__";
    return limiter.run(host, () => fetchImpl(url, init));
  };
}

function createPacedFetchForRun(limiter, options, sleep, clock) {
  const fetchLimiter = createLimiter({
    concurrency: limiter.concurrency,
    perHostConcurrency: limiter.perHostConcurrency,
    minHostIntervalMs: limiter.minHostIntervalMs,
    hostIntervals: limiter.hostIntervals,
    sleep: options.limiterSleep || sleep,
    now: clock,
  });
  const rawFetch = options.fetchImpl || options.fetch || globalThis.fetch;
  return createPacedFetch(rawFetch, fetchLimiter);
}

// ---------------------------------------------------------------------------
// Input loading
// ---------------------------------------------------------------------------

export async function loadPublisherOrigins(originsPath = DEFAULT_PATHS.originsPath) {
  const data = await readJsonIfExists(originsPath, []);
  if (!Array.isArray(data)) {
    throw new Error(`Publisher origins at ${originsPath} must be a JSON array`);
  }
  const origins = [];
  const seen = new Set();
  for (const item of data) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    origins.push(trimmed);
  }
  return origins.sort(compareKeys);
}

export async function loadEvidenceSet(evidencePath = DEFAULT_PATHS.evidencePath) {
  const data = await readJsonIfExists(evidencePath, {
    version: 1,
    evidence: [],
  });
  return data;
}

async function resolveEvidenceSet(options) {
  if (options.evidenceSet !== undefined) return options.evidenceSet;
  if (options.evidence && typeof options.evidence === "object") {
    return options.evidence;
  }
  return loadEvidenceSet(options.evidencePath || DEFAULT_PATHS.evidencePath);
}

async function resolveApprovedOrigins(options) {
  if (options.approvedOrigins !== undefined) {
    const list = options.approvedOrigins instanceof Set
      ? [...options.approvedOrigins]
      : options.approvedOrigins;
    if (!Array.isArray(list)) {
      throw new Error("approvedOrigins must be an array or Set");
    }
    return list
      .map((item) => String(item).trim())
      .filter(Boolean)
      .sort(compareKeys);
  }
  return loadPublisherOrigins(options.originsPath || DEFAULT_PATHS.originsPath);
}

/**
 * Load an NDJSON ledger. Missing files return an empty Map. Later duplicate
 * lines replace earlier ones (the file always has one entry per key).
 */
export async function loadLedger(ledgerPath = DEFAULT_PATHS.ledgerPath) {
  let text;
  try {
    text = await fs.readFile(ledgerPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return new Map();
    throw error;
  }
  const map = new Map();
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `Invalid ledger JSON on line ${index + 1} of ${ledgerPath}: ${error.message}`,
      );
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Ledger line ${index + 1} is not an object`);
    }
    const key = entry.key || entry.assetKey || entry.distributionKey || entry.id;
    if (typeof key !== "string" || !key) {
      throw new Error(`Ledger line ${index + 1} is missing its distribution key`);
    }
    if (entry.key !== key) entry.key = key;
    map.set(key, entry);
  }
  return map;
}

/** Deterministically write one JSON object per distribution key, atomically. */
export async function writeLedgerAtomic(ledgerPath, entries) {
  const resolved = path.resolve(ledgerPath);
  const list =
    entries instanceof Map
      ? [...entries.values()]
      : Array.isArray(entries)
        ? [...entries]
        : [...entries];
  list.sort((a, b) => compareKeys(a.key || a.assetKey || "", b.key || b.assetKey || ""));
  const lines = list.map((entry) => JSON.stringify(entry));
  const content = lines.length ? `${lines.join("\n")}\n` : "";
  await writeFileAtomic(resolved, content);
  return resolved;
}

// ---------------------------------------------------------------------------
// Ledger entry shaping
// ---------------------------------------------------------------------------

function normalizeEntryBase(raw) {
  const key = raw?.key || raw?.id || raw?.assetKey || raw?.distributionKey;
  if (typeof key !== "string" || !key) {
    throw new Error("Inventory entry is missing a distribution key");
  }
  const datasetKey =
    raw.datasetKey || raw.recordKey || raw.dataset || raw.datasetId || key;
  const rawUrl = raw.rawUrl || raw.url || raw.accessUrl || null;
  let canonicalUrl = raw.canonicalUrl || null;
  if (!canonicalUrl && rawUrl) canonicalUrl = canonicalOrNull(rawUrl);
  const wireUrl = canonicalUrl ? wireUrlFor(canonicalUrl) : null;
  const host =
    raw.host || (canonicalUrl ? hostOfUrl(canonicalUrl) : null) || null;
  const resourceState =
    raw.resourceState ||
    (canonicalUrl
      ? "has-resource-url"
      : rawUrl
        ? "invalid-resource-url"
        : "no-resource-url");
  return {
    key,
    datasetKey,
    recordKey: raw.recordKey || datasetKey,
    source: raw.source ?? null,
    publisher: raw.publisher ?? null,
    publisherId: raw.publisherId ?? null,
    title: raw.title ?? null,
    datasetTitle: raw.datasetTitle ?? null,
    landing: raw.landing ?? null,
    url: raw.url ?? null,
    accessUrl: raw.accessUrl ?? null,
    rawUrl,
    urlField: raw.urlField ?? null,
    canonicalUrl,
    wireUrl,
    host,
    resourceState,
    format: raw.format ?? null,
    mediaType: raw.mediaType ?? null,
    columns: Array.isArray(raw.columns) ? cloneJson(raw.columns) : [],
    licenceClaim: raw.licenceClaim ? cloneJson(raw.licenceClaim) : null,
  };
}

function mergeBase(previous, base) {
  if (!previous) return base;
  return {
    ...previous,
    ...base,
    // Never carry stale stage objects into a fresh base read; callers preserve
    // them explicitly when needed.
    probe: previous.probe ?? null,
    verify: previous.verify ?? null,
    schema: previous.schema ?? null,
    profile: previous.profile ?? null,
    disposition: previous.disposition ?? null,
  };
}

function prepareEntry(entry, evidenceSet, approvedSet, checkedAtIso) {
  const assetForRights = {
    key: entry.key,
    recordKey: entry.datasetKey,
    publisher: entry.publisher,
    publisherId: entry.publisherId,
    url: entry.rawUrl || entry.url || entry.canonicalUrl || null,
    accessUrl: entry.accessUrl ?? null,
    licenceClaim: entry.licenceClaim ?? null,
  };
  const rightsResult = resolveRights(assetForRights, null, evidenceSet);
  const rightsStatus = rightsResult.allowed
    ? "confirmed-open"
    : rightsResult.status === "denied"
      ? "denied"
      : "pending";
  entry.rights = {
    status: rightsStatus,
    allowed: rightsResult.allowed === true,
    reason: rightsResult.reason ?? null,
    licenceId: rightsResult.licenceId ?? null,
    matchedEvidenceId: rightsResult.matchedEvidenceId ?? null,
    matchedScopeType: rightsResult.matchedScopeType ?? null,
    claimStatus: rightsResult.claimStatus ?? null,
    checkedAt: checkedAtIso,
    evidenceUrl: rightsResult.evidence?.evidenceUrl ?? null,
    permissions: rightsResult.evidence?.permissions ?? null,
  };
  const originUrl = originOfUrl(entry.wireUrl || entry.canonicalUrl);
  const approved = originUrl !== null && approvedSet.has(originUrl);
  entry.origin = { url: originUrl, approved };
}

function sanitizeProbeResult(result, wireUrl, fallbackCheckedAt) {
  if (!result || typeof result !== "object") {
    return {
      checkedAt: fallbackCheckedAt,
      status: "error",
      reason: "missing-result",
      classification: null,
      responseHeaders: null,
    };
  }
  const headers = result.responseHeaders || result.evidence?.responseHeaders || {};
  const safeHeaders = {
    contentType: headers.contentType ?? null,
    contentLength: headers.contentLength ?? null,
    etag: headers.etag ?? null,
    lastModified: headers.lastModified ?? null,
    cacheControl: headers.cacheControl ?? null,
  };
  let classification = summarizeClassification(result.classification);
  if (!classification && result.status === "reachable") {
    classification = classificationFromHeaders(safeHeaders.contentType, wireUrl);
  }
  const checkedAt =
    typeof result.evidence?.checkedAt === "string"
      ? result.evidence.checkedAt
      : fallbackCheckedAt;
  return {
    checkedAt,
    method: result.evidence?.method || "HEAD",
    status: result.status || "error",
    ok: result.ok === true,
    reachable: result.reachable === true,
    httpStatus: result.httpStatus ?? null,
    reason: result.reason ?? null,
    finalUrl: result.finalUrl ?? null,
    finalOrigin: result.finalOrigin ?? null,
    originChanged: result.originChanged === true,
    redirectCount: result.redirectCount ?? 0,
    attempts: result.attempts ?? result.evidence?.attempts ?? 0,
    retryCount: result.retryCount ?? result.evidence?.retryCount ?? 0,
    responseHeaders: safeHeaders,
    classification,
    bytes: result.bytes ?? null,
  };
}

function sanitizeVerifyResult(result, fallbackCheckedAt) {
  if (!result || typeof result !== "object") {
    return {
      checkedAt: fallbackCheckedAt,
      status: "error",
      reason: "missing-result",
      classification: null,
    };
  }
  const headers = result.responseHeaders || result.evidence?.responseHeaders || {};
  const checkedAt =
    typeof result.evidence?.checkedAt === "string"
      ? result.evidence.checkedAt
      : fallbackCheckedAt;
  return {
    checkedAt,
    method: "GET",
    status: result.status || "error",
    httpStatus: result.httpStatus ?? null,
    reason: result.reason ?? null,
    finalUrl: result.finalUrl ?? null,
    finalOrigin: result.finalOrigin ?? null,
    originChanged: result.originChanged === true,
    redirectCount: result.redirectCount ?? 0,
    attempts: result.attempts ?? result.evidence?.attempts ?? 0,
    retryCount: result.retryCount ?? result.evidence?.retryCount ?? 0,
    bytes: result.bytes ?? result.evidence?.bytesRead ?? null,
    contentType: headers.contentType ?? result.contentType ?? null,
    etag: headers.etag ?? null,
    lastModified: headers.lastModified ?? null,
    contentLength: headers.contentLength ?? null,
    classification: summarizeClassification(result.classification),
  };
}

function effectiveKind(entry) {
  const format = entry.verify?.format;
  if (format && TABULAR_KIND_SET.has(format)) return format;
  const detected =
    entry.verify?.classification?.detectedKind ||
    entry.verify?.classification?.kind ||
    entry.probe?.classification?.detectedKind ||
    entry.probe?.classification?.kind ||
    null;
  if (detected) return detected;
  return null;
}

function effectiveClassification(entry) {
  const kind = effectiveKind(entry);
  if (!kind) return "unknown";
  return kindCategory(kind);
}

function reachabilityForReport(entry) {
  if (entry.resourceState !== "has-resource-url" || !entry.canonicalUrl) {
    return "not-probed";
  }
  const stage = entry.probe || entry.verify;
  if (!stage || !stage.status) return "not-probed";
  const status = stage.status;
  if (status === "reachable" || status === "verified") return "reachable";
  if (status === "denied") return "pending";
  if (status === "blocked") return "blocked";
  if (status === "timeout" || status === "rate-limited" || status === "transient-failure") {
    return "transient-failure";
  }
  if (status === "http-error" || status === "too-large") return "unavailable";
  if (
    status === "unreachable" ||
    status === "error" ||
    status === "too-many-redirects"
  ) {
    return "unreachable";
  }
  if (status === "skipped") return "not-probed";
  return "unknown";
}

function verificationForReport(entry) {
  const verify = entry.verify;
  if (!verify) {
    if (entry.disposition === "active-connector") return "verified";
    if (
      entry.resourceState === "has-resource-url" &&
      entry.rights?.allowed === true &&
      entry.origin?.approved === true &&
      entry.probe?.status === "reachable" &&
      TABULAR_KIND_SET.has(entry.probe?.classification?.detectedKind || "")
    ) {
      return "not-started";
    }
    return "skipped";
  }
  switch (verify.status) {
    case "verified":
      return verify.complete === false ? "partial" : "verified";
    case "skipped":
      return "skipped";
    case "denied":
      return "pending";
    case "unsupported":
    case "content-mismatch":
    case "executable":
      return "unsupported";
    case "too-large":
      return "partial";
    default:
      if (UNAVAILABLE_VERIFY_STATUSES.has(verify.status)) return "failed";
      return "failed";
  }
}

/**
 * Compute the single top-level disposition from the staged entry fields.
 * Distinct outcomes required by the spec:
 *   metadata-only, rights-blocked, unavailable, unsupported,
 *   verified-non-tabular, active-connector.
 */
export function computeDisposition(entry) {
  if (
    entry.resourceState !== "has-resource-url" ||
    !entry.canonicalUrl ||
    entry.resourceState === "invalid-resource-url"
  ) {
    return "metadata-only";
  }
  const rights = entry.rights || {};
  if (rights.status === "denied" || rights.allowed === false && rights.status === "denied") {
    return "rights-blocked";
  }
  if (rights.allowed !== true) return "metadata-only";
  if (!entry.origin || entry.origin.approved !== true) return "metadata-only";

  const kind = effectiveKind(entry);
  const probe = entry.probe;
  const verify = entry.verify;
  const verifyStatus = verify?.status || null;

  // Reachability failures make the asset unavailable even if it was classified
  // from metadata earlier (unless a later content verification succeeded).
  if (
    probe &&
    probe.status !== "reachable" &&
    probe.status !== "verified" &&
    verifyStatus !== "verified"
  ) {
    return "unavailable";
  }
  if (verifyStatus && UNAVAILABLE_VERIFY_STATUSES.has(verifyStatus)) {
    return "unavailable";
  }

  if (verifyStatus === "verified") {
    if (TABULAR_KIND_SET.has(kind)) {
      if (entry.schema && entry.schema.columnCount > 0) return "active-connector";
      return "unsupported";
    }
    if (NON_TABULAR_KINDS.has(kind)) return "verified-non-tabular";
    return "unsupported";
  }

  if (verifyStatus && UNSUPPORTED_VERIFY_STATUSES.has(verifyStatus)) {
    if (NON_TABULAR_KINDS.has(kind)) return "verified-non-tabular";
    return "unsupported";
  }

  if (kind && NON_TABULAR_KINDS.has(kind)) return "verified-non-tabular";
  if (kind && UNSUPPORTED_KINDS.has(kind)) return "unsupported";
  return "metadata-only";
}

function refreshDerivedFields(entry) {
  entry.classification = effectiveClassification(entry);
  entry.reachability = { status: reachabilityForReport(entry) };
  entry.verification = { status: verificationForReport(entry) };
  entry.disposition = computeDisposition(entry);
  if (entry.disposition !== "active-connector") {
    entry.profile = null;
    entry.schema = null;
  }
  return entry;
}

function applyFilters(entries, options) {
  const hostFilter =
    typeof options.host === "string" && options.host.trim()
      ? options.host.trim().toLowerCase()
      : null;
  const sourceFilter =
    typeof options.source === "string" && options.source.trim()
      ? options.source.trim()
      : null;
  const list = entries.filter((entry) => {
    if (hostFilter && String(entry.host || "").toLowerCase() !== hostFilter) return false;
    if (sourceFilter && entry.source !== sourceFilter) return false;
    return true;
  });
  list.sort((a, b) => compareKeys(a.key, b.key));
  return list;
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null || limit === false) return null;
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function deriveCandidateOrigins(entries) {
  const set = new Set();
  for (const entry of entries) {
    for (const candidate of [entry.canonicalUrl, entry.rawUrl]) {
      const origin = originOfUrl(candidate);
      if (origin) set.add(origin);
    }
  }
  return [...set].sort(compareKeys);
}

function safeUriForRegistry(entry) {
  const candidate = entry.wireUrl || wireUrlFor(entry.canonicalUrl);
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:") return null;
    if (!url.hostname || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function sanitizedFieldName(name, index) {
  if (typeof name === "string") {
    const trimmed = name.trim();
    if (trimmed && trimmed === name) return name;
    if (trimmed) return trimmed;
  }
  if (name && typeof name === "object" && typeof name.name === "string") {
    const inner = name.name.trim();
    if (inner) return inner;
  }
  return `column_${index + 1}`;
}

function sanitizeFieldList(fields) {
  if (!Array.isArray(fields)) return [];
  const out = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (typeof field === "string") {
      out.push(sanitizedFieldName(field, index));
      continue;
    }
    if (field && typeof field === "object" && typeof field.name === "string") {
      const name = sanitizedFieldName(field, index);
      if (typeof field.type === "string" && field.type.trim()) {
        out.push({ name, type: field.type.trim() });
      } else {
        out.push(name);
      }
      continue;
    }
    out.push(`column_${index + 1}`);
  }
  return out;
}

/**
 * Map a ledger entry to a registry-compatible profile record.
 *
 * Active connectors carry adapter, observed schema fields, checksum, confirmed
 * licence evidence, and a reviewed origin. Non-active entries get an explicit
 * status with nullable evidence so registry validation succeeds. No row values
 * or response bytes are ever included.
 */
export function entryToRegistryProfile(entry, options = {}) {
  const ttlDaysRaw = Number(options.ttlDays);
  const ttlDays = Number.isFinite(ttlDaysRaw) && ttlDaysRaw > 0 ? ttlDaysRaw : 30;
  const nowMs = options.now !== undefined
    ? makeClock(options.now)()
    : makeClock(entry.verify?.checkedAt || entry.probe?.checkedAt || entry.rights?.checkedAt)();

  const disposition = entry.disposition || computeDisposition(entry);
  const statusMap = {
    "active-connector": "active",
    "rights-blocked": "rights-blocked",
    unavailable: "unavailable",
    unsupported: "unsupported",
    "verified-non-tabular": "unsupported",
    "metadata-only": "pending",
  };
  let status = statusMap[disposition] || "pending";
  const canonicalUrl = safeUriForRegistry(entry);
  const originUrl = originOfUrl(canonicalUrl || entry.wireUrl || entry.canonicalUrl);
  const originApproved =
    entry.origin?.approved === true &&
    originUrl !== null &&
    originUrl === entry.origin.url;
  const schemaColumns = Array.isArray(entry.schema?.columns)
    ? entry.schema.columns.map((column) => ({
        name: sanitizedFieldName(column?.name, column?.index ?? 0),
        type: typeof column?.type === "string" && column.type.trim() ? column.type.trim() : undefined,
      })).map((column) => {
        if (column.type === undefined) delete column.type;
        return column;
      })
    : [];
  const declaredColumns = sanitizeFieldList(entry.columns);
  const columns = schemaColumns.length > 0 ? schemaColumns : declaredColumns;
  const observedFields = status === "active" ? schemaColumns : [];

  const checksum =
    typeof entry.schema?.checksum === "string" && /^[0-9a-f]{64}$/.test(entry.schema.checksum)
      ? entry.schema.checksum
      : null;
  const format = entry.verify?.format || null;
  const adapter = FORMAT_ADAPTER[format] || null;
  const evidenceUrl =
    status === "active" &&
    typeof entry.rights?.evidenceUrl === "string" &&
    entry.rights.evidenceUrl.startsWith("https://")
      ? entry.rights.evidenceUrl
      : null;

  // Demote an "active" record that cannot satisfy every registry gate rather
  // than emitting an invalid or falsely eligible profile.
  if (
    status === "active" &&
    (!canonicalUrl ||
      !originApproved ||
      !adapter ||
      schemaColumns.length === 0 ||
      !checksum ||
      !entry.schema ||
      entry.schema.complete !== true ||
      !evidenceUrl)
  ) {
    status = "pending";
  }

  const checkedAtMs =
    status === "active" && entry.verify?.checkedAt
      ? Date.parse(entry.verify.checkedAt)
      : Date.parse(entry.verify?.checkedAt || entry.probe?.checkedAt || entry.rights?.checkedAt || "");
  const checkedMs = Number.isFinite(checkedAtMs) ? checkedAtMs : nowMs;
  const checkedAt = isoFromMs(checkedMs);
  const expiresAt = isoFromMs(checkedMs + ttlDays * 24 * 60 * 60 * 1000);

  const licenceEvidence =
    status === "active" && evidenceUrl
      ? {
          status: "confirmed-open",
          evidenceUrl,
          commercial: true,
          shareAlike: entry.rights?.permissions?.shareAlike === true,
        }
      : null;

  const finalObserved = status === "active" ? observedFields : [];
  const finalChecksum = status === "active" ? checksum : null;
  const finalSchemaComplete =
    status === "active" ? entry.schema?.complete === true : false;

  // Even pending profiles must carry valid HTTPS URLs when present.
  const finalCanonicalUrl = canonicalUrl;
  const originField =
    finalCanonicalUrl && originApproved && originUrl
      ? {
          url: originUrl,
          reviewed: entry.origin?.approved === true,
        }
      : null;

  const record = {
    assetKey: entry.key,
    datasetKey: entry.datasetKey,
    status,
    adapter: status === "active" ? adapter : null,
    canonicalUrl: finalCanonicalUrl,
    origin: originField,
    columns,
    observedFields: finalObserved,
    licenceEvidence,
    checkedAt,
    expiresAt,
    schemaComplete: finalSchemaComplete,
    checksum: finalChecksum,
    // Metadata-only extras (validated as passthrough by registry.js).
    disposition,
    source: entry.source ?? null,
    title: entry.title ?? null,
    datasetTitle: entry.datasetTitle ?? entry.title ?? null,
    publisher: entry.publisher ?? null,
    landing: entry.landing ?? null,
    format: format ?? null,
    rowCount: Number.isInteger(entry.schema?.rowCount) ? entry.schema.rowCount : null,
    columnCount: Number.isInteger(entry.schema?.columnCount) ? entry.schema.columnCount : null,
    licenceId: entry.rights?.licenceId ?? null,
  };
  // Validate to guarantee every published profile is registry-shaped.
  const validated = validateProfile(record);
  return cloneJson(validated);
}

// ---------------------------------------------------------------------------
// Content verification and schema profiling
// ---------------------------------------------------------------------------

function profileFromBytes(format, bytes, wireUrl, contentType) {
  const readerOptions = { contentType: contentType || undefined, url: wireUrl };
  let table;
  if (format === "csv" || format === "tsv") {
    table = parseDelimited(bytes, { ...readerOptions, format });
  } else if (format === "geojson") {
    table = parseGeoJSON(bytes, readerOptions);
  } else if (format === "ndjson") {
    table = parseJsonTable(bytes, { ...readerOptions, format: "ndjson" });
  } else if (format === "json") {
    table = parseJsonTable(bytes, readerOptions);
  } else {
    throw new Error(`No reader for format: ${format}`);
  }
  const profile = profileTable(
    {
      columns: table.columns,
      rows: table.rows,
      issues: table.issues,
      truncated: table.truncated === true,
    },
    { format, url: wireUrl },
  );
  return profile;
}

function chooseReaderFormat(classification, sniffed, bytes) {
  const candidates = [
    sniffed,
    classification?.detectedKind,
    classification?.kind,
  ];
  for (const candidate of candidates) {
    if (candidate === "csv" || candidate === "tsv" || candidate === "json" || candidate === "ndjson" || candidate === "geojson") {
      return candidate;
    }
  }
  return null;
}

function verifyOneContent(entry, verifyResult, wireUrl, nowIso) {
  const checkedAt =
    typeof verifyResult.evidence?.checkedAt === "string"
      ? verifyResult.evidence.checkedAt
      : nowIso;
  const meta = sanitizeVerifyResult(verifyResult, checkedAt);
  const bytes = verifyResult.rawBytes;

  if (verifyResult.status === "verified" && bytes) {
    const contentType = meta.contentType || "";
    const sniffed = sniffFormat({ contentType, url: wireUrl, firstBytes: bytes });
    const format = chooseReaderFormat(
      verifyResult.classification,
      sniffed,
      bytes,
    );
    const kind = effectiveKind({ verify: { ...meta, format } });
    if (format && TABULAR_KIND_SET.has(format)) {
      let profile = null;
      let readerError = null;
      try {
        profile = profileFromBytes(format, bytes, wireUrl, contentType);
      } catch (error) {
        readerError = error;
      }
      if (profile && profile.columnCount > 0) {
        entry.schema = profile;
        entry.verify = {
          ...meta,
          status: "verified",
          format,
          adapter: FORMAT_ADAPTER[format],
          rowCount: profile.rowCount,
          columnCount: profile.columnCount,
          sampleSize: profile.sampleSize,
          complete: profile.complete,
          truncated: profile.truncated,
          checksum: profile.checksum,
          issuesCount: profile.issues.length,
        };
        refreshDerivedFields(entry);
        if (entry.disposition === "active-connector") {
          entry.profile = entryToRegistryProfile(entry, {
            now: Date.parse(checkedAt),
          });
        } else {
          entry.profile = null;
        }
        return;
      }
      entry.schema = null;
      entry.verify = {
        ...meta,
        status: "unsupported",
        format,
        reason: readerError
          ? `reader-error:${readerError.code || readerError.name || "error"}`
          : "no-columns",
        message: readerError?.message ?? "Reader produced no columns.",
        rowCount: profile?.rowCount ?? 0,
        columnCount: profile?.columnCount ?? 0,
        complete: profile?.complete ?? false,
      };
      entry.profile = null;
      refreshDerivedFields(entry);
      return;
    }
    // Verified but not a supported tabular format: keep classification only.
    entry.schema = null;
    entry.verify = {
      ...meta,
      status: "verified",
      format: format || kind || null,
      complete: false,
    };
    entry.profile = null;
    refreshDerivedFields(entry);
    return;
  }

  entry.schema = null;
  entry.profile = null;
  entry.verify = { ...meta, checkedAt };
  refreshDerivedFields(entry);
}

// ---------------------------------------------------------------------------
// Probe subcommand
// ---------------------------------------------------------------------------

export async function probeAssets(options = {}) {
  const ledgerPath = path.resolve(options.ledgerPath || DEFAULT_PATHS.ledgerPath);
  const evidenceSet = await resolveEvidenceSet(options);
  const approvedOrigins = await resolveApprovedOrigins(options);
  const approvedSet = new Set(approvedOrigins);
  const inventoryEntries =
    options.entries ||
    options.inventory?.entries ||
    buildInventory({ indexDir: options.indexDir || DEFAULT_PATHS.indexDir }).entries;
  const baseEntries = inventoryEntries.map(normalizeEntryBase);
  baseEntries.sort((a, b) => compareKeys(a.key, b.key));
  const candidateOrigins = deriveCandidateOrigins(baseEntries);
  const clock = makeClock(options.now ?? options.clock);
  const nowIso = () => isoFromMs(clock());
  const sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const dryRun = options.dryRun === true;
  const refresh = options.refresh === true;
  const limit = normalizeLimit(options.limit);
  const existing = options.ledgerMap instanceof Map
    ? options.ledgerMap
    : await loadLedger(ledgerPath);

  const filtered = applyFilters(baseEntries, options);
  const selected = [];
  let skippedExisting = 0;
  for (const base of filtered) {
    const previous = existing.get(base.key);
    if (!refresh && previous?.probe?.checkedAt) {
      skippedExisting += 1;
      continue;
    }
    const merged = mergeBase(previous, base);
    selected.push(merged);
    if (limit !== null && selected.length >= limit) break;
  }

  const groups = new Map();
  const noUrlEntries = [];
  for (const entry of selected) {
    if (
      entry.resourceState !== "has-resource-url" ||
      !entry.canonicalUrl ||
      !entry.wireUrl
    ) {
      noUrlEntries.push(entry);
      continue;
    }
    if (!groups.has(entry.wireUrl)) groups.set(entry.wireUrl, []);
    groups.get(entry.wireUrl).push(entry);
  }
  const orderedTargets = [...groups.keys()].sort(compareKeys);

  if (dryRun) {
    return {
      subcommand: "probe",
      dryRun: true,
      ledgerPath,
      selected: selected.length,
      skippedExisting,
      targets: orderedTargets.length,
      noUrlEntries: noUrlEntries.length,
      candidateOriginCount: candidateOrigins.length,
      processed: 0,
      byStatus: {},
      ledgerEntries: existing.size,
    };
  }

  const limiter =
    options.limiter ||
    createLimiter({
      concurrency: options.concurrency,
      perHostConcurrency: options.perHostConcurrency,
      minHostIntervalMs: options.minHostIntervalMs ?? options.perHostIntervalMs,
      hostIntervals: { ...ROBOTS_HOST_INTERVALS, ...(options.hostIntervals || {}) },
      sleep: options.limiterSleep || sleep,
      now: clock,
    });

  let processed = 0;
  const byStatus = {};

  for (const entry of noUrlEntries) {
    const checkedAt = nowIso();
    prepareEntry(entry, evidenceSet, approvedSet, checkedAt);
    entry.probe = {
      checkedAt,
      method: null,
      status: "not-applicable",
      reason: "no-resource-url",
      ok: false,
      reachable: false,
      httpStatus: null,
      classification: null,
    };
    refreshDerivedFields(entry);
    existing.set(entry.key, entry);
    processed += 1;
    byStatus["no-resource-url"] = (byStatus["no-resource-url"] || 0) + 1;
  }

  // Apply rights/origin gates and base metadata to every selected entry before
  // any network work, and keep untouched stage timestamps.
  const prepared = new Map();
  for (const entry of selected) {
    if (noUrlEntries.includes(entry)) continue;
    prepareEntry(entry, evidenceSet, approvedSet, nowIso());
    prepared.set(entry.key, entry);
  }
  for (const keys of groups.values()) {
    for (const entry of keys) prepared.set(entry.key, entry);
  }

  const resolveImpl =
    options.resolve ||
    options.lookup ||
    options.dnsLookup ||
    createDohResolver(options.dnsFetch || globalThis.fetch);
  const probeOptions = {
    origins: candidateOrigins,
    fetchImpl: createPacedFetchForRun(limiter, options, sleep, clock),
    resolve: resolveImpl,
    sleep,
    now: clock,
  };
  if (options.headers) probeOptions.headers = options.headers;
  if (options.timeoutMs !== undefined) probeOptions.timeoutMs = options.timeoutMs;
  if (options.maxRetries !== undefined) probeOptions.maxRetries = options.maxRetries;

  const checkpointEveryRaw = Number(options.checkpointEvery);
  const checkpointEvery =
    Number.isFinite(checkpointEveryRaw) && checkpointEveryRaw > 0
      ? Math.floor(checkpointEveryRaw)
      : 0;
  let checkpointChain = Promise.resolve();
  const scheduleCheckpoint = () => {
    if (checkpointEvery <= 0) return Promise.resolve();
    checkpointChain = checkpointChain.then(() =>
      writeLedgerAtomic(ledgerPath, existing),
    );
    return checkpointChain;
  };

  let targetsProbed = 0;
  const tasks = orderedTargets.map((wireUrl) => {
    const host = hostOfUrl(wireUrl);
    return limiter.run(host, async () => {
      const result = await probeReachability(
        { url: wireUrl },
        { ...probeOptions },
      );
      const checkedAtFallback = nowIso();
      const record = sanitizeProbeResult(result, wireUrl, checkedAtFallback);
      for (const entry of groups.get(wireUrl)) {
        prepareEntry(entry, evidenceSet, approvedSet, nowIso());
        entry.probe = cloneJson(record);
        refreshDerivedFields(entry);
        existing.set(entry.key, entry);
      }
      processed += groups.get(wireUrl).length;
      targetsProbed += 1;
      byStatus[record.status] = (byStatus[record.status] || 0) + 1;
      if (checkpointEvery > 0 && targetsProbed % checkpointEvery === 0) {
        await scheduleCheckpoint();
      }
      return record;
    });
  });

  await Promise.all(tasks);
  await checkpointChain;
  await writeLedgerAtomic(ledgerPath, existing);

  return {
    subcommand: "probe",
    dryRun: false,
    ledgerPath,
    selected: selected.length,
    skippedExisting,
    targets: orderedTargets.length,
    noUrlEntries: noUrlEntries.length,
    candidateOriginCount: candidateOrigins.length,
    processed,
    byStatus,
    ledgerEntries: existing.size,
  };
}

// ---------------------------------------------------------------------------
// Verify / profile subcommand
// ---------------------------------------------------------------------------

function selectForVerify(inventoryEntries, existing, options) {
  const filtered = applyFilters(inventoryEntries, options);
  const selected = [];
  let skippedExisting = 0;
  const limit = normalizeLimit(options.limit);
  for (const base of filtered) {
    const previous = existing.get(base.key);
    if (!options.refresh && previous?.verify?.checkedAt) {
      skippedExisting += 1;
      continue;
    }
    selected.push(mergeBase(previous, base));
    if (limit !== null && selected.length >= limit) break;
  }
  return { selected, skippedExisting };
}

export async function verifyAssets(options = {}) {
  const ledgerPath = path.resolve(options.ledgerPath || DEFAULT_PATHS.ledgerPath);
  const evidenceSet = await resolveEvidenceSet(options);
  const approvedOrigins = await resolveApprovedOrigins(options);
  const approvedSet = new Set(approvedOrigins);
  const inventoryEntries = (
    options.entries ||
    options.inventory?.entries ||
    buildInventory({ indexDir: options.indexDir || DEFAULT_PATHS.indexDir }).entries
  ).map(normalizeEntryBase);
  inventoryEntries.sort((a, b) => compareKeys(a.key, b.key));
  const clock = makeClock(options.now ?? options.clock);
  const nowIso = () => isoFromMs(clock());
  const sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const dryRun = options.dryRun === true;
  const existing = options.ledgerMap instanceof Map
    ? options.ledgerMap
    : await loadLedger(ledgerPath);

  const { selected, skippedExisting } = selectForVerify(
    inventoryEntries,
    existing,
    options,
  );

  // Pre-fetch eligibility plan (no network) for dry-run and deterministic
  // selection summaries.
  const plan = { eligible: 0, rightsBlocked: 0, originBlocked: 0, nonTabular: 0, unsupported: 0, noUrl: 0 };
  const workEntries = [];
  const groups = new Map();
  for (const entry of selected) {
    prepareEntry(entry, evidenceSet, approvedSet, nowIso());
    if (
      entry.resourceState !== "has-resource-url" ||
      !entry.canonicalUrl ||
      !entry.wireUrl
    ) {
      plan.noUrl += 1;
      workEntries.push({ entry, mode: "skip", reason: "no-resource-url" });
      continue;
    }
    if (entry.rights.allowed !== true) {
      if (entry.rights.status === "denied") plan.rightsBlocked += 1;
      else plan.rightsBlocked += 1;
      workEntries.push({
        entry,
        mode: "skip",
        reason: entry.rights.status === "denied" ? "rights-denied" : "rights-not-allowed",
      });
      continue;
    }
    if (entry.origin?.approved !== true) {
      plan.originBlocked += 1;
      workEntries.push({ entry, mode: "skip", reason: "origin-not-approved" });
      continue;
    }
    const probeStatus = entry.probe?.status || null;
    if (
      probeStatus &&
      probeStatus !== "reachable" &&
      probeStatus !== "verified"
    ) {
      plan.unsupported += 1;
      workEntries.push({ entry, mode: "skip", reason: `probe-${probeStatus}` });
      continue;
    }
    const probeKind =
      entry.probe?.classification?.detectedKind ||
      entry.probe?.classification?.kind ||
      null;
    if (probeKind && !TABULAR_KIND_SET.has(probeKind)) {
      if (NON_TABULAR_KINDS.has(probeKind)) plan.nonTabular += 1;
      else plan.unsupported += 1;
      workEntries.push({
        entry,
        mode: "skip",
        reason: NON_TABULAR_KINDS.has(probeKind) ? "non-tabular" : "unsupported-format",
      });
      continue;
    }
    plan.eligible += 1;
    workEntries.push({ entry, mode: "get" });
    if (!groups.has(entry.wireUrl)) groups.set(entry.wireUrl, []);
    groups.get(entry.wireUrl).push(entry);
  }
  const orderedTargets = [...groups.keys()].sort(compareKeys);

  if (dryRun) {
    return {
      subcommand: "verify",
      dryRun: true,
      ledgerPath,
      selected: selected.length,
      skippedExisting,
      plan,
      targets: orderedTargets.length,
      contentRequests: 0,
      processed: 0,
      byStatus: {},
      byDisposition: {},
      ledgerEntries: existing.size,
    };
  }

  const limiter =
    options.limiter ||
    createLimiter({
      concurrency: options.concurrency,
      perHostConcurrency: options.perHostConcurrency,
      minHostIntervalMs: options.minHostIntervalMs ?? options.perHostIntervalMs,
      hostIntervals: { ...ROBOTS_HOST_INTERVALS, ...(options.hostIntervals || {}) },
      sleep: options.limiterSleep || sleep,
      now: clock,
    });

  let processed = 0;
  let contentRequests = 0;
  const byStatus = {};

  // Record non-GET outcomes first (no network).
  for (const item of workEntries) {
    if (item.mode === "get") continue;
    const checkedAt = nowIso();
    const { entry, reason } = item;
    prepareEntry(entry, evidenceSet, approvedSet, checkedAt);
    entry.verify = {
      checkedAt,
      method: null,
      status: "skipped",
      reason,
      httpStatus: null,
      classification: entry.probe?.classification ?? null,
      format: null,
    };
    entry.schema = null;
    entry.profile = null;
    refreshDerivedFields(entry);
    existing.set(entry.key, entry);
    processed += 1;
    byStatus.skipped = (byStatus.skipped || 0) + 1;
  }

  // Content GETs go ONLY when both rights.allowed and an exact reviewed
  // publisher origin are present. The verifyContent allowlist is the reviewed
  // origin list, NOT the inventory-derived probe candidate list.
  const verifyResolveImpl =
    options.resolve ||
    options.lookup ||
    options.dnsLookup ||
    createDohResolver(options.dnsFetch || globalThis.fetch);
  const verifyOptions = {
    origins: approvedOrigins,
    fetchImpl: createPacedFetchForRun(limiter, options, sleep, clock),
    resolve: verifyResolveImpl,
    sleep,
    now: clock,
    returnBytes: true,
  };
  if (options.headers) verifyOptions.headers = options.headers;
  if (options.timeoutMs !== undefined) verifyOptions.timeoutMs = options.timeoutMs;
  if (options.maxRetries !== undefined) verifyOptions.maxRetries = options.maxRetries;

  const checkpointEveryRaw = Number(options.checkpointEvery);
  const checkpointEvery =
    Number.isFinite(checkpointEveryRaw) && checkpointEveryRaw > 0
      ? Math.floor(checkpointEveryRaw)
      : 0;
  let checkpointChain = Promise.resolve();
  const scheduleCheckpoint = () => {
    if (checkpointEvery <= 0) return Promise.resolve();
    checkpointChain = checkpointChain.then(() =>
      writeLedgerAtomic(ledgerPath, existing),
    );
    return checkpointChain;
  };

  let targetsVerified = 0;
  const tasks = orderedTargets.map((wireUrl) => {
    const host = hostOfUrl(wireUrl);
    return limiter.run(host, async () => {
      const targetOrigin = originOfUrl(wireUrl);
      // Defensive re-check of both gates immediately before the GET.
      const groupEntries = groups.get(wireUrl);
      const allEligible = groupEntries.every(
        (entry) =>
          entry.rights?.allowed === true &&
          entry.origin?.approved === true &&
          approvedSet.has(targetOrigin),
      );
      contentRequests += 1;
      let result;
      if (!allEligible) {
        result = {
          status: "denied",
          reason: "gates-not-satisfied",
          zeroContentRequest: true,
          evidence: { checkedAt: nowIso(), attempts: 0 },
          classification: null,
        };
      } else {
        result = await verifyContent(
          {
            url: wireUrl,
            rightsAllowed: true,
            originApproved: true,
          },
          { ...verifyOptions },
        );
      }
      for (const entry of groupEntries) {
        prepareEntry(entry, evidenceSet, approvedSet, nowIso());
        verifyOneContent(entry, result, wireUrl, nowIso());
        existing.set(entry.key, entry);
      }
      processed += groupEntries.length;
      targetsVerified += 1;
      const status = result?.status || "error";
      byStatus[status] = (byStatus[status] || 0) + 1;
      if (checkpointEvery > 0 && targetsVerified % checkpointEvery === 0) {
        await scheduleCheckpoint();
      }
      return result?.status || "error";
    });
  });

  await Promise.all(tasks);
  await checkpointChain;
  await writeLedgerAtomic(ledgerPath, existing);

  const byDisposition = {};
  for (const entry of existing.values()) {
    const disposition = entry.disposition || "unknown";
    byDisposition[disposition] = (byDisposition[disposition] || 0) + 1;
  }

  return {
    subcommand: "verify",
    dryRun: false,
    ledgerPath,
    selected: selected.length,
    skippedExisting,
    plan,
    targets: orderedTargets.length,
    contentRequests,
    processed,
    byStatus,
    byDisposition,
    ledgerEntries: existing.size,
  };
}

// ---------------------------------------------------------------------------
// Report subcommand
// ---------------------------------------------------------------------------

export async function reportLedger(options = {}) {
  const ledgerPath = path.resolve(options.ledgerPath || DEFAULT_PATHS.ledgerPath);
  const text = await fs.readFile(ledgerPath, "utf8");
  const parsed = parseLedgerText(text, { source: ledgerPath });
  const expected = options.expected || {
    datasetRecords: EXPECTED_TOTALS.datasetRecords,
    distributions: EXPECTED_TOTALS.distributions,
  };
  const datasets = resolveDatasetRollupInput(options);
  const summary = summarizeLedger(parsed.entries, { expected, datasets });
  const format = options.format === "table" ? "table" : "json";
  const output = format === "table" ? formatTable(summary) : formatJson(summary);
  return {
    summary,
    output,
    format,
    ok: summary.reconciliation.ok,
    exitCode: summary.reconciliation.ok ? 0 : 1,
  };
}

/**
 * Resolve the index dataset-record rollup used for reconciliation. Returns
 * null only when the caller explicitly disables index coverage; otherwise the
 * harvested index is authoritative for total dataset records (including
 * records with zero distributions). summarizeLedger falls back to ledger-only
 * dataset counts when supplied index keys do not overlap the ledger.
 */
function resolveDatasetRollupInput(options = {}) {
  if (options.datasets !== undefined) return options.datasets;
  if (options.datasetRecords !== undefined) return options.datasetRecords;
  if (options.inventory?.datasets) return options.inventory.datasets;
  if (options.useIndexCoverage === false || options.indexDir === false) return null;
  const inventory = buildInventory({
    indexDir: options.indexDir || DEFAULT_PATHS.indexDir,
    nodeManifestPath: false,
  });
  return inventory.datasets;
}

// ---------------------------------------------------------------------------
// Publish subcommand
// ---------------------------------------------------------------------------

function buildShardFileObject(shardId, profiles, generatedAt) {
  return {
    schemaVersion: 1,
    generatedAt,
    shardId,
    count: profiles.length,
    profiles,
  };
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Build metadata-only public manifest + sharded profiles from the ledger.
 *
 * Writes only when options.write === true (and not dry-run). Counts must
 * reconcile to options.expected (default 813 dataset records / 2120
 * distributions); a mismatch returns ok:false and writes nothing.
 */
export async function publishAssets(options = {}) {
  const ledgerPath = path.resolve(options.ledgerPath || DEFAULT_PATHS.ledgerPath);
  const outDir = path.resolve(options.outDir || DEFAULT_PATHS.publishDir);
  const entriesMap =
    options.ledgerEntries instanceof Map
      ? options.ledgerEntries
      : options.ledgerEntries
        ? new Map(options.ledgerEntries.map((entry) => [entry.key, entry]))
        : await loadLedger(ledgerPath);
  const entries = [...entriesMap.values()].sort((a, b) =>
    compareKeys(a.key, b.key),
  );
  const expected = options.expected || {
    datasetRecords: EXPECTED_TOTALS.datasetRecords,
    distributions: EXPECTED_TOTALS.distributions,
  };
  const datasets = resolveDatasetRollupInput(options);
  const summary = summarizeLedger(entries, { expected, datasets });

  const clock = makeClock(options.now ?? options.clock);
  const generatedAt = isoFromMs(clock());
  const ttlDaysRaw = Number(options.ttlDays);
  const ttlDays = Number.isFinite(ttlDaysRaw) && ttlDaysRaw > 0 ? ttlDaysRaw : 30;
  const shardSizeRaw = Number(options.shardSize);
  const shardSize =
    Number.isFinite(shardSizeRaw) && shardSizeRaw >= 1
      ? Math.floor(shardSizeRaw)
      : 500;

  if (!summary.reconciliation.ok) {
    return {
      subcommand: "publish",
      ok: false,
      written: false,
      outDir,
      ledgerPath,
      summary,
      totals: summary.totals,
      mismatches: summary.reconciliation.mismatches,
      shardCount: 0,
    };
  }

  const profiles = entries.map((entry) =>
    entryToRegistryProfile(entry, { now: clock(), ttlDays }),
  );
  profiles.sort((a, b) => compareKeys(a.assetKey, b.assetKey));

  const shardDefs = [];
  for (let offset = 0; offset < profiles.length; offset += shardSize) {
    const chunk = profiles.slice(offset, offset + shardSize);
    const shardIndex = shardDefs.length + 1;
    const shardId = String(shardIndex).padStart(4, "0");
    const relativePath = `profiles/${shardId}.json`;
    const fileObject = buildShardFileObject(shardId, chunk, generatedAt);
    const content = `${JSON.stringify(fileObject, null, 2)}\n`;
    shardDefs.push({
      id: shardId,
      path: relativePath,
      count: chunk.length,
      firstAssetKey: chunk[0]?.assetKey ?? null,
      lastAssetKey: chunk[chunk.length - 1]?.assetKey ?? null,
      sha256: sha256Hex(content),
      content,
    });
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt,
    totals: {
      datasetRecords: summary.totals.datasetRecords,
      ...(summary.totals.datasetRecordsWithAssets !== undefined
        ? {
            datasetRecordsWithAssets: summary.totals.datasetRecordsWithAssets,
            datasetRecordsWithoutDistributions:
              summary.totals.datasetRecordsWithoutDistributions,
          }
        : {}),
      distributions: summary.totals.distributions,
      assets: summary.totals.assets,
      shards: shardDefs.length,
    },
    datasetRollup: summary.datasetRollup,
    reconciliation: summary.reconciliation,
    counts: summary.counts,
    shards: shardDefs.map(({ content, ...meta }) => meta),
  };
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;

  const shouldWrite = options.write === true && options.dryRun !== true;
  if (!shouldWrite) {
    return {
      subcommand: "publish",
      ok: true,
      written: false,
      dryRun: options.dryRun === true,
      requiresWriteFlag: options.write !== true,
      outDir,
      ledgerPath,
      manifestPath: path.join(outDir, "manifest.json"),
      manifest,
      shardCount: shardDefs.length,
      totals: summary.totals,
      summary,
    };
  }

  const manifestPath = await writeFileAtomic(
    path.join(outDir, "manifest.json"),
    manifestContent,
  );
  for (const def of shardDefs) {
    await writeFileAtomic(path.join(outDir, def.path), def.content);
  }

  return {
    subcommand: "publish",
    ok: true,
    written: true,
    outDir,
    ledgerPath,
    manifestPath,
    manifest,
    shardCount: shardDefs.length,
    totals: summary.totals,
    summary,
  };
}

export default {
  createLimiter,
  loadLedger,
  writeLedgerAtomic,
  probeAssets,
  verifyAssets,
  reportLedger,
  publishAssets,
  entryToRegistryProfile,
  computeDisposition,
};

export { STATUS_ORDER };
