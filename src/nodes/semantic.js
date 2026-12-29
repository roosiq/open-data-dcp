// Independent sparse semantic cosine lane for hybrid node search.
//
// Public API (stable, synchronous, pure):
//   semantic(conceptIds, docs) -> ranked [{ nodeId, score, rank, matchedConceptIds, ... }]
//   toConceptSet(value)        -> Set<string> of normalized concept IDs
//   compareCodePoints(a, b)    -> Unicode code-point order
//
// Contract notes (specs/001-open-data-questions/contracts/node-tools.md §4):
//   - V(q) is the resolved query concept ID set (`conceptIds`).
//   - V(x) is `doc.conceptIds`, which the snapshot loader supplies as ONLY the
//     node's own evidence-backed `relation: "same"` mapping concept IDs
//     (a concept node's V(x) is its own concept ID). Dataset mappings are never
//     inherited by distributions/fields; related/unresolved/evidence-less
//     mappings are excluded upstream and must not appear here.
//   - cosine = |V(q) ∩ V(x)| / sqrt(|V(q)| * |V(x)|); no score when either set
//     is empty. No dense model, no title/text term frequency, no embeddings.
//   - Ranking: score desc, nodeId Unicode code-point asc; top 200.
//   - Lane cap disclosures are non-enumerable `.gaps` / `.truncated` array props.

export const MAX_BRANCH_RESULTS = 200;

const COMPACT_META_KEYS = Object.freeze([
  "kind",
  "label",
  "labelLang",
  "source",
  "origin",
  "indexed",
  "searchedLive",
]);

/** Convert an array/Set/string of concept IDs to a deduplicated Set. */
export function toConceptSet(value) {
  const set = new Set();
  if (value === null || value === undefined) return set;
  if (typeof value === "string") {
    if (value.length > 0) set.add(value);
    return set;
  }
  if (typeof value[Symbol.iterator] !== "function") return set;
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) set.add(item);
  }
  return set;
}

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

function copyCompactMetadata(doc, target) {
  for (const key of COMPACT_META_KEYS) {
    if (doc[key] !== undefined) target[key] = doc[key];
  }
  if (target.kind === undefined) {
    const kind = kindFromNodeId(target.nodeId);
    if (kind) target.kind = kind;
  }
}

function decorate(array, gaps, truncated) {
  Object.defineProperties(array, {
    gaps: { value: Object.freeze([...new Set(gaps)]), enumerable: false },
    truncated: { value: truncated, enumerable: false },
  });
  return array;
}

/**
 * Sparse cosine over evidence-grounded concept ID sets.
 * @param {Iterable<string>|string} conceptIds resolved V(q)
 * @param {Array<object>} docs entries with nodeId and conceptIds (V(x))
 * @returns {Array<object>} ranked lane hits (<= 200)
 */
export function semantic(conceptIds, docs) {
  const querySet = toConceptSet(conceptIds);
  const gaps = [];
  if (querySet.size === 0 || !Array.isArray(docs) || docs.length === 0) {
    return decorate([], gaps, false);
  }

  const hits = [];
  for (const doc of docs) {
    if (
      !doc ||
      typeof doc !== "object" ||
      typeof doc.nodeId !== "string" ||
      doc.nodeId.length === 0
    ) {
      continue;
    }

    const docSet = toConceptSet(doc.conceptIds);
    if (docSet.size === 0) continue;

    const matched = [];
    for (const conceptId of querySet) {
      if (docSet.has(conceptId)) matched.push(conceptId);
    }
    if (matched.length === 0) continue;

    const cosine = matched.length / Math.sqrt(querySet.size * docSet.size);
    if (!(cosine > 0)) continue;

    matched.sort(compareCodePoints);
    const hit = {
      nodeId: doc.nodeId,
      score: cosine,
      matchedConceptIds: matched,
      queryConceptCount: querySet.size,
      documentConceptCount: docSet.size,
    };
    copyCompactMetadata(doc, hit);
    hits.push(hit);
  }

  hits.sort(
    (a, b) =>
      (b.score !== a.score ? b.score - a.score : 0) ||
      compareCodePoints(a.nodeId, b.nodeId),
  );

  const truncated = hits.length > MAX_BRANCH_RESULTS;
  if (truncated) gaps.push("candidate-cap");
  const ranked = hits.slice(0, MAX_BRANCH_RESULTS);
  for (let i = 0; i < ranked.length; i += 1) ranked[i].rank = i + 1;
  return decorate(ranked, gaps, truncated);
}
