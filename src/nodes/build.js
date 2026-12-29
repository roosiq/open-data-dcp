// Deterministic, synchronous, Worker-compatible graph builder for the
// immutable indexed node snapshot and live metadata overlays.
//
// Public API:
//   buildGraph(records, scheme = ontology) -> { nodes, edges }
//
// A scheme may carry an optional `snapshotId` string. The builder uses it in
// the canonical edge-id preimage so snapshot edges are content-addressed by the
// exact snapshot identity; live overlay builds without a scheme snapshotId use
// the empty string and stay deterministic in memory.
//
// No Node built-ins and no IO. SHA-256 is implemented locally so edge and field
// identities are available synchronously in Workers and Node.

import { ontology, normalizeScheme, getConceptIndex, mapFieldMetadata, CONCEPT_TYPES, DEFAULT_CONFIDENCE_RULE, EMPTY_CONFIDENCE_RULE } from "../questions/ontology.js";

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const TYPES = CONCEPT_TYPES;
const RELATION_LABELS = Object.freeze({
  same: "same",
  related: "related",
  unresolved: "unresolved",
  "not-applicable": "not-applicable",
});
const RELATION_RANK = Object.freeze({ same: 0, related: 1, unresolved: 2, "not-applicable": 3 });
const TYPE_RANK = Object.freeze({
  maps_to: 0,
  has_distribution: 1,
  in_dataset: 1,
  has_field: 2,
  in_distribution: 2,
  broader: 3,
  narrower: 3,
  related: 4,
  duplicate_of: 5,
});
const MAX_NEIGHBORS = 25;
const DEFAULT_DOC_TEXT_LIMIT = 1200;

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function utf8Bytes(value) {
  if (value instanceof Uint8Array) return value;
  return new TextEncoder().encode(String(value));
}

/** Synchronous SHA-256 over UTF-8 text or bytes, returned as lowercase hex. */
export function sha256Hex(value) {
  const bytes = utf8Bytes(value);
  const len = bytes.length;
  const bitLen = len * 8;
  const total = (((len + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(total - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  let hex = "";
  for (const byte of out) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function compareCodePoints(a, b) {
  if (a === b) return 0;
  let ai = 0;
  let bi = 0;
  while (ai < a.length && bi < b.length) {
    const ac = a.codePointAt(ai);
    const bc = b.codePointAt(bi);
    if (ac !== bc) return ac < bc ? -1 : 1;
    ai += ac > 0xffff ? 2 : 1;
    bi += bc > 0xffff ? 2 : 1;
  }
  if (ai < a.length) return 1;
  if (bi < b.length) return -1;
  return 0;
}

function compareStrings(a, b) {
  return compareCodePoints(String(a), String(b));
}

/** Canonical edge ID required by contracts/node-tools.md §5. */
export function canonicalEdgeId(
  snapshotId,
  fromNodeId,
  toNodeId,
  type,
  relation,
  conceptType,
  basis,
  source,
  sourcePath,
  quote,
) {
  const preimage = JSON.stringify([
    snapshotId ?? "",
    fromNodeId,
    toNodeId,
    type,
    relation ?? null,
    conceptType ?? null,
    basis ?? "declared",
    source ?? null,
    sourcePath ?? null,
    quote ?? null,
  ]);
  return `e_${sha256Hex(preimage).slice(0, 16)}`;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function clipText(value, limit) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text) return "";
  return text.length > limit ? text.slice(0, limit) : text;
}

function joinParts(parts, limit = DEFAULT_DOC_TEXT_LIMIT) {
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const text = part.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  const text = out.join(" ");
  return text.length > limit ? text.slice(0, limit) : text;
}

function labelOfConcept(concept) {
  if (!concept) return "";
  if (concept.prefLabel && typeof concept.prefLabel.en === "string") return concept.prefLabel.en;
  if (Array.isArray(concept.prefLabels) && concept.prefLabels.length) {
    return concept.prefLabels[0].value;
  }
  return concept.id;
}

function labelLangOfConcept(concept) {
  if (!concept) return null;
  if (Array.isArray(concept.prefLabels) && concept.prefLabels.length) {
    const en = concept.prefLabels.find((label) => label.language === "en");
    return (en ?? concept.prefLabels[0]).language ?? null;
  }
  return "en";
}

function normalizeLabelList(list) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const language = typeof entry.language === "string" ? entry.language : null;
    const value = typeof entry.value === "string" ? entry.value : typeof entry.label === "string" ? entry.label : "";
    if (!value.trim()) continue;
    const key = `${language ?? ""}\u0000${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = { language, value };
    if (entry.evidence && typeof entry.evidence === "object") label.evidence = cloneJson(entry.evidence);
    out.push(label);
  }
  return out;
}

function columnName(column) {
  if (typeof column === "string") return column;
  if (column && typeof column === "object") {
    if (typeof column.name === "string") return column.name;
    if (typeof column.fieldName === "string") return column.fieldName;
    if (typeof column.title === "string") return column.title;
  }
  return "";
}

function fieldKeyFor(distributionKey, ordinal, name) {
  const digest = sha256Hex(`${distributionKey}\u0000${ordinal}\u0000${name}`);
  return `f${digest.slice(0, 23)}`;
}

function mappingEvidence(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    quote: raw.quote,
    quoteLanguage: raw.quoteLanguage ?? null,
    sourcePath: raw.sourcePath,
    retrievedAt: raw.retrievedAt,
  };
}

function makeBinding(ctx, fieldPath = null) {
  return {
    source: ctx.source,
    datasetNodeId: ctx.datasetNodeId,
    distributionNodeId: ctx.distributionNodeId ?? null,
    fieldNodeId: ctx.fieldNodeId ?? null,
    fieldPath,
    unit: null,
    scope: null,
    transformation: null,
    validationStatus: "unverified",
    unavailable: ["unit", "scope", "transformation"],
  };
}

function mappingIdFor(nodeId, type, relation, conceptId, provenance, quote) {
  const preimage = JSON.stringify([
    nodeId,
    type,
    relation,
    conceptId ?? null,
    provenance.basis,
    provenance.source ?? null,
    provenance.sourcePath ?? null,
    quote ?? null,
  ]);
  return `m_${sha256Hex(preimage).slice(0, 16)}`;
}

function buildMappingSet(rawSet, ctx, options = {}) {
  const { schemeIndex, defaultUnresolvedReason = "no-sufficient-evidence", fieldPath = null } = options;
  const byType = {};
  const counts = { same: 0, related: 0, unresolved: 0, notApplicable: 0 };
  const entries = [];

  for (const type of TYPES) {
    let raws = Array.isArray(rawSet?.[type]) ? rawSet[type] : [];
    if (!raws.length) {
      raws = [
        {
          conceptType: type,
          relation: "unresolved",
          conceptId: null,
          evidence: null,
          confidenceRule: EMPTY_CONFIDENCE_RULE,
        },
      ];
    }
    const mapped = [];
    const seenIds = new Set();
    for (const raw of raws) {
      if (!raw || typeof raw !== "object") continue;
      let relation = RELATION_LABELS[raw.relation] ? raw.relation : "unresolved";
      let conceptId = relation === "same" || relation === "related" ? raw.conceptId ?? null : null;
      let evidence = relation === "same" || relation === "related" ? mappingEvidence(raw.evidence) : null;
      if ((relation === "same" || relation === "related") && (!conceptId || !evidence)) {
        // Invalid resolved input can never silently become an invented mapping.
        relation = "unresolved";
        conceptId = null;
        evidence = null;
      }
      const conceptDef = conceptId ? schemeIndex.byId.get(conceptId) : null;
      const concept = conceptId
        ? {
            nodeId: `concept:${conceptId}`,
            conceptId,
            label: conceptDef ? labelOfConcept(conceptDef) : conceptId,
          }
        : null;
      const provenance = {
        basis: "declared",
        source: ctx.source,
        sourcePath: evidence?.sourcePath ?? `conceptMappings.${type}`,
      };
      if (evidence?.retrievedAt) provenance.retrievedAt = evidence.retrievedAt;
      const confidenceRule =
        typeof raw.confidenceRule === "string" && raw.confidenceRule.trim()
          ? raw.confidenceRule
          : conceptId
            ? DEFAULT_CONFIDENCE_RULE
            : EMPTY_CONFIDENCE_RULE;
      const mappingId = mappingIdFor(
        ctx.nodeId,
        type,
        relation,
        conceptId,
        provenance,
        evidence?.quote ?? null,
      );
      if (seenIds.has(mappingId)) continue;
      seenIds.add(mappingId);
      const entry = {
        mappingId,
        conceptType: type,
        relation,
        concept,
        evidence,
        confidenceRule,
        provenance,
        binding: makeBinding(ctx, fieldPath),
      };
      if (relation === "unresolved" || relation === "not-applicable") {
        entry.reason =
          typeof raw.reason === "string" && raw.reason.trim()
            ? raw.reason
            : relation === "not-applicable"
              ? "not-applicable"
              : defaultUnresolvedReason;
      }
      mapped.push(entry);
    }
    mapped.sort(
      (a, b) =>
        (RELATION_RANK[a.relation] ?? 9) - (RELATION_RANK[b.relation] ?? 9) ||
        compareStrings(a.concept?.conceptId ?? "", b.concept?.conceptId ?? "") ||
        compareStrings(a.mappingId, b.mappingId),
    );
    byType[type] = mapped;
    for (const entry of mapped) {
      if (entry.relation === "same") counts.same += 1;
      else if (entry.relation === "related") counts.related += 1;
      else if (entry.relation === "not-applicable") counts.notApplicable += 1;
      else counts.unresolved += 1;
      entries.push(entry);
    }
  }
  return { mappings: { byType, counts }, entries };
}

function evidenceBackedSame(entries) {
  const ids = new Set();
  for (const entry of entries) {
    if (
      entry.relation === "same" &&
      entry.concept &&
      entry.evidence &&
      typeof entry.evidence.quote === "string" &&
      entry.evidence.quote.trim().length > 0
    ) {
      ids.add(entry.concept.conceptId);
    }
  }
  return [...ids].sort(compareStrings);
}

function mappedConceptIds(entries) {
  const ids = new Set();
  for (const entry of entries) {
    if ((entry.relation === "same" || entry.relation === "related") && entry.concept) {
      ids.add(entry.concept.conceptId);
    }
  }
  return [...ids].sort(compareStrings);
}

function resolvedConceptTypes(entries) {
  const types = new Set();
  for (const entry of entries) {
    if ((entry.relation === "same" || entry.relation === "related") && entry.concept) {
      types.add(entry.conceptType);
    }
  }
  return [...types].sort(compareStrings);
}

function mappingRelationsPresent(entries) {
  const relations = new Set();
  for (const entry of entries) relations.add(entry.relation);
  return [...relations].sort(compareStrings);
}

function geographyConceptIds(entries) {
  const ids = new Set();
  for (const entry of entries) {
    if (
      (entry.relation === "same" || entry.relation === "related") &&
      entry.conceptType === "geography" &&
      entry.concept
    ) {
      ids.add(entry.concept.conceptId);
    }
  }
  return [...ids].sort(compareStrings);
}

function docBase(node, extra = {}) {
  return {
    nodeId: node.nodeId,
    kind: node.kind,
    label: node.label,
    labelLang: node.labelLang,
    text: "",
    conceptIds: [],
    source: node.source,
    origin: "index",
    indexed: true,
    searchedLive: false,
    language: extra.language ?? node.labelLang ?? null,
    geography: extra.geography ?? [],
    format: extra.format ?? null,
    licenceStatus: extra.licenceStatus ?? null,
    conceptTypes: extra.conceptTypes ?? [],
    mappingRelations: extra.mappingRelations ?? [],
    mappedConceptIds: extra.mappedConceptIds ?? [],
    ...(extra.recordKey ? { recordKey: extra.recordKey } : {}),
    ...(extra.distributionKey ? { distributionKey: extra.distributionKey } : {}),
    ...(Number.isInteger(extra.columnOrdinal) ? { columnOrdinal: extra.columnOrdinal } : {}),
    ...(extra.name ? { name: extra.name } : {}),
    neighbors: [],
    neighborCount: 0,
  };
}

function distributionNodeId(distribution) {
  return `distribution:${distribution.key}`;
}

function datasetNodeId(record) {
  return `dataset:${record.key}`;
}

function fieldNodeId(distributionKey, fieldKey) {
  return `field:${distributionKey}#${fieldKey}`;
}

function recordWithoutDistributions(record) {
  const copy = { ...record };
  delete copy.distributions;
  return copy;
}

function collectRecordText(record) {
  const parts = [
    clipText(record.title, 400),
    clipText(record.description, 600),
    Array.isArray(record.keywords) ? clipText(record.keywords.join(" "), 400) : "",
    Array.isArray(record.themes) ? clipText(record.themes.join(" "), 200) : "",
    clipText(record.publisher, 200),
  ];
  if (Array.isArray(record.localizedMetadata)) {
    for (const entry of record.localizedMetadata) {
      if (!entry || typeof entry !== "object") continue;
      parts.push(clipText(entry.title, 200));
      parts.push(clipText(entry.description, 300));
      if (Array.isArray(entry.keywords)) parts.push(clipText(entry.keywords.join(" "), 200));
    }
  }
  return joinParts(parts);
}

function collectDistributionText(distribution) {
  const parts = [
    clipText(distribution.title, 400),
    clipText(distribution.description, 400),
    clipText(distribution.format, 80),
    clipText(distribution.mediaType, 80),
    clipText(distribution.language, 40),
  ];
  if (Array.isArray(distribution.localizedMetadata)) {
    for (const entry of distribution.localizedMetadata) {
      if (!entry || typeof entry !== "object") continue;
      parts.push(clipText(entry.title, 200));
      parts.push(clipText(entry.description, 200));
      if (Array.isArray(entry.keywords)) parts.push(clipText(entry.keywords.join(" "), 200));
    }
  }
  if (Array.isArray(distribution.columns)) {
    for (const column of distribution.columns) {
      if (typeof column === "string") {
        parts.push(clipText(column, 120));
      } else if (column && typeof column === "object") {
        parts.push(clipText(column.name, 120));
        parts.push(clipText(column.title, 120));
        parts.push(clipText(column.description, 160));
        parts.push(clipText(column.dataType, 60));
      }
    }
  }
  return joinParts(parts);
}

function collectFieldText(column) {
  if (typeof column === "string") return clipText(column, 300);
  if (!column || typeof column !== "object") return "";
  return joinParts([
    clipText(column.name, 120),
    clipText(column.title, 120),
    clipText(column.description, 300),
    clipText(column.dataType, 60),
  ], 600);
}

function collectConceptText(concept) {
  const parts = [clipText(labelOfConcept(concept), 200), concept.type, concept.id];
  for (const label of [...(concept.prefLabels ?? []), ...(concept.altLabels ?? [])]) {
    parts.push(clipText(label.value, 160));
  }
  return joinParts(parts);
}

function columnPathMatches(sourcePath, ordinal) {
  if (typeof sourcePath !== "string") return false;
  return sourcePath === `columns[${ordinal}]` || sourcePath.startsWith(`columns[${ordinal}].`);
}

function fieldRawMappings(rawSet, ordinal, distribution = null, scheme = ontology, options = {}) {
  const out = {};
  let columnMappings = null;
  if (distribution) {
    columnMappings = mapFieldMetadata(distribution, ordinal, scheme, options);
  }
  for (const type of TYPES) {
    const list = Array.isArray(rawSet?.[type]) ? rawSet[type] : [];
    const merged = new Map();
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.relation !== "same" && entry.relation !== "related") continue;
      if (!columnPathMatches(entry.evidence?.sourcePath, ordinal)) continue;
      merged.set(`${type}:${entry.conceptId}:${entry.relation}`, entry);
    }
    if (columnMappings) {
      for (const entry of Array.isArray(columnMappings[type]) ? columnMappings[type] : []) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.relation !== "same" && entry.relation !== "related") continue;
        merged.set(`${type}:${entry.conceptId}:${entry.relation}`, entry);
      }
    }
    out[type] = [...merged.values()];
  }
  return out;
}

function buildNodeLabel(kind, data) {
  if (kind === "concept") return labelOfConcept(data);
  if (kind === "field") return columnName(data);
  if (kind === "distribution") {
    return typeof data.title === "string" && data.title.trim() ? data.title : data.key;
  }
  return typeof data.title === "string" && data.title.trim() ? data.title : data.key;
}

/**
 * Build the canonical node/edge graph for MetadataRecords and an ontology.
 * Synchronous and deterministic; performs no IO and fetches no rows.
 */
export function buildGraph(records, scheme = ontology) {
  if (!Array.isArray(records)) throw new TypeError("buildGraph requires an array of records");
  const snapshotId = typeof scheme?.snapshotId === "string" ? scheme.snapshotId : "";
  const normalizedScheme = normalizeScheme(scheme);
  const schemeIndex = getConceptIndex(normalizedScheme);
  const nodes = new Map();
  const pendingEdges = [];

  const addNode = (node) => {
    if (nodes.has(node.nodeId)) {
      throw new Error(`duplicate nodeId: ${node.nodeId}`);
    }
    nodes.set(node.nodeId, node);
  };

  const addMappingEdges = (nodeId, mappingSet) => {
    for (const type of TYPES) {
      for (const entry of mappingSet.byType[type] ?? []) {
        if (!entry.concept) continue;
        pendingEdges.push({
          type: "maps_to",
          fromId: nodeId,
          toId: entry.concept.nodeId,
          relation: entry.relation,
          conceptType: entry.conceptType,
          evidence: entry.evidence,
          provenance: entry.provenance,
          mappingId: entry.mappingId,
          binding: entry.binding,
        });
      }
    }
  };

  // Concept nodes always come from the published scheme, never from row data.
  for (let i = 0; i < normalizedScheme.concepts.length; i += 1) {
    const concept = normalizedScheme.concepts[i];
    if (!concept || typeof concept.id !== "string") continue;
    const nodeId = `concept:${concept.id}`;
    const label = buildNodeLabel("concept", concept);
    const prefLabels = normalizeLabelList(concept.prefLabels ?? concept.prefLabel);
    const altLabels = normalizeLabelList(concept.altLabels ?? concept.altLabel);
    const attributes = {
      conceptId: concept.id,
      conceptType: concept.type,
      prefLabels,
      altLabels,
      externalMatches: Array.isArray(concept.externalMatches) ? cloneJson(concept.externalMatches) : [],
      ontologyVersion: normalizedScheme.version,
    };
    const provenance = {
      basis: "declared",
      source: "ontology",
      sourcePath: `ontology.json#concepts[${i}]`,
      ...(typeof normalizedScheme.generatedAt === "string"
        ? { retrievedAt: normalizedScheme.generatedAt }
        : {}),
    };
    const node = {
      nodeId,
      kind: "concept",
      label,
      labelLang: labelLangOfConcept(concept),
      identity: { conceptId: concept.id },
      attributes,
      mappings: null,
      provenance,
      source: "ontology",
      origin: "index",
      indexed: true,
      searchedLive: false,
      doc: null,
    };
    node.doc = {
      ...docBase(node, {
        language: node.labelLang,
        geography: concept.type === "geography" ? [concept.id] : [],
        conceptTypes: [concept.type],
      }),
      text: collectConceptText(concept),
      conceptIds: [concept.id],
    };
    addNode(node);
    for (const link of ["broader", "narrower", "related"]) {
      const targets = Array.isArray(concept[link]) ? concept[link] : [];
      for (const target of targets) {
        if (!schemeIndex.byId.has(target)) continue;
        pendingEdges.push({
          type: link,
          fromId: nodeId,
          toId: `concept:${target}`,
          relation: null,
          conceptType: null,
          evidence: null,
          provenance: {
            basis: "declared",
            source: "ontology",
            sourcePath: `ontology.json#concepts[${i}].${link}`,
          },
        });
      }
    }
  }

  const sortedRecords = records.slice().sort((a, b) => compareStrings(a.key, b.key));
  for (const record of sortedRecords) {
    if (!record || typeof record.key !== "string" || !record.key) continue;
    const datasetId = datasetNodeId(record);
    const datasetLabel = buildNodeLabel("dataset", record);
    const datasetLang = typeof record.language === "string" ? record.language : null;
    const datasetSource = record.source ?? null;
    const recordPath = typeof record.rawSourcePath === "string" && record.rawSourcePath
      ? record.rawSourcePath
      : `record:${record.key}`;
    const datasetCtx = {
      nodeId: datasetId,
      source: datasetSource,
      datasetNodeId: datasetId,
      distributionNodeId: null,
      fieldNodeId: null,
    };
    const datasetMappings = buildMappingSet(record.conceptMappings, datasetCtx, { schemeIndex });
    const datasetEntries = datasetMappings.entries;
    const datasetProvenance = {
      basis: "declared",
      source: datasetSource,
      sourcePath: recordPath,
      ...(typeof record.harvestedAt === "string" ? { harvestedAt: record.harvestedAt } : {}),
    };
    const datasetNode = {
      nodeId: datasetId,
      kind: "dataset",
      label: datasetLabel,
      labelLang: datasetLang,
      identity: { recordKey: record.key },
      attributes: {
        recordKey: record.key,
        record: recordWithoutDistributions(record),
      },
      mappings: datasetMappings.mappings,
      provenance: datasetProvenance,
      source: datasetSource,
      origin: "index",
      indexed: true,
      searchedLive: false,
      doc: null,
    };
    datasetNode.doc = {
      ...docBase(datasetNode, {
        language: datasetLang,
        licenceStatus: record.licenceClaim?.status ?? null,
        conceptIds: evidenceBackedSame(datasetEntries),
        conceptTypes: resolvedConceptTypes(datasetEntries),
        mappingRelations: mappingRelationsPresent(datasetEntries),
        mappedConceptIds: mappedConceptIds(datasetEntries),
        geography: geographyConceptIds(datasetEntries),
        recordKey: record.key,
      }),
      conceptIds: evidenceBackedSame(datasetEntries),
      text: collectRecordText(record),
    };
    addNode(datasetNode);
    addMappingEdges(datasetId, datasetMappings.mappings);

    if (Array.isArray(record.duplicateOf)) {
      for (const targetKey of record.duplicateOf) {
        if (typeof targetKey !== "string" || !targetKey) continue;
        pendingEdges.push({
          type: "duplicate_of",
          fromId: datasetId,
          toId: `dataset:${targetKey}`,
          relation: null,
          conceptType: null,
          evidence: null,
          provenance: datasetProvenance,
        });
      }
    }

    const distributions = Array.isArray(record.distributions) ? record.distributions : [];
    for (let di = 0; di < distributions.length; di += 1) {
      const distribution = distributions[di];
      if (!distribution || typeof distribution.key !== "string" || !distribution.key) continue;
      const distributionId = distributionNodeId(distribution);
      const distPath = `${recordPath}#distributions[${di}]`;
      const distLang =
        typeof distribution.language === "string"
          ? distribution.language
          : datasetLang;
      const distMappings = buildMappingSet(
        distribution.conceptMappings,
        {
          nodeId: distributionId,
          source: datasetSource,
          datasetNodeId: datasetId,
          distributionNodeId: distributionId,
          fieldNodeId: null,
        },
        { schemeIndex },
      );
      const distEntries = distMappings.entries;
      const distProvenance = {
        basis: "declared",
        source: datasetSource,
        sourcePath: distPath,
        ...(typeof record.harvestedAt === "string" ? { harvestedAt: record.harvestedAt } : {}),
      };
      const distributionNode = {
        nodeId: distributionId,
        kind: "distribution",
        label: buildNodeLabel("distribution", distribution),
        labelLang: distLang,
        identity: { recordKey: record.key, distributionKey: distribution.key },
        attributes: {
          recordKey: distribution.recordKey ?? record.key,
          distribution: cloneJson(distribution),
        },
        mappings: distMappings.mappings,
        provenance: distProvenance,
        source: datasetSource,
        origin: "index",
        indexed: true,
        searchedLive: false,
        doc: null,
      };
      distributionNode.doc = {
        ...docBase(distributionNode, {
          language: distLang,
          format: distribution.format ?? null,
          licenceStatus: distribution.licenceClaim?.status ?? null,
          conceptTypes: resolvedConceptTypes(distEntries),
          mappingRelations: mappingRelationsPresent(distEntries),
          mappedConceptIds: mappedConceptIds(distEntries),
          geography: geographyConceptIds(distEntries),
          recordKey: record.key,
          distributionKey: distribution.key,
        }),
        conceptIds: evidenceBackedSame(distEntries),
        text: collectDistributionText(distribution),
      };
      addNode(distributionNode);
      addMappingEdges(distributionId, distMappings.mappings);

      pendingEdges.push({
        type: "has_distribution",
        fromId: datasetId,
        toId: distributionId,
        relation: null,
        conceptType: null,
        evidence: null,
        provenance: distProvenance,
      });
      pendingEdges.push({
        type: "in_dataset",
        fromId: distributionId,
        toId: datasetId,
        relation: null,
        conceptType: null,
        evidence: null,
        provenance: distProvenance,
      });

      const columns = Array.isArray(distribution.columns) ? distribution.columns : [];
      for (let ci = 0; ci < columns.length; ci += 1) {
        const column = columns[ci];
        const name = columnName(column);
        if (!name) continue;
        const fieldKey = fieldKeyFor(distribution.key, ci, name);
        const fieldId = fieldNodeId(distribution.key, fieldKey);
        const fieldPath = `columns[${ci}]`;
        const fieldMappings = buildMappingSet(
          fieldRawMappings(
            distribution.conceptMappings,
            ci,
            distribution,
            normalizedScheme,
            typeof record.harvestedAt === "string" ? { retrievedAt: record.harvestedAt } : {},
          ),
          {
            nodeId: fieldId,
            source: datasetSource,
            datasetNodeId: datasetId,
            distributionNodeId: distributionId,
            fieldNodeId: fieldId,
          },
          {
            schemeIndex,
            defaultUnresolvedReason: "no-field-level-evidence",
            fieldPath,
          },
        );
        const fieldEntries = fieldMappings.entries;
        const fieldProvenance = {
          basis: "declared",
          source: datasetSource,
          sourcePath: `${distPath}.columns[${ci}]`,
          ...(typeof record.harvestedAt === "string" ? { harvestedAt: record.harvestedAt } : {}),
        };
        const fieldNode = {
          nodeId: fieldId,
          kind: "field",
          label: name,
          labelLang: null,
          identity: {
            recordKey: record.key,
            distributionKey: distribution.key,
            fieldKey,
            columnOrdinal: ci,
            name,
          },
          attributes: {
            recordKey: record.key,
            distributionKey: distribution.key,
            fieldKey,
            columnOrdinal: ci,
            name,
            declared: true,
            columnMetadata: cloneJson(column),
          },
          mappings: fieldMappings.mappings,
          provenance: fieldProvenance,
          source: datasetSource,
          origin: "index",
          indexed: true,
          searchedLive: false,
          doc: null,
        };
        fieldNode.doc = {
          ...docBase(fieldNode, {
            language: distLang,
            format: distribution.format ?? null,
            licenceStatus: null,
            conceptTypes: resolvedConceptTypes(fieldEntries),
            mappingRelations: mappingRelationsPresent(fieldEntries),
            mappedConceptIds: mappedConceptIds(fieldEntries),
            geography: geographyConceptIds(fieldEntries),
            recordKey: record.key,
            distributionKey: distribution.key,
            columnOrdinal: ci,
            name,
          }),
          conceptIds: evidenceBackedSame(fieldEntries),
          text: collectFieldText(column),
        };
        addNode(fieldNode);
        addMappingEdges(fieldId, fieldMappings.mappings);

        pendingEdges.push({
          type: "has_field",
          fromId: distributionId,
          toId: fieldId,
          relation: null,
          conceptType: null,
          evidence: null,
          provenance: fieldProvenance,
        });
        pendingEdges.push({
          type: "in_distribution",
          fromId: fieldId,
          toId: distributionId,
          relation: null,
          conceptType: null,
          evidence: null,
          provenance: fieldProvenance,
        });
      }
    }
  }

  const edgeMap = new Map();
  const incidence = new Map();
  const addIncidence = (nodeId, edgeId) => {
    let list = incidence.get(nodeId);
    if (!list) {
      list = [];
      incidence.set(nodeId, list);
    }
    list.push(edgeId);
  };

  for (const pending of pendingEdges) {
    const fromNode = nodes.get(pending.fromId);
    const toNode = nodes.get(pending.toId);
    if (!fromNode || !toNode) {
      // Concept targets excluded from a live-only scheme are not emitted as dangling edges.
      if (pending.type === "maps_to") continue;
      throw new Error(`dangling edge target for ${pending.type}: ${pending.fromId} -> ${pending.toId}`);
    }
    const provenance = pending.provenance ?? {
      basis: "declared",
      source: pending.source ?? null,
      sourcePath: null,
    };
    const edgeId = canonicalEdgeId(
      snapshotId,
      pending.fromId,
      pending.toId,
      pending.type,
      pending.relation,
      pending.conceptType,
      provenance.basis ?? "declared",
      provenance.source ?? null,
      provenance.sourcePath ?? null,
      pending.evidence?.quote ?? null,
    );
    if (edgeMap.has(edgeId)) continue;
    const edge = {
      edgeId,
      type: pending.type,
      from: { nodeId: fromNode.nodeId, kind: fromNode.kind, label: fromNode.label },
      to: { nodeId: toNode.nodeId, kind: toNode.kind, label: toNode.label },
      status: "resolved",
      origin: "index",
      evidence: pending.evidence ?? null,
      provenance: pending.type === "maps_to"
        ? { ...provenance, evidence: pending.evidence ?? null }
        : provenance,
    };
    if (pending.type === "maps_to") {
      edge.relation = pending.relation;
      edge.conceptType = pending.conceptType;
      edge.mappingId = pending.mappingId;
      edge.binding = pending.binding;
    }
    edgeMap.set(edgeId, edge);
    addIncidence(pending.fromId, edgeId);
    if (pending.toId !== pending.fromId) addIncidence(pending.toId, edgeId);
  }

  const sortedEdges = [...edgeMap.values()].sort((a, b) => compareStrings(a.edgeId, b.edgeId));

  // Add bounded lightweight neighbors to every compact doc.
  for (const node of nodes.values()) {
    const incidentIds = [...new Set(incidence.get(node.nodeId) ?? [])];
    const incidentEdges = incidentIds.map((id) => edgeMap.get(id)).filter(Boolean);
    incidentEdges.sort(
      (a, b) =>
        (TYPE_RANK[a.type] ?? 9) - (TYPE_RANK[b.type] ?? 9) ||
        compareStrings(otherNodeId(a, node.nodeId), otherNodeId(b, node.nodeId)) ||
        compareStrings(a.edgeId, b.edgeId),
    );
    node.doc.neighborCount = incidentEdges.length;
    node.doc.neighbors = incidentEdges.slice(0, MAX_NEIGHBORS).map((edge) => ({
      type: edge.type,
      relation: edge.relation ?? null,
      from: { nodeId: edge.from.nodeId },
      to: { nodeId: edge.to.nodeId },
      evidence:
        edge.type === "maps_to" && edge.evidence && typeof edge.evidence.quote === "string"
          ? { quote: edge.evidence.quote }
          : {},
      edgeId: edge.edgeId,
    }));
  }

  const sortedNodes = [...nodes.values()].sort((a, b) => compareStrings(a.nodeId, b.nodeId));
  return { nodes: sortedNodes, edges: sortedEdges };
}

function otherNodeId(edge, nodeId) {
  if (edge.from.nodeId === edge.to.nodeId) return nodeId;
  return edge.from.nodeId === nodeId ? edge.to.nodeId : edge.from.nodeId;
}

export const BUILD_LIMITS = Object.freeze({
  maxShardBytes: 1048576,
  maxDocShards: 6,
  maxNeighbors: MAX_NEIGHBORS,
});
