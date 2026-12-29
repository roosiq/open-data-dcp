// Source resolver for the question flow.
//
// resolveSource(plan, candidate, options) -> { table, source }
//
// 1. Licence preflight uses the DISTRIBUTION's own licence claim only and
//    refuses before any network read unless it is confirmed open with HTTPS
//    evidence (requireOpen). Record/catalog licences are never used.
// 2. Exact publisher origins are registered by operators, not by discovery.
//    A candidate selects one registered origin, never an additional redirect host.
// 3. Formats: direct CSV/TSV/JSON/GeoJSON/JSON-stat/SDMX via safeFetch; Socrata
//    legacy 410 -> metadata-only identity preflight -> v3 export recovery;
//    Eurostat registry candidates -> JSON-stat statistics API on ec.europa.eu.
// 4. Parsing reports loss explicitly (late JSON keys, ragged rows, caps,
//    coercion failures) and the source object declares only evidenced facts.
//    Validation remains responsible for refusing incomplete or mismatched data.

import { Problem } from '../lib.js';
import publisherOrigins from '../../data/publisher-origins.json' with { type: 'json' };
import { safeFetch } from '../safe-fetch.js';
import { LIMITS } from './limits.js';
import { normalizeLicence, requireOpen } from './licence.js';
import { parseTextAsTable } from './source-parse.js';
import {
  buildEurostatTable,
  buildEurostatUrl,
  eurostatDatasetCode,
  eurostatOrigin,
  isEurostatCandidate,
} from './source-eurostat.js';

const ACCEPT_TABULAR =
  'text/csv, text/tab-separated-values, application/json, application/geo+json, ' +
  'application/ld+json, application/json-stat, application/vnd.sdmx+json, text/plain;q=0.5';

const NON_TABULAR_FORMATS = new Set([
  'zip', 'html', 'htm', 'rdf', 'rss', 'xml', 'pdf', 'xlsx', 'xls', 'doc', 'docx', 'odt', 'ods',
]);
const NON_TABULAR_MEDIA_TYPES = new Set([
  'application/zip', 'application/x-zip-compressed', 'text/html', 'application/xhtml+xml',
  'application/rdf+xml', 'application/rss+xml', 'application/xml', 'text/xml', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
]);

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normCol(name) {
  return String(name ?? '').toLowerCase().replace(/[_\-\s]+/g, ' ').trim();
}

function uniqueStrings(values) {
  return [...new Set((values || []).map((v) => String(v ?? '').trim()).filter(Boolean))];
}

function unsupported(detail, extra = {}) {
  return new Problem(422, 'unsupported-resource', 'Unsupported resource type', detail, {
    reason: 'unsupported-resource',
    ...extra,
  });
}

function upstream(detail, extra = {}) {
  return new Problem(502, 'upstream-unavailable', 'Resource unavailable', detail, {
    outcome: 'source-unavailable',
    ...extra,
  });
}

// Keep the registry separate from harvested data: a live record, its alternate
// access URL and a claimed licence cannot extend the set of trusted authorities.
const registeredOrigins = new Set(publisherOrigins);
function pinnedOrigin(url) {
  let target;
  try { target = new URL(url); } catch { /* refuse below */ }
  if (!target || target.protocol !== 'https:' || target.username || target.password ||
      target.port || !registeredOrigins.has(target.origin)) {
    throw new Problem(403, 'unregistered-origin', 'Publisher not registered',
      'This data host is not registered for row access. Only its catalog metadata is available.',
      { reason: 'unregistered-origin' });
  }
  return target.origin;
}

function preflightLicence(candidate) {
  const distribution = candidate.distribution;
  const record = candidate.record;
  const raw = distribution?.licenceClaim;
  let rawObj;
  if (typeof raw === 'string') rawObj = { rawId: raw };
  else if (isObj(raw)) rawObj = raw;
  else rawObj = {};
  const claim = normalizeLicence({
    ...rawObj,
    level: rawObj.level || 'distribution',
    publisher: rawObj.publisher ?? record?.publisher,
    source: rawObj.source ?? distribution?.source ?? record?.source,
  });
  requireOpen(claim);
  if (typeof claim.shareAlike !== 'boolean') {
    throw new Problem(
      403,
      'ineligible-licence',
      'Licence not confirmed open',
      'Rows were not fetched; the distribution licence does not disclose share-alike terms.',
      { outcome: 'ineligible-licence', reason: 'licence-unresolved', licenceStatus: claim.status || 'unknown' }
    );
  }
  return claim;
}

function checkTabularMetadata(distribution) {
  const format = String(distribution?.format || '').trim().toLowerCase();
  const mediaType = String(distribution?.mediaType || '').split(';')[0].trim().toLowerCase();
  if (distribution?.tabularHint === 'non-tabular' || NON_TABULAR_FORMATS.has(format) ||
      NON_TABULAR_MEDIA_TYPES.has(mediaType)) {
    throw unsupported(
      `The resource format (${format || mediaType || 'unknown'}) is not a supported tabular/resource format.`,
      { format: distribution?.format ?? null, mediaType: distribution?.mediaType ?? null }
    );
  }
}

async function safeGet(url, { origins, fetchImpl, resolve, signal, accept = ACCEPT_TABULAR } = {}) {
  return safeFetch(url, {
    origins,
    fetchImpl,
    resolve,
    signal,
    method: 'GET',
    headers: { accept },
    timeoutMs: LIMITS.fetchMs,
    maxBytes: LIMITS.bytes,
  });
}

async function readBody(response) {
  const buffer = await response.arrayBuffer();
  return { bytes: buffer.byteLength, text: new TextDecoder().decode(buffer) };
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    /* ignore */
  }
}

export function extractSocrataViewId(distribution) {
  if (!distribution) return null;
  const key = typeof distribution.key === 'string' ? distribution.key.trim() : '';
  const keyMatch = /^socrata:([a-z0-9]{4}-[a-z0-9]{4})(?::|$)/i.exec(key);
  if (keyMatch) return keyMatch[1].toLowerCase();
  for (const url of [distribution.url, distribution.accessUrl]) {
    if (typeof url !== 'string' || !url.trim()) continue;
    try {
      const path = new URL(url.trim()).pathname;
      const match = /\/(?:api\/(?:v3\/)?views|resource|datasets)\/([a-z0-9]{4}-[a-z0-9]{4})(?:\.json|\.csv|\.tsv|\/|$)/i.exec(path);
      if (match) return match[1].toLowerCase();
    } catch {
      /* ignore */
    }
  }
  return null;
}

function normalizeLinkTarget(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return null;
  }
}

function socrataIdentityProblem(meta, candidate, viewId, claim) {
  if (!isObj(meta)) return 'metadata-not-object';
  if (String(meta.id || '').toLowerCase() !== String(viewId).toLowerCase()) return 'view-id-mismatch';
  if (meta.deleted === true) return 'view-deleted';
  if (String(meta.viewType || '').toLowerCase() === 'form') return 'view-type-mismatch';
  const metaName = String(meta.name || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (metaName) {
    const recordTitle = String(candidate.record?.title || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distTitle = String(candidate.distribution?.title || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const matchesRecord = recordTitle &&
      (recordTitle === metaName || recordTitle.includes(metaName) || metaName.includes(recordTitle));
    const matchesDistribution = distTitle && (distTitle.includes(metaName) || metaName.includes(distTitle));
    if (!matchesRecord && !matchesDistribution) return 'title-mismatch';
  }
  const declared = (candidate.distribution?.columns || [])
    .map((col) => String(col?.name || col?.title || '').trim().toLowerCase())
    .filter(Boolean);
  if (declared.length) {
    const metaFields = new Set(
      (Array.isArray(meta.columns) ? meta.columns : [])
        .map((col) => String(col?.fieldName || col?.name || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (metaFields.size && !declared.every((name) => metaFields.has(name))) return 'columns-mismatch';
  }
  // Licence link check: when the view metadata publishes a terms link it must
  // agree with the distribution licence evidence we already verified.
  const termsLink = isObj(meta.license) && typeof meta.license.termsLink === 'string'
    ? meta.license.termsLink
    : null;
  const metaTarget = normalizeLinkTarget(termsLink);
  if (metaTarget) {
    const claimTargets = [claim?.url, claim?.evidenceUrl].map(normalizeLinkTarget).filter(Boolean);
    if (claimTargets.length > 0 && !claimTargets.includes(metaTarget)) return 'licence-link-mismatch';
  }
  return null;
}

async function recoverSocrata({ candidate, viewId, origins, fetchImpl, resolve, signal, requestedUrl, claim, directV3 = false }) {
  const origin = new URL(candidate.distribution.url).origin;
  const metadataUrl = `${origin}/api/views/${encodeURIComponent(viewId)}.json`;
  const metadataCheckedAt = new Date().toISOString();
  const tried = directV3 ? [metadataUrl] : [requestedUrl, metadataUrl];

  let metaRes;
  try {
    metaRes = await safeGet(metadataUrl, {
      origins,
      fetchImpl,
      resolve,
      signal,
      accept: 'application/json, text/plain;q=0.5',
    });
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw upstream('The Socrata metadata preflight could not be fetched.', {
      reason: 'socrata-metadata-fetch-failed',
      metadataUrl,
      tried,
    });
  }
  if (!metaRes.ok) {
    await cancelBody(metaRes);
    throw upstream(`The Socrata metadata preflight returned HTTP ${metaRes.status}.`, {
      reason: 'socrata-metadata-unavailable',
      httpStatus: metaRes.status,
      metadataUrl,
      tried,
    });
  }
  let metaText;
  try {
    metaText = await metaRes.text();
  } catch (err) {
    throw err instanceof Problem ? err : upstream('The Socrata metadata preflight body could not be read.', {
      reason: 'socrata-metadata-unreadable',
      metadataUrl,
      tried,
    });
  }
  let meta;
  try {
    meta = JSON.parse(metaText);
  } catch {
    throw upstream('The Socrata metadata preflight did not return valid JSON.', {
      reason: 'socrata-metadata-invalid',
      metadataUrl,
      tried,
    });
  }
  const identityProblem = socrataIdentityProblem(meta, candidate, viewId, claim);
  if (identityProblem) {
    throw new Problem(
      422,
      'unsupported-resource',
      'Resource identity mismatch',
      'The Socrata view metadata did not match the candidate identity; rows were not fetched.',
      {
        outcome: 'unsupported-by-available-data',
        reason: 'identity-mismatch',
        identityProblem,
        viewId,
        metadataUrl,
        tried,
      }
    );
  }

  const exportUrl = directV3
    ? requestedUrl
    : `${origin}/api/v3/views/${encodeURIComponent(viewId)}/export.csv?accessType=DOWNLOAD`;
  tried.push(exportUrl);
  let exportRes;
  try {
    exportRes = await safeGet(exportUrl, { origins, fetchImpl, resolve, signal });
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw upstream('The recovered Socrata v3 export could not be fetched.', {
      reason: 'socrata-v3-fetch-failed',
      url: exportUrl,
      tried,
    });
  }
  if (!exportRes.ok) {
    await cancelBody(exportRes);
    throw upstream(`The recovered Socrata v3 export returned HTTP ${exportRes.status}.`, {
      reason: 'socrata-v3-export-failed',
      httpStatus: exportRes.status,
      url: exportUrl,
      tried,
    });
  }
  const contentType = (exportRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const finalUrl = exportRes.finalUrl || exportRes.url || exportUrl;
  const { text, bytes } = await readBody(exportRes);
  let table;
  try {
    table = parseTextAsTable(text, {
      contentType,
      format: candidate.distribution?.format || 'csv',
      url: finalUrl,
      bytes,
    });
  } catch (err) {
    if (err instanceof Problem) throw err;
    if (err.message === 'unsupported-content-type') {
      throw unsupported(`The recovered Socrata export has an unsupported content type (${contentType || 'unknown'}).`, {
        contentType: contentType || null,
        url: finalUrl,
      });
    }
    throw upstream(`The recovered Socrata export could not be parsed (${err.message}).`, {
      reason: err.message || 'parse-error',
      url: finalUrl,
    });
  }
  return {
    table,
    finalUrl,
    requestedUrl,
    contentType,
    bytes,
    httpStatus: exportRes.status,
    safeFetchEvidence: exportRes.safeFetchEvidence || null,
    changes: directV3
      ? []
      : ['Catalog distribution URL returned HTTP 410; the publisher v3 export was recovered after a metadata-only identity preflight.'],
    resolver: {
      kind: directV3 ? 'socrata-v3' : 'socrata-v3-recovery',
      viewId,
      metadataUrl,
      metadataCheckedAt,
      metadataLicence: isObj(meta.license) ? (meta.license.name ?? null) : null,
      canonicalUrl: exportUrl,
      legacyProbeStatus: directV3 ? null : 410,
    },
    identityVerified: true,
  };
}

async function fetchDirect({ candidate, plan, origins, fetchImpl, resolve, signal, claim }) {
  const distribution = candidate.distribution;
  const requestedUrl = distribution.url;
  const viewIdCandidate = extractSocrataViewId(distribution);
  if (viewIdCandidate) {
    let path = '';
    try {
      path = new URL(requestedUrl).pathname;
    } catch {
      path = '';
    }
    const canonicalV3 = /^\/api\/v3\/views\/[a-z0-9]{4}-[a-z0-9]{4}\/export/i.test(path);
    if (canonicalV3) {
      return recoverSocrata({
        candidate,
        viewId: viewIdCandidate,
        origins,
        fetchImpl,
        resolve,
        signal,
        requestedUrl,
        claim,
        directV3: true,
      });
    }
  }
  let response;
  try {
    response = await safeGet(requestedUrl, { origins, fetchImpl, resolve, signal });
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw upstream('The resource could not be fetched.', { reason: 'fetch-failed', url: requestedUrl });
  }
  if (response.status === 410) {
    await cancelBody(response);
    const viewId = extractSocrataViewId(distribution);
    if (!viewId) {
      throw upstream('The resource returned HTTP 410 and no Socrata view identity is available for recovery.', {
        reason: 'http-410-unrecovered',
        httpStatus: 410,
        url: requestedUrl,
      });
    }
    return recoverSocrata({ candidate, viewId, origins, fetchImpl, resolve, signal, requestedUrl, claim });
  }
  if (!response.ok) {
    const status = response.status;
    await cancelBody(response);
    throw upstream(`The publisher returned HTTP ${status}.`, {
      reason: 'http-error',
      httpStatus: status,
      url: requestedUrl,
    });
  }
  const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const finalUrl = response.finalUrl || response.url || requestedUrl;
  const { text, bytes } = await readBody(response);
  let table;
  try {
    table = parseTextAsTable(text, {
      contentType,
      format: distribution.format || '',
      url: finalUrl,
      bytes,
    });
  } catch (err) {
    if (err instanceof Problem) throw err;
    if (err.message === 'unsupported-content-type') {
      throw unsupported(`The resource content type (${contentType || 'unknown'}) is not a supported tabular type.`, {
        contentType: contentType || null,
        url: finalUrl,
      });
    }
    throw upstream(`The resource could not be parsed as tabular data (${err.message}).`, {
      reason: err.message || 'parse-error',
      url: finalUrl,
      contentType: contentType || null,
    });
  }
  return {
    table,
    finalUrl,
    requestedUrl,
    contentType,
    bytes,
    httpStatus: response.status,
    safeFetchEvidence: response.safeFetchEvidence || null,
    changes: [],
    resolver: { kind: 'direct', url: finalUrl },
    identityVerified: null,
  };
}

async function fetchEurostat({ candidate, plan, origins, fetchImpl, resolve, signal }) {
  const { record = {}, distribution = {} } = candidate;
  const apiUrl = buildEurostatUrl({ record, distribution, plan });
  if (!apiUrl) {
    throw unsupported('The Eurostat candidate does not expose a derivable dataset identity.', {
      reason: 'eurostat-dataset-missing',
    });
  }
  let response;
  try {
    response = await safeGet(apiUrl, {
      origins,
      fetchImpl,
      resolve,
      signal,
      accept: 'application/json',
    });
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw upstream('The Eurostat statistics API could not be fetched.', {
      reason: 'fetch-failed',
      url: apiUrl,
    });
  }
  if (!response.ok) {
    const status = response.status;
    await cancelBody(response);
    throw upstream(`The Eurostat statistics API returned HTTP ${status}.`, {
      reason: 'http-error',
      httpStatus: status,
      url: apiUrl,
    });
  }
  const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const { text, bytes } = await readBody(response);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw upstream('The Eurostat statistics API did not return valid JSON.', {
      reason: 'invalid-json',
      url: apiUrl,
    });
  }
  let table;
  try {
    table = buildEurostatTable(json, { record, distribution, plan, bytes });
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw upstream(`The Eurostat JSON-stat payload could not be decoded (${err.message}).`, {
      reason: err.message || 'jsonstat-decode-error',
      url: apiUrl,
    });
  }
  return {
    table,
    finalUrl: apiUrl,
    requestedUrl: distribution.url || distribution.accessUrl || apiUrl,
    contentType,
    bytes,
    httpStatus: response.status,
    safeFetchEvidence: response.safeFetchEvidence || null,
    changes: [],
    resolver: {
      kind: 'eurostat-jsonstat',
      dataset: eurostatDatasetCode(record, distribution),
      apiUrl,
    },
    identityVerified: null,
  };
}

// ---------------------------------------------------------------------------
// Source fact derivation (only from candidate metadata and parsed table)
// ---------------------------------------------------------------------------

function mappingConceptIds(container, type) {
  const mappings = container?.conceptMappings?.[type];
  if (!Array.isArray(mappings)) return [];
  return mappings
    .filter((entry) => entry && (entry.relation === 'same' || entry.relation === 'related') &&
      typeof entry.conceptId === 'string' && entry.conceptId.trim())
    .map((entry) => entry.conceptId.trim());
}

function pickConcepts(candidate, type, requested) {
  const req = uniqueStrings(Array.isArray(requested) ? requested : []);
  const reqLower = new Set(req.map((value) => value.toLowerCase()));
  const distributionIds = uniqueStrings(mappingConceptIds(candidate.distribution, type));
  const recordIds = uniqueStrings(mappingConceptIds(candidate.record, type));
  if (req.length) {
    const distMatch = distributionIds.filter((id) => reqLower.has(id.toLowerCase()));
    if (distMatch.length) return distMatch;
    const recordMatch = recordIds.filter((id) => reqLower.has(id.toLowerCase()));
    if (recordMatch.length) return recordMatch;
  }
  if (distributionIds.length) return distributionIds;
  return recordIds;
}

function unitFromDeclaredColumns(distribution) {
  const units = [];
  for (const col of Array.isArray(distribution?.columns) ? distribution.columns : []) {
    const raw = col?.unit ?? col?.units;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const trimmed = raw.trim();
    units.push(trimmed.toLowerCase().startsWith('unit:')
      ? `unit:${trimmed.slice('unit:'.length).trim()}`
      : `unit:${trimmed.toLowerCase().replace(/\s+/g, '-')}`);
  }
  return uniqueStrings(units);
}

function buildColumnMapping(distribution, table) {
  const byNorm = new Map();
  for (const col of table.columns || []) {
    const key = normCol(col?.name);
    if (key && !byNorm.has(key)) byNorm.set(key, col.name);
  }
  const mapping = {};
  const dims = {};
  const declared = Array.isArray(distribution?.columns) ? distribution.columns : [];
  for (const col of declared) {
    const actual = byNorm.get(normCol(col?.name)) || byNorm.get(normCol(col?.title));
    if (!actual) continue;
    const name = normCol(col?.name || col?.title);
    const role = String(col?.role || '').toLowerCase();
    if (!mapping.measure && (role === 'measure' || ['value', 'count', 'measure', 'amount', 'total', 'population'].includes(name) || name.endsWith(' count'))) {
      mapping.measure = actual;
    } else if (!mapping.period && (role === 'time' || ['year', 'time', 'period', 'date', 'reference date', 'ref date'].includes(name))) {
      mapping.period = actual;
    } else if (!mapping.geography && (['geo', 'geography', 'region', 'province', 'state', 'country', 'area', 'location', 'territory'].includes(name) || (role === 'entity' && name !== 'name' && name !== 'first name'))) {
      mapping.geography = actual;
    } else if (!mapping.unit && ['unit', 'units', 'uom', 'measure unit'].includes(name)) {
      mapping.unit = actual;
    } else if (!mapping.key && ['first name', 'given name', 'name', 'geo name', 'item', 'category', 'label', 'entity', 'title'].includes(name)) {
      mapping.key = actual;
    } else if (['sex', 'gender', 'age', 'age group'].includes(name)) {
      dims[name.replace(/\s+/g, '-')] = actual;
    }
  }
  const used = new Set(Object.values(mapping));
  const findAlias = (aliases) => {
    for (const alias of aliases) {
      const actual = byNorm.get(normCol(alias));
      if (actual && !used.has(actual)) return actual;
    }
    return null;
  };
  if (!mapping.measure) {
    const hit = findAlias(['value', 'count', 'total', 'number', 'amount', 'measure']);
    if (hit) { mapping.measure = hit; used.add(hit); }
  }
  if (!mapping.period) {
    const hit = findAlias(['year', 'time', 'period', 'date', 'reference date', 'ref date']);
    if (hit) { mapping.period = hit; used.add(hit); }
  }
  if (!mapping.geography) {
    const hit = findAlias(['geo', 'geography', 'region', 'province', 'state', 'country', 'area', 'location', 'territory']);
    if (hit) { mapping.geography = hit; used.add(hit); }
  }
  if (!mapping.unit) {
    const hit = findAlias(['unit', 'units', 'uom', 'measure unit']);
    if (hit) { mapping.unit = hit; used.add(hit); }
  }
  if (!mapping.key) {
    const hit = findAlias(['first name', 'given name', 'geo name', 'name', 'item', 'category', 'label', 'title']);
    if (hit) { mapping.key = hit; used.add(hit); }
  }
  if (!dims.sex) {
    const hit = findAlias(['sex', 'gender']);
    if (hit) dims.sex = hit;
  }
  if (Object.keys(dims).length > 0) mapping.dimensions = dims;
  return mapping;
}

function extractReferenceDate(text) {
  const value = String(text || '');
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  let match = /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\b/i.exec(value);
  if (match) {
    const month = months.indexOf(match[2].toLowerCase()) + 1;
    const day = Number(match[1]);
    if (month >= 1 && day >= 1 && day <= 31) return { month, day };
  }
  match = /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\b/i.exec(value);
  if (match) {
    const month = months.indexOf(match[1].toLowerCase()) + 1;
    const day = Number(match[2]);
    if (month >= 1 && day >= 1 && day <= 31) return { month, day };
  }
  return null;
}

function parsePublishedTopN(text) {
  const words = {
    twenty: 20, thirty: 30, forty: 40, fifty: 50, ten: 10, fifteen: 15, five: 5, twentyfive: 25,
  };
  const match = /\btop[\s-]+([a-z]+|\d{1,3})\b/i.exec(String(text || ''));
  if (!match) return null;
  const raw = match[1].toLowerCase();
  const n = /^\d+$/.test(raw) ? Number(raw) : (words[raw] ?? (raw === 'twenty-five' ? 25 : null));
  if (!Number.isFinite(n) || n < 1 || n > 100) return null;
  return n;
}

function extractYear(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  const match = String(value).match(/\b(\d{4})\b/);
  return match ? Number(match[1]) : null;
}

function columnIndexByName(columns, name) {
  if (!name) return -1;
  const target = normCol(name);
  return (columns || []).findIndex((col) => normCol(col?.name) === target);
}

function aliasColumnIndex(columns, aliases, exclude = new Set()) {
  for (const alias of aliases) {
    const target = normCol(alias);
    const idx = (columns || []).findIndex((col, i) => !exclude.has(i) && normCol(col?.name) === target);
    if (idx >= 0) return idx;
  }
  for (const alias of aliases) {
    const target = normCol(alias);
    if (!target) continue;
    const idx = (columns || []).findIndex((col, i) => !exclude.has(i) && normCol(col?.name).includes(target));
    if (idx >= 0) return idx;
  }
  return -1;
}

function periodKindLoose(period) {
  if (!isObj(period)) return null;
  const kind = String(period.kind || '').toLowerCase();
  if (kind === 'year' || (period.year !== undefined && period.month === undefined)) {
    const y = Number(period.year);
    return Number.isFinite(y) ? { kind: 'year', year: y } : null;
  }
  if (kind === 'date' || period.date || period.month !== undefined) {
    const y = period.year !== undefined ? Number(period.year) : null;
    const month = period.month !== undefined ? Number(period.month) : null;
    const day = period.day !== undefined ? Number(period.day) : null;
    return { kind: 'date', year: Number.isFinite(y) ? y : null, month, day };
  }
  if (kind === 'range' || period.from !== undefined || period.startYear !== undefined || period.start !== undefined) {
    const sy = extractYear(period.startYear ?? period.start ?? period.from);
    const ey = extractYear(period.endYear ?? period.end ?? period.to);
    return { kind: 'range', startYear: sy, endYear: ey };
  }
  return null;
}

function deriveSourceFacts({ plan, candidate, table, mapping, claim, fetched, retrievedAt }) {
  const { distribution = {}, record = {} } = candidate;
  const slots = isObj(plan?.slots) ? plan.slots : {};

  const measureIdx = columnIndexByName(table.columns, mapping.measure);
  const geoIdx = mapping.geography
    ? columnIndexByName(table.columns, mapping.geography)
    : aliasColumnIndex(table.columns, ['geo', 'geography', 'region', 'province', 'state', 'country', 'area', 'location', 'territory'], new Set([measureIdx]));
  const periodIdx = mapping.period
    ? columnIndexByName(table.columns, mapping.period)
    : aliasColumnIndex(table.columns, ['year', 'time', 'period', 'date', 'reference date', 'ref date'], new Set([measureIdx, geoIdx]));

  const years = [];
  const geos = [];
  const seenYears = new Set();
  const seenGeos = new Set();
  if (periodIdx >= 0) {
    for (const row of table.rows || []) {
      const year = extractYear(row?.[periodIdx]);
      if (year !== null && !seenYears.has(year)) { seenYears.add(year); years.push(year); }
    }
  }
  if (geoIdx >= 0) {
    for (const row of table.rows || []) {
      const raw = row?.[geoIdx];
      if (raw === null || raw === undefined) continue;
      const text = String(raw).trim();
      if (text && !seenGeos.has(text)) { seenGeos.add(text); geos.push(text); }
    }
  }
  years.sort((a, b) => a - b);

  const measure = pickConcepts(candidate, 'measure', slots.measure);
  let unit = pickConcepts(candidate, 'unit', slots.unit);
  if (unit.length === 0) unit = unitFromDeclaredColumns(distribution);
  const rowMeaning = pickConcepts(candidate, 'rowMeaning', slots.rowMeaning);
  const population = pickConcepts(candidate, 'population', slots.population);
  const geography = geos.length > 0
    ? geos
    : pickConcepts(candidate, 'geography', slots.geography);

  const metadataText = [
    distribution.title, record.title, distribution.description, record.description,
  ].filter(Boolean).join(' ');
  const refDate = extractReferenceDate(metadataText);
  const requestedPeriod = periodKindLoose(slots.period);
  let sourcePeriod = null;
  if (years.length > 0) {
    const minYear = years[0];
    const maxYear = years[years.length - 1];
    const requestedYear = requestedPeriod
      ? (requestedPeriod.kind === 'range' ? requestedPeriod.startYear : requestedPeriod.year)
      : null;
    if (refDate && requestedPeriod && (requestedPeriod.kind === 'date' || requestedPeriod.kind === 'year') &&
        Number.isFinite(Number(requestedYear))) {
      const year = Number(requestedYear);
      sourcePeriod = {
        kind: 'date',
        year,
        month: refDate.month,
        day: refDate.day,
        referenceDate: `${year}-${String(refDate.month).padStart(2, '0')}-${String(refDate.day).padStart(2, '0')}`,
      };
    } else if (years.length === 1) {
      sourcePeriod = { kind: 'year', year: minYear };
    } else if (refDate && requestedPeriod && requestedPeriod.kind === 'date' && requestedPeriod.year !== null) {
      sourcePeriod = {
        kind: 'date',
        year: requestedPeriod.year,
        month: refDate.month,
        day: refDate.day,
      };
    } else {
      sourcePeriod = { kind: 'range', startYear: minYear, endYear: maxYear };
    }
  }

  const coverage = { complete: true };
  if (geos.length > 0) coverage.geographies = geos;
  else if (geography.length > 0) coverage.geographies = geography;
  if (years.length > 0) coverage.years = [years[0], years[years.length - 1]];

  const publishedTopN = parsePublishedTopN([distribution.title, record.title].filter(Boolean).join(' '));

  return {
    distribution: {
      key: distribution.key || distribution.recordKey || null,
      url: fetched.finalUrl,
      requestedUrl: fetched.requestedUrl,
      title: distribution.title || record.title || '',
      format: distribution.format || null,
      mediaType: fetched.contentType || distribution.mediaType || null,
      recordKey: record.key || distribution.recordKey || null,
    },
    dataset: {
      key: record.key || null,
      title: record.title || '',
      publisher: record.publisher || '',
      description: record.description || '',
    },
    licenceClaim: claim,
    credit: claim.credit || '',
    geography,
    unit,
    measure,
    rowMeaning,
    ...(population.length ? { population } : {}),
    period: sourcePeriod,
    coverage,
    columnMapping: mapping,
    ...(publishedTopN !== null ? { publishedTopN, rankKind: 'published' } : {}),
    complete: table.complete === true,
    truncated: table.truncated === true,
    retrievedAt,
    cacheStatus: table.cacheStatus || 'miss',
    changes: fetched.changes || [],
    resolver: fetched.resolver || null,
    safeFetchEvidence: fetched.safeFetchEvidence || null,
    originAllowlisted: true,
    contentType: fetched.contentType,
    bytes: fetched.bytes,
    httpStatus: fetched.httpStatus,
    requestedUrl: fetched.requestedUrl,
    url: fetched.finalUrl,
  };
}

/**
 * Resolve and read the selected candidate after the licence gate.
 * Throws a Problem with a stable code for licence, origin, fetch, or decode
 * refusals. Returns { table, source } ready for validate(plan, table, source).
 */
export async function resolveSource(plan, candidate, options = {}) {
  if (!isObj(candidate) || !isObj(candidate.distribution)) {
    throw new Problem(
      400,
      'invalid-query',
      'Invalid source candidate',
      'A selected candidate with its distribution metadata is required.'
    );
  }
  const record = isObj(candidate.record) ? candidate.record : {};
  const distribution = candidate.distribution;
  const normalizedCandidate = { ...candidate, record };

  // Licence preflight: distribution claim only, before any network call.
  const claim = preflightLicence(normalizedCandidate);

  const opts = isObj(options) ? options : {};
  const fetchImpl = opts.fetchImpl;
  const resolve = opts.resolve;
  const signal = opts.signal;
  const planObj = isObj(plan) ? plan : {};

  const eurostat = isEurostatCandidate(record, distribution);
  const useEurostat = eurostat && (
    !distribution.url || /\/eurostat\/databrowser\//i.test(String(distribution.url))
  );
  if (!useEurostat) {
    if (!distribution.url) {
      throw unsupported('The candidate distribution has no fetchable resource URL.', {
        distributionKey: distribution.key || null,
      });
    }
    checkTabularMetadata(distribution);
  }

  const target = useEurostat ? eurostatOrigin(record, distribution) : distribution.url;
  const origins = [pinnedOrigin(target)];

  let fetched;
  if (useEurostat) {
    fetched = await fetchEurostat({ candidate: normalizedCandidate, plan: planObj, origins, fetchImpl, resolve, signal });
  } else {
    fetched = await fetchDirect({ candidate: normalizedCandidate, plan: planObj, origins, fetchImpl, resolve, signal, claim });
  }

  const retrievedAt = new Date().toISOString();
  const table = fetched.table;
  table.retrievedAt = retrievedAt;
  table.cacheStatus = 'miss';
  table.url = fetched.finalUrl;
  table.requestedUrl = fetched.requestedUrl;
  table.originAllowlisted = true;
  table.safeFetchEvidence = fetched.safeFetchEvidence || null;
  table.contentType = fetched.contentType;
  table.httpStatus = fetched.httpStatus;
  table.dataRows = table.rows.length;
  table.bytes = fetched.bytes;
  table.identityVerified = fetched.identityVerified ?? null;
  table.resolver = fetched.resolver || null;
  if (Array.isArray(fetched.changes) && fetched.changes.length) table.changes = fetched.changes;

  const mapping = buildColumnMapping(distribution, table);
  const source = deriveSourceFacts({
    plan: planObj,
    candidate: normalizedCandidate,
    table,
    mapping,
    claim,
    fetched,
    retrievedAt,
  });
  return { table, source };
}

export default resolveSource;