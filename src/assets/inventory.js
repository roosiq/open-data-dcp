import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_INDEX_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../public/index/v1"
);

export const INVENTORY_SCHEMA_VERSION = 1;

export const RESOURCE_STATES = Object.freeze({
  HAS_RESOURCE_URL: "has-resource-url",
  NO_RESOURCE_URL: "no-resource-url",
  INVALID_RESOURCE_URL: "invalid-resource-url",
});

// Query parameters that never identify a distinct publisher resource.
export const TRACKING_PARAMETERS = Object.freeze(
  new Set([
    "fbclid",
    "gclid",
    "igshid",
    "mc_cid",
    "mc_eid",
    "msclkid",
    "yclid",
    "_hsenc",
    "_hsmi",
  ])
);

export class InventoryError extends Error {
  constructor(message) {
    super(message);
    this.name = "InventoryError";
  }
}

function isTrackingParameter(name) {
  const lower = name.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_PARAMETERS.has(lower);
}

/**
 * Conservative canonicalization for fetch deduplication.
 *
 * - lowercases scheme and host (the URL parser does this)
 * - drops the default port and empty paths
 * - removes known tracking query parameters and sorts remaining parameters
 * - preserves path case, trailing slashes, and fragments
 *
 * Fragments are preserved in the canonical identity on purpose: several
 * indexed publisher resources (for example StatLine `#/CBS/...` routes) differ
 * only by fragment, and the approved baseline counts them as distinct URL
 * targets (1,911 unique from 2,048 URL-bearing distributions). The network
 * probe layer must still omit fragments on the wire, as HTTP does.
 *
 * Returns null for an absent URL and throws InventoryError for a non-HTTP(S)
 * or syntactically invalid URL.
 */
export function canonicalizeUrl(rawUrl) {
  if (rawUrl === null || rawUrl === undefined) return null;
  if (typeof rawUrl !== "string") {
    throw new InventoryError(`URL must be a string, received ${typeof rawUrl}`);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InventoryError(`Invalid URL: ${rawUrl}`);
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== "http:" && scheme !== "https:") {
    throw new InventoryError(
      `Unsupported URL scheme "${parsed.protocol}" in ${rawUrl}`
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port;
  const pathname = parsed.pathname || "/";

  const params = [];
  for (const [name, value] of parsed.searchParams.entries()) {
    if (!isTrackingParameter(name)) params.push([name, value]);
  }
  params.sort(([aName, aValue], [bName, bValue]) => {
    if (aName !== bName) return aName < bName ? -1 : 1;
    if (aValue !== bValue) return aValue < bValue ? -1 : 1;
    return 0;
  });
  const query = new URLSearchParams(params).toString();
  const hash = parsed.hash; // includes leading "#" when present

  const hostPort = port ? `${hostname}:${port}` : hostname;
  return `${scheme}//${hostPort}${pathname}${query ? `?${query}` : ""}${hash}`;
}

function readJson(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new InventoryError(`Cannot read ${label} at ${filePath}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new InventoryError(`Invalid JSON in ${label} at ${filePath}: ${error.message}`);
  }
}

function resolveInside(baseDir, relativePath, label) {
  const resolved = path.resolve(baseDir, relativePath);
  const base = path.resolve(baseDir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new InventoryError(`${label} path escapes the index directory: ${relativePath}`);
  }
  return resolved;
}

function findLatestNodeManifest(indexDir) {
  const snapshotsDir = path.join(indexDir, "snapshots");
  if (!fs.existsSync(snapshotsDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(snapshotsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(snapshotsDir, entry.name, "node-manifest.json");
    if (!fs.existsSync(file)) continue;
    let manifest;
    try {
      manifest = readJson(file, "node manifest");
    } catch {
      continue;
    }
    candidates.push({ file, manifest });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const aTime = Date.parse(a.manifest.generatedAt || "") || 0;
    const bTime = Date.parse(b.manifest.generatedAt || "") || 0;
    if (aTime !== bTime) return bTime - aTime;
    const aId = String(a.manifest.snapshotId || "");
    const bId = String(b.manifest.snapshotId || "");
    return aId < bId ? 1 : aId > bId ? -1 : 0;
  });
  return candidates[0];
}

function cloneValue(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Build the deterministic asset inventory from the harvested index shards.
 *
 * Reads only local files; never performs network requests. Fails with
 * InventoryError when the manifest, shards, or optional node snapshot
 * disagree about record, distribution, or key counts.
 *
 * @param {object} [options]
 * @param {string} [options.indexDir] Index v1 directory (default public/index/v1).
 * @param {string|false} [options.nodeManifestPath] Snapshot node-manifest path,
 *   or false to skip node linkage. Defaults to the latest snapshot manifest.
 * @returns {{
 *   entries: Array<object>,
 *   summary: object,
 *   canonicalUrls: Map<string, string>,
 *   dedupe: Map<string, string[]>,
 *   targets: Array<object>,
 *   entriesByKey: Map<string, object>,
 *   manifest: object,
 *   nodeLinkage: object|null
 * }}
 */
export function buildInventory(options = {}) {
  const indexDir = path.resolve(options.indexDir || DEFAULT_INDEX_DIR);
  const manifestPath = path.join(indexDir, "manifest.json");
  const manifest = readJson(manifestPath, "index manifest");

  if (!manifest || typeof manifest !== "object") {
    throw new InventoryError("Index manifest must be a JSON object");
  }
  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) {
    throw new InventoryError("Index manifest has no shards array");
  }
  if (!Number.isInteger(manifest.totalRecords)) {
    throw new InventoryError("Index manifest totalRecords must be an integer");
  }

  const datasets = [];
  const datasetKeys = new Set();
  let manifestShardRecords = 0;
  let shardDeclaredRecords = 0;

  for (const shardMeta of manifest.shards) {
    if (!shardMeta || typeof shardMeta.path !== "string") {
      throw new InventoryError("Index manifest shard entry is missing a path");
    }
    const shardPath = resolveInside(indexDir, shardMeta.path, "shard");
    const shard = readJson(shardPath, `shard ${shardMeta.shardId || shardMeta.path}`);
    if (!Array.isArray(shard.records)) {
      throw new InventoryError(
        `Shard ${shardMeta.path} is missing its records array`
      );
    }
    if (shardMeta.shardId !== undefined && shard.shardId !== shardMeta.shardId) {
      throw new InventoryError(
        `Shard ${shardMeta.path} has shardId "${shard.shardId}", manifest says "${shardMeta.shardId}"`
      );
    }
    if (shardMeta.source !== undefined && shard.source !== shardMeta.source) {
      throw new InventoryError(
        `Shard ${shardMeta.path} has source "${shard.source}", manifest says "${shardMeta.source}"`
      );
    }
    if (
      Number.isInteger(shardMeta.recordCount) &&
      shardMeta.recordCount !== shard.records.length
    ) {
      throw new InventoryError(
        `Shard ${shardMeta.path} contained ${shard.records.length} records, manifest recordCount says ${shardMeta.recordCount}`
      );
    }
    if (Number.isInteger(shardMeta.records) && shardMeta.records !== shard.records.length) {
      throw new InventoryError(
        `Shard ${shardMeta.path} contained ${shard.records.length} records, manifest records says ${shardMeta.records}`
      );
    }
    if (Number.isInteger(shard.recordCount) && shard.recordCount !== shard.records.length) {
      throw new InventoryError(
        `Shard ${shardMeta.path} contained ${shard.records.length} records, shard recordCount says ${shard.recordCount}`
      );
    }

    manifestShardRecords += shard.records.length;
    if (Number.isInteger(shardMeta.recordCount)) {
      shardDeclaredRecords += shardMeta.recordCount;
    }

    for (const record of shard.records) {
      if (!record || typeof record.key !== "string" || !record.key) {
        throw new InventoryError(`Shard ${shardMeta.path} has a record without a key`);
      }
      if (datasetKeys.has(record.key)) {
        throw new InventoryError(`Duplicate dataset key in index: ${record.key}`);
      }
      datasetKeys.add(record.key);
      datasets.push({ record, shard: shardMeta, shardSource: shard.source ?? shardMeta.source });
    }
  }

  if (manifestShardRecords !== manifest.totalRecords) {
    throw new InventoryError(
      `Index manifest totalRecords is ${manifest.totalRecords} but shards contain ${manifestShardRecords} records`
    );
  }
  if (
    Number.isInteger(shardDeclaredRecords) &&
    shardDeclaredRecords !== 0 &&
    shardDeclaredRecords !== manifestShardRecords
  ) {
    throw new InventoryError(
      `Index manifest shard recordCounts sum to ${shardDeclaredRecords} but shard files contain ${manifestShardRecords} records`
    );
  }
  if (
    manifest.coverage &&
    Number.isInteger(manifest.coverage.records) &&
    manifest.coverage.records !== manifestShardRecords
  ) {
    throw new InventoryError(
      `Index manifest coverage.records is ${manifest.coverage.records} but shards contain ${manifestShardRecords} records`
    );
  }

  const entries = [];
  const entriesByKey = new Map();
  const canonicalUrls = new Map();
  const urlResolutions = new Map();
  const dedupe = new Map();
  let distributionsWithUrl = 0;
  let totalDistributions = 0;

  for (const { record, shard, shardSource } of datasets) {
    const distributions = Array.isArray(record.distributions) ? record.distributions : [];
    for (const distribution of distributions) {
      if (!distribution || typeof distribution.key !== "string" || !distribution.key) {
        throw new InventoryError(
          `Dataset ${record.key} has a distribution without a key`
        );
      }
      totalDistributions += 1;
      if (entriesByKey.has(distribution.key)) {
        throw new InventoryError(`Duplicate distribution key in index: ${distribution.key}`);
      }

      const url = typeof distribution.url === "string" ? distribution.url : null;
      const accessUrl =
        typeof distribution.accessUrl === "string" ? distribution.accessUrl : null;
      const rawUrl = url || accessUrl || null;
      const urlField = url ? "url" : accessUrl ? "accessUrl" : null;

      let resourceState;
      let canonicalUrl = null;
      let host = null;
      let urlError = null;
      if (!rawUrl) {
        resourceState = RESOURCE_STATES.NO_RESOURCE_URL;
      } else {
        distributionsWithUrl += 1;
        let resolution;
        if (canonicalUrls.has(rawUrl)) {
          resolution = urlResolutions.get(rawUrl);
        } else {
          try {
            const canonical = canonicalizeUrl(rawUrl);
            if (!canonical) throw new InventoryError(`Empty URL: ${rawUrl}`);
            resolution = { canonicalUrl: canonical, error: null };
          } catch (error) {
            resolution = { canonicalUrl: null, error: error.message };
          }
          canonicalUrls.set(rawUrl, resolution.canonicalUrl);
          urlResolutions.set(rawUrl, resolution);
        }
        if (!resolution.canonicalUrl) {
          resourceState = RESOURCE_STATES.INVALID_RESOURCE_URL;
          urlError = resolution.error;
        } else {
          canonicalUrl = resolution.canonicalUrl;
          resourceState = RESOURCE_STATES.HAS_RESOURCE_URL;
          if (!dedupe.has(canonicalUrl)) dedupe.set(canonicalUrl, []);
          dedupe.get(canonicalUrl).push(distribution.key);
          try {
            host = new URL(canonicalUrl).hostname.toLowerCase();
          } catch {
            host = null;
          }
        }
      }

      const entry = {
        // Stable ID: the harvested distribution key is preserved verbatim.
        id: distribution.key,
        key: distribution.key,
        datasetKey: record.key,
        recordKey: distribution.recordKey ?? record.key,
        source: record.source ?? shardSource ?? shard.source ?? null,
        publisher: record.publisher ?? null,
        publisherId: record.publisherId ?? null,
        title: distribution.title ?? null,
        datasetTitle: record.title ?? null,
        landing: record.landing ?? null,
        url,
        accessUrl,
        rawUrl,
        urlField,
        canonicalUrl,
        host,
        resourceState,
        urlError,
        format: distribution.format ?? null,
        mediaType: distribution.mediaType ?? null,
        tabularHint: distribution.tabularHint ?? null,
        language: distribution.language ?? null,
        modified: distribution.modified ?? null,
        columns: cloneValue(distribution.columns ?? []),
        licenceClaim: cloneValue(distribution.licenceClaim ?? null),
        provenance: cloneValue(record.provenance ?? null),
        harvestedAt: record.harvestedAt ?? null,
      };
      entries.push(entry);
      entriesByKey.set(entry.key, entry);
    }
  }

  // Stable output ordering regardless of shard file layout.
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const keys of dedupe.values()) {
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  if (
    manifest.coverage &&
    Number.isInteger(manifest.coverage.distributions) &&
    manifest.coverage.distributions !== totalDistributions
  ) {
    throw new InventoryError(
      `Index manifest coverage.distributions is ${manifest.coverage.distributions} but shards contain ${totalDistributions} distributions`
    );
  }

  const targets = [...dedupe.entries()]
    .map(([targetUrl, distributionKeys]) => ({
      canonicalUrl: targetUrl,
      host: new URL(targetUrl).hostname.toLowerCase(),
      distributionKeys: [...distributionKeys],
    }))
    .sort((a, b) =>
      a.canonicalUrl < b.canonicalUrl ? -1 : a.canonicalUrl > b.canonicalUrl ? 1 : 0
    );

  const hostSet = new Set();
  const hosts = {};
  let httpsUrls = 0;
  let httpUrls = 0;
  let invalidResourceUrls = 0;
  let noResourceUrl = 0;
  const bySource = {};
  const byResourceState = {
    [RESOURCE_STATES.HAS_RESOURCE_URL]: 0,
    [RESOURCE_STATES.NO_RESOURCE_URL]: 0,
    [RESOURCE_STATES.INVALID_RESOURCE_URL]: 0,
  };

  for (const entry of entries) {
    byResourceState[entry.resourceState] += 1;
    if (entry.resourceState === RESOURCE_STATES.NO_RESOURCE_URL) noResourceUrl += 1;
    if (entry.resourceState === RESOURCE_STATES.INVALID_RESOURCE_URL) invalidResourceUrls += 1;
    if (entry.canonicalUrl) {
      if (entry.canonicalUrl.startsWith("https:")) httpsUrls += 1;
      else if (entry.canonicalUrl.startsWith("http:")) httpUrls += 1;
    }
    if (entry.host) {
      hostSet.add(entry.host);
      hosts[entry.host] = (hosts[entry.host] || 0) + 1;
    }
    const sourceKey = entry.source ?? "unknown";
    bySource[sourceKey] = (bySource[sourceKey] || 0) + 1;
  }

  // Deterministic dataset-record rollup. Includes every index record, even
  // those with zero distributions, without inventing distribution entries.
  const datasetRecords = datasets
    .map(({ record, shard, shardSource }) => {
      const distributions = Array.isArray(record.distributions)
        ? record.distributions
        : [];
      return {
        key: record.key,
        datasetKey: record.key,
        source: record.source ?? shardSource ?? shard.source ?? null,
        publisher: record.publisher ?? null,
        publisherId: record.publisherId ?? null,
        title: record.title ?? null,
        landing: record.landing ?? null,
        distributionCount: distributions.length,
        hasDistributions: distributions.length > 0,
        shardId: shard.shardId ?? null,
        shardSource: shardSource ?? null,
        harvestedAt: record.harvestedAt ?? null,
        provenance: cloneValue(record.provenance ?? null),
      };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const datasetRecordsWithAssets = datasetRecords.filter(
    (record) => record.hasDistributions
  ).length;
  const datasetRecordsWithoutDistributions =
    datasetRecords.length - datasetRecordsWithAssets;
  let multiReferenceTargets = 0;
  let maxReferencesPerTarget = 0;
  for (const keys of dedupe.values()) {
    if (keys.length > 1) multiReferenceTargets += 1;
    if (keys.length > maxReferencesPerTarget) maxReferencesPerTarget = keys.length;
  }

  // Optional linkage to the node snapshot (dataset/distribution node IDs).
  let nodeLinkage = null;
  let nodeManifestInfo = null;
  if (options.nodeManifestPath !== false) {
    if (typeof options.nodeManifestPath === "string") {
      const nodeManifest = readJson(options.nodeManifestPath, "node manifest");
      nodeManifestInfo = { file: options.nodeManifestPath, manifest: nodeManifest };
    } else {
      nodeManifestInfo = findLatestNodeManifest(indexDir);
    }
  }

  if (nodeManifestInfo) {
    const nodeManifest = nodeManifestInfo.manifest;
    const directory = nodeManifest.directory;
    if (!directory || typeof directory !== "object") {
      throw new InventoryError("Snapshot node manifest is missing its directory map");
    }
    const distributionNodes = new Set();
    const datasetNodes = new Set();
    for (const nodeId of Object.keys(directory)) {
      if (nodeId.startsWith("distribution:")) distributionNodes.add(nodeId);
      else if (nodeId.startsWith("dataset:")) datasetNodes.add(nodeId);
    }
    const declaredCounts = nodeManifest.counts || {};
    if (
      Number.isInteger(declaredCounts.dataset) &&
      declaredCounts.dataset !== datasetNodes.size
    ) {
      throw new InventoryError(
        `Snapshot node manifest counts.dataset is ${declaredCounts.dataset} but directory has ${datasetNodes.size} dataset nodes`
      );
    }
    if (
      Number.isInteger(declaredCounts.distribution) &&
      declaredCounts.distribution !== distributionNodes.size
    ) {
      throw new InventoryError(
        `Snapshot node manifest counts.distribution is ${declaredCounts.distribution} but directory has ${distributionNodes.size} distribution nodes`
      );
    }
    if (datasetNodes.size !== datasetKeys.size) {
      throw new InventoryError(
        `Snapshot node manifest has ${datasetNodes.size} dataset nodes but index has ${datasetKeys.size} dataset records`
      );
    }
    if (distributionNodes.size !== totalDistributions) {
      throw new InventoryError(
        `Snapshot node manifest has ${distributionNodes.size} distribution nodes but index has ${totalDistributions} distributions`
      );
    }

    let datasetLinked = 0;
    let distributionLinked = 0;
    for (const entry of entries) {
      const distributionNodeId = `distribution:${entry.key}`;
      const datasetNodeId = `dataset:${entry.datasetKey}`;
      const hasDistributionNode = distributionNodes.has(distributionNodeId);
      const hasDatasetNode = datasetNodes.has(datasetNodeId);
      if (hasDistributionNode) distributionLinked += 1;
      if (hasDatasetNode) datasetLinked += 1;
      entry.nodeIds = {
        distribution: distributionNodeId,
        dataset: datasetNodeId,
      };
      entry.nodeLinked = {
        distribution: hasDistributionNode,
        dataset: hasDatasetNode,
      };
    }
    nodeLinkage = {
      snapshotId: nodeManifest.snapshotId ?? null,
      generatedAt: nodeManifest.generatedAt ?? null,
      nodeCounts: {
        dataset: datasetNodes.size,
        distribution: distributionNodes.size,
      },
      linked: {
        datasetEntries: datasetLinked,
        distributionEntries: distributionLinked,
      },
    };
  }

  const summary = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    indexVersion: manifest.indexVersion ?? null,
    manifestGeneratedAt: manifest.generatedAt ?? null,
    fixture: manifest.fixture ?? false,
    datasetRecords: datasetKeys.size,
    datasetRecordsWithAssets,
    datasetRecordsWithoutDistributions,
    distributions: totalDistributions,
    distributionsWithUrl,
    noResourceUrl,
    httpsUrls,
    httpUrls,
    invalidResourceUrls,
    uniqueUrls: dedupe.size,
    hosts: hostSet.size,
    redundantUrlReferences: distributionsWithUrl - dedupe.size,
    multiReferenceTargets,
    maxReferencesPerTarget,
    bySource,
    byResourceState,
    hostCounts: hosts,
    nodeLinkage,
  };

  return {
    entries,
    datasets: datasetRecords,
    summary,
    canonicalUrls,
    dedupe,
    targets,
    entriesByKey,
    manifest: {
      schemaVersion: manifest.schemaVersion ?? null,
      indexVersion: manifest.indexVersion ?? null,
      generatedAt: manifest.generatedAt ?? null,
      totalRecords: manifest.totalRecords,
      shardCount: manifest.shards.length,
    },
    nodeLinkage,
  };
}

export default buildInventory;
