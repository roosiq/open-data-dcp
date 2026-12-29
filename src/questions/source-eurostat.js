// Eurostat JSON-stat adapter for registry candidates.
// Derives the dataset id and registered origin from candidate metadata only;
// filters the requested geo/time; selects the published series category that
// matches the candidate's own title/description (or an explicit `dim = value`
// hint in the publisher description); then flattens JSON-stat into a table.

import { finalizeTable } from './source-parse.js';
import { flattenJsonStat, jsonStatColumnsAndRows } from './source-parse.js';

const GEO_DIMENSIONS = new Set(['geo', 'geography', 'country', 'geo_level']);
const TIME_DIMENSIONS = new Set(['time', 'year', 'date', 'period']);

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function tokenize(text) {
  return String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || [];
}

function normalizeText(text) {
  return tokenize(text).join(' ');
}

export function eurostatOrigin(record, distribution) {
  for (const url of [distribution?.accessUrl, distribution?.url, record?.landing]) {
    if (typeof url !== 'string' || !url.trim()) continue;
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'ec.europa.eu') {
        return parsed.origin;
      }
    } catch {
      /* ignore invalid metadata URL */
    }
  }
  return null;
}

export function isEurostatCandidate(record, distribution) {
  if (!isObj(record) || !isObj(distribution)) return false;
  const source = String(record.source || '').toLowerCase();
  const publisherId = String(record.publisherId || '');
  const recordKey = String(record.key || '');
  const distributionKey = String(distribution.key || '');
  const identity =
    /^eurostat:/i.test(publisherId) ||
    /^registry:eurostat:/i.test(recordKey) ||
    /:eurostat:/i.test(distributionKey) ||
    (source === 'registry' && /eurostat/i.test(publisherId));
  if (!identity) return false;
  return Boolean(eurostatOrigin(record, distribution));
}

export function eurostatDatasetCode(record, distribution) {
  for (const value of [record?.publisherId, record?.key, distribution?.key]) {
    if (typeof value !== 'string') continue;
    const match = /(?:^|:)eurostat:([a-z0-9_]+)/i.exec(value.trim());
    if (match) return match[1];
  }
  for (const url of [distribution?.accessUrl, record?.landing, distribution?.url]) {
    if (typeof url !== 'string' || !url.trim()) continue;
    try {
      const path = new URL(url.trim()).pathname;
      const view = /\/eurostat\/databrowser\/view\/([a-z0-9_]+)/i.exec(path);
      if (view) return view[1];
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function eurostatGeoCodes(plan) {
  const slots = isObj(plan?.slots) ? plan.slots : {};
  const out = [];
  for (const rawId of Array.isArray(slots.geography) ? slots.geography : []) {
    let raw = String(rawId ?? '').trim();
    if (!raw) continue;
    if (raw.toLowerCase().startsWith('geography:')) raw = raw.slice('geography:'.length);
    const low = raw.toLowerCase().replace(/_/g, '-');
    if (low === 'europe' || low === 'eu' || low === 'eu27') out.push('EU27_2020');
    else if (/^[a-z]{2}$/.test(low)) out.push(low.toUpperCase());
    else if (/^[a-z0-9-]+$/.test(low)) out.push(low.toUpperCase().replace(/-/g, '_'));
  }
  return [...new Set(out)];
}

function extractYear(value) {
  if (value === null || value === undefined) return null;
  const match = String(value).match(/\b(\d{4})\b/);
  return match ? Number(match[1]) : null;
}

export function eurostatTimeCodes(plan) {
  const slots = isObj(plan?.slots) ? plan.slots : {};
  const period = isObj(slots.period) ? slots.period : null;
  if (!period) return [];
  const out = [];
  const kind = String(period.kind || '').toLowerCase();
  if (kind === 'year' || kind === 'date') {
    const year = extractYear(period.year);
    if (year !== null) out.push(String(year));
  } else if (kind === 'range' || period.from !== undefined || period.startYear !== undefined) {
    const start = extractYear(period.from ?? period.startYear ?? period.start);
    const end = extractYear(period.to ?? period.endYear ?? period.end);
    if (start !== null && end !== null && end >= start && end - start <= 60) {
      for (let y = start; y <= end; y += 1) out.push(String(y));
    } else if (start !== null) {
      out.push(String(start));
    }
  }
  return [...new Set(out)];
}

export function buildEurostatUrl({ record, distribution, plan, origin }) {
  const dataset = eurostatDatasetCode(record, distribution);
  if (!dataset) return null;
  const baseOrigin = origin || eurostatOrigin(record, distribution);
  if (!baseOrigin) return null;
  const url = new URL(
    `${baseOrigin}/eurostat/api/dissemination/statistics/1.0/data/${encodeURIComponent(dataset)}`
  );
  url.searchParams.set('format', 'JSON');
  url.searchParams.set('lang', 'EN');
  for (const geo of eurostatGeoCodes(plan)) url.searchParams.append('geo', geo);
  for (const time of eurostatTimeCodes(plan)) url.searchParams.append('time', time);
  return url.toString();
}

function extractDimensionHints(text) {
  const hints = {};
  const pattern = /\b([a-z][a-z0-9_]*)\s*=\s*([A-Za-z0-9_]+)\b/g;
  let match;
  while ((match = pattern.exec(String(text || ''))) !== null) {
    const dim = match[1].toLowerCase();
    const code = match[2];
    if (dim.length <= 32 && code.length <= 32) hints[dim] = code;
  }
  return hints;
}

function chooseSeriesCategory(dim, { targetTokens, corePhrase, hints, plan }) {
  const hint = hints[dim.id.toLowerCase()];
  if (hint) {
    const found = dim.codes.find((code) => String(code).toUpperCase() === hint.toUpperCase());
    if (found !== undefined) return found;
  }
  const slots = isObj(plan?.slots) ? plan.slots : {};
  const dimensions = Array.isArray(slots.dimensions) ? slots.dimensions : [];
  const wantsGirls = dimensions.some((d) => /sex-girls|female/i.test(String(d)));
  const wantsBoys = dimensions.some((d) => /sex-boys|male/i.test(String(d)));
  const hasSexAxis = wantsGirls || wantsBoys;
  const sexWords = /(^|[^a-z])(female|females|girl|girls|male|males|boy|boys)([^a-z]|$)/i;

  let best = null;
  for (const code of dim.codes) {
    const label = dim.labels?.[code] !== undefined ? String(dim.labels[code]) : String(code);
    const tokens = tokenize(label);
    const unique = new Set(tokens);
    const common = [...unique].filter((token) => targetTokens.has(token)).length;
    let score = common * 2 - tokens.length * 0.25;
    const normalized = normalizeText(label);
    if (corePhrase && normalized.includes(corePhrase)) score += 4;
    const low = label.toLowerCase();
    const isFemale = /female|girl/.test(low) || /^F/.test(String(code));
    const isMale = /(?<!fe)male|boy/.test(low) || /^M/.test(String(code));
    if (hasSexAxis) {
      if (wantsGirls && isFemale) score += 3;
      if (wantsBoys && isMale) score += 3;
    } else if (sexWords.test(label) || /^[FM](JAN|AVG)/.test(String(code))) {
      score -= 2;
    }
    const candidate = { code, score, label };
    if (!best || candidate.score > best.score ||
        (candidate.score === best.score && candidate.label.length < best.label.length) ||
        (candidate.score === best.score && candidate.label.length === best.label.length &&
         String(candidate.code) < String(best.code))) {
      best = candidate;
    }
  }
  return best ? best.code : dim.codes[0];
}

/**
 * Convert Eurostat JSON-stat data into the retrieval table matching the
 * candidate distribution's declared geo/geo_name/year/value shape.
 */
export function buildEurostatTable(json, { record, distribution, plan, bytes = null, extra = {} }) {
  const flat = flattenJsonStat(json);
  const titleText = [
    distribution?.title,
    record?.title,
  ].filter(Boolean).join(' ');
  const semanticText = [
    distribution?.title,
    record?.title,
    distribution?.description,
    record?.description,
  ].filter(Boolean).join(' ');
  const corePhrase = (() => {
    const cleaned = String(distribution?.title || record?.title || '')
      .replace(/\([^)]*\)/g, ' ')
      .split(/[—–]|\s-\s/)[0];
    return normalizeText(cleaned);
  })();
  const targetTokens = new Set(tokenize(semanticText));
  const hints = extractDimensionHints(
    [distribution?.description, record?.description, distribution?.title, titleText].filter(Boolean).join(' ')
  );

  const chosen = {};
  for (const dim of flat.dimensions) {
    const id = dim.id.toLowerCase();
    if (GEO_DIMENSIONS.has(id) || TIME_DIMENSIONS.has(id)) continue;
    if (dim.codes.length <= 1) continue;
    chosen[dim.id] = chooseSeriesCategory(dim, { targetTokens, corePhrase, hints, plan });
  }

  const wantedGeos = new Set(eurostatGeoCodes(plan));
  const wantedTimes = new Set(eurostatTimeCodes(plan));
  const observations = flat.observations.filter((obs) => {
    for (const [dimId, code] of Object.entries(chosen)) {
      if (String(obs.coords[dimId]) !== String(code)) return false;
    }
    if (wantedGeos.size > 0) {
      const geoCode = obs.coords.geo ?? obs.coords.geography ?? obs.coords.country;
      if (geoCode !== undefined && !wantedGeos.has(String(geoCode).toUpperCase())) return false;
    }
    if (wantedTimes.size > 0) {
      const timeCode = obs.coords.time ?? obs.coords.year;
      if (timeCode !== undefined && !wantedTimes.has(String(timeCode))) return false;
    }
    return true;
  });

  const shaped = jsonStatColumnsAndRows({ dimensions: flat.dimensions, observations }, {
    dropConstantOther: true,
  });
  return finalizeTable({
    columnNames: shaped.columnNames,
    rows: shaped.rows,
    bytes,
    extra,
  });
}
