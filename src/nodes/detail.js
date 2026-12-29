// get_node detail assembly: one node, all direct incoming/outgoing typed edges,
// complete seven-type mappings with stable mapping IDs and data bindings,
// deterministic lossless cursor pagination, and explicit integrity markers.

import { Problem, b64urlEncode, b64urlDecode, stableStringify } from "../lib.js";
import { LIMITS } from "../questions/limits.js";

const SEVEN_TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];
const RELATIONS = new Set(["same", "related", "unresolved", "not-applicable"]);
const EDGE_TYPE_ORDER = [
  "maps_to",
  "has_distribution",
  "in_dataset",
  "has_field",
  "in_distribution",
  "broader",
  "narrower",
  "related",
  "duplicate_of",
];
const EDGE_TYPE_RANK = new Map(EDGE_TYPE_ORDER.map((type, index) => [type, index]));
const CURSOR_RE = /^[A-Za-z0-9_-]{1,2048}$/;
const COMPLETENESS_CAVEAT =
  "Complete only for all direct relationships recorded in the published snapshot and attached session overlay; not a claim of completeness for publisher catalogs or live portals, and coverage gaps are listed above.";

const ENCODER = new TextEncoder();

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

async function sha256HexText(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", ENCODER.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function codePointCompare(a, b) {
  const left = String(a ?? "");
  const right = String(b ?? "");
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function kindFromNodeId(nodeId) {
  if (typeof nodeId !== "string") return null;
  const prefix = nodeId.slice(0, nodeId.indexOf(":"));
  return ["concept", "dataset", "distribution", "field"].includes(prefix) ? prefix : null;
}

function normalizeStub(value) {
  if (isPlainObject(value)) {
    const nodeId = typeof value.nodeId === "string" ? value.nodeId : null;
    return {
      nodeId,
      kind: value.kind ?? kindFromNodeId(nodeId),
      label: typeof value.label === "string" ? value.label : value.label == null ? nodeId : String(value.label),
    };
  }
  const nodeId = typeof value === "string" ? value : null;
  return { nodeId, kind: kindFromNodeId(nodeId), label: nodeId };
}

function stubForNode(node) {
  return { nodeId: node.nodeId, kind: node.kind, label: node.label };
}

function endpointId(endpoint) {
  if (typeof endpoint === "string") return endpoint;
  if (isPlainObject(endpoint) && typeof endpoint.nodeId === "string") return endpoint.nodeId;
  return null;
}

function normalizeProvenance(raw, fallbackNode, sourcePath) {
  if (isPlainObject(raw)) {
    const out = cloneJson(raw);
    if (!out.basis) out.basis = "declared";
    return out;
  }
  const nodeProv = isPlainObject(fallbackNode && fallbackNode.provenance) ? fallbackNode.provenance : {};
  const out = {
    basis: nodeProv.basis || "declared",
    source: nodeProv.source ?? (fallbackNode && fallbackNode.source) ?? null,
    sourcePath: sourcePath ?? nodeProv.sourcePath ?? null,
  };
  if (nodeProv.retrievedAt) out.retrievedAt = nodeProv.retrievedAt;
  if (nodeProv.harvestedAt) out.harvestedAt = nodeProv.harvestedAt;
  if (nodeProv.probe) out.probe = cloneJson(nodeProv.probe);
  return out;
}

function provenanceParts(provenance) {
  const p = isPlainObject(provenance) ? provenance : {};
  return {
    basis: p.basis || null,
    source: p.source ?? null,
    sourcePath: p.sourcePath ?? null,
  };
}

function evidenceParts(evidence) {
  const e = isPlainObject(evidence) ? evidence : {};
  return {
    quote: typeof e.quote === "string" ? e.quote : null,
    quoteLanguage: e.quoteLanguage ?? null,
    sourcePath: e.sourcePath ?? null,
    retrievedAt: e.retrievedAt ?? null,
  };
}

function mappingKey(conceptType, relation, conceptId, evidence, provenance) {
  const e = evidenceParts(evidence);
  const p = provenanceParts(provenance);
  return [
    conceptType || "",
    relation || "",
    conceptId || "",
    e.quote || "",
    e.sourcePath || "",
    e.retrievedAt || "",
    p.basis || "",
    p.source || "",
    p.sourcePath || "",
  ].join("\u0000");
}

function looseMappingKey(conceptType, relation, conceptId) {
  return [conceptType || "", relation || "", conceptId || ""].join("\u0000");
}

async function deriveMappingId(nodeId, entry) {
  const e = evidenceParts(entry.evidence);
  const p = provenanceParts(entry.provenance);
  const material = [
    nodeId,
    entry.conceptType,
    entry.relation,
    entry.concept ? entry.concept.conceptId : null,
    e.quote,
    e.sourcePath,
    e.retrievedAt,
    p.basis,
    p.source,
    p.sourcePath,
  ];
  const hex = await sha256HexText(stableStringify(material));
  return `m_${hex.slice(0, 16)}`;
}

async function deriveEdgeId(snapshotId, edge, provenance, evidence) {
  const e = evidenceParts(evidence);
  const p = provenanceParts(provenance);
  const material = [
    snapshotId,
    endpointId(edge.from),
    endpointId(edge.to),
    edge.type ?? null,
    edge.relation ?? null,
    edge.conceptType ?? null,
    p.basis,
    p.source,
    p.sourcePath,
    e.quote,
  ];
  const hex = await sha256HexText(stableStringify(material));
  return `e_${hex.slice(0, 16)}`;
}

function rawMappingByType(node) {
  const mappings = node.mappings;
  if (isPlainObject(mappings)) {
    if (isPlainObject(mappings.byType)) return mappings.byType;
    if (SEVEN_TYPES.some((type) => Array.isArray(mappings[type]))) return mappings;
  }
  const attributes = isPlainObject(node.attributes) ? node.attributes : {};
  if (node.kind === "dataset" && isPlainObject(attributes.record) && isPlainObject(attributes.record.conceptMappings)) {
    return attributes.record.conceptMappings;
  }
  if (
    node.kind === "distribution" &&
    isPlainObject(attributes.distribution) &&
    isPlainObject(attributes.distribution.conceptMappings)
  ) {
    return attributes.distribution.conceptMappings;
  }
  return null;
}

function bindingForNode(node) {
  const attributes = isPlainObject(node.attributes) ? node.attributes : {};
  const record = isPlainObject(attributes.record) ? attributes.record : null;
  const distribution = isPlainObject(attributes.distribution) ? attributes.distribution : null;
  const recordKey =
    attributes.recordKey ??
    (record && record.key) ??
    (distribution && distribution.recordKey) ??
    attributes.record?.recordKey ??
    null;
  const distributionKey =
    attributes.distributionKey ??
    (distribution && distribution.key) ??
    (node.kind === "distribution" ? attributes.key : null) ??
    null;

  let datasetNodeId = null;
  let distributionNodeId = null;
  let fieldNodeId = null;
  if (node.kind === "dataset") {
    datasetNodeId = node.nodeId;
  } else if (node.kind === "distribution") {
    datasetNodeId = typeof recordKey === "string" && recordKey ? `dataset:${recordKey}` : null;
    distributionNodeId = node.nodeId;
  } else if (node.kind === "field") {
    datasetNodeId = typeof recordKey === "string" && recordKey ? `dataset:${recordKey}` : null;
    distributionNodeId =
      typeof distributionKey === "string" && distributionKey ? `distribution:${distributionKey}` : null;
    fieldNodeId = node.nodeId;
  }
  return {
    source: node.source ?? null,
    datasetNodeId,
    distributionNodeId,
    fieldNodeId,
    fieldPath: null,
  };
}

function completeBinding(rawBinding, fallback) {
  const raw = isPlainObject(rawBinding) ? cloneJson(rawBinding) : {};
  const base = isPlainObject(fallback) ? fallback : {};
  const pick = (key) => (raw[key] !== undefined ? raw[key] : base[key] !== undefined ? base[key] : null);
  return {
    ...raw,
    source: pick("source"),
    datasetNodeId: pick("datasetNodeId"),
    distributionNodeId: pick("distributionNodeId"),
    fieldNodeId: pick("fieldNodeId"),
    fieldPath: pick("fieldPath"),
    unit: pick("unit"),
    scope: pick("scope"),
    transformation: pick("transformation"),
    validationStatus: pick("validationStatus"),
  };
}

function bindingFromEntry(raw, node, provenance) {
  const nodeBase = bindingForNode(node);
  const entryPath = raw.path ?? raw.fieldPath ?? null;
  const evidencePath =
    isPlainObject(raw.evidence) && typeof raw.evidence.sourcePath === "string" ? raw.evidence.sourcePath : null;
  const columnPath = evidencePath && evidencePath.startsWith("columns[") ? evidencePath : null;
  const derived = {
    source: raw.source ?? provenance.source ?? nodeBase.source ?? null,
    datasetNodeId: raw.datasetNodeId ?? nodeBase.datasetNodeId ?? null,
    distributionNodeId: raw.distributionNodeId ?? nodeBase.distributionNodeId ?? null,
    fieldNodeId: raw.fieldNodeId ?? nodeBase.fieldNodeId ?? null,
    fieldPath: entryPath ?? columnPath ?? nodeBase.fieldPath ?? null,
    unit: raw.unit ?? null,
    scope: raw.scope ?? null,
    transformation: raw.transformation ?? null,
    validationStatus: raw.validationStatus ?? null,
  };
  if (isPlainObject(raw.binding)) return completeBinding(raw.binding, derived);
  return completeBinding(derived, derived);
}

async function buildMappings(node, snapshot, store) {
  if (node.kind === "concept") return { mappings: null, entries: [], byMappingKey: new Map(), byLooseKey: new Map() };
  const rawByType = rawMappingByType(node);
  const entries = [];
  const byMappingKey = new Map();
  const byLooseKey = new Map();
  const labelHydration = new Map();

  const hydratedLabel = async (conceptId) => {
    if (labelHydration.has(conceptId)) return labelHydration.get(conceptId);
    let label = null;
    try {
      const detail = await store.detail(snapshot, `concept:${conceptId}`);
      if (detail && detail.node && typeof detail.node.label === "string") label = detail.node.label;
    } catch {
      label = null;
    }
    labelHydration.set(conceptId, label);
    return label;
  };

  for (const type of SEVEN_TYPES) {
    const rawEntries = Array.isArray(rawByType && rawByType[type]) ? rawByType[type] : [];
    const normalizedForType = [];
    if (rawEntries.length === 0) {
      const provenance = normalizeProvenance(null, node, null);
      const entry = {
        conceptType: type,
        relation: "unresolved",
        concept: null,
        evidence: null,
        confidenceRule: "no-lexicon-evidence-v1",
        reason: node.kind === "field" ? "no-field-level-evidence" : "no-sufficient-evidence",
        provenance,
        binding: bindingFromEntry({}, node, provenance),
      };
      entry.mappingId = await deriveMappingId(node.nodeId, entry);
      normalizedForType.push(entry);
    } else {
      for (const raw of rawEntries) {
        if (!isPlainObject(raw)) continue;
        const relation = RELATIONS.has(raw.relation) ? raw.relation : "unresolved";
        let conceptId =
          raw.conceptId ??
          (isPlainObject(raw.concept) ? raw.concept.conceptId : null) ??
          (isPlainObject(raw.concept) && typeof raw.concept.nodeId === "string" && raw.concept.nodeId.startsWith("concept:")
            ? raw.concept.nodeId.slice("concept:".length)
            : null);
        let concept = null;
        if (["same", "related"].includes(relation) && typeof conceptId === "string" && conceptId.length > 0) {
          let label = isPlainObject(raw.concept) && typeof raw.concept.label === "string" ? raw.concept.label : null;
          if (!label) label = await hydratedLabel(conceptId);
          concept = {
            nodeId:
              (isPlainObject(raw.concept) && typeof raw.concept.nodeId === "string" && raw.concept.nodeId) ||
              `concept:${conceptId}`,
            conceptId,
            label: label ?? conceptId,
          };
        } else {
          conceptId = null;
        }
        const evidence = isPlainObject(raw.evidence) ? cloneJson(raw.evidence) : null;
        const provenance = normalizeProvenance(
          raw.provenance,
          node,
          evidence && evidence.sourcePath !== undefined ? evidence.sourcePath : raw.sourcePath
        );
        const entry = {
          conceptType: type,
          relation,
          concept,
          evidence,
          confidenceRule:
            raw.confidenceRule ??
            (relation === "unresolved" || relation === "not-applicable"
              ? "no-lexicon-evidence-v1"
              : "unspecified"),
          provenance,
          binding: bindingFromEntry(raw, node, provenance),
        };
        if (raw.reason !== undefined) entry.reason = raw.reason;
        if (raw.field !== undefined) entry.field = raw.field;
        if (raw.path !== undefined) entry.path = raw.path;
        if (raw.nodeId !== undefined) entry.nodeId = raw.nodeId;
        for (const key of [
          "source",
          "recordKey",
          "distributionKey",
          "unit",
          "scope",
          "transformation",
          "basis",
          "validationStatus",
          "sourcePath",
          "rawSourcePath",
        ]) {
          if (raw[key] !== undefined) entry[key] = raw[key];
        }
        const explicitId = typeof raw.mappingId === "string" && raw.mappingId ? raw.mappingId : null;
        entry.mappingId = explicitId || (await deriveMappingId(node.nodeId, entry));
        entry._explicitMappingId = Boolean(explicitId);
        normalizedForType.push(entry);
      }
    }
    for (const entry of normalizedForType) {
      entries.push(entry);
      const key = mappingKey(
        entry.conceptType,
        entry.relation,
        entry.concept ? entry.concept.conceptId : null,
        entry.evidence,
        entry.provenance
      );
      if (!byMappingKey.has(key)) byMappingKey.set(key, entry);
      const loose = looseMappingKey(
        entry.conceptType,
        entry.relation,
        entry.concept ? entry.concept.conceptId : null
      );
      if (!byLooseKey.has(loose)) byLooseKey.set(loose, entry);
    }
  }

  const counts = { same: 0, related: 0, unresolved: 0, notApplicable: 0 };
  for (const entry of entries) {
    if (entry.relation === "same") counts.same += 1;
    else if (entry.relation === "related") counts.related += 1;
    else if (entry.relation === "not-applicable") counts.notApplicable += 1;
    else counts.unresolved += 1;
  }

  const byType = {};
  for (const type of SEVEN_TYPES) {
    byType[type] = entries.filter((entry) => entry.conceptType === type);
  }
  return { mappings: { byType, counts }, entries, byMappingKey, byLooseKey };
}

function edgeProvenance(edge, node, mapping) {
  let provenance = isPlainObject(edge.provenance)
    ? cloneJson(edge.provenance)
    : isPlainObject(mapping && mapping.provenance)
      ? cloneJson(mapping.provenance)
      : normalizeProvenance(null, node, edge.sourcePath);
  if (!provenance.basis) provenance.basis = "declared";
  const evidence =
    isPlainObject(edge.evidence)
      ? cloneJson(edge.evidence)
      : isPlainObject(mapping && mapping.evidence)
        ? cloneJson(mapping.evidence)
        : null;
  if (evidence && provenance.evidence === undefined) provenance.evidence = cloneJson(evidence);
  return { provenance, evidence };
}

async function normalizeEdges(rawEdges, node, mappingIndex, snapshot, store) {
  const snapshotId = snapshot.snapshotId;
  const normalized = [];

  for (const rawEdge of rawEdges) {
    if (!isPlainObject(rawEdge)) continue;
    const from = normalizeStub(rawEdge.from);
    const to = normalizeStub(rawEdge.to);
    const type = typeof rawEdge.type === "string" ? rawEdge.type : "related";
    const fromId = from.nodeId;
    const toId = to.nodeId;
    const direction = fromId === node.nodeId ? "outbound" : toId === node.nodeId ? "inbound" : "outbound";

    let mapping = null;
    if (type === "maps_to") {
      const conceptId =
        isPlainObject(rawEdge.to) && typeof rawEdge.to.conceptId === "string"
          ? rawEdge.to.conceptId
          : typeof toId === "string" && toId.startsWith("concept:")
            ? toId.slice("concept:".length)
            : null;
      const rawProv = isPlainObject(rawEdge.provenance) ? rawEdge.provenance : null;
      const rawEvidence = isPlainObject(rawEdge.evidence)
        ? rawEdge.evidence
        : rawEdge.provenance && isPlainObject(rawEdge.provenance.evidence)
          ? rawEdge.provenance.evidence
          : null;
      const key = mappingKey(rawEdge.conceptType, rawEdge.relation, conceptId, rawEvidence, rawProv);
      mapping = mappingIndex.byMappingKey.get(key) || null;
      if (!mapping) {
        mapping = mappingIndex.byLooseKey.get(looseMappingKey(rawEdge.conceptType, rawEdge.relation, conceptId)) || null;
      }
    }

    const { provenance, evidence } = edgeProvenance(rawEdge, node, mapping);
    let edgeId = typeof rawEdge.edgeId === "string" && rawEdge.edgeId
      ? rawEdge.edgeId
      : await deriveEdgeId(snapshotId, { ...rawEdge, from, to, type }, provenance, evidence);

    const out = {
      edgeId,
      direction,
      type,
      from,
      to,
      status: "resolved",
      origin: rawEdge.origin === "live" ? "live" : "index",
      provenance,
    };
    if (rawEdge.relation !== undefined) out.relation = rawEdge.relation;
    if (rawEdge.conceptType !== undefined) out.conceptType = rawEdge.conceptType;
    else if (mapping) out.conceptType = mapping.conceptType;
    if (evidence !== null) out.evidence = evidence;
    if (rawEdge.status !== undefined && rawEdge.status !== "dangling") out.sourceStatus = rawEdge.status;

    if (type === "maps_to" && mapping) {
      if (mapping._explicitMappingId) {
        out.mappingId = mapping.mappingId;
      } else if (typeof rawEdge.mappingId === "string" && rawEdge.mappingId) {
        out.mappingId = rawEdge.mappingId;
        mapping.mappingId = rawEdge.mappingId;
      } else {
        out.mappingId = mapping.mappingId;
      }
      if (isPlainObject(rawEdge.binding)) {
        out.binding = completeBinding(rawEdge.binding, mapping.binding);
        mapping.binding = completeBinding(mapping.binding, out.binding);
      } else {
        out.binding = completeBinding(mapping.binding, mapping.binding);
      }
    } else if (type === "maps_to") {
      if (typeof rawEdge.mappingId === "string" && rawEdge.mappingId) out.mappingId = rawEdge.mappingId;
      else {
        const conceptId = typeof toId === "string" && toId.startsWith("concept:") ? toId.slice(8) : null;
        out.mappingId = await deriveMappingId(fromId || node.nodeId, {
          conceptType: rawEdge.conceptType ?? null,
          relation: rawEdge.relation ?? null,
          concept: conceptId ? { conceptId } : null,
          evidence,
          provenance,
        });
      }
      const base = bindingForNode(node);
      const derivedBinding = {
        source: provenance.source ?? base.source ?? null,
        datasetNodeId: from.kind === "dataset" ? fromId : base.datasetNodeId ?? null,
        distributionNodeId: from.kind === "distribution" ? fromId : base.distributionNodeId ?? null,
        fieldNodeId: from.kind === "field" ? fromId : base.fieldNodeId ?? null,
        fieldPath: evidence && typeof evidence.sourcePath === "string" ? evidence.sourcePath : null,
        unit: rawEdge.unit ?? null,
        scope: rawEdge.scope ?? null,
        transformation: rawEdge.transformation ?? null,
        validationStatus: rawEdge.validationStatus ?? null,
      };
      out.binding = completeBinding(rawEdge.binding, derivedBinding);
    }
    if (rawEdge.dangling === true) out._sourceDangling = true;
    normalized.push(out);
  }
  return normalized;
}

async function resolveDangling(edges, node, snapshot, store) {
  const ids = new Set();
  for (const edge of edges) {
    if (edge.from.nodeId && edge.from.nodeId !== node.nodeId) ids.add(edge.from.nodeId);
    if (edge.to.nodeId && edge.to.nodeId !== node.nodeId) ids.add(edge.to.nodeId);
  }
  let known = null;
  if (typeof store.existingNodeIds === "function") {
    try {
      const existing = await store.existingNodeIds(snapshot, [...ids]);
      known = new Set(Array.isArray(existing) ? existing : []);
      known.add(node.nodeId);
    } catch {
      known = null;
    }
  }
  const problems = [];
  for (const edge of edges) {
    const missingFrom = !edge.from.nodeId || (known && !known.has(edge.from.nodeId));
    const missingTo = !edge.to.nodeId || (known && !known.has(edge.to.nodeId));
    const otherId = edge.direction === "outbound" ? edge.to.nodeId : edge.from.nodeId;
    const otherStub = edge.direction === "outbound" ? edge.to : edge.from;
    let dangling = false;
    if (edge._sourceDangling) dangling = true;
    else if (!edge.from.nodeId || !edge.to.nodeId) dangling = true;
    else if (known && (missingFrom || missingTo)) dangling = true;
    if (!dangling) {
      delete edge._sourceDangling;
      continue;
    }
    delete edge._sourceDangling;
    edge.status = "dangling";
    edge.dangling = true;
    edge.danglingNodeId = otherId;
    problems.push({
      code: "dangling-edge",
      edgeId: edge.edgeId,
      nodeId: otherId,
      detail: `The edge target ${otherId ?? "(missing)"} is not present in the scoped snapshot/overlay.`,
    });
    edge._danglingOtherStub = otherStub;
  }
  return problems;
}

function edgeSortCompare(a, b) {
  const dirA = a.direction === "outbound" ? 0 : 1;
  const dirB = b.direction === "outbound" ? 0 : 1;
  if (dirA !== dirB) return dirA - dirB;
  const rankA = EDGE_TYPE_RANK.has(a.type) ? EDGE_TYPE_RANK.get(a.type) : 999;
  const rankB = EDGE_TYPE_RANK.has(b.type) ? EDGE_TYPE_RANK.get(b.type) : 999;
  if (rankA !== rankB) return rankA - rankB;
  const otherA = a.direction === "outbound" ? a.to.nodeId : a.from.nodeId;
  const otherB = b.direction === "outbound" ? b.to.nodeId : b.from.nodeId;
  const otherCompare = codePointCompare(otherA, otherB);
  if (otherCompare !== 0) return otherCompare;
  return codePointCompare(a.edgeId, b.edgeId);
}

function invalidCursor() {
  return new Problem(400, "invalid-handle", "Invalid handle", "The cursor is invalid or does not match the request.");
}

async function encodeCursor(nodeHash, handle, off) {
  const payload = { v: 1, k: "n", nh: nodeHash, sh: handle, off };
  const checksum = (await sha256HexText(stableStringify(payload))).slice(0, 16);
  return b64urlEncode(stableStringify({ ...payload, ck: checksum }));
}

async function decodeCursor(cursor, expectedNodeHash, handle, total) {
  if (typeof cursor !== "string" || !CURSOR_RE.test(cursor)) throw invalidCursor();
  let raw;
  try {
    raw = b64urlDecode(cursor);
  } catch {
    throw invalidCursor();
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw invalidCursor();
  }
  if (!isPlainObject(payload)) throw invalidCursor();
  const keys = Object.keys(payload).sort();
  const expectedKeys = ["ck", "k", "nh", "off", "sh", "v"];
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw invalidCursor();
  }
  if (payload.v !== 1 || payload.k !== "n") throw invalidCursor();
  if (payload.nh !== expectedNodeHash || payload.sh !== handle) throw invalidCursor();
  if (!Number.isInteger(payload.off) || payload.off < 0 || payload.off > total) throw invalidCursor();
  if (typeof payload.ck !== "string") throw invalidCursor();
  const { ck, ...rest } = payload;
  const expectedChecksum = (await sha256HexText(stableStringify(rest))).slice(0, 16);
  if (ck !== expectedChecksum) throw invalidCursor();
  return payload.off;
}

function unresolvedForDangling(edges, problems) {
  const problemByEdge = new Map(problems.map((problem) => [problem.edgeId, problem]));
  const unresolved = [];
  for (const edge of edges) {
    if (edge.status !== "dangling") continue;
    const problem = problemByEdge.get(edge.edgeId);
    const otherId = edge.danglingNodeId;
    const otherStub = edge._danglingOtherStub || null;
    unresolved.push({
      type: edge.type,
      from: edge.from,
      toExpected: {
        kind: otherStub && otherStub.kind ? otherStub.kind : kindFromNodeId(otherId),
        nodeId: otherId,
      },
      conceptType: edge.conceptType ?? null,
      relation: "unresolved",
      status: "unresolved",
      edgeId: edge.edgeId,
      evidence: edge.evidence ?? (edge.provenance && edge.provenance.evidence) ?? null,
      provenance: edge.provenance,
      reason: "dangling-target",
      detail: problem ? problem.detail : undefined,
    });
  }
  return unresolved;
}

function cleanEdgeForResponse(edge) {
  const out = { ...edge };
  delete out._danglingOtherStub;
  delete out._sourceDangling;
  delete out.sourceStatus;
  return out;
}

const FLATTEN_SKIP_KEYS = new Set([
  "conceptMappings",
  "mappings",
  "distributions",
  "key",
  "record",
  "distribution",
]);

function flattenPublishedAttributes(node, rawAttributes) {
  const attributes = isPlainObject(rawAttributes) ? cloneJson(rawAttributes) : {};
  if (node.kind === "dataset") {
    const record = isPlainObject(attributes.record) ? attributes.record : null;
    if (record) {
      for (const [key, value] of Object.entries(record)) {
        if (FLATTEN_SKIP_KEYS.has(key)) continue;
        if (attributes[key] === undefined) attributes[key] = cloneJson(value);
      }
      if (attributes.recordKey === undefined && typeof record.key === "string") {
        attributes.recordKey = record.key;
      }
    }
    if (attributes.source === undefined && node.source !== undefined) {
      attributes.source = node.source;
    }
    if (
      attributes.provenance === undefined &&
      isPlainObject(node.provenance)
    ) {
      // Preserve node provenance only when the published record had none.
      attributes.provenance = cloneJson(node.provenance);
    }
  } else if (node.kind === "distribution") {
    const distribution = isPlainObject(attributes.distribution) ? attributes.distribution : null;
    if (distribution) {
      for (const [key, value] of Object.entries(distribution)) {
        if (FLATTEN_SKIP_KEYS.has(key)) continue;
        const targetKey = key === "key" ? "distributionKey" : key;
        if (attributes[targetKey] === undefined) attributes[targetKey] = cloneJson(value);
      }
      if (attributes.distributionKey === undefined && typeof distribution.key === "string") {
        attributes.distributionKey = distribution.key;
      }
      if (attributes.recordKey === undefined && typeof distribution.recordKey === "string") {
        attributes.recordKey = distribution.recordKey;
      }
      if (
        attributes.source === undefined &&
        typeof distribution.source === "string" &&
        distribution.source
      ) {
        attributes.source = distribution.source;
      }
    }
    if (attributes.source === undefined && node.source !== undefined) {
      attributes.source = node.source;
    }
  }
  return attributes;
}

function buildNodeView(node, mappings) {
  const origin = node.origin === "live" ? "live" : "index";
  const indexed = origin === "live" ? false : true;
  const searchedLive = origin === "live" ? true : node.searchedLive === true;
  const attributes = flattenPublishedAttributes(node, node.attributes);
  const provenance = isPlainObject(node.provenance)
    ? cloneJson(node.provenance)
    : { basis: "declared", source: node.source ?? null, sourcePath: null };
  const view = {
    nodeId: node.nodeId,
    kind: node.kind,
    label: typeof node.label === "string" ? node.label : String(node.label ?? node.nodeId),
    labelLang: node.labelLang ?? null,
    origin,
    source: node.source ?? null,
    indexed,
    searchedLive,
    attributes,
    provenance,
    mappings,
  };
  if (node.identity !== undefined) view.identity = cloneJson(node.identity);
  return view;
}

export async function getNode(args, store) {
  if (!isPlainObject(args) || typeof args.nodeId !== "string" || typeof args.snapshot !== "string") {
    throw new Problem(400, "invalid-handle", "Invalid handle", "nodeId and snapshot are required handles.");
  }
  if (!store || typeof store.current !== "function" || typeof store.detail !== "function") {
    throw new Problem(500, "internal-error", "Internal error", "The snapshot store is unavailable.");
  }
  const snapshot = await store.current(args.snapshot);
  const detail = await store.detail(snapshot, args.nodeId);
  if (!detail || !detail.node) {
    throw new Problem(404, "node-not-found", "Node not found", "The requested node is not present in the referenced snapshot.");
  }

  const node = detail.node;
  const { mappings, entries, byMappingKey, byLooseKey } = await buildMappings(node, snapshot, store);
  const rawEdges = Array.isArray(detail.edges) ? detail.edges : [];
  let edges = await normalizeEdges(
    rawEdges,
    node,
    { byMappingKey, byLooseKey },
    snapshot,
    store
  );
  const problems = await resolveDangling(edges, node, snapshot, store);
  edges.sort(edgeSortCompare);
  for (const entry of entries) delete entry._explicitMappingId;

  const outbound = edges.filter((edge) => edge.direction === "outbound").length;
  const inbound = edges.filter((edge) => edge.direction === "inbound").length;
  const byType = {};
  for (const type of EDGE_TYPE_ORDER) {
    const count = edges.filter((edge) => edge.type === type).length;
    if (count > 0) byType[type] = count;
  }
  for (const edge of edges) {
    if (!EDGE_TYPE_RANK.has(edge.type)) byType[edge.type] = (byType[edge.type] || 0) + 1;
  }
  const unresolvedMappings = mappings
    ? entries.filter((entry) => entry.relation === "unresolved" || entry.relation === "not-applicable").length
    : 0;
  const unresolvedRelations = unresolvedForDangling(edges, problems);

  const nodeHash = (await sha256HexText(args.nodeId)).slice(0, 16);
  const cursor = args.cursor;
  const total = edges.length;
  let offset = 0;
  if (cursor !== undefined) {
    offset = await decodeCursor(cursor, nodeHash, snapshot.handle, total);
  }
  const pageLimit = LIMITS.pageSize;
  const pageEdges = edges.slice(offset, offset + pageLimit).map(cleanEdgeForResponse);
  const nextOffset = offset + pageEdges.length;
  const nextCursor = nextOffset < total ? await encodeCursor(nodeHash, snapshot.handle, nextOffset) : null;
  const pageTruncated = nextCursor !== null;

  let coverage = [];
  if (typeof store.coverage === "function") {
    try {
      const value = await store.coverage(snapshot);
      if (Array.isArray(value)) coverage = value;
    } catch {
      coverage = [];
    }
  }

  const completeness = {
    scope: snapshot.overlay ? "published-snapshot+session-overlay" : "published-snapshot",
    relationshipsComplete: problems.length === 0,
    pageTruncated,
    coverage,
    caveat: COMPLETENESS_CAVEAT,
  };
  if (problems.length > 0) completeness.integrity = { problems };

  return {
    version: 1,
    tool: "get_node",
    snapshot,
    node: buildNodeView(node, mappings),
    relationships: {
      edges: pageEdges,
      counts: {
        outbound,
        inbound,
        total,
        byType,
        unresolvedMappings,
        unresolvedRelations: unresolvedRelations.length,
      },
      unresolved: unresolvedRelations,
      page: {
        pageLimit,
        returned: pageEdges.length,
        nextCursor,
        pageTruncated,
      },
      ordering: "direction(outbound,inbound),typeRank,otherNodeId,edgeId",
      depth: 1,
      recursive: false,
    },
    completeness,
  };
}

export default getNode;
