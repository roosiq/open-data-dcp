// Immutable node snapshot loader and bounded expiring live overlay store.
// All assets are read through the existing ASSETS binding at an absolute
// Worker origin. Live-only metadata is stored only in the Worker Cache API
// under the fixed internal overlay key and is never merged into index files.

import { Problem, stableStringify } from "../lib.js";
import { LIMITS } from "../questions/limits.js";

const ENCODER = new TextEncoder();
const OVERLAY_KEY_PREFIX = "https://dcp.invalid/__dcp/overlay/v1/";
const SNAPSHOT_HANDLE_RE = /^s1\.([a-z0-9-]{1,64})(?:\.([A-Za-z0-9_-]{22,64}))?$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const INDEX_PATH_VERSION = "v1";
const MAX_DOCS_FILES = 6;

const ROW_KEYS = new Set([
  "rows",
  "rawrows",
  "raw_rows",
  "rowdata",
  "row_data",
  "publisherrows",
  "publisher_rows",
  "sourcerows",
  "source_rows",
]);
const PRIVATE_OVERLAY_KEYS = new Set([
  "question",
  "questions",
  "rawquestion",
  "raw_question",
  "query",
  "queries",
  "rawquery",
  "raw_query",
  "filterecho",
  "filter_echo",
  "filters",
  "headers",
  "cookies",
  "cookie",
  "authorization",
  "apikey",
  "api_key",
  "password",
  "secret",
  "secrets",
  "identity",
  "clientip",
  "client_ip",
]);

// Bounded module isolate cache for immutable snapshot files. Entries are keyed
// by origin + asset path + manifest sha256, so a different snapshot/file
// content can never alias a cached parse.
const fileCache = new Map();
const MAX_CACHE_ENTRIES = 96;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
let cachedBytes = 0;
// Parsed base docs per immutable snapshot (overlay docs are merged per call).
const baseDocsCache = new Map();
const MAX_BASE_DOCS_ENTRIES = 4;

export function clearSnapshotCache() {
  fileCache.clear();
  cachedBytes = 0;
  baseDocsCache.clear();
}

function cacheLookup(key) {
  const hit = fileCache.get(key);
  if (!hit) return null;
  // Refresh insertion order for a small LRU bound.
  fileCache.delete(key);
  fileCache.set(key, hit);
  return hit.value;
}

function cacheStore(key, value, bytes) {
  if (fileCache.has(key)) {
    cachedBytes -= fileCache.get(key).bytes;
    fileCache.delete(key);
  }
  fileCache.set(key, { value, bytes });
  cachedBytes += bytes;
  while (fileCache.size > MAX_CACHE_ENTRIES || cachedBytes > MAX_CACHE_BYTES) {
    const oldest = fileCache.keys().next().value;
    if (oldest === undefined) break;
    cachedBytes -= fileCache.get(oldest).bytes;
    fileCache.delete(oldest);
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

async function sha256HexBytes(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256HexText(text) {
  return sha256HexBytes(ENCODER.encode(text));
}

function bytesToB64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomOverlayId() {
  const bytes = new Uint8Array(24); // 192 bits
  globalThis.crypto.getRandomValues(bytes);
  return bytesToB64url(bytes);
}

function snapshotExpired(detail) {
  return new Problem(409, "snapshot-expired", "Snapshot expired", detail, {
    retrySearch: { tool: "search_nodes", reason: "snapshot-expired" },
  });
}

function invalidHandle(detail = "The snapshot handle is malformed.") {
  return new Problem(400, "invalid-handle", "Invalid handle", detail);
}

function integrityError(detail) {
  return new Problem(500, "internal-error", "Snapshot integrity error", detail);
}

function normalizeOrigin(origin) {
  return String(origin || "").replace(/\/+$/, "");
}

function resolveOrigin(env, ctx, options) {
  const candidates = [
    options.origin,
    ctx && ctx.origin,
    typeof globalThis !== "undefined" && globalThis.location && globalThis.location.origin,
    env && env.ASSET_ORIGIN,
    env && env.WORKER_ORIGIN,
    env && env.ORIGIN,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) return normalizeOrigin(candidate);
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

function resolveCache(ctx, options) {
  if (options.cache) return options.cache;
  if (ctx && ctx.cache) return ctx.cache;
  const globalCaches = globalThis.caches;
  if (globalCaches && globalCaches.default) return globalCaches.default;
  return null;
}

function overlayKey(snapshotId, overlayId) {
  return `${OVERLAY_KEY_PREFIX}${snapshotId}/${overlayId}`;
}

function overlayPayload(data) {
  return {
    v: data.v,
    snapshotId: data.snapshotId,
    overlayId: data.overlayId,
    createdAt: data.createdAt,
    expiresAt: data.expiresAt,
    nodes: data.nodes,
    edges: data.edges,
    sourceOutcomes: data.sourceOutcomes,
    caps: data.caps,
  };
}

async function overlayChecksum(payload) {
  const hex = await sha256HexText(stableStringify(payload));
  return hex.slice(0, 32);
}

function endpointId(endpoint) {
  if (typeof endpoint === "string") return endpoint;
  if (isPlainObject(endpoint) && typeof endpoint.nodeId === "string") return endpoint.nodeId;
  return null;
}

function isIncident(nodeId, edge) {
  return endpointId(edge && edge.from) === nodeId || endpointId(edge && edge.to) === nodeId;
}

function edgeDedupeKey(edge) {
  if (edge && typeof edge.edgeId === "string" && edge.edgeId) return `id:${edge.edgeId}`;
  return `fallback:${endpointId(edge && edge.from) || ""}|${endpointId(edge && edge.to) || ""}|${
    edge && edge.type ? edge.type : ""
  }|${edge && edge.relation ? edge.relation : ""}|${edge && edge.conceptType ? edge.conceptType : ""}`;
}

function safeRelativePath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("://") || path.includes("\u0000")) return false;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return true;
}

function ensureIsoString(value) {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validateManifest(manifest) {
  if (!isPlainObject(manifest)) throw integrityError("The published index manifest is not an object.");
  if (manifest.schemaVersion !== 1) throw integrityError("The published index manifest schema version is not supported.");
  if (manifest.indexVersion !== INDEX_PATH_VERSION) {
    throw integrityError("The published index manifest version does not match the served path.");
  }
  if (!ensureIsoString(manifest.generatedAt)) throw integrityError("The published index manifest timestamp is invalid.");
  if (
    !isPlainObject(manifest.ontology) ||
    typeof manifest.ontology.version !== "string" ||
    manifest.ontology.version.length === 0 ||
    !HEX64_RE.test(manifest.ontology.sha256 || "")
  ) {
    throw integrityError("The published index manifest ontology identity is invalid.");
  }
  if (manifest.nodeSnapshot !== undefined && manifest.nodeSnapshot !== null) {
    const ns = manifest.nodeSnapshot;
    if (
      !isPlainObject(ns) ||
      ns.schemaVersion !== 1 ||
      !Number.isInteger(ns.nodeCount) ||
      ns.nodeCount < 0 ||
      !Number.isInteger(ns.edgeCount) ||
      ns.edgeCount < 0 ||
      !Number.isInteger(ns.mappingCount) ||
      ns.mappingCount < 0
    ) {
      throw integrityError("The published index manifest node snapshot metadata is invalid.");
    }
  }
  return manifest;
}

function validateNodeManifest(nodeManifest, snapshotId) {
  if (!isPlainObject(nodeManifest)) throw integrityError("The node snapshot manifest is not an object.");
  if (nodeManifest.snapshotId !== snapshotId) {
    throw integrityError("The node snapshot manifest does not match the snapshot id.");
  }
  if (nodeManifest.schemaVersion !== undefined && nodeManifest.schemaVersion !== 1) {
    throw integrityError("The node snapshot manifest schema version is unsupported.");
  }
  if (nodeManifest.indexVersion !== undefined && nodeManifest.indexVersion !== INDEX_PATH_VERSION) {
    throw integrityError("The node snapshot manifest index version is unsupported.");
  }
  if (!isPlainObject(nodeManifest.files)) throw integrityError("The node snapshot manifest has no file inventory.");
  if (!isPlainObject(nodeManifest.directory)) throw integrityError("The node snapshot manifest has no directory.");

  for (const [path, meta] of Object.entries(nodeManifest.files)) {
    if (!safeRelativePath(path)) throw integrityError("The node snapshot manifest contains an unsafe file path.");
    if (
      !isPlainObject(meta) ||
      !HEX64_RE.test(meta.sha256 || "") ||
      !Number.isInteger(meta.bytes) ||
      meta.bytes < 0 ||
      meta.bytes > LIMITS.shardBytes
    ) {
      throw integrityError("The node snapshot manifest contains an invalid file descriptor.");
    }
  }

  const docs = Array.isArray(nodeManifest.docs) ? nodeManifest.docs : [];
  if (docs.length > MAX_DOCS_FILES) throw integrityError("The node snapshot has too many docs files.");
  let docsBytes = 0;
  for (const path of docs) {
    if (!safeRelativePath(path) || !nodeManifest.files[path]) {
      throw integrityError("The node snapshot docs list references an unlisted file.");
    }
    docsBytes += nodeManifest.files[path].bytes;
    if (docsBytes > MAX_DOCS_FILES * LIMITS.shardBytes) {
      throw integrityError("The node snapshot docs files exceed the bounded size.");
    }
  }

  for (const [nodeId, entry] of Object.entries(nodeManifest.directory)) {
    if (typeof nodeId !== "string" || nodeId.length === 0 || nodeId.length > 640 || nodeId.includes("://")) {
      throw integrityError("The node snapshot directory contains an invalid node id.");
    }
    if (!isPlainObject(entry) || !safeRelativePath(entry.node) || !nodeManifest.files[entry.node]) {
      throw integrityError("The node snapshot directory references an unlisted node file.");
    }
    if (!Array.isArray(entry.edges)) throw integrityError("The node snapshot directory has an invalid edge list.");
    for (const path of entry.edges) {
      if (!safeRelativePath(path) || !nodeManifest.files[path]) {
        throw integrityError("The node snapshot directory references an unlisted edge file.");
      }
    }
  }
  return nodeManifest;
}

function validateOverlayData(data, snapshotId, overlayId) {
  if (!isPlainObject(data)) throw snapshotExpired("The referenced session overlay is corrupt.");
  if (data.v !== 1 || data.snapshotId !== snapshotId || data.overlayId !== overlayId) {
    throw snapshotExpired("The referenced session overlay is missing or corrupt.");
  }
  if (!ensureIsoString(data.createdAt) || !ensureIsoString(data.expiresAt)) {
    throw snapshotExpired("The referenced session overlay expiry is invalid.");
  }
  if (
    !Array.isArray(data.nodes) ||
    !Array.isArray(data.edges) ||
    !Array.isArray(data.sourceOutcomes) ||
    data.nodes.length > LIMITS.overlayNodes ||
    data.edges.length > LIMITS.overlayEdges
  ) {
    throw snapshotExpired("The referenced session overlay exceeds bounded limits.");
  }
  if (typeof data.checksum !== "string" || data.checksum.length === 0) {
    throw snapshotExpired("The referenced session overlay has no integrity checksum.");
  }
  const created = Date.parse(data.createdAt);
  const expires = Date.parse(data.expiresAt);
  if (!(expires > created) || expires - created > LIMITS.overlaySeconds * 1000 + 1000) {
    throw snapshotExpired("The referenced session overlay TTL is invalid.");
  }
  return data;
}

function containsRowKeys(value, depth = 0) {
  if (value === null || typeof value !== "object") return false;
  if (depth > 100) return true;
  if (Array.isArray(value)) return value.some((item) => containsRowKeys(item, depth + 1));
  for (const [key, child] of Object.entries(value)) {
    if (ROW_KEYS.has(key.toLowerCase())) return true;
    if (containsRowKeys(child, depth + 1)) return true;
  }
  return false;
}

function sanitizePrivate(value, depth = 0) {
  if (depth > 64) return null;
  if (Array.isArray(value)) return value.map((item) => sanitizePrivate(item, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (PRIVATE_OVERLAY_KEYS.has(key.toLowerCase())) continue;
      out[key] = sanitizePrivate(child, depth + 1);
    }
    return out;
  }
  return value;
}

function normalizeOverlayNode(raw, overlayId, expiresAt) {
  const node = cloneJson(raw);
  node.origin = "live";
  node.indexed = false;
  node.searchedLive = true;
  if (isPlainObject(node.doc)) {
    node.doc.origin = "live";
    node.doc.indexed = false;
    node.doc.searchedLive = true;
  }
  if (isPlainObject(node.provenance)) {
    node.provenance = { ...node.provenance, overlayId, expiresAt };
  } else {
    node.provenance = { basis: "declared", overlayId, expiresAt };
  }
  return node;
}

function normalizeOverlayEdge(raw, overlayId, expiresAt) {
  const edge = cloneJson(raw);
  edge.origin = "live";
  if (isPlainObject(edge.provenance)) {
    edge.provenance = { ...edge.provenance, overlayId, expiresAt };
  } else {
    edge.provenance = { basis: "declared", overlayId, expiresAt };
  }
  return edge;
}

function stub(value) {
  if (isPlainObject(value)) return { nodeId: value.nodeId, kind: value.kind, label: value.label };
  return { nodeId: value };
}

function neighborFromEdge(edge) {
  const from = stub(edge.from);
  const to = stub(edge.to);
  const out = {
    type: edge.type,
    relation: edge.relation ?? null,
    from: { nodeId: from.nodeId },
    to: { nodeId: to.nodeId },
    edgeId: edge.edgeId ?? null,
  };
  if (edge.type === "maps_to") {
    const quote = edge.evidence && typeof edge.evidence.quote === "string"
      ? edge.evidence.quote
      : edge.provenance && edge.provenance.evidence && typeof edge.provenance.evidence.quote === "string"
        ? edge.provenance.evidence.quote
        : null;
    out.evidence = { quote };
  }
  return out;
}

function deriveOverlayDoc(node, overlayEdges) {
  const base = isPlainObject(node.doc) ? cloneJson(node.doc) : {};
  const attributes = isPlainObject(node.attributes) ? node.attributes : {};
  const record = isPlainObject(attributes.record) ? attributes.record : null;
  const distribution = isPlainObject(attributes.distribution) ? attributes.distribution : null;
  const conceptIds = Array.isArray(base.conceptIds) ? [...base.conceptIds] : [];
  if (conceptIds.length === 0 && isPlainObject(node.mappings)) {
    const byType = isPlainObject(node.mappings.byType) ? node.mappings.byType : node.mappings;
    for (const entries of Object.values(byType)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!isPlainObject(entry) || !["same", "related"].includes(entry.relation)) continue;
        const id =
          entry.conceptId || (isPlainObject(entry.concept) ? entry.concept.conceptId : null);
        if (typeof id === "string" && !conceptIds.includes(id)) conceptIds.push(id);
      }
    }
  }
  let text = typeof base.text === "string" ? base.text : "";
  if (!text) {
    const parts = [node.label];
    if (record) parts.push(record.title, record.description, ...(record.keywords || []));
    if (distribution) parts.push(distribution.title, distribution.description);
    text = parts.filter((part) => typeof part === "string" && part.length > 0).join(" ");
  }
  const doc = {
    ...base,
    nodeId: node.nodeId,
    kind: node.kind,
    label: node.label,
    labelLang: node.labelLang ?? null,
    text,
    conceptIds,
    source: node.source ?? (record && record.source) ?? (distribution && distribution.source) ?? base.source ?? null,
    origin: "live",
    indexed: false,
    searchedLive: true,
  };
  if (distribution && typeof distribution.format === "string") doc.format = distribution.format;
  if (!Array.isArray(doc.neighbors)) {
    const incident = overlayEdges.filter((edge) => isIncident(node.nodeId, edge));
    const ordered = incident
      .slice()
      .sort((a, b) => String(a.edgeId || "").localeCompare(String(b.edgeId || "")));
    doc.neighbors = ordered.slice(0, LIMITS.graphNeighbors).map(neighborFromEdge);
    doc.neighborCount = incident.length;
  } else if (!Number.isInteger(doc.neighborCount)) {
    doc.neighborCount = overlayEdges.filter((edge) => isIncident(node.nodeId, edge)).length;
  }
  return doc;
}

/**
 * Create a snapshot store bound to the Worker env/context. Optional third
 * options include origin, now, cache and requestScoped. Only enable the last
 * option for a store created for one incoming request, never at isolate scope.
 */
export function createSnapshotStore(env, ctx = {}, options = {}) {
  const origin = resolveOrigin(env, ctx, options);
  const now = resolveClock(ctx, options);
  const stateBySnapshot = new WeakMap();
  const stateByHandle = new Map();
  // Each Worker request gets a new service and store. Pin both manifest reads
  // for that request, including concurrent detail lookups, not across requests.
  const scoped = options.requestScoped === true;
  let baseRead;
  let directoryRead;
  function readBase() {
    if (!scoped) return loadCurrentManifest();
    return baseRead ??= loadCurrentManifest();
  }

  function attachState(snapshot, state) {
    stateBySnapshot.set(snapshot, state);
    stateByHandle.set(snapshot.handle, state);
    if (stateByHandle.size > 32) {
      const first = stateByHandle.keys().next().value;
      if (first !== undefined) stateByHandle.delete(first);
    }
    return snapshot;
  }

  function makeAssetUrl(path) {
    if (!path.startsWith("/")) throw new Error("asset path must be absolute");
    return new URL(path, origin);
  }

  async function fetchAsset(assetPath) {
    if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== "function") {
      return { ok: false, reason: "assets-unavailable" };
    }
    let response;
    try {
      response = await env.ASSETS.fetch(new Request(makeAssetUrl(assetPath).href, { method: "GET" }));
    } catch {
      return { ok: false, reason: "fetch-failed" };
    }
    if (!response || !response.ok) return { ok: false, reason: "missing", status: response ? response.status : 0 };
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

  async function loadCurrentManifest() {
    const fetched = await fetchAsset(`/index/${INDEX_PATH_VERSION}/manifest.json`);
    if (!fetched.ok) {
      if (fetched.reason === "missing") {
        throw snapshotExpired("The published index snapshot is unavailable. Retry search_nodes.");
      }
      throw integrityError("The published index manifest could not be loaded.");
    }
    const decoded = await decodeJson(fetched.buffer);
    if (!decoded.ok) throw integrityError("The published index manifest is not valid JSON.");
    const manifest = validateManifest(decoded.value);
    const digest = await sha256HexBytes(fetched.buffer);
    const snapshotId = `idx-${manifest.indexVersion}-${digest.slice(0, 16)}`;
    return {
      manifest,
      snapshotId,
      indexVersion: manifest.indexVersion,
      generatedAt: manifest.generatedAt,
      ontologyVersion: manifest.ontology.version,
    };
  }

  function makeSnapshotObject(handle, base, overlayMeta) {
    return {
      handle,
      snapshotId: base.snapshotId,
      indexVersion: base.indexVersion,
      generatedAt: base.generatedAt,
      ontologyVersion: base.ontologyVersion,
      immutableIndexed: true,
      overlay: overlayMeta || null,
    };
  }

  function parseHandle(handle) {
    if (typeof handle !== "string" || !SNAPSHOT_HANDLE_RE.test(handle)) {
      throw invalidHandle("The snapshot handle is malformed.");
    }
    const match = SNAPSHOT_HANDLE_RE.exec(handle);
    return { snapshotId: match[1], overlayId: match[2] || null };
  }

  async function readOverlayFromCache(snapshotId, overlayId) {
    const cache = resolveCache(ctx, options);
    if (!cache) throw snapshotExpired("The session overlay cache is unavailable. Retry search_nodes.");
    const key = overlayKey(snapshotId, overlayId);
    let response = null;
    try {
      const request = new Request(key, { method: "GET" });
      if (typeof cache.match === "function") response = await cache.match(request);
      else if (typeof cache.get === "function") response = await cache.get(request);
    } catch {
      throw snapshotExpired("The session overlay cache is unavailable. Retry search_nodes.");
    }
    if (!response) throw snapshotExpired("The referenced session overlay is missing. Retry search_nodes.");
    let data;
    try {
      const text = await response.text();
      data = JSON.parse(text);
    } catch {
      throw snapshotExpired("The referenced session overlay is corrupt. Retry search_nodes.");
    }
    validateOverlayData(data, snapshotId, overlayId);
    const expires = Date.parse(data.expiresAt);
    if (!(expires > now())) {
      throw snapshotExpired("The referenced session overlay has expired. Retry search_nodes.");
    }
    const expected = await overlayChecksum(overlayPayload(data));
    if (data.checksum !== expected) {
      throw snapshotExpired("The referenced session overlay failed its integrity check. Retry search_nodes.");
    }
    const encoded = ENCODER.encode(JSON.stringify(data)).byteLength;
    if (encoded > LIMITS.overlayBytes) {
      throw snapshotExpired("The referenced session overlay exceeds the bounded size.");
    }
    return data;
  }

  async function current(handle) {
    const requested = handle === undefined || handle === null ? null : typeof handle === "object" ? handle.handle : handle;
    const parsed = requested === null || requested === undefined ? null : parseHandle(requested);
    const base = await readBase();
    if (parsed === null) {
      const snapshot = makeSnapshotObject(`s1.${base.snapshotId}`, base, null);
      return attachState(snapshot, { ...base, handle: snapshot.handle, overlay: null, nodeManifest: null });
    }
    if (parsed.snapshotId !== base.snapshotId) {
      throw snapshotExpired("The referenced snapshot is no longer current. Retry search_nodes.");
    }
    if (!parsed.overlayId) {
      const snapshot = makeSnapshotObject(`s1.${base.snapshotId}`, base, null);
      return attachState(snapshot, { ...base, handle: snapshot.handle, overlay: null, nodeManifest: null });
    }
    const cached = scoped && stateByHandle.get(requested);
    const overlay = cached ? await ensureOverlay(cached) : await readOverlayFromCache(parsed.snapshotId, parsed.overlayId);
    const snapshot = makeSnapshotObject(
      `s1.${parsed.snapshotId}.${parsed.overlayId}`,
      base,
      {
        id: parsed.overlayId,
        expiresAt: overlay.expiresAt,
        nodeCount: overlay.nodes.length,
        edgeCount: overlay.edges.length,
      }
    );
    return attachState(snapshot, {
      ...base,
      handle: snapshot.handle,
      overlay,
      overlayId: parsed.overlayId,
      overlayHandle: snapshot.handle,
      nodeManifest: null,
    });
  }

  async function resolveState(snapshotOrHandle) {
    if (snapshotOrHandle && typeof snapshotOrHandle === "object") {
      const state = stateBySnapshot.get(snapshotOrHandle) || stateByHandle.get(snapshotOrHandle.handle);
      if (state) return state;
      const snap = await current(snapshotOrHandle.handle);
      const fresh = stateBySnapshot.get(snap);
      if (!fresh) throw invalidHandle("The snapshot handle is not known.");
      return fresh;
    }
    if (typeof snapshotOrHandle === "string") {
      const snap = await current(snapshotOrHandle);
      const fresh = stateBySnapshot.get(snap);
      if (!fresh) throw invalidHandle("The snapshot handle is not known.");
      return fresh;
    }
    throw invalidHandle("The snapshot handle is missing.");
  }

  async function ensureOverlay(state, force = false) {
    if (!state.overlayId) return null;
    if ((!force || scoped) && state.overlay && state.overlayHandle === state.handle) {
      if (!(Date.parse(state.overlay.expiresAt) > now())) throw snapshotExpired("The session overlay has expired. Retry search_nodes.");
      return state.overlay;
    }
    const overlay = await readOverlayFromCache(state.snapshotId, state.overlayId);
    state.overlay = overlay;
    state.overlayHandle = state.handle;
    return overlay;
  }

  function assetBaseDir(state) {
    return `/index/${state.indexVersion}/snapshots/${state.snapshotId}/`;
  }

  async function loadNodeManifest(state) {
    if (state.nodeManifest) return state.nodeManifest;
    if (!scoped) return readNodeManifest(state);
    directoryRead ??= readNodeManifest(state);
    state.nodeManifest = await directoryRead;
    return state.nodeManifest;
  }

  async function readNodeManifest(state) {
    const path = `${assetBaseDir(state)}node-manifest.json`;
    const fetched = await fetchAsset(path);
    if (!fetched.ok) {
      if (fetched.reason === "missing") {
        throw snapshotExpired("The referenced snapshot is unavailable. Retry search_nodes.");
      }
      throw integrityError("The node snapshot manifest could not be loaded.");
    }
    const decoded = await decodeJson(fetched.buffer);
    if (!decoded.ok) throw integrityError("The node snapshot manifest is not valid JSON.");
    const nodeManifest = validateNodeManifest(decoded.value, state.snapshotId);
    if (
      state.manifest &&
      state.manifest.nodeSnapshot &&
      nodeManifest.nodeCount !== undefined &&
      nodeManifest.nodeCount !== state.manifest.nodeSnapshot.nodeCount
    ) {
      throw integrityError("The node snapshot node count does not match the manifest.");
    }
    if (
      state.manifest &&
      state.manifest.nodeSnapshot &&
      nodeManifest.edgeCount !== undefined &&
      nodeManifest.edgeCount !== state.manifest.nodeSnapshot.edgeCount
    ) {
      throw integrityError("The node snapshot edge count does not match the manifest.");
    }
    state.nodeManifest = nodeManifest;
    return nodeManifest;
  }

  async function readSnapshotFile(state, relPath, kind) {
    const nm = await loadNodeManifest(state);
    if (!safeRelativePath(relPath)) throw integrityError("The snapshot file path is unsafe.");
    const meta = nm.files[relPath];
    if (!meta) throw integrityError("The snapshot file is not listed in the node manifest.");
    const assetPath = `${assetBaseDir(state)}${relPath}`;
    const cacheKey = `${origin}|${assetPath}|${meta.sha256}`;
    const cached = cacheLookup(cacheKey);
    if (cached !== null) return cached;

    const fetched = await fetchAsset(assetPath);
    if (!fetched.ok) {
      if (fetched.reason === "missing") {
        throw snapshotExpired("A referenced snapshot file is unavailable. Retry search_nodes.");
      }
      throw integrityError("A referenced snapshot file could not be loaded.");
    }
    if (fetched.bytes !== meta.bytes) {
      throw integrityError("A referenced snapshot file failed size validation.");
    }
    const digest = await sha256HexBytes(fetched.buffer);
    if (digest !== meta.sha256) {
      throw integrityError("A referenced snapshot file failed integrity validation.");
    }
    const decoded = await decodeJson(fetched.buffer);
    if (!decoded.ok) throw integrityError("A referenced snapshot file is not valid JSON.");
    const value = decoded.value;
    if (kind === "docs" && (!isPlainObject(value) || !Array.isArray(value.docs))) {
      throw integrityError("A snapshot docs file has an invalid shape.");
    }
    if (kind === "nodes" && (!isPlainObject(value) || !Array.isArray(value.nodes))) {
      throw integrityError("A snapshot nodes file has an invalid shape.");
    }
    if (kind === "edges" && (!isPlainObject(value) || !Array.isArray(value.edges))) {
      throw integrityError("A snapshot edges file has an invalid shape.");
    }
    cacheStore(cacheKey, value, fetched.bytes);
    return value;
  }

  async function docs(snapshot) {
    const state = await resolveState(snapshot);
    const nm = await loadNodeManifest(state);
    const docsPaths = Array.isArray(nm.docs) ? nm.docs : [];
    const docsCacheKey = `${origin}|${state.snapshotId}|${state.indexVersion}|${docsPaths
      .map((path) => `${path}:${nm.files[path]?.sha256 ?? ""}`)
      .join(",")}`;
    let baseDocs = baseDocsCache.get(docsCacheKey);
    if (!baseDocs) {
      const docsMap = new Map();
      let totalBytes = 0;
      for (const path of docsPaths) {
        const meta = nm.files[path];
        if (!meta) throw integrityError("The docs list references an unlisted file.");
        totalBytes += meta.bytes;
        if (meta.bytes > LIMITS.shardBytes || totalBytes > MAX_DOCS_FILES * LIMITS.shardBytes) {
          throw integrityError("The snapshot docs files exceed the bounded size.");
        }
        const file = await readSnapshotFile(state, path, "docs");
        for (const doc of file.docs) {
          if (!isPlainObject(doc) || typeof doc.nodeId !== "string") continue;
          if (docsMap.has(doc.nodeId)) continue;
          docsMap.set(doc.nodeId, {
            ...doc,
            origin: doc.origin ?? "index",
            indexed: doc.indexed ?? true,
            searchedLive: doc.searchedLive ?? false,
          });
        }
      }
      baseDocs = [...docsMap.values()];
      baseDocsCache.set(docsCacheKey, baseDocs);
      while (baseDocsCache.size > MAX_BASE_DOCS_ENTRIES) {
        const oldest = baseDocsCache.keys().next().value;
        if (oldest === undefined) break;
        baseDocsCache.delete(oldest);
      }
    }
    const mergedMap = new Map();
    for (const doc of baseDocs) mergedMap.set(doc.nodeId, doc);
    const overlay = await ensureOverlay(state, true);
    if (overlay) {
      const seenOverlay = new Set();
      for (const node of overlay.nodes) {
        if (!isPlainObject(node) || typeof node.nodeId !== "string") continue;
        if (mergedMap.has(node.nodeId) || seenOverlay.has(node.nodeId)) continue;
        seenOverlay.add(node.nodeId);
        mergedMap.set(node.nodeId, deriveOverlayDoc(node, overlay.edges));
      }
    }
    return [...mergedMap.values()];
  }

  async function detail(snapshot, nodeId) {
    const state = await resolveState(snapshot);
    const nm = await loadNodeManifest(state);
    const overlay = await ensureOverlay(state, true);
    let node = null;
    const edgesById = new Map();

    const entry = nm.directory[nodeId];
    if (entry) {
      const nodeFile = await readSnapshotFile(state, entry.node, "nodes");
      const found = nodeFile.nodes.find((candidate) => candidate && candidate.nodeId === nodeId);
      if (!found) throw integrityError("The snapshot directory references a missing node.");
      node = found;
      for (const edgePath of entry.edges) {
        const edgeFile = await readSnapshotFile(state, edgePath, "edges");
        for (const edge of edgeFile.edges) {
          if (!edge || typeof edge !== "object") continue;
          if (!isIncident(nodeId, edge)) continue;
          const key = edgeDedupeKey(edge);
          if (edgesById.has(key)) continue;
          const copy = cloneJson(edge);
          if (!copy.origin) copy.origin = "index";
          edgesById.set(key, copy);
        }
      }
    }

    if (overlay) {
      if (!node) {
        const overlayNode = overlay.nodes.find((candidate) => candidate && candidate.nodeId === nodeId);
        if (overlayNode) node = overlayNode;
      }
      for (const edge of overlay.edges) {
        if (!edge || typeof edge !== "object") continue;
        if (!isIncident(nodeId, edge)) continue;
        const key = edgeDedupeKey(edge);
        if (edgesById.has(key)) continue;
        const copy = cloneJson(edge);
        copy.origin = copy.origin || "live";
        edgesById.set(key, copy);
      }
    }

    if (!node) return null;
    const outgoingNode = cloneJson(node);
    delete outgoingNode.doc;
    return { node: outgoingNode, edges: [...edgesById.values()] };
  }

  async function existingNodeIds(snapshot, nodeIds = []) {
    const state = await resolveState(snapshot);
    const nm = await loadNodeManifest(state);
    const known = new Set(Object.keys(nm.directory || {}));
    const overlay = await ensureOverlay(state, false);
    if (overlay) {
      for (const node of overlay.nodes) {
        if (node && typeof node.nodeId === "string") known.add(node.nodeId);
      }
    }
    return nodeIds.filter((id) => known.has(id));
  }

  async function hasNode(snapshot, nodeId) {
    const ids = await existingNodeIds(snapshot, [nodeId]);
    return ids.length === 1;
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
    if (typeof source.harvestedAt === "string") {
      const days = Number.isFinite(source.stalenessDays) ? source.stalenessDays : 7;
      const harvested = Date.parse(source.harvestedAt);
      if (Number.isFinite(harvested) && now() - harvested > days * 86400000) codes.add("stale");
    }
    return [...codes];
  }

  function coverageForManifest(manifest) {
    if (!manifest || !Array.isArray(manifest.sources)) return [];
    return manifest.sources
      .filter((source) => isPlainObject(source) && typeof source.source === "string")
      .map((source) => ({
        source: source.source,
        indexStatus: source.status || "missing",
        exhaustive: source.exhaustive === true,
        sampled: Number.isFinite(source.sampled) ? source.sampled : null,
        catalogTotal: Number.isFinite(source.catalogTotal) ? source.catalogTotal : null,
        gaps: sourceGapCodes(source),
      }));
  }

  async function coverage(snapshot) {
    const state = await resolveState(snapshot);
    return coverageForManifest(state.manifest);
  }

  async function publish(snapshot, payload = {}) {
    try {
      if (!snapshot || typeof snapshot !== "object" || typeof snapshot.handle !== "string") return null;
      if (!payload || typeof payload !== "object") return null;
      if (!Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) return null;

      // Confirm the base snapshot is still current before writing an overlay.
      const base = await loadCurrentManifest();
      const parsed = parseHandle(snapshot.handle);
      if (parsed.snapshotId !== base.snapshotId) return null;

      const nodesDeduped = [];
      const nodeSeen = new Set();
      for (const rawNode of payload.nodes) {
        if (!isPlainObject(rawNode) || typeof rawNode.nodeId !== "string") continue;
        if (nodeSeen.has(rawNode.nodeId)) continue;
        nodeSeen.add(rawNode.nodeId);
        nodesDeduped.push(rawNode);
      }
      if (nodesDeduped.length > LIMITS.overlayNodes) return null;

      const edgesDeduped = [];
      const edgeSeen = new Set();
      for (const rawEdge of payload.edges) {
        if (!isPlainObject(rawEdge)) continue;
        const key = edgeDedupeKey(rawEdge);
        if (edgeSeen.has(key)) continue;
        edgeSeen.add(key);
        edgesDeduped.push(rawEdge);
      }
      if (edgesDeduped.length > LIMITS.overlayEdges) return null;

      const nowMs = now();
      const expiresMs = nowMs + LIMITS.overlaySeconds * 1000;
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(expiresMs).toISOString();
      const overlayId = randomOverlayId();

      const nodes = nodesDeduped.map((node) =>
        sanitizePrivate(normalizeOverlayNode(node, overlayId, expiresAt))
      );
      const edges = edgesDeduped.map((edge) =>
        sanitizePrivate(normalizeOverlayEdge(edge, overlayId, expiresAt))
      );
      if (containsRowKeys(nodes) || containsRowKeys(edges)) return null;

      const sourceOutcomes = sanitizePrivate(Array.isArray(payload.sourceOutcomes) ? payload.sourceOutcomes : []);
      const caps = sanitizePrivate(payload.caps === undefined ? null : payload.caps);
      if (containsRowKeys(sourceOutcomes)) return null;

      const body = {
        v: 1,
        snapshotId: base.snapshotId,
        overlayId,
        createdAt,
        expiresAt,
        nodes,
        edges,
        sourceOutcomes,
        caps,
      };
      const checksum = await overlayChecksum(body);
      const stored = { ...body, checksum };
      const text = JSON.stringify(stored);
      if (ENCODER.encode(text).byteLength > LIMITS.overlayBytes) return null;

      const cache = resolveCache(ctx, options);
      if (!cache || typeof cache.put !== "function") return null;
      try {
        const request = new Request(overlayKey(base.snapshotId, overlayId), { method: "GET" });
        const response = new Response(text, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${LIMITS.overlaySeconds}`,
          },
        });
        await cache.put(request, response);
      } catch {
        return null;
      }

      const snapshotObj = makeSnapshotObject(
        `s1.${base.snapshotId}.${overlayId}`,
        base,
        {
          id: overlayId,
          expiresAt,
          nodeCount: nodes.length,
          edgeCount: edges.length,
        }
      );
      attachState(snapshotObj, {
        ...base,
        handle: snapshotObj.handle,
        overlay: stored,
        overlayId,
        overlayHandle: snapshotObj.handle,
        nodeManifest: null,
      });
      return snapshotObj;
    } catch {
      return null;
    }
  }

  return {
    current,
    docs,
    detail,
    publish,
    // Additional helpers used by get_node assembly and diagnostics.
    existingNodeIds,
    hasNode,
    coverage,
  };
}

export { snapshotExpired as snapshotExpiredProblem };
