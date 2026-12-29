// Pure hybrid search helpers for the node-tools service.
// Filters, cursor integrity, and the three-lane ranking pipeline live here so
// service.js only wires storage, live fallback, and detail delegation.

import { Problem, b64urlDecode, b64urlEncode, stableStringify } from "../lib.js";
import { LIMITS } from "../questions/limits.js";
import { ontology as defaultOntology, resolveConcepts as defaultResolveConcepts, getConceptIndex, normalizeText } from "../questions/ontology.js";
import { lexical } from "./lexical.js";
import { semantic } from "./semantic.js";
import { graph } from "./graph.js";
import { fuse, rrfFromRanks, compareCodePoints } from "./fuse.js";

export const DEFAULT_SEARCH_LIMIT = 10;
const OWN_CONCEPT_TYPES = Object.freeze([
  "measure",
  "dimension",
  "unit",
  "geography",
  "period",
  "population",
  "rowMeaning",
]);
export const FILTER_KEYS = Object.freeze([
  "kinds",
  "sources",
  "conceptIds",
  "conceptTypes",
  "mappingRelations",
  "licenceStatuses",
  "formats",
  "language",
]);
const RELATION_ALIASES = new Map([
  ["same", "same"],
  ["related", "related"],
  ["unresolved", "unresolved"],
  ["not-applicable", "not-applicable"],
  ["notapplicable", "not-applicable"],
  ["not_applicable", "not-applicable"],
]);
const LICENCE_ALIASES = new Map([
  ["confirmed-open", "confirmed-open"],
  ["confirmed_open", "confirmed-open"],
  ["open", "confirmed-open"],
  ["unknown", "unknown"],
  ["unresolved", "unknown"],
  ["ineligible", "ineligible"],
  ["restricted", "ineligible"],
]);

/** NFKC + case-folded query form for hashing; raw query is never stored. */
export function normalizeQueryForHash(query) {
  return String(query ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/** Deterministic canonical filter object (keys and set-like arrays sorted). */
export function canonicalFilters(filters) {
  const out = {};
  if (!filters || typeof filters !== "object") return out;
  for (const key of FILTER_KEYS) {
    if (!(key in filters) || filters[key] === undefined) continue;
    const value = filters[key];
    if (Array.isArray(value)) {
      const seen = new Set();
      const items = [];
      for (const item of value) {
        const marker = stableStringify(item);
        if (seen.has(marker)) continue;
        seen.add(marker);
        items.push(item);
      }
      items.sort((a, b) => compareCodePoints(stableStringify(a), stableStringify(b)));
      out[key] = items;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(typeof value === "string" ? value : stableStringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function queryFingerprint(query, filters, limit) {
  const canonicalFilterObject = canonicalFilters(filters);
  const queryHash = `sha256:${await sha256Hex(
    stableStringify({
      query: normalizeQueryForHash(query),
      filters: canonicalFilterObject,
      limit,
    })
  )}`;
  const filtersHash = `sha256:${await sha256Hex(stableStringify(canonicalFilterObject))}`;
  return { queryHash, filtersHash };
}

function cursorChecksum(payload) {
  const unsigned = {
    v: payload.v,
    k: payload.k,
    qh: payload.qh,
    sh: payload.sh,
    fh: payload.fh,
    lim: payload.lim,
    off: payload.off,
    totalLB: payload.totalLB,
  };
  return sha256Hex(stableStringify(unsigned));
}

export async function encodeSearchCursor({
  queryHash,
  snapshotHandle,
  filtersHash,
  limit,
  offset,
  totalMatchedIsLowerBound,
}) {
  const base = {
    v: 1,
    k: "s",
    qh: queryHash,
    sh: snapshotHandle,
    fh: filtersHash,
    lim: limit,
    off: offset,
    totalLB: Boolean(totalMatchedIsLowerBound),
  };
  const ck = (await cursorChecksum(base)).slice(0, 16);
  return b64urlEncode(JSON.stringify({ ...base, ck }));
}

function invalidCursor(detail = "The cursor is malformed or does not match this request.") {
  return new Problem(400, "invalid-handle", "Invalid handle", detail);
}

/**
 * Decode and validate a search cursor against the current request. Returns the
 * parsed payload; snapshot existence is checked by the caller via the store.
 */
export async function decodeSearchCursor(cursor, { queryHash, filtersHash, limit }) {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > LIMITS.cursorChars ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    throw invalidCursor();
  }
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(cursor));
  } catch {
    throw invalidCursor();
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw invalidCursor();
  const keys = Object.keys(payload).sort();
  const expectedKeys = ["ck", "fh", "k", "lim", "off", "qh", "sh", "totalLB", "v"];
  if (keys.length !== expectedKeys.length || keys.some((key, i) => key !== expectedKeys[i])) {
    throw invalidCursor();
  }
  if (
    payload.v !== 1 ||
    payload.k !== "s" ||
    typeof payload.qh !== "string" ||
    typeof payload.fh !== "string" ||
    typeof payload.sh !== "string" ||
    !Number.isInteger(payload.lim) ||
    payload.lim < 1 ||
    payload.lim > LIMITS.searchLimit ||
    !Number.isInteger(payload.off) ||
    payload.off < 0 ||
    typeof payload.totalLB !== "boolean" ||
    typeof payload.ck !== "string" ||
    payload.ck.length < 8 ||
    payload.ck.length > 64
  ) {
    throw invalidCursor();
  }
  const expectedChecksum = (await cursorChecksum(payload)).slice(0, 16);
  if (payload.ck !== expectedChecksum) throw invalidCursor();
  if (payload.qh !== queryHash || payload.fh !== filtersHash || payload.lim !== limit) {
    throw invalidCursor("The cursor does not match the query, filters, or limit.");
  }
  return payload;
}

function kindFromNodeId(nodeId) {
  if (typeof nodeId !== "string") return null;
  const index = nodeId.indexOf(":");
  if (index <= 0) return null;
  const prefix = nodeId.slice(0, index);
  return prefix === "concept" || prefix === "dataset" || prefix === "distribution" || prefix === "field"
    ? prefix
    : null;
}

function conceptIdFromNode(nodeId) {
  if (typeof nodeId !== "string" || !nodeId.startsWith("concept:")) return null;
  return nodeId.slice("concept:".length);
}

function conceptTypeFromId(id) {
  if (typeof id !== "string") return null;
  const index = id.indexOf(":");
  return index > 0 ? id.slice(0, index) : null;
}

function normalizeRelation(value) {
  if (typeof value !== "string") return null;
  return RELATION_ALIASES.get(value.trim().toLowerCase()) ?? null;
}

function normalizeLicenceStatus(value) {
  if (typeof value !== "string") return null;
  return LICENCE_ALIASES.get(value.trim().toLowerCase()) ?? null;
}

function evidenceOk(evidence) {
  return Boolean(
    evidence &&
      typeof evidence === "object" &&
      typeof evidence.quote === "string" &&
      evidence.quote.trim().length > 0 &&
      typeof evidence.sourcePath === "string" &&
      evidence.sourcePath.trim().length > 0 &&
      typeof evidence.retrievedAt === "string" &&
      evidence.retrievedAt.trim().length > 0
  );
}

function pushMappingEntries(container, out, fallbackType = null) {
  if (!container) return;
  if (Array.isArray(container)) {
    for (const entry of container) {
      if (!entry || typeof entry !== "object") continue;
      const conceptType = entry.conceptType ?? fallbackType;
      const relation = normalizeRelation(entry.relation);
      const conceptId =
        typeof entry.conceptId === "string"
          ? entry.conceptId
          : typeof entry.concept?.conceptId === "string"
            ? entry.concept.conceptId
            : null;
      if (!relation && !conceptId && !conceptType) continue;
      out.push({
        conceptType: conceptType ?? null,
        relation,
        conceptId,
        evidence: entry.evidence ?? null,
      });
    }
    return;
  }
  if (typeof container !== "object") return;
  if (container.byType && typeof container.byType === "object") {
    pushMappingEntries(container.byType, out, fallbackType);
    return;
  }
  for (const [key, value] of Object.entries(container)) {
    if (Array.isArray(value)) pushMappingEntries(value, out, key);
  }
}

function explicitMappingContainers(doc) {
  const kind = doc.kind ?? kindFromNodeId(doc.nodeId);
  const attributes = doc.attributes && typeof doc.attributes === "object" ? doc.attributes : null;
  const containers = [];

  if (doc.mappings) containers.push(doc.mappings);
  if (attributes?.mappings) containers.push(attributes.mappings);
  if (doc.node?.mappings) containers.push(doc.node.mappings);

  if (kind === "dataset") {
    if (doc.conceptMappings) containers.push(doc.conceptMappings);
    if (doc.record?.conceptMappings) containers.push(doc.record.conceptMappings);
    if (attributes?.record?.conceptMappings) containers.push(attributes.record.conceptMappings);
    if (attributes?.record?.mappings) containers.push(attributes.record.mappings);
  } else if (kind === "distribution") {
    if (doc.conceptMappings) containers.push(doc.conceptMappings);
    if (doc.distribution?.conceptMappings) containers.push(doc.distribution.conceptMappings);
    if (attributes?.distribution?.conceptMappings) containers.push(attributes.distribution.conceptMappings);
    if (attributes?.distribution?.mappings) containers.push(attributes.distribution.mappings);
  } else if (kind === "field") {
    if (doc.conceptMappings) containers.push(doc.conceptMappings);
  }
  return { containers, attributes, kind };
}

function extractExplicitMappings(doc) {
  const { containers, attributes, kind } = explicitMappingContainers(doc);
  const out = [];
  if (kind === "field" && attributes?.distribution?.conceptMappings) {
    // A field may carry explicitly field-attributed entries; only column
    // source paths are retained from a distribution container if present.
    const temp = [];
    pushMappingEntries(attributes.distribution.conceptMappings, temp);
    const columnOnly = temp.filter(
      (entry) => typeof entry.evidence?.sourcePath === "string" && entry.evidence.sourcePath.startsWith("columns[")
    );
    out.push(...columnOnly);
  }
  for (const container of containers) pushMappingEntries(container, out);
  return { entries: out, hasContainers: containers.length > 0 };
}

/**
 * Reconstruct own mapping inventory from compact snapshot docs. Compact docs
 * carry resolved conceptTypes/mappedConceptIds/mappingRelations instead of the
 * full mapping containers, but every dataset/distribution/field still owns an
 * all-seven-type inventory. Concept nodes never have mapping filters satisfied.
 */
function compactOwnMappings(doc) {
  const hasCompact =
    Array.isArray(doc.mappingRelations) ||
    Array.isArray(doc.conceptTypes) ||
    Array.isArray(doc.mappedConceptIds);
  if (!hasCompact) return [];
  const relations = Array.isArray(doc.mappingRelations)
    ? [...new Set(doc.mappingRelations.map(normalizeRelation).filter(Boolean))]
    : [];
  const mapped = Array.isArray(doc.mappedConceptIds)
    ? doc.mappedConceptIds.filter((id) => typeof id === "string" && id)
    : [];
  const evidenceIds = Array.isArray(doc.conceptIds)
    ? doc.conceptIds.filter((id) => typeof id === "string" && id)
    : [];
  const resolvedTypes = Array.isArray(doc.conceptTypes)
    ? doc.conceptTypes.filter((type) => typeof type === "string" && type)
    : [];
  const hasInventory =
    relations.length > 0 ||
    mapped.length > 0 ||
    evidenceIds.length > 0 ||
    resolvedTypes.length > 0;
  if (!hasInventory) return [];
  const out = [];
  // Compact documents store independent inventories, not their Cartesian
  // product. Only conceptIds represents evidence-backed equivalence;
  // mappedConceptIds also includes merely related concepts.
  for (const conceptType of OWN_CONCEPT_TYPES) {
    out.push({ conceptType, relation: null, conceptId: null, evidence: null });
  }
  for (const relation of relations) {
    out.push({ conceptType: null, relation, conceptId: null, evidence: null });
  }
  const sameIds = new Set(evidenceIds);
  for (const conceptId of new Set([...mapped, ...evidenceIds])) {
    const same = sameIds.has(conceptId) && (!relations.length || relations.includes("same"));
    out.push({
      conceptType: conceptTypeFromId(conceptId),
      relation: same ? "same" : relations.includes("related") ? "related" : null,
      conceptId,
      evidence: null,
    });
  }
  return out;
}

/** Own mappings only; never inherit parent dataset mappings onto distributions/fields. */
export function ownMappings(doc) {
  if (!doc || typeof doc !== "object") return [];
  const kind = doc.kind ?? kindFromNodeId(doc.nodeId);
  // Concept nodes have no mapping inventory (node.mappings is null); they never
  // satisfy mapping filters from compact conceptTypes/conceptIds metadata.
  if (kind === "concept") return [];
  const { entries, hasContainers } = extractExplicitMappings(doc);
  if (hasContainers) return entries;

  const compact = compactOwnMappings(doc);
  if (compact.length > 0) return compact;

  if (Array.isArray(doc.conceptIds)) {
    const entries = [];
    for (const conceptId of doc.conceptIds) {
      if (typeof conceptId !== "string" || !conceptId) continue;
      entries.push({
        conceptType: conceptTypeFromId(conceptId),
        relation: "same",
        conceptId,
        evidence: { quote: "", sourcePath: "" },
      });
    }
    if (entries.length) return entries;
  }
  return [];
}

function ownSameConceptIds(doc) {
  const kind = doc.kind ?? kindFromNodeId(doc.nodeId);
  if (kind === "concept") {
    const id = doc.conceptId ?? conceptIdFromNode(doc.nodeId);
    return typeof id === "string" && id ? [id] : [];
  }
  const { entries, hasContainers } = extractExplicitMappings(doc);
  if (hasContainers) {
    const ids = [];
    for (const entry of entries) {
      if (entry.relation === "same" && entry.conceptId && evidenceOk(entry.evidence)) {
        ids.push(entry.conceptId);
      }
    }
    return [...new Set(ids)];
  }
  if (Array.isArray(doc.conceptIds)) {
    const ids = doc.conceptIds.filter((id) => typeof id === "string" && id.length > 0);
    if (ids.length > 0) return [...new Set(ids)];
  }
  const ids = [];
  for (const entry of ownMappings(doc)) {
    if (entry.relation === "same" && entry.conceptId && evidenceOk(entry.evidence)) {
      ids.push(entry.conceptId);
    }
  }
  return [...new Set(ids)];
}

function prepareDoc(doc) {
  if (!doc || typeof doc !== "object" || typeof doc.nodeId !== "string" || !doc.nodeId) return null;
  const copy = { ...doc };
  if (!copy.kind) copy.kind = kindFromNodeId(copy.nodeId);
  copy.conceptIds = ownSameConceptIds(doc);
  return copy;
}

function licenceStatusOf(doc) {
  const attributes = doc.attributes && typeof doc.attributes === "object" ? doc.attributes : null;
  const candidates = [
    doc.licenceClaim?.status,
    doc.licenceStatus,
    doc.licence?.status,
    attributes?.record?.licenceClaim?.status,
    attributes?.distribution?.licenceClaim?.status,
    attributes?.licenceClaim?.status,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeLicenceStatus(candidate);
    if (normalized) return normalized;
  }
  return null;
}

function formatOf(doc) {
  const attributes = doc.attributes && typeof doc.attributes === "object" ? doc.attributes : null;
  const raw =
    doc.format ??
    attributes?.distribution?.format ??
    attributes?.format ??
    doc.distribution?.format ??
    doc.fields?.format ??
    null;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim() ? value : null;
}

function languageOf(doc) {
  const attributes = doc.attributes && typeof doc.attributes === "object" ? doc.attributes : null;
  const raw =
    doc.language ??
    attributes?.record?.language ??
    attributes?.distribution?.language ??
    attributes?.language ??
    doc.metadata?.language ??
    doc.labelLang ??
    null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function nfkcFold(value) {
  return String(value).normalize("NFKC").toLowerCase();
}

/** BCP 47 match: primary subtag case-insensitive, later subtags exact. */
export function languageMatches(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = a.trim();
  const right = b.trim();
  if (!left || !right) return false;
  const leftParts = left.split("-");
  const rightParts = right.split("-");
  if (leftParts.length !== rightParts.length) return false;
  if (leftParts[0].toLowerCase() !== rightParts[0].toLowerCase()) return false;
  for (let i = 1; i < leftParts.length; i += 1) {
    if (leftParts[i] !== rightParts[i]) return false;
  }
  return true;
}

function conceptPrefLabelLanguages(doc, ontology) {
  const languages = new Set();
  const addLabels = (value) => {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") continue;
        if (entry && typeof entry.language === "string" && (entry.value ?? entry.label) != null) {
          languages.add(entry.language);
        }
      }
      return;
    }
    if (typeof value === "object") {
      for (const [lang, entries] of Object.entries(value)) {
        if (Array.isArray(entries) && entries.length) languages.add(lang);
        else if (typeof entries === "string" && entries) languages.add(lang);
      }
    }
  };
  addLabels(doc.prefLabels);
  addLabels(doc.attributes?.prefLabels);
  addLabels(doc.attributes?.concept?.prefLabels);
  addLabels(doc.prefLabel);
  if (typeof doc.labelLang === "string" && doc.labelLang) languages.add(doc.labelLang);
  if (languages.size === 0 && ontology) {
    const conceptId = doc.conceptId ?? conceptIdFromNode(doc.nodeId);
    const concepts = Array.isArray(ontology.concepts) ? ontology.concepts : [];
    const concept = concepts.find((entry) => entry && entry.id === conceptId);
    if (concept) addLabels(concept.prefLabels);
  }
  return languages;
}

function docKind(doc) {
  return doc.kind ?? kindFromNodeId(doc.nodeId);
}

/** Apply all flat filters to candidate docs before ranking. */
export function filterSearchDocs(docs, filters, ontology = defaultOntology) {
  if (!Array.isArray(docs)) return [];
  const f = filters && typeof filters === "object" ? filters : {};
  if (Object.keys(f).length === 0) return docs;
  const kinds = Array.isArray(f.kinds) ? new Set(f.kinds) : null;
  const sources = Array.isArray(f.sources) ? new Set(f.sources) : null;
  const conceptIds = Array.isArray(f.conceptIds) ? new Set(f.conceptIds) : null;
  const conceptTypes = Array.isArray(f.conceptTypes) ? new Set(f.conceptTypes) : null;
  const mappingRelations = Array.isArray(f.mappingRelations)
    ? new Set(f.mappingRelations.map(normalizeRelation).filter(Boolean))
    : null;
  const licenceStatuses = Array.isArray(f.licenceStatuses)
    ? new Set(f.licenceStatuses.map(normalizeLicenceStatus).filter(Boolean))
    : null;
  const formats =
    Array.isArray(f.formats) && f.formats.length > 0 ? new Set(f.formats.map(nfkcFold)) : null;
  const language = typeof f.language === "string" && f.language ? f.language : null;

  return docs.filter((doc) => {
    if (!doc || typeof doc !== "object" || typeof doc.nodeId !== "string") return false;
    const kind = docKind(doc);

    if (kinds && !kinds.has(kind)) return false;

    if (sources) {
      if (kind === "concept") return false;
      if (typeof doc.source !== "string" || !sources.has(doc.source)) return false;
    }

    if (conceptIds || conceptTypes || mappingRelations) {
      // Concept nodes have no own mapping inventory and never match mapping filters.
      if (kind === "concept") return false;
      const mappings = ownMappings(doc);
      if (mappings.length === 0) return false;
      if (conceptIds) {
        if (!mappings.some((m) => m.conceptId && conceptIds.has(m.conceptId))) return false;
      }
      if (conceptTypes) {
        if (!mappings.some((m) => m.conceptType && conceptTypes.has(m.conceptType))) return false;
      }
      if (mappingRelations) {
        if (!mappings.some((m) => m.relation && mappingRelations.has(m.relation))) return false;
      }
    }

    if (licenceStatuses) {
      if (kind !== "dataset" && kind !== "distribution") return false;
      const status = licenceStatusOf(doc);
      if (!status || !licenceStatuses.has(status)) return false;
    }

    if (formats) {
      if (kind !== "distribution") return false;
      const format = formatOf(doc);
      if (!format || !formats.has(nfkcFold(format))) return false;
    }

    if (language) {
      if (kind === "concept") {
        const langs = conceptPrefLabelLanguages(doc, ontology);
        if (![...langs].some((candidate) => languageMatches(candidate, language))) return false;
      } else if (kind === "dataset" || kind === "distribution" || kind === "field") {
        const lang = languageOf(doc);
        if (!lang || !languageMatches(lang, language)) return false;
      } else {
        return false;
      }
    }

    return true;
  });
}

function endpointId(endpoint) {
  if (typeof endpoint === "string") return endpoint;
  if (endpoint && typeof endpoint === "object" && typeof endpoint.nodeId === "string") {
    return endpoint.nodeId;
  }
  return null;
}

function normalizeEdge(edge) {
  if (!edge || typeof edge !== "object") return null;
  const fromId = endpointId(edge.from);
  const toId = endpointId(edge.to);
  if (!fromId || !toId || typeof edge.type !== "string") return null;
  return {
    ...edge,
    from: typeof edge.from === "object" && edge.from ? { ...edge.from, nodeId: fromId } : { nodeId: fromId },
    to: typeof edge.to === "object" && edge.to ? { ...edge.to, nodeId: toId } : { nodeId: toId },
  };
}

/** Flatten bounded .neighbors arrays from docs into unique graph edges. */
export function collectNeighborEdges(docs, extraEdges = []) {
  const seen = new Set();
  const edges = [];
  const add = (edge) => {
    const normalized = normalizeEdge(edge);
    if (!normalized) return;
    const key =
      typeof normalized.edgeId === "string" && normalized.edgeId
        ? `id:${normalized.edgeId}`
        : `k:${stableStringify([
            normalized.from.nodeId,
            normalized.to.nodeId,
            normalized.type,
            normalized.relation ?? null,
            normalized.evidence ?? null,
          ])}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(normalized);
  };
  for (const doc of Array.isArray(docs) ? docs : []) {
    const neighbors = Array.isArray(doc?.neighbors)
      ? doc.neighbors
      : Array.isArray(doc?.doc?.neighbors)
        ? doc.doc.neighbors
        : [];
    for (const edge of neighbors) add(edge);
  }
  for (const edge of Array.isArray(extraEdges) ? extraEdges : []) add(edge);
  return edges;
}

function tokenizeQueryWithSpans(query) {
  const tokens = [];
  const re = /[\p{L}\p{N}]+/gu;
  let match;
  while ((match = re.exec(query)) !== null) {
    tokens.push({
      raw: match[0],
      norm: normalizeText(match[0]),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens.filter((token) => token.norm.length > 0);
}

/**
 * Node-tool query concept resolution per contracts/node-tools.md §4:
 * match prefLabels/altLabels over query token n-grams, longest first,
 * non-overlapping. Equal-span matches stay ambiguous (all concept IDs kept),
 * disjoint matches are independent, and a shorter match contained in a longer
 * one is rejected even across concept types.
 */
function resolveNodeQueryConcepts(query, scheme) {
  if (typeof query !== "string" || !query.trim()) return [];
  const tokens = tokenizeQueryWithSpans(query);
  if (tokens.length === 0) return [];
  const index = getConceptIndex(scheme);
  const aliasEntries = Array.isArray(index.aliasEntries) ? index.aliasEntries : [];
  const matches = [];
  for (const alias of aliasEntries) {
    const needle = alias.tokens;
    if (!Array.isArray(needle) || needle.length === 0 || needle.length > tokens.length) continue;
    for (let start = 0; start <= tokens.length - needle.length; start += 1) {
      let ok = true;
      for (let offset = 0; offset < needle.length; offset += 1) {
        if (tokens[start + offset].norm !== needle[offset]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      matches.push({
        conceptId: alias.conceptId,
        start,
        end: start + needle.length,
        length: needle.length,
      });
    }
  }
  matches.sort(
    (a, b) =>
      b.length - a.length ||
      a.start - b.start ||
      compareCodePoints(a.conceptId, b.conceptId)
  );
  const accepted = [];
  for (const match of matches) {
    const sameSpan = accepted.some(
      (other) => other.start === match.start && other.end === match.end
    );
    if (sameSpan) {
      accepted.push(match);
      continue;
    }
    const overlaps = accepted.some(
      (other) => match.start < other.end && match.end > other.start
    );
    if (!overlaps) accepted.push(match);
  }
  const ids = new Set(accepted.map((match) => match.conceptId));
  const concepts = Array.isArray(index.concepts) ? index.concepts : [];
  return concepts.map((concept) => concept.id).filter((id) => ids.has(id));
}

function resolveQueryConcepts(query, ontology, resolveConceptsFn) {
  let ids;
  if (typeof resolveConceptsFn === "function" && resolveConceptsFn !== defaultResolveConcepts) {
    const value = resolveConceptsFn(query, ontology);
    ids = Array.isArray(value) ? value : [];
  } else {
    ids = resolveNodeQueryConcepts(query, ontology);
  }
  const unique = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const cap = LIMITS.queryConcepts;
  if (unique.length > cap) {
    return { ids: unique.slice(0, cap), capped: true };
  }
  return { ids: unique, capped: false };
}

function seedOrderFromLanes(lexHits, semHits, maxSeeds) {
  const lexRank = new Map();
  const semRank = new Map();
  lexHits.forEach((hit, index) => {
    if (!lexRank.has(hit.nodeId)) lexRank.set(hit.nodeId, index + 1);
  });
  semHits.forEach((hit, index) => {
    if (!semRank.has(hit.nodeId)) semRank.set(hit.nodeId, index + 1);
  });
  const ids = new Set([...lexRank.keys(), ...semRank.keys()]);
  const ranked = [...ids].map((nodeId) => ({
    nodeId,
    score: rrfFromRanks([lexRank.get(nodeId) ?? null, semRank.get(nodeId) ?? null]),
  }));
  ranked.sort(
    (a, b) => (b.score !== a.score ? b.score - a.score : 0) || compareCodePoints(a.nodeId, b.nodeId)
  );
  return ranked.slice(0, maxSeeds).map((entry) => entry.nodeId);
}

function compactHitFor(hit, docMap) {
  const doc = docMap.get(hit.nodeId) || {};
  const kind = doc.kind ?? hit.kind ?? kindFromNodeId(hit.nodeId) ?? "dataset";
  let origin = doc.origin === "live" || hit.origin === "live" ? "live" : "index";
  if (origin !== "live" && origin !== "index") origin = "index";
  const indexed = origin === "live" ? false : true;
  const searchedLive =
    origin === "live" ? true : typeof doc.searchedLive === "boolean" ? doc.searchedLive : false;
  const labelRaw = doc.label ?? hit.label ?? doc.title ?? doc.nodeId ?? hit.nodeId;
  const label = typeof labelRaw === "string" ? labelRaw : String(labelRaw);
  const labelLang =
    typeof doc.labelLang === "string" || doc.labelLang === null
      ? doc.labelLang ?? null
      : typeof hit.labelLang === "string" || hit.labelLang === null
        ? hit.labelLang ?? null
        : null;
  const source =
    doc.source !== undefined ? doc.source : hit.source !== undefined ? hit.source : null;
  return {
    nodeId: hit.nodeId,
    kind,
    label,
    labelLang,
    rank: hit.rank,
    why: hit.why,
    source: typeof source === "string" || source === null ? source : String(source),
    origin,
    indexed,
    searchedLive,
  };
}

/**
 * Run filters + hybrid ranking over supplied docs/edges.
 * Returns compact ranked hits (full ranked set, <=200) and named gaps.
 */
export function rankHybridSearch({
  query,
  docs,
  edges = [],
  filters,
  ontology = defaultOntology,
  resolveConcepts: resolveConceptsFn = defaultResolveConcepts,
}) {
  const eligibleDocs = filterSearchDocs(Array.isArray(docs) ? docs : [], filters, ontology);
  const prepared = eligibleDocs.map(prepareDoc).filter(Boolean);
  const docMap = new Map(prepared.map((doc) => [doc.nodeId, doc]));
  const eligibleIds = new Set(docMap.keys());

  const lexHits = lexical(query, prepared);
  const resolution = resolveQueryConcepts(query, ontology, resolveConceptsFn);
  const semHits = semantic(resolution.ids, prepared);

  const seeds = seedOrderFromLanes(lexHits, semHits, LIMITS.graphSeeds);
  const seenSeeds = new Set(seeds);
  for (const conceptId of resolution.ids) {
    const nodeId = `concept:${conceptId}`;
    if (seenSeeds.has(nodeId)) continue;
    seenSeeds.add(nodeId);
    seeds.push(nodeId);
  }

  const graphHits = graph(seeds, edges, eligibleIds);
  const fused = fuse(lexHits, semHits, graphHits);

  const gapSet = new Set();
  for (const list of [lexHits, semHits, graphHits, fused]) {
    for (const gap of [
      ...(Array.isArray(list.gaps) ? list.gaps : []),
      ...(Array.isArray(list.capReasons) ? list.capReasons : []),
    ]) {
      if (typeof gap === "string" && gap) gapSet.add(gap);
    }
  }
  if (resolution.capped) gapSet.add("concept-resolution-cap");
  const gaps = [...gapSet];

  const hits = fused.map((hit) => compactHitFor(hit, docMap));
  const lowerBound = Boolean(
    fused.totalMatchedIsLowerBound || fused.truncated || gaps.some((gap) => gap.endsWith("-cap"))
  );
  return {
    hits,
    gaps,
    resolvedConceptIds: resolution.ids,
    lowerBound,
    lexHits,
    semHits,
    graphHits,
  };
}

/** Convert a live graph node (or its .doc) into a compact search doc. */
export function liveNodeToDoc(node) {
  if (!node || typeof node !== "object" || typeof node.nodeId !== "string") return null;
  if (node.doc && typeof node.doc === "object") {
    const doc = { ...node.doc };
    return {
      ...doc,
      nodeId: node.nodeId,
      kind: node.kind ?? doc.kind ?? kindFromNodeId(node.nodeId),
      label: node.label ?? doc.label ?? node.nodeId,
      labelLang: node.labelLang ?? doc.labelLang ?? null,
      source: node.source !== undefined ? node.source : doc.source ?? null,
      origin: "live",
      indexed: false,
      searchedLive: true,
      attributes: node.attributes ?? doc.attributes,
    };
  }
  const attributes = node.attributes && typeof node.attributes === "object" ? node.attributes : {};
  const record = attributes.record && typeof attributes.record === "object" ? attributes.record : {};
  const distribution =
    attributes.distribution && typeof attributes.distribution === "object" ? attributes.distribution : {};
  const kind = node.kind ?? kindFromNodeId(node.nodeId);
  const label =
    node.label ?? distribution.title ?? record.title ?? attributes.title ?? node.nodeId;
  const language = distribution.language ?? record.language ?? attributes.language ?? null;
  const parts = [
    label,
    distribution.description,
    record.description,
    ...(Array.isArray(record.keywords) ? record.keywords : []),
    ...(Array.isArray(record.themes) ? record.themes : []),
  ].filter((part) => typeof part === "string" && part.trim());
  const doc = {
    nodeId: node.nodeId,
    kind,
    label: typeof label === "string" ? label : String(label),
    labelLang: node.labelLang ?? (typeof language === "string" ? language : null),
    text: parts.join(" "),
    source:
      node.source !== undefined
        ? node.source
        : distribution.source ?? record.source ?? null,
    origin: "live",
    indexed: false,
    searchedLive: true,
    language,
    format: distribution.format ?? null,
    licenceClaim: distribution.licenceClaim ?? record.licenceClaim,
    attributes,
    conceptIds: ownSameConceptIds({
      ...node,
      kind,
      attributes,
    }),
  };
  if (Array.isArray(node.neighbors)) doc.neighbors = node.neighbors;
  return doc;
}

/** Convert a live graph result into deduped live nodes/edges for overlay publish. */
export function liveGraphForOverlay(graphResult, indexedNodeIds) {
  const indexed = indexedNodeIds instanceof Set ? indexedNodeIds : new Set(indexedNodeIds || []);
  const builtNodes = Array.isArray(graphResult?.nodes) ? graphResult.nodes : [];
  const builtEdges = Array.isArray(graphResult?.edges) ? graphResult.edges : [];
  const nodes = [];
  const seenNodes = new Set();
  for (const node of builtNodes) {
    if (!node || typeof node.nodeId !== "string" || !node.nodeId) continue;
    if (indexed.has(node.nodeId)) continue;
    if ((node.kind ?? node.nodeId.split(":")[0]) === "concept") continue;
    if (seenNodes.has(node.nodeId)) continue;
    seenNodes.add(node.nodeId);
    const cloned = {
      ...node,
      origin: "live",
      indexed: false,
      searchedLive: true,
    };
    if (cloned.doc && typeof cloned.doc === "object") {
      cloned.doc = {
        ...cloned.doc,
        origin: "live",
        indexed: false,
        searchedLive: true,
      };
    }
    nodes.push(cloned);
  }
  const nodeIds = new Set(nodes.map((node) => node.nodeId));
  const edges = [];
  const seenEdges = new Set();
  for (const raw of builtEdges) {
    const edge = normalizeEdge(raw);
    if (!edge) continue;
    const fromId = edge.from.nodeId;
    const toId = edge.to.nodeId;
    if (!nodeIds.has(fromId) && !nodeIds.has(toId)) continue;
    if (!nodeIds.has(fromId) && !indexed.has(fromId)) continue;
    if (!nodeIds.has(toId) && !indexed.has(toId)) continue;
    const key =
      typeof edge.edgeId === "string" && edge.edgeId
        ? `id:${edge.edgeId}`
        : `k:${stableStringify([fromId, toId, edge.type, edge.relation ?? null])}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push(edge);
  }
  return { nodes, edges };
}

function nodeRecordKey(node) {
  if (!node || typeof node !== "object") return null;
  const candidates = [
    node.identity?.recordKey,
    node.attributes?.recordKey,
    node.doc?.recordKey,
    node.recordKey,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value) return value;
  }
  if (typeof node.nodeId === "string" && node.nodeId.startsWith("dataset:")) {
    return node.nodeId.slice("dataset:".length);
  }
  return null;
}

function encodedJsonBytes(value) {
  const text = JSON.stringify(value);
  return typeof TextEncoder === "function" ? new TextEncoder().encode(text).byteLength : text.length;
}

/**
 * Bound an overlay graph to the publication caps while keeping whole records
 * together and dropping only edges whose endpoints are absent. Returns the
 * bounded graph plus explicit truncation metadata for disclosure.
 */
export function boundOverlayGraph(overlay, indexedNodeIds, caps = {}) {
  const indexed = indexedNodeIds instanceof Set ? indexedNodeIds : new Set(indexedNodeIds || []);
  const allNodes = Array.isArray(overlay?.nodes) ? overlay.nodes : [];
  const allEdges = Array.isArray(overlay?.edges) ? overlay.edges : [];
  const maxNodes = Math.max(0, Number.isInteger(caps.nodes) ? caps.nodes : LIMITS.overlayNodes);
  const maxEdges = Math.max(0, Number.isInteger(caps.edges) ? caps.edges : LIMITS.overlayEdges);
  const maxBytes = Math.max(0, Number.isInteger(caps.bytes) ? caps.bytes : LIMITS.overlayBytes);

  const nodeIndex = new Map();
  allNodes.forEach((node, index) => {
    if (node && typeof node.nodeId === "string" && node.nodeId) nodeIndex.set(node.nodeId, index);
  });
  const parent = allNodes.map((_, index) => index);
  const find = (i) => {
    let root = i;
    while (parent[root] !== root) root = parent[root];
    while (parent[i] !== i) {
      const next = parent[i];
      parent[i] = root;
      i = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const byRecord = new Map();
  const hasRecordKey = new Array(allNodes.length).fill(false);
  allNodes.forEach((node, index) => {
    const key = nodeRecordKey(node);
    if (!key) return;
    hasRecordKey[index] = true;
    if (byRecord.has(key)) union(byRecord.get(key), index);
    else byRecord.set(key, index);
  });
  const normalizedEdges = [];
  const seenEdge = new Set();
  for (const raw of allEdges) {
    const edge = normalizeEdge(raw);
    if (!edge) continue;
    const key =
      typeof edge.edgeId === "string" && edge.edgeId
        ? `id:${edge.edgeId}`
        : `k:${stableStringify([
            edge.from.nodeId,
            edge.to.nodeId,
            edge.type,
            edge.relation ?? null,
          ])}`;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    normalizedEdges.push(edge);
    const fromIndex = nodeIndex.get(edge.from.nodeId);
    const toIndex = nodeIndex.get(edge.to.nodeId);
    if (fromIndex === undefined || toIndex === undefined) continue;
    // Attach key-less distribution nodes to their dataset record, but never
    // merge two distinct records via a cross-record edge.
    if (!hasRecordKey[fromIndex] || !hasRecordKey[toIndex]) union(fromIndex, toIndex);
  }

  const groups = new Map();
  allNodes.forEach((node, index) => {
    if (!node || typeof node.nodeId !== "string" || !node.nodeId) return;
    const root = find(index);
    if (!groups.has(root)) groups.set(root, { nodes: [], sources: new Set() });
    const group = groups.get(root);
    group.nodes.push(node);
    if (typeof node.source === "string" && node.source) group.sources.add(node.source);
  });
  const orderedGroups = [...groups.values()].sort((a, b) =>
    compareCodePoints(a.nodes[0]?.nodeId ?? "", b.nodes[0]?.nodeId ?? "")
  );

  const includedNodes = [];
  const includedIds = new Set();
  let truncated = false;
  let omittedGroups = 0;
  const omittedNodesBySource = new Map();
  for (const group of orderedGroups) {
    const candidateNodes = [...includedNodes, ...group.nodes];
    if (candidateNodes.length > maxNodes) {
      truncated = true;
      omittedGroups += 1;
      for (const nodeId of group.nodes.map((n) => n.nodeId)) includedIds.delete(nodeId);
      for (const source of group.sources) {
        omittedNodesBySource.set(source, (omittedNodesBySource.get(source) || 0) + group.nodes.length);
      }
      continue;
    }
    const candidateNodeIds = new Set(candidateNodes.map((n) => n.nodeId));
    const candidateEdges = [];
    for (const edge of normalizedEdges) {
      const fromId = edge.from.nodeId;
      const toId = edge.to.nodeId;
      if (!candidateNodeIds.has(fromId) && !indexed.has(fromId)) continue;
      if (!candidateNodeIds.has(toId) && !indexed.has(toId)) continue;
      if (!candidateNodeIds.has(fromId) && !candidateNodeIds.has(toId)) continue;
      candidateEdges.push(edge);
    }
    const reserve = 4096 + candidateNodes.length * 192 + candidateEdges.length * 128;
    const estimatedBytes = encodedJsonBytes({ nodes: candidateNodes, edges: candidateEdges }) + reserve;
    if (
      candidateEdges.length > maxEdges ||
      estimatedBytes > maxBytes
    ) {
      truncated = true;
      omittedGroups += 1;
      for (const source of group.sources) {
        omittedNodesBySource.set(source, (omittedNodesBySource.get(source) || 0) + group.nodes.length);
      }
      continue;
    }
    includedNodes.push(...group.nodes);
    for (const node of group.nodes) includedIds.add(node.nodeId);
  }

  const finalNodeIds = new Set(includedNodes.map((node) => node.nodeId));
  const includedEdges = [];
  for (const edge of normalizedEdges) {
    const fromId = edge.from.nodeId;
    const toId = edge.to.nodeId;
    if (!finalNodeIds.has(fromId) && !indexed.has(fromId)) continue;
    if (!finalNodeIds.has(toId) && !indexed.has(toId)) continue;
    if (!finalNodeIds.has(fromId) && !finalNodeIds.has(toId)) continue;
    includedEdges.push(edge);
  }
  if (includedNodes.length > maxNodes || includedEdges.length > maxEdges) truncated = true;
  return {
    nodes: includedNodes,
    edges: includedEdges,
    truncated,
    omittedGroups,
    omittedNodes: allNodes.length - includedNodes.length,
    omittedEdges: Math.max(0, normalizedEdges.length - includedEdges.length),
    omittedNodesBySource,
  };
}
