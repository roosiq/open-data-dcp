// Manifest and bounded metadata lookup/shard index store.
// Reads only manifest-listed lookup postings and referenced shards through the
// existing ASSETS binding. Missing/corrupt/capped inputs become explicit index
// gaps and partial results instead of throwing 500s.

import { LIMITS } from "./limits.js";

const INDEX_PATH_VERSION = "v1";
export const INDEX_MANIFEST_PATH = `/index/${INDEX_PATH_VERSION}/manifest.json`;
const HEX64_RE = /^[0-9a-f]{64}$/;
const VALID_STATUS = new Set(["complete", "partial", "failed", "skipped", "missing"]);
const ENCODER = new TextEncoder();

// Bounded per-isolate parsed lookup/shard cache.
const parsedCache = new Map();
const MAX_CACHE_ENTRIES = 48;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
let parsedCacheBytes = 0;

export function clearIndexCache() {
  parsedCache.clear();
  parsedCacheBytes = 0;
}

function cacheLookup(key) {
  const hit = parsedCache.get(key);
  if (!hit) return null;
  parsedCache.delete(key);
  parsedCache.set(key, hit);
  return hit.value;
}

function cacheStore(key, value, bytes) {
  if (parsedCache.has(key)) {
    parsedCacheBytes -= parsedCache.get(key).bytes;
    parsedCache.delete(key);
  }
  parsedCache.set(key, { value, bytes });
  parsedCacheBytes += bytes;
  while (parsedCache.size > MAX_CACHE_ENTRIES || parsedCacheBytes > MAX_CACHE_BYTES) {
    const oldest = parsedCache.keys().next().value;
    if (oldest === undefined) break;
    parsedCacheBytes -= parsedCache.get(oldest).bytes;
    parsedCache.delete(oldest);
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeRelativePath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.includes("\\") || path.includes("://") || path.includes("\u0000")) return false;
  const segments = path.split("/");
  return !segments.some((segment) => segment === ".." || segment === ".");
}

function assetPathFor(entryPath, manifest) {
  if (typeof entryPath !== "string" || !safeRelativePath(entryPath)) return null;
  if (entryPath.startsWith("/index/")) return entryPath;
  if (entryPath.startsWith("/")) return null;
  return `/index/${manifest.indexVersion}/${entryPath}`;
}

function ensureIsoString(value) {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

async function sha256HexBytes(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function resolveOrigin(env, ctx, options) {
  const candidates = [
    options.origin,
    ctx && ctx.origin,
    env && env.ASSET_ORIGIN,
    env && env.WORKER_ORIGIN,
    env && env.ORIGIN,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) {
      return candidate.replace(/\/+$/, "");
    }
  }
  return "https://open-data-dcp.invalid";
}

function resolveClock(ctx, options) {
  const fn = options.now || (ctx && typeof ctx.now === "function" ? ctx.now : null);
  if (!fn) return () => Date.now();
  return () => {
    const value = fn();
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
}

function sourceGapCodes(source) {
  const codes = new Set();
  if (Array.isArray(source.gaps)) {
    for (const gap of source.gaps) {
      if (typeof gap === "string" && gap) codes.add(gap);
      else if (gap && typeof gap.code === "string" && gap.code) codes.add(gap.code);
    }
  }
  if (Array.isArray(source.failures) && source.failures.length > 0) codes.add("source-failure");
  if (source.status === "failed") codes.add("source-failed");
  if (source.status === "skipped") codes.add("source-skipped");
  if (source.exhaustive === false) codes.add("sample-partial");
  else if (
    Number.isFinite(source.sampled) &&
    Number.isFinite(source.catalogTotal) &&
    source.sampled < source.catalogTotal
  ) {
    codes.add("sample-partial");
  }
  return [...codes];
}

function buildCoverage(manifest, nowMs) {
  const coverage = [];
  if (!manifest || !Array.isArray(manifest.sources)) return coverage;
  for (const source of manifest.sources) {
    if (!isPlainObject(source) || typeof source.source !== "string") continue;
    const harvestedAt = typeof source.harvestedAt === "string" ? source.harvestedAt : null;
    const harvestedMs = harvestedAt ? Date.parse(harvestedAt) : NaN;
    const stalenessDays = Number.isFinite(source.stalenessDays) ? source.stalenessDays : 7;
    const stale = Number.isFinite(harvestedMs) && nowMs - harvestedMs > stalenessDays * 86400000;
    const codes = sourceGapCodes(source);
    if (stale) codes.push("stale");
    coverage.push({
      source: source.source,
      indexStatus: VALID_STATUS.has(source.status) ? source.status : "missing",
      exhaustive: source.exhaustive === true,
      sampled: Number.isFinite(source.sampled) ? source.sampled : null,
      catalogTotal: Number.isFinite(source.catalogTotal) ? source.catalogTotal : null,
      harvestedAt,
      stalenessDays,
      stale,
      ageDays: Number.isFinite(harvestedMs) ? Math.max(0, Math.floor((nowMs - harvestedMs) / 86400000)) : null,
      gaps: [...new Set(codes)],
    });
  }
  return coverage;
}

function validateManifest(manifest) {
  const problems = [];
  const fail = (detail) => {
    problems.push(detail);
  };
  if (!isPlainObject(manifest)) return ["manifest is not an object"];
  if (manifest.schemaVersion !== 1) fail("schemaVersion must be 1");
  if (manifest.indexVersion !== INDEX_PATH_VERSION) fail("indexVersion does not match the served path");
  if (manifest.fixture !== true && manifest.fixture !== false) fail("fixture must be boolean");
  if (!ensureIsoString(manifest.generatedAt)) fail("generatedAt is invalid");
  if (
    !isPlainObject(manifest.ontology) ||
    typeof manifest.ontology.version !== "string" ||
    !HEX64_RE.test(manifest.ontology.sha256 || "")
  ) {
    fail("ontology identity is invalid");
  }
  if (!isPlainObject(manifest.sample)) fail("sample metadata is missing");
  if (!Array.isArray(manifest.sources) || manifest.sources.length === 0) fail("sources are missing");
  else {
    for (const source of manifest.sources) {
      if (!isPlainObject(source) || typeof source.source !== "string" || source.source.length === 0) {
        fail("source entry is malformed");
        continue;
      }
      if (!Number.isInteger(source.records) || source.records < 0) fail(`source ${source.source} records invalid`);
      if (!Number.isInteger(source.sampled) || source.sampled < 0) fail(`source ${source.source} sampled invalid`);
      if (!(source.catalogTotal === null || (Number.isInteger(source.catalogTotal) && source.catalogTotal >= 0))) {
        fail(`source ${source.source} catalogTotal invalid`);
      }
      if (typeof source.exhaustive !== "boolean") fail(`source ${source.source} exhaustive invalid`);
      if (!VALID_STATUS.has(source.status)) fail(`source ${source.source} status invalid`);
      if (source.harvestedAt !== undefined && !ensureIsoString(source.harvestedAt)) {
        fail(`source ${source.source} harvestedAt invalid`);
      }
      if (source.gaps !== undefined && !Array.isArray(source.gaps)) fail(`source ${source.source} gaps invalid`);
      if (source.failures !== undefined && !Array.isArray(source.failures)) {
        fail(`source ${source.source} failures invalid`);
      }
      if (source.drops !== undefined && !Array.isArray(source.drops)) fail(`source ${source.source} drops invalid`);
    }
  }
  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) fail("shards are missing");
  else {
    let shardRecords = 0;
    for (const shard of manifest.shards) {
      if (!isPlainObject(shard)) {
        fail("shard descriptor malformed");
        continue;
      }
      if (typeof shard.shardId !== "string" || !shard.shardId) fail("shardId invalid");
      if (typeof shard.source !== "string" || !shard.source) fail("shard source invalid");
      if (!Number.isInteger(shard.recordCount) || shard.recordCount < 1 || shard.recordCount > 500) {
        fail(`shard ${shard.shardId} recordCount invalid`);
      } else {
        shardRecords += shard.recordCount;
      }
      if (Number.isInteger(shard.records) && shard.records !== shard.recordCount) {
        fail(`shard ${shard.shardId} record count disagrees`);
      }
      if (!Number.isInteger(shard.bytes) || shard.bytes < 1 || shard.bytes > LIMITS.shardBytes) {
        fail(`shard ${shard.shardId} bytes invalid`);
      }
      if (!HEX64_RE.test(shard.sha256 || "")) fail(`shard ${shard.shardId} sha256 invalid`);
      if (!assetPathFor(shard.path, manifest)) fail(`shard ${shard.shardId} path invalid`);
    }
    if (manifest.totalRecords !== shardRecords) fail("totalRecords does not equal shard record total");
  }
  if (
    !isPlainObject(manifest.lookup) ||
    manifest.lookup.schemaVersion !== 1 ||
    !Number.isInteger(manifest.lookup.maxShardsPerQuery) ||
    manifest.lookup.maxShardsPerQuery < 1 ||
    manifest.lookup.maxShardsPerQuery > LIMITS.shardReads ||
    !Array.isArray(manifest.lookup.files) ||
    manifest.lookup.files.length === 0
  ) {
    fail("lookup metadata is invalid");
  } else {
    if (
      !Number.isInteger(manifest.lookup.maxPostingsPerKey) ||
      manifest.lookup.maxPostingsPerKey < 1 ||
      manifest.lookup.maxPostingsPerKey > 200
    ) {
      fail("lookup maxPostingsPerKey invalid");
    }
    for (const file of manifest.lookup.files) {
      if (!isPlainObject(file) || typeof file.source !== "string" || !file.source) {
        fail("lookup file descriptor malformed");
        continue;
      }
      if (!Number.isInteger(file.bytes) || file.bytes < 1 || file.bytes > 524288) {
        fail(`lookup ${file.source} bytes invalid`);
      }
      if (!HEX64_RE.test(file.sha256 || "")) fail(`lookup ${file.source} sha256 invalid`);
      if (!assetPathFor(file.path, manifest)) fail(`lookup ${file.source} path invalid`);
      if (file.cappedKeys !== undefined && !Array.isArray(file.cappedKeys)) {
        fail(`lookup ${file.source} cappedKeys invalid`);
      }
    }
  }
  return problems;
}

function validatePostingRefs(refs, manifest, maxPostings) {
  if (!Array.isArray(refs)) return { ok: false, reason: "postings-not-array" };
  if (refs.length > maxPostings) return { ok: false, reason: "postings-over-cap" };
  const out = [];
  for (const ref of refs) {
    if (
      !Array.isArray(ref) ||
      ref.length !== 3 ||
      !Number.isInteger(ref[0]) ||
      !Number.isInteger(ref[1]) ||
      !Number.isInteger(ref[2]) ||
      ref[0] < 0 ||
      ref[0] >= manifest.shards.length ||
      ref[1] < 0 ||
      ref[2] < -1
    ) {
      return { ok: false, reason: "posting-ref-invalid" };
    }
    const record = manifest.shards[ref[0]];
    if (ref[1] >= record.recordCount) return { ok: false, reason: "posting-record-out-of-range" };
    out.push([ref[0], ref[1], ref[2]]);
  }
  return { ok: true, refs: out };
}

function refKey(ref) {
  return `${ref[0]}:${ref[1]}:${ref[2]}`;
}

export function createIndexStore(env, ctx = {}, options = {}) {
  const origin = resolveOrigin(env, ctx, options);
  const now = resolveClock(ctx, options);
  let cachedReport = null;

  async function fetchAsset(assetPath) {
    if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== "function") {
      return { ok: false, reason: "assets-unavailable" };
    }
    let response;
    try {
      const url = new URL(assetPath, origin);
      response = await env.ASSETS.fetch(new Request(url.href, { method: "GET" }));
    } catch {
      return { ok: false, reason: "fetch-failed" };
    }
    if (!response || !response.ok) {
      return { ok: false, reason: "missing", status: response ? response.status : 0 };
    }
    try {
      const buffer = await response.arrayBuffer();
      return { ok: true, buffer, bytes: buffer.byteLength };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  }

  async function decodeJson(buffer) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false };
    }
  }

  async function loadReport(refresh = false) {
    if (cachedReport && !refresh) return cachedReport;
    const base = {
      ok: false,
      manifest: null,
      snapshotId: null,
      gaps: [],
      gapDetails: [],
      coverage: [],
      coverageFailures: [],
      stale: false,
      lookupFiles: [],
    };
    const fetched = await fetchAsset(INDEX_MANIFEST_PATH);
    if (!fetched.ok) {
      const gaps = ["index-gap", "lookup-missing"];
      cachedReport = {
        ...base,
        gaps,
        gapDetails: [{ code: "lookup-missing", detail: `manifest ${fetched.reason || "unavailable"}` }],
      };
      return cachedReport;
    }
    const digest = await sha256HexBytes(fetched.buffer);
    const decoded = await decodeJson(fetched.buffer);
    if (!decoded.ok) {
      const gaps = ["index-gap", "lookup-corrupt"];
      cachedReport = {
        ...base,
        gaps,
        gapDetails: [{ code: "lookup-corrupt", detail: "manifest is not valid JSON" }],
      };
      return cachedReport;
    }
    const manifest = decoded.value;
    const validation = validateManifest(manifest);
    if (validation.length > 0) {
      const gaps = ["index-gap", "lookup-corrupt"];
      cachedReport = {
        ...base,
        gaps,
        gapDetails: [{ code: "lookup-corrupt", details: validation }],
      };
      return cachedReport;
    }
    const nowMs = now();
    const coverage = buildCoverage(manifest, nowMs);
    const coverageFailures = coverage.filter(
      (entry) =>
        entry.stale ||
        entry.indexStatus === "failed" ||
        entry.indexStatus === "skipped" ||
        entry.gaps.some((gap) => ["source-failure", "source-failed", "source-skipped"].includes(gap))
    );
    cachedReport = {
      ...base,
      ok: true,
      manifest,
      snapshotId: `idx-${manifest.indexVersion}-${digest.slice(0, 16)}`,
      coverage,
      coverageFailures,
      stale: coverage.some((entry) => entry.stale),
      lookupFiles: manifest.lookup.files,
    };
    return cachedReport;
  }

  async function readLookupFile(file, manifest) {
    const assetPath = assetPathFor(file.path, manifest);
    if (!assetPath) return { ok: false, reason: "corrupt", detail: "unsafe lookup path" };
    const cacheKey = `${origin}|${assetPath}|${file.sha256}|${file.bytes}`;
    const cached = cacheLookup(cacheKey);
    if (cached !== null) return { ok: true, value: cached };
    const fetched = await fetchAsset(assetPath);
    if (!fetched.ok) {
      return {
        ok: false,
        reason: fetched.reason === "missing" ? "missing" : "corrupt",
        detail: `lookup file ${file.source} ${fetched.reason || "unavailable"}`,
      };
    }
    if (fetched.bytes !== file.bytes) {
      return { ok: false, reason: "corrupt", detail: `lookup file ${file.source} size mismatch` };
    }
    const digest = await sha256HexBytes(fetched.buffer);
    if (digest !== file.sha256) {
      return { ok: false, reason: "corrupt", detail: `lookup file ${file.source} hash mismatch` };
    }
    const decoded = await decodeJson(fetched.buffer);
    if (!decoded.ok) {
      return { ok: false, reason: "corrupt", detail: `lookup file ${file.source} is not valid JSON` };
    }
    const value = decoded.value;
    if (
      !isPlainObject(value) ||
      value.schemaVersion !== 1 ||
      value.indexVersion !== manifest.indexVersion ||
      value.lookupVersion !== "1" ||
      value.source !== file.source ||
      !isPlainObject(value.concepts) ||
      !isPlainObject(value.tokens) ||
      (value.cappedKeys !== undefined && !Array.isArray(value.cappedKeys))
    ) {
      return { ok: false, reason: "corrupt", detail: `lookup file ${file.source} schema invalid` };
    }
    cacheStore(cacheKey, value, fetched.bytes);
    return { ok: true, value };
  }

  async function readShard(shardIndex, manifest) {
    const descriptor = manifest.shards[shardIndex];
    if (!descriptor) return { ok: false, reason: "missing", detail: `shard index ${shardIndex} missing` };
    const assetPath = assetPathFor(descriptor.path, manifest);
    if (!assetPath) return { ok: false, reason: "corrupt", detail: `shard ${descriptor.shardId} path invalid` };
    const cacheKey = `${origin}|${assetPath}|${descriptor.sha256}|${descriptor.bytes}`;
    const cached = cacheLookup(cacheKey);
    if (cached !== null) return { ok: true, value: cached, descriptor };
    const fetched = await fetchAsset(assetPath);
    if (!fetched.ok) {
      return {
        ok: false,
        reason: fetched.reason === "missing" ? "missing" : "corrupt",
        detail: `shard ${descriptor.shardId} ${fetched.reason || "unavailable"}`,
      };
    }
    if (fetched.bytes !== descriptor.bytes) {
      return { ok: false, reason: "corrupt", detail: `shard ${descriptor.shardId} size mismatch` };
    }
    const digest = await sha256HexBytes(fetched.buffer);
    if (digest !== descriptor.sha256) {
      return { ok: false, reason: "corrupt", detail: `shard ${descriptor.shardId} hash mismatch` };
    }
    const decoded = await decodeJson(fetched.buffer);
    if (!decoded.ok) {
      return { ok: false, reason: "corrupt", detail: `shard ${descriptor.shardId} invalid JSON` };
    }
    const value = decoded.value;
    if (
      !isPlainObject(value) ||
      value.schemaVersion !== manifest.schemaVersion ||
      !Array.isArray(value.records) ||
      value.records.length !== descriptor.recordCount ||
      (value.shardId !== undefined && value.shardId !== descriptor.shardId) ||
      (value.source !== undefined && value.source !== descriptor.source)
    ) {
      return { ok: false, reason: "corrupt", detail: `shard ${descriptor.shardId} schema invalid` };
    }
    cacheStore(cacheKey, value, fetched.bytes);
    return { ok: true, value, descriptor };
  }

  async function resolveRefs(refs, report, gaps, gapDetails, options = {}) {
    const manifest = report.manifest;
    const maxShards = Math.min(
      LIMITS.shardReads,
      Number.isInteger(options.maxShards) && options.maxShards > 0
        ? options.maxShards
        : manifest.lookup.maxShardsPerQuery
    );
    const selectedShardIndexes = [];
    const selectedSet = new Set();
    let droppedByShardCap = 0;
    const keptRefs = [];
    for (const ref of refs) {
      const shardIndex = ref[0];
      if (!selectedSet.has(shardIndex)) {
        if (selectedShardIndexes.length >= maxShards) {
          droppedByShardCap += 1;
          continue;
        }
        selectedSet.add(shardIndex);
        selectedShardIndexes.push(shardIndex);
      }
      keptRefs.push(ref);
    }
    if (droppedByShardCap > 0) {
      gaps.add("shard-fetch-cap");
      gapDetails.push({ code: "shard-fetch-cap", dropped: droppedByShardCap, maxShards });
    }

    const shardValues = new Map();
    const failedShards = new Set();
    for (const shardIndex of selectedShardIndexes) {
      const shard = await readShard(shardIndex, manifest);
      if (!shard.ok) {
        failedShards.add(shardIndex);
        const code = shard.reason === "missing" ? "shard-missing" : "lookup-corrupt";
        gaps.add(code);
        gapDetails.push({ code, detail: shard.detail });
        continue;
      }
      shardValues.set(shardIndex, shard.value);
    }

    const results = [];
    const candidates = [];
    const recordMap = new Map();
    const distributionMap = new Map();
    const evaluatedRefs = [];
    for (const ref of keptRefs) {
      const [shardIndex, recordOrdinal, distributionOrdinal] = ref;
      if (failedShards.has(shardIndex)) continue;
      const shard = shardValues.get(shardIndex);
      if (!shard) continue;
      const record = shard.records[recordOrdinal];
      if (!isPlainObject(record)) {
        gaps.add("lookup-corrupt");
        gapDetails.push({ code: "lookup-corrupt", detail: `missing record ref ${refKey(ref)}` });
        continue;
      }
      evaluatedRefs.push(ref);
      if (!recordMap.has(record.key || refKey(ref))) recordMap.set(record.key || refKey(ref), record);
      const result = {
        ref: [shardIndex, recordOrdinal, distributionOrdinal],
        shardIndex,
        recordOrdinal,
        distributionOrdinal,
        record,
        distribution: null,
        discoveryOnly: distributionOrdinal === -1,
        recordLevel: distributionOrdinal === -1,
        source: record.source ?? manifest.shards[shardIndex].source,
        recordKey: record.key ?? null,
        distributionKey: null,
      };
      if (distributionOrdinal >= 0) {
        const distribution = Array.isArray(record.distributions)
          ? record.distributions[distributionOrdinal]
          : null;
        if (!isPlainObject(distribution)) {
          gaps.add("lookup-corrupt");
          gapDetails.push({ code: "lookup-corrupt", detail: `missing distribution ref ${refKey(ref)}` });
          continue;
        }
        result.distribution = distribution;
        result.distributionKey = distribution.key ?? null;
        if (!distributionMap.has(distribution.key || `${result.recordKey}:${distributionOrdinal}`)) {
          distributionMap.set(distribution.key || `${result.recordKey}:${distributionOrdinal}`, distribution);
        }
        results.push(result);
        if (candidates.length < LIMITS.candidates) {
          candidates.push({
            ref: result.ref,
            record,
            distribution,
            source: result.source,
            recordKey: result.recordKey,
            distributionKey: result.distributionKey,
            discoveryOnly: false,
            recordLevel: false,
          });
        }
      } else {
        results.push(result);
        const distributions = Array.isArray(record.distributions) ? record.distributions : [];
        if (distributions.length === 0 && candidates.length < LIMITS.candidates) {
          candidates.push({
            ref: result.ref,
            record,
            distribution: null,
            source: result.source,
            recordKey: result.recordKey,
            distributionKey: null,
            discoveryOnly: true,
            recordLevel: true,
          });
        }
        for (let index = 0; index < distributions.length; index += 1) {
          const distribution = distributions[index];
          if (!isPlainObject(distribution)) continue;
          const key = distribution.key || `${result.recordKey}:${index}`;
          if (!distributionMap.has(key)) distributionMap.set(key, distribution);
          if (candidates.length < LIMITS.candidates) {
            candidates.push({
              ref: [shardIndex, recordOrdinal, index],
              record,
              distribution,
              source: result.source,
              recordKey: result.recordKey,
              distributionKey: distribution.key ?? null,
              discoveryOnly: true,
              recordLevel: true,
            });
          } else if (!gaps.has("candidate-cap")) {
            gaps.add("candidate-cap");
            gapDetails.push({ code: "candidate-cap", detail: "expanded candidate cap reached" });
          }
        }
      }
    }
    return {
      refs: evaluatedRefs,
      results,
      candidates,
      records: [...recordMap.values()],
      distributions: [...distributionMap.values()],
      shardReads: selectedShardIndexes.length,
      shardIndexes: selectedShardIndexes,
      truncated: gaps.has("candidate-cap") || gaps.has("shard-fetch-cap"),
    };
  }

  async function lookup(args = {}) {
    const report = await loadReport(false);
    const gaps = new Set(report.gaps);
    const gapDetails = [...report.gapDetails];
    const empty = {
      ok: report.ok,
      refs: [],
      results: [],
      candidates: [],
      records: [],
      distributions: [],
      gaps: [...gaps],
      gapDetails,
      cappedKeys: [],
      shardReads: 0,
      lookupFilesRead: 0,
      candidatesEvaluated: 0,
      truncated: true,
      coverage: report.coverage,
      sources: report.coverage,
      stale: report.stale,
    };
    if (!report.ok) {
      return empty;
    }
    const manifest = report.manifest;
    const conceptIds = Array.isArray(args.conceptIds)
      ? [...new Set(args.conceptIds.filter((id) => typeof id === "string" && id.length > 0))]
      : [];
    const tokens = Array.isArray(args.tokens)
      ? [...new Set(args.tokens.filter((token) => typeof token === "string" && token.length > 0))]
      : [];
    const requestedSources = Array.isArray(args.sources)
      ? args.sources.filter((source) => typeof source === "string" && source.length > 0)
      : null;
    const sourceSet = requestedSources ? new Set(requestedSources) : null;

    const inScopeCoverage = report.coverage.filter(
      (entry) => !sourceSet || sourceSet.has(entry.source)
    );
    if (inScopeCoverage.some((entry) => entry.stale)) gaps.add("stale");
    if (inScopeCoverage.some((entry) => entry.gaps.includes("sample-partial"))) gaps.add("sample-partial");

    let files = manifest.lookup.files.filter((file) => !sourceSet || sourceSet.has(file.source));
    const maxLookupFiles = Math.min(
      LIMITS.shardReads,
      Number.isInteger(args.maxLookupFiles) && args.maxLookupFiles > 0
        ? args.maxLookupFiles
        : manifest.lookup.maxShardsPerQuery
    );
    let lookupFileCap = false;
    if (files.length > maxLookupFiles) {
      files = files.slice(0, maxLookupFiles);
      lookupFileCap = true;
      gaps.add("shard-fetch-cap");
      gapDetails.push({ code: "shard-fetch-cap", detail: "lookup file cap reached", maxLookupFiles });
    }
    if (sourceSet) {
      for (const source of sourceSet) {
        if (!manifest.lookup.files.some((file) => file.source === source)) {
          gaps.add("lookup-missing");
          gapDetails.push({ code: "lookup-missing", source });
        }
      }
    }

    const refEntries = new Map();
    const cappedKeys = [];
    const foundConceptKeys = new Set();
    const foundTokenKeys = new Set();
    let lookupFilesRead = 0;

    const addRefs = (refs, category, keyIndex, fileOrder) => {
      for (const ref of refs) {
        const key = refKey(ref);
        const priority = [category, keyIndex, fileOrder, ref[0], ref[1], ref[2]];
        const existing = refEntries.get(key);
        if (!existing || compareTuples(priority, existing.priority) < 0) {
          refEntries.set(key, {
            ref,
            priority,
            source: files[fileOrder].source,
          });
        }
      }
    };

    for (let fileOrder = 0; fileOrder < files.length; fileOrder += 1) {
      const file = files[fileOrder];
      const loaded = await readLookupFile(file, manifest);
      if (!loaded.ok) {
        const code = loaded.reason === "missing" ? "lookup-missing" : "lookup-corrupt";
        gaps.add(code);
        gapDetails.push({ code, detail: loaded.detail });
        continue;
      }
      lookupFilesRead += 1;
      const lookupData = loaded.value;
      if (Array.isArray(lookupData.cappedKeys)) {
        for (const capped of lookupData.cappedKeys) {
          if (capped && typeof capped === "object") {
            cappedKeys.push({ source: file.source, ...capped });
          }
        }
      }
      const cappedSet = new Set(
        (Array.isArray(lookupData.cappedKeys) ? lookupData.cappedKeys : [])
          .filter((entry) => entry && typeof entry === "object")
          .map((entry) => `${entry.kind || ""}:${entry.key || ""}`)
      );

      for (let index = 0; index < conceptIds.length; index += 1) {
        const conceptId = conceptIds[index];
        if (Object.prototype.hasOwnProperty.call(lookupData.concepts, conceptId)) {
          foundConceptKeys.add(conceptId);
          const validated = validatePostingRefs(
            lookupData.concepts[conceptId],
            manifest,
            manifest.lookup.maxPostingsPerKey
          );
          if (!validated.ok) {
            gaps.add("lookup-corrupt");
            gapDetails.push({ code: "lookup-corrupt", detail: validated.reason, key: conceptId });
          } else {
            addRefs(validated.refs, 0, index, fileOrder);
          }
        }
        if (cappedSet.has(`concept:${conceptId}`) || cappedSet.has(`:${conceptId}`)) {
          gaps.add("lookup-capped");
          gapDetails.push({ code: "lookup-capped", key: conceptId, kind: "concept", source: file.source });
        }
      }

      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (Object.prototype.hasOwnProperty.call(lookupData.tokens, token)) {
          foundTokenKeys.add(token);
          const validated = validatePostingRefs(
            lookupData.tokens[token],
            manifest,
            manifest.lookup.maxPostingsPerKey
          );
          if (!validated.ok) {
            gaps.add("lookup-corrupt");
            gapDetails.push({ code: "lookup-corrupt", detail: validated.reason, key: token });
          } else {
            addRefs(validated.refs, 1, index, fileOrder);
          }
        }
        if (cappedSet.has(`token:${token}`) || cappedSet.has(`:${token}`)) {
          gaps.add("lookup-capped");
          gapDetails.push({ code: "lookup-capped", key: token, kind: "token", source: file.source });
        }
      }
      if (lookupData.cappedKeys && lookupData.cappedKeys.length > 0 && cappedKeys.length > 0) {
        // cappedKeys are disclosed in the result; relevant key gaps are added above.
      }
    }

    const missingConceptKeys = conceptIds.filter((id) => !foundConceptKeys.has(id));
    const missingTokenKeys = tokens.filter((token) => !foundTokenKeys.has(token));
    if ((conceptIds.length > 0 || tokens.length > 0) && lookupFilesRead === 0) {
      if (!gaps.has("lookup-missing") && !gaps.has("lookup-corrupt")) gaps.add("lookup-missing");
    } else if (missingConceptKeys.length > 0 || missingTokenKeys.length > 0) {
      if (missingConceptKeys.length === conceptIds.length && missingTokenKeys.length === tokens.length) {
        gaps.add("lookup-missing");
        gapDetails.push({
          code: "lookup-missing",
          conceptIds: missingConceptKeys,
          tokens: missingTokenKeys,
        });
      }
    }

    const allRefEntries = [...refEntries.values()].sort((a, b) => compareTuples(a.priority, b.priority));
    const maxCandidates = Math.min(
      LIMITS.candidates,
      Number.isInteger(args.maxCandidates) && args.maxCandidates > 0 ? args.maxCandidates : LIMITS.candidates
    );
    let cappedRefs = allRefEntries;
    let candidateCapHit = false;
    if (allRefEntries.length > maxCandidates) {
      cappedRefs = allRefEntries.slice(0, maxCandidates);
      candidateCapHit = true;
      gaps.add("candidate-cap");
      gapDetails.push({ code: "candidate-cap", total: allRefEntries.length, kept: maxCandidates });
    }
    const selectedRefs = cappedRefs.map((entry) => entry.ref);
    const resolved = await resolveRefs(selectedRefs, report, gaps, gapDetails, args);

    return {
      ok: true,
      refs: resolved.refs,
      results: resolved.results,
      candidates: resolved.candidates,
      records: resolved.records,
      distributions: resolved.distributions,
      gaps: [...gaps],
      gapDetails,
      cappedKeys,
      shardReads: resolved.shardReads,
      shardIndexes: resolved.shardIndexes,
      lookupFilesRead,
      candidatesEvaluated: resolved.refs.length,
      candidateRefsBeforeCap: allRefEntries.length,
      lookupFileCap,
      truncated:
        candidateCapHit ||
        lookupFileCap ||
        resolved.truncated ||
        gaps.has("lookup-missing") ||
        gaps.has("lookup-corrupt") ||
        gaps.has("lookup-capped") ||
        gaps.has("shard-missing"),
      coverage: report.coverage,
      sources: inScopeCoverage.length > 0 ? inScopeCoverage : report.coverage,
      stale: report.stale || inScopeCoverage.some((entry) => entry.stale),
    };
  }

  return {
    async load(options = {}) {
      return loadReport(Boolean(options.refresh));
    },
    async report(options = {}) {
      return loadReport(Boolean(options.refresh));
    },
    async manifest(options = {}) {
      const report = await loadReport(Boolean(options.refresh));
      return report.manifest;
    },
    async coverage(options = {}) {
      const report = await loadReport(Boolean(options.refresh));
      return report.coverage;
    },
    async coverageFailures(options = {}) {
      const report = await loadReport(Boolean(options.refresh));
      return report.coverageFailures;
    },
    lookup,
    async recordsForRefs(refs, lookupOptions = {}) {
      const report = await loadReport(false);
      const gaps = new Set(report.gaps);
      const gapDetails = [...report.gapDetails];
      if (!report.ok) {
        return { ok: false, refs: [], results: [], records: [], distributions: [], gaps: [...gaps], gapDetails };
      }
      const validRefs = Array.isArray(refs)
        ? refs.filter(
            (ref) =>
              Array.isArray(ref) &&
              ref.length === 3 &&
              Number.isInteger(ref[0]) &&
              Number.isInteger(ref[1]) &&
              Number.isInteger(ref[2]) &&
              ref[0] >= 0 &&
              ref[0] < report.manifest.shards.length &&
              ref[1] >= 0 &&
              ref[2] >= -1
          )
        : [];
      const resolved = await resolveRefs(validRefs.slice(0, LIMITS.candidates), report, gaps, gapDetails, lookupOptions);
      return { ok: true, ...resolved, gaps: [...gaps], gapDetails };
    },
    invalidate() {
      cachedReport = null;
    },
  };
}

function compareTuples(a, b) {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

export function createIndexStoreFromEnv(env, ctx) {
  return createIndexStore(env, ctx);
}
