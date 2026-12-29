// Reconcile bounded live graph identities against compact indexed node metadata
// before the live graph enters the session overlay.
//
// Uses the shared identity helpers from ../questions/identity.js so duplicate
// detection follows the same canonical URL / record-key / distribution-key
// rules as live search. Only compact indexed docs already loaded for search are
// consulted by default (nodeId, kind, recordKey, distributionKey, source);
// full indexed records are never read on demand.
//
// Optional prebuilt lookup interface (bounded metadata only):
//   options.identityLookup (or store.identityLookup(snapshot)) may return either
//   - { dataset: { [token]: nodeId | nodeId[] },
//       distribution: { [token]: nodeId | nodeId[] },
//       field: { [token]: nodeId | nodeId[] } }
//   - a Map whose keys are "dataset:<token>" / "distribution:<token>" /
//     "field:<token>", or unprefixed tokens inferred by token prefix.
//   Supported tokens: "key:<recordKey>", "identifier:<normalized id/DOI>",
//   "doi:<normalized DOI>", "url:<canonical URL>", "urlhash:<16-hex hash>",
//   "dkey:<distributionKey>", "socrata:<viewId>", "did:<normalized dist id>".
//   Tokens resolve only to nodeIds that exist in the indexed snapshot; unknown
//   ids are ignored so reconciliation can never create phantom targets.

import { canonicalUrl, recordKey, distributionKey } from "../questions/identity.js";

function normalizeSource(value) {
  if (value == null) return "";
  return String(value).trim().toLowerCase().replace(/\/+$/, "");
}

function kindFromNodeId(nodeId) {
  if (typeof nodeId !== "string") return "";
  const index = nodeId.indexOf(":");
  return index > 0 ? nodeId.slice(0, index) : "";
}

function nodeIdSuffix(nodeId, kind) {
  if (typeof nodeId !== "string") return "";
  const prefix = `${kind}:`;
  return nodeId.startsWith(prefix) ? nodeId.slice(prefix.length) : nodeId;
}

function normalizeIdentifier(value) {
  if (value == null) return "";
  let text = String(value).trim();
  if (!text) return "";
  const canonical = canonicalUrl(text);
  if (canonical) text = canonical;
  return text
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .toLowerCase();
}

function addToken(map, token, nodeId) {
  if (!token || typeof token !== "string" || typeof nodeId !== "string" || !nodeId) return;
  const previous = map.get(token);
  if (previous === undefined || nodeId < previous) map.set(token, nodeId);
}

function sourceSet(sources, extra = []) {
  const set = new Set();
  const add = (value) => {
    const source = normalizeSource(value);
    if (source && source !== "ontology") set.add(source);
  };
  for (const value of sources || []) add(value);
  for (const value of extra || []) add(value);
  return set;
}

function splitSourceKey(value, knownSources, allowAnyPrefix = false) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const index = trimmed.indexOf(":");
  if (index <= 0) return null;
  const prefix = normalizeSource(trimmed.slice(0, index));
  const raw = trimmed.slice(index + 1);
  if (!raw) return null;
  if (prefix === "socrata" || prefix === "url") return null;
  if (!allowAnyPrefix && !knownSources.has(prefix) && !prefix.includes(".")) return null;
  return { prefix, raw };
}

/** Identity tokens for a dataset record key (source-prefixed key). */
export function recordKeyTokens(key, knownSources = new Set()) {
  const tokens = new Set();
  if (typeof key !== "string" || !key.trim()) return tokens;
  const trimmed = key.trim();
  const sources = knownSources instanceof Set ? knownSources : sourceSet(knownSources);
  tokens.add(`key:${trimmed}`);
  const split = splitSourceKey(trimmed, sources, true);
  if (!split) {
    const norm = normalizeIdentifier(trimmed);
    if (norm) tokens.add(`identifier:${norm}`);
    return tokens;
  }
  const raw = split.raw.trim();
  if (!raw) return tokens;
  tokens.add(`raw:${raw}`);
  const norm = normalizeIdentifier(raw);
  if (norm) {
    tokens.add(`identifier:${norm}`);
    if (/^10\.\d{4,9}\/\S+$/.test(norm)) tokens.add(`doi:${norm}`);
  }
  if (/^[0-9a-f]{16}$/i.test(raw)) tokens.add(`urlhash:${raw.toLowerCase()}`);
  // Cross-source normalization through the shared recordKey helper: an
  // identifier or URL hash under one catalog source can match the same
  // identity under another configured source prefix.
  for (const source of sources) {
    const candidate = recordKey(source, raw);
    if (candidate) {
      tokens.add(`key:${candidate}`);
      const candidateRaw = candidate.slice(candidate.indexOf(":") + 1);
      if (/^[0-9a-f]{16}$/i.test(candidateRaw)) tokens.add(`urlhash:${candidateRaw.toLowerCase()}`);
    }
  }
  return tokens;
}

/** Identity tokens for a distribution key. */
export function distributionKeyTokens(key, knownSources = new Set()) {
  const tokens = new Set();
  if (typeof key !== "string" || !key.trim()) return tokens;
  const trimmed = key.trim();
  const sources = knownSources instanceof Set ? knownSources : sourceSet(knownSources);
  tokens.add(`dkey:${trimmed}`);
  const index = trimmed.indexOf(":");
  if (index <= 0) {
    const norm = normalizeIdentifier(trimmed);
    if (norm) tokens.add(`did:${norm}`);
    return tokens;
  }
  const prefix = normalizeSource(trimmed.slice(0, index));
  const raw = trimmed.slice(index + 1).trim();
  if (!raw) return tokens;
  if (prefix === "socrata") {
    const viewId = raw.toLowerCase();
    tokens.add(`socrata:${viewId}`);
    tokens.add(`dkey:socrata:${viewId}`);
    tokens.add(`did:${viewId}`);
    return tokens;
  }
  if (prefix === "url") {
    const hash = raw.toLowerCase();
    tokens.add(`dkey:url:${hash}`);
    tokens.add(`urlhash:${hash}`);
    tokens.add(`did:${hash}`);
    return tokens;
  }
  if (sources.has(prefix) || prefix.includes(".")) {
    const norm = normalizeIdentifier(raw);
    if (norm) tokens.add(`did:${norm}`);
    for (const source of sources) {
      const candidate = recordKey(source, raw);
      if (candidate) tokens.add(`dkey:${candidate}`);
    }
    return tokens;
  }
  const norm = normalizeIdentifier(trimmed);
  if (norm) tokens.add(`did:${norm}`);
  return tokens;
}

function addIdentityValueTokens(tokens, value, knownSources) {
  if (value == null) return;
  let candidate = value;
  if (Array.isArray(candidate)) {
    for (const item of candidate) addIdentityValueTokens(tokens, item, knownSources);
    return;
  }
  if (typeof candidate === "object") {
    candidate = candidate.value ?? candidate.id ?? candidate.identifier;
  }
  if (typeof candidate !== "string") return;
  const text = candidate.trim();
  if (!text) return;
  const canonical = canonicalUrl(text);
  const norm = normalizeIdentifier(text);
  if (norm) {
    tokens.add(`identifier:${norm}`);
    if (/^10\.\d{4,9}\/\S+$/.test(norm)) tokens.add(`doi:${norm}`);
  }
  if (canonical) {
    tokens.add(`url:${canonical}`);
    for (const source of knownSources) {
      const hashed = recordKey(source, text);
      if (!hashed) continue;
      tokens.add(`key:${hashed}`);
      const raw = hashed.slice(hashed.indexOf(":") + 1);
      if (/^[0-9a-f]{16}$/i.test(raw)) tokens.add(`urlhash:${raw.toLowerCase()}`);
    }
    return;
  }
  for (const source of knownSources) {
    const candidateKey = recordKey(source, text);
    if (candidateKey) tokens.add(`key:${candidateKey}`);
  }
}

function addDistributionResourceTokens(tokens, resource, recordKeyValue, knownSources) {
  if (!resource || typeof resource !== "object") return;
  const sources = [...knownSources];
  const recordKeys = [];
  if (typeof recordKeyValue === "string" && recordKeyValue.trim()) recordKeys.push(recordKeyValue.trim());
  for (const source of sources) recordKeys.push(recordKeyValue || `${source}:record`);
  const seenKeys = new Set();
  for (const keyValue of recordKeys) {
    const dk = distributionKey(keyValue, resource);
    if (dk && !seenKeys.has(dk)) {
      seenKeys.add(dk);
      for (const token of distributionKeyTokens(dk, knownSources)) tokens.add(token);
    }
  }
  for (const field of ["url", "accessUrl", "link", "downloadURL", "href"]) {
    const value = resource[field];
    if (typeof value !== "string" || !value.trim()) continue;
    const canonical = canonicalUrl(value);
    if (canonical) tokens.add(`url:${canonical}`);
    const norm = normalizeIdentifier(value);
    if (norm) tokens.add(`identifier:${norm}`);
    for (const source of knownSources) {
      const hashed = recordKey(source, value);
      if (!hashed) continue;
      const raw = hashed.slice(hashed.indexOf(":") + 1);
      if (/^[0-9a-f]{16}$/i.test(raw)) {
        tokens.add(`urlhash:${raw.toLowerCase()}`);
        tokens.add(`dkey:url:${raw.toLowerCase()}`);
      }
    }
    for (const source of knownSources) {
      const dk = distributionKey(`${source}:record`, { url: value });
      if (dk) for (const token of distributionKeyTokens(dk, knownSources)) tokens.add(token);
    }
  }
  for (const field of ["resourceId", "resource_id", "id", "identifier", "viewId", "view_id"]) {
    const value = resource[field];
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = String(value).trim();
    if (!text) continue;
    const norm = normalizeIdentifier(text);
    if (norm) {
      tokens.add(`identifier:${norm}`);
      tokens.add(`did:${norm}`);
    }
    for (const source of knownSources) {
      const dk = distributionKey(`${source}:record`, { [field]: text });
      if (dk) for (const token of distributionKeyTokens(dk, knownSources)) tokens.add(token);
    }
  }
}

/** Extract normalized identity tokens for a live built graph node. */
export function liveNodeIdentityTokens(node, options = {}) {
  const sources = sourceSet(options.sources || options.knownSources || []);
  const kind = node?.kind || kindFromNodeId(node?.nodeId);
  const result = {
    nodeId: typeof node?.nodeId === "string" ? node.nodeId : null,
    kind,
    source: null,
    recordKey: null,
    distributionKey: null,
    datasetTokens: new Set(),
    distributionTokens: new Set(),
    field: null,
  };
  if (!node || typeof node !== "object") return result;
  const attrs = node.attributes && typeof node.attributes === "object" ? node.attributes : {};
  const identity = node.identity && typeof node.identity === "object" ? node.identity : {};
  const doc = node.doc && typeof node.doc === "object" ? node.doc : {};
  const record = attrs.record && typeof attrs.record === "object" ? attrs.record : null;
  const distribution = attrs.distribution && typeof attrs.distribution === "object" ? attrs.distribution : null;

  const recordKeyValue =
    [identity.recordKey, attrs.recordKey, record?.key, doc.recordKey, node.recordKey].find(
      (value) => typeof value === "string" && value.trim()
    ) ||
    (kind === "dataset" && typeof node.nodeId === "string"
      ? nodeIdSuffix(node.nodeId, "dataset")
      : null);
  const fieldNodeIdKey =
    kind === "field" && typeof node.nodeId === "string" && node.nodeId.startsWith("field:")
      ? node.nodeId.slice("field:".length).split("#")[0]
      : null;
  const distributionKeyValue =
    [
      identity.distributionKey,
      attrs.distributionKey,
      distribution?.key,
      doc.distributionKey,
      node.distributionKey,
    ].find((value) => typeof value === "string" && value.trim()) ||
    ((kind === "distribution" && typeof node.nodeId === "string"
      ? nodeIdSuffix(node.nodeId, "distribution")
      : null) ||
      (fieldNodeIdKey && fieldNodeIdKey.trim() ? fieldNodeIdKey.trim() : null));

  result.recordKey = recordKeyValue;
  result.distributionKey = distributionKeyValue;
  result.source = normalizeSource(node.source ?? record?.source ?? distribution?.source ?? doc.source) || null;
  if (!result.source && recordKeyValue) {
    const split = splitSourceKey(recordKeyValue, sources, true);
    if (split) result.source = split.prefix;
  }

  const nodeSources = new Set(sources);
  if (result.source) nodeSources.add(result.source);

  if (kind === "dataset") {
    if (recordKeyValue) {
      for (const token of recordKeyTokens(recordKeyValue, nodeSources)) result.datasetTokens.add(token);
    }
    if (record) {
      addIdentityValueTokens(result.datasetTokens, record.publisherId, nodeSources);
      addIdentityValueTokens(result.datasetTokens, record.doi, nodeSources);
      addIdentityValueTokens(result.datasetTokens, record.identifiers, nodeSources);
      addIdentityValueTokens(result.datasetTokens, record.landing, nodeSources);
      addIdentityValueTokens(result.datasetTokens, record.url, nodeSources);
      if (Array.isArray(record.provenance)) {
        for (const entry of record.provenance) {
          if (entry && typeof entry === "object") {
            addIdentityValueTokens(result.datasetTokens, entry.publisherId, nodeSources);
          }
        }
      }
    }
    if (distributionKeyValue) {
      for (const token of distributionKeyTokens(distributionKeyValue, nodeSources)) {
        result.distributionTokens.add(token);
      }
    }
  } else if (kind === "distribution") {
    if (distributionKeyValue) {
      for (const token of distributionKeyTokens(distributionKeyValue, nodeSources)) {
        result.distributionTokens.add(token);
      }
    }
    const resource = distribution || (distributionKeyValue ? { key: distributionKeyValue } : null);
    if (resource) {
      addDistributionResourceTokens(result.distributionTokens, resource, recordKeyValue, nodeSources);
    }
    if (distributionKeyValue) {
      const split = splitSourceKey(distributionKeyValue, nodeSources, false);
      if (split) {
        const last = split.raw.includes(":") ? split.raw.slice(split.raw.lastIndexOf(":") + 1) : split.raw;
        const normLast = normalizeIdentifier(last);
        if (normLast) result.distributionTokens.add(`did:${normLast}`);
      }
    }
    if (recordKeyValue) {
      // Distribution nodes carry their parent record key; keep it available for
      // resource-key derivation through the shared distributionKey helper.
      result.recordKey = recordKeyValue;
    }
  } else if (kind === "field") {
    const ordinal = identity.columnOrdinal ?? attrs.columnOrdinal ?? doc.columnOrdinal;
    const name = identity.name ?? attrs.name ?? identity.columnName ?? doc.name;
    result.field = {
      distributionKey: distributionKeyValue || null,
      columnOrdinal: Number.isInteger(ordinal) ? ordinal : ordinal ?? null,
      name: typeof name === "string" ? name.trim() : null,
    };
  }
  return result;
}

function normalizeLookupToken(raw, kind) {
  let token = typeof raw === "string" ? raw.trim() : "";
  if (!token) return "";
  if (kind) {
    const prefixes = [`${kind}:`];
    if (kind === "dataset") prefixes.push("dataset:");
    if (kind === "distribution") prefixes.push("distribution:");
    if (kind === "field") prefixes.push("field:");
    for (const prefix of prefixes) {
      if (token.startsWith(prefix)) {
        token = token.slice(prefix.length);
        break;
      }
    }
  }
  if (/^recordKey:/i.test(token)) return `key:${token.slice(10)}`;
  if (/^record:/i.test(token)) return `key:${token.slice(7)}`;
  if (/^distributionKey:/i.test(token)) return `dkey:${token.slice(16)}`;
  if (/^dist:/i.test(token)) return `dkey:${token.slice(5)}`;
  if (/^publisherId:/i.test(token)) return `identifier:${token.slice(12)}`;
  if (/^canonicalUrl:/i.test(token)) return `url:${token.slice(13)}`;
  if (/^urlHash:/i.test(token)) return `urlhash:${token.slice(8)}`;
  const knownPrefixes = [
    "key:",
    "raw:",
    "identifier:",
    "doi:",
    "url:",
    "urlhash:",
    "dkey:",
    "socrata:",
    "did:",
    "field:",
  ];
  if (!knownPrefixes.some((prefix) => token.startsWith(prefix))) return `key:${token}`;
  return token;
}

function lookupEntries(entries) {
  if (!entries) return [];
  if (entries instanceof Map) return [...entries.entries()];
  if (typeof entries === "object") return Object.entries(entries);
  return [];
}

function applyLookupEntries(target, entries, kind, indexedIds) {
  const expectedPrefix = `${kind}:`;
  for (const [rawToken, rawNodeId] of lookupEntries(entries)) {
    if (typeof rawToken !== "string" || !rawToken.trim()) continue;
    const token = normalizeLookupToken(rawToken, kind);
    if (!token) continue;
    const nodeIds = Array.isArray(rawNodeId) ? rawNodeId : [rawNodeId];
    for (const nodeId of nodeIds) {
      if (typeof nodeId !== "string" || !nodeId || !indexedIds.has(nodeId)) continue;
      if (!nodeId.startsWith(expectedPrefix)) continue;
      addToken(target, token, nodeId);
    }
  }
}

/**
 * Build a bounded identity index from compact indexed docs and an optional
 * prebuilt lookup map. No full records or raw queries are read.
 */
export function buildIndexedIdentityIndex(docs, options = {}) {
  const list = Array.isArray(docs) ? docs : [];
  const knownSources = sourceSet(options.sources || options.knownSources || []);
  for (const doc of list) {
    if (doc && typeof doc.source === "string" && doc.source) knownSources.add(normalizeSource(doc.source));
  }
  const indexedIds = new Set();
  const datasetTokens = new Map();
  const distributionTokens = new Map();
  const fieldTokens = new Map();
  const distributionKeyByNodeId = new Map();
  const fieldByDistributionKey = new Map();

  const sortedDocs = list
    .filter((doc) => doc && typeof doc === "object" && typeof doc.nodeId === "string" && doc.nodeId)
    .slice()
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));

  for (const doc of sortedDocs) {
    const nodeId = doc.nodeId;
    indexedIds.add(nodeId);
    const kind = doc.kind || kindFromNodeId(nodeId);
    if (kind === "dataset") {
      const recordKeyValue =
        typeof doc.recordKey === "string" && doc.recordKey.trim()
          ? doc.recordKey.trim()
          : nodeIdSuffix(nodeId, "dataset").trim();
      if (!recordKeyValue) continue;
      for (const token of recordKeyTokens(recordKeyValue, knownSources)) {
        addToken(datasetTokens, token, nodeId);
      }
    } else if (kind === "distribution") {
      const distKey =
        typeof doc.distributionKey === "string" && doc.distributionKey.trim()
          ? doc.distributionKey.trim()
          : nodeIdSuffix(nodeId, "distribution").trim();
      if (!distKey) continue;
      distributionKeyByNodeId.set(nodeId, distKey);
      for (const token of distributionKeyTokens(distKey, knownSources)) {
        addToken(distributionTokens, token, nodeId);
      }
    } else if (kind === "field") {
      const distKey =
        typeof doc.distributionKey === "string" && doc.distributionKey.trim()
          ? doc.distributionKey.trim()
          : null;
      if (!distKey) continue;
      distributionKeyByNodeId.set(nodeId, distKey);
      const name = typeof doc.name === "string" ? doc.name.trim() : "";
      if (!name) continue;
      const ordinal = Number.isInteger(doc.columnOrdinal) ? doc.columnOrdinal : "";
      const spec = `${ordinal}\u0000${name}`;
      if (!fieldByDistributionKey.has(distKey)) fieldByDistributionKey.set(distKey, new Map());
      const specMap = fieldByDistributionKey.get(distKey);
      if (!specMap.has(spec) || nodeId < specMap.get(spec)) specMap.set(spec, nodeId);
      addToken(fieldTokens, `field:${distKey}\u0000${spec}`, nodeId);
    }
  }

  const lookup = options.identityLookup ?? options.lookup ?? null;
  if (lookup) {
    if (lookup instanceof Map) {
      for (const [rawKey, value] of lookup.entries()) {
        if (typeof rawKey !== "string") continue;
        const index = rawKey.indexOf(":");
        const prefix = index > 0 ? rawKey.slice(0, index) : "";
        if (prefix === "dataset" || prefix === "distribution" || prefix === "field") {
          const target =
            prefix === "dataset" ? datasetTokens : prefix === "distribution" ? distributionTokens : fieldTokens;
          applyLookupEntries(target, [[rawKey.slice(index + 1), value]], prefix, indexedIds);
        } else {
          const token = normalizeLookupToken(rawKey, "");
          const kind =
            token.startsWith("dkey:") || token.startsWith("socrata:") || token.startsWith("did:")
              ? "distribution"
              : token.startsWith("field:")
                ? "field"
                : "dataset";
          const target =
            kind === "distribution" ? distributionTokens : kind === "field" ? fieldTokens : datasetTokens;
          applyLookupEntries(target, [[rawKey, value]], kind, indexedIds);
        }
      }
    } else if (typeof lookup === "object") {
      applyLookupEntries(datasetTokens, lookup.dataset, "dataset", indexedIds);
      applyLookupEntries(distributionTokens, lookup.distribution, "distribution", indexedIds);
      applyLookupEntries(fieldTokens, lookup.field ?? lookup.fields, "field", indexedIds);
      if (lookup.entries || lookup.tokens) {
        for (const [rawKey, value] of lookupEntries(lookup.entries ?? lookup.tokens)) {
          const token = normalizeLookupToken(rawKey, "");
          const kind =
            token.startsWith("dkey:") || token.startsWith("socrata:") || token.startsWith("did:")
              ? "distribution"
              : token.startsWith("field:")
                ? "field"
                : "dataset";
          const target =
            kind === "distribution" ? distributionTokens : kind === "field" ? fieldTokens : datasetTokens;
          applyLookupEntries(target, [[rawKey, value]], kind, indexedIds);
        }
      }
    }
  }

  return {
    knownSources,
    indexedIds,
    datasetTokens,
    distributionTokens,
    fieldTokens,
    distributionKeyByNodeId,
    fieldByDistributionKey,
  };
}

function matchTokenMap(tokenMap, tokens) {
  if (!tokenMap || !tokens) return null;
  let match = null;
  for (const token of tokens) {
    const nodeId = tokenMap.get(token);
    if (!nodeId) continue;
    if (match === null || nodeId < match) match = nodeId;
  }
  return match;
}

function remapEndpoint(endpoint, aliases) {
  if (typeof endpoint === "string") return aliases.get(endpoint) || endpoint;
  if (endpoint && typeof endpoint === "object" && typeof endpoint.nodeId === "string") {
    const alias = aliases.get(endpoint.nodeId);
    if (alias && alias !== endpoint.nodeId) return { ...endpoint, nodeId: alias };
  }
  return endpoint;
}

/**
 * Reconcile a built live graph against indexed identities before overlay
 * publication. Duplicate live dataset/distribution/field nodes are dropped and
 * edge endpoints are redirected to the canonical indexed nodeId so linked
 * detail stays attached to the indexed node; kept live nodes are not mutated
 * (preserving their provenance and distinct licence claims).
 */
export function reconcileLiveGraph(params = {}) {
  const graph = params.graph && typeof params.graph === "object" ? params.graph : {};
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  const indexedDocs = Array.isArray(params.indexedDocs) ? params.indexedDocs : [];
  const extraSources = params.knownSources || params.sources || [];
  const liveSources = [];
  for (const node of nodes) {
    if (node && typeof node.source === "string" && node.source) liveSources.push(node.source);
  }
  const index = buildIndexedIdentityIndex(indexedDocs, {
    sources: [...extraSources, ...liveSources],
    identityLookup: params.indexedLookup ?? params.identityLookup ?? null,
  });

  const aliases = new Map();
  const duplicateNodeIds = new Set();
  const duplicatesBySource = new Map();
  const reconciled = [];

  const resolveNode = (node, tokenResult, pass) => {
    if (!node || typeof node.nodeId !== "string" || !node.nodeId) return null;
    if (tokenResult.kind === "concept") return null;
    if (index.indexedIds.has(node.nodeId)) return node.nodeId;
    if (tokenResult.kind === "dataset") {
      return matchTokenMap(index.datasetTokens, tokenResult.datasetTokens);
    }
    if (tokenResult.kind === "distribution") {
      return matchTokenMap(index.distributionTokens, tokenResult.distributionTokens);
    }
    if (tokenResult.kind === "field" && pass === 2) {
      const field = tokenResult.field;
      if (!field || !field.name || !field.distributionKey) return null;
      const parentNodeId = `distribution:${field.distributionKey}`;
      let indexedDistKey = null;
      if (aliases.has(parentNodeId)) {
        const indexedParentId = aliases.get(parentNodeId);
        indexedDistKey = index.distributionKeyByNodeId.get(indexedParentId) ?? null;
      } else if (index.indexedIds.has(parentNodeId)) {
        indexedDistKey = index.distributionKeyByNodeId.get(parentNodeId) ?? field.distributionKey;
      }
      if (!indexedDistKey) indexedDistKey = field.distributionKey;
      const specMap = index.fieldByDistributionKey.get(indexedDistKey);
      if (!specMap) {
        // Exact nodeId was already checked; no cross-source field match.
        return null;
      }
      const ordinal = Number.isInteger(field.columnOrdinal) ? field.columnOrdinal : "";
      const specs = [`${ordinal}\u0000${field.name}`, `\u0000${field.name}`];
      for (const spec of specs) {
        const match = specMap.get(spec);
        if (match) return match;
      }
      const liveTokens = new Set([`field:${indexedDistKey}\u0000${ordinal}\u0000${field.name}`]);
      return matchTokenMap(index.fieldTokens, liveTokens);
    }
    return null;
  };

  const tokenResults = new Map();
  for (const node of nodes) {
    tokenResults.set(node, liveNodeIdentityTokens(node, { sources: index.knownSources }));
  }

  const processed = new Set();
  const handleNode = (node, pass) => {
    if (processed.has(node)) return;
    const tokenResult = tokenResults.get(node) || liveNodeIdentityTokens(node, { sources: index.knownSources });
    if (tokenResult.kind === "concept") return;
    if (pass === 1 && tokenResult.kind === "field") return;
    if (pass === 2 && tokenResult.kind !== "field") return;
    const indexedNodeId = resolveNode(node, tokenResult, pass);
    if (!indexedNodeId) return;
    duplicateNodeIds.add(node.nodeId);
    if (indexedNodeId !== node.nodeId) aliases.set(node.nodeId, indexedNodeId);
    if (tokenResult.kind === "dataset") {
      const source = tokenResult.source || normalizeSource(node.source);
      if (source) duplicatesBySource.set(source, (duplicatesBySource.get(source) || 0) + 1);
    }
    reconciled.push({
      nodeId: node.nodeId,
      indexedNodeId,
      kind: tokenResult.kind,
      source: tokenResult.source || null,
    });
    processed.add(node);
  };

  for (const node of nodes) handleNode(node, 1);
  for (const node of nodes) handleNode(node, 2);

  const keptNodes = nodes.filter(
    (node) => node && typeof node.nodeId === "string" && node.nodeId && !duplicateNodeIds.has(node.nodeId)
  );
  const remappedEdges = edges.map((edge) => {
    if (!edge || typeof edge !== "object") return edge;
    const from = remapEndpoint(edge.from, aliases);
    const to = remapEndpoint(edge.to, aliases);
    if (from === edge.from && to === edge.to) return edge;
    return { ...edge, from, to };
  });

  return {
    graph: { nodes: keptNodes, edges: remappedEdges },
    aliases,
    duplicateNodeIds,
    duplicatesBySource,
    reconciled,
  };
}
