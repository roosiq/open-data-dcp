// Validation for the question flow (ValidatedMeasure).
//
// Public API
//   validate(plan, table, source) -> ValidationResult
//   calculate(plan, validation)    -> CalculationResult (see calculate.js)
//
// plan (planner contract, contracts/questions-api.md):
//   { operation: 'lookup'|'rank'|'total'|'discover', parseVersion,
//     slots: { measure:string[], dimensions:string[], geography:string[],
//              period:{kind:'year',year}|{kind:'date',date|year/month/day}|{kind:'range',startYear,endYear}|null,
//              population:string[], unit:string[], rowMeaning:string[],
//              rank:{n:1..100,ensureTies:true}|null, filters:object },
//     interpretation, unresolved, changes, clarification? }
//   Raw question text is never required here and is never copied into outputs.
//
// table (retrieval record produced by src/questions/sources.js):
//   { columns:[{name,type}], rows:Array<Array>,   // rows aligned to columns
//     truncated:boolean, complete:boolean,
//     truncationReasons?:('byte-cap'|'row-cap'|'column-cap'|'array-cap'|'object-key-cap')[],
//     columnsDropped?:number, arrayCapHits?:number, bytes?:number,
//     lateJsonKeys?:string[], keysDiscoveredAfterData?:boolean,
//     ragged?:boolean, raggedRows?:number,
//     coercion?:{ruleVersion?,appliedRows?,rejectedRows?,markers?:object,lossy?:boolean},
//     duplicateGroups?:Array<{key?:string,rows?:number,unresolved?:boolean,resolved?:boolean}>,
//     dedupResolved?:boolean }
//   complete MUST be true (and no loss/cap flags) before any figure is produced.
//
// source (verified facts produced by resolver/retrieval; never guessed here):
//   { unavailable?:true, status?:'unavailable', reason?:string,
//     distribution:{ key:string, url:string, title?, format?, mediaType? },
//     dataset:{ key:string, title?, publisher?, description? },
//     licenceClaim:{ status:'confirmed-open'|'ineligible'|'unknown',
//                    normalizedId:string, url?:string, commercial:boolean,
//                    shareAlike:boolean, evidenceUrl:string, credit?:string },
//     credit?:string,
//     geography:string|string[]|{id?,code?,name?},
//     unit:string|string[], measure:string|string[],
//     rowMeaning:string|string[], population?:string|string[],
//     period?:{kind:'year'|'date'|'range',year?,date?,referenceDate?,month?,day?,
//              startYear?,endYear?,start?,end?,label?},
//     coverage?:{complete?:boolean, geographies?:string[], years?:[number,number]|{start,end}?,
//                startYear?,endYear?, overlapping?:boolean, keys?:string[]},
//     overlapping?:boolean, publishedTopN?:number, rankKind?:'published'|'computed',
//     columnMapping?:{measure?,geography?,period?,unit?,key?,rank?,dimensions?:object,filters?:object},
//     measureColumn?, geographyColumn?, periodColumn?, unitColumn?, rankColumn?, categoryColumn?,
//     complete?:boolean, truncated?:boolean }
//   Use the DISTRIBUTION's own licenceClaim (or source.licenceClaim), never a
//   dataset/record/catalog licence. coverage.keys is required only for
//   multi-source combination in calculate.js.
//
// ValidationResult (stable):
//   { ok:boolean, queryable:boolean, outcome:string|null, reasons:string[],
//     issues:[{code,check,message}], checks:ValidatedMeasure.checks,
//     validated:ValidatedMeasure|null }
//   outcome is null when ok; otherwise one of the AnswerEnvelope non-answer
//   outcomes: source-unavailable, ineligible-licence, partial,
//   unsupported-by-available-data, empty, no-qualifying-rows.
//
// ValidatedMeasure (stable, superset of data-model.md):
//   { id, checks:{columns,unit,denominatorPopulation,period,geography,rowMeaning,
//                 coverage,licence,coercion,caps,completeness},
//     measureColumn, dimensions:string[], geographyColumn, periodColumn,
//     unitColumn, keyColumn, rankColumn,
//     unit, population, rowMeaning,
//     coercion:{ruleVersion,appliedRows,rejectedRows,markers,lossy},
//     completenessDetails:{truncated,truncationReasons,lateJsonKeys,columnsDropped,
//                          arrayCapHits,raggedArrays,complete,dedupResolved},
//     exclusions:string[], missingMeasureRows:number,
//     columns, columnIndex:{measure,geography,period,unit,key,rank,dimensions},
//     rows (scoped rows, missing measure rows removed), rowCount, sourceRowCount,
//     scopedRowCount, requested, sourcePeriod, publishedTopN, rankKind,
//     overlapping, coverageKeys, licence:{id,url,commercial,shareAlike,credit,
//     evidenceUrl,status}, resource:{distributionKey,recordKey,url,title,
//     publisher,dataset,datasetKey}, retrievedAt, cacheStatus, limitations:string[] }

import { LIMITS } from './limits.js';

export const VALIDATION_VERSION = 'val-1';
export const CHECK_KEYS = Object.freeze([
  'columns', 'unit', 'denominatorPopulation', 'period', 'geography',
  'rowMeaning', 'coverage', 'licence', 'coercion', 'caps', 'completeness',
]);

// Short machine-readable description for sibling wiring/tests.
export const RESOLVER_SOURCE_CONTRACT = Object.freeze({
  required: Object.freeze([
    'distribution.key', 'distribution.url', 'dataset.key', 'licenceClaim',
    'geography', 'unit', 'measure', 'rowMeaning',
  ]),
  licenceClaim: Object.freeze([
    'status', 'normalizedId', 'commercial', 'shareAlike', 'evidenceUrl', 'credit',
  ]),
  optional: Object.freeze([
    'period', 'coverage', 'population', 'publishedTopN', 'rankKind',
    'columnMapping', 'overlapping', 'credit',
  ]),
});

const NUMERIC_TYPES = new Set([
  'integer', 'int', 'number', 'float', 'double', 'decimal', 'numeric',
  'bigint', 'long', 'real', 'measure', 'count',
]);
const MISSING_MARKERS = new Set([
  '', 'na', 'n/a', 'null', 'none', 'nan', '.', '..', '-', '—', 'suppressed', 's',
]);
const SCHEMA_LOSS_REASONS = new Set([
  'column-cap', 'object-key-cap', 'late-json-keys', 'keys-discovered-after-data',
  'coercion-lossy', 'coercion-failure',
]);
const PARSER_LOSS_REASONS = new Set([
  'truncated', 'late-json-keys', 'keys-discovered-after-data', 'ragged-arrays',
  'column-cap', 'array-cap', 'row-cap', 'byte-cap', 'object-key-cap',
  'coercion-lossy', 'coercion-failure', 'table-incomplete', 'unresolved-duplicates',
]);

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function arr(v) {
  if (v === null || v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}
function s(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}
function normName(v) {
  return s(v).toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function normKey(v) {
  let x = s(v).toLowerCase();
  const i = x.indexOf(':');
  if (i >= 0) x = x.slice(i + 1);
  return x.replace(/[_]+/g, ' ').replace(/\s+/g, '-').replace(/-+/g, '-').trim();
}
function normUnit(v) {
  const k = normKey(v);
  if (['count', 'counts', 'number', 'numbers', 'names', 'occurrences', 'occurrence-count'].includes(k)) return 'count';
  if (['persons', 'person', 'people', 'inhabitants', 'resident', 'residents', 'population'].includes(k)) return 'persons';
  if (['percent', 'percentage', 'pct'].includes(k)) return 'percent';
  return k;
}
function canonicalUnit(v) {
  const k = normUnit(v);
  if (k === 'count') return 'unit:count';
  if (k === 'persons') return 'unit:persons';
  if (k === 'percent') return 'unit:percent';
  const raw = s(v);
  return raw.startsWith('unit:') ? raw : `unit:${k}`;
}
function normMeasure(v) {
  const k = normKey(v);
  if (k === 'name count' || k === 'given-name-count') return 'name-count';
  return k;
}
function normRowMeaning(v) {
  return normKey(v);
}

function normGeo(v) {
  const k = normKey(v);
  const aliases = {
    'ns': 'ca-ns', 'nova-scotia': 'ca-ns', 'ca-ns': 'ca-ns',
    'california': 'us-ca', 'calif': 'us-ca', 'us-ca': 'us-ca',
    'usa': 'us', 'united-states': 'us', 'us': 'us',
    'canada': 'ca', 'ca': 'ca',
    'germany': 'de', 'deu': 'de', 'deutschland': 'de', 'de': 'de',
    'france': 'fr', 'fra': 'fr', 'fr': 'fr',
  };
  return aliases[k] || k;
}
function geoValues(v) {
  const out = [];
  for (const item of arr(v)) {
    if (isObj(item)) {
      for (const k of ['id', 'conceptId', 'code', 'name', 'value']) {
        if (item[k] !== undefined && item[k] !== null && s(item[k])) out.push(s(item[k]));
      }
    } else if (s(item)) {
      out.push(s(item));
    }
  }
  return out;
}
function geoCellAliases(geoNorm) {
  const aliases = {
    'ca-ns': ['ca-ns', 'ns', 'nova scotia'],
    'us-ca': ['us-ca', 'ca', 'california'],
    'us': ['us', 'usa', 'united states'],
    'ca': ['ca', 'canada'],
    'de': ['de', 'deu', 'germany'],
    'fr': ['fr', 'fra', 'france'],
  };
  return aliases[geoNorm] || [geoNorm];
}
function normGeoCell(v) {
  return s(v).toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function geoCellMatches(cell, requestedNorm) {
  const c = normGeoCell(cell);
  if (!c) return false;
  if (geoCellAliases(requestedNorm).includes(c)) return true;
  return normGeo(cell) === requestedNorm;
}

function parseDimension(id) {
  const raw = normKey(id);
  if (raw === 'sex-girls' || raw === 'sex-female' || raw === 'female' || raw === 'girls') {
    return { id: s(id), base: 'sex', values: ['f', 'female', 'girl', 'girls', 'w', 'woman', 'women'] };
  }
  if (raw === 'sex-boys' || raw === 'sex-male' || raw === 'male' || raw === 'boys') {
    return { id: s(id), base: 'sex', values: ['m', 'male', 'boy', 'boys', 'man', 'men'] };
  }
  return { id: s(id), base: raw.replace(/-/g, ' '), values: [raw, raw.replace(/-/g, ' ')] };
}
function sexValueAliases(v) {
  const k = normKey(v);
  if (['f', 'female', 'girl', 'girls', 'w', 'woman', 'women'].includes(k)) {
    return ['f', 'female', 'girl', 'girls', 'w', 'woman', 'women'];
  }
  if (['m', 'male', 'boy', 'boys', 'man', 'men'].includes(k)) {
    return ['m', 'male', 'boy', 'boys', 'man', 'men'];
  }
  return [k, normName(v)];
}

function missingCell(v, markerSet) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'number') return Number.isNaN(v);
  if (typeof v === 'string') {
    const t = v.trim();
    const low = t.toLowerCase();
    return MISSING_MARKERS.has(low) || markerSet.has(low) || markerSet.has(t);
  }
  return false;
}
function parseNumeric(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v !== 'string') return NaN;
  let t = v.trim();
  if (!t) return NaN;
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

function normColumns(columns) {
  return columns.map((c, index) => ({
    index,
    name: s(isObj(c) ? c.name : c),
    norm: normName(isObj(c) ? c.name : c),
    type: s(isObj(c) ? c.type : '').toLowerCase(),
  }));
}
function findExact(cols, preferred, used) {
  if (!s(preferred)) return null;
  const n = normName(preferred);
  return cols.find((c) => c.norm === n && !used.has(c.index)) || null;
}
function findPattern(cols, aliases, used, reject) {
  for (const a of aliases) {
    const n = normName(a);
    const hit = cols.find((c) => c.norm === n && !used.has(c.index) && !(reject && reject.includes(c.index)));
    if (hit) return hit;
  }
  for (const a of aliases) {
    const n = normName(a);
    if (!n) continue;
    const hit = cols.find((c) => c.norm.includes(n) && !used.has(c.index) && !(reject && reject.includes(c.index)));
    if (hit) return hit;
  }
  return null;
}

function periodKind(p) {
  if (p === null || p === undefined) return null;
  if (typeof p === 'number') return { kind: 'year', year: p };
  if (typeof p === 'string') {
    if (/^\d{4}$/.test(p.trim())) return { kind: 'year', year: Number(p) };
    const d = parseDateParts(p);
    return d ? { kind: 'date', ...d } : null;
  }
  if (!isObj(p)) return null;
  const kind = s(p.kind).toLowerCase();
  if (kind === 'year' || (p.year !== undefined && !p.date && !p.day && p.month === undefined) || (p.year !== undefined && kind === 'year')) {
    const y = Number(p.year);
    return Number.isFinite(y) ? { kind: 'year', year: y, raw: p } : null;
  }
  if (kind === 'date' || p.date || p.referenceDate || p.month !== undefined || p.day !== undefined) {
    let parts = null;
    if (p.date || p.referenceDate) parts = parseDateParts(p.date || p.referenceDate);
    if (!parts) {
      const month = p.month !== undefined ? Number(p.month) : NaN;
      const day = p.day !== undefined ? Number(p.day) : NaN;
      const year = p.year !== undefined ? Number(p.year) : NaN;
      if (Number.isFinite(month) && Number.isFinite(day)) {
        parts = { year: Number.isFinite(year) ? year : null, month, day };
      }
    }
    if (!parts && s(p.label)) parts = parseDateParts(p.label, true);
    if (parts) return { kind: 'date', ...parts, raw: p };
    return null;
  }
  if (kind === 'range' || p.start !== undefined || p.end !== undefined || p.startYear !== undefined || p.endYear !== undefined) {
    const start = p.startYear ?? p.start ?? p.from;
    const end = p.endYear ?? p.end ?? p.to;
    const sy = extractYear(start);
    const ey = extractYear(end);
    if (sy !== null || ey !== null) return { kind: 'range', startYear: sy, endYear: ey, raw: p };
  }
  return null;
}
function parseDateParts(input, fromLabel = false) {
  if (input === null || input === undefined) return null;
  const t = s(input).toLowerCase();
  if (!t) return null;
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  m = t.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) return { year: null, month: Number(m[1]), day: Number(m[2]) };
  {
    m = t.match(/(?:^|\b)(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+(\d{4}))?/);
    if (m) {
      const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
      return { year: m[3] ? Number(m[3]) : null, month: months.indexOf(m[2]) + 1, day: Number(m[1]) };
    }
    m = t.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:,?\s+(\d{4}))?/);
    if (m) {
      const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
      return { year: m[3] ? Number(m[3]) : null, month: months.indexOf(m[1]) + 1, day: Number(m[2]) };
    }
    m = t.match(/^(\d{4})$/);
    if (m) return { year: Number(m[1]), month: null, day: null };
  }
  return null;
}
function extractYear(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const t = s(v);
  const m = t.match(/\b(\d{4})\b/);
  return m ? Number(m[1]) : null;
}
function requestedPeriodYear(rp) {
  if (!rp) return null;
  if (rp.kind === 'year') return rp.year;
  if (rp.kind === 'date') return rp.year ?? null;
  return null;
}
function coverageYearRange(sourcePeriod, coverageObj) {
  let start = null;
  let end = null;
  if (isObj(coverageObj)) {
    if (Array.isArray(coverageObj.years) && coverageObj.years.length === 2) {
      start = extractYear(coverageObj.years[0]);
      end = extractYear(coverageObj.years[1]);
    } else if (isObj(coverageObj.years)) {
      start = extractYear(coverageObj.years.start ?? coverageObj.years.from);
      end = extractYear(coverageObj.years.end ?? coverageObj.years.to);
    }
    if (start === null) start = extractYear(coverageObj.startYear ?? coverageObj.start);
    if (end === null) end = extractYear(coverageObj.endYear ?? coverageObj.end);
  }
  if (sourcePeriod && sourcePeriod.kind === 'range') {
    if (start === null) start = sourcePeriod.startYear;
    if (end === null) end = sourcePeriod.endYear;
  }
  return { start, end };
}

function sourcePeriodReference(sp) {
  if (!sp) return null;
  if (sp.kind === 'date' && sp.month !== null && sp.month !== undefined && sp.day !== null && sp.day !== undefined) {
    return { year: sp.year ?? null, month: sp.month, day: sp.day };
  }
  if (isObj(sp.raw)) {
    const raw = sp.raw;
    const d = raw.date || raw.referenceDate;
    if (d) {
      const parts = parseDateParts(d);
      if (parts && parts.month) return parts;
    }
    if (raw.month !== undefined && raw.day !== undefined) {
      return { year: raw.year !== undefined ? Number(raw.year) : null, month: Number(raw.month), day: Number(raw.day) };
    }
    if (raw.label) {
      const parts = parseDateParts(raw.label);
      if (parts && parts.month) return parts;
    }
  }
  return null;
}

function validatePeriod(requested, sourcePeriod, coverageObj, hasPeriodColumn) {
  const reasons = [];
  if (!requested) return { ok: true, reasons: [], notes: [] };
  const sp = sourcePeriod ? periodKind(sourcePeriod) : null;
  const srcRef = sourcePeriodReference(sp);
  const { start, end } = coverageYearRange(sp, coverageObj);
  const yearInCoverage = (y) => {
    if (y === null || y === undefined) return true;
    if (start !== null && y < start) return false;
    if (end !== null && y > end) return false;
    return true;
  };

  if (requested.kind === 'year') {
    const ry = requested.year;
    if (sp) {
      if (sp.kind === 'year' && sp.year !== ry) reasons.push('period-year-mismatch');
      if (sp.kind === 'date') {
        const sy = sp.year ?? (srcRef ? srcRef.year : null);
        if (sy !== null && sy !== undefined && sy !== ry) reasons.push('period-year-mismatch');
        if (srcRef && (srcRef.month !== 1 || srcRef.day !== 1)) {
          // A year request is still a year; keep reference-date note only.
        }
      }
      if (sp.kind === 'range') {
        if (sp.startYear !== null && sp.startYear !== undefined && ry < sp.startYear) reasons.push('period-year-mismatch');
        if (sp.endYear !== null && sp.endYear !== undefined && ry > sp.endYear) reasons.push('period-year-mismatch');
      }
    }
    if (!yearInCoverage(ry)) reasons.push('period-not-covered');
    if (!sp && !hasPeriodColumn) reasons.push('period-unverified');
  } else if (requested.kind === 'date') {
    if (!srcRef || srcRef.month !== requested.month || srcRef.day !== requested.day) {
      reasons.push('period-reference-date-mismatch');
    }
    const sy = sp && sp.kind === 'date' ? (sp.year ?? (srcRef ? srcRef.year : null)) : null;
    if (requested.year !== null && requested.year !== undefined) {
      if (sy !== null && sy !== undefined && sy !== requested.year) reasons.push('period-year-mismatch');
      if (!yearInCoverage(requested.year)) reasons.push('period-not-covered');
    }
    if (!srcRef) reasons.push('period-reference-date-missing');
  } else if (requested.kind === 'range') {
    const reqStart = requested.startYear;
    const reqEnd = requested.endYear;
    if (reqStart !== null && reqStart !== undefined && sp) {
      if (sp.kind === 'year' && sp.year < reqStart) reasons.push('period-year-mismatch');
      if (sp.kind === 'range' && sp.startYear !== null && sp.startYear > reqStart) reasons.push('period-year-mismatch');
    }
    if (reqEnd !== null && reqEnd !== undefined && sp) {
      if (sp.kind === 'year' && sp.year > reqEnd) reasons.push('period-year-mismatch');
      if (sp.kind === 'range' && sp.endYear !== null && sp.endYear < reqEnd) reasons.push('period-year-mismatch');
    }
    if (reqStart !== null && reqStart !== undefined && !yearInCoverage(reqStart)) reasons.push('period-not-covered');
    if (reqEnd !== null && reqEnd !== undefined && !yearInCoverage(reqEnd)) reasons.push('period-not-covered');
    if (!sp && !hasPeriodColumn) reasons.push('period-unverified');
  } else {
    reasons.push('period-unsupported');
  }
  return { ok: reasons.length === 0, reasons, notes: [] };
}

function periodCellMatches(cell, requested) {
  if (!requested) return true;
  if (requested.kind === 'year') {
    const n = parseNumeric(cell);
    if (Number.isFinite(n)) return n === requested.year;
    const y = extractYear(cell);
    return y === requested.year;
  }
  if (requested.kind === 'date') {
    const parts = parseDateParts(cell);
    if (parts && parts.month !== null && parts.day !== null) {
      if (parts.month !== requested.month || parts.day !== requested.day) return false;
      if (requested.year !== null && requested.year !== undefined && parts.year !== null && parts.year !== undefined) {
        return parts.year === requested.year;
      }
      return true;
    }
    const n = parseNumeric(cell);
    if (Number.isFinite(n)) return requested.year === null || n === requested.year;
    return false;
  }
  if (requested.kind === 'range') {
    const y = extractYear(cell);
    if (y === null) return false;
    if (requested.startYear !== null && requested.startYear !== undefined && y < requested.startYear) return false;
    if (requested.endYear !== null && requested.endYear !== undefined && y > requested.endYear) return false;
    return true;
  }
  return true;
}

function filterValueMatches(cell, rawExpected, isSex) {
  const expected = arr(rawExpected);
  const cellStr = s(cell);
  if (expected.length === 0) return true;
  for (const exp of expected) {
    if (isSex) {
      const aliases = sexValueAliases(exp);
      if (aliases.includes(cellStr.toLowerCase()) || aliases.includes(normName(cell))) return true;
    } else if (isObj(exp) || Array.isArray(exp)) {
      continue;
    } else {
      const e = s(exp);
      if (cellStr === e) return true;
      if (normName(cell) === normName(exp)) return true;
      const cn = parseNumeric(cell);
      const en = parseNumeric(exp);
      if (Number.isFinite(cn) && Number.isFinite(en) && cn === en) return true;
      if (cellStr.toLowerCase() === e.toLowerCase()) return true;
    }
  }
  return false;
}

export function validate(plan, table, source) {
  plan = isObj(plan) ? plan : {};
  const slots = isObj(plan.slots) ? plan.slots : {};
  const reasons = [];
  const issues = [];
  const checks = {};
  for (const k of CHECK_KEYS) checks[k] = true;
  const add = (code, check, message) => {
    if (!reasons.includes(code)) reasons.push(code);
    const issue = { code, check, message: message || code };
    if (!issues.some((x) => x.code === code && x.check === check)) issues.push(issue);
  };
  const checksAllTrue = () => CHECK_KEYS.every((k) => checks[k] === true);
  const result = (outcome, validated) => {
    const ok = outcome === null;
    return {
      ok,
      queryable: ok,
      outcome: ok ? null : outcome,
      reasons: [...reasons],
      issues: [...issues],
      checks: { ...checks },
      validated: ok ? validated : null,
    };
  };

  // 1. Source availability
  if (!isObj(source) || source.unavailable === true || source.status === 'unavailable' || source.available === false) {
    checks.coverage = false;
    add('source-unavailable', 'coverage', s(source && source.reason) || 'resolver reported source unavailable');
    return result('source-unavailable', null);
  }

  // 2. Licence preflight (distribution-level claim only; never dataset/catalog licence)
  const claim = isObj(source.licenceClaim)
    ? source.licenceClaim
    : (isObj(source.distribution) && isObj(source.distribution.licenceClaim) ? source.distribution.licenceClaim : null);
  const credit = s((claim && claim.credit) || source.credit || (isObj(source.distribution) && source.distribution.credit) || '');
  const licence = {
    id: claim ? s(claim.normalizedId) : '',
    url: claim ? s(claim.url) : '',
    commercial: claim ? claim.commercial : null,
    shareAlike: claim ? claim.shareAlike : null,
    credit,
    evidenceUrl: claim ? s(claim.evidenceUrl) : '',
    status: claim ? s(claim.status) : '',
  };
  if (!claim) {
    checks.licence = false;
    add('licence-missing', 'licence', 'distribution has no licence claim');
  } else {
    if (licence.status !== 'confirmed-open') {
      checks.licence = false;
      add('licence-not-confirmed-open', 'licence', `licence status is ${licence.status || 'unknown'}`);
    }
    if (licence.commercial !== true) {
      checks.licence = false;
      add('licence-not-commercial', 'licence', 'commercial reuse is not confirmed');
    }
    if (typeof licence.shareAlike !== 'boolean') {
      checks.licence = false;
      add('licence-share-alike-unknown', 'licence', 'share-alike flag is not disclosed');
    }
    if (!/^https:\/\//i.test(licence.evidenceUrl)) {
      checks.licence = false;
      add('licence-evidence-missing', 'licence', 'confirmed-open requires an HTTPS evidenceUrl');
    }
    if (!licence.id) {
      checks.licence = false;
      add('licence-id-missing', 'licence', 'normalized licence id is missing');
    }
    if (!credit) {
      checks.licence = false;
      add('licence-credit-missing', 'licence', 'licence credit line is missing');
    }
  }
  if (!checks.licence) return result('ineligible-licence', null);

  // 3. Table shape and loss flags
  const t = isObj(table) ? table : null;
  const columnsRaw = t && Array.isArray(t.columns) ? t.columns : [];
  const rows = t && Array.isArray(t.rows) ? t.rows : [];
  const rowsIsArray = Boolean(t && Array.isArray(t.rows));
  if (!t || columnsRaw.length === 0 || !rowsIsArray) {
    checks.columns = false;
    add('table-not-readable', 'columns', 'table must provide non-empty columns and a rows array');
    return result('unsupported-by-available-data', null);
  }
  const cols = normColumns(columnsRaw);
  if (cols.some((c) => !c.name)) {
    checks.columns = false;
    add('column-name-missing', 'columns', 'every actual column needs a name');
    return result('unsupported-by-available-data', null);
  }

  const truncReasons = arr(t.truncationReasons).map((x) => s(x)).filter(Boolean);
  const lateJsonKeys = arr(t.lateJsonKeys).map((x) => s(x)).filter(Boolean);
  const columnsDropped = Number.isFinite(Number(t.columnsDropped)) ? Number(t.columnsDropped) : 0;
  const arrayCapHits = Number.isFinite(Number(t.arrayCapHits)) ? Number(t.arrayCapHits) : 0;
  const keysDiscovered = t.keysDiscoveredAfterData === true;
  const raggedRows = Number.isFinite(Number(t.raggedRows)) ? Number(t.raggedRows) : 0;
  const ragged = t.ragged === true || raggedRows > 0 || rows.some((r) => !Array.isArray(r) || r.length !== columnsRaw.length);
  const coercionMeta = isObj(t.coercion) ? t.coercion : {};
  const markerObj = isObj(coercionMeta.markers) ? coercionMeta.markers : {};
  const markerSet = new Set(Object.keys(markerObj).map((k) => k.trim().toLowerCase()).filter(Boolean));
  let coercionFailure = false;
  let coercionLossy = coercionMeta.lossy === true || Number(coercionMeta.rejectedRows || 0) > 0;
  const rowCap = rows.length > LIMITS.rows || truncReasons.includes('row-cap');
  const byteCap = (Number.isFinite(Number(t.bytes)) && Number(t.bytes) > LIMITS.bytes) || truncReasons.includes('byte-cap');
  const colCap = columnsRaw.length > LIMITS.columns || columnsDropped > 0 || truncReasons.includes('column-cap') || t.columnCapHit === true;
  const arrCap = arrayCapHits > 0 || truncReasons.includes('array-cap');
  const objKeyCap = truncReasons.includes('object-key-cap');
  const truncated = t.truncated === true || truncReasons.length > 0 || source.truncated === true;

  if (colCap || objKeyCap || lateJsonKeys.length || keysDiscovered) {
    checks.columns = false;
  }
  if (coercionLossy) {
    checks.coercion = false;
    add('coercion-lossy', 'coercion', 'parser reported lossy coercion or rejected rows');
  }
  if (rowCap) { checks.caps = false; add('row-cap', 'caps', `row cap hit (${rows.length} rows)`); }
  if (byteCap) { checks.caps = false; add('byte-cap', 'caps', 'byte cap hit'); }
  if (colCap) { checks.caps = false; add('column-cap', 'caps', 'column cap hit or columns dropped'); }
  if (arrCap) { checks.caps = false; add('array-cap', 'caps', 'array cap hit'); }
  if (objKeyCap) { checks.caps = false; add('object-key-cap', 'caps', 'object key cap hit'); }
  if (lateJsonKeys.length) add('late-json-keys', 'completeness', `late JSON keys: ${lateJsonKeys.join(', ')}`);
  if (keysDiscovered) add('keys-discovered-after-data', 'completeness', 'JSON keys were discovered after data began');
  if (ragged) add('ragged-arrays', 'completeness', 'row arrays are ragged or do not match column count');
  if (truncated) add('truncated', 'completeness', `truncation: ${truncReasons.join(', ') || 'reported'}`);
  if (t.complete !== true) add('table-incomplete', 'completeness', 'table.complete must be true');
  if (source.complete === false) add('table-incomplete', 'completeness', 'source reported complete=false');
  const dedupResolved = t.dedupResolved !== false && t.dedupUnresolved !== true &&
    !(Array.isArray(t.duplicateGroups) && t.duplicateGroups.some((g) => g && (g.unresolved === true || g.resolved === false)));
  if (!dedupResolved) add('unresolved-duplicates', 'completeness', 'duplicate groups are unresolved');

  for (const r of truncReasons) {
    if (PARSER_LOSS_REASONS.has(r)) add(r, r.includes('cap') ? 'caps' : 'completeness', `truncation reason: ${r}`);
  }
  const completenessOk = t.complete === true && source.complete !== false && !truncated &&
    truncReasons.length === 0 && lateJsonKeys.length === 0 && !keysDiscovered && !ragged &&
    columnsDropped === 0 && arrayCapHits === 0 && !objKeyCap && dedupResolved;
  if (!completenessOk) {
    checks.completeness = false;
    if (reasons.length === 0) add('table-incomplete', 'completeness', 'table is not complete');
  }

  // 4. Resolve actual columns generically (prefer declared mapping, then roles)
  const mapping = isObj(source.columnMapping) ? source.columnMapping : {};
  const dimMapping = isObj(mapping.dimensions) ? mapping.dimensions : {};
  const filterMapping = isObj(mapping.filters) ? mapping.filters : {};
  const used = new Set();
  const reqMeasures = arr(slots.measure).map((x) => s(x)).filter(Boolean);
  if (reqMeasures.length !== 1) {
    checks.columns = false;
    add(reqMeasures.length === 0 ? 'measure-missing' : 'multiple-measures', 'columns', 'exactly one requested measure is required');
  }
  const reqMeasureRaw = reqMeasures[0] || '';
  const reqMeasure = normMeasure(reqMeasureRaw);
  const sourceMeasures = arr(source.measure).map((x) => s(x)).filter(Boolean);
  if (sourceMeasures.length === 0) {
    checks.columns = false;
    add('measure-declaration-missing', 'columns', 'resolver did not declare the verified measure');
  } else if (!sourceMeasures.some((m) => normMeasure(m) === reqMeasure)) {
    checks.columns = false;
    add('measure-mismatch', 'columns', `source measure does not match ${reqMeasureRaw}`);
  }

  // Resolve period column.
  let periodCol = null;
  const prefPeriod = mapping.period || source.periodColumn;
  if (s(prefPeriod)) {
    periodCol = findExact(cols, prefPeriod, used);
    if (!periodCol) {
      checks.columns = false;
      add('period-column-missing', 'columns', `declared period column ${s(prefPeriod)} not found`);
    }
  } else {
    periodCol = findPattern(cols, ['year', 'yr', 'period', 'time', 'date', 'reference date', 'ref date'], used);
  }
  if (periodCol) used.add(periodCol.index);

  // Resolve geography column (optional).
  let geoCol = null;
  const prefGeo = mapping.geography || source.geographyColumn;
  if (s(prefGeo)) {
    geoCol = findExact(cols, prefGeo, used);
    if (!geoCol) {
      checks.columns = false;
      add('geography-column-missing', 'columns', `declared geography column ${s(prefGeo)} not found`);
    }
  } else {
    geoCol = findPattern(cols, ['geo', 'geography', 'region', 'province', 'state', 'country', 'area', 'location', 'territory'], used, []);
  }
  if (geoCol) used.add(geoCol.index);

  // Resolve unit column (optional).
  let unitCol = null;
  const prefUnit = mapping.unit || source.unitColumn;
  if (s(prefUnit)) {
    unitCol = findExact(cols, prefUnit, used);
    if (!unitCol) {
      checks.columns = false;
      add('unit-column-missing', 'columns', `declared unit column ${s(prefUnit)} not found`);
    }
  } else {
    unitCol = findPattern(cols, ['unit', 'units', 'uom', 'measure unit'], used);
  }
  if (unitCol) used.add(unitCol.index);

  // Resolve dimension columns.
  const reqDimsRaw = arr(slots.dimensions).map((x) => s(x)).filter(Boolean);
  const reqDims = reqDimsRaw.map(parseDimension);
  const dimensionCols = [];
  for (const d of reqDims) {
    const pref = dimMapping[d.id] || dimMapping[d.base] || source.dimensionColumns?.[d.id] || source.dimensionColumns?.[d.base];
    let col = null;
    if (s(pref)) {
      col = findExact(cols, pref, used);
      if (!col) {
        checks.columns = false;
        add(`dimension-column-missing:${d.base}`, 'columns', `declared dimension column ${s(pref)} not found`);
      }
    } else {
      const aliases = d.base === 'sex' ? ['sex', 'gender'] : [d.base, d.id];
      col = findPattern(cols, aliases, used);
      if (!col) {
        checks.columns = false;
        add(`dimension-column-missing:${d.base}`, 'columns', `dimension column ${d.base} not found`);
      }
    }
    if (col) {
      used.add(col.index);
      dimensionCols.push({ ...col, dimension: d });
    }
  }

  // Resolve filter columns.
  const planFilters = isObj(slots.filters) ? slots.filters : {};
  const filterCols = [];
  for (const [key, expected] of Object.entries(planFilters)) {
    if (expected === undefined) continue;
    let col = null;
    let isSex = false;
    let dimLike = null;
    let filterKey = key;
    if (filterMapping[key] !== undefined) filterKey = filterMapping[key];
    if (normKey(key).startsWith('dimension-')) {
      dimLike = parseDimension(key);
      const aliases = dimLike.base === 'sex' ? ['sex', 'gender'] : [dimLike.base];
      col = findPattern(cols, aliases, new Set());
      isSex = dimLike.base === 'sex';
    } else {
      col = cols.find((c) => c.norm === normName(filterKey) && !dimensionCols.some((d) => d.index === c.index)) || null;
      if (!col) {
        const aliases = ['sex', 'gender'].includes(normName(filterKey)) ? ['sex', 'gender'] : [filterKey];
        col = findPattern(cols, aliases, new Set());
      }
      isSex = ['sex', 'gender'].includes(normName(filterKey));
    }
    if (!col) {
      checks.columns = false;
      add(`filter-column-missing:${key}`, 'columns', `filter column ${key} not found`);
    } else {
      filterCols.push({ col, key, expected, isSex, dimLike });
    }
  }
  // Resolve ranking key column (required for rank).
  let keyCol = null;
  const operation = s(plan.operation).toLowerCase();
  if (s(mapping.key) || s(source.keyColumn) || s(source.categoryColumn)) {
    const pref = mapping.key || source.keyColumn || source.categoryColumn;
    keyCol = findExact(cols, pref, used);
    if (!keyCol) {
      checks.columns = false;
      add('rank-column-missing', 'columns', `declared key column ${s(pref)} not found`);
    }
  } else {
    keyCol = findPattern(cols, ['first name', 'name', 'given name', 'item', 'category', 'label', 'entity', 'key', 'title'], used, dimensionCols.map((d) => d.index));
    // geo_name is not in the exact aliases; avoid matching an unused name-like column for population.
    if (keyCol && operation !== 'rank' && normMeasure(reqMeasureRaw) === 'population') keyCol = null;
  }
  if (keyCol) used.add(keyCol.index);
  if (operation === 'rank' && !keyCol && checks.columns) {
    checks.columns = false;
    add('rank-column-missing', 'columns', 'ranking requires a label/name column');
  }

  // Optional published rank column.
  let rankCol = null;
  const prefRankCol = mapping.rank || source.publishedRankColumn;
  if (s(prefRankCol)) {
    rankCol = findExact(cols, prefRankCol, used);
    if (!rankCol) {
      checks.columns = false;
      add('published-rank-column-missing', 'columns', `declared rank column ${s(prefRankCol)} not found`);
    }
  } else {
    rankCol = findPattern(cols, ['rank', 'position', 'ranking'], used, dimensionCols.map((d) => d.index));
    if (rankCol && keyCol && rankCol.index === keyCol.index) rankCol = null;
  }
  if (rankCol) used.add(rankCol.index);

  // Resolve measure column.
  let measureCol = null;
  const prefMeasure = mapping.measure || source.measureColumn;
  if (s(prefMeasure)) {
    measureCol = findExact(cols, prefMeasure, used);
    if (!measureCol) {
      checks.columns = false;
      add('measure-column-missing', 'columns', `declared measure column ${s(prefMeasure)} not found`);
    }
  } else {
    let aliases;
    if (reqMeasure === 'name-count') aliases = ['count', 'name count', 'occurrences', 'occurrence count', 'number', 'total', 'value'];
    else if (reqMeasure === 'population') aliases = ['value', 'population', 'total', 'count', 'persons', 'inhabitants'];
    else aliases = ['value', 'count', 'total', 'number', 'amount', 'measure'];
    const excluded = cols.filter((c) => used.has(c.index)).map((c) => c.index);
    measureCol = findPattern(cols, aliases, used, excluded);
    if (!measureCol) {
      measureCol = cols.find((c) => !used.has(c.index) && NUMERIC_TYPES.has(c.type)) || null;
    }
    if (!measureCol) {
      checks.columns = false;
      add('measure-column-missing', 'columns', 'no numeric measure column found');
    }
  }
  if (measureCol) used.add(measureCol.index);

  if (measureCol && measureCol.type && !NUMERIC_TYPES.has(measureCol.type) && !['empty', 'unknown', 'any', 'string', 'text'].includes(measureCol.type)) {
    checks.columns = false;
    add('measure-column-not-numeric', 'columns', `measure column type ${measureCol.type} is not numeric`);
  }

  // Unsupported operation cannot produce figures.
  if (!['lookup', 'rank', 'total'].includes(operation)) {
    checks.columns = false;
    add('unsupported-operation', 'columns', `operation ${operation || '(missing)'} cannot produce a figure`);
  }

  // 5. Verified source facts: unit, row meaning, population, period, geography, coverage
  const reqUnits = arr(slots.unit).map((x) => s(x)).filter(Boolean);
  const srcUnits = arr(source.unit).map((x) => s(x)).filter(Boolean);
  if (srcUnits.length === 0) {
    checks.unit = false;
    add('unit-missing', 'unit', 'resolver did not declare the verified unit');
  }
  if (reqUnits.length > 0) {
    const srcNorm = srcUnits.map(normUnit);
    for (const ru of reqUnits) {
      if (!srcNorm.includes(normUnit(ru))) {
        checks.unit = false;
        add('unit-mismatch', 'unit', `source unit ${srcUnits.join(',')} does not match requested ${ru}`);
      }
    }
  }
  if (unitCol && checks.unit) {
    const allowed = new Set([...srcUnits.map(normUnit), ...reqUnits.map(normUnit)]);
    const seen = new Set();
    for (const r of rows) {
      if (!Array.isArray(r)) continue;
      const v = r[unitCol.index];
      if (v === null || v === undefined || s(v) === '') continue;
      seen.add(normUnit(v));
    }
    for (const v of seen) {
      if (!allowed.has(v)) {
        checks.unit = false;
        add('unit-mismatch', 'unit', `actual unit value ${v} does not match declared unit`);
        break;
      }
    }
  }

  const reqRowMeanings = arr(slots.rowMeaning).map((x) => s(x)).filter(Boolean);
  const srcRowMeanings = arr(source.rowMeaning).map((x) => s(x)).filter(Boolean);
  if (srcRowMeanings.length === 0) {
    checks.rowMeaning = false;
    add('row-meaning-missing', 'rowMeaning', 'resolver did not declare what one row represents');
  }
  if (reqRowMeanings.length > 0 && srcRowMeanings.length > 0) {
    const srcNorm = srcRowMeanings.map(normRowMeaning);
    for (const rr of reqRowMeanings) {
      if (!srcNorm.includes(normRowMeaning(rr))) {
        checks.rowMeaning = false;
        add('row-meaning-mismatch', 'rowMeaning', `source row meaning does not match requested ${rr}`);
      }
    }
  }

  const reqPopulation = arr(slots.population).map((x) => s(x)).filter(Boolean);
  const srcPopulation = arr(source.population ?? source.denominatorPopulation).map((x) => s(x)).filter(Boolean);
  if (reqPopulation.length > 0) {
    const srcNorm = srcPopulation.map(normKey);
    for (const rp of reqPopulation) {
      if (!srcNorm.includes(normKey(rp))) {
        checks.denominatorPopulation = false;
        add('population-mismatch', 'denominatorPopulation', `population/denominator does not match ${rp}`);
      }
    }
  } else if (/(^|-)(rate|ratio|share|percent|per-capita|percapita)(-|$)/.test(reqMeasure) && srcPopulation.length === 0) {
    checks.denominatorPopulation = false;
    add('population-missing', 'denominatorPopulation', 'rate/share measure requires a verified population/denominator');
  }

  const requestedPeriod = periodKind(slots.period);
  const sourcePeriod = source.period ? periodKind(source.period) : null;
  const coverageObj = isObj(source.coverage) ? source.coverage : {};
  const periodCheck = validatePeriod(requestedPeriod, sourcePeriod, coverageObj, Boolean(periodCol));
  if (!periodCheck.ok) {
    checks.period = false;
    for (const r of periodCheck.reasons) {
      add(r, 'period', r === 'period-year-mismatch' ? 'source period does not match requested period' :
        r === 'period-not-covered' ? 'source coverage does not include requested period' :
        r === 'period-reference-date-mismatch' || r === 'period-reference-date-missing' ? 'point-in-time reference date is not verified as matching' :
        r === 'period-unverified' ? 'period cannot be verified from source or actual period column' :
        'period is not supported');
    }
  }

  const reqGeosRaw = arr(slots.geography).map((x) => s(x)).filter(Boolean);
  const reqGeos = reqGeosRaw.map(normGeo);
  const srcGeosRaw = geoValues(source.geography ?? source.distribution?.geography);
  const srcGeos = srcGeosRaw.map(normGeo);
  if (reqGeos.length === 0) {
    if (srcGeos.length === 0) {
      checks.geography = false;
      add('geography-missing', 'geography', 'requested geography and verified source geography are missing');
    }
  } else {
    if (srcGeos.length === 0) {
      checks.geography = false;
      add('geography-missing', 'geography', 'resolver did not declare verified geography');
    } else {
      for (let i = 0; i < reqGeos.length; i++) {
        if (!srcGeos.includes(reqGeos[i])) {
          checks.geography = false;
          add('geography-mismatch', 'geography', `source geography ${srcGeosRaw.join(',')} does not match requested ${reqGeosRaw[i]}`);
        }
      }
    }
    const covGeos = geoValues(coverageObj.geographies ?? coverageObj.geography);
    if (covGeos.length > 0) {
      const covNorm = covGeos.map(normGeo);
      for (let i = 0; i < reqGeos.length; i++) {
        if (!covNorm.includes(reqGeos[i])) {
          checks.geography = false;
          add('geography-not-covered', 'geography', `source coverage does not include requested geography ${reqGeosRaw[i]}`);
        }
      }
    }
  }

  const coverageComplete = source.coverage !== false && source.coverageComplete !== false &&
    coverageObj.complete !== false && source.samplePartial !== true && source.partial !== true &&
    source.complete !== false;
  if (!coverageComplete) {
    checks.coverage = false;
    add('coverage-incomplete', 'coverage', 'source coverage is reported incomplete/partial');
  }

  // Published top-N list semantics.
  const publishedTopNRaw = source.publishedTopN ?? source.topN ?? coverageObj.publishedTopN ?? null;
  let publishedTopN = null;
  if (publishedTopNRaw !== null && publishedTopNRaw !== undefined && Number.isFinite(Number(publishedTopNRaw))) {
    publishedTopN = Number(publishedTopNRaw);
    if (publishedTopN < 1) publishedTopN = null;
  }
  const rankKind = s(source.rankKind || (isObj(source.ranking) ? source.ranking.kind : '') ||
    (publishedTopN !== null ? 'published' : 'computed')).toLowerCase() || null;
  if (operation === 'rank') {
    if (publishedTopN !== null && rankKind === 'published') {
      const rk = isObj(slots.rank) ? slots.rank : null;
      const n = rk ? Number(rk.n) : NaN;
      if (Number.isFinite(n) && n > publishedTopN) {
        checks.coverage = false;
        add('published-list-limit', 'coverage', `rank ${n} exceeds published top-${publishedTopN} list`);
      }
    }
  }

  // 6. Row scoping (period, geography, dimensions, declared filters) + exclusions
  const filterSpecs = [];
  if (requestedPeriod && periodCol) {
    filterSpecs.push({
      kind: 'period',
      index: periodCol.index,
      colName: periodCol.name,
      description: `period ${requestedPeriod.kind === 'year' ? requestedPeriod.year : requestedPeriod.kind === 'date' ? `${requestedPeriod.year ?? ''}-${String(requestedPeriod.month).padStart(2, '0')}-${String(requestedPeriod.day).padStart(2, '0')}` : `${requestedPeriod.startYear ?? ''}..${requestedPeriod.endYear ?? ''}`}`,
      matches: (cell) => periodCellMatches(cell, requestedPeriod),
    });
  }
  if (reqGeos.length > 0 && geoCol) {
    filterSpecs.push({
      kind: 'geography',
      index: geoCol.index,
      colName: geoCol.name,
      description: `geography ${reqGeosRaw.join(',')}`,
      matches: (cell) => reqGeos.some((g) => geoCellMatches(cell, g)),
    });
  }
  for (const dc of dimensionCols) {
    filterSpecs.push({
      kind: 'dimension',
      index: dc.index,
      colName: dc.name,
      description: `dimension:${dc.dimension.id}`,
      matches: (cell) => {
        const c = s(cell).toLowerCase();
        const cn = normName(cell);
        return dc.dimension.values.some((v) => c === s(v).toLowerCase() || cn === normName(v)) ||
          (dc.dimension.base === 'sex' && sexValueAliases(dc.dimension.id).includes(c));
      },
    });
  }
  for (const fc of filterCols) {
    filterSpecs.push({
      kind: 'filter',
      index: fc.col.index,
      colName: fc.col.name,
      description: `filter ${fc.key}=${arr(fc.expected).map((x) => s(x)).join('|')}`,
      matches: (cell) => {
        if (fc.dimLike) {
          const c = s(cell).toLowerCase();
          if (fc.dimLike.base === 'sex' && fc.dimLike.values.includes(c)) return true;
        }
        return filterValueMatches(cell, fc.expected, fc.isSex);
      },
    });
  }

  const exclusionCounts = new Map();
  const noteExclusion = (desc) => {
    exclusionCounts.set(desc, (exclusionCounts.get(desc) || 0) + 1);
  };
  const scoped = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    let ok = true;
    for (const spec of filterSpecs) {
      if (!spec.matches(row[spec.index])) {
        ok = false;
        const cellVal = row[spec.index] === null || row[spec.index] === undefined || s(row[spec.index]) === '' ? '(empty)' : s(row[spec.index]);
        noteExclusion(`excluded ${spec.kind} ${spec.colName}=${cellVal} (does not match ${spec.description})`);
        break;
      }
    }
    if (ok) scoped.push(row);
  }

  const numericRows = [];
  let missingMeasureRows = 0;
  let hadNumericValue = false;
  if (measureCol) {
    for (const row of scoped) {
      const raw = row[measureCol.index];
      if (missingCell(raw, markerSet)) {
        missingMeasureRows += 1;
        const marker = raw === null || raw === undefined ? '(null)' : String(raw).trim() || '(empty)';
        noteExclusion(`excluded missing measure value ${measureCol.name}=${marker}`);
        continue;
      }
      const n = parseNumeric(raw);
      if (!Number.isFinite(n)) {
        coercionFailure = true;
        checks.coercion = false;
        add('coercion-failure', 'coercion', `non-numeric ${measureCol.name} value in a scoped row`);
        continue;
      }
      hadNumericValue = true;
      numericRows.push({ row, value: n });
    }
  }
  if (measureCol && scoped.length > 0 && !hadNumericValue && !coercionFailure) {
    checks.columns = false;
    add('no-numeric-measure-values', 'columns', 'measure column has no parseable numeric values in scope');
  }

  const exclusions = [...exclusionCounts.entries()].map(([desc, count]) => `${count} row(s) ${desc}`);

  // 7. Pick outcome by failure class (distinct non-answer outcomes)
  const parserLoss = reasons.some((r) => PARSER_LOSS_REASONS.has(r) && !(r === 'table-incomplete' && t.complete === true && truncReasons.length === 0));
  // §8.1 completeness gate: column/object-key caps, late keys, and coercion loss
  // are schema/meaning failures (unsupported-by-available-data); row/byte/array
  // caps are known-coverage truncation (partial).
  const schemaLoss = reasons.some((r) => SCHEMA_LOSS_REASONS.has(r));
  const metadataFailed = !checks.columns || !checks.unit || !checks.denominatorPopulation ||
    !checks.period || !checks.geography || !checks.rowMeaning;
  let outcome = null;
  if (reasons.includes('published-list-limit')) outcome = 'unsupported-by-available-data';
  else if (schemaLoss) outcome = 'unsupported-by-available-data';
  else if (parserLoss) outcome = 'partial';
  else if (metadataFailed) outcome = 'unsupported-by-available-data';
  else if (!checks.coverage) outcome = 'partial';
  else if (rows.length === 0) { outcome = 'empty'; add('empty', 'completeness', 'table has no data rows'); }
  else if (scoped.length === 0) {
    outcome = 'no-qualifying-rows';
    add('no-qualifying-rows', 'completeness', 'no rows match the requested period/geography/filters');
    if (publishedTopN !== null && rankKind === 'published') {
      add('not-listed-in-published-top-n', 'rowMeaning', 'item is absent from the published top-N list (not listed, not zero)');
    }
  }
  else if (numericRows.length === 0) outcome = 'unsupported-by-available-data';
  else if (!checksAllTrue()) outcome = 'partial';
  if (outcome !== null) return result(outcome, null);

  // 8. Build stable ValidatedMeasure
  const dist = isObj(source.distribution) ? source.distribution : {};
  const ds = isObj(source.dataset) ? source.dataset : {};
  const resource = {
    distributionKey: s(dist.key || source.distributionKey),
    recordKey: s(ds.key || source.recordKey || dist.recordKey),
    url: s(dist.url || source.resourceUrl || source.url),
    title: s(dist.title || source.title),
    publisher: s(ds.publisher || source.publisher || dist.publisher),
    dataset: s(ds.title || source.datasetTitle),
    datasetKey: s(ds.key || source.datasetKey),
    format: s(dist.format || source.format),
    mediaType: s(dist.mediaType || source.mediaType),
  };
  const columnsOut = cols.map((c) => ({ name: c.name, type: c.type || 'string' }));
  const columnIndex = {
    measure: measureCol ? measureCol.index : null,
    geography: geoCol ? geoCol.index : null,
    period: periodCol ? periodCol.index : null,
    unit: unitCol ? unitCol.index : null,
    key: keyCol ? keyCol.index : null,
    rank: rankCol ? rankCol.index : null,
    dimensions: {},
  };
  for (const dc of dimensionCols) columnIndex.dimensions[normKey(dc.dimension.base)] = dc.index;

  const coercionsOut = {
    ruleVersion: s(coercionMeta.ruleVersion) || 'coercion-1',
    appliedRows: Number.isFinite(Number(coercionMeta.appliedRows)) ? Number(coercionMeta.appliedRows) : 0,
    rejectedRows: Number.isFinite(Number(coercionMeta.rejectedRows)) ? Number(coercionMeta.rejectedRows) : (coercionFailure ? 1 : 0),
    markers: { ...markerObj },
    lossy: Boolean(coercionLossy || coercionFailure),
  };
  const completenessDetails = {
    truncated,
    truncationReasons: truncReasons,
    lateJsonKeys,
    columnsDropped,
    arrayCapHits,
    raggedArrays: ragged,
    complete: completenessOk,
    dedupResolved,
  };
  const coverageKeys = arr(coverageObj.keys ?? source.coverageKeys).map((x) => s(x)).filter(Boolean);
  const overlapping = source.overlapping === true || coverageObj.overlapping === true || coverageObj.overlap === true || source.overlap === true;
  const retrievedAt = s((t && t.retrievedAt) || source.retrievedAt || (isObj(source.retrieval) ? source.retrieval.retrievedAt : '')) || null;
  const cacheStatus = s((t && t.cacheStatus) || source.cacheStatus || (isObj(source.retrieval) ? source.retrieval.cacheStatus : '')) || null;
  const validatedMeasure = {
    id: `${resource.distributionKey || resource.recordKey || resource.url || 'resource'}:${measureCol.name}:${dimensionCols.map((d) => d.name).join('+') || 'none'}:${VALIDATION_VERSION}`,
    checks: { ...checks },
    measureColumn: measureCol.name,
    dimensions: dimensionCols.map((d) => d.name),
    geographyColumn: geoCol ? geoCol.name : null,
    periodColumn: periodCol ? periodCol.name : null,
    unitColumn: unitCol ? unitCol.name : null,
    keyColumn: keyCol ? keyCol.name : null,
    rankColumn: rankCol ? rankCol.name : null,
    unit: srcUnits.length ? canonicalUnit(srcUnits[0]) : null,
    population: srcPopulation.length ? srcPopulation[0] : null,
    rowMeaning: srcRowMeanings.length ? srcRowMeanings[0] : null,
    coercion: coercionsOut,
    completenessDetails,
    exclusions,
    missingMeasureRows,
    columns: columnsOut,
    columnIndex,
    rows: numericRows.map((x) => x.row.slice()),
    rowCount: numericRows.length,
    sourceRowCount: rows.length,
    scopedRowCount: scoped.length,
    requested: {
      operation,
      measure: reqMeasures.map(normKey),
      measureRaw: reqMeasures,
      unit: reqUnits.map(canonicalUnit),
      geography: reqGeosRaw,
      period: slots.period ?? null,
      dimensions: reqDimsRaw,
      rowMeaning: reqRowMeanings,
      population: reqPopulation,
      rank: isObj(slots.rank) ? { n: Number(slots.rank.n), ensureTies: slots.rank.ensureTies !== false } : null,
      filters: planFilters,
    },
    sourcePeriod: source.period ?? null,
    publishedTopN,
    rankKind,
    overlapping,
    coverageKeys,
    licence,
    resource,
    retrievedAt,
    cacheStatus,
    limitations: [
      ...(publishedTopN !== null && rankKind === 'published'
        ? [`Published top-${publishedTopN} list: unlisted items are not listed, not zero; ranks beyond the published list cannot be produced.`]
        : []),
    ],
  };
  return result(null, validatedMeasure);
}
