// Calculation over a validated measure (Calculation + AnswerEnvelope.answer).
//
// Public API
//   calculate(plan, validated) -> CalculationResult
//   - plan: planner contract (see validate.js header).
//   - validated: the ValidationResult returned by validate(plan, table, source),
//     or an array of ValidationResults for a disclosed multi-source combination.
//     A raw ValidatedMeasure with passing checks is also accepted for replay.
//
// Supported plan operations (data-model.md Calculation.operation):
//   lookup      -> Calculation.operation "lookup": exactly one matching row
//   rank        -> Calculation.operation "rank_top_n": descending top-N plus
//                  every row tied at the Nth value (competition ranks)
//   total       -> Calculation.operation "total": sum only for complete,
//                  non-overlapping, deduplicated coverage
//   discover / unknown -> unsupported-by-available-data, no figures.
//
// CalculationResult (stable):
//   { ok:boolean, outcome:string, reasons:string[],
//     answer:{columns:[{name,type}],rows:any[][],rowCount:number,chart:null}|null,
//     calculation:{operation, params, inputs, ties, deduplication, partial:false,
//                  reproducibleQuery, unit, rankBasis, publishedTopN,
//                  combination}|null,
//     reproducibleQuery:object|null, value:number|null, limitations:string[] }
//   outcome is "answered" only when ok, otherwise a distinct non-answer outcome.
//   Non-answers always have answer:null and calculation:null (no figures).
//
// Multi-source totals/rankings are only allowed when:
//   - every source validates and all measures/units/rowMeaning are compatible,
//   - each source declares non-empty coverage.keys and those key sets are
//     pairwise disjoint (proof of non-overlapping complete coverage),
//   - source.publishedTopN is not set (top-N lists are incomplete coverage),
//   - the combination is disclosed in calculation.combination and limitations.
// Otherwise the combination is refused with no figure.

import { VALIDATION_VERSION, CHECK_KEYS } from './validate.js';

export const CALCULATION_VERSION = 'calc-1';
const MAX_RANK = 100;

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
function normKey(v) {
  let x = s(v).toLowerCase();
  const i = x.indexOf(':');
  if (i >= 0) x = x.slice(i + 1);
  return x.replace(/_+/g, ' ').replace(/\s+/g, '-').replace(/-+/g, '-').trim();
}
function normName(v) {
  return s(v).toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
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
function outName(name, fallback) {
  const x = s(name).toLowerCase().replace(/\s+/g, '_').replace(/_+/g, '_');
  return x || fallback;
}
function numericOutputType(vm, allIntegers) {
  const ci = vm && vm.columnIndex ? vm.columnIndex : {};
  const col = vm && Array.isArray(vm.columns) && Number.isInteger(ci.measure) ? vm.columns[ci.measure] : null;
  const t = col && col.type ? s(col.type).toLowerCase() : '';
  if (['integer', 'int', 'bigint', 'long'].includes(t)) return 'integer';
  if (['number', 'float', 'double', 'decimal', 'numeric', 'real', 'measure', 'count'].includes(t)) return 'number';
  return allIntegers ? 'integer' : 'number';
}
function nonAnswer(outcome, reasons, limitations = [], issues = []) {
  return {
    ok: false,
    outcome: outcome || 'unsupported-by-available-data',
    reasons: [...new Set(arr(reasons).map(s).filter(Boolean))],
    issues: Array.isArray(issues) ? issues : [],
    answer: null,
    calculation: null,
    reproducibleQuery: null,
    value: null,
    limitations: [...new Set(arr(limitations).map(s).filter(Boolean))],
  };
}
function allChecksPass(vm) {
  if (!isObj(vm) || !isObj(vm.checks)) return false;
  return CHECK_KEYS.every((k) => vm.checks[k] === true);
}
function parserLossOutcome(vm) {
  const c = vm && vm.checks ? vm.checks : {};
  if (c.coercion === false || c.caps === false || c.completeness === false) return 'partial';
  return 'unsupported-by-available-data';
}

function normalizeValidated(validated) {
  if (!isObj(validated)) return { error: 'validation-missing' };
  if (validated.ok === false) {
    return {
      error: 'invalid',
      outcome: validated.outcome || 'unsupported-by-available-data',
      reasons: arr(validated.reasons).length ? validated.reasons : ['validation-failed'],
      issues: validated.issues || [],
      vm: validated.validated || null,
    };
  }
  if (validated.outcome && validated.outcome !== 'answered' && validated.ok !== true) {
    return {
      error: 'invalid',
      outcome: validated.outcome,
      reasons: arr(validated.reasons),
      issues: validated.issues || [],
      vm: null,
    };
  }
  const vm = validated.validated && isObj(validated.validated)
    ? validated.validated
    : (isObj(validated.checks) && typeof validated.measureColumn === 'string' ? validated : null);
  if (!vm) {
    return { error: 'invalid', outcome: validated.outcome || 'unsupported-by-available-data', reasons: arr(validated.reasons).length ? validated.reasons : ['validated-measure-missing'], issues: validated.issues || [], vm: null };
  }
  if (!allChecksPass(vm)) {
    return {
      error: 'invalid',
      outcome: validated.outcome || parserLossOutcome(vm),
      reasons: arr(validated.reasons).length ? validated.reasons : ['checks-failed'],
      issues: validated.issues || [],
      vm,
    };
  }
  const cd = vm.completenessDetails || {};
  if (cd.truncated === true || cd.complete === false || arr(cd.truncationReasons).length > 0 ||
      arr(cd.lateJsonKeys).length > 0 || Number(cd.columnsDropped || 0) > 0 ||
      Number(cd.arrayCapHits || 0) > 0 || cd.raggedArrays === true) {
    return { error: 'invalid', outcome: 'partial', reasons: ['incomplete-retrieval'], issues: [], vm };
  }
  return { ok: true, vm };
}

function extractEntries(vm) {
  const rows = Array.isArray(vm.rows) ? vm.rows : [];
  const ci = vm.columnIndex || {};
  const measureIdx = ci.measure;
  if (!Number.isInteger(measureIdx)) return { error: 'measure-column-missing', outcome: 'unsupported-by-available-data' };
  const keyIdx = Number.isInteger(ci.key) ? ci.key : null;
  const keyStatus = new Map(); // normalized key -> distinct tuples count
  const tupleFirst = new Map(); // tuple -> entry
  const entries = [];
  const groups = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) return { error: 'row-not-array', outcome: 'partial' };
    const value = parseNumeric(row[measureIdx]);
    if (!Number.isFinite(value)) {
      return { error: 'coercion-failure', outcome: 'partial' };
    }
    const tuple = JSON.stringify(row);
    let key = null;
    if (keyIdx !== null) {
      key = row[keyIdx] === undefined || row[keyIdx] === null ? '' : String(row[keyIdx]);
    }
    if (keyIdx !== null && key) {
      const kn = s(key).toLowerCase();
      if (!keyStatus.has(kn)) keyStatus.set(kn, new Set());
      keyStatus.get(kn).add(tuple);
    }
    if (tupleFirst.has(tuple)) {
      tupleFirst.get(tuple).duplicates += 1;
      continue;
    }
    const entry = {
      row,
      value,
      key,
      keyRaw: keyIdx !== null ? key : null,
      duplicates: 1,
      sourceKey: vm.resource ? vm.resource.distributionKey || vm.resource.recordKey || null : null,
    };
    tupleFirst.set(tuple, entry);
    entries.push(entry);
  }
  for (const entry of entries) {
    if (entry.duplicates > 1) {
      groups.push({
        key: entry.key !== null ? entry.key : `row:${entry.row[0] ?? ''}`,
        rows: entry.duplicates,
        action: 'removed-identical-duplicate',
        sourceKey: entry.sourceKey,
      });
    }
  }
  let keyConflict = false;
  for (const set of keyStatus.values()) {
    if (set.size > 1) { keyConflict = true; break; }
  }
  return {
    entries,
    groups,
    dedup: { groups, applied: groups.length > 0 },
    keyConflict,
  };
}

function makeRepro(plan, vm, operation, params, extra = {}) {
  const requested = vm.requested || {};
  const resource = extra.resource || vm.resource || {};
  const filters = {
    requested: {
      measure: requested.measureRaw || requested.measure || [],
      geography: requested.geography || [],
      period: requested.period ?? null,
      dimensions: requested.dimensions || [],
      unit: requested.unit || [],
      rowMeaning: requested.rowMeaning || [],
      population: requested.population || [],
      filters: isObj(requested.filters) ? requested.filters : {},
    },
    applied: {
      measureColumn: vm.measureColumn,
      geographyColumn: vm.geographyColumn,
      periodColumn: vm.periodColumn,
      dimensionColumns: vm.dimensions || [],
      keyColumn: vm.keyColumn,
      exclusions: arr(vm.exclusions),
    },
  };
  return {
    schemaVersion: 1,
    parserVersion: s(plan.parseVersion) || 'en-1',
    validationVersion: VALIDATION_VERSION,
    calculationVersion: CALCULATION_VERSION,
    resource,
    columns: {
      measure: vm.measureColumn,
      geography: vm.geographyColumn,
      period: vm.periodColumn,
      unit: vm.unitColumn,
      key: vm.keyColumn,
      rank: vm.rankColumn || null,
      dimensions: vm.dimensions || [],
    },
    filters,
    operation,
    params,
    scope: {
      unit: vm.unit || null,
      rowMeaning: vm.rowMeaning || null,
      geography: requested.geography || [],
      period: requested.period ?? null,
    },
    exclusions: arr(vm.exclusions),
    ...(extra.combination ? { combination: extra.combination } : {}),
  };
}

function baseInputs(vm, entries, extraExclusions = []) {
  const ci = vm.columnIndex || {};
  const indices = [];
  const add = (i) => { if (Number.isInteger(i) && !indices.includes(i)) indices.push(i); };
  add(ci.measure);
  add(ci.geography);
  add(ci.period);
  if (isObj(ci.dimensions)) for (const i of Object.values(ci.dimensions)) add(i);
  add(ci.key);
  const columns = indices.map((i) => (vm.columns && vm.columns[i] ? vm.columns[i].name : null)).filter(Boolean);
  const requested = vm.requested || {};
  return {
    columns,
    filters: {
      geography: requested.geography || [],
      period: requested.period ?? null,
      dimensions: requested.dimensions || [],
      filters: isObj(requested.filters) ? requested.filters : {},
    },
    exclusions: [...arr(vm.exclusions), ...arr(extraExclusions)],
    rowCount: entries.length,
  };
}

function limitationsFor(vm, extra = []) {
  const out = [...arr(vm && vm.limitations)];
  for (const x of arr(vm && vm.exclusions)) {
    out.push(`Exclusions: ${x}`);
  }
  for (const x of arr(extra)) out.push(x);
  return [...new Set(out.filter(Boolean))];
}

function computeLookup(plan, vm) {
  const prep = extractEntries(vm);
  if (prep.error) {
    return nonAnswer(prep.outcome, [prep.error], limitationsFor(vm));
  }
  if (prep.keyConflict) {
    return nonAnswer('unsupported-by-available-data', ['conflicting-duplicate-rows'], limitationsFor(vm));
  }
  const entries = prep.entries;
  if (entries.length === 0) {
    if (vm.publishedTopN !== null && vm.publishedTopN !== undefined && vm.rankKind === 'published') {
      return nonAnswer('no-qualifying-rows', ['not-listed-in-published-top-n'], limitationsFor(vm, ['Item is not listed in the published top-N list; it is not zero.']));
    }
    return nonAnswer('no-qualifying-rows', ['no-qualifying-rows'], limitationsFor(vm));
  }
  if (entries.length > 1) {
    return nonAnswer('unsupported-by-available-data', ['multiple-matching-rows'], limitationsFor(vm, [`Lookup matched ${entries.length} distinct rows; exactly one is required.`]));
  }
  const entry = entries[0];
  const ci = vm.columnIndex || {};
  const idxs = [];
  const addIdx = (i) => { if (Number.isInteger(i) && !idxs.includes(i)) idxs.push(i); };
  addIdx(ci.geography);
  addIdx(ci.period);
  if (isObj(ci.dimensions)) for (const k of Object.keys(ci.dimensions)) addIdx(ci.dimensions[k]);
  addIdx(ci.key);
  addIdx(ci.unit);
  addIdx(ci.measure);
  const columns = idxs.map((i) => {
    const c = vm.columns && vm.columns[i];
    let type = c && c.type ? c.type : 'string';
    if (i === ci.measure) type = numericOutputType(vm, Number.isInteger(entry.value));
    return { name: outName(c && c.name, i === ci.measure ? 'value' : 'column'), type };
  });
  const row = idxs.map((i) => (i === ci.measure ? entry.value : entry.row[i]));
  const params = {
    lookup: {
      geography: (vm.requested && vm.requested.geography) || [],
      period: vm.requested ? vm.requested.period : null,
      dimensions: (vm.requested && vm.requested.dimensions) || [],
      filters: vm.requested && isObj(vm.requested.filters) ? vm.requested.filters : {},
    },
  };
  const repro = makeRepro(plan, vm, 'lookup', params);
  const inputs = baseInputs(vm, entries);
  const calculation = {
    operation: 'lookup',
    params,
    inputs,
    ties: null,
    deduplication: prep.dedup,
    partial: false,
    reproducibleQuery: repro,
    unit: vm.unit || null,
    rankBasis: null,
    publishedTopN: vm.publishedTopN ?? null,
    combination: null,
  };
  const limitations = limitationsFor(vm);
  if (prep.dedup.applied) limitations.push(`Removed ${prep.dedup.groups.length} duplicate group(s) of identical rows; disclosed in calculation.deduplication.`);
  return {
    ok: true,
    outcome: 'answered',
    reasons: [],
    issues: [],
    answer: { columns, rows: [row], rowCount: 1, chart: null },
    calculation,
    reproducibleQuery: repro,
    value: entry.value,
    limitations: [...new Set(limitations)],
  };
}

function computeTotal(plan, vm) {
  if (vm.publishedTopN !== null && vm.publishedTopN !== undefined || vm.rankKind === 'published') {
    return nonAnswer('unsupported-by-available-data', ['published-list-not-totalable'], limitationsFor(vm, ['A published top-N list does not cover all items, so it cannot support a total.']));
  }
  if (vm.overlapping === true) {
    return nonAnswer('unsupported-by-available-data', ['overlapping-coverage'], limitationsFor(vm, ['Overlapping rows/coverage cannot be summed.']));
  }
  if (Number(vm.missingMeasureRows || 0) > 0) {
    return nonAnswer('unsupported-by-available-data', ['missing-measure-values'], limitationsFor(vm, ['Rows with missing measure values cannot be silently omitted from a total.']));
  }
  const prep = extractEntries(vm);
  if (prep.error) return nonAnswer(prep.outcome, [prep.error], limitationsFor(vm));
  if (prep.keyConflict) return nonAnswer('unsupported-by-available-data', ['conflicting-duplicate-rows'], limitationsFor(vm));
  if (prep.entries.length === 0) return nonAnswer('no-qualifying-rows', ['no-qualifying-rows'], limitationsFor(vm));
  const sum = prep.entries.reduce((acc, e) => acc + e.value, 0);
  const value = Number(sum.toFixed(12));
  const ci = vm.columnIndex || {};
  const valueName = outName(vm.measureColumn, 'value');
  const params = {
    total: {
      scope: {
        geography: (vm.requested && vm.requested.geography) || [],
        period: vm.requested ? vm.requested.period : null,
        dimensions: (vm.requested && vm.requested.dimensions) || [],
        filters: vm.requested && isObj(vm.requested.filters) ? vm.requested.filters : {},
      },
      requireComplete: true,
      nonOverlapping: true,
      rows: prep.entries.length,
    },
  };
  const repro = makeRepro(plan, vm, 'total', params);
  const calculation = {
    operation: 'total',
    params,
    inputs: baseInputs(vm, prep.entries),
    ties: null,
    deduplication: prep.dedup,
    partial: false,
    reproducibleQuery: repro,
    unit: vm.unit || null,
    rankBasis: null,
    publishedTopN: null,
    combination: null,
  };
  const limitations = limitationsFor(vm);
  if (prep.dedup.applied) limitations.push(`Removed ${prep.dedup.groups.length} duplicate group(s) of identical rows before summing; disclosed in calculation.deduplication.`);
  return {
    ok: true,
    outcome: 'answered',
    reasons: [],
    issues: [],
    answer: {
      columns: [{ name: valueName, type: numericOutputType(vm, Number.isInteger(value)) }],
      rows: [[value]],
      rowCount: 1,
      chart: null,
    },
    calculation,
    reproducibleQuery: repro,
    value,
    limitations: [...new Set(limitations)],
  };
}

function computeRank(plan, vm) {
  const slots = isObj(plan.slots) ? plan.slots : {};
  const rk = isObj(slots.rank) ? slots.rank : null;
  const n = rk ? Number(rk.n) : NaN;
  if (!rk || !Number.isInteger(n) || n < 1 || n > MAX_RANK) {
    return nonAnswer('unsupported-by-available-data', ['invalid-rank'], limitationsFor(vm, ['Rank request must specify an integer n between 1 and 100.']));
  }
  if (rk.ensureTies === false) {
    return nonAnswer('unsupported-by-available-data', ['ties-required'], limitationsFor(vm, ['Rankings must include all ties at the cutoff (ensureTies: true).']));
  }
  if (vm.publishedTopN !== null && vm.publishedTopN !== undefined && n > vm.publishedTopN) {
    return nonAnswer('unsupported-by-available-data', ['published-list-limit'], limitationsFor(vm, [`Rank ${n} exceeds the published top-${vm.publishedTopN} list.`]));
  }
  const ci = vm.columnIndex || {};
  if (!Number.isInteger(ci.key)) {
    return nonAnswer('unsupported-by-available-data', ['rank-column-missing'], limitationsFor(vm));
  }
  const prep = extractEntries(vm);
  if (prep.error) return nonAnswer(prep.outcome, [prep.error], limitationsFor(vm));
  if (prep.keyConflict) return nonAnswer('unsupported-by-available-data', ['conflicting-duplicate-rows'], limitationsFor(vm));
  const missingKey = prep.entries.filter((e) => e.key === null || s(e.key) === '');
  const entries = prep.entries.filter((e) => e.key !== null && s(e.key) !== '');
  const extraExclusions = [];
  if (missingKey.length > 0) {
    extraExclusions.push(`excluded ${missingKey.length} row(s) with an empty rank key (${vm.keyColumn})`);
  }
  if (entries.length === 0) return nonAnswer('no-qualifying-rows', ['no-qualifying-rows'], limitationsFor(vm, extraExclusions));

  const rankColIdx = Number.isInteger(ci.rank) ? ci.rank : null;
  const hasPublisherRanks = rankColIdx !== null &&
    vm.rankKind === 'published' &&
    entries.every((e) => Number.isFinite(parseNumeric(e.row[rankColIdx])));
  let ordered;
  let rankBasis;
  if (hasPublisherRanks) {
    ordered = [...entries].sort((a, b) => {
      const ra = parseNumeric(a.row[rankColIdx]);
      const rb = parseNumeric(b.row[rankColIdx]);
      if (ra !== rb) return ra - rb;
      if (b.value !== a.value) return b.value - a.value;
      return compareKeys(a.key, b.key);
    });
    rankBasis = 'publisher-stated';
  } else {
    ordered = [...entries].sort((a, b) => {
      if (b.value !== a.value) return b.value - a.value;
      return compareKeys(a.key, b.key);
    });
    rankBasis = 'computed-from-counts';
  }

  let computedRanks = new Map();
  if (rankBasis === 'computed-from-counts') {
    let prevValue = null;
    let prevRank = 0;
    ordered.forEach((e, i) => {
      const rank = i > 0 && e.value === prevValue ? prevRank : i + 1;
      computedRanks.set(e, rank);
      prevValue = e.value;
      prevRank = rank;
    });
  } else {
    // Keep publisher ranks for answer rows but still compute a numeric order for selection.
    let prevPR = null;
    let prevIdx = 0;
    ordered.forEach((e, i) => {
      const pr = parseNumeric(e.row[rankColIdx]);
      const idx = i > 0 && pr === prevPR ? prevIdx : i + 1;
      computedRanks.set(e, idx);
      prevPR = pr;
      prevIdx = idx;
    });
  }

  let selected;
  let cutoff;
  if (hasPublisherRanks) {
    const pCut = parseNumeric(ordered[Math.min(n, ordered.length) - 1].row[rankColIdx]);
    selected = ordered.filter((e) => parseNumeric(e.row[rankColIdx]) <= pCut);
    cutoff = selected.length ? selected[selected.length - 1].value : ordered[ordered.length - 1].value;
    // If count ties extend beyond the publisher rank cutoff value, include all ties at that count too.
    const countCut = Math.min(...selected.map((e) => e.value));
    selected = ordered.filter((e) => parseNumeric(e.row[rankColIdx]) <= pCut || e.value >= countCut);
  } else {
    if (ordered.length <= n) {
      selected = ordered;
      cutoff = ordered[ordered.length - 1].value;
    } else {
      cutoff = ordered[n - 1].value;
      selected = ordered.filter((e) => e.value >= cutoff);
    }
  }
  const exceedsRequestedN = selected.length > n;
  const ties = { cutoff, exceedsRequestedN, rows: selected.length };

  const valueName = outName(vm.measureColumn, 'value');
  const requestedMeasures = (vm.requested && vm.requested.measure) || [];
  const isNameCount = requestedMeasures.some((m) => normKey(m) === 'name-count') || normKey(vm.requested && vm.requested.measureRaw && vm.requested.measureRaw[0]) === 'name-count';
  const keyName = isNameCount ? 'name' : outName(vm.keyColumn, 'item');
  const allIntegers = selected.every((e) => Number.isInteger(e.value));
  const columns = [
    { name: 'rank', type: 'integer' },
    { name: keyName, type: 'string' },
    { name: valueName, type: numericOutputType(vm, allIntegers) },
  ];
  const rows = selected.map((e) => {
    const rank = rankBasis === 'publisher-stated' ? parseNumeric(e.row[rankColIdx]) : computedRanks.get(e);
    return [rank, e.key, e.value];
  });
  const params = {
    n,
    ensureTies: true,
    order: 'desc',
    tieBreak: 'key-asc',
    rankBasis,
    publishedTopN: vm.publishedTopN ?? null,
  };
  const reproParams = {
    n,
    ensureTies: true,
    order: 'desc',
    tieBreak: 'key-asc',
    rankBasis,
  };
  const repro = makeRepro(plan, vm, 'rank_top_n', reproParams);
  const inputs = baseInputs(vm, entries, extraExclusions);
  const calculation = {
    operation: 'rank_top_n',
    params,
    inputs,
    ties,
    deduplication: prep.dedup,
    partial: false,
    reproducibleQuery: repro,
    unit: vm.unit || null,
    rankBasis,
    publishedTopN: vm.publishedTopN ?? null,
    combination: null,
  };
  const limitations = limitationsFor(vm, extraExclusions);
  if (hasPublisherRanks) {
    limitations.push(`Ranks are publisher-stated from column ${vm.rankColumn}; cutoff count is ${cutoff}.`);
  } else {
    limitations.push(`Ranks are computed from ${vm.measureColumn} counts using competition ranking; ties share a rank.`);
  }
  if (exceedsRequestedN) {
    limitations.push(`Top ${n} requested; ${selected.length} rows are included because all rows tied at the cutoff count ${cutoff} are included.`);
  }
  if (ordered.length < n) {
    limitations.push(`Only ${ordered.length} qualifying row(s) available; ${n} requested.`);
  }
  if (vm.publishedTopN !== null && vm.publishedTopN !== undefined && vm.rankKind === 'published') {
    limitations.push(`Unlisted items are not listed, not zero; ranks beyond the published top-${vm.publishedTopN} list cannot be produced.`);
  }
  if (prep.dedup.applied) {
    limitations.push(`Removed ${prep.dedup.groups.length} duplicate group(s) of identical rows; disclosed in calculation.deduplication.`);
  }
  return {
    ok: true,
    outcome: 'answered',
    reasons: [],
    issues: [],
    answer: { columns, rows, rowCount: rows.length, chart: null },
    calculation,
    reproducibleQuery: repro,
    value: null,
    limitations: [...new Set(limitations.filter(Boolean))],
  };
}

function compareKeys(a, b) {
  const al = s(a).toLowerCase();
  const bl = s(b).toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  const ar = s(a);
  const br = s(b);
  if (ar < br) return -1;
  if (ar > br) return 1;
  return 0;
}

function calculateSingle(plan, validated) {
  const norm = normalizeValidated(validated);
  if (!norm.ok) {
    return nonAnswer(
      norm.outcome || 'unsupported-by-available-data',
      norm.reasons || [norm.error || 'validation-failed'],
      limitationsFor(norm.vm),
      norm.issues,
    );
  }
  const vm = norm.vm;
  const operation = s(plan && plan.operation).toLowerCase();
  if (operation === 'lookup') return computeLookup(plan, vm);
  if (operation === 'rank') return computeRank(plan, vm);
  if (operation === 'total') return computeTotal(plan, vm);
  if (operation === 'discover') {
    return nonAnswer('unsupported-by-available-data', ['discover-has-no-measure'], limitationsFor(vm, ['Discovery-only matches do not produce figures.']));
  }
  return nonAnswer('unsupported-by-available-data', ['unsupported-operation'], limitationsFor(vm));
}

function measureCompatible(a, b) {
  const ma = (a.requested && a.requested.measure || []).join(',');
  const mb = (b.requested && b.requested.measure || []).join(',');
  if (ma !== mb) return false;
  if (normKey(a.unit) !== normKey(b.unit)) return false;
  if (normKey(a.rowMeaning) !== normKey(b.rowMeaning)) return false;
  return true;
}

function calculateMulti(plan, validatedList) {
  if (!Array.isArray(validatedList) || validatedList.length === 0) {
    return nonAnswer('unsupported-by-available-data', ['no-sources-to-combine']);
  }
  const normed = validatedList.map((v) => normalizeValidated(v));
  const bad = normed.find((n) => !n.ok);
  if (bad) {
    return nonAnswer(bad.outcome || 'unsupported-by-available-data', bad.reasons || [bad.error || 'validation-failed'], limitationsFor(bad.vm), bad.issues);
  }
  if (normed.length === 1) return calculateSingle(plan, validatedList[0]);
  const vms = normed.map((n) => n.vm);
  const operation = s(plan && plan.operation).toLowerCase();
  if (operation === 'discover') {
    return nonAnswer('unsupported-by-available-data', ['discover-has-no-measure']);
  }
  if (!['rank', 'total'].includes(operation)) {
    return nonAnswer('unsupported-by-available-data', ['multi-source-operation-unsupported'], ['Multi-source lookup is ambiguous; select one source.'], []);
  }
  for (const vm of vms) {
    if (!measureCompatible(vms[0], vm)) {
      return nonAnswer('unsupported-by-available-data', ['incompatible-combination'], ['Cannot combine sources with different measure, unit, or row meaning.']);
    }
    if (vm.publishedTopN !== null && vm.publishedTopN !== undefined || vm.rankKind === 'published') {
      return nonAnswer('unsupported-by-available-data', ['published-list-not-combinable'], ['A published top-N list is incomplete coverage and cannot be combined.']);
    }
    if (vm.overlapping === true) {
      return nonAnswer('unsupported-by-available-data', ['overlapping-coverage'], ['Cannot combine overlapping source coverage.']);
    }
    if (!Array.isArray(vm.coverageKeys) || vm.coverageKeys.length === 0) {
      return nonAnswer('unsupported-by-available-data', ['combination-coverage-unproven'], ['Each combined source must declare coverage.keys proving complete, non-overlapping coverage.']);
    }
  }
  const seenKeys = new Map();
  for (const vm of vms) {
    for (const k of vm.coverageKeys) {
      if (seenKeys.has(k)) {
        return nonAnswer('unsupported-by-available-data', ['overlapping-coverage'], [`Coverage key ${k} is present in more than one source; overlapping rows cannot be combined.`]);
      }
      seenKeys.set(k, vm.resource ? vm.resource.distributionKey : 'source');
    }
  }
  const prepared = [];
  for (const vm of vms) {
    const prep = extractEntries(vm);
    if (prep.error) return nonAnswer(prep.outcome, [prep.error], limitationsFor(vm));
    if (prep.keyConflict) return nonAnswer('unsupported-by-available-data', ['conflicting-duplicate-rows'], limitationsFor(vm));
    prepared.push({ vm, prep });
  }
  const combination = {
    disclosed: true,
    coverageKeysDisjoint: true,
    compatible: {
      measure: vms[0].requested ? vms[0].requested.measure : [],
      unit: vms[0].unit,
      rowMeaning: vms[0].rowMeaning,
    },
    sources: vms.map((vm, i) => ({
      distributionKey: vm.resource ? vm.resource.distributionKey : '',
      recordKey: vm.resource ? vm.resource.recordKey : '',
      url: vm.resource ? vm.resource.url : '',
      publisher: vm.resource ? vm.resource.publisher : '',
      dataset: vm.resource ? vm.resource.dataset : '',
      coverageKeys: vm.coverageKeys,
      rowCount: prepared[i].prep.entries.length,
      licence: vm.licence || null,
      reproducibleQuery: null, // filled below per source
    })),
  };
  const sourceRepros = vms.map((vm, i) => {
    const params = { source: vm.resource ? vm.resource.distributionKey : `source-${i}` };
    const rq = makeRepro(plan, vm, operation === 'rank' ? 'rank_top_n' : 'total', params, { combination: { sourceIndex: i, coverageKeys: vm.coverageKeys } });
    combination.sources[i].reproducibleQuery = rq;
    return rq;
  });

  if (operation === 'total') {
    for (const { vm } of prepared) {
      if (Number(vm.missingMeasureRows || 0) > 0) {
        return nonAnswer('unsupported-by-available-data', ['missing-measure-values'], ['Rows with missing measure values cannot be omitted from a combined total.']);
      }
    }
    const total = prepared.reduce((acc, { prep }) => acc + prep.entries.reduce((a, e) => a + e.value, 0), 0);
    const value = Number(total.toFixed(12));
    const groups = prepared.flatMap(({ vm, prep }) => prep.dedup.groups);
    const dedup = { groups, applied: groups.length > 0 };
    const params = {
      total: {
        combine: 'sum',
        sources: vms.length,
        requireComplete: true,
        nonOverlapping: true,
        coverageKeys: vms.flatMap((v) => v.coverageKeys),
      },
    };
    const resource = { sources: combination.sources.map((x) => ({ distributionKey: x.distributionKey, recordKey: x.recordKey, url: x.url, coverageKeys: x.coverageKeys })) };
    const repro = makeRepro(plan, vms[0], 'total', params, { resource, combination });
    const valueName = outName(vms[0].measureColumn, 'value');
    const inputs = {
      columns: [vms[0].measureColumn],
      filters: {
        geography: (vms[0].requested && vms[0].requested.geography) || [],
        period: vms[0].requested ? vms[0].requested.period : null,
        filters: vms[0].requested && isObj(vms[0].requested.filters) ? vms[0].requested.filters : {},
      },
      exclusions: [...new Set(vms.flatMap((v) => arr(v.exclusions)))],
      perSource: combination.sources.map((src, i) => ({ distributionKey: src.distributionKey, rowCount: prepared[i].prep.entries.length, reproducibleQuery: sourceRepros[i] })),
      rowCount: prepared.reduce((a, p) => a + p.prep.entries.length, 0),
    };
    const calculation = {
      operation: 'total',
      params,
      inputs,
      ties: null,
      deduplication: dedup,
      partial: false,
      reproducibleQuery: repro,
      unit: vms[0].unit || null,
      rankBasis: null,
      publishedTopN: null,
      combination,
    };
    const limitations = [
      ...new Set([
        ...vms.flatMap((v) => limitationsFor(v)),
        `Combined total across ${vms.length} sources with compatible measures and disjoint coverage keys; per-source evidence is required.`,
      ]),
    ];
    return {
      ok: true,
      outcome: 'answered',
      reasons: [],
      issues: [],
      answer: {
        columns: [{ name: valueName, type: numericOutputType(vms[0], Number.isInteger(value)) }],
        rows: [[value]],
        rowCount: 1,
        chart: null,
      },
      calculation,
      reproducibleQuery: repro,
      value,
      limitations,
    };
  }

  // Multi-source rank
  const rk = isObj(plan.slots) && isObj(plan.slots.rank) ? plan.slots.rank : null;
  const n = rk ? Number(rk.n) : NaN;
  if (!rk || !Number.isInteger(n) || n < 1 || n > MAX_RANK) {
    return nonAnswer('unsupported-by-available-data', ['invalid-rank'], ['Rank request must specify an integer n between 1 and 100.']);
  }
  if (rk.ensureTies === false) {
    return nonAnswer('unsupported-by-available-data', ['ties-required'], ['Rankings must include all ties at the cutoff (ensureTies: true).']);
  }
  const combined = [];
  for (const { vm, prep } of prepared) {
    for (const e of prep.entries) {
      if (e.key === null || s(e.key) === '') continue;
      combined.push({ ...e, sourceKey: vm.resource ? vm.resource.distributionKey || vm.resource.recordKey : '' });
    }
  }
  if (combined.length === 0) return nonAnswer('no-qualifying-rows', ['no-qualifying-rows']);
  const keyMap = new Map();
  for (const e of combined) {
    const kn = s(e.key).toLowerCase();
    if (!keyMap.has(kn)) keyMap.set(kn, new Set());
    keyMap.get(kn).add(e.value);
  }
  if ([...keyMap.values()].some((set) => set.size > 1)) {
    return nonAnswer('unsupported-by-available-data', ['conflicting-duplicate-rows'], ['The same ranked item has conflicting values across sources.']);
  }
  const uniq = [];
  const seen = new Set();
  for (const e of combined) {
    const tuple = `${s(e.key).toLowerCase()}\u0000${e.value}`;
    if (seen.has(tuple)) continue;
    seen.add(tuple);
    uniq.push(e);
  }
  uniq.sort((a, b) => {
    if (b.value !== a.value) return b.value - a.value;
    return compareKeys(a.key, b.key);
  });
  let prevValue = null;
  let prevRank = 0;
  const ranked = uniq.map((e, i) => {
    const rank = i > 0 && e.value === prevValue ? prevRank : i + 1;
    prevValue = e.value; prevRank = rank;
    return { ...e, rank };
  });
  let selected;
  let cutoff;
  if (ranked.length <= n) {
    selected = ranked;
    cutoff = ranked[ranked.length - 1].value;
  } else {
    cutoff = ranked[n - 1].value;
    selected = ranked.filter((e) => e.value >= cutoff);
  }
  const exceedsRequestedN = selected.length > n;
  const ties = { cutoff, exceedsRequestedN, rows: selected.length };
  const valueName = outName(vms[0].measureColumn, 'value');
  const requestedMeasures = (vms[0].requested && vms[0].requested.measure) || [];
  const isNameCount = requestedMeasures.some((m) => normKey(m) === 'name-count');
  const keyName = isNameCount ? 'name' : outName(vms[0].keyColumn, 'item');
  const columns = [
    { name: 'rank', type: 'integer' },
    { name: keyName, type: 'string' },
    { name: valueName, type: numericOutputType(vms[0], selected.every((e) => Number.isInteger(e.value))) },
    { name: 'source', type: 'string' },
  ];
  const rows = selected.map((e) => [e.rank, e.key, e.value, e.sourceKey]);
  const params = { n, ensureTies: true, order: 'desc', tieBreak: 'key-asc', rankBasis: 'computed-from-counts', combine: 'union' };
  const resource = { sources: combination.sources.map((x) => ({ distributionKey: x.distributionKey, recordKey: x.recordKey, url: x.url, coverageKeys: x.coverageKeys })) };
  const repro = makeRepro(plan, vms[0], 'rank_top_n', params, { resource, combination });
  const groups = prepared.flatMap(({ prep }) => prep.dedup.groups);
  const calculation = {
    operation: 'rank_top_n',
    params,
    inputs: {
      columns: [vms[0].keyColumn, vms[0].measureColumn],
      filters: {
        geography: (vms[0].requested && vms[0].requested.geography) || [],
        period: vms[0].requested ? vms[0].requested.period : null,
        filters: vms[0].requested && isObj(vms[0].requested.filters) ? vms[0].requested.filters : {},
      },
      exclusions: [...new Set(vms.flatMap((v) => arr(v.exclusions)))],
      perSource: combination.sources.map((src, i) => ({ distributionKey: src.distributionKey, rowCount: prepared[i].prep.entries.length, reproducibleQuery: sourceRepros[i] })),
      rowCount: combined.length,
    },
    ties,
    deduplication: { groups, applied: groups.length > 0 },
    partial: false,
    reproducibleQuery: repro,
    unit: vms[0].unit || null,
    rankBasis: 'computed-from-counts',
    publishedTopN: null,
    combination,
  };
  const limitations = [
    ...new Set([
      ...vms.flatMap((v) => limitationsFor(v)),
      `Combined ranking across ${vms.length} sources with compatible measures and disjoint coverage keys; the source column and calculation.combination disclose each source.`,
      ...(exceedsRequestedN ? [`Top ${n} requested; ${selected.length} rows include all items tied at the cutoff count ${cutoff}.`] : []),
    ]),
  ];
  return {
    ok: true,
    outcome: 'answered',
    reasons: [],
    issues: [],
    answer: { columns, rows, rowCount: rows.length, chart: null },
    calculation,
    reproducibleQuery: repro,
    value: null,
    limitations,
  };
}

export function calculate(plan, validated) {
  if (Array.isArray(validated)) return calculateMulti(plan, validated);
  return calculateSingle(plan, validated);
}
