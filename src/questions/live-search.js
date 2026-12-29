// Bounded live catalog metadata fallback.
// Metadata only: no publisher rows are fetched. Queries are derived solely from
// canonical ontology labels/synonyms and normalized source filters, never raw
// question text; all returned records use the shared catalog normalizers.

import { LIMITS } from "./limits.js";
import { ontology as defaultOntology, getConceptIndex, resolveConcepts } from "./ontology.js";
import { normalizeRecord, canonicalSource } from "./catalogs.js";
import { dedupeRecords } from "./identity.js";
import { fetchJson, providerHeaders } from "../adapters/common.js";
import { findDataset } from "../registry.js";

const LIVE_PORTALS = Object.freeze([
  {
    source: "data.gov",
    paging: "cursor-after",
    mode: "cursor-after",
    pageSize: 20,
    maxPages: 2,
  },
  {
    source: "data.europa.eu",
    paging: "eu-page-limit",
    mode: "eu-page-limit",
    pageSize: 20,
    maxPages: 2,
  },
  {
    source: "open.canada.ca",
    paging: "ckan-start-rows",
    mode: "ckan-start-rows",
    pageSize: 50,
    maxPages: 2,
  },
]);

const OFFLINE_SOURCES = Object.freeze([
  { source: "statcan", mode: "offline-full-snapshot", gap: "no-bounded-live-endpoint" },
  { source: "registry", mode: "registry-local", gap: "local-registry-not-live" },
]);

// Provider catalogs are opt-in for the node search path (providerSearch: true)
// so callers that only expect the three government portals keep their exact
// coverage contract. The registry and Explore use the adapters directly.
const PROVIDER_PORTALS = Object.freeze([
  { source: "huggingface", paging: "hf-limit", mode: "hf-limit", pageSize: 20, maxPages: 1 },
  { source: "kaggle", paging: "kaggle-page", mode: "kaggle-page", pageSize: 20, maxPages: 1 },
]);

const FILTER_CONCEPT_KEYS = Object.freeze([
  "conceptIds",
  "concepts",
  "measure",
  "geography",
  "dimensions",
  "dimension",
  "population",
  "unit",
  "rowMeaning",
]);

const QUERY_CONCEPT_TYPES = new Set(["measure", "geography", "population", "dimension", "rowMeaning"]);
const QUERY_TYPE_ORDER = ["measure", "geography", "population", "dimension", "rowMeaning", "unit", "period"];
const MAX_RAW_PER_SOURCE = 100;
// Portal keyword search is AND-ish in practice: a soup of every alias yields
// zero matches. Keep a small set of salient canonical concepts and tokens.
const MAX_QUERY_CONCEPTS = 4;
const MAX_QUERY_TOKENS = 12;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function cleanText(value) {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validLanguage(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(s) ? s : null;
}

function liveError(code, message) {
  const err = new Error(message);
  err.liveCode = code;
  return err;
}

function safeError(error) {
  if (error && typeof error.liveCode === "string") {
    return { code: error.liveCode, message: error.message };
  }
  if (error && error.code === "rate-limited") {
    return { code: "rate-limited", message: "Upstream metadata request was rate limited." };
  }
  if (error && error.extra && error.extra.reason === "timeout") {
    return { code: "timeout", message: "Upstream metadata request timed out." };
  }
  if (error && error.extra && error.extra.reason === "aborted") {
    return { code: "aborted", message: "Upstream metadata request was aborted." };
  }
  if (error && error.code === "upstream-unavailable") {
    const status = error.extra && Number.isFinite(error.extra.upstream_status)
      ? error.extra.upstream_status
      : null;
    const out = {
      code: "upstream-unavailable",
      message: status
        ? `Upstream metadata request failed (HTTP ${status}).`
        : "Upstream metadata request failed.",
    };
    if (status != null) out.status = status;
    return out;
  }
  return { code: "upstream-unavailable", message: "Upstream metadata request failed." };
}

function gapForError(error) {
  if (!error) return null;
  if (error.code === "timeout") return "live-timeout";
  if (error.code === "aborted") return "live-aborted";
  if (error.code === "rate-limited") return "live-rate-limited";
  if (error.code === "invalid-response") return "live-invalid-response";
  if (error.code === "cursor-not-advancing") return "live-paging-failed";
  return "live-source-failed";
}

function addConceptId(list, seen, value, byId) {
  if (typeof value !== "string") return;
  const id = value.trim();
  if (!id || seen.has(id) || !byId.has(id)) return;
  seen.add(id);
  list.push(id);
}

function collectConceptIds(params, byId) {
  const out = [];
  const seen = new Set();
  const rawIds = Array.isArray(params.conceptIds)
    ? params.conceptIds
    : params.conceptIds != null
      ? [params.conceptIds]
      : [];
  for (const value of rawIds) addConceptId(out, seen, value, byId);

  const filters = params.filters && typeof params.filters === "object" ? params.filters : {};
  for (const key of FILTER_CONCEPT_KEYS) {
    const value = filters[key];
    if (Array.isArray(value)) for (const item of value) addConceptId(out, seen, item, byId);
    else addConceptId(out, seen, value, byId);
  }
  if (out.length === 0 && typeof params.query === "string" && params.query.trim()) {
    for (const id of resolveConcepts(params.query, defaultOntology)) {
      addConceptId(out, seen, id, byId);
    }
  }
  return out.slice(0, LIMITS.queryConcepts);
}

function pickConceptLabel(concept, language) {
  if (!concept) return "";
  const prefs = Array.isArray(concept.prefLabels) ? concept.prefLabels : [];
  const alts = Array.isArray(concept.altLabels) ? concept.altLabels : [];
  const find = (list, lang) =>
    list.find((entry) => entry && entry.language === lang && cleanText(entry.value));
  if (language) {
    const inLanguage = find(prefs, language) || find(alts, language);
    if (inLanguage) return cleanText(inLanguage.value);
  }
  const english = find(prefs, "en") || find(alts, "en");
  if (english) return cleanText(english.value);
  const firstPref = prefs.find((entry) => entry && cleanText(entry.value));
  if (firstPref) return cleanText(firstPref.value);
  const firstAlt = alts.find((entry) => entry && cleanText(entry.value));
  if (firstAlt) return cleanText(firstAlt.value);
  if (concept.prefLabel && typeof concept.prefLabel.en === "string") return cleanText(concept.prefLabel.en);
  return "";
}

function sanitizeQueryLabel(text) {
  return cleanText(text)
    .replace(/[^\p{L}\p{N}\s'’-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function deriveQuery(conceptIds, filters, byId) {
  const language = validLanguage(filters && filters.language);
  const concepts = [];
  conceptIds.forEach((id, index) => {
    const concept = byId.get(id);
    if (!concept) return;
    const type = concept.type || id.slice(0, id.indexOf(":"));
    concepts.push({ concept, type, index });
  });
  let selected = concepts.filter((entry) => QUERY_CONCEPT_TYPES.has(entry.type));
  if (!selected.length) selected = concepts;
  selected.sort((a, b) => {
    const pa = QUERY_TYPE_ORDER.indexOf(a.type);
    const pb = QUERY_TYPE_ORDER.indexOf(b.type);
    return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb) || a.index - b.index;
  });
  selected = selected.slice(0, MAX_QUERY_CONCEPTS);

  const tokens = [];
  const seen = new Set();
  const maxTokens = Math.min(LIMITS.queryTokens, MAX_QUERY_TOKENS);
  for (const { concept } of selected) {
    const label = sanitizeQueryLabel(pickConceptLabel(concept, language));
    if (!label) continue;
    const norm = label.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    for (const token of label.split(" ")) {
      if (!token) continue;
      if (tokens.length >= maxTokens) break;
      const key = token.toLowerCase();
      if (seen.has(`t:${key}`)) continue;
      seen.add(`t:${key}`);
      tokens.push(token);
    }
    if (tokens.length >= maxTokens) break;
  }
  let text = tokens.join(" ").slice(0, 180).trim();
  text = sanitizeQueryLabel(text);
  return text;
}

function requestedSources(filters, portals = LIVE_PORTALS) {
  if (!filters || !Array.isArray(filters.sources) || filters.sources.length === 0) return null;
  const out = new Set();
  for (const value of filters.sources) {
    if (typeof value !== "string") continue;
    const canonical = canonicalSource(value);
    if (portals.some((portal) => portal.source === canonical)) out.add(canonical);
  }
  return out;
}

function liveProviderFor(url) {
  try {
    const host = new URL(String(url)).hostname;
    if (host === "huggingface.co") return "huggingface";
    if (host === "www.kaggle.com") return "kaggle";
  } catch { /* ignore malformed */ }
  return null;
}

async function fetchLiveJson(url, ctx) {
  if (ctx.signal && ctx.signal.aborted) {
    throw liveError("aborted", "Upstream metadata request was aborted.");
  }
  const remaining = Math.min(ctx.phaseDeadline, ctx.sourceDeadline) - Date.now();
  if (remaining <= 0) throw liveError("timeout", "Upstream metadata request timed out.");
  const timeoutMs = Math.max(1, Math.min(remaining, ctx.sourceMs));
  const provider = liveProviderFor(url);
  const authDescriptor = provider ? findDataset(`${provider}:catalog`)?.auth : null;
  const auth = authDescriptor ? providerHeaders(authDescriptor, ctx.env || {}, url) : {};
  return fetchJson(
    url,
    {
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal,
      headers: { accept: "application/json", ...auth },
      ...(provider ? { redirect: "error" } : {}),
    },
    timeoutMs
  );
}

function newPageState(portal) {
  return {
    raws: [],
    pages: 0,
    exhausted: false,
    error: null,
    gap: null,
    rewound: false,
    mode: portal.mode,
  };
}

async function fetchDataGov(portal, queryText, ctx) {
  const state = newPageState(portal);
  let after = null;
  const seenCursors = new Set();
  for (let index = 0; index < portal.maxPages; index++) {
    try {
      const url = new URL("https://catalog.data.gov/search");
      url.searchParams.set("q", queryText);
      url.searchParams.set("per_page", String(portal.pageSize));
      if (after) url.searchParams.set("after", after);
      const data = await fetchLiveJson(url.toString(), ctx);
      state.pages++;
      if (!data || !Array.isArray(data.results)) {
        throw liveError("invalid-response", "Upstream metadata response shape was invalid.");
      }
      for (const raw of data.results) {
        if (raw && typeof raw === "object") state.raws.push(raw);
      }
      const next = typeof data.after === "string" && data.after ? data.after : null;
      if (!next) {
        state.exhausted = true;
        break;
      }
      if (seenCursors.has(next) || next === after) {
        state.error = safeError(liveError("cursor-not-advancing", "Upstream paging cursor did not advance."));
        state.gap = gapForError(state.error);
        break;
      }
      seenCursors.add(next);
      after = next;
    } catch (error) {
      state.error = safeError(error);
      state.gap = gapForError(state.error);
      break;
    }
  }
  return state;
}

async function fetchDataEuropa(portal, queryText, ctx) {
  const state = newPageState(portal);
  for (let index = 0, page = 1; index < portal.maxPages; index++, page++) {
    try {
      const url = new URL("https://data.europa.eu/api/hub/search/search");
      url.searchParams.set("q", queryText);
      url.searchParams.set("limit", String(portal.pageSize));
      url.searchParams.set("page", String(page));
      url.searchParams.set("filter", "dataset");
      const data = await fetchLiveJson(url.toString(), ctx);
      state.pages++;
      const result = data && data.result;
      if (!result || !Array.isArray(result.results)) {
        throw liveError("invalid-response", "Upstream metadata response shape was invalid.");
      }
      for (const raw of result.results) {
        if (raw && typeof raw === "object") state.raws.push(raw);
      }
      const items = result.results;
      const total = typeof result.count === "number" ? result.count : null;
      if (
        items.length < portal.pageSize ||
        (total != null && page * portal.pageSize >= total)
      ) {
        state.exhausted = true;
        break;
      }
    } catch (error) {
      state.error = safeError(error);
      state.gap = gapForError(state.error);
      break;
    }
  }
  return state;
}

async function fetchOpenCanada(portal, queryText, ctx) {
  const state = newPageState(portal);
  for (let index = 0, start = 0; index < portal.maxPages; index++, start += portal.pageSize) {
    try {
      const url = new URL("https://open.canada.ca/data/api/3/action/package_search");
      url.searchParams.set("q", queryText);
      url.searchParams.set("rows", String(portal.pageSize));
      url.searchParams.set("start", String(start));
      url.searchParams.set("sort", "metadata_modified desc");
      const data = await fetchLiveJson(url.toString(), ctx);
      state.pages++;
      const result = data && data.result;
      if (!result || !Array.isArray(result.results)) {
        throw liveError("invalid-response", "Upstream metadata response shape was invalid.");
      }
      for (const raw of result.results) {
        if (raw && typeof raw === "object") state.raws.push(raw);
      }
      const items = result.results;
      const total = typeof result.count === "number" ? result.count : null;
      if (
        items.length < portal.pageSize ||
        (total != null && start + portal.pageSize >= total)
      ) {
        state.exhausted = true;
        break;
      }
    } catch (error) {
      state.error = safeError(error);
      state.gap = gapForError(state.error);
      break;
    }
  }
  return state;
}

async function fetchHuggingFace(portal, queryText, ctx) {
  const state = newPageState(portal);
  try {
    const url = new URL("https://huggingface.co/api/datasets");
    url.searchParams.set("limit", String(portal.pageSize));
    url.searchParams.set("full", "true");
    if (queryText) url.searchParams.set("search", queryText);
    const data = await fetchLiveJson(url.toString(), ctx);
    state.pages++;
    if (!Array.isArray(data)) {
      throw liveError("invalid-response", "Upstream metadata response shape was invalid.");
    }
    for (const raw of data) {
      if (raw && typeof raw === "object" && !raw.private) state.raws.push(raw);
    }
    state.exhausted = data.length < portal.pageSize;
  } catch (error) {
    state.error = safeError(error);
    state.gap = gapForError(state.error);
  }
  return state;
}

async function fetchKaggle(portal, queryText, ctx) {
  const state = newPageState(portal);
  try {
    const url = new URL("https://www.kaggle.com/api/v1/datasets/list");
    url.searchParams.set("search", queryText);
    url.searchParams.set("page", "1");
    url.searchParams.set("group", "public");
    url.searchParams.set("sortBy", "hottest");
    const data = await fetchLiveJson(url.toString(), ctx);
    state.pages++;
    if (!Array.isArray(data)) {
      throw liveError("invalid-response", "Upstream metadata response shape was invalid.");
    }
    for (const raw of data) {
      if (raw && typeof raw === "object" && !raw.isPrivate) state.raws.push(raw);
    }
    state.exhausted = data.length < portal.pageSize;
  } catch (error) {
    state.error = safeError(error);
    state.gap = gapForError(state.error);
  }
  return state;
}

function fetchPortal(portal, queryText, ctx) {
  if (portal.source === "data.gov") return fetchDataGov(portal, queryText, ctx);
  if (portal.source === "data.europa.eu") return fetchDataEuropa(portal, queryText, ctx);
  if (portal.source === "open.canada.ca") return fetchOpenCanada(portal, queryText, ctx);
  if (portal.source === "huggingface") return fetchHuggingFace(portal, queryText, ctx);
  if (portal.source === "kaggle") return fetchKaggle(portal, queryText, ctx);
  return Promise.resolve(newPageState(portal));
}

function skippedRun(portal, reason) {
  return {
    portal,
    skipped: reason,
    raws: [],
    pages: 0,
    exhausted: false,
    error: null,
    gap: reason,
    rewound: false,
    mode: portal.mode,
    records: [],
    normalizationFailures: 0,
  };
}

function normalizePortalRecords(portal, raws, harvestedAt) {
  const records = [];
  let failures = 0;
  for (const raw of raws.slice(0, MAX_RAW_PER_SOURCE)) {
    try {
      records.push(
        normalizeRecord(portal.source, raw, harvestedAt, { scheme: defaultOntology })
      );
    } catch {
      failures++;
    }
  }
  return { records, failures };
}

function buildOfflineSource(offline) {
  return {
    source: offline.source,
    query: null,
    status: "skipped",
    hits: 0,
    added: 0,
    duplicates: 0,
    gap: offline.gap,
    gaps: [offline.gap],
    searchedLive: false,
    paging: { mode: offline.mode, pages: 0, exhausted: false, rewound: false },
    live: { status: "skipped", hits: 0, added: 0, reason: offline.gap },
  };
}

/**
 * Search bounded external catalog metadata for records missing from the index.
 *
 * Returns normalized MetadataRecord[] (deduplicated with provenance), per-source
 * status outcomes, and visible coverage gaps. Only Data.gov, data.europa.eu and
 * Open Canada are queried, with at most two native-paging pages each. Statistics
 * Canada and the local registry are recorded as skipped, never searched live.
 */
export async function liveSearch(params = {}) {
  const query = typeof params.query === "string" ? params.query : "";
  const filters = params.filters && typeof params.filters === "object" ? params.filters : {};
  const fetchImpl = typeof params.fetchImpl === "function" ? params.fetchImpl : globalThis.fetch;
  const signal = params.signal || null;
  const harvestedAt = new Date().toISOString();

  const sourceMs = clampInt(params.sourceTimeoutMs, LIMITS.liveSourceMs, 1, LIMITS.liveSourceMs);
  const phaseMs = clampInt(params.phaseTimeoutMs, LIMITS.liveMs, 1, LIMITS.liveMs);

  const { byId } = getConceptIndex(defaultOntology);
  const conceptIds = collectConceptIds({ ...params, query, filters }, byId);
  const queryText = deriveQuery(conceptIds, filters, byId);
  const portals = params.providerSearch === true ? [...LIVE_PORTALS, ...PROVIDER_PORTALS] : LIVE_PORTALS;
  const sourceFilter = requestedSources(filters, portals);

  const baseCtx = {
    fetchImpl,
    signal,
    env: params.env || {},
    sourceMs,
    phaseDeadline: Date.now() + phaseMs,
  };

  const runs = await Promise.all(
    portals.map(async (portal) => {
      if (!queryText) return skippedRun(portal, "no-safe-query");
      if (sourceFilter && !sourceFilter.has(portal.source)) {
        return skippedRun(portal, "not-requested");
      }
      const ctx = { ...baseCtx, sourceDeadline: Date.now() + sourceMs };
      const state = await fetchPortal(portal, queryText, ctx);
      const { records, failures } = normalizePortalRecords(portal, state.raws, harvestedAt);
      return {
        portal,
        skipped: null,
        ...state,
        records,
        normalizationFailures: failures,
      };
    })
  );

  const allRecords = runs.flatMap((run) => run.records);
  const merged = dedupeRecords(allRecords);
  for (const record of merged) record.searchedLive = true;

  const counts = new Map(runs.map((run) => [run.portal.source, { added: 0, duplicates: 0 }]));
  for (const record of merged) {
    const source = canonicalSource(record.source);
    const entry = counts.get(source);
    if (entry) entry.added++;
    for (const duplicate of Array.isArray(record.duplicates) ? record.duplicates : []) {
      const duplicateEntry = counts.get(canonicalSource(duplicate.source));
      if (duplicateEntry) duplicateEntry.duplicates++;
    }
  }

  const sources = [];
  for (const run of runs) {
    const portal = run.portal;
    if (run.skipped) {
      sources.push({
        source: portal.source,
        query: queryText,
        status: "skipped",
        hits: 0,
        added: 0,
        duplicates: 0,
        gap: run.skipped,
        gaps: [run.skipped],
        searchedLive: false,
        paging: { mode: portal.mode, pages: 0, exhausted: false, rewound: false },
        live: { status: "skipped", hits: 0, added: 0, reason: run.skipped },
      });
      continue;
    }
    const count = counts.get(portal.source) || { added: 0, duplicates: 0 };
    const hits = run.records.length;
    const error = run.error || null;
    const status = error ? (run.pages === 0 ? "failed" : "partial") : "ok";
    const gap =
      run.gap || (run.normalizationFailures > 0 ? "normalization-failed" : null);
    const outcome = {
      source: portal.source,
      query: queryText,
      status,
      hits,
      added: count.added,
      duplicates: count.duplicates,
      gaps: gap ? [gap] : [],
      searchedLive: true,
      paging: {
        mode: portal.mode,
        pages: run.pages,
        exhausted: Boolean(run.exhausted) && !error,
        rewound: false,
      },
      live: {
        status: error ? "failed" : "ok",
        hits,
        added: count.added,
        reason: gap,
      },
    };
    if (gap) outcome.gap = gap;
    if (error) outcome.error = error;
    sources.push(outcome);
  }
  for (const offline of OFFLINE_SOURCES) sources.push(buildOfflineSource(offline));

  const gaps = [];
  for (const outcome of sources) {
    if (!outcome.gap) continue;
    if (outcome.gap === "not-requested") continue;
    gaps.push(outcome.gap);
  }

  return {
    records: merged,
    sources,
    gaps: [...new Set(gaps)],
  };
}
