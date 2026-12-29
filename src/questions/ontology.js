// Evidence-grounded SKOS vocabulary helpers for the open-data question layer.
// Runtime module: no Node built-ins; JSON is imported with import attributes.
import rawScheme from "../../data/ontology.json" with { type: "json" };

export const CONCEPT_TYPES = Object.freeze([
  "measure",
  "dimension",
  "unit",
  "geography",
  "period",
  "population",
  "rowMeaning",
]);

export const CONCEPT_ID_PATTERN = /^(measure|dimension|unit|geography|period|population|rowMeaning):[a-z0-9-]+$/;
export const RELATIONS = Object.freeze(["same", "related", "unresolved", "not-applicable"]);
export const DEFAULT_CONFIDENCE_RULE = "lexicon-exact-v1";
export const EMPTY_CONFIDENCE_RULE = "no-lexicon-evidence-v1";
export const SKOS_CONTEXT = Object.freeze({
  skos: "http://www.w3.org/2004/02/skos/core#",
  dct: "http://purl.org/dc/terms/",
});

function cleanLanguage(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "en";
}

function normalizeLabelEntry(entry, fallbackLanguage = "en") {
  if (typeof entry === "string") {
    return { value: entry, language: fallbackLanguage };
  }
  if (!entry || typeof entry !== "object") return null;
  const value = typeof entry.value === "string" ? entry.value : typeof entry.label === "string" ? entry.label : "";
  if (!value.trim()) return null;
  const out = { value, language: cleanLanguage(entry.language ?? fallbackLanguage) };
  if (entry.evidence && typeof entry.evidence === "object") out.evidence = { ...entry.evidence };
  return out;
}

function labelsFromInput(input, fallbackMap, defaultLanguage = "en") {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const label = normalizeLabelEntry(entry, defaultLanguage);
    if (!label) return;
    const key = label.language + "\u0000" + label.value;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(label);
  };
  if (Array.isArray(input)) {
    for (const entry of input) push(entry);
  } else if (typeof input === "string") {
    push(input);
  } else if (input && typeof input === "object") {
    for (const [language, value] of Object.entries(input)) {
      if (Array.isArray(value)) for (const item of value) push({ value: item, language });
      else push({ value, language });
    }
  }
  if (!out.length && fallbackMap !== undefined) {
    return labelsFromInput(fallbackMap, undefined, defaultLanguage);
  }
  return out;
}

function normalizeConcept(concept) {
  const prefLabels = labelsFromInput(concept.prefLabels ?? concept.prefLabel, undefined, "en");
  const altLabels = labelsFromInput(concept.altLabels ?? concept.altLabel, undefined, "en");
  const prefLabel = { en: (prefLabels.find((l) => l.language === "en") ?? prefLabels[0])?.value ?? concept.id };
  const altLabel = { en: altLabels.filter((l) => l.language === "en").map((l) => l.value) };
  return {
    id: concept.id,
    type: concept.type,
    prefLabel,
    altLabel,
    prefLabels,
    altLabels,
    related: Array.isArray(concept.related) ? [...concept.related] : [],
    broader: Array.isArray(concept.broader) ? [...concept.broader] : [],
    narrower: Array.isArray(concept.narrower) ? [...concept.narrower] : [],
    externalMatches: Array.isArray(concept.externalMatches) ? [...concept.externalMatches] : [],
    evidenceNote: typeof concept.evidenceNote === "string" ? concept.evidenceNote : "",
  };
}

function normalizeScheme(scheme) {
  const source = scheme && typeof scheme === "object" ? scheme : rawScheme;
  const concepts = Array.isArray(source.concepts) ? source.concepts.map(normalizeConcept) : [];
  return {
    id: typeof source.id === "string" && source.id ? source.id : "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1",
    version: typeof source.version === "string" ? source.version : "1.0.0",
    generatedAt: typeof source.generatedAt === "string" ? source.generatedAt : "2026-12-28T00:00:00Z",
    title: typeof source.title === "string" && source.title ? source.title : "Open Data Question Concepts",
    concepts,
  };
}

// Frozen runtime interface: ontology.concepts[].prefLabel = { en }, altLabel = { en: [...] }.
// Language-tagged labels remain available as prefLabels / altLabels.
export const ontology = normalizeScheme(rawScheme);
export default ontology;

const schemeCache = new WeakMap();

export function normalizeText(value) {
  if (value == null) return "";
  return String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const URL_SPAN_RE = /(?:https?:\/\/|www\.)[^\s<>"')\]]+|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?:\/[^\s<>"')\]]*)?/gi;

function findUrlSpans(text) {
  const spans = [];
  for (const match of text.matchAll(URL_SPAN_RE)) {
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

function tokenizeWithSpans(text) {
  const tokens = [];
  const re = /[\p{L}\p{N}]+/gu;
  let match;
  const urlSpans = findUrlSpans(text);
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = match.index + match[0].length;
    tokens.push({
      raw: match[0],
      norm: normalizeText(match[0]),
      start,
      end,
      inUrl: urlSpans.some(([from, to]) => start >= from && end <= to),
    });
  }
  return tokens;
}

export function tokenize(value) {
  return normalizeText(value) ? normalizeText(value).split(" ") : [];
}

export function isValidConceptId(id, scheme = ontology) {
  if (typeof id !== "string" || !CONCEPT_ID_PATTERN.test(id)) return false;
  if (!scheme) return true;
  return getConceptIndex(scheme).byId.has(id);
}

export function assertValidConceptId(id, scheme = ontology) {
  if (!isValidConceptId(id, scheme)) throw new Error(`invalid concept id: ${String(id)}`);
  return id;
}

export function getConceptIndex(scheme = ontology) {
  const key = scheme && typeof scheme === "object" ? scheme : ontology;
  let cached = schemeCache.get(key);
  if (cached) return cached;
  const normalized = key.concepts && key.concepts[0] && key.concepts[0].prefLabel
    ? key
    : normalizeScheme(key);
  const byId = new Map();
  const aliasEntries = [];
  const concepts = Array.isArray(normalized.concepts) ? normalized.concepts : [];
  for (const concept of concepts) {
    if (!concept || typeof concept.id !== "string") continue;
    byId.set(concept.id, concept);
    const prefLabels = concept.prefLabels ?? labelsFromInput(concept.prefLabel, undefined, "en");
    const altLabels = concept.altLabels ?? labelsFromInput(concept.altLabel, undefined, "en");
    for (const label of [...prefLabels, ...altLabels]) {
      const norm = normalizeText(label.value);
      if (!norm) continue;
      aliasEntries.push({
        conceptId: concept.id,
        type: concept.type,
        value: label.value,
        language: label.language ?? null,
        normValue: norm,
        tokens: norm.split(" "),
        codeLike: CODE_ALIAS_RE.test(label.value.trim()),
        kind: prefLabels.includes(label) ? "pref" : "alt",
      });
    }
  }
  cached = { scheme: normalized, byId, aliasEntries, concepts };
  schemeCache.set(key, cached);
  return cached;
}

const CODE_ALIAS_RE = /^[A-Z]{2,3}(?:-[A-Z0-9]{1,3})?$/;
const CURRENCY_FOLLOWERS = new Set(["dollar", "dollars", "usd"]);

function languageBase(language) {
  return typeof language === "string" && language.trim() ? language.trim().toLowerCase().split("-")[0] : null;
}

function aliasTokenSpans(tokens, alias) {
  const needle = alias.tokens;
  if (!needle.length || needle.length > tokens.length) return [];
  const spans = [];
  for (let start = 0; start <= tokens.length - needle.length; start += 1) {
    let ok = true;
    for (let i = 0; i < needle.length; i += 1) {
      if (tokens[start + i].norm !== needle[i]) {
        ok = false;
        break;
      }
    }
    if (ok) spans.push({ start, end: start + needle.length });
  }
  return spans;
}

function codeAliasAllowed(tokens, span, alias, context) {
  const rawParts = alias.value.trim().split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (rawParts.length !== span.end - span.start) return false;
  for (let i = span.start; i < span.end; i += 1) {
    const token = tokens[i];
    if (token.inUrl) return false;
    if (token.raw !== rawParts[i - span.start]) return false;
    const prevChar = token.start > 0 ? context.text[token.start - 1] : "";
    const nextChar = token.end < context.text.length ? context.text[token.end] : "";
    if (prevChar === "-" || prevChar === "/" || prevChar === "_" || nextChar === "-" || nextChar === "/" || nextChar === "_") {
      return false;
    }
  }
  const aliasLang = languageBase(alias.language);
  const literalLang = languageBase(context.literalLanguage);
  if (aliasLang && literalLang && aliasLang !== literalLang) return false;
  if (alias.normValue === "us") {
    const last = tokens[span.end - 1];
    const following = context.text.slice(last.end).replace(/^\s+/, "");
    if (following.startsWith("$")) return false;
    const nextToken = tokens[span.end];
    if (nextToken && CURRENCY_FOLLOWERS.has(nextToken.norm)) return false;
  }
  return true;
}

function findAliasMatches(tokens, aliasEntries, context = {}) {
  const tokenNorms = tokens.map((t) => t.norm);
  const text = typeof context.text === "string" ? context.text : "";
  const matches = [];
  for (const alias of aliasEntries) {
    const spans = aliasTokenSpans(tokens, alias);
    for (const span of spans) {
      if (span.end - span.start > tokenNorms.length) continue;
      if (tokens.slice(span.start, span.end).some((token) => token.inUrl)) continue;
      if (alias.codeLike && !codeAliasAllowed(tokens, span, alias, { text, literalLanguage: context.literalLanguage })) continue;
      matches.push({
        conceptId: alias.conceptId,
        type: alias.type,
        start: span.start,
        end: span.end,
        length: span.end - span.start,
        alias,
      });
    }
  }
  if (!matches.length) return [];
  // Longest phrase wins when a shorter alias is fully contained in a longer match.
  matches.sort((a, b) => b.length - a.length || a.start - b.start || a.conceptId.localeCompare(b.conceptId));
  const accepted = [];
  for (const match of matches) {
    const contained = accepted.some(
      (other) =>
        other.type === match.type &&
        other.start <= match.start &&
        other.end >= match.end &&
        other.length > match.length
    );
    if (!contained) accepted.push(match);
  }
  // Keep one accepted match per concept (earliest then longest) for stable ID output.
  const bestByConcept = new Map();
  for (const match of accepted) {
    const existing = bestByConcept.get(match.conceptId);
    if (
      !existing ||
      match.start < existing.start ||
      (match.start === existing.start && match.length > existing.length)
    ) {
      bestByConcept.set(match.conceptId, match);
    }
  }
  const acceptedIds = new Set(accepted.map((m) => m.conceptId));
  return accepted
    .filter((m) => acceptedIds.has(m.conceptId))
    .filter((m, index, all) => all.findIndex((x) => x.conceptId === m.conceptId && x.start === m.start && x.end === m.end) === index);
}

/**
 * Resolve a free-text query or publisher literal to canonical concept IDs.
 * Only prefLabels/altLabels match; related concepts are never synonyms.
 */
export function resolveConcepts(text, scheme = ontology) {
  if (typeof text !== "string" || !text.trim()) return [];
  const { aliasEntries, concepts } = getConceptIndex(scheme);
  const matches = findAliasMatches(tokenizeWithSpans(text), aliasEntries, { text });
  const ids = new Set(matches.map((m) => m.conceptId));
  return concepts.map((c) => c.id).filter((id) => ids.has(id));
}

export function resolveConceptsDetailed(text, scheme = ontology) {
  if (typeof text !== "string" || !text.trim()) return [];
  const { aliasEntries, concepts } = getConceptIndex(scheme);
  const tokens = tokenizeWithSpans(text);
  const matches = findAliasMatches(tokens, aliasEntries, { text });
  const byId = new Map();
  for (const m of matches) {
    if (!byId.has(m.conceptId)) byId.set(m.conceptId, m);
  }
  return concepts
    .map((c) => {
      const m = byId.get(c.id);
      if (!m) return null;
      return {
        id: c.id,
        type: c.type,
        label: m.alias.value,
        language: m.alias.language,
        quote: text.slice(tokens[m.start].start, tokens[m.end - 1].end),
        start: tokens[m.start].start,
        end: tokens[m.end - 1].end,
      };
    })
    .filter(Boolean);
}

export function getConcept(id, scheme = ontology) {
  return getConceptIndex(scheme).byId.get(id) ?? null;
}

export function labelsFor(id, language, scheme = ontology) {
  const concept = getConcept(id, scheme);
  if (!concept) return [];
  const all = [...(concept.prefLabels ?? []), ...(concept.altLabels ?? [])];
  const filtered = language ? all.filter((l) => l.language === language) : all;
  return [...new Set(filtered.map((l) => l.value))];
}

export function synonymsFor(id, scheme = ontology, language = null) {
  const concept = getConcept(id, scheme);
  if (!concept) return [];
  const labels = concept.altLabels ?? labelsFromInput(concept.altLabel, undefined, "en");
  const filtered = language ? labels.filter((l) => l.language === language) : labels;
  return [...new Set(filtered.map((l) => l.value))];
}

export function relatedConcepts(id, scheme = ontology) {
  const concept = getConcept(id, scheme);
  return concept && Array.isArray(concept.related) ? [...concept.related] : [];
}

export function canonicalConceptId(label, scheme = ontology) {
  const ids = resolveConcepts(label, scheme);
  return ids.length === 1 ? ids[0] : ids.length === 0 ? null : ids;
}

export function isRelatedNotEquivalent(a, b, scheme = ontology) {
  if (!a || !b || a === b) return false;
  return relatedConcepts(a, scheme).includes(b) || relatedConcepts(b, scheme).includes(a);
}

function pushColumnLiterals(column, index, push, language) {
  if (typeof column === "string") {
    push(column, `columns[${index}].name`, language);
    return;
  }
  if (!column || typeof column !== "object") return;
  push(column.name, `columns[${index}].name`, language);
  push(column.fieldName, `columns[${index}].fieldName`, language);
  push(column.title, `columns[${index}].title`, language);
  push(column.description, `columns[${index}].description`, language);
  push(column.unit, `columns[${index}].unit`, language);
}

function collectColumnLiterals(distribution, ordinal) {
  const columns = Array.isArray(distribution?.columns) ? distribution.columns : [];
  const column = columns[ordinal];
  if (column === undefined) return [];
  const baseLanguage = typeof distribution?.language === "string" && distribution.language.trim() ? distribution.language.trim() : null;
  const literals = [];
  const push = (text, sourcePath, language) => {
    if (typeof text !== "string" || !text.trim()) return;
    literals.push({ text, sourcePath, language: language ?? baseLanguage ?? null });
  };
  pushColumnLiterals(column, ordinal, push, baseLanguage);
  return literals;
}

function collectLiterals(record) {
  if (!record || typeof record !== "object") return [];
  const literals = [];
  const baseLanguage = typeof record.language === "string" && record.language.trim() ? record.language.trim() : null;
  const push = (text, sourcePath, language) => {
    if (typeof text !== "string" || !text.trim()) return;
    literals.push({ text, sourcePath, language: language ?? baseLanguage ?? null });
  };
  push(record.title, "title");
  push(record.description, "description");
  if (Array.isArray(record.keywords)) {
    record.keywords.forEach((kw, i) => push(kw, `keywords[${i}]`));
  }
  if (Array.isArray(record.localizedMetadata)) {
    record.localizedMetadata.forEach((entry, j) => {
      if (!entry || typeof entry !== "object") return;
      const lang = typeof entry.language === "string" && entry.language.trim() ? entry.language.trim() : null;
      push(entry.title, `localizedMetadata[${j}].title`, lang);
      push(entry.description, `localizedMetadata[${j}].description`, lang);
      if (Array.isArray(entry.keywords)) {
        entry.keywords.forEach((kw, k) => push(kw, `localizedMetadata[${j}].keywords[${k}]`, lang));
      }
    });
  }
  if (Array.isArray(record.columns)) {
    record.columns.forEach((column, i) => {
      pushColumnLiterals(column, i, push, baseLanguage ?? undefined);
    });
  }
  if (typeof record.format === "string") push(record.format, "format");
  if (typeof record.mediaType === "string") push(record.mediaType, "mediaType");
  return literals;
}

function isStructurallyNonTabular(record) {
  if (!record || typeof record !== "object") return false;
  if (record.tabularHint === "non-tabular") return true;
  const marker = `${record.format ?? ""} ${record.mediaType ?? ""}`.toLowerCase();
  return (
    /\b(pdf|png|jpe?g|gif|svg|map|shapefile|geotiff|tiff|docx?|pptx?|xlsx?)\b/.test(marker) ||
    /(^|\s)(image\/|application\/pdf|application\/vnd\.|application\/zip)/.test(marker)
  );
}

function evidenceFromLiteral(literal, tokens, match, retrievedAt) {
  let quote = literal.text.slice(tokens[match.start].start, tokens[match.end - 1].end);
  if (quote.length > 200) quote = quote.slice(0, 200);
  return {
    quote,
    quoteLanguage: literal.language ?? null,
    sourcePath: literal.sourcePath,
    retrievedAt,
  };
}

/**
 * Deterministically map a MetadataRecord or DistributionRecord's own metadata
 * to all seven concept types. Dataset mappings are never filled from a parent
 * record and distribution mappings are computed from that distribution alone.
 */
function mapLiteralsToMappings(literals, scheme, retrievedAt, { nonTabular = false } = {}) {
  const { aliasEntries } = getConceptIndex(scheme);
  const matchesByType = new Map(CONCEPT_TYPES.map((t) => [t, new Map()]));
  for (const literal of literals) {
    const tokens = tokenizeWithSpans(literal.text);
    if (!tokens.length) continue;
    const matches = findAliasMatches(tokens, aliasEntries, {
      text: literal.text,
      literalLanguage: literal.language,
    });
    matches.sort((a, b) => a.start - b.start || b.length - a.length || a.conceptId.localeCompare(b.conceptId));
    for (const match of matches) {
      const concept = getConceptIndex(scheme).byId.get(match.conceptId);
      if (!concept || !CONCEPT_TYPES.includes(concept.type)) continue;
      const bucket = matchesByType.get(concept.type);
      const score = (match.alias.kind === "pref" ? 1000 : 0) + match.length * 10;
      const previous = bucket.get(concept.id);
      const currentIsColumn = literal.sourcePath.startsWith("columns[");
      const previousIsColumn = previous?.mapping.evidence.sourcePath.startsWith("columns[");
      if (previous && (previous.score > score || (previous.score === score && (!currentIsColumn || previousIsColumn)))) continue;
      bucket.set(concept.id, {
        score,
        mapping: {
          conceptType: concept.type,
          relation: "same",
          conceptId: concept.id,
          evidence: evidenceFromLiteral(literal, tokens, match, retrievedAt),
          confidenceRule: DEFAULT_CONFIDENCE_RULE,
        },
      });
    }
  }
  const result = {};
  for (const type of CONCEPT_TYPES) {
    const bucket = matchesByType.get(type);
    if (type === "rowMeaning" && nonTabular) {
      result[type] = [
        {
          conceptType: type,
          relation: "not-applicable",
          conceptId: null,
          evidence: null,
          confidenceRule: EMPTY_CONFIDENCE_RULE,
        },
      ];
    } else if (bucket.size) {
      result[type] = [...bucket.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, entry]) => entry.mapping);
    } else {
      result[type] = [
        {
          conceptType: type,
          relation: "unresolved",
          conceptId: null,
          evidence: null,
          confidenceRule: EMPTY_CONFIDENCE_RULE,
        },
      ];
    }
  }
  return result;
}

export function mapMetadata(record, scheme = ontology, options = {}) {
  const retrievedAt =
    (typeof record?.harvestedAt === "string" && record.harvestedAt) ||
    (typeof record?.retrievedAt === "string" && record.retrievedAt) ||
    (typeof record?.metadataRetrievedAt === "string" && record.metadataRetrievedAt) ||
    (typeof options?.retrievedAt === "string" && options.retrievedAt) ||
    new Date().toISOString();
  return mapLiteralsToMappings(collectLiterals(record), scheme, retrievedAt, {
    nonTabular: isStructurallyNonTabular(record),
  });
}

/**
 * Map one declared column from its own metadata only. No dataset/distribution
 * title or description is used; every resolved evidence sourcePath is scoped
 * to the exact column ordinal.
 */
export function mapFieldMetadata(distribution, ordinal, scheme = ontology, options = {}) {
  const retrievedAt =
    (typeof options?.retrievedAt === "string" && options.retrievedAt) ||
    (typeof distribution?.harvestedAt === "string" && distribution.harvestedAt) ||
    (typeof distribution?.retrievedAt === "string" && distribution.retrievedAt) ||
    (typeof distribution?.metadataRetrievedAt === "string" && distribution.metadataRetrievedAt) ||
    new Date().toISOString();
  return mapLiteralsToMappings(collectColumnLiterals(distribution, ordinal), scheme, retrievedAt);
}

function mappingErrors(mapping, scheme = ontology, index = null) {
  const errors = [];
  const prefix = index === null ? "mapping" : `mapping[${index}]`;
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return [`${prefix} must be an object`];
  const { byId } = getConceptIndex(scheme);
  if (!CONCEPT_TYPES.includes(mapping.conceptType)) errors.push(`${prefix}.conceptType invalid`);
  if (!RELATIONS.includes(mapping.relation)) errors.push(`${prefix}.relation invalid`);
  if (typeof mapping.confidenceRule !== "string" || !mapping.confidenceRule.trim()) {
    errors.push(`${prefix}.confidenceRule required`);
  }
  const resolved = mapping.relation === "same" || mapping.relation === "related";
  if (resolved) {
    if (!isValidConceptId(mapping.conceptId, scheme)) errors.push(`${prefix}.conceptId must exist in scheme`);
    else {
      const concept = byId.get(mapping.conceptId);
      if (concept && concept.type !== mapping.conceptType) {
        errors.push(`${prefix}.conceptId type mismatch`);
      }
    }
    const ev = mapping.evidence;
    if (!ev || typeof ev !== "object") {
      errors.push(`${prefix}.evidence required for same/related`);
    } else {
      if (typeof ev.quote !== "string" || ev.quote.length < 1 || ev.quote.length > 200) {
        errors.push(`${prefix}.evidence.quote must be 1-200 chars`);
      }
      if (typeof ev.sourcePath !== "string" || !ev.sourcePath.trim()) {
        errors.push(`${prefix}.evidence.sourcePath required`);
      }
      if (!(ev.quoteLanguage === null || typeof ev.quoteLanguage === "string")) {
        errors.push(`${prefix}.evidence.quoteLanguage must be BCP 47 or null`);
      }
      if (typeof ev.retrievedAt !== "string" || Number.isNaN(Date.parse(ev.retrievedAt))) {
        errors.push(`${prefix}.evidence.retrievedAt must be ISO 8601`);
      }
    }
  } else {
    if (mapping.conceptId !== null) errors.push(`${prefix}.conceptId must be null for ${mapping.relation}`);
    if (mapping.evidence !== null) errors.push(`${prefix}.evidence must be null for ${mapping.relation}`);
  }
  return errors;
}

export function validateMapping(mapping, scheme = ontology) {
  return mappingErrors(mapping, scheme).length === 0;
}

export function mappingSetErrors(mappingSet, scheme = ontology) {
  const errors = [];
  if (!mappingSet || typeof mappingSet !== "object" || Array.isArray(mappingSet)) {
    return ["conceptMappings must be an object with all seven concept-type keys"];
  }
  const keys = Object.keys(mappingSet);
  const expected = new Set(CONCEPT_TYPES);
  for (const key of keys) if (!expected.has(key)) errors.push(`unexpected conceptMappings key: ${key}`);
  for (const type of CONCEPT_TYPES) {
    const list = mappingSet[type];
    if (!Array.isArray(list) || !list.length) {
      errors.push(`conceptMappings.${type} must be a non-empty array`);
      continue;
    }
    list.forEach((mapping, i) => {
      const errs = mappingErrors(mapping, scheme, i).map((e) => `${type}.${e}`);
      if (mapping && mapping.conceptType !== type) errors.push(`conceptMappings.${type}[${i}].conceptType mismatch`);
      errors.push(...errs);
    });
  }
  return errors;
}

export function validateMappingSet(mappingSet, scheme = ontology) {
  return mappingSetErrors(mappingSet, scheme).length === 0;
}

function columnFieldValue(column, field) {
  if (typeof column === "string") return field === "name" ? column : null;
  if (!column || typeof column !== "object") return null;
  const value = column[field];
  return typeof value === "string" ? value : null;
}

/**
 * Validate that a field's mappings are grounded in that exact declared column:
 * evidence sourcePath stays within columns[ordinal], quotes are verbatim from
 * the pointed-to column metadata, and each concept resolves at most once.
 */
export function fieldMappingErrors(mappingSet, distribution, ordinal, scheme = ontology) {
  const errors = [];
  const columns = Array.isArray(distribution?.columns) ? distribution.columns : [];
  const column = columns[ordinal];
  if (column === undefined) return [`columns[${ordinal}] missing`];
  for (const type of CONCEPT_TYPES) {
    const list = Array.isArray(mappingSet?.[type]) ? mappingSet[type] : [];
    if (!list.length) {
      errors.push(`conceptMappings.${type} must be a non-empty array`);
      continue;
    }
    const seenResolved = new Set();
    list.forEach((mapping, index) => {
      const prefix = `${type}[${index}]`;
      errors.push(...mappingErrors(mapping, scheme).map((error) => `${prefix}.${error}`));
      if (mapping && mapping.conceptType !== type) errors.push(`${prefix}.conceptType mismatch`);
      if (!mapping || (mapping.relation !== "same" && mapping.relation !== "related")) return;
      const key = `${type}:${mapping.conceptId}`;
      if (seenResolved.has(key)) errors.push(`${prefix}: duplicate resolved concept ${mapping.conceptId}`);
      seenResolved.add(key);
      const sourcePath = mapping.evidence?.sourcePath;
      const match = /^columns\[(\d+)\](?:\.([A-Za-z][A-Za-z0-9]*))?$/.exec(typeof sourcePath === "string" ? sourcePath : "");
      if (!match || Number(match[1]) !== ordinal) {
        errors.push(`${prefix}.evidence.sourcePath must be scoped to columns[${ordinal}]`);
        return;
      }
      const field = match[2] || "name";
      const declared = columnFieldValue(column, field);
      const quote = mapping.evidence?.quote;
      if (typeof declared !== "string" || typeof quote !== "string" || !declared.includes(quote)) {
        errors.push(`${prefix}.evidence.quote must be verbatim in columns[${ordinal}].${field}`);
      }
    });
  }
  return errors;
}

export function validateFieldMappingSet(mappingSet, distribution, ordinal, scheme = ontology) {
  return fieldMappingErrors(mappingSet, distribution, ordinal, scheme).length === 0;
}

export function schemeErrors(scheme = rawScheme) {
  const normalized = normalizeScheme(scheme);
  const errors = [];
  if (!normalized.version.trim()) errors.push("version required");
  if (!normalized.concepts.length) errors.push("concepts must be non-empty");
  const { byId } = getConceptIndex(scheme);
  const seen = new Set();
  for (const concept of normalized.concepts) {
    const prefix = concept.id || "<missing id>";
    if (!CONCEPT_ID_PATTERN.test(concept.id ?? "")) errors.push(`${prefix}: invalid concept id format`);
    if (!CONCEPT_TYPES.includes(concept.type)) errors.push(`${prefix}: invalid concept type`);
    else if (!String(concept.id).startsWith(`${concept.type}:`)) errors.push(`${prefix}: type does not match id prefix`);
    if (seen.has(concept.id)) errors.push(`${prefix}: duplicate concept id`);
    seen.add(concept.id);
    if (!concept.prefLabels.length) errors.push(`${prefix}: prefLabels required`);
    if (!concept.prefLabels.some((l) => l.language === "en")) errors.push(`${prefix}: English prefLabel required`);
    const prefSeen = new Set();
    for (const label of concept.prefLabels) {
      const key = `${label.language}\u0000${label.value}`;
      if (prefSeen.has(key)) errors.push(`${prefix}: duplicate prefLabel ${label.language}/${label.value}`);
      prefSeen.add(key);
    }
    const altSeen = new Set();
    for (const label of concept.altLabels) {
      const key = `${label.language}\u0000${label.value}`;
      if (altSeen.has(key)) errors.push(`${prefix}: duplicate altLabel ${label.language}/${label.value}`);
      altSeen.add(key);
      if (prefSeen.has(key)) errors.push(`${prefix}: altLabel duplicates prefLabel ${label.language}/${label.value}`);
    }
    for (const link of ["broader", "narrower", "related"]) {
      for (const target of concept[link]) {
        const targetConcept = byId.get(target);
        if (!targetConcept) errors.push(`${prefix}: ${link} target missing: ${target}`);
        else if (link !== "related" && targetConcept.type !== concept.type) {
          errors.push(`${prefix}: ${link} target type mismatch: ${target}`);
        }
      }
    }
    for (const relatedId of concept.related) {
      const related = byId.get(relatedId);
      if (!related) continue;
      const relatedLabels = new Set(
        [...(related.prefLabels ?? []), ...(related.altLabels ?? [])].map((l) => normalizeText(l.value))
      );
      for (const alt of concept.altLabels ?? []) {
        if (relatedLabels.has(normalizeText(alt.value))) {
          errors.push(`${prefix}: related concept label '${alt.value}' used as altLabel`);
        }
      }
    }
  }
  for (const concept of normalized.concepts) {
    for (const narrower of concept.narrower) {
      const child = byId.get(narrower);
      if (child && !child.broader.includes(concept.id)) errors.push(`${concept.id}: narrower ${narrower} missing reciprocal broader`);
    }
    for (const broader of concept.broader) {
      const parent = byId.get(broader);
      if (parent && !parent.narrower.includes(concept.id)) errors.push(`${concept.id}: broader ${broader} missing reciprocal narrower`);
    }
    for (const related of concept.related) {
      const other = byId.get(related);
      if (other && !other.related.includes(concept.id)) errors.push(`${concept.id}: related ${related} missing reciprocal link`);
    }
  }
  const labelOwners = new Map();
  for (const concept of normalized.concepts) {
    for (const label of [...concept.prefLabels, ...concept.altLabels]) {
      const norm = normalizeText(label.value);
      if (!norm) continue;
      const owners = labelOwners.get(norm) ?? new Set();
      owners.add(concept.id);
      labelOwners.set(norm, owners);
    }
  }
  for (const [norm, owners] of labelOwners) {
    if (owners.size > 1) {
      errors.push(`label '${norm}' shared across concepts: ${[...owners].sort().join(", ")}`);
    }
  }
  return errors;
}

export function validateScheme(scheme = rawScheme) {
  return schemeErrors(scheme).length === 0;
}

/**
 * Serialize a scheme to deterministic SKOS JSON-LD using only skos/dct terms.
 */
export function toSkos(scheme = ontology) {
  const normalized = normalizeScheme(scheme);
  const base = normalized.id;
  const conceptUri = (id) => `${base}#${id}`;
  const concepts = normalized.concepts;
  const top = concepts.filter((c) => !c.broader.length).map((c) => conceptUri(c.id));
  const jsonld = {
    "@context": { skos: SKOS_CONTEXT.skos, dct: SKOS_CONTEXT.dct },
    "@id": base,
    "@type": "skos:ConceptScheme",
    "dct:title": normalized.title,
    "dct:hasVersion": normalized.version,
    "skos:hasTopConcept": top,
    "skos:Concept": concepts.map((concept) => {
      const entry = {
        "@id": conceptUri(concept.id),
        "@type": "skos:Concept",
        "skos:inScheme": base,
        "skos:prefLabel": concept.prefLabels.map((l) => ({ "@language": l.language, "@value": l.value })),
        "skos:altLabel": concept.altLabels.map((l) => ({ "@language": l.language, "@value": l.value })),
        "skos:broader": concept.broader.map(conceptUri),
        "skos:narrower": concept.narrower.map(conceptUri),
        "skos:related": concept.related.map(conceptUri),
      };
      if (concept.externalMatches.length) {
        entry["skos:exactMatch"] = concept.externalMatches.map((match) => ({ "@id": match }));
      }
      return entry;
    }),
  };
  return jsonld;
}

export function skosJson(scheme = ontology) {
  return JSON.stringify(toSkos(scheme), null, 2);
}

export { normalizeScheme };
