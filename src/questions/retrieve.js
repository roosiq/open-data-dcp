// Deterministic analytics candidate retrieval and suitability scoring.
//
// This module is a consumer of the shared two-function node tools
// (search_nodes + get_node). It never reads index shards directly, never
// fetches publisher rows or arbitrary URLs, and never invents metadata.
// Candidate records/distributions come from get_node detail
// (node.attributes.record / node.attributes.distribution) or from the bounded
// live metadata fallback. Suitability scoring follows
// contracts/retrieval-and-scoring.md §2 exactly.

import { ontology, resolveConcepts, CONCEPT_ID_PATTERN } from "./ontology.js";
import { dedupeRecords, canonicalUrl } from "./identity.js";
import { normalizeLicence } from "./licence.js";
import { LIMITS } from "./limits.js";
import {
  tokenize as lookupTokenize,
  compareCodePoints,
} from "../nodes/lexical.js";
import harvestSources from "../../data/harvest-sources.json" with { type: "json" };

const CONCEPT_TYPES = Object.freeze([
  "measure",
  "dimension",
  "unit",
  "geography",
  "period",
  "population",
  "rowMeaning",
]);

const SINGLE_SLOTS = Object.freeze([
  "measure",
  "geography",
  "period",
  "population",
  "unit",
  "rowMeaning",
]);

const WEIGHTS = Object.freeze({
  measure: 6.0,
  geography: 3.0,
  period: 2.5,
  population: 2.0,
  unit: 1.5,
  rowMeaning: 1.5,
});

const DIMENSION_WEIGHT = 1.0;
const DIMENSION_CAP = 3.0;
const COVERAGE_BONUS = 1.0;
const STALE_BONUS = -1.5;
const RECORD_CREDIT_FACTOR = 0.5;
const LITERAL_CREDIT_FACTOR = 0.5;
const LITERAL_CREDIT_CAP = 2.0;

const LIVE_PORTALS = Object.freeze([
  "data.gov",
  "data.europa.eu",
  "open.canada.ca",
]);
const LIVE_PORTAL_SET = new Set(LIVE_PORTALS);
const INDEX_GAP_PATTERNS = [
  /^lookup-/,
  /^shard-/,
  /^candidate-cap$/,
  /^shard-fetch-cap$/,
  /^index-gap$/,
  /^overlay-unavailable$/,
  /^bm25-df-capped$/,
];

const STOPWORDS = new Set([
  "about", "a", "an", "and", "are", "as", "at", "be", "been", "being", "between", "both",
  "but", "by", "can", "compare", "compared", "could", "data", "dataset",
  "datasets", "did", "do", "does", "for", "from", "give", "had", "has", "have",
  "he", "her", "here", "him", "his", "how", "i", "if", "in", "into", "is", "it",
  "its", "list", "me", "most", "my", "no", "not", "of", "on", "or", "our", "out",
  "over", "please", "show", "so", "some", "tell", "than", "that", "the", "their",
  "them", "then", "there", "these", "they", "this", "those", "through", "to",
  "too", "under", "up", "us", "very", "was", "we", "were", "what", "when",
  "where", "which", "who", "whom", "why", "will", "with", "would", "you", "your",
]);

const MONTH_WORDS = new Set([
  "january", "jan", "february", "feb", "march", "mar", "april", "apr", "may",
  "june", "jun", "july", "jul", "august", "aug", "september", "sep", "sept",
  "october", "oct", "november", "nov", "december", "dec",
]);

// ---------------------------------------------------------------------------
// Ontology labels and source configuration
// ---------------------------------------------------------------------------

const CONCEPT_BY_ID = new Map();
const LABELS_BY_ID = new Map();

function pushLabel(list, value, language, kind) {
  if (typeof value !== "string" || !value.trim()) return;
  list.push({ value, language: language ?? null, kind });
}

for (const concept of ontology.concepts ?? []) {
  if (!concept || typeof concept.id !== "string") continue;
  CONCEPT_BY_ID.set(concept.id, concept);
  const labels = [];
  const pref = Array.isArray(concept.prefLabels)
    ? concept.prefLabels
    : concept.prefLabel && typeof concept.prefLabel === "object"
      ? Object.entries(concept.prefLabel).flatMap(([language, value]) =>
          Array.isArray(value) ? value.map((v) => ({ language, value: v })) : [{ language, value }]
        )
      : [];
  const alt = Array.isArray(concept.altLabels)
    ? concept.altLabels
    : concept.altLabel && typeof concept.altLabel === "object"
      ? Object.entries(concept.altLabel).flatMap(([language, value]) =>
          Array.isArray(value) ? value.map((v) => ({ language, value: v })) : [{ language, value }]
        )
      : [];
  for (const entry of pref) {
    if (!entry || typeof entry !== "object") continue;
    pushLabel(labels, entry.value, entry.language ?? null, "pref");
  }
  for (const entry of alt) {
    if (!entry || typeof entry !== "object") continue;
    pushLabel(labels, entry.value, entry.language ?? null, "alt");
  }
  LABELS_BY_ID.set(concept.id, labels);
}

const SOURCE_CONFIG = new Map();
for (const entry of harvestSources.sources ?? []) {
  if (entry && typeof entry.source === "string") SOURCE_CONFIG.set(entry.source, entry);
}

function sourceOrder(source) {
  const order = SOURCE_CONFIG.get(source)?.order;
  return Number.isFinite(order) ? order : 999;
}

function primaryLabel(id, language = "en") {
  const labels = LABELS_BY_ID.get(id) ?? [];
  const exact = labels.find((l) => l.kind === "pref" && l.language === language);
  if (exact) return exact.value;
  const pref = labels.find((l) => l.kind === "pref");
  if (pref) return pref.value;
  return labels[0]?.value ?? id.replace(/^[^:]+:/, "").replace(/-/g, " ");
}

function allLabels(id) {
  return LABELS_BY_ID.get(id) ?? [];
}

function round4(value) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round((value + Number.EPSILON) * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// ---------------------------------------------------------------------------
// Slots, period, and mapping normalisation
// ---------------------------------------------------------------------------

function canonicalSlotValues(value, type) {
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  const out = [];
  const seen = new Set();
  const push = (id) => {
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const item of items) {
    if (typeof item !== "string" || !item.trim()) continue;
    const raw = item.trim();
    const direct = CONCEPT_BY_ID.get(raw);
    if (direct && direct.type === type) {
      push(raw);
      continue;
    }
    const resolved = resolveConcepts(raw, ontology).filter((id) => id.startsWith(`${type}:`));
    if (resolved.length) {
      for (const id of resolved) push(id);
    } else if (CONCEPT_ID_PATTERN.test(raw) && raw.startsWith(`${type}:`)) {
      push(raw);
    }
  }
  return out;
}

function periodConcepts(period) {
  if (Array.isArray(period) || typeof period === "string") {
    return canonicalSlotValues(period, "period");
  }
  if (!period || typeof period !== "object") return [];
  if (period.kind === "year") {
    if (period.referenceDate === "annual-average") return ["period:annual"];
    return ["period:year"];
  }
  if (period.kind === "date") {
    if (period.month === 1 && period.day === 1) return ["period:january-1"];
    if (period.month === 1 && period.day == null && period.referenceDate === "january-1") {
      return ["period:january-1"];
    }
    return ["period:year"];
  }
  if (period.kind === "range") return ["period:year"];
  return [];
}

function buildRequired(plan) {
  const slots = plan && typeof plan === "object" && plan.slots && typeof plan.slots === "object"
    ? plan.slots
    : {};
  const required = {
    measure: canonicalSlotValues(slots.measure, "measure"),
    geography: canonicalSlotValues(slots.geography, "geography"),
    period: periodConcepts(slots.period),
    population: canonicalSlotValues(slots.population, "population"),
    unit: canonicalSlotValues(slots.unit, "unit"),
    rowMeaning: canonicalSlotValues(slots.rowMeaning, "rowMeaning"),
    dimensions: canonicalSlotValues(slots.dimensions, "dimension"),
  };
  return required;
}

function normalizeMappings(raw) {
  const byType = {};
  for (const type of CONCEPT_TYPES) byType[type] = [];
  if (!raw || typeof raw !== "object") return { byType };

  if (raw.byType && typeof raw.byType === "object") {
    for (const type of CONCEPT_TYPES) {
      const list = Array.isArray(raw.byType[type]) ? raw.byType[type] : [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const evidence = entry.evidence && typeof entry.evidence === "object" ? entry.evidence : null;
        const conceptId =
          typeof entry.conceptId === "string"
            ? entry.conceptId
            : entry.concept && typeof entry.concept.conceptId === "string"
              ? entry.concept.conceptId
              : null;
        byType[type].push({
          conceptType: entry.conceptType || type,
          relation: entry.relation,
          conceptId,
          evidence,
          quote: evidence?.quote,
          quoteLanguage: evidence?.quoteLanguage ?? null,
          sourcePath: evidence?.sourcePath ?? null,
          confidenceRule: entry.confidenceRule ?? null,
        });
      }
    }
    return { byType };
  }

  for (const type of CONCEPT_TYPES) {
    const list = Array.isArray(raw[type]) ? raw[type] : [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const evidence = entry.evidence && typeof entry.evidence === "object" ? entry.evidence : null;
      byType[type].push({
        conceptType: entry.conceptType || type,
        relation: entry.relation,
        conceptId: typeof entry.conceptId === "string" ? entry.conceptId : null,
        evidence,
        quote: evidence?.quote,
        quoteLanguage: evidence?.quoteLanguage ?? null,
        sourcePath: evidence?.sourcePath ?? null,
        confidenceRule: entry.confidenceRule ?? null,
      });
    }
  }
  return { byType };
}

function hasValidSameEvidence(mapping) {
  if (!mapping || mapping.relation !== "same" || typeof mapping.conceptId !== "string") return false;
  if (!mapping.evidence || typeof mapping.evidence !== "object") return false;
  const quote = mapping.evidence.quote;
  return typeof quote === "string" && quote.trim().length > 0;
}

function mappingSets(rawMappings) {
  const { byType } = normalizeMappings(rawMappings);
  const same = {};
  const related = {};
  const unresolved = {};
  for (const type of CONCEPT_TYPES) {
    const sameSet = new Set();
    const relatedSet = new Set();
    let hasUnresolved = false;
    for (const entry of byType[type]) {
      if (entry.relation === "same" && hasValidSameEvidence(entry)) {
        sameSet.add(entry.conceptId);
      } else if (entry.relation === "related" && entry.conceptId) {
        relatedSet.add(entry.conceptId);
      } else if (entry.relation === "unresolved" || entry.relation === "not-applicable") {
        hasUnresolved = true;
      }
    }
    same[type] = sameSet;
    related[type] = relatedSet;
    unresolved[type] = hasUnresolved;
  }
  return { byType, same, related, unresolved };
}

// ---------------------------------------------------------------------------
// Query derivation (bounded, canonical labels only)
// ---------------------------------------------------------------------------

function truncateQueryTokens(text, maxTokens = LIMITS.queryTokens, maxChars = 500) {
  const clean = String(text ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return { query: "", capped: false };
  const tokens = lookupTokenize(clean);
  const unique = [];
  const seen = new Set();
  let capped = false;
  for (const token of tokens) {
    if (seen.has(token)) continue;
    if (unique.length >= maxTokens) {
      capped = true;
      break;
    }
    seen.add(token);
    unique.push(token);
  }
  let query = unique.join(" ");
  if (query.length > maxChars) {
    capped = true;
    const trimmed = [];
    for (const token of unique) {
      if ((trimmed.join(" ").length + (trimmed.length ? 1 : 0) + token.length) > maxChars) break;
      trimmed.push(token);
    }
    query = trimmed.join(" ");
  }
  return { query, capped };
}

function slotConceptIdsForSearch(required) {
  const ids = [];
  const seen = new Set();
  const push = (id) => {
    if (typeof id !== "string" || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const type of ["measure", "geography", "period", "population", "unit", "rowMeaning", "dimensions"]) {
    for (const id of required[type] ?? []) push(id);
  }
  // A date/range period also carries a calendar-year aspect for search only;
  // required-slot satisfaction still uses the specific period concept.
  if (required.period.length && !ids.includes("period:year")) push("period:year");
  return ids;
}

function buildNodeSearchQuery(plan, required, options) {
  const labels = [];
  const seen = new Set();
  const pushLabelValue = (value) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    labels.push(trimmed);
  };
  for (const id of slotConceptIdsForSearch(required)) {
    pushLabelValue(primaryLabel(id, "en"));
  }
  let text = labels.join(" ");
  const isDiscover = plan && plan.operation === "discover";
  const question = typeof options?.question === "string" ? options.question.trim() : "";
  if (isDiscover && question) {
    text = question;
  } else if (!text && question) {
    // Non-discover plans without readable slots still need a bounded query;
    // derive from canonical ontology labels found in the question only.
    const resolved = resolveConcepts(question, ontology).slice(0, LIMITS.queryConcepts);
    text = resolved.map((id) => primaryLabel(id, "en")).join(" ");
  }
  if (!text) text = "data";
  return truncateQueryTokens(text, LIMITS.queryTokens, 500);
}

function buildLiveQuery(plan, required, options) {
  const labels = [];
  const seen = new Set();
  const push = (value) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    labels.push(trimmed);
  };
  for (const id of slotConceptIdsForSearch(required)) {
    for (const label of allLabels(id)) {
      push(label.value);
    }
  }
  if (!labels.length && plan && plan.operation === "discover" && typeof options?.question === "string") {
    // Only canonical ontology labels found in the question; never the raw
    // question text itself.
    for (const id of resolveConcepts(options.question, ontology).slice(0, LIMITS.queryConcepts)) {
      push(primaryLabel(id, "en"));
    }
  }
  return truncateQueryTokens(labels.join(" "), LIMITS.queryTokens, 500);
}

function markSequence(tokens, phraseTokens, used) {
  if (!phraseTokens.length || phraseTokens.length > tokens.length) return;
  for (let start = 0; start <= tokens.length - phraseTokens.length; start += 1) {
    let match = true;
    for (let i = 0; i < phraseTokens.length; i += 1) {
      if (tokens[start + i] !== phraseTokens[i]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    for (let i = 0; i < phraseTokens.length; i += 1) used.add(start + i);
  }
}

function markPeriodTokens(tokens, used, period) {
  if (!period || typeof period !== "object") return;
  const years = new Set();
  if (period.kind === "year") years.add(String(period.year));
  else if (period.kind === "date") years.add(String(period.year));
  else if (period.kind === "range") {
    years.add(String(period.from));
    years.add(String(period.to));
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (years.has(tok)) used.add(i);
    if (MONTH_WORDS.has(tok)) used.add(i);
    if (period.kind === "date") {
      if (period.month != null && MONTH_WORDS.has(String(period.month))) used.add(i);
      if (period.day != null && tok === String(period.day)) used.add(i);
    }
  }
}

function contentTokensFor(plan, required, options) {
  const question = typeof options?.question === "string" ? options.question : "";
  if (!question.trim()) return new Set();
  const tokens = lookupTokenize(question);
  const used = new Set();
  const conceptIds = new Set();
  for (const type of SINGLE_SLOTS) for (const id of required[type] ?? []) conceptIds.add(id);
  for (const id of required.dimensions ?? []) conceptIds.add(id);
  for (const id of conceptIds) {
    for (const label of allLabels(id)) {
      markSequence(tokens, lookupTokenize(label.value), used);
    }
  }
  markPeriodTokens(tokens, used, plan?.slots?.period);
  const out = new Set();
  const count = Math.min(tokens.length, 4096);
  for (let i = 0; i < count; i += 1) {
    if (used.has(i)) continue;
    const tok = tokens[i];
    if (!tok || STOPWORDS.has(tok)) continue;
    out.add(tok);
    if (out.size >= LIMITS.queryTokens) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Metadata literals, temporal coverage, staleness
// ---------------------------------------------------------------------------

function metadataTokenSet(record, distribution) {
  const out = new Set();
  const addText = (value) => {
    if (typeof value !== "string" || !value) return;
    for (const token of lookupTokenize(value)) out.add(token);
  };
  const addKeywords = (value) => {
    if (Array.isArray(value)) for (const item of value) addText(item);
    else addText(value);
  };
  const addLocalized = (list) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      addText(entry.title);
      addText(entry.description);
      addKeywords(entry.keywords);
    }
  };
  if (distribution) {
    addText(distribution.title);
    addText(distribution.description);
    addLocalized(distribution.localizedMetadata);
  }
  if (record) {
    addText(record.title);
    addText(record.description);
    addKeywords(record.keywords);
    addLocalized(record.localizedMetadata);
  }
  return out;
}

function literalCreditFor(record, distribution, contentTokens) {
  if (!contentTokens || contentTokens.size === 0) return 0;
  const metadata = metadataTokenSet(record, distribution);
  let found = 0;
  for (const token of contentTokens) {
    if (metadata.has(token)) found += 1;
  }
  return Math.min(LITERAL_CREDIT_CAP, LITERAL_CREDIT_FACTOR * found);
}

function toYear(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const y = Math.trunc(value);
    return y >= 1800 && y <= 2200 ? y : null;
  }
  if (typeof value === "string") {
    const m = /(1[89]\d{2}|2[01]\d{2})/.exec(value);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseTemporalRange(value) {
  if (value == null) return null;
  if (typeof value === "string") {
    const years = [...value.matchAll(/(1[89]\d{2}|2[01]\d{2})/g)].map((m) => Number(m[1]));
    if (!years.length) return null;
    return { startYear: Math.min(...years), endYear: Math.max(...years) };
  }
  if (typeof value === "number") {
    const y = toYear(value);
    return y == null ? null : { startYear: y, endYear: y };
  }
  if (Array.isArray(value)) {
    const years = value.map(toYear).filter((y) => y != null);
    return years.length ? { startYear: Math.min(...years), endYear: Math.max(...years) } : null;
  }
  if (typeof value === "object") {
    if (Array.isArray(value.years)) {
      const years = value.years.map(toYear).filter((y) => y != null);
      if (years.length) return { startYear: Math.min(...years), endYear: Math.max(...years) };
    }
    const start =
      toYear(value.start) ??
      toYear(value.startYear) ??
      toYear(value.startDate) ??
      toYear(value.from) ??
      toYear(value.min) ??
      toYear(value.begin) ??
      toYear(value.coverageStart);
    const end =
      toYear(value.end) ??
      toYear(value.endYear) ??
      toYear(value.endDate) ??
      toYear(value.to) ??
      toYear(value.max) ??
      toYear(value.finish) ??
      toYear(value.coverageEnd);
    if (start != null || end != null) {
      return { startYear: start ?? end, endYear: end ?? start };
    }
    if (value.year != null) {
      const y = toYear(value.year);
      if (y != null) return { startYear: y, endYear: y };
    }
    if (value.value != null) return parseTemporalRange(value.value);
    if (value.coverage != null) return parseTemporalRange(value.coverage);
  }
  return null;
}

function declaredTemporal(distribution) {
  if (!distribution || typeof distribution !== "object") return null;
  for (const key of [
    "temporalCoverage",
    "temporal",
    "temporalExtent",
    "timeCoverage",
    "timePeriod",
    "periodCoverage",
    "declaredCoverage",
    "coverageYears",
    "availableYears",
    "coverage",
    "dateRange",
  ]) {
    const parsed = parseTemporalRange(distribution[key]);
    if (parsed) return parsed;
  }
  if (distribution.startYear != null || distribution.endYear != null) {
    const start = toYear(distribution.startYear);
    const end = toYear(distribution.endYear);
    if (start != null || end != null) return { startYear: start ?? end, endYear: end ?? start };
  }
  if (distribution.temporalStart != null || distribution.temporalEnd != null) {
    const start = toYear(distribution.temporalStart);
    const end = toYear(distribution.temporalEnd);
    if (start != null || end != null) return { startYear: start ?? end, endYear: end ?? start };
  }
  return null;
}

function requestedWindow(period) {
  if (!period || typeof period !== "object") return null;
  if (period.kind === "year") return { startYear: period.year, endYear: period.year };
  if (period.kind === "date") return { startYear: period.year, endYear: period.year };
  if (period.kind === "range") {
    return {
      startYear: Math.min(period.from, period.to),
      endYear: Math.max(period.from, period.to),
    };
  }
  return null;
}

function temporalContains(range, requested) {
  if (!range || !requested) return false;
  return requested.startYear >= range.startYear && requested.endYear <= range.endYear;
}

function nowMsFrom(options) {
  const raw = options?.now;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function sourceConfigFor(source, sourceEntry) {
  const base = SOURCE_CONFIG.get(source) ?? {};
  const entry = sourceEntry && typeof sourceEntry === "object" ? sourceEntry : {};
  const merged = { ...base };
  for (const key of [
    "stalenessDays",
    "maxUpdateIntervalDays",
    "updateIntervalDays",
    "refreshDays",
    "expectedUpdateDays",
    "maxExpectedAgeDays",
  ]) {
    if (entry[key] != null) merged[key] = entry[key];
  }
  return merged;
}

function maxUpdateDays(config) {
  for (const key of [
    "maxUpdateIntervalDays",
    "updateIntervalDays",
    "refreshDays",
    "expectedUpdateDays",
    "maxExpectedAgeDays",
  ]) {
    if (typeof config?.[key] === "number" && config[key] > 0) return config[key];
  }
  return null;
}

function staleInfoFor(record, distribution, plan, context) {
  const source = record?.source ?? null;
  const sourceEntry = context.sourceMap.get(source) ?? null;
  const config = sourceConfigFor(source, sourceEntry);
  const nowMs = context.nowMs;
  let stale = false;
  let periodUncovered = false;
  let reason = null;

  const stalenessDays = typeof config.stalenessDays === "number" ? config.stalenessDays : 7;
  const harvestedAt = sourceEntry?.harvestedAt ?? record?.harvestedAt ?? null;
  if (stalenessDays > 0 && typeof harvestedAt === "string") {
    const harvestedMs = Date.parse(harvestedAt);
    if (!Number.isNaN(harvestedMs) && nowMs - harvestedMs > stalenessDays * 86400000) {
      stale = true;
      reason = "source-harvest-stale";
    }
  }

  const requested = requestedWindow(plan?.slots?.period ?? null);
  const range = declaredTemporal(distribution);
  if (requested && range) {
    if (!temporalContains(range, requested)) {
      periodUncovered = true;
      if (requested.endYear > range.endYear) {
        stale = true;
        reason = reason ?? "period-after-coverage";
      } else if (requested.startYear < range.startYear) {
        reason = reason ?? "period-before-coverage";
      }
    }
  }

  const intervalDays = maxUpdateDays(config);
  if (intervalDays && requested) {
    const modified = distribution?.modified ?? record?.modified ?? null;
    if (typeof modified === "string") {
      const modifiedMs = Date.parse(modified);
      if (!Number.isNaN(modifiedMs)) {
        const periodStart = Date.UTC(requested.startYear, 0, 1);
        if (modifiedMs < periodStart && modifiedMs + intervalDays * 86400000 < nowMs) {
          stale = true;
          reason = reason ?? "record-modified-old";
        }
      }
    }
  }

  return { stale, periodUncovered, reason, range, requested };
}

// ---------------------------------------------------------------------------
// Suitability scoring
// ---------------------------------------------------------------------------

function mappingHasConcept(mappingSetsValue, type, conceptId, includeRelated = false) {
  if (mappingSetsValue.same[type]?.has(conceptId)) return true;
  if (includeRelated && mappingSetsValue.related[type]?.has(conceptId)) return true;
  return false;
}

function conceptsRelated(a, b) {
  if (!a || !b || a === b) return false;
  const ca = CONCEPT_BY_ID.get(a);
  const cb = CONCEPT_BY_ID.get(b);
  if (ca && Array.isArray(ca.related) && ca.related.includes(b)) return true;
  if (cb && Array.isArray(cb.related) && cb.related.includes(a)) return true;
  return false;
}

function geographyScopeCompatibility(required, distMappings, recordMappings, record, distribution) {
  const wanted = required.geography ?? [];
  if (!wanted.length) return "compatible";
  const declared = new Set();
  for (const id of distMappings.same.geography ?? []) declared.add(id);
  // Dataset-level mappings never scope a distribution; only use record
  // geography for metadata-only candidates that have no distribution.
  if (!distribution) {
    for (const id of recordMappings.same.geography ?? []) declared.add(id);
  }
  // A per-row geography dimension (e.g. geo/country columns over many
  // countries) covers the requested geography even when the graph only has
  // example mappings from column descriptions; validation checks actual rows.
  if (hasVariableGeographyDimension(record, distribution)) return "compatible";
  if (!declared.size) return "unscoped";
  for (const candidate of declared) {
    for (const target of wanted) {
      if (candidate === target) return "compatible";
    }
  }
  return "incompatible";
}

// A distribution whose rows carry a geography column (e.g. a country/geo
// code dimension) is scoped per row rather than to one fixed adjacent
// geography. Metadata must provide the column and multi-geography row
// evidence; the requested scope is then verified against actual columns/rows
// by validation.
function hasVariableGeographyDimension(record, distribution) {
  if (!distribution || typeof distribution !== "object") return false;
  const columns = Array.isArray(distribution.columns) ? distribution.columns : [];
  let hasGeoColumn = false;
  for (const column of columns) {
    if (!column || typeof column !== "object") continue;
    const name = String(column.name ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const role = String(column.role ?? "").trim().toLowerCase();
    const description = String(column.description ?? "");
    if (
      ["geo", "geo_name", "country", "country_name", "country_code", "state", "state_name", "province", "province_name", "region", "region_name", "geography", "territory"].includes(name)
    ) {
      hasGeoColumn = true;
      break;
    }
    if (
      role === "entity" &&
      /(^|[^a-z])(geo|country|state|province|region|territory|area)([^a-z]|$)/i.test(`${name} ${description}`)
    ) {
      hasGeoColumn = true;
      break;
    }
  }
  if (!hasGeoColumn) return false;
  const evidenceText = [
    record?.title,
    record?.description,
    ...((record?.localizedMetadata ?? []).flatMap((entry) => [entry?.title, entry?.description])),
  ]
    .filter((value) => typeof value === "string" && value)
    .join(" ");
  const rowMeaningText = [];
  for (const mapping of record?.conceptMappings?.rowMeaning ?? []) {
    if (mapping?.relation === "same" && mapping?.evidence?.quote) {
      rowMeaningText.push(mapping.evidence.quote);
    }
  }
  const text = `${evidenceText} ${rowMeaningText.join(" ")}`;
  return (
    /\b(?:by|per)\s+(?:country|countries|state|states|province|provinces|region|regions|county|counties|municipality|municipalities)\b/i.test(text) ||
    /\bone\s+row\s+per\s+(?:country|state|province|region|county|municipality)\b/i.test(text)
  );
}

function relatedEvidenceFor(mappings, required) {
  for (const type of CONCEPT_TYPES) {
    const ids = type === "dimension" ? required.dimensions : required[type] ?? [];
    if (!ids.length) continue;
    for (const entry of mappings.byType[type] ?? []) {
      if (entry.relation !== "related" || !entry.conceptId) continue;
      if (ids.includes(entry.conceptId)) return true;
      if (ids.some((id) => conceptsRelated(id, entry.conceptId))) return true;
    }
  }
  return false;
}

function conceptEvidenceFor(mappings) {
  const out = [];
  for (const type of CONCEPT_TYPES) {
    for (const entry of mappings.byType[type] ?? []) {
      if (entry.relation !== "same" && entry.relation !== "related") continue;
      if (entry.relation === "same" && !hasValidSameEvidence(entry)) continue;
      if (!entry.conceptId) continue;
      out.push({
        conceptType: type,
        conceptId: entry.conceptId,
        relation: entry.relation,
        quote: entry.quote ?? null,
        quoteLanguage: entry.quoteLanguage ?? null,
        sourcePath: entry.sourcePath ?? null,
        confidenceRule: entry.confidenceRule ?? null,
      });
    }
  }
  return out;
}

function relatedMeasureEvidence(distMappings, recordMappings, requiredMeasures) {
  for (const mappings of [distMappings, recordMappings]) {
    for (const entry of mappings.byType.measure ?? []) {
      if (entry.relation !== "related" || !entry.conceptId) continue;
      if (requiredMeasures.includes(entry.conceptId)) return true;
      if (requiredMeasures.some((id) => conceptsRelated(id, entry.conceptId))) return true;
    }
  }
  return false;
}

function measureRelevanceFor(distMappings, recordMappings, required) {
  const requiredMeasures = required.measure ?? [];
  if (!requiredMeasures.length) return "not-required";
  if (requiredMeasures.some((id) => mappingHasConcept(distMappings, "measure", id, false))) {
    return "supported";
  }
  if (relatedMeasureEvidence(distMappings, recordMappings, requiredMeasures)) return "related";
  if (requiredMeasures.some((id) => mappingHasConcept(recordMappings, "measure", id, false))) {
    return "record-supported";
  }
  return "unrelated";
}

function evaluateBlueprint(blueprint, required, plan, context) {
  const { record, distribution } = blueprint;
  const distMappings = mappingSets(distribution?.conceptMappings);
  const recordMappings = mappingSets(record?.conceptMappings);
  const variableGeography = hasVariableGeographyDimension(record, distribution);
  const geoScope = geographyScopeCompatibility(required, distMappings, recordMappings, record, distribution);

  const slots = {
    measure: false,
    geography: false,
    period: false,
    population: false,
    unit: false,
    rowMeaning: false,
  };
  let answerScore = 0;
  for (const type of SINGLE_SLOTS) {
    const req = required[type] ?? [];
    if (!req.length) continue;
    let satisfied = req.some((id) => mappingHasConcept(distMappings, type, id, false));
    // A distribution with a per-row geography dimension covers the requested
    // geography; validation checks the actual column values.
    if (!satisfied && type === "geography" && variableGeography && distribution) {
      satisfied = true;
    }
    slots[type] = satisfied;
    if (satisfied) answerScore += WEIGHTS[type];
  }

  const matchedDimensions = (required.dimensions ?? []).filter((id) =>
    mappingHasConcept(distMappings, "dimension", id, false)
  );
  const dimensionScore = Math.min(DIMENSION_CAP, matchedDimensions.length * DIMENSION_WEIGHT);
  answerScore += dimensionScore;

  const stale = staleInfoFor(record, distribution, plan, context);
  const coverageBonus =
    required.period.length > 0 && stale.range && stale.requested &&
    temporalContains(stale.range, stale.requested)
      ? COVERAGE_BONUS
      : 0;
  answerScore += coverageBonus;
  if (stale.stale) answerScore += STALE_BONUS;

  let recordCredit = 0;
  for (const type of SINGLE_SLOTS) {
    const req = required[type] ?? [];
    if (!req.length || slots[type]) continue;
    if (req.some((id) => mappingHasConcept(recordMappings, type, id, false))) {
      recordCredit += RECORD_CREDIT_FACTOR * WEIGHTS[type];
    }
  }
  let recordDimensions = 0;
  for (const id of required.dimensions ?? []) {
    if (mappingHasConcept(distMappings, "dimension", id, false)) continue;
    if (mappingHasConcept(recordMappings, "dimension", id, false)) recordDimensions += 1;
  }
  recordCredit += RECORD_CREDIT_FACTOR * Math.min(DIMENSION_CAP, recordDimensions * DIMENSION_WEIGHT);

  const literalCredit = literalCreditFor(record, distribution, context.contentTokens);
  const discoveryScore = answerScore + recordCredit + literalCredit;
  const relatedEvidence = relatedEvidenceFor(distMappings, required);
  const measureRelevance = measureRelevanceFor(distMappings, recordMappings, required);

  return {
    blueprint,
    slots,
    geoCompatible: geoScope === "compatible" || (geoScope === "unscoped" && answerScore <= 0),
    variableGeography,
    measureRelevance,
    answerFull: answerScore,
    discoveryFull: discoveryScore,
    recordCredit,
    literalCredit,
    coverageBonus,
    stale,
    relatedEvidence,
    distMappings,
    recordMappings,
  };
}

// ---------------------------------------------------------------------------
// Candidate status and ordering
// ---------------------------------------------------------------------------

function normalizeGapList(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (typeof item === "string" && item.trim()) out.push(item.trim());
    else if (item && typeof item === "object" && typeof item.code === "string" && item.code.trim()) {
      out.push(item.code.trim());
    }
  }
  return out;
}

function licenceStatusFor(distribution) {
  if (!distribution) return "unknown";
  let status = distribution.licenceClaim?.status;
  if (!status && distribution.licenceClaim) {
    try {
      status = normalizeLicence(distribution.licenceClaim)?.status;
    } catch {
      status = null;
    }
  }
  if (status === "confirmed-open" || status === "ineligible" || status === "unknown") return status;
  return "unknown";
}

function licenceRank(status) {
  if (status === "confirmed-open") return 0;
  if (status === "ineligible") return 2;
  return 1;
}

function indexedFlags(hit) {
  const origin = hit?.origin === "live" ? "live" : "index";
  if (origin === "live") return { origin, indexed: false, searchedLive: true };
  return {
    origin,
    indexed: hit?.indexed === undefined ? true : hit.indexed === true,
    searchedLive: Boolean(hit?.searchedLive),
  };
}

// ---------------------------------------------------------------------------
// Live result normalisation / reconciliation
// ---------------------------------------------------------------------------

async function runLiveSearchBounded(fn, args, options) {
  const timeoutMs =
    typeof options?.liveTimeoutMs === "number" && options.liveTimeoutMs > 0
      ? options.liveTimeoutMs
      : LIMITS.liveMs;
  let signal = options?.signal;
  let controller = null;
  if (!signal && typeof AbortController !== "undefined") {
    controller = new AbortController();
    signal = controller.signal;
  }
  let timer = null;
  const callArgs = { ...args, signal, fetchImpl: options?.fetchImpl };
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // ignore abort errors
      }
      resolve({ __timedOut: true });
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => fn(callArgs)),
      timeoutPromise,
    ]);
    return result;
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

function normalizeLiveEntries(liveResult, liveQuery) {
  const rawSources = Array.isArray(liveResult?.sources) ? liveResult.sources : [];
  const entries = [];
  const addedGaps = new Set();
  let portalAttempts = 0;
  let statcanEntry = null;
  let droppedRegistry = false;

  for (const raw of rawSources) {
    if (!raw || typeof raw !== "object") continue;
    const source = typeof raw.source === "string" ? raw.source : null;
    if (!source) continue;
    if (source === "statcan") {
      statcanEntry = {
        source,
        query: raw.query ?? null,
        status: "skipped",
        added: 0,
        duplicates: 0,
        gap: "no-bounded-live-endpoint",
        ...(raw.error ? { error: raw.error } : {}),
      };
      continue;
    }
    if (source === "registry") {
      // The local registry is never live-searched.
      droppedRegistry = true;
      continue;
    }
    if (!LIVE_PORTAL_SET.has(source)) {
      addedGaps.add("unregistered-live-source");
      continue;
    }
    const status = typeof raw.status === "string" ? raw.status : "ok";
    if (status !== "skipped" && status !== "not-attempted") {
      if (portalAttempts >= LIMITS.livePortals) {
        addedGaps.add("live-portal-cap");
        continue;
      }
      portalAttempts += 1;
    }
    const entry = {
      source,
      query: raw.query ?? liveQuery ?? null,
      status,
      added: Number.isFinite(raw.added) ? raw.added : 0,
      duplicates: Number.isFinite(raw.duplicates) ? raw.duplicates : 0,
      gap: raw.gap ?? null,
    };
    if (raw.error) entry.error = String(raw.error);
    entries.push(entry);
  }

  if (!statcanEntry) {
    statcanEntry = {
      source: "statcan",
      query: null,
      status: "skipped",
      added: 0,
      duplicates: 0,
      gap: "no-bounded-live-endpoint",
    };
  }
  if (droppedRegistry) addedGaps.add("registry-not-live");
  entries.push(statcanEntry);
  return { entries, gaps: [...addedGaps] };
}

function liveOutcomeFromSearchSources(sourcesOut, liveQuery) {
  const entries = [];
  for (const source of sourcesOut) {
    const live = source?.live;
    if (!live || typeof live !== "object") continue;
    const status = typeof live.status === "string" ? live.status : "not-attempted";
    if (status === "not-attempted") continue;
    if (source.source === "registry") continue;
    entries.push({
      source: source.source,
      query: liveQuery || null,
      status,
      added: Number.isFinite(live.added) ? live.added : 0,
      duplicates: Number.isFinite(live.duplicates) ? live.duplicates : 0,
      gap: live.reason ?? null,
    });
  }
  if (entries.length && !entries.some((e) => e.source === "statcan")) {
    entries.push({
      source: "statcan",
      query: null,
      status: "skipped",
      added: 0,
      duplicates: 0,
      gap: "no-bounded-live-endpoint",
    });
  }
  const searchedSources = entries.filter((e) => e.source !== "statcan");
  const failed = entries
    .filter((e) => e.status === "failed" || e.status === "timeout")
    .map((e) => ({ source: e.source, status: e.status, error: e.error ?? e.gap ?? "failed" }));
  return {
    searchedSources: entries,
    duplicates: [],
    failed,
  };
}

function mergeRecordIfDuplicate(existing, incoming) {
  if (!existing || !incoming) return null;
  try {
    const merged = dedupeRecords([existing, incoming]);
    if (
      merged.length === 1 &&
      Array.isArray(merged[0].duplicates) &&
      merged[0].duplicates.length > 0
    ) {
      return merged[0];
    }
  } catch {
    // Fall through to key equality check below.
  }
  if (existing.key && incoming.key && existing.key === incoming.key) {
    const merged = dedupeRecords([existing, incoming]);
    if (merged.length >= 1) return merged[0];
  }
  return null;
}

function recordIdentityMatch(existing, incoming) {
  if (!existing || !incoming) return false;
  if (existing.key && incoming.key && existing.key === incoming.key) return true;
  if (existing.landing && incoming.landing) {
    const a = canonicalUrl(existing.landing);
    const b = canonicalUrl(incoming.landing);
    if (a && b && a === b) return true;
  }
  return false;
}

function distributionMatches(candidateDist, incomingDist) {
  if (!candidateDist || !incomingDist) return false;
  if (candidateDist.key && incomingDist.key && candidateDist.key === incomingDist.key) return true;
  for (const field of ["url", "accessUrl"]) {
    if (candidateDist[field] && incomingDist[field]) {
      const a = canonicalUrl(candidateDist[field]);
      const b = canonicalUrl(incomingDist[field]);
      if (a && b && a === b) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Main retrieval
// ---------------------------------------------------------------------------

export async function retrieve(plan, tools, options = {}) {
  const planObj = plan && typeof plan === "object" ? plan : {};
  const opts = options && typeof options === "object" ? options : {};
  const required = buildRequired(planObj);
  const context = {
    plan: planObj,
    required,
    nowMs: nowMsFrom(opts),
    sourceMap: new Map(),
    contentTokens: contentTokensFor(planObj, required, opts),
  };

  const searchRequest = buildNodeSearchQuery(planObj, required, opts);
  const liveRequest = buildLiveQuery(planObj, required, opts);

  const gapsSet = new Set();
  if (searchRequest.capped) gapsSet.add("query-token-cap");

  const blueprints = [];
  const detailCache = new Map();
  const recordCache = new Map();
  const recordKeysWithCandidates = new Set();
  const processedDistNodes = new Set();
  const toolsObj = tools && typeof tools === "object" ? tools : {};
  const searchFn = typeof toolsObj.search_nodes === "function" ? toolsObj.search_nodes : null;
  const getNodeFn = typeof toolsObj.get_node === "function" ? toolsObj.get_node : null;

  const searchArgs = {
    query: searchRequest.query,
    filters: { kinds: ["distribution", "dataset"] },
    limit: LIMITS.searchLimit,
  };

  let searchResult = null;
  let searchOk = false;
  if (searchFn) {
    try {
      const raw = await searchFn(searchArgs);
      if (raw && typeof raw === "object") {
        searchResult = raw;
        searchOk = true;
      } else {
        gapsSet.add("index-gap");
        searchResult = { results: [], sources: [], gaps: [] };
      }
    } catch {
      gapsSet.add("index-gap");
      searchResult = { results: [], sources: [], gaps: [] };
    }
  } else {
    gapsSet.add("index-gap");
    searchResult = { results: [], sources: [], gaps: [] };
  }

  for (const gap of normalizeGapList(searchResult.gaps)) gapsSet.add(gap);

  const searchSources = Array.isArray(searchResult.sources) ? searchResult.sources : [];
  const sourcesOut = [];
  for (const source of searchSources) {
    if (!source || typeof source !== "object" || typeof source.source !== "string") continue;
    const normalized = {
      ...source,
      indexed: source.indexed === undefined ? true : Boolean(source.indexed),
      searchedLive: Boolean(source.searchedLive),
      indexStatus: typeof source.indexStatus === "string" ? source.indexStatus : "complete",
      exhaustive: source.exhaustive === undefined ? true : Boolean(source.exhaustive),
      sampled: source.sampled ?? null,
      catalogTotal: source.catalogTotal ?? null,
      harvestedAt: source.harvestedAt ?? null,
      hits: Number.isFinite(source.hits) ? source.hits : 0,
      gaps: normalizeGapList(source.gaps),
      live:
        source.live && typeof source.live === "object"
          ? {
              status: typeof source.live.status === "string" ? source.live.status : "not-attempted",
              hits: Number.isFinite(source.live.hits) ? source.live.hits : 0,
              added: Number.isFinite(source.live.added) ? source.live.added : 0,
              reason: source.live.reason ?? null,
            }
          : { status: "not-attempted", hits: 0, added: 0, reason: null },
    };
    sourcesOut.push(normalized);
    context.sourceMap.set(normalized.source, normalized);
  }

  const snapshotHandle =
    typeof searchResult.snapshot?.handle === "string" ? searchResult.snapshot.handle : null;
  const snapshot =
    searchResult.snapshot && typeof searchResult.snapshot === "object"
      ? searchResult.snapshot
      : null;

  async function getDetail(nodeId) {
    if (!getNodeFn || typeof nodeId !== "string" || !nodeId) return null;
    if (detailCache.has(nodeId)) return detailCache.get(nodeId);
    let result = null;
    try {
      const response = await getNodeFn({ nodeId, snapshot: snapshotHandle });
      if (response && typeof response === "object") result = response;
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : null;
      if (code === "snapshot-expired") gapsSet.add("snapshot-expired");
      else gapsSet.add("get-node-failed");
      result = null;
    }
    detailCache.set(nodeId, result);
    return result;
  }

  function rawRecordFromDetail(detail) {
    const attrs = detail?.node?.attributes;
    if (!attrs || typeof attrs !== "object") return null;
    if (attrs.record && typeof attrs.record === "object") return attrs.record;
    if (attrs.key && Array.isArray(attrs.distributions)) return attrs;
    return null;
  }

  function rawDistributionFromDetail(detail) {
    const attrs = detail?.node?.attributes;
    if (!attrs || typeof attrs !== "object") return null;
    if (attrs.distribution && typeof attrs.distribution === "object") return attrs.distribution;
    if (attrs.key && attrs.recordKey && attrs.conceptMappings) return attrs;
    return null;
  }

  function datasetNodeIdFromDetail(detail, distribution, recordKey) {
    const edges = Array.isArray(detail?.relationships?.edges)
      ? detail.relationships.edges
      : [];
    for (const edge of edges) {
      const fromId = edge?.from?.nodeId ?? (typeof edge?.from === "string" ? edge.from : null);
      const toId = edge?.to?.nodeId ?? (typeof edge?.to === "string" ? edge.to : null);
      if (edge?.type === "in_dataset") {
        if (typeof toId === "string" && toId.startsWith("dataset:")) return toId;
        if (typeof fromId === "string" && fromId.startsWith("dataset:")) return fromId;
      }
      if (typeof toId === "string" && toId.startsWith("dataset:")) return toId;
      if (typeof fromId === "string" && fromId.startsWith("dataset:")) return fromId;
    }
    const key = distribution?.recordKey ?? recordKey ??
      detail?.node?.attributes?.recordKey ?? null;
    return key ? `dataset:${key}` : null;
  }

  function distributionNodeIdFromFieldDetail(detail) {
    const edges = Array.isArray(detail?.relationships?.edges)
      ? detail.relationships.edges
      : [];
    for (const edge of edges) {
      const fromId = edge?.from?.nodeId ?? (typeof edge?.from === "string" ? edge.from : null);
      const toId = edge?.to?.nodeId ?? (typeof edge?.to === "string" ? edge.to : null);
      if (typeof toId === "string" && toId.startsWith("distribution:")) return toId;
      if (typeof fromId === "string" && fromId.startsWith("distribution:")) return fromId;
    }
    const key = detail?.node?.attributes?.distributionKey ?? null;
    return key ? `distribution:${key}` : null;
  }

  function blueprintExists(recordKey, distributionKey) {
    return blueprints.some(
      (bp) =>
        bp.record?.key === recordKey &&
        (bp.distribution?.key ?? null) === (distributionKey ?? null)
    );
  }

  async function processDistributionNode(nodeId, hit, explicitFlags = null) {
    if (!nodeId || processedDistNodes.has(nodeId)) return false;
    processedDistNodes.add(nodeId);
    if (blueprints.length >= LIMITS.candidates) {
      gapsSet.add("candidate-cap");
      return false;
    }
    const detail = await getDetail(nodeId);
    if (!detail) return false;
    const distribution = rawDistributionFromDetail(detail);
    if (!distribution) {
      gapsSet.add("distribution-detail-unavailable");
      return false;
    }
    const distributionKey =
      distribution.key ?? detail?.node?.attributes?.distributionKey ?? nodeId.replace(/^distribution:/, "");
    const recordKey =
      distribution.recordKey ??
      detail?.node?.attributes?.recordKey ??
      (typeof detail?.node?.attributes?.recordKey === "string"
        ? detail.node.attributes.recordKey
        : null);

    let record = recordKey ? recordCache.get(recordKey) : null;
    let datasetNodeId = datasetNodeIdFromDetail(detail, distribution, recordKey);
    if (!record) {
      if (!datasetNodeId && recordKey) datasetNodeId = `dataset:${recordKey}`;
      if (datasetNodeId) {
        const datasetDetail = await getDetail(datasetNodeId);
        record = rawRecordFromDetail(datasetDetail);
      }
      if (record) {
        const key = record.key ?? recordKey;
        if (key) recordCache.set(key, record);
        if (recordKey) recordCache.set(recordKey, record);
      }
    }
    if (!record) {
      gapsSet.add("record-detail-unavailable");
      return false;
    }
    const flags = explicitFlags ?? indexedFlags(hit);
    const recordKeyFinal = record.key ?? recordKey ?? null;
    const distKeyFinal = distribution.key ?? distributionKey ?? null;
    if (blueprintExists(recordKeyFinal, distKeyFinal)) return false;
    blueprints.push({
      record,
      distribution,
      nodeId,
      datasetNodeId: datasetNodeId ?? (recordKeyFinal ? `dataset:${recordKeyFinal}` : null),
      hitLabel:
        hit?.label ??
        distribution.title ??
        record.title ??
        distributionKey ??
        recordKeyFinal,
      source: record.source ?? hit?.source ?? null,
      flags,
      liveBasis: false,
    });
    if (recordKeyFinal) recordKeysWithCandidates.add(recordKeyFinal);
    return true;
  }

  const rawHits = Array.isArray(searchResult.results) ? searchResult.results : [];
  const hits = rawHits.filter((hit) => hit && typeof hit.nodeId === "string" && hit.nodeId);
  const distributionHits = [];
  const fieldHits = [];
  const datasetHits = [];
  for (const hit of hits) {
    const kind =
      hit.kind ||
      (hit.nodeId.startsWith("distribution:")
        ? "distribution"
        : hit.nodeId.startsWith("dataset:")
          ? "dataset"
          : hit.nodeId.startsWith("field:")
            ? "field"
            : hit.nodeId.startsWith("concept:")
              ? "concept"
              : null);
    if (kind === "distribution") distributionHits.push(hit);
    else if (kind === "field") fieldHits.push(hit);
    else if (kind === "dataset") datasetHits.push(hit);
  }

  for (const hit of distributionHits) {
    await processDistributionNode(hit.nodeId, hit);
  }

  for (const hit of fieldHits) {
    const detail = await getDetail(hit.nodeId);
    if (!detail) continue;
    const distNodeId = distributionNodeIdFromFieldDetail(detail);
    if (!distNodeId) continue;
    if (blueprints.length >= LIMITS.candidates) {
      gapsSet.add("candidate-cap");
      break;
    }
    await processDistributionNode(distNodeId, hit);
  }

  for (const hit of datasetHits) {
    if (blueprints.length >= LIMITS.candidates) {
      gapsSet.add("candidate-cap");
      break;
    }
    const detail = await getDetail(hit.nodeId);
    if (!detail) continue;
    const record = rawRecordFromDetail(detail);
    if (!record) continue;
    const recordKey = record.key ?? detail?.node?.attributes?.recordKey ?? null;
    if (!recordKey) continue;
    if (recordKeysWithCandidates.has(recordKey)) continue;
    const dists = Array.isArray(record.distributions)
      ? record.distributions.slice(0, LIMITS.distributions)
      : [];
    if (dists.length === 0) {
      if (blueprints.length >= LIMITS.candidates) {
        gapsSet.add("candidate-cap");
        break;
      }
      if (!blueprintExists(recordKey, null)) {
        const flags = indexedFlags(hit);
        blueprints.push({
          record,
          distribution: null,
          nodeId: hit.nodeId,
          datasetNodeId: hit.nodeId,
          hitLabel: hit?.label ?? record.title ?? recordKey,
          source: record.source ?? hit?.source ?? null,
          flags,
          liveBasis: false,
        });
        recordCache.set(recordKey, record);
        recordKeysWithCandidates.add(recordKey);
      }
      continue;
    }
    let fetchedAny = false;
    for (const dist of dists) {
      if (blueprints.length >= LIMITS.candidates) {
        gapsSet.add("candidate-cap");
        break;
      }
      const distKey = dist && typeof dist.key === "string" ? dist.key : null;
      if (!distKey) continue;
      const distNodeId = `distribution:${distKey}`;
      if (processedDistNodes.has(distNodeId)) {
        fetchedAny = true;
        continue;
      }
      const added = await processDistributionNode(distNodeId, hit);
      if (added || recordKeysWithCandidates.has(recordKey)) fetchedAny = true;
    }
    if (!fetchedAny && !recordKeysWithCandidates.has(recordKey)) {
      gapsSet.add("distribution-detail-unavailable");
    }
    if (fetchedAny) recordCache.set(recordKey, record);
  }

  // Index-only search metadata for staleness/status.
  context.sourceMap = new Map(sourcesOut.map((s) => [s.source, s]));

  function buildWrappers() {
    const evaluated = blueprints
      .map((blueprint) => {
        const evaluation = evaluateBlueprint(blueprint, required, planObj, context);
        return { blueprint, ...evaluation };
      })
      .filter((wrapper) => wrapper.geoCompatible);
    const hasSupportedMeasure =
      required.measure.length === 0 ||
      evaluated.some(
        (wrapper) => wrapper.blueprint.distribution && wrapper.measureRelevance === "supported"
      );
    if (!hasSupportedMeasure) return evaluated;
    // Once a supported subject candidate exists, keep only candidates whose
    // measure evidence is supported, related, or record-level discovery.
    return evaluated.filter((wrapper) => wrapper.measureRelevance !== "unrelated");
  }

  function detectTriggers(wrappers) {
    const triggers = new Set();
    const searchGapsNow = new Set(gapsSet);
    for (const s of sourcesOut) for (const gap of s.gaps) searchGapsNow.add(gap);

    for (const gap of searchGapsNow) {
      if (INDEX_GAP_PATTERNS.some((re) => re.test(gap))) {
        triggers.add(gap);
        triggers.add("index-gap");
      }
      if (gap === "sample-partial" || gap === "sample-shortfall") triggers.add("sample-partial");
    }

    for (const source of sourcesOut) {
      const status = source.indexStatus;
      if (status === "failed") triggers.add("harvest-failed");
      if (status === "partial" || status === "skipped" || status === "missing") {
        triggers.add("index-gap");
        triggers.add("harvest-incomplete");
      }
      for (const gap of source.gaps) {
        if (INDEX_GAP_PATTERNS.some((re) => re.test(gap))) {
          triggers.add(gap);
          triggers.add("index-gap");
        }
        if (gap === "sample-shortfall" || gap === "sample-partial") {
          triggers.add("sample-partial");
        }
      }
      if (
        source.exhaustive === false ||
        (source.sampled != null && source.catalogTotal != null && source.sampled < source.catalogTotal)
      ) {
        triggers.add("sample-partial");
      }
      if (Array.isArray(source.failures) && source.failures.length) triggers.add("harvest-failed");
      if (Array.isArray(source.drops) && source.drops.length) triggers.add("harvest-incomplete");
      if (Array.isArray(source.strata)) {
        for (const stratum of source.strata) {
          if (stratum && stratum.available === false) triggers.add("sample-partial");
        }
      }
    }

    const answerCandidates = wrappers.filter(
      (w) => w.blueprint.distribution && w.answerFull > 0
    );
    if (required.measure.length > 0 && answerCandidates.length === 0) {
      triggers.add("no-answer-candidate");
    }
    if (planObj.operation !== "discover" && wrappers.length === 0) {
      triggers.add("no-answer-candidate");
    }
    if (wrappers.length === 0 && planObj.operation === "discover") {
      triggers.add("no-candidates");
    }

    if (wrappers.length > 0) {
      for (const type of SINGLE_SLOTS) {
        if (!required[type].length) continue;
        const anySatisfied = wrappers.some((w) => w.slots[type]);
        if (anySatisfied) continue;
        const anyUnresolved = wrappers.some((w) => {
          if (!w.blueprint.distribution) return false;
          return w.distMappings.unresolved[type] || w.distMappings.byType[type].length === 0;
        });
        if (anyUnresolved) triggers.add("unresolved-slot");
      }
      if (required.dimensions.length) {
        const anyDimSatisfied = wrappers.some((w) =>
          required.dimensions.some((id) =>
            mappingHasConcept(w.distMappings, "dimension", id, false)
          )
        );
        if (!anyDimSatisfied) {
          const anyUnresolved = wrappers.some(
            (w) => w.blueprint.distribution && w.distMappings.unresolved.dimension
          );
          if (anyUnresolved) triggers.add("unresolved-slot");
        }
      }

      if (required.geography.length) {
        const allCovered = required.geography.every((geo) =>
          wrappers.some((w) => {
            if (w.variableGeography) return true;
            const dist = w.blueprint.distribution;
            const rec = w.blueprint.record;
            // Either the distribution or its record declares a spatial mapping
            // to the requested geography concept.
            if (dist) {
              const dm = mappingSets(dist.conceptMappings);
              if (mappingHasConcept(dm, "geography", geo, true)) return true;
            }
            if (rec) {
              const rm = mappingSets(rec.conceptMappings);
              if (mappingHasConcept(rm, "geography", geo, true)) return true;
            }
            return false;
          })
        );
        if (!allCovered) triggers.add("uncovered-geography");
      }

      if (wrappers.some((w) => w.stale.periodUncovered)) triggers.add("uncovered-period");
      if (wrappers.some((w) => w.stale.stale)) triggers.add("stale");
    } else if (required.geography.length) {
      triggers.add("uncovered-geography");
    }

    if (opts.forceLive === true || opts.triggerLive === true) triggers.add("forced-live");
    if (opts.validationFailed === true || opts.attemptsExhausted === true || opts.noAnswer === true) {
      triggers.add("validation-failed");
    }
    return [...triggers].sort(compareCodePoints);
  }

  const searchWrappers = buildWrappers();
  const triggers = detectTriggers(searchWrappers);

  // Determine if the shared node search already performed its own bounded live
  // fallback. If so, do not repeat external portal calls.
  let liveAttempted = false;
  let liveOutcome = null;
  const anyLiveHit = hits.some((hit) => hit.origin === "live" || hit.searchedLive === true);
  const anyLiveSource = sourcesOut.some(
    (source) =>
      source.live &&
      typeof source.live.status === "string" &&
      source.live.status !== "not-attempted" &&
      source.live.status !== "skipped"
  );
  if (anyLiveHit || anyLiveSource) {
    liveAttempted = true;
    liveOutcome = liveOutcomeFromSearchSources(sourcesOut, liveRequest.query);
  }

  // Runtime catalog access belongs to search_nodes. A disabled or failed
  // search must not silently start a second portal fan-out in the planner.
  // Only an explicitly injected adapter is used for isolated scoring fixtures.
  const shouldCallLive = triggers.length > 0 && !liveAttempted && typeof opts.liveSearch === "function";
  if (shouldCallLive) {
    if (!liveRequest.query) {
      gapsSet.add("no-live-query");
    } else {
      const liveFn = opts.liveSearch;
      const conceptIds = [];
      const seenConcepts = new Set();
      for (const type of [...SINGLE_SLOTS, "dimensions"]) {
        for (const id of required[type] ?? []) {
          if (seenConcepts.has(id)) continue;
          if (conceptIds.length >= LIMITS.queryConcepts) {
            gapsSet.add("concept-resolution-cap");
            break;
          }
          seenConcepts.add(id);
          conceptIds.push(id);
        }
      }
      let liveResult = null;
      try {
        liveResult = await runLiveSearchBounded(
          liveFn,
          {
            query: liveRequest.query,
            conceptIds,
            filters: { kinds: ["distribution", "dataset"] },
          },
          opts
        );
      } catch (error) {
        gapsSet.add("live-search-failed");
        liveOutcome = {
          searchedSources: [],
          duplicates: [],
          failed: [
            {
              source: "live-search",
              status: "failed",
              error: typeof error?.code === "string" ? error.code : "live-search-error",
            },
          ],
        };
      }

      if (liveResult && liveResult.__timedOut) {
        gapsSet.add("live-timeout");
        liveOutcome = {
          searchedSources: [],
          duplicates: [],
          failed: [{ source: "live-search", status: "failed", error: "live-timeout" }],
        };
      } else if (liveResult && typeof liveResult === "object") {
        liveAttempted = true;
        const normalizedLive = normalizeLiveEntries(liveResult, liveRequest.query);
        for (const gap of normalizeGapList(liveResult.gaps)) gapsSet.add(gap);
        for (const gap of normalizedLive.gaps) gapsSet.add(gap);
        for (const gap of normalizedLive.gaps) {
          if (gap === "live-portal-cap" || gap === "registry-not-live" || gap === "unregistered-live-source") {
            gapsSet.add(gap);
          }
        }
        const entryBySource = new Map(normalizedLive.entries.map((e) => [e.source, e]));
        const duplicateGroups = Array.isArray(liveResult.duplicates) ? [...liveResult.duplicates] : [];
        const addedBySource = new Map();
        const duplicateBySource = new Map();

        const liveRecords = Array.isArray(liveResult.records) ? liveResult.records : [];
        for (const liveRecord of liveRecords) {
          if (!liveRecord || typeof liveRecord !== "object") continue;
          const liveSource = liveRecord.source ?? null;
          const distList = Array.isArray(liveRecord.distributions)
            ? liveRecord.distributions.slice(0, LIMITS.distributions)
            : [];

          // Find an existing record that this live record duplicates.
          let existing = null;
          for (const bp of blueprints) {
            if (!bp.record) continue;
            if (recordIdentityMatch(bp.record, liveRecord)) {
              existing = bp.record;
              break;
            }
            const merged = mergeRecordIfDuplicate(bp.record, liveRecord);
            if (merged) {
              existing = bp.record;
              break;
            }
          }

          if (existing) {
            const merged = mergeRecordIfDuplicate(existing, liveRecord) ?? existing;
            const existingKey = existing.key;
            for (const bp of blueprints) {
              if (bp.record?.key === existingKey || bp.record === existing) {
                bp.record = merged;
              }
            }
            if (merged.key) recordCache.set(merged.key, merged);
            recordKeysWithCandidates.add(merged.key ?? existingKey);
            let newDistributions = 0;
            for (const dist of distList) {
              if (!dist || typeof dist !== "object") continue;
              const duplicate = blueprints.some(
                (bp) =>
                  bp.record?.key === (merged.key ?? existingKey) &&
                  distributionMatches(bp.distribution, dist)
              );
              if (duplicate) continue;
              const distKey = dist.key;
              if (!distKey || blueprintExists(merged.key ?? existingKey, distKey)) continue;
              if (blueprints.length >= LIMITS.candidates) {
                gapsSet.add("candidate-cap");
                break;
              }
              blueprints.push({
                record: merged,
                distribution: dist,
                nodeId: `distribution:${distKey}`,
                datasetNodeId: merged.key ? `dataset:${merged.key}` : null,
                hitLabel: dist.title ?? merged.title ?? distKey,
                source: merged.source ?? liveSource,
                flags: { origin: "live", indexed: false, searchedLive: true },
                liveBasis: true,
              });
              newDistributions += 1;
            }
            for (const bp of blueprints) {
              if (bp.record?.key === (merged.key ?? existingKey)) {
                bp.flags = {
                  ...bp.flags,
                  searchedLive: true,
                  indexed: bp.flags.indexed && bp.flags.origin !== "live",
                };
              }
            }
            const dupCount = 1;
            if (liveSource) {
              duplicateBySource.set(liveSource, (duplicateBySource.get(liveSource) ?? 0) + dupCount);
            }
            duplicateGroups.push({
              recordKey: merged.key ?? existingKey ?? null,
              source: liveSource,
              duplicates: Array.isArray(merged.duplicates) ? merged.duplicates : [],
            });
            if (newDistributions > 0 && liveSource) {
              addedBySource.set(liveSource, (addedBySource.get(liveSource) ?? 0) + newDistributions);
            }
            continue;
          }

          // New live record.
          const liveFlags = { origin: "live", indexed: false, searchedLive: true };
          if (distList.length === 0) {
            if (blueprints.length >= LIMITS.candidates) {
              gapsSet.add("candidate-cap");
              break;
            }
            const recKey = liveRecord.key ?? null;
            blueprints.push({
              record: liveRecord,
              distribution: null,
              nodeId: recKey ? `dataset:${recKey}` : "dataset:live",
              datasetNodeId: recKey ? `dataset:${recKey}` : null,
              hitLabel: liveRecord.title ?? recKey,
              source: liveSource,
              flags: liveFlags,
              liveBasis: true,
            });
            if (recKey) {
              recordCache.set(recKey, liveRecord);
              recordKeysWithCandidates.add(recKey);
            }
            if (liveSource) addedBySource.set(liveSource, (addedBySource.get(liveSource) ?? 0) + 1);
          } else {
            let addedCount = 0;
            const recKey = liveRecord.key ?? null;
            for (const dist of distList) {
              if (!dist || typeof dist !== "object") continue;
              const distKey = dist.key;
              if (!distKey) continue;
              if (recKey && blueprintExists(recKey, distKey)) continue;
              if (blueprints.length >= LIMITS.candidates) {
                gapsSet.add("candidate-cap");
                break;
              }
              blueprints.push({
                record: liveRecord,
                distribution: dist,
                nodeId: `distribution:${distKey}`,
                datasetNodeId: recKey ? `dataset:${recKey}` : null,
                hitLabel: dist.title ?? liveRecord.title ?? distKey,
                source: liveSource ?? liveRecord.source ?? null,
                flags: liveFlags,
                liveBasis: true,
              });
              addedCount += 1;
            }
            if (recKey) {
              recordCache.set(recKey, liveRecord);
              recordKeysWithCandidates.add(recKey);
            }
            if (addedCount > 0 && liveSource) {
              addedBySource.set(liveSource, (addedBySource.get(liveSource) ?? 0) + 1);
            }
          }
        }

        // Preserve authoritative counts when the live module supplied them,
        // but never hide additions/duplicates discovered during merge.
        const searchedSources = normalizedLive.entries.map((entry) => {
          const added = addedBySource.get(entry.source) ?? 0;
          const duplicates = duplicateBySource.get(entry.source) ?? 0;
          const out = {
            ...entry,
            added: Math.max(entry.added ?? 0, added),
            duplicates: Math.max(entry.duplicates ?? 0, duplicates),
          };
          entryBySource.set(entry.source, out);
          return out;
        });

        liveOutcome = {
          searchedSources,
          duplicates: duplicateGroups,
          failed: searchedSources
            .filter((e) => e.status === "failed" || e.status === "timeout")
            .map((e) => ({
              source: e.source,
              status: e.status,
              error: e.error ?? e.gap ?? "failed",
            })),
        };
        for (const entry of searchedSources) {
          let sourceEntry = sourcesOut.find((s) => s.source === entry.source);
          if (!sourceEntry) {
            sourceEntry = {
              source: entry.source,
              indexed: false,
              searchedLive: false,
              indexStatus: "missing",
              exhaustive: false,
              sampled: null,
              catalogTotal: null,
              harvestedAt: null,
              hits: 0,
              gaps: [],
              live: { status: "not-attempted", hits: 0, added: 0, reason: null },
            };
            sourcesOut.push(sourceEntry);
          }
          const attempted = entry.status !== "skipped" && entry.status !== "not-attempted";
          sourceEntry.searchedLive = sourceEntry.searchedLive || attempted;
          sourceEntry.live = {
            status: entry.status,
            hits: (entry.added ?? 0) + (entry.duplicates ?? 0),
            added: entry.added ?? 0,
            reason: entry.gap ?? entry.error ?? null,
          };
        }
        context.sourceMap = new Map(sourcesOut.map((s) => [s.source, s]));
      }
    }
  } else if (triggers.length > 0 && liveAttempted) {
    // Search already ran live fallback; merge its per-source status into the
    // top-level source list (already present) and keep the assembled outcome.
  }

  // Merge sources already carrying live status from a shared search response.
  if (liveOutcome && liveAttempted && Array.isArray(liveOutcome.searchedSources)) {
    for (const entry of liveOutcome.searchedSources) {
      if (!entry || typeof entry.source !== "string") continue;
      let sourceEntry = sourcesOut.find((s) => s.source === entry.source);
      if (!sourceEntry && entry.source !== "statcan" && entry.source !== "registry") {
        sourceEntry = {
          source: entry.source,
          indexed: false,
          searchedLive: false,
          indexStatus: "missing",
          exhaustive: false,
          sampled: null,
          catalogTotal: null,
          harvestedAt: null,
          hits: 0,
          gaps: [],
          live: { status: "not-attempted", hits: 0, added: 0, reason: null },
        };
        sourcesOut.push(sourceEntry);
      }
      if (sourceEntry) {
        const attempted = entry.status !== "skipped" && entry.status !== "not-attempted";
        sourceEntry.searchedLive = sourceEntry.searchedLive || attempted;
        sourceEntry.live = {
          status: entry.status,
          hits: (entry.added ?? 0) + (entry.duplicates ?? 0),
          added: entry.added ?? 0,
          reason: entry.gap ?? entry.error ?? null,
        };
      }
    }
    const anyAttempt = liveOutcome.searchedSources.some(
      (e) => e.status !== "skipped" && e.status !== "not-attempted"
    );
    if (!anyAttempt) liveAttempted = false;
  }

  context.sourceMap = new Map(sourcesOut.map((s) => [s.source, s]));
  const finalWrappers = buildWrappers();

  const gapValues = new Set(gapsSet);
  for (const source of sourcesOut) {
    for (const gap of source.gaps) gapValues.add(gap);
    if (
      source.exhaustive === false ||
      (source.sampled != null && source.catalogTotal != null && source.sampled < source.catalogTotal)
    ) {
      gapValues.add("sample-partial");
    }
  }

  const selectedId =
    typeof opts.candidateId === "string" &&
    opts.candidateId.trim() &&
    !opts.candidateId.includes("://")
      ? opts.candidateId.trim()
      : null;

  const wrappers = finalWrappers.map((wrapper) => {
    const { blueprint } = wrapper;
    const { record, distribution } = blueprint;
    const recordKey = record?.key ?? distribution?.recordKey ?? null;
    const distributionKey = distribution?.key ?? null;
    const candidateId = `cand:${recordKey ?? ""}#${distributionKey ?? "dataset"}`;
    const licenceStatus = distribution ? licenceStatusFor(distribution) : "unknown";
    const flags = blueprint.flags ?? { indexed: false, searchedLive: false, origin: "live" };

    const reasons = [];
    let queryable;
    if (!distribution) {
      reasons.push("metadata-only");
      queryable = false;
    } else {
      queryable = null;
      reasons.push("not-yet-validated");
      const anyRequiredUnmet = SINGLE_SLOTS.some(
        (type) => required[type].length > 0 && !wrapper.slots[type]
      ) || (required.dimensions ?? []).some(
        (id) => !mappingHasConcept(wrapper.distMappings, "dimension", id, false)
      );
      if (anyRequiredUnmet) reasons.push("unresolved");
      if (licenceStatus === "ineligible") reasons.push("licence-ineligible");
      else if (licenceStatus !== "confirmed-open") reasons.push("licence-unresolved");
      if (wrapper.stale.stale) reasons.push("stale");
      if (licenceStatus === "confirmed-open") {
        // No additional licence reason.
      }
    }

    // Attach disclosed lookup/index/source gap codes deterministically.
    const extraGaps = new Set();
    for (const gap of gapValues) extraGaps.add(gap);
    if (distribution) {
      for (const source of sourcesOut) {
        if (source.source !== record?.source) continue;
        for (const gap of source.gaps) extraGaps.add(gap);
      }
    }
    for (const gap of [...extraGaps].sort(compareCodePoints)) {
      if (!reasons.includes(gap)) reasons.push(gap);
    }

    const group = (() => {
      if (licenceStatus === "ineligible") return 3;
      const subjectSupported =
        wrapper.measureRelevance === "supported" || wrapper.measureRelevance === "not-required";
      if (distribution && wrapper.answerFull > 0 && subjectSupported) return 1;
      if (wrapper.relatedEvidence || wrapper.discoveryFull > 0) return 2;
      return 2;
    })();

    const conceptEvidence = distribution
      ? conceptEvidenceFor(wrapper.distMappings)
      : conceptEvidenceFor(wrapper.recordMappings);

    const status = {
      indexed: flags.origin === "live" ? false : Boolean(flags.indexed),
      searchedLive: Boolean(flags.searchedLive),
      reachable: null,
      queryable,
      reasons,
    };

    const candidate = {
      candidateId,
      recordKey,
      distributionKey,
      nodeId: blueprint.nodeId,
      datasetNodeId: blueprint.datasetNodeId,
      snapshot: snapshotHandle,
      kind: distribution ? "distribution" : "dataset",
      label: blueprint.hitLabel ?? distribution?.title ?? record?.title ?? null,
      publisher: record?.publisher ?? null,
      source: record?.source ?? blueprint.source ?? null,
      record,
      distribution,
      status,
      searchStatus: status,
      licenceStatus,
      answerScore: round4(wrapper.answerFull),
      discoveryScore: round4(wrapper.discoveryFull),
      score: round4(wrapper.answerFull),
      group,
      groupRank: group,
      conceptEvidence,
      duplicates: Array.isArray(record?.duplicates) ? record.duplicates : [],
      relatedEvidence: wrapper.relatedEvidence,
      selected: selectedId != null && candidateId === selectedId,
    };
    return {
      candidate,
      answerFull: wrapper.answerFull,
      discoveryFull: wrapper.discoveryFull,
      licenceRank: licenceRank(licenceStatus),
      sourceOrder: sourceOrder(candidate.source),
    };
  });

  wrappers.sort(
    (a, b) =>
      a.candidate.groupRank - b.candidate.groupRank ||
      b.answerFull - a.answerFull ||
      b.discoveryFull - a.discoveryFull ||
      a.licenceRank - b.licenceRank ||
      a.sourceOrder - b.sourceOrder ||
      compareCodePoints(a.candidate.recordKey ?? "", b.candidate.recordKey ?? "") ||
      compareCodePoints(
        a.candidate.distributionKey ?? "",
        b.candidate.distributionKey ?? ""
      )
  );

  const candidates = wrappers.map((wrapper, index) => ({
    ...wrapper.candidate,
    rank: index + 1,
  }));

  const liveTriggers = [...triggers].sort(compareCodePoints);
  return {
    candidates,
    sources: sourcesOut,
    gaps: [...gapValues].sort(compareCodePoints),
    snapshot,
    indexed:
      candidates.some((c) => c.status.indexed) ||
      sourcesOut.some((s) => s.indexed === true),
    searchedLive:
      candidates.some((c) => c.status.searchedLive) ||
      (liveAttempted &&
        Array.isArray(liveOutcome?.searchedSources) &&
        liveOutcome.searchedSources.some(
          (e) => e.status !== "skipped" && e.status !== "not-attempted"
        )) ||
      false,
    liveOutcome,
    triggers: liveTriggers,
    liveFallback: {
      triggered: liveTriggers.length > 0,
      triggers: liveTriggers,
      attempted: Boolean(liveAttempted),
    },
    selectedCandidateId: candidates.find((c) => c.selected)?.candidateId ?? null,
  };
}

export default retrieve;
