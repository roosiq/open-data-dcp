// Pure helpers shared by the question orchestration API and verified replay.
// Everything here is deterministic and side-effect free: no IO, no logging,
// and no raw question text is accepted or copied into any output.

import { ontology } from './ontology.js';
import { stableStringify } from '../lib.js';

export const THREAD_VERSION = 1;

// Candidate IDs are opaque prefixed keys (`cand:<recordKey>#<distributionKey>`).
// Generated keys may contain `#`, `~`, `_`, and `/`; these are never URLs and
// `://` remains explicitly forbidden.
export const CANDIDATE_ID_MAX_CHARS = 640;
export const CANDIDATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#~\/-]{0,639}$/;

export function isObj(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isObj(value)) {
    const out = {};
    for (const [key, value2] of Object.entries(value)) out[key] = clone(value2);
    return out;
  }
  return value;
}

export function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function newThreadId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return `t-${globalThis.crypto.randomUUID()}`;
    }
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(12);
      globalThis.crypto.getRandomValues(bytes);
      return `t-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch {
    /* fall through to a non-security session id */
  }
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function threadSlots(plan) {
  const slots = isObj(plan?.slots) ? clone(plan.slots) : {};
  return { operation: plan?.operation ?? slots.operation ?? null, ...slots };
}

export function priorThread(context, fallbackThreadId) {
  if (!isObj(context) || context.version !== THREAD_VERSION) return null;
  const rawSlots = isObj(context.slots) ? clone(context.slots) : {};
  const out = {
    version: THREAD_VERSION,
    threadId: typeof context.threadId === 'string' && context.threadId
      ? context.threadId
      : fallbackThreadId || newThreadId(),
    slots: rawSlots,
  };
  if (typeof context.selectedCandidateId === 'string' && context.selectedCandidateId) {
    out.selectedCandidateId = context.selectedCandidateId;
  }
  return out;
}

/**
 * Session thread for the next turn. A failed follow-up keeps the prior scope
 * instead of overwriting it with a rejected/partial attempt.
 */
export function buildThread({ context, plan, outcome, selectedCandidateId, fallbackThreadId }) {
  const prior = priorThread(context, fallbackThreadId);
  const threadId = prior?.threadId || fallbackThreadId || newThreadId();
  if (prior && outcome !== 'answered') {
    const kept = clone(prior);
    kept.threadId = threadId;
    return kept;
  }
  const thread = {
    version: THREAD_VERSION,
    threadId,
    slots: threadSlots(plan),
  };
  if (typeof selectedCandidateId === 'string' && selectedCandidateId) {
    thread.selectedCandidateId = selectedCandidateId;
  } else if (prior?.selectedCandidateId && outcome !== 'answered') {
    thread.selectedCandidateId = prior.selectedCandidateId;
  }
  return thread;
}

export function buildPlan(plan) {
  return {
    parseVersion: plan?.parseVersion ?? null,
    operation: plan?.operation ?? null,
    slots: clone(plan?.slots ?? {}),
    interpretation: plan?.interpretation ?? '',
    unresolved: Array.isArray(plan?.unresolved) ? [...plan.unresolved] : [],
    changes: Array.isArray(plan?.changes) ? clone(plan.changes) : [],
    clarification: plan?.clarification ? clone(plan.clarification) : null,
  };
}

function ontologyConcept(id) {
  const list = Array.isArray(ontology?.concepts) ? ontology.concepts : [];
  return list.find((concept) => concept && concept.id === id) || null;
}

function conceptLabel(id) {
  const concept = ontologyConcept(id);
  const pref = concept?.prefLabel;
  if (pref && typeof pref === 'object') {
    if (typeof pref.en === 'string') return pref.en;
    if (Array.isArray(pref.en) && typeof pref.en[0] === 'string') return pref.en[0];
    if (typeof pref.value === 'string') return pref.value;
  }
  if (Array.isArray(concept?.prefLabels)) {
    const en = concept.prefLabels.find((label) => label && (label.language === 'en' || label.language == null));
    if (en && typeof en.value === 'string') return en.value;
  }
  return null;
}

const MEASURE_LABELS = {
  'measure:name-count': 'count of occurrences by given name',
  'measure:population': 'population',
  'measure:unemployment-rate': 'unemployment rate',
  'measure:quasi-jobless-households': 'quasi-jobless households',
  'measure:unemployment-count': 'unemployment count',
};

const GEOGRAPHY_LABELS = {
  'geography:ca-ns': 'Nova Scotia (CA-NS)',
  'geography:us-ca': 'California (US-CA)',
  'geography:us': 'United States (US)',
  'geography:ca': 'Canada (CA)',
  'geography:de': 'Germany (DE)',
  'geography:fr': 'France (FR)',
  'geography:gb': 'United Kingdom (GB)',
};

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export function periodLabel(period) {
  if (!period || typeof period !== 'object') return '';
  if (period.kind === 'year') {
    return period.referenceDate === 'annual-average'
      ? `annual average for ${period.year}`
      : `${period.year} calendar year`;
  }
  if (period.kind === 'date') {
    const month = Number.isInteger(period.month) ? (MONTHS[period.month - 1] || `month ${period.month}`) : '';
    const day = period.day != null ? `${period.day} ` : '';
    return `${day}${month} ${period.year ?? ''}`.trim();
  }
  if (period.kind === 'range') return `${period.from ?? period.startYear ?? ''}–${period.to ?? period.endYear ?? ''}`;
  return '';
}

export function filtersFromSlots(slots) {
  const filters = {};
  const dims = Array.isArray(slots?.dimensions) ? slots.dimensions : [];
  for (const id of dims) {
    if (id === 'dimension:sex-girls') filters.sex = 'female';
    else if (id === 'dimension:sex-boys') filters.sex = 'male';
    else if (typeof id === 'string' && id.startsWith('dimension:')) {
      const value = id.slice('dimension:'.length);
      if (!filters.dimension) filters.dimension = [];
      filters.dimension.push(value);
    }
  }
  if (isObj(slots?.filters)) {
    for (const [key, value] of Object.entries(slots.filters)) filters[key] = clone(value);
  }
  return filters;
}

export function filterSummary(slots) {
  const out = [];
  const dims = Array.isArray(slots?.dimensions) ? slots.dimensions : [];
  for (const id of dims) {
    if (id === 'dimension:sex-girls') out.push('sex = female');
    else if (id === 'dimension:sex-boys') out.push('sex = male');
    else if (typeof id === 'string') out.push(id.replace(/^dimension:/, '').replace(/-/g, ' '));
  }
  if (isObj(slots?.filters)) {
    for (const [key, value] of Object.entries(slots.filters)) {
      if (Array.isArray(value)) out.push(`${key} = ${value.join('|')}`);
      else if (value !== null && typeof value !== 'object') out.push(`${key} = ${value}`);
    }
  }
  return uniqueStrings(out);
}

export function buildScope(plan, sourceMeta = null) {
  const slots = isObj(plan?.slots) ? plan.slots : {};
  const measures = Array.isArray(slots.measure) ? slots.measure : [];
  const measureText = measures
    .map((id) => MEASURE_LABELS[id] || conceptLabel(id) || String(id).replace(/^measure:/, '').replace(/-/g, ' '))
    .filter(Boolean)
    .join(' and ');
  const geos = Array.isArray(slots.geography) ? slots.geography : [];
  const geographyText = geos
    .map((id) => GEOGRAPHY_LABELS[id] || conceptLabel(id) || String(id).replace(/^geography:/, '').replace(/-/g, ' '))
    .filter(Boolean)
    .join(' and ');
  let ranking = '';
  if (plan?.operation === 'rank' && isObj(slots.rank)) {
    ranking = `top ${slots.rank.n}${slots.rank.ensureTies !== false ? ', ties included' : ''}`;
  } else if (plan?.operation === 'total') ranking = 'total';
  else if (plan?.operation === 'lookup') ranking = 'exact lookup';
  else if (plan?.operation === 'discover') ranking = 'discovery only';

  const scope = {
    measure: measureText,
    geography: geographyText,
    period: periodLabel(slots.period),
    filters: filterSummary(slots),
    ranking,
  };
  const src = sourceMeta || {};
  const sourceName =
    src.publisher ||
    src.dataset?.publisher ||
    src.record?.publisher ||
    src.distribution?.publisher ||
    '';
  if (sourceName) scope.source = sourceName;
  return scope;
}

export function candidateLicenceStatus(candidate) {
  const direct =
    candidate?.licenceStatus ??
    candidate?.searchStatus?.licenceStatus ??
    candidate?.status?.licenceStatus;
  if (typeof direct === 'string' && direct) return direct;
  if (typeof candidate?.status === 'string' && /^(confirmed-open|unknown|ineligible)$/.test(candidate.status)) {
    return candidate.status;
  }
  const claim = candidate?.distribution?.licenceClaim || candidate?.licenceClaim || candidate?.record?.licenceClaim;
  if (isObj(claim) && typeof claim.status === 'string' && claim.status) return claim.status;
  return 'unknown';
}

export function candidateClaim(candidate) {
  if (isObj(candidate?.distribution?.licenceClaim)) return candidate.distribution.licenceClaim;
  if (isObj(candidate?.licenceClaim)) return candidate.licenceClaim;
  return null;
}

function candidateSearchStatus(candidate) {
  const existing = isObj(candidate?.searchStatus)
    ? candidate.searchStatus
    : (isObj(candidate?.status) ? candidate.status : {});
  const reasons = uniqueStrings(Array.isArray(existing.reasons) ? existing.reasons : []);
  const reachable = typeof existing.reachable === 'boolean' ? existing.reachable : null;
  let queryable = null;
  if (existing.queryable === false) queryable = false;
  else if (existing.queryable === true) queryable = null; // only validation may set true
  return {
    indexed: Boolean(existing.indexed ?? candidate?.indexed ?? false),
    searchedLive: Boolean(existing.searchedLive ?? candidate?.searchedLive ?? false),
    reachable,
    queryable,
    reasons,
  };
}

function compactEvidenceEntry(entry, fallbackType) {
  if (!isObj(entry)) return null;
  const evidence = isObj(entry.evidence) ? entry.evidence : entry;
  const conceptId = typeof entry.conceptId === 'string' && entry.conceptId ? entry.conceptId : null;
  if (!conceptId) return null;
  const relation = typeof entry.relation === 'string' && entry.relation ? entry.relation : null;
  if (relation && relation !== 'same' && relation !== 'related') return null;
  const quote = typeof evidence.quote === 'string' && evidence.quote.trim()
    ? evidence.quote.trim().slice(0, 240)
    : null;
  const out = {
    conceptType: entry.conceptType || fallbackType || null,
    conceptId,
    relation,
  };
  if (quote) out.quote = quote;
  if (typeof evidence.sourcePath === 'string' && evidence.sourcePath) out.sourcePath = evidence.sourcePath;
  return out;
}

function conceptEvidence(candidate) {
  const raw = [];
  if (Array.isArray(candidate?.conceptEvidence)) raw.push(...candidate.conceptEvidence);
  const mappings = candidate?.distribution?.conceptMappings;
  if (isObj(mappings)) {
    for (const [conceptType, entries] of Object.entries(mappings)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) raw.push({ ...(isObj(entry) ? entry : {}), conceptType: entry?.conceptType || conceptType });
    }
  }
  const out = [];
  const seenTypes = new Set();
  for (const entry of raw) {
    const compact = compactEvidenceEntry(entry);
    if (!compact) continue;
    // Keep one concise quote per concept type; repeated dimension/sex quotes
    // add bulk without adding inspection value.
    const typeKey = compact.conceptType || compact.conceptId.split(':')[0];
    if (seenTypes.has(typeKey)) continue;
    seenTypes.add(typeKey);
    out.push(compact);
    if (out.length >= 7) break;
  }
  return out;
}

function duplicateSummaries(candidate) {
  const raw = candidate?.duplicates ?? candidate?.record?.duplicates;
  if (!Array.isArray(raw)) return [];
  const out = raw.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (!isObj(entry)) return String(entry);
    const source = entry.source ? `${entry.source}` : '';
    const key = entry.key || entry.rawSourcePath || entry.landing || '';
    return [source, key].filter(Boolean).join(':') || stableStringify(entry);
  });
  return uniqueStrings(out).slice(0, 20);
}

export function normalizeCandidate(raw, index = 0) {
  const record = isObj(raw?.record) ? raw.record : {};
  const distribution = isObj(raw?.distribution) ? raw.distribution : {};
  const recordKey = raw?.recordKey || record.key || distribution.recordKey || '';
  const distributionKey = raw?.distributionKey || distribution.key || '';
  const candidateId =
    typeof raw?.candidateId === 'string' && raw.candidateId
      ? raw.candidateId
      : `c-${distributionKey || recordKey || index + 1}`;
  const answerScoreRaw = raw?.answerScore ?? raw?.score?.answer ?? raw?.score;
  const discoveryScoreRaw = raw?.discoveryScore ?? raw?.score?.discovery;
  const answerScore = Number.isFinite(Number(answerScoreRaw)) ? Number(answerScoreRaw) : 0;
  const discoveryScore = Number.isFinite(Number(discoveryScoreRaw)) ? Number(discoveryScoreRaw) : 0;
  const out = {
    ...raw,
    candidateId,
    recordKey,
    distributionKey,
    record,
    distribution,
    label: raw?.label || distribution.title || record.title || candidateId,
    title: raw?.title || distribution.title || record.title || candidateId,
    publisher: raw?.publisher || record.publisher || distribution.publisher || '',
    licenceStatus: candidateLicenceStatus(raw),
    answerScore,
    discoveryScore,
    searchStatus: candidateSearchStatus(raw),
    conceptEvidence: conceptEvidence(raw),
    duplicates: duplicateSummaries(raw),
  };
  return out;
}

export function searchStatusForOutput(candidate) {
  const status = isObj(candidate?.searchStatus) ? candidate.searchStatus : candidateSearchStatus(candidate);
  return {
    indexed: Boolean(status.indexed),
    searchedLive: Boolean(status.searchedLive),
    reachable: typeof status.reachable === 'boolean' ? status.reachable : null,
    queryable: typeof status.queryable === 'boolean' ? status.queryable : null,
    reasons: uniqueStrings(status.reasons),
  };
}

export function candidateLicenceForOutput(candidate) {
  const claim = candidateClaim(candidate) ||
    (isObj(candidate?.record?.licenceClaim) ? candidate.record.licenceClaim : {});
  const out = { status: candidateLicenceStatus(candidate) };
  const id = claim.normalizedId || claim.rawId || '';
  const label = claim.rawLabel || '';
  const url = claim.url || claim.evidenceUrl || '';
  if (id) out.id = id;
  if (label) out.label = label;
  if (url) out.url = url;
  if (typeof claim.commercial === 'boolean') out.commercial = claim.commercial;
  if (typeof claim.shareAlike === 'boolean') out.shareAlike = claim.shareAlike;
  return out;
}

export function searchCandidateForOutput(candidate) {
  const out = {
    candidateId: candidate.candidateId,
    recordKey: candidate.recordKey,
    distributionKey: candidate.distributionKey,
    title: candidate.title,
    publisher: candidate.publisher,
    licenceStatus: candidate.licenceStatus,
    licence: candidateLicenceForOutput(candidate),
    answerScore: candidate.answerScore,
    discoveryScore: candidate.discoveryScore,
    searchStatus: searchStatusForOutput(candidate),
    conceptEvidence: Array.isArray(candidate.conceptEvidence) ? candidate.conceptEvidence : [],
    duplicates: Array.isArray(candidate.duplicates) ? candidate.duplicates : [],
  };
  const source = candidate.source || candidate.record?.source;
  if (typeof source === 'string' && source) out.source = source;
  if (candidate.nodeId) out.nodeId = candidate.nodeId;
  return out;
}

export function addSearchReason(candidate, reason) {
  if (!candidate || !reason) return;
  const reasons = Array.isArray(candidate.searchStatus?.reasons) ? candidate.searchStatus.reasons : [];
  if (!reasons.includes(reason)) reasons.push(reason);
  if (!candidate.searchStatus) candidate.searchStatus = candidateSearchStatus(candidate);
  candidate.searchStatus.reasons = reasons;
}

export function normalizeSearch(retrieved, candidates) {
  const liveOutcome =
    retrieved?.liveOutcome ??
    retrieved?.search?.liveOutcome ??
    (() => {
      const searchedLive = Boolean(
        retrieved?.searchedLive ??
        retrieved?.search?.searchedLive ??
        (Array.isArray(retrieved?.sources) && retrieved.sources.some((source) => source && source.searchedLive))
      );
      if (!searchedLive) return null;
      return {
        searchedSources: Array.isArray(retrieved?.sources) ? clone(retrieved.sources) : [],
        duplicates: Array.isArray(retrieved?.duplicates) ? clone(retrieved.duplicates) : [],
        failed: Array.isArray(retrieved?.failed) ? clone(retrieved.failed) : [],
      };
    })();
  const indexed = Boolean(
    retrieved?.indexed ??
    retrieved?.search?.indexed ??
    (candidates.some((candidate) => candidate.searchStatus?.indexed) ||
      (Array.isArray(retrieved?.sources) && retrieved.sources.some((source) => source && source.indexed)))
  );
  const searchedLive = Boolean(
    retrieved?.searchedLive ??
    retrieved?.search?.searchedLive ??
    (Array.isArray(liveOutcome?.searchedSources) && liveOutcome.searchedSources.length > 0)
  );
  const seen = new Set();
  const uniqueCandidates = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const identity = candidate.candidateId ||
      `${candidate.recordKey || ''}#${candidate.distributionKey || ''}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    uniqueCandidates.push(candidate);
  }
  const limit = 25;
  const mapped = uniqueCandidates.slice(0, limit).map(searchCandidateForOutput);
  return {
    indexed,
    searchedLive: Boolean(searchedLive),
    liveOutcome: liveOutcome ? clone(liveOutcome) : null,
    candidatesTotal: uniqueCandidates.length,
    candidatesTruncated: uniqueCandidates.length > mapped.length,
    candidates: mapped,
  };
}

export function sourceStatusForCandidate(candidate, overrides = {}) {
  const status = isObj(candidate?.searchStatus) ? candidate.searchStatus : {};
  const reachable = overrides.reachable !== undefined
    ? overrides.reachable
    : (typeof status.reachable === 'boolean' ? status.reachable : null);
  const queryable = overrides.queryable !== undefined
    ? overrides.queryable
    : (typeof status.queryable === 'boolean' ? status.queryable : null);
  return {
    indexed: Boolean(status.indexed),
    searchedLive: Boolean(status.searchedLive),
    reachable,
    queryable,
  };
}

function licenceForEvidence(validation, source, candidate) {
  const vm = validation?.validated || {};
  const known = isObj(vm.licence) ? vm.licence : {};
  const claim = source?.licenceClaim || candidate?.distribution?.licenceClaim || {};
  const id = known.id || claim.normalizedId || '';
  return {
    id,
    url: known.url || claim.url || '',
    commercial: known.commercial ?? claim.commercial ?? null,
    shareAlike: known.shareAlike ?? claim.shareAlike ?? null,
    credit: known.credit || claim.credit || source?.credit || '',
  };
}

export function buildEvidence({
  plan,
  candidate,
  table,
  source,
  validation,
  calculation,
  searchStatus,
  cacheStatus,
  freshOrTemporary,
  retrievedAt,
}) {
  const vm = validation?.validated || {};
  const dist = (isObj(source?.distribution) ? source.distribution : null) ||
    (isObj(candidate?.distribution) ? candidate.distribution : {});
  const dataset = (isObj(source?.dataset) ? source.dataset : null) ||
    (isObj(candidate?.record) ? candidate.record : {});
  const calc = calculation?.calculation || null;
  const licence = licenceForEvidence(validation, source, candidate);
  const resolvedRetrievedAt =
    table?.retrievedAt ||
    source?.retrievedAt ||
    source?.retrieval?.retrievedAt ||
    vm.retrievedAt ||
    retrievedAt ||
    new Date().toISOString();
  const resolvedCacheStatus =
    cacheStatus ||
    table?.cacheStatus ||
    source?.cacheStatus ||
    source?.retrieval?.cacheStatus ||
    'miss';
  const fresh =
    freshOrTemporary ||
    (resolvedCacheStatus === 'hit' ? 'temporary' : 'fresh');
  const reproducibleQuery =
    calculation?.reproducibleQuery ||
    calc?.reproducibleQuery ||
    null;
  const publisher =
    dataset.publisher ||
    source?.publisher ||
    candidate?.publisher ||
    '';
  const datasetTitle =
    dataset.title ||
    source?.datasetTitle ||
    candidate?.title ||
    dist.title ||
    candidate?.label ||
    '';
  const resourceUrl =
    dist.url ||
    source?.resourceUrl ||
    source?.url ||
    source?.distribution?.url ||
    vm.resource?.url ||
    '';
  const changes = uniqueStrings([
    ...(Array.isArray(source?.changes) ? source.changes : []),
    ...(Array.isArray(table?.changes) ? table.changes : []),
    ...(Array.isArray(candidate?.changes) ? candidate.changes : []),
  ]);
  const limitations = uniqueStrings([
    ...(Array.isArray(calculation?.limitations) ? calculation.limitations : []),
    ...(Array.isArray(vm.limitations) ? vm.limitations : []),
    ...(Array.isArray(source?.limitations) ? source.limitations : []),
    ...(Array.isArray(table?.limitations) ? table.limitations : []),
  ]);
  const sourceStatus = sourceStatusForCandidate(candidate, {
    reachable: searchStatus?.reachable ?? true,
    queryable: searchStatus?.queryable ?? validation?.queryable === true,
  });
  return {
    publisher,
    dataset: datasetTitle,
    resourceUrl,
    retrievedAt: resolvedRetrievedAt,
    period: periodLabel(plan?.slots?.period),
    filters: filtersFromSlots(plan?.slots),
    calculation: calc,
    licence,
    credit: licence.credit || '',
    limitations,
    changes,
    freshOrTemporary: fresh,
    cacheStatus: resolvedCacheStatus,
    sourceStatus,
    reproducibleQuery,
  };
}

export function staleSource(source, nowMs) {
  const harvested = Date.parse(source?.harvestedAt || '');
  const days = Number(source?.stalenessDays);
  if (!Number.isFinite(harvested) || !Number.isFinite(days)) return false;
  return nowMs - harvested > days * 86400000;
}

export function summarizeManifest(manifest, nowMs = Date.now()) {
  const m = isObj(manifest) ? manifest : {};
  const sourceList = Array.isArray(m.sources) ? m.sources : [];
  const sources = sourceList.map((source) => {
    const id = source.source || source.id || '';
    return {
      id,
      source: id,
      catalogUrl: source.catalogUrl ?? null,
      apiKind: source.apiKind ?? null,
      target: source.target ?? null,
      records: source.records ?? 0,
      sampled: source.sampled ?? source.records ?? 0,
      catalogTotal: source.catalogTotal ?? null,
      exhaustive: Boolean(source.exhaustive),
      status: source.status || 'unknown',
      harvestedAt: source.harvestedAt ?? null,
      stalenessDays: source.stalenessDays ?? null,
      stale: staleSource(source, nowMs),
      strata: Array.isArray(source.strata) ? clone(source.strata) : [],
      paging: isObj(source.paging) ? clone(source.paging) : null,
      failures: Array.isArray(source.failures) ? clone(source.failures) : [],
      gaps: Array.isArray(source.gaps) ? clone(source.gaps) : [],
      drops: Array.isArray(source.drops) ? clone(source.drops) : [],
      duplicates: isObj(source.duplicates) ? clone(source.duplicates) : null,
      liveSearch: isObj(source.liveSearch) ? clone(source.liveSearch) : null,
      metadataLicence: isObj(source.metadataLicence) ? clone(source.metadataLicence) : null,
    };
  });

  const strataGaps = [];
  for (const source of sources) {
    for (const stratum of source.strata) {
      if (!stratum || typeof stratum !== 'object') continue;
      const available = Number(stratum.available);
      const sampled = Number(stratum.sampled);
      if (Number.isFinite(available) && Number.isFinite(sampled) && sampled < available) {
        strataGaps.push({
          source: source.id,
          facet: stratum.facet ?? 'stratum',
          value: stratum.value ?? '',
          available,
          sampled,
        });
      }
    }
  }

  const gaps = [];
  const failures = [];
  for (const source of sources) {
    for (const gap of source.gaps) gaps.push({ source: source.id, ...(isObj(gap) ? gap : { message: String(gap) }) });
    for (const failure of source.failures) {
      failures.push({ source: source.id, ...(isObj(failure) ? failure : { message: String(failure) }) });
    }
  }
  if (Array.isArray(m.gaps)) {
    for (const gap of m.gaps) gaps.push(isObj(gap) ? gap : { message: String(gap) });
  }
  if (Array.isArray(m.failures)) {
    for (const failure of m.failures) failures.push(isObj(failure) ? failure : { message: String(failure) });
  }

  const lookup = isObj(m.lookup) ? m.lookup : {};
  const lookupFiles = Array.isArray(lookup.files) ? lookup.files : [];
  const languages = new Set();
  const languageStrata = [];
  for (const source of sources) {
    for (const stratum of source.strata) {
      if (stratum && stratum.facet === 'language' && typeof stratum.value === 'string') {
        languages.add(stratum.value);
        languageStrata.push({
          source: source.id,
          value: stratum.value,
          available: stratum.available ?? null,
          sampled: stratum.sampled ?? null,
        });
      }
    }
  }

  const coverage = isObj(m.coverage) ? clone(m.coverage) : {};
  const byType = isObj(coverage.byType) ? coverage.byType : {};
  return {
    version: 1,
    tool: 'questions_manifest',
    schemaVersion: m.schemaVersion ?? null,
    indexVersion: m.indexVersion ?? null,
    generatedAt: m.generatedAt ?? null,
    fixture: m.fixture === true,
    totalRecords: m.totalRecords ?? null,
    ontology: isObj(m.ontology) ? clone(m.ontology) : null,
    sample: isObj(m.sample) ? clone(m.sample) : null,
    coverage,
    mappings: {
      byType,
      sevenTypeCoverage: {
        records: coverage.records ?? null,
        distributions: coverage.distributions ?? null,
        fullSevenTypeRecords: coverage.fullSevenTypeRecords ?? null,
        fullSevenTypeDistributions: coverage.fullSevenTypeDistributions ?? null,
      },
    },
    multilingual: {
      preservedFields: ['title', 'description', 'keywords', 'localizedMetadata'],
      languages: [...languages].sort(),
      languageStrata,
    },
    lookup: {
      schemaVersion: lookup.schemaVersion ?? null,
      maxPostingsPerKey: lookup.maxPostingsPerKey ?? null,
      maxShardsPerQuery: lookup.maxShardsPerQuery ?? null,
      files: lookupFiles.map((file) => ({
        source: file.source ?? null,
        path: file.path ?? null,
        bytes: file.bytes ?? null,
        sha256: file.sha256 ?? null,
        conceptKeys: file.conceptKeys ?? null,
        tokenKeys: file.tokenKeys ?? null,
        cappedKeys: Array.isArray(file.cappedKeys) ? clone(file.cappedKeys) : [],
      })),
      counts: {
        files: lookupFiles.length,
        conceptKeys: lookupFiles.reduce((sum, file) => sum + (Number(file.conceptKeys) || 0), 0),
        tokenKeys: lookupFiles.reduce((sum, file) => sum + (Number(file.tokenKeys) || 0), 0),
        cappedKeys: lookupFiles.reduce(
          (sum, file) => sum + (Array.isArray(file.cappedKeys) ? file.cappedKeys.length : 0),
          0
        ),
      },
    },
    sources,
    staleSources: sources.filter((source) => source.stale).map((source) => source.id),
    strataGaps,
    gaps,
    failures,
    coverageGaps: [...gaps, ...failures],
  };
}
