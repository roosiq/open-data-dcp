// Hybrid node-tool service: indexed snapshot search + bounded live metadata
// fallback with session overlay publication, plus get_node delegation.
// Sibling modules are loaded lazily so tests can inject pure local fixtures.
// No publisher rows, raw query text, or client URLs are used or returned.

import { Problem } from "../lib.js";
import { LIMITS } from "../questions/limits.js";
import { ontology as defaultOntology, resolveConcepts as defaultResolveConcepts } from "../questions/ontology.js";
import { SOURCE_IDS } from "../questions/catalogs.js";
import {
  DEFAULT_SEARCH_LIMIT,
  rankHybridSearch,
  collectNeighborEdges,
  queryFingerprint,
  decodeSearchCursor,
  encodeSearchCursor,
  liveNodeToDoc,
  liveGraphForOverlay,
  boundOverlayGraph,
} from "./search.js";
import { reconcileLiveGraph } from "./reconcile.js";

const SNAPSHOT_HANDLE_RE = /^s1\.[a-z0-9-]{1,64}(\.[A-Za-z0-9_-]{22,64})?$/;
const PORTAL_SOURCES = Object.freeze(["data.gov", "data.europa.eu", "open.canada.ca"]);
const LIVE_STATUSES = new Set(["not-attempted", "ok", "failed", "skipped"]);
const INDEX_STATUSES = new Set(["complete", "partial", "failed", "skipped", "missing"]);

function snapshotExpired() {
  return new Problem(
    409,
    "snapshot-expired",
    "Snapshot expired",
    "The referenced snapshot or session overlay is no longer available. Retry search_nodes.",
    { retrySearch: { tool: "search_nodes", reason: "snapshot-expired" } }
  );
}

function invalidHandle(detail = "The snapshot handle is malformed or unavailable.") {
  return new Problem(400, "invalid-handle", "Invalid handle", detail);
}

function isModuleNotFound(error) {
  return (
    error &&
    (error.code === "ERR_MODULE_NOT_FOUND" ||
      error.code === "MODULE_NOT_FOUND" ||
      /Cannot find module|ERR_MODULE_NOT_FOUND/.test(String(error.message || "")))
  );
}

function asStringGap(value) {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object") {
    if (typeof value.code === "string" && value.code) return value.code;
    if (typeof value.reason === "string" && value.reason) return value.reason;
    if (typeof value.gap === "string" && value.gap) return value.gap;
  }
  return null;
}

function normalizeGapStrings(value) {
  const out = [];
  const add = (item) => {
    if (Array.isArray(item)) {
      for (const entry of item) add(entry);
      return;
    }
    const gap = asStringGap(item);
    if (gap && !out.includes(gap)) out.push(gap);
  };
  add(value);
  return out;
}

function normalizeSnapshotRef(snapshot, ontology) {
  const snapshotId =
    typeof snapshot?.snapshotId === "string" && snapshot.snapshotId
      ? snapshot.snapshotId
      : typeof snapshot?.handle === "string"
        ? snapshot.handle.replace(/^s1\./, "").split(".")[0]
        : "";
  let overlay = null;
  if (snapshot?.overlay && typeof snapshot.overlay === "object") {
    const id =
      snapshot.overlay.id ??
      snapshot.overlay.overlayId ??
      snapshot.overlayId ??
      null;
    if (typeof id === "string" && id) {
      overlay = {
        id,
        expiresAt:
          typeof snapshot.overlay.expiresAt === "string"
            ? snapshot.overlay.expiresAt
            : typeof snapshot.expiresAt === "string"
              ? snapshot.expiresAt
              : "",
        nodeCount: Number.isInteger(snapshot.overlay.nodeCount)
          ? snapshot.overlay.nodeCount
          : Array.isArray(snapshot.overlay.nodes)
            ? snapshot.overlay.nodes.length
            : 0,
        edgeCount: Number.isInteger(snapshot.overlay.edgeCount)
          ? snapshot.overlay.edgeCount
          : Array.isArray(snapshot.overlay.edges)
            ? snapshot.overlay.edges.length
            : 0,
      };
    }
  }
  const handle = overlay ? `s1.${snapshotId}.${overlay.id}` : `s1.${snapshotId}`;
  const indexVersion =
    typeof snapshot?.indexVersion === "string" && snapshot.indexVersion
      ? snapshot.indexVersion
      : "v1";
  const generatedAt =
    typeof snapshot?.generatedAt === "string" && snapshot.generatedAt
      ? snapshot.generatedAt
      : typeof snapshot?.harvestedAt === "string" && snapshot.harvestedAt
        ? snapshot.harvestedAt
        : typeof snapshot?.manifest?.generatedAt === "string" && snapshot.manifest.generatedAt
          ? snapshot.manifest.generatedAt
          : "1970-01-01T00:00:00Z";
  const ontologyVersion =
    typeof snapshot?.ontologyVersion === "string" && snapshot.ontologyVersion
      ? snapshot.ontologyVersion
      : typeof snapshot?.ontology?.version === "string" && snapshot.ontology.version
        ? snapshot.ontology.version
        : ontology?.version || "1.0.0";
  return {
    handle,
    snapshotId,
    indexVersion,
    generatedAt,
    ontologyVersion,
    immutableIndexed: true,
    overlay,
  };
}

function coverageSourceList(snapshot, options, coverageOverride) {
  const candidates = [
    options?.sources,
    coverageOverride,
    snapshot?.sources,
    snapshot?.sourceCoverage,
    snapshot?.manifest?.sources,
    snapshot?.coverage?.sources,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const entries = Object.entries(candidate).map(([key, value]) =>
        value && typeof value === "object" ? { source: key, ...value } : { source: key, status: value }
      );
      if (entries.length > 0) return entries;
    }
  }
  return null;
}

function normalizeSourceEntryBase(source, entry, snapshot, docs) {
  const raw = entry && typeof entry === "object" ? entry : {};
  const hasDocs = docs.some((doc) => doc && doc.source === source);
  const statusRaw = raw.indexStatus ?? raw.status;
  let indexStatus = INDEX_STATUSES.has(statusRaw)
    ? statusRaw
    : raw
      ? hasDocs
        ? "partial"
        : "complete"
      : hasDocs
        ? "partial"
        : "missing";
  if (!raw || Object.keys(raw).length === 0) indexStatus = hasDocs ? "partial" : "missing";

  const sampledRaw = raw.sampled ?? raw.records;
  const sampled = Number.isFinite(sampledRaw) ? sampledRaw : 0;
  const catalogTotal = Number.isFinite(raw.catalogTotal) ? raw.catalogTotal : null;
  const exhaustive =
    typeof raw.exhaustive === "boolean"
      ? raw.exhaustive
      : indexStatus === "complete" && catalogTotal !== null && sampled >= catalogTotal;
  let gaps = normalizeGapStrings(raw.gaps);
  if (indexStatus === "missing" && !gaps.includes("index-gap")) gaps = [...gaps, "index-gap"];
  if (
    gaps.length === 0 &&
    catalogTotal !== null &&
    sampled < catalogTotal &&
    !exhaustive &&
    !gaps.includes("sample-shortfall")
  ) {
    gaps = [...gaps, "sample-shortfall"];
  }
  // Presence of a failed/skipped harvest report is not evidence of indexing.
  const indexed = (indexStatus === "complete" || indexStatus === "partial") &&
    (typeof raw.indexed === "boolean" ? raw.indexed : (sampled > 0 || hasDocs || indexStatus === "complete"));
  const harvestedAt =
    typeof raw.harvestedAt === "string"
      ? raw.harvestedAt
      : typeof snapshot?.generatedAt === "string"
        ? snapshot.generatedAt
        : typeof snapshot?.harvestedAt === "string"
          ? snapshot.harvestedAt
          : null;
  return {
    source,
    indexed,
    searchedLive: false,
    indexStatus,
    exhaustive: Boolean(exhaustive),
    sampled,
    catalogTotal,
    harvestedAt,
    hits: 0,
    gaps,
    live: { status: "not-attempted", hits: 0, added: 0, reason: null },
    _raw: raw,
  };
}

function normalizeLiveOutcomeEntries(rawSources) {
  const map = new Map();
  const push = (source, entry) => {
    if (typeof source !== "string" || !source || !entry || typeof entry !== "object") return;
    const nested = entry.live && typeof entry.live === "object" ? entry.live : {};
    const statusRaw = nested.status ?? entry.liveStatus ?? entry.status;
    let status = LIVE_STATUSES.has(statusRaw) ? statusRaw : null;
    if (!status) {
      if (entry.skipped === true) status = "skipped";
      else if (entry.error || entry.failed === true) status = "failed";
      else if (entry.attempted === false) status = "not-attempted";
      else status = "ok";
    }
    const hitsRaw = nested.hits ?? entry.hits ?? entry.recordCount;
    const addedRaw = nested.added ?? entry.added;
    const duplicatesRaw = nested.duplicates ?? entry.duplicates;
    const reasonRaw = nested.reason ?? entry.reason ?? (entry.error && (entry.error.code || entry.error.reason));
    const live = {
      status,
      hits: Number.isFinite(hitsRaw) ? hitsRaw : 0,
      added: Number.isFinite(addedRaw) ? addedRaw : 0,
      duplicates: Number.isFinite(duplicatesRaw) ? duplicatesRaw : 0,
      reason: typeof reasonRaw === "string" && reasonRaw ? reasonRaw : null,
    };
    const existing = map.get(source);
    if (existing) {
      existing.live = live;
      existing.raw = { ...existing.raw, ...entry };
      if (entry.searchedLive !== undefined) existing.searchedLive = Boolean(entry.searchedLive);
    } else {
      map.set(source, {
        live,
        raw: entry,
        searchedLive: entry.searchedLive !== undefined ? Boolean(entry.searchedLive) : undefined,
      });
    }
  };
  if (Array.isArray(rawSources)) {
    for (const entry of rawSources) {
      if (!entry || typeof entry !== "object") continue;
      push(entry.source ?? entry.id ?? entry.name, entry);
    }
  } else if (rawSources && typeof rawSources === "object") {
    for (const [source, entry] of Object.entries(rawSources)) {
      if (entry && typeof entry === "object") push(source, entry);
    }
  }
  return map;
}

function attemptedLive(live) {
  return live.status === "ok" || live.status === "failed";
}

function buildSources({
  snapshot,
  docs,
  options,
  coverage: coverageOverride,
  liveMap,
  liveAttempted,
  overlayUnavailable,
  addedBySource,
  truncatedBySource,
  hitsBySource,
}) {
  const coverage = coverageSourceList(snapshot, options, coverageOverride);
  const names = [];
  const seen = new Set();
  const addName = (name) => {
    if (typeof name !== "string" || !name || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  for (const id of SOURCE_IDS) addName(id);
  if (coverage) {
    for (const entry of coverage) {
      addName(entry?.source ?? entry?.id ?? entry?.name);
    }
  } else {
    for (const doc of docs) {
      if (doc && typeof doc.source === "string" && doc.source !== "ontology") addName(doc.source);
    }
  }
  for (const name of liveMap.keys()) addName(name);
  const bySourceRaw = new Map();
  for (const entry of coverage || []) {
    const source = entry?.source ?? entry?.id ?? entry?.name;
    if (typeof source === "string" && source && !bySourceRaw.has(source)) bySourceRaw.set(source, entry);
  }
  const out = [];
  for (const source of names) {
    const rawEntry = bySourceRaw.get(source);
    const liveEntry = liveMap.get(source);
    const baseEntry = rawEntry || liveEntry?.raw;
    const normalized = normalizeSourceEntryBase(source, baseEntry, snapshot, docs);
    const rawLive = normalized._raw?.live;
    let live = normalized.live;
    if (rawEntry?.live && typeof rawEntry.live === "object") {
      const rawStatus = rawEntry.live.status;
      live = {
        status: LIVE_STATUSES.has(rawStatus) ? rawStatus : "not-attempted",
        hits: Number.isFinite(rawEntry.live.hits) ? rawEntry.live.hits : 0,
        added: Number.isFinite(rawEntry.live.added) ? rawEntry.live.added : 0,
        duplicates: Number.isFinite(rawEntry.live.duplicates) ? rawEntry.live.duplicates : 0,
        reason: typeof rawEntry.live.reason === "string" ? rawEntry.live.reason : null,
      };
    } else if (rawLive && typeof rawLive === "object") {
      const rawStatus = rawLive.status;
      live = {
        status: LIVE_STATUSES.has(rawStatus) ? rawStatus : "not-attempted",
        hits: Number.isFinite(rawLive.hits) ? rawLive.hits : 0,
        added: Number.isFinite(rawLive.added) ? rawLive.added : 0,
        duplicates: Number.isFinite(rawLive.duplicates) ? rawLive.duplicates : 0,
        reason: typeof rawLive.reason === "string" ? rawLive.reason : null,
      };
    } else if (normalized._raw?.liveSearch?.available === false) {
      live = {
        status: "skipped",
        hits: 0,
        added: 0,
        duplicates: 0,
        reason:
          typeof normalized._raw.liveSearch.reason === "string"
            ? normalized._raw.liveSearch.reason
            : null,
      };
    }
    if (liveEntry) {
      live = {
        status: liveEntry.live.status,
        hits: liveEntry.live.hits,
        added: liveEntry.live.added,
        duplicates: liveEntry.live.duplicates ?? 0,
        reason: liveEntry.live.reason,
      };
      if (live.added === 0 && addedBySource.has(source)) {
        live.added = addedBySource.get(source);
      }
    }
    if (truncatedBySource && truncatedBySource.has(source)) {
      const info = truncatedBySource.get(source);
      live = {
        ...live,
        added: info.retained,
        reason: live.reason || "overlay-truncated",
      };
    }
    if (liveAttempted && !liveEntry && !rawEntry && PORTAL_SOURCES.includes(source)) {
      live = { status: "not-attempted", hits: 0, added: 0, reason: null };
    }
    if (overlayUnavailable && live.status === "ok") {
      live = { ...live, added: 0, reason: live.reason || "overlay-unavailable" };
    }
    const explicitSearchedLive =
      rawEntry && typeof rawEntry.searchedLive === "boolean"
        ? rawEntry.searchedLive
        : liveEntry?.searchedLive;
    const searchedLive =
      typeof explicitSearchedLive === "boolean"
        ? explicitSearchedLive || attemptedLive(live)
        : attemptedLive(live);
    const mergedLive = {
      status: live.status,
      hits: live.hits,
      added: live.added,
      duplicates: Number.isFinite(live.duplicates) ? live.duplicates : 0,
      reason: live.reason,
    };
    out.push({
      source,
      indexed: normalized.indexed,
      searchedLive,
      indexStatus: normalized.indexStatus,
      exhaustive: normalized.exhaustive,
      sampled: normalized.sampled,
      catalogTotal: normalized.catalogTotal,
      harvestedAt: normalized.harvestedAt,
      hits: hitsBySource.get(source) ?? 0,
      gaps: normalized.gaps,
      live: mergedLive,
    });
  }
  return out;
}

function snapshotIndicatesGap(snapshot, options, coverageOverride) {
  if (!snapshot) return true;
  if (snapshot.corrupt === true || snapshot.lookupMissing === true || snapshot.lookupCorrupt === true) {
    return true;
  }
  if (snapshot.indexGap === true || snapshot.stale === true) return true;
  const directGaps = normalizeGapStrings(snapshot.gaps ?? snapshot.lookupGaps ?? snapshot.coverage?.gaps);
  if (directGaps.length > 0) return true;
  const sources = coverageSourceList(snapshot, options, coverageOverride);
  if (sources) {
    for (const entry of sources) {
      if (!entry || typeof entry !== "object") continue;
      const status = entry.indexStatus ?? entry.status;
      if (status === "partial" || status === "failed" || status === "missing") return true;
      if (entry.exhaustive === false) return true;
      if (
        Number.isFinite(entry.sampled) &&
        Number.isFinite(entry.catalogTotal) &&
        entry.sampled < entry.catalogTotal
      ) {
        return true;
      }
    }
  }
  return false;
}

function isSoftGap(code) {
  return code === "sample-partial" || code === "sample-shortfall";
}

function isHardLiveGap(code) {
  if (typeof code !== "string" || !code) return false;
  if (code === "overlay-truncated" || code === "overlay-unavailable") return false;
  if (isSoftGap(code)) return false;
  return (
    /^lookup-/.test(code) ||
    /^shard-/.test(code) ||
    code === "candidate-cap" ||
    code === "shard-fetch-cap" ||
    code === "index-gap" ||
    code === "bm25-df-capped"
  );
}

function snapshotHardTrigger(snapshot, options, coverageOverride) {
  if (!snapshot) return true;
  if (
    snapshot.corrupt === true ||
    snapshot.lookupMissing === true ||
    snapshot.lookupCorrupt === true ||
    snapshot.indexGap === true ||
    snapshot.stale === true
  ) {
    return true;
  }
  const directGaps = normalizeGapStrings(
    snapshot.gaps ?? snapshot.lookupGaps ?? snapshot.coverage?.gaps
  );
  if (directGaps.some((gap) => isHardLiveGap(gap) || gap === "stale")) return true;
  const sources = coverageSourceList(snapshot, options, coverageOverride);
  if (sources) {
    for (const entry of sources) {
      if (!entry || typeof entry !== "object") continue;
      const status = entry.indexStatus ?? entry.status;
      if (status === "failed" || status === "missing") return true;
      for (const gap of normalizeGapStrings(entry.gaps ?? entry.gap)) {
        // A metadata match alone cannot establish that a distribution can answer.
        // Sampled/stale portals must be supplemented here, never by a second
        // independent catalog request in the question planner.
        if (isHardLiveGap(gap) || gap === "stale" || gap === "sample-partial" || gap === "source-drops") return true;
      }
    }
  }
  return false;
}

function hasAnswerCandidate(ranking) {
  const hits = Array.isArray(ranking?.hits) ? ranking.hits : [];
  return hits.some((hit) => {
    if (!hit || (hit.kind !== "dataset" && hit.kind !== "distribution")) return false;
    const semantic = hit.why?.branches?.semantic;
    return Boolean(
      semantic &&
        Array.isArray(semantic.matchedConceptIds) &&
        semantic.matchedConceptIds.length > 0 &&
        Number.isFinite(semantic.cosine) &&
        semantic.cosine > 0
    );
  });
}

function normalizeLiveResult(raw) {
  if (!raw || typeof raw !== "object") {
    return { records: [], sources: [], gaps: [] };
  }
  const records = Array.isArray(raw.records) ? raw.records : [];
  const rawSources = raw.sources ?? raw.searchedSources ?? [];
  const sources = Array.isArray(rawSources)
    ? rawSources
    : rawSources && typeof rawSources === "object"
      ? Object.entries(rawSources).map(([source, value]) =>
          value && typeof value === "object" ? { source, ...value } : { source, status: value }
        )
      : [];
  const gaps = normalizeGapStrings(raw.gaps);
  return { records, sources, gaps };
}

function liveFailureOutcomes() {
  return PORTAL_SOURCES.map((source) => ({
    source,
    live: { status: "failed", hits: 0, added: 0, duplicates: 0, reason: "live-search-failed" },
  }));
}

function liveOutcomePayload(liveMap) {
  return [...liveMap.entries()].map(([source, entry]) => ({
    source,
    status: entry.live.status,
    hits: entry.live.hits,
    added: entry.live.added,
    duplicates: Number.isFinite(entry.live.duplicates) ? entry.live.duplicates : 0,
    reason: entry.live.reason,
  }));
}

function applyReconciledDuplicateCounts(liveMap, duplicatesBySource) {
  if (!duplicatesBySource || duplicatesBySource.size === 0) return;
  for (const [source, entry] of liveMap.entries()) {
    const normalized = String(source).trim().toLowerCase();
    const reconciled =
      duplicatesBySource.get(normalized) ?? duplicatesBySource.get(source) ?? 0;
    if (!reconciled) continue;
    const baseAdded = Number.isFinite(entry.live.added) ? entry.live.added : 0;
    const baseDuplicates = Number.isFinite(entry.live.duplicates) ? entry.live.duplicates : 0;
    entry.live.added = Math.max(0, baseAdded - reconciled);
    entry.live.duplicates = baseDuplicates + reconciled;
  }
}

function normalizeGraphEdgesFromDocs(docs) {
  return collectNeighborEdges(docs);
}

function normalizeLiveGraphResult(built) {
  if (!built || typeof built !== "object") return { nodes: [], edges: [] };
  return {
    nodes: Array.isArray(built.nodes) ? built.nodes : [],
    edges: Array.isArray(built.edges) ? built.edges : [],
  };
}

function normalizeDocForLive(doc, liveNodeIds) {
  if (!doc || typeof doc !== "object") return doc;
  if (!liveNodeIds.has(doc.nodeId)) return doc;
  return {
    ...doc,
    origin: "live",
    indexed: false,
    searchedLive: true,
  };
}

/**
 * Create the shared node service. options allows dependency injection for
 * pure tests (store, getNode/detail, buildGraph, liveSearch, ontology,
 * resolveConcepts, sources, fetchImpl, signal, forceLive/liveFallback).
 */
export function createNodeService(env, ctx, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const ontology = opts.ontology ?? defaultOntology;
  const resolveConceptsFn = opts.resolveConcepts ?? defaultResolveConcepts;

  let storePromise = null;
  let getNodePromise = null;
  let buildGraphPromise = null;
  let liveSearchPromise = null;

  function resolveStore() {
    if (!storePromise) {
      const injected = opts.store ?? opts.snapshotStore;
      if (injected && typeof injected.current === "function") {
        storePromise = Promise.resolve(injected);
      } else if (typeof opts.storeFactory === "function") {
        storePromise = Promise.resolve(opts.storeFactory(env, ctx));
      } else if (typeof injected === "function") {
        storePromise = Promise.resolve(injected(env, ctx));
      } else {
        storePromise = import("./snapshot.js")
          .then((mod) => {
            if (typeof mod.createSnapshotStore !== "function") {
              throw new Problem(500, "internal-error", "Internal error", "The snapshot store is unavailable.");
            }
            return mod.createSnapshotStore(env, ctx, { origin: options.origin, requestScoped: true });
          })
          .catch((error) => {
            storePromise = null;
            throw error;
          });
      }
    }
    return storePromise;
  }

  function resolveGetNode() {
    if (!getNodePromise) {
      const injected = opts.getNode ?? opts.detail;
      if (typeof injected === "function") {
        getNodePromise = Promise.resolve(injected);
      } else if (injected && typeof injected.getNode === "function") {
        getNodePromise = Promise.resolve(injected.getNode);
      } else {
        getNodePromise = import("./detail.js")
          .then((mod) => {
            if (typeof mod.getNode !== "function") {
              throw new Problem(500, "internal-error", "Internal error", "The node detail handler is unavailable.");
            }
            return mod.getNode;
          })
          .catch((error) => {
            getNodePromise = null;
            throw error;
          });
      }
    }
    return getNodePromise;
  }

  function resolveBuildGraph() {
    if (!buildGraphPromise) {
      const injected = opts.buildGraph ?? opts.graphBuilder;
      if (typeof injected === "function") {
        buildGraphPromise = Promise.resolve(injected);
      } else if (injected && typeof injected.buildGraph === "function") {
        buildGraphPromise = Promise.resolve(injected.buildGraph);
      } else {
        buildGraphPromise = import("./build.js")
          .then((mod) => {
            if (typeof mod.buildGraph !== "function") {
              throw new Problem(500, "internal-error", "Internal error", "The live graph builder is unavailable.");
            }
            return mod.buildGraph;
          })
          .catch((error) => {
            buildGraphPromise = null;
            throw error;
          });
      }
    }
    return buildGraphPromise;
  }

  function resolveLiveSearch() {
    if (!liveSearchPromise) {
      const injected = opts.liveSearch ?? opts.live;
      if (injected === false || injected === null) {
        liveSearchPromise = Promise.resolve(null);
      } else if (typeof injected === "function") {
        liveSearchPromise = Promise.resolve(injected);
      } else if (injected && typeof injected.liveSearch === "function") {
        liveSearchPromise = Promise.resolve(injected.liveSearch);
      } else {
        liveSearchPromise = import("../questions/live-search.js")
          .then((mod) => (typeof mod.liveSearch === "function" ? mod.liveSearch : null))
          .catch((error) => {
            if (isModuleNotFound(error)) return null;
            liveSearchPromise = null;
            throw error;
          });
      }
    }
    return liveSearchPromise;
  }

  async function resolveSnapshotForCursor(store, handle) {
    if (typeof handle !== "string" || !SNAPSHOT_HANDLE_RE.test(handle)) {
      throw invalidHandle();
    }
    try {
      const snapshot = await store.current(handle);
      if (!snapshot) throw snapshotExpired();
      return snapshot;
    } catch (error) {
      if (error instanceof Problem) {
        if (error.code === "snapshot-expired") throw error;
        if (error.code === "invalid-handle") throw invalidHandle();
        throw error;
      }
      if (error && (error.status === 409 || error.statusCode === 409)) throw snapshotExpired();
      if (error && (error.status === 400 || error.statusCode === 400)) throw invalidHandle();
      throw snapshotExpired();
    }
  }

  async function search_nodes(args) {
    const query = typeof args?.query === "string" ? args.query : "";
    const limit = Number.isInteger(args?.limit) ? args.limit : DEFAULT_SEARCH_LIMIT;
    const filters =
      args?.filters && typeof args.filters === "object" && !Array.isArray(args.filters)
        ? args.filters
        : {};
    const { queryHash, filtersHash } = await queryFingerprint(query, filters, limit);

    const store = await resolveStore();
    const cursorPayload =
      args?.cursor !== undefined
        ? await decodeSearchCursor(args.cursor, { queryHash, filtersHash, limit })
        : null;

    let snapshot;
    if (cursorPayload) {
      snapshot = await resolveSnapshotForCursor(store, cursorPayload.sh);
      const resolvedHandle = normalizeSnapshotRef(snapshot, ontology).handle;
      if (resolvedHandle !== cursorPayload.sh) throw snapshotExpired();
    } else {
      snapshot = await store.current();
      if (!snapshot) throw snapshotExpired();
    }

    let docs = await store.docs(snapshot);
    if (!Array.isArray(docs)) docs = [];
    let coverage = null;
    if (typeof store.coverage === "function" && !opts.sources) {
      try {
        const loaded = await store.coverage(snapshot);
        if (Array.isArray(loaded) && loaded.length > 0) coverage = loaded;
      } catch {
        coverage = null;
      }
    }
    let edges = normalizeGraphEdgesFromDocs(docs);
    let ranking = rankHybridSearch({
      query,
      docs,
      edges,
      filters,
      ontology,
      resolveConcepts: resolveConceptsFn,
    });
    let gaps = [...ranking.gaps];
    let liveMap = new Map();
    let liveAttempted = false;
    let liveGaps = [];
    let overlayUnavailable = false;
    let overlayTruncated = false;
    let liveAddedBySource = new Map();
    let truncatedBySource = new Map();
    let reconciledDuplicatesBySource = new Map();

    const allowLive = !cursorPayload;
    const liveSearchFn = allowLive ? await resolveLiveSearch() : null;
    const candidatePresent = hasAnswerCandidate(ranking);
    const triggerGaps = gaps.filter((gap) => isHardLiveGap(gap) || isSoftGap(gap));
    const hardTrigger = snapshotHardTrigger(snapshot, opts, coverage) || gaps.some(isHardLiveGap);
    const softTrigger =
      !candidatePresent &&
      (docs.length === 0 ||
        triggerGaps.length > 0 ||
        snapshotIndicatesGap(snapshot, opts, coverage));
    const shouldTrigger =
      allowLive &&
      liveSearchFn &&
      (opts.liveFallback === true ||
        opts.forceLive === true ||
        (opts.liveFallback !== false &&
          (typeof opts.shouldLive === "function"
            ? Boolean(
                opts.shouldLive({
                  snapshot,
                  docs,
                  ranking,
                  gaps,
                })
              )
            : !snapshot.overlay && (hardTrigger || softTrigger || !candidatePresent))));

    if (shouldTrigger) {
      liveAttempted = true;
      let liveResult;
      try {
        const raw = await liveSearchFn({
          query,
          conceptIds: ranking.resolvedConceptIds,
          filters,
          signal: opts.signal,
          fetchImpl: opts.fetchImpl,
          providerSearch: true,
          env,
        });
        liveResult = normalizeLiveResult(raw);
      } catch {
        liveResult = { records: [], sources: liveFailureOutcomes(), gaps: [] };
      }
      liveMap = normalizeLiveOutcomeEntries(liveResult.sources);
      liveGaps = liveResult.gaps;

      if (liveResult.records.length > 0) {
        let built = null;
        try {
          const buildGraph = await resolveBuildGraph();
          const scheme = opts.liveScheme || {
            ...ontology,
            snapshotId: snapshot.snapshotId,
          };
          built = await buildGraph(liveResult.records, scheme);
        } catch {
          built = null;
        }
        const graphResult = normalizeLiveGraphResult(built);
        const indexedIds = new Set(docs.map((doc) => doc?.nodeId).filter(Boolean));
        let identityLookup = null;
        try {
          const injectedLookup = opts.identityLookup ?? opts.identityIndex;
          if (injectedLookup !== undefined && injectedLookup !== null) {
            identityLookup =
              typeof injectedLookup === "function"
                ? await injectedLookup(snapshot)
                : injectedLookup;
          } else if (typeof store.identityLookup === "function") {
            identityLookup = await store.identityLookup(snapshot);
          }
        } catch {
          identityLookup = null;
        }
        const reconciledLive = reconcileLiveGraph({
          graph: graphResult,
          indexedDocs: docs,
          indexedLookup: identityLookup,
          knownSources: [...SOURCE_IDS],
        });
        reconciledDuplicatesBySource = reconciledLive.duplicatesBySource;
        applyReconciledDuplicateCounts(liveMap, reconciledDuplicatesBySource);
        const fullOverlay = liveGraphForOverlay(reconciledLive.graph, indexedIds);
        const caps = opts.caps || {
          nodes: LIMITS.overlayNodes,
          edges: LIMITS.overlayEdges,
          bytes: LIMITS.overlayBytes,
          ttlSeconds: LIMITS.overlaySeconds,
        };
        const bounded = boundOverlayGraph(fullOverlay, indexedIds, caps);
        const overlayGraph = { nodes: bounded.nodes, edges: bounded.edges };
        if (bounded.truncated) {
          overlayTruncated = true;
          const retainedBySource = new Map();
          for (const node of overlayGraph.nodes) {
            if (!node || node.kind !== "dataset" || typeof node.source !== "string") continue;
            retainedBySource.set(node.source, (retainedBySource.get(node.source) || 0) + 1);
          }
          for (const [source, omitted] of bounded.omittedNodesBySource.entries()) {
            truncatedBySource.set(source, {
              retained: retainedBySource.get(source) || 0,
              omitted,
            });
          }
        }

        if (overlayGraph.nodes.length > 0 || overlayGraph.edges.length > 0) {
          let newSnapshot = null;
          if (typeof store.publish === "function") {
            try {
              newSnapshot = await store.publish(snapshot, {
                nodes: overlayGraph.nodes,
                edges: overlayGraph.edges,
                sourceOutcomes: liveOutcomePayload(liveMap),
                caps,
              });
            } catch {
              newSnapshot = null;
            }
          }

          if (newSnapshot) {
            snapshot = newSnapshot;
            const liveDocsFallback = overlayGraph.nodes.map(liveNodeToDoc).filter(Boolean);
            const mergedMap = new Map();
            for (const doc of docs) {
              if (doc && typeof doc.nodeId === "string") mergedMap.set(doc.nodeId, doc);
            }
            for (const doc of liveDocsFallback) {
              if (doc && typeof doc.nodeId === "string" && !mergedMap.has(doc.nodeId)) {
                mergedMap.set(doc.nodeId, doc);
              }
            }
            const allDocs = [...mergedMap.values()];
            const allEdges = collectNeighborEdges(allDocs, overlayGraph.edges);
            ranking = rankHybridSearch({
              query,
              docs: allDocs,
              edges: allEdges,
              filters,
              ontology,
              resolveConcepts: resolveConceptsFn,
            });
            gaps = [
              ...new Set([
                ...ranking.gaps,
                ...liveGaps,
                ...(overlayTruncated ? ["overlay-truncated"] : []),
              ]),
            ];
            docs = allDocs;
            const liveNodeIdSet = new Set(overlayGraph.nodes.map((node) => node.nodeId));
            for (const doc of allDocs) {
              if (!doc || !liveNodeIdSet.has(doc.nodeId)) continue;
              if (typeof doc.source === "string" && doc.source) {
                const count = (liveAddedBySource.get(doc.source) || 0) + (doc.kind === "dataset" ? 1 : 0);
                if (doc.kind === "dataset") liveAddedBySource.set(doc.source, count);
              }
            }
          } else {
            overlayUnavailable = true;
            gaps = [...new Set([...gaps, "overlay-unavailable", ...liveGaps])];
          }
        } else {
          gaps = [
            ...new Set([
              ...gaps,
              ...liveGaps,
              ...(overlayTruncated ? ["overlay-truncated"] : []),
            ]),
          ];
        }
      } else {
        gaps = [...new Set([...gaps, ...liveGaps])];
      }
    }

    // Merge any explicit snapshot-level gap disclosures (strings only).
    for (const snapshotGap of [
      ...normalizeGapStrings(snapshot?.gaps),
      ...normalizeGapStrings(snapshot?.lookupGaps),
    ]) {
      if (!gaps.includes(snapshotGap)) gaps.push(snapshotGap);
    }

    const hits = ranking.hits;
    const hitsBySource = new Map();
    for (const hit of hits) {
      if (typeof hit.source !== "string" || !hit.source) continue;
      hitsBySource.set(hit.source, (hitsBySource.get(hit.source) || 0) + 1);
    }
    const sources = buildSources({
      snapshot,
      docs,
      options: opts,
      coverage,
      liveMap,
      liveAttempted,
      overlayUnavailable,
      addedBySource: liveAddedBySource,
      truncatedBySource,
      hitsBySource,
    });
    const snapshotRef = normalizeSnapshotRef(snapshot, ontology);

    const offset = cursorPayload ? cursorPayload.off : 0;
    const pageResults = hits.slice(offset, offset + limit);
    const nextOffset = offset + pageResults.length;
    const lowerBound = Boolean(ranking.lowerBound || overlayTruncated || overlayUnavailable);
    const nextCursor =
      nextOffset < hits.length
        ? await encodeSearchCursor({
            queryHash,
            snapshotHandle: snapshotRef.handle,
            filtersHash,
            limit,
            offset: nextOffset,
            totalMatchedIsLowerBound: lowerBound,
          })
        : null;
    const capReasons = [...new Set(gaps)];
    const page = {
      limit,
      returned: pageResults.length,
      totalMatched: hits.length,
      totalMatchedIsLowerBound: lowerBound,
      nextCursor,
      truncated: Boolean(nextCursor || lowerBound),
      capReasons,
    };

    return {
      version: 1,
      tool: "search_nodes",
      snapshot: snapshotRef,
      queryHash,
      results: pageResults,
      page,
      sources,
      gaps: [...new Set(gaps)],
    };
  }

  async function get_node(args) {
    const store = await resolveStore();
    const getNode = await resolveGetNode();
    return getNode(args, store);
  }

  return { search_nodes, get_node };
}
