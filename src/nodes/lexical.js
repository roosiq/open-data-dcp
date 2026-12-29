// BM25 lexical lane for hybrid node search.
//
// Public API (stable, synchronous, pure):
//   lexical(query, docs) -> ranked [{ nodeId, score, rank, matchedFields, matchedTermCount, ... }]
//   tokenize(text)       -> normalized tokens
//   tokenizeQuery(query) -> { tokens, truncated } (<= 32 distinct normalized tokens)
//   extractDocFields(doc)-> [[fieldName, text], ...]
//
// Contract notes (specs/001-open-data-questions/contracts/node-tools.md):
//   - Unicode NFKC + case-fold + split on non-alphanumeric; no stemming or translation.
//   - BM25 k1=1.2, b=0.75; df is document frequency over the supplied docs scope.
//   - Query tokens are distinct, capped at 32, and never echoed in output.
//   - Ranking: score desc, nodeId Unicode code-point asc.
//   - `docs` entries are { nodeId, kind, label, text, conceptIds, ... }.
//     Optional `doc.fields` ({ title, description, keywords, columns, ... }) supplies
//     named metadata fields for matchedFields; otherwise recognized top-level fields
//     plus label/text are tokenized.
//   - Cap disclosures are attached as non-enumerable array properties:
//     `.gaps` (e.g. ["query-token-cap"]) and `.truncated`.
//   - Returned metadata is a whitelisted compact subset (no raw document text).

import { LIMITS } from "../questions/limits.js";

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const MAX_QUERY_TOKENS = LIMITS.queryTokens;
export const MAX_BRANCH_RESULTS = 200;

const FIELD_ORDER = Object.freeze([
  "label",
  "title",
  "description",
  "keywords",
  "themes",
  "aliases",
  "columns",
  "columnNames",
  "name",
  "text",
]);

const OBJECT_TEXT_KEYS = Object.freeze([
  "value",
  "name",
  "label",
  "title",
  "description",
  "text",
  "keywords",
  "themes",
  "aliases",
]);

const COMPACT_META_KEYS = Object.freeze([
  "kind",
  "label",
  "labelLang",
  "source",
  "origin",
  "indexed",
  "searchedLive",
]);

/** Unicode NFKC + case-fold for metadata text. */
export function normalizeText(value) {
  if (typeof value !== "string" || value.length === 0) return "";
  return value.normalize("NFKC").toLowerCase();
}

/** Normalize and split text on non-alphanumeric code points. */
export function tokenize(value) {
  const normalized = normalizeText(value);
  if (!normalized) return [];
  const tokens = normalized.split(/[^\p{L}\p{N}]+/u);
  return tokens.filter((token) => token.length > 0);
}

/**
 * Tokenize a query, deduplicate preserving first occurrence, cap at 32 distinct
 * normalized tokens, and disclose whether the cap dropped tokens.
 */
export function tokenizeQuery(query) {
  const seen = new Set();
  const unique = [];
  for (const token of tokenize(query)) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
  }
  const truncated = unique.length > MAX_QUERY_TOKENS;
  return {
    tokens: truncated ? unique.slice(0, MAX_QUERY_TOKENS) : unique,
    truncated,
  };
}

function pushStrings(value, out) {
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) pushStrings(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const key of OBJECT_TEXT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        pushStrings(value[key], out);
      }
    }
  }
}

/**
 * Extract named metadata fields for a document. `doc.fields`, when present,
 * is authoritative (e.g. { title, description, keywords, columns }). Otherwise
 * recognized top-level metadata fields and label/text are used.
 */
export function extractDocFields(doc) {
  if (!doc || typeof doc !== "object") return [];
  const fields = [];

  const add = (name, value) => {
    if (value === undefined || value === null) return;
    const strings = [];
    pushStrings(value, strings);
    if (strings.length > 0) fields.push([name, strings.join(" ")]);
  };

  if (
    doc.fields &&
    typeof doc.fields === "object" &&
    !Array.isArray(doc.fields)
  ) {
    const keys = Object.keys(doc.fields);
    const ordered = [
      ...FIELD_ORDER.filter((key) =>
        Object.prototype.hasOwnProperty.call(doc.fields, key),
      ),
      ...keys
        .filter((key) => !FIELD_ORDER.includes(key))
        .sort(compareCodePoints),
    ];
    for (const key of ordered) add(key, doc.fields[key]);
    return fields;
  }

  add("label", doc.label);
  add("title", doc.title);
  add("description", doc.description);
  add("keywords", doc.keywords);
  add("themes", doc.themes);
  add("aliases", doc.aliases);
  add("columns", doc.columns ?? doc.columnNames);
  add("name", doc.name);
  add("text", doc.text);
  return fields;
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
 * Rank documents with BM25 over their own metadata tokens.
 * @param {string} query
 * @param {Array<object>} docs
 * @returns {Array<object>} top ranked lane hits (<= 200)
 */
export function lexical(query, docs) {
  const queryInfo = tokenizeQuery(query);
  const gaps = [];
  if (queryInfo.truncated) gaps.push("query-token-cap");

  const sourceDocs = Array.isArray(docs)
    ? docs.filter(
        (doc) =>
          doc &&
          typeof doc === "object" &&
          typeof doc.nodeId === "string" &&
          doc.nodeId.length > 0,
      )
    : [];

  if (sourceDocs.length === 0 || queryInfo.tokens.length === 0) {
    return decorate([], gaps, false);
  }

  const queryTokens = queryInfo.tokens;
  const prepared = [];
  const df = new Map();
  let totalLength = 0;

  for (const doc of sourceDocs) {
    const fields = extractDocFields(doc);
    const fieldTokens = [];
    const tf = new Map();
    const tokenFields = new Map();
    let length = 0;

    for (const [fieldName, text] of fields) {
      const tokens = tokenize(text);
      if (tokens.length === 0) continue;
      fieldTokens.push([fieldName, tokens]);
      for (const token of tokens) {
        tf.set(token, (tf.get(token) || 0) + 1);
        length += 1;
        let names = tokenFields.get(token);
        if (!names) {
          names = [];
          tokenFields.set(token, names);
        }
        if (!names.includes(fieldName)) names.push(fieldName);
      }
    }

    for (const token of tf.keys()) {
      df.set(token, (df.get(token) || 0) + 1);
    }
    totalLength += length;
    prepared.push({ doc, fields, fieldTokens, tf, tokenFields, length });
  }

  const N = prepared.length;
  const avgdl = N > 0 ? totalLength / N : 0;
  if (avgdl <= 0) return decorate([], gaps, false);

  const hits = [];
  for (const entry of prepared) {
    let score = 0;
    let matchedTermCount = 0;
    const matchedFieldNames = new Set();

    for (const token of queryTokens) {
      const tf = entry.tf.get(token) || 0;
      if (tf === 0) continue;
      const documentFrequency = df.get(token) || 0;
      if (documentFrequency === 0) continue;

      matchedTermCount += 1;
      const idf = Math.log(
        1 + (N - documentFrequency + 0.5) / (documentFrequency + 0.5),
      );
      const norm = BM25_K1 * (1 - BM25_B + BM25_B * (entry.length / avgdl));
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + norm));

      const names = entry.tokenFields.get(token) || [];
      for (const name of names) matchedFieldNames.add(name);
    }

    if (!(score > 0) || matchedTermCount === 0) continue;

    const matchedFields = entry.fields
      .map(([name]) => name)
      .filter((name) => matchedFieldNames.has(name));

    const hit = {
      nodeId: entry.doc.nodeId,
      score,
      matchedFields,
      matchedTermCount,
    };
    copyCompactMetadata(entry.doc, hit);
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
