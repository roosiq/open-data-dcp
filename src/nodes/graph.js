// Typed, depth-1 graph expansion lane for hybrid node search.
//
// Public API (stable, synchronous, pure):
//   graph(seedIds, edges, eligibleIds) -> ranked [{ nodeId, score, rank, seedNodeId, viaNodeId, relation, relationPriority, ... }]
//   RELATION_PRIORITY / RELATION_ORDER declarations
//   compareCodePoints(a, b)
//
// Contract notes (specs/001-open-data-questions/contracts/node-tools.md §4):
//   - Direct edges only, depth 1, never recursive; cycles are safe by construction.
//   - Edge priority (desc-as-listed): maps_to > has_distribution|in_dataset >
//     has_field|in_distribution > broader|narrower > related > duplicate_of.
//   - maps_to expands only for relation === "same" with non-empty evidence quote
//     (top-level `edge.evidence` or `edge.provenance.evidence`).
//   - Per seed: <= 25 neighbors; overall <= 100 expanded nodes.
//   - Neighbors must be in eligibleIds when supplied; non-eligible/dangling
//     endpoints are skipped deterministically, never traversed.
//   - Neighbor choice within a seed: relation priority asc, then nodeId
//     code-point asc. Neighbor reachable from multiple seeds keeps the earliest
//     seed (highest seed priority).
//   - Final lane order: seed priority desc (input seed order), relation priority
//     asc, neighbor nodeId ascending; top 200.
//   - `score` is a deterministic ordering coordinate encoding seed priority and
//     relation priority, not an RRF or probability score.
//   - Cap disclosures are non-enumerable array props: `.gaps` (includes
//     "graph-expansion-cap"), `.expandedNodesIsLowerBound`, `.truncated`,
//     `.danglingEdges`.
//   - `edges` entries: { type, from: {nodeId,...}|string, to: {nodeId,...}|string,
//     relation?, evidence?, provenance?, edgeId?, ... }.

import { LIMITS } from "../questions/limits.js";

export const MAX_SEED_NEIGHBORS = LIMITS.graphNeighbors;
export const MAX_EXPANDED_NODES = LIMITS.graphNodes;
export const MAX_BRANCH_RESULTS = 200;

export const RELATION_ORDER = Object.freeze([
  "maps_to",
  "has_distribution",
  "in_dataset",
  "has_field",
  "in_distribution",
  "broader",
  "narrower",
  "related",
  "duplicate_of",
]);

export const RELATION_PRIORITY = Object.freeze({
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

const RELATION_PRIORITY_COUNT = 6;

const COMPACT_META_KEYS = Object.freeze([
  "kind",
  "label",
  "labelLang",
  "source",
  "origin",
  "indexed",
  "searchedLive",
]);

/** Unicode code-point ascending comparison for stable ties. */
export function compareCodePoints(a, b) {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  let ai = 0;
  let bi = 0;
  while (ai < al && bi < bl) {
    const ac = a.codePointAt(ai);
    const bc = b.codePointAt(bi);
    if (ac !== bc) return ac < bc ? -1 : 1;
    ai += ac > 0xffff ? 2 : 1;
    bi += bc > 0xffff ? 2 : 1;
  }
  if (ai < al) return 1;
  if (bi < bl) return -1;
  return 0;
}

function endpointId(endpoint) {
  if (typeof endpoint === "string") return endpoint.length > 0 ? endpoint : null;
  if (endpoint && typeof endpoint === "object") {
    return typeof endpoint.nodeId === "string" && endpoint.nodeId.length > 0
      ? endpoint.nodeId
      : null;
  }
  return null;
}

function endpointStub(endpoint) {
  return endpoint && typeof endpoint === "object" ? endpoint : null;
}

function kindFromNodeId(nodeId) {
  if (typeof nodeId !== "string") return null;
  const colon = nodeId.indexOf(":");
  if (colon <= 0) return null;
  const prefix = nodeId.slice(0, colon);
  return prefix === "concept" ||
    prefix === "dataset" ||
    prefix === "distribution" ||
    prefix === "field"
    ? prefix
    : null;
}

function hasEvidenceQuote(edge) {
  if (!edge || typeof edge !== "object") return false;
  const candidates = [
    edge.evidence,
    edge.provenance && edge.provenance.evidence,
  ];
  return candidates.some(
    (evidence) =>
      evidence &&
      typeof evidence === "object" &&
      typeof evidence.quote === "string" &&
      evidence.quote.trim().length > 0,
  );
}

function expandable(edge) {
  if (!edge || typeof edge !== "object") return false;
  if (typeof edge.type !== "string") return false;
  if (!Object.prototype.hasOwnProperty.call(RELATION_PRIORITY, edge.type)) {
    return false;
  }
  if (edge.type === "maps_to") {
    return edge.relation === "same" && hasEvidenceQuote(edge);
  }
  return true;
}

function edgeTieKey(edge) {
  const edgeId =
    edge && typeof edge.edgeId === "string" ? edge.edgeId : "";
  return `${edge && edge.type ? edge.type : ""}\u0000${edgeId}`;
}

function copyStubMetadata(stub, target) {
  if (!stub || typeof stub !== "object") return;
  for (const key of COMPACT_META_KEYS) {
    if (stub[key] !== undefined) target[key] = stub[key];
  }
  if (target.kind === undefined) {
    const kind = kindFromNodeId(target.nodeId);
    if (kind) target.kind = kind;
  }
}

function normalizeSeeds(seedIds) {
  const seeds = [];
  const seen = new Set();
  if (seedIds === null || seedIds === undefined) return seeds;
  if (
    typeof seedIds !== "string" &&
    typeof seedIds[Symbol.iterator] !== "function"
  ) {
    return seeds;
  }
  const iterable =
    typeof seedIds === "string" ? [seedIds] : seedIds;
  for (const entry of iterable) {
    const nodeId = endpointId(entry);
    if (!nodeId || seen.has(nodeId)) continue;
    seen.add(nodeId);
    seeds.push({
      nodeId,
      inputScore:
        entry && typeof entry === "object" && Number.isFinite(entry.score)
          ? entry.score
          : null,
    });
  }
  return seeds;
}

function decorate(array, { gaps, truncated, expandedNodesIsLowerBound, danglingEdges }) {
  Object.defineProperties(array, {
    gaps: { value: Object.freeze([...new Set(gaps)]), enumerable: false },
    truncated: { value: truncated, enumerable: false },
    expandedNodesIsLowerBound: {
      value: expandedNodesIsLowerBound,
      enumerable: false,
    },
    danglingEdges: { value: danglingEdges, enumerable: false },
  });
  return array;
}

/**
 * Expand direct typed edges from prioritized seeds.
 * @param {Iterable<string|{nodeId:string,score?:number}>} seedIds seed priority order
 * @param {Array<object>} edges snapshot edges
 * @param {Set<string>|Iterable<string>|null|undefined} eligibleIds eligible node IDs
 * @returns {Array<object>} ranked graph lane hits (<= 200)
 */
export function graph(seedIds, edges, eligibleIds) {
  const seeds = normalizeSeeds(seedIds);
  const gaps = [];
  const eligible =
    eligibleIds instanceof Set
      ? eligibleIds
      : eligibleIds && typeof eligibleIds[Symbol.iterator] === "function"
        ? new Set(eligibleIds)
        : null;

  if (seeds.length === 0 || !Array.isArray(edges) || edges.length === 0) {
    return decorate([], {
      gaps,
      truncated: false,
      expandedNodesIsLowerBound: false,
      danglingEdges: 0,
    });
  }

  const adjacency = new Map();
  const addAdjacency = (fromId, toId, edge, neighborStub) => {
    let list = adjacency.get(fromId);
    if (!list) {
      list = [];
      adjacency.set(fromId, list);
    }
    list.push({
      neighbor: toId,
      priority: RELATION_PRIORITY[edge.type],
      edge,
      stub: neighborStub,
    });
  };

  let danglingEdges = 0;
  for (const edge of edges) {
    if (!expandable(edge)) continue;
    const fromId = endpointId(edge.from);
    const toId = endpointId(edge.to);
    if (!fromId || !toId) {
      danglingEdges += 1;
      continue;
    }
    addAdjacency(fromId, toId, edge, endpointStub(edge.to));
    addAdjacency(toId, fromId, edge, endpointStub(edge.from));
  }

  const expanded = new Map();
  let capHit = false;
  const seedCount = seeds.length;

  for (let seedIndex = 0; seedIndex < seeds.length; seedIndex += 1) {
    const seed = seeds[seedIndex];
    if (eligible && !eligible.has(seed.nodeId)) continue;

    const entries = adjacency.get(seed.nodeId);
    if (!entries || entries.length === 0) continue;

    const bestByNeighbor = new Map();
    for (const entry of entries) {
      if (entry.neighbor === seed.nodeId) continue;
      if (eligible && !eligible.has(entry.neighbor)) continue;
      const previous = bestByNeighbor.get(entry.neighbor);
      if (!previous) {
        bestByNeighbor.set(entry.neighbor, entry);
        continue;
      }
      if (entry.priority < previous.priority) {
        bestByNeighbor.set(entry.neighbor, entry);
      } else if (
        entry.priority === previous.priority &&
        edgeTieKey(entry.edge) < edgeTieKey(previous.edge)
      ) {
        bestByNeighbor.set(entry.neighbor, entry);
      }
    }

    const ordered = [...bestByNeighbor.values()].sort(
      (a, b) =>
        (a.priority !== b.priority ? a.priority - b.priority : 0) ||
        compareCodePoints(a.neighbor, b.neighbor),
    );

    let allowed = ordered;
    if (ordered.length > MAX_SEED_NEIGHBORS) {
      capHit = true;
      allowed = ordered.slice(0, MAX_SEED_NEIGHBORS);
    }

    for (const entry of allowed) {
      if (expanded.has(entry.neighbor)) continue;
      if (expanded.size >= MAX_EXPANDED_NODES) {
        capHit = true;
        continue;
      }
      expanded.set(entry.neighbor, {
        nodeId: entry.neighbor,
        seedIndex,
        seedNodeId: seed.nodeId,
        seedInputScore: seed.inputScore,
        priority: entry.priority,
        relation: entry.edge.type,
        relationValue:
          typeof entry.edge.relation === "string" ? entry.edge.relation : null,
        stub: entry.stub,
      });
    }
  }

  const orderedExpanded = [...expanded.values()].sort(
    (a, b) =>
      (a.seedIndex !== b.seedIndex ? a.seedIndex - b.seedIndex : 0) ||
      (a.priority !== b.priority ? a.priority - b.priority : 0) ||
      compareCodePoints(a.nodeId, b.nodeId),
  );

  if (capHit) gaps.push("graph-expansion-cap");
  const truncated = orderedExpanded.length > MAX_BRANCH_RESULTS;
  if (truncated) gaps.push("candidate-cap");

  const ranked = orderedExpanded.slice(0, MAX_BRANCH_RESULTS).map((entry, i) => {
    const hit = {
      nodeId: entry.nodeId,
      score:
        (seedCount - entry.seedIndex) * 100 +
        (RELATION_PRIORITY_COUNT - entry.priority),
      rank: i + 1,
      seedNodeId: entry.seedNodeId,
      viaNodeId: entry.seedNodeId,
      relation: entry.relation,
      relationPriority: entry.priority,
    };
    if (entry.relationValue !== null) hit.edgeRelation = entry.relationValue;
    if (entry.stub) copyStubMetadata(entry.stub, hit);
    else copyStubMetadata({ nodeId: entry.nodeId }, hit);
    return hit;
  });

  return decorate(ranked, {
    gaps,
    truncated,
    expandedNodesIsLowerBound: capHit,
    danglingEdges,
  });
}
