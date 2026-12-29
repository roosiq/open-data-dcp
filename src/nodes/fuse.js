// Reciprocal rank fusion (RRF k=60) and compact result shaping.
//
// Public API (stable, synchronous, pure):
//   fuse(lexicalHits, semanticHits, graphHits)
//     -> ranked [{ nodeId, kind, label, labelLang, rank, score, why, ... }]
//   rrfFromRanks(ranks) -> full-precision RRF sum for 1-based ranks
//   RRF_K (60), MAX_RANKED_NODES (200), round6(n), compareCodePoints(a, b)
//
// Contract notes (specs/001-open-data-questions/contracts/node-tools.md §4):
//   - rrf(node) = Σ 1/(60 + rank_L(node)) over lexical, semantic, graph;
//     absent lanes contribute 0; one occurrence per lane at best rank.
//   - Final order: full floating-point rrf desc, then nodeId code-point asc.
//   - rank is 1-based over the fused ranked set; top 200 retained.
//   - `score` is the full-precision RRF sum; display fields in `why` are rounded
//     to 6 decimals. `why = { branches: { lexical, semantic, graph }, rrf:
//     { k: 60, score } }`, each branch null or exact non-text evidence.
//   - Compact metadata (kind/label/labelLang/source/origin/indexed/searchedLive)
//     is merged from lane hits when supplied; raw query text and document text
//     are never copied.
//   - Non-enumerable array props: `.gaps`, `.capReasons`,
//     `.totalMatchedIsLowerBound`, `.truncated`.

export const RRF_K = 60;
export const MAX_RANKED_NODES = 200;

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

/** Round to 6 decimal places for display; comparisons use full floats. */
export function round6(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** RRF sum for 1-based lane ranks (null/undefined/absent ranks contribute 0). */
export function rrfFromRanks(ranks) {
  let score = 0;
  if (!ranks || typeof ranks[Symbol.iterator] !== "function") return score;
  for (const rank of ranks) {
    if (Number.isInteger(rank) && rank >= 1) {
      score += 1 / (RRF_K + rank);
    }
  }
  return score;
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

/** Preserve each node once per lane at its best (first) rank. */
function collectLane(hits) {
  const map = new Map();
  if (!Array.isArray(hits)) return map;
  for (const hit of hits) {
    if (
      !hit ||
      typeof hit !== "object" ||
      typeof hit.nodeId !== "string" ||
      hit.nodeId.length === 0
    ) {
      continue;
    }
    if (map.has(hit.nodeId)) continue;
    map.set(hit.nodeId, { rank: map.size + 1, item: hit });
  }
  return map;
}

function finiteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : fallback;
}

function lexicalWhy(entry) {
  if (!entry) return null;
  const item = entry.item;
  const matchedFields = Array.isArray(item.matchedFields)
    ? item.matchedFields.filter((field) => typeof field === "string")
    : [];
  return {
    rank: entry.rank,
    bm25: round6(finiteNumber(item.bm25, finiteNumber(item.score, 0))),
    matchedFields,
    matchedTermCount: finiteNumber(item.matchedTermCount, 0),
  };
}

function semanticWhy(entry) {
  if (!entry) return null;
  const item = entry.item;
  const matchedConceptIds = Array.isArray(item.matchedConceptIds)
    ? [...new Set(item.matchedConceptIds.filter((id) => typeof id === "string"))]
    : [];
  matchedConceptIds.sort(compareCodePoints);
  return {
    rank: entry.rank,
    cosine: round6(finiteNumber(item.cosine, finiteNumber(item.score, 0))),
    matchedConceptIds,
  };
}

function graphWhy(entry) {
  if (!entry) return null;
  const item = entry.item;
  const viaNodeId =
    typeof item.viaNodeId === "string"
      ? item.viaNodeId
      : typeof item.seedNodeId === "string"
        ? item.seedNodeId
        : null;
  const seedNodeId =
    typeof item.seedNodeId === "string"
      ? item.seedNodeId
      : typeof item.viaNodeId === "string"
        ? item.viaNodeId
        : null;
  const relation =
    typeof item.relation === "string"
      ? item.relation
      : typeof item.edgeType === "string"
        ? item.edgeType
        : typeof item.type === "string"
          ? item.type
          : null;
  return {
    rank: entry.rank,
    viaNodeId,
    relation,
    seedNodeId,
  };
}

function mergeMetadata(entryLists, nodeId) {
  const meta = {};
  for (const entry of entryLists) {
    if (!entry) continue;
    const item = entry.item;
    for (const key of COMPACT_META_KEYS) {
      if (item[key] === undefined) continue;
      if (!(key in meta) || (meta[key] === null && item[key] !== null)) {
        meta[key] = item[key];
      }
    }
  }
  if (meta.kind === undefined || meta.kind === null) {
    const derived = kindFromNodeId(nodeId);
    if (derived) meta.kind = derived;
  }
  return meta;
}

function collectGaps(value) {
  const gaps = [];
  if (!value) return gaps;
  for (const candidate of [value.gaps, value.capReasons]) {
    if (!Array.isArray(candidate)) continue;
    for (const gap of candidate) {
      if (typeof gap === "string" && !gaps.includes(gap)) gaps.push(gap);
    }
  }
  return gaps;
}

function decorate(array, gaps, truncated) {
  const capReasons = Object.freeze([...new Set(gaps)]);
  Object.defineProperties(array, {
    gaps: { value: capReasons, enumerable: false },
    capReasons: { value: capReasons, enumerable: false },
    totalMatchedIsLowerBound: {
      value: Boolean(truncated || capReasons.length > 0),
      enumerable: false,
    },
    truncated: { value: Boolean(truncated), enumerable: false },
  });
  return array;
}

/**
 * Fuse three ranked lanes with RRF k=60 and shape compact hits.
 * @param {Array<object>} lexicalHits
 * @param {Array<object>} semanticHits
 * @param {Array<object>} graphHits
 * @returns {Array<object>} fused ranked results (<= 200)
 */
export function fuse(lexicalHits, semanticHits, graphHits) {
  const lexicalMap = collectLane(lexicalHits);
  const semanticMap = collectLane(semanticHits);
  const graphMap = collectLane(graphHits);

  const gaps = [
    ...collectGaps(lexicalHits),
    ...collectGaps(semanticHits),
    ...collectGaps(graphHits),
  ];

  const nodeIds = new Set([
    ...lexicalMap.keys(),
    ...semanticMap.keys(),
    ...graphMap.keys(),
  ]);

  const scored = [];
  for (const nodeId of nodeIds) {
    const lexicalEntry = lexicalMap.get(nodeId) || null;
    const semanticEntry = semanticMap.get(nodeId) || null;
    const graphEntry = graphMap.get(nodeId) || null;
    const rrf = rrfFromRanks([
      lexicalEntry ? lexicalEntry.rank : null,
      semanticEntry ? semanticEntry.rank : null,
      graphEntry ? graphEntry.rank : null,
    ]);
    scored.push({
      nodeId,
      score: rrf,
      lexicalEntry,
      semanticEntry,
      graphEntry,
    });
  }

  scored.sort(
    (a, b) =>
      (b.score !== a.score ? b.score - a.score : 0) ||
      compareCodePoints(a.nodeId, b.nodeId),
  );

  const truncated = scored.length > MAX_RANKED_NODES;
  if (truncated) gaps.push("candidate-cap");
  const selected = scored.slice(0, MAX_RANKED_NODES);

  const results = selected.map((entry, index) => {
    const meta = mergeMetadata(
      [entry.lexicalEntry, entry.semanticEntry, entry.graphEntry],
      entry.nodeId,
    );
    const result = {
      nodeId: entry.nodeId,
      kind: meta.kind ?? null,
      label: meta.label ?? null,
      labelLang: meta.labelLang ?? null,
      rank: index + 1,
      score: entry.score,
      why: {
        branches: {
          lexical: lexicalWhy(entry.lexicalEntry),
          semantic: semanticWhy(entry.semanticEntry),
          graph: graphWhy(entry.graphEntry),
        },
        rrf: { k: RRF_K, score: round6(entry.score) },
      },
    };
    for (const key of ["source", "origin", "indexed", "searchedLive"]) {
      if (key in meta) result[key] = meta[key];
    }
    return result;
  });

  return decorate(results, gaps, truncated);
}
