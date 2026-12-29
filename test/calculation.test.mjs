import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, VALIDATION_VERSION, CHECK_KEYS } from '../src/questions/validate.js';
import { calculate, CALCULATION_VERSION } from '../src/questions/calculate.js';

// ---------------------------------------------------------------------------
// Fixtures (synthetic; no real record IDs are hardcoded in runtime modules)
// ---------------------------------------------------------------------------

const NS_COLS = [
  { name: 'YEAR', type: 'integer' },
  { name: 'SEX', type: 'string' },
  { name: 'FIRST NAME', type: 'string' },
  { name: 'COUNT', type: 'integer' },
];

const NS_2024_ROWS = [
  [2024, 'F', 'Charlotte', 35],
  [2024, 'F', 'Amelia', 31],
  [2024, 'F', 'Isla', 29],
  [2024, 'F', 'Olivia', 29],
  [2024, 'F', 'Ivy', 27],
  [2024, 'M', 'Oliver', 41],     // excluded by sex dimension
  [2023, 'F', 'Charlotte', 30],  // excluded by year period
];

const NS_LICENCE = {
  status: 'confirmed-open',
  normalizedId: 'ns-oglns',
  url: 'https://support.novascotia.ca/services/open-data-portal-licence',
  commercial: true,
  shareAlike: false,
  evidenceUrl: 'https://support.novascotia.ca/services/open-data-portal-licence',
  credit: 'Contains information licensed under the Open Government Licence – Nova Scotia',
};

function nsSource(overrides = {}) {
  return {
    distribution: {
      key: 'test:socrata-names-view',
      url: 'https://data.novascotia.ca/api/v3/views/testview/export.csv?accessType=DOWNLOAD',
      title: 'Nova Scotia baby names',
      format: 'CSV',
      mediaType: 'text/csv',
    },
    dataset: {
      key: 'test:open-canada-record',
      title: 'Nova Scotia baby names',
      publisher: 'Nova Scotia Open Data',
    },
    licenceClaim: { ...NS_LICENCE },
    geography: 'geography:ca-ns',
    unit: 'unit:count',
    measure: 'measure:name-count',
    rowMeaning: 'rowMeaning:name-rank',
    period: { kind: 'year', year: 2024 },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'] },
    ...overrides,
  };
}

function nsPlan(overrides = {}) {
  const slots = {
    measure: ['measure:name-count'],
    dimensions: ['dimension:sex-girls'],
    geography: ['geography:ca-ns'],
    period: { kind: 'year', year: 2024 },
    population: [],
    unit: ['unit:count'],
    rowMeaning: ['rowMeaning:name-rank'],
    rank: { n: 5, ensureTies: true },
    filters: {},
    ...(overrides.slots || {}),
  };
  return {
    operation: 'rank',
    parseVersion: 'en-1',
    slots,
    interpretation: 'RAW-QUESTION-TEXT-MUST-NOT-LEAK',
    unresolved: [],
    changes: [],
    ...overrides,
    ...(overrides.slots ? { slots } : {}),
  };
}

function nsTable(overrides = {}) {
  return {
    columns: NS_COLS,
    rows: NS_2024_ROWS,
    truncated: false,
    complete: true,
    truncationReasons: [],
    lateJsonKeys: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    coercion: { ruleVersion: 'coercion-1', appliedRows: 0, rejectedRows: 0, markers: {}, lossy: false },
    retrievedAt: '2026-12-28T19:00:00Z',
    ...overrides,
  };
}

test('planner from/to time bounds exclude out-of-range observations', () => {
  const plan=nsPlan({ slots:{period:{kind:'range',from:2024,to:2024}} });
  const checked=validate(plan,nsTable(),nsSource());
  assert.equal(checked.ok,true,JSON.stringify(checked.reasons));
  assert.deepEqual(calculate(plan,checked.validated).answer.rows.map(r=>r[2]),[35,31,29,29,27]);
});

function eurostatTable(overrides = {}) {
  return {
    columns: [
      { name: 'geo', type: 'string' },
      { name: 'geo_name', type: 'string' },
      { name: 'year', type: 'integer' },
      { name: 'value', type: 'number' },
    ],
    rows: [
      ['DE', 'Germany', 2022, 84300000],
      ['DE', 'Germany', 2023, 84358844],
      ['FR', 'France', 2023, 68000000],
    ],
    truncated: false,
    complete: true,
    truncationReasons: [],
    lateJsonKeys: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    coercion: { ruleVersion: 'coercion-1', appliedRows: 0, rejectedRows: 0, markers: {}, lossy: false },
    ...overrides,
  };
}

function eurostatPlan(overrides = {}) {
  const slots = {
    measure: ['measure:population'],
    dimensions: [],
    geography: ['geography:de'],
    period: { kind: 'date', date: '2023-01-01' },
    population: [],
    unit: ['unit:persons'],
    rowMeaning: ['rowMeaning:population-count'],
    rank: null,
    filters: {},
    ...(overrides.slots || {}),
  };
  return {
    operation: 'lookup',
    parseVersion: 'en-1',
    slots,
    interpretation: 'RAW-QUESTION-TEXT-MUST-NOT-LEAK',
    unresolved: [],
    changes: [],
    ...overrides,
    ...(overrides.slots ? { slots } : {}),
  };
}

function eurostatSource(overrides = {}) {
  return {
    distribution: {
      key: 'test:eurostat-demo-gind',
      url: 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/demo_gind?format=JSON&indic_de=JAN&geo=DE',
      title: 'Population on 1 January',
    },
    dataset: { key: 'test:demo-gind', title: 'Population on 1 January', publisher: 'Eurostat' },
    licenceClaim: {
      status: 'confirmed-open',
      normalizedId: 'CC-BY-4.0',
      url: 'https://creativecommons.org/licenses/by/4.0/',
      commercial: true,
      shareAlike: false,
      evidenceUrl: 'https://ec.europa.eu/eurostat/web/main/help/copyright-notice',
      credit: 'Eurostat, Population on 1 January, CC BY 4.0',
    },
    geography: 'geography:de',
    unit: 'unit:persons',
    measure: 'measure:population',
    rowMeaning: 'rowMeaning:population-count',
    period: { kind: 'date', date: '2023-01-01', label: 'Population on 1 January' },
    coverage: { complete: true, years: [1960, 2025], geographies: ['geography:de'] },
    ...overrides,
  };
}

function californiaTable(overrides = {}) {
  return {
    columns: [
      { name: 'YEAR', type: 'integer' },
      { name: 'SEX', type: 'string' },
      { name: 'FIRST NAME', type: 'string' },
      { name: 'COUNT', type: 'integer' },
    ],
    rows: [
      [2023, 'F', 'Olivia', 2700],
      [2023, 'F', 'Emma', 2500],
      [2023, 'F', 'Charlotte', 2300],
      [2023, 'F', 'Amelia', 2100],
      [2023, 'F', 'Sophia', 1900],
      [2023, 'M', 'Noah', 2900],
    ],
    truncated: false,
    complete: true,
    truncationReasons: [],
    lateJsonKeys: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    coercion: { ruleVersion: 'coercion-1', appliedRows: 0, rejectedRows: 0, markers: {}, lossy: false },
    ...overrides,
  };
}

function californiaPlan(overrides = {}) {
  const slots = {
    measure: ['measure:name-count'],
    dimensions: ['dimension:sex-girls'],
    geography: ['geography:us-ca'],
    period: { kind: 'year', year: 2023 },
    population: [],
    unit: ['unit:count'],
    rowMeaning: ['rowMeaning:name-rank'],
    rank: { n: 5, ensureTies: true },
    filters: {},
    ...(overrides.slots || {}),
  };
  return {
    operation: 'rank',
    parseVersion: 'en-1',
    slots,
    interpretation: '',
    unresolved: [],
    changes: [],
    ...overrides,
    ...(overrides.slots ? { slots } : {}),
  };
}

function californiaSource(overrides = {}) {
  return {
    distribution: {
      key: 'test:chhs-baby-names',
      url: 'https://data.chhs.ca.gov/api/3/action/resource/test',
      title: 'California baby names',
    },
    dataset: {
      key: 'test:chhs-dataset',
      title: 'California baby names',
      publisher: 'California Health and Human Services',
    },
    licenceClaim: {
      status: 'confirmed-open',
      normalizedId: 'test-open',
      url: 'https://example.test/licence',
      commercial: true,
      shareAlike: false,
      evidenceUrl: 'https://example.test/licence',
      credit: 'Test publisher credit',
    },
    geography: 'geography:us-ca',
    unit: 'unit:count',
    measure: 'measure:name-count',
    rowMeaning: 'rowMeaning:name-rank',
    period: { kind: 'year', year: 2023 },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:us-ca'] },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Nova Scotia 2024: validation, gender/year scoping, ranking, evidence
// ---------------------------------------------------------------------------

test('Nova Scotia 2024 validate produces all checks and calculate ranks with ties', () => {
  const plan = nsPlan();
  const source = nsSource({
    // A record/catalog licence must never replace the distribution licence.
    dataset: {
      key: 'test:open-canada-record',
      title: 'Nova Scotia baby names',
      publisher: 'Nova Scotia Open Data',
      licenceClaim: {
        status: 'confirmed-open',
        normalizedId: 'OGL-Canada-2.0',
        url: 'https://open.canada.ca/en/open-government-licence-canada',
        commercial: true,
        shareAlike: false,
        evidenceUrl: 'https://open.canada.ca/en/open-government-licence-canada',
        credit: 'Federal catalogue credit must not be used',
      },
    },
  });
  const v = validate(plan, nsTable(), source);
  assert.equal(v.ok, true);
  assert.equal(v.queryable, true);
  assert.equal(v.outcome, null);
  assert.deepEqual(v.checks, Object.fromEntries(CHECK_KEYS.map((k) => [k, true])));
  assert.equal(Object.keys(v.checks).length, 11);
  const vm = v.validated;
  assert.equal(vm.measureColumn, 'COUNT');
  assert.equal(vm.periodColumn, 'YEAR');
  assert.equal(vm.geographyColumn, null);
  assert.deepEqual(vm.dimensions, ['SEX']);
  assert.equal(vm.keyColumn, 'FIRST NAME');
  assert.equal(vm.unit, 'unit:count');
  assert.equal(vm.rowMeaning, 'rowMeaning:name-rank');
  assert.equal(vm.rowCount, 5);
  assert.equal(vm.sourceRowCount, 7);
  assert.ok(vm.exclusions.some((e) => e.includes('sex') && e.includes('=M')));
  assert.ok(vm.exclusions.some((e) => /period\s+YEAR=2023/i.test(e)));
  assert.ok(vm.id.includes('test:socrata-names-view'));
  assert.ok(vm.id.includes(VALIDATION_VERSION));
  assert.equal(vm.retrievedAt, '2026-12-28T19:00:00Z');
  // Provincial licence/credit, not the federal catalog claim.
  assert.equal(vm.licence.id, 'ns-oglns');
  assert.match(vm.licence.credit, /Open Government Licence – Nova Scotia/);
  assert.ok(!vm.licence.credit.includes('Federal catalogue'));

  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.outcome, 'answered');
  assert.deepEqual(r.answer.columns, [
    { name: 'rank', type: 'integer' },
    { name: 'name', type: 'string' },
    { name: 'count', type: 'integer' },
  ]);
  assert.deepEqual(r.answer.rows, [
    [1, 'Charlotte', 35],
    [2, 'Amelia', 31],
    [3, 'Isla', 29],
    [3, 'Olivia', 29],
    [5, 'Ivy', 27],
  ]);
  assert.equal(r.answer.rowCount, 5);
  assert.equal(r.answer.chart, null);
  assert.deepEqual(r.calculation.ties, { cutoff: 27, exceedsRequestedN: false, rows: 5 });
  assert.equal(r.calculation.operation, 'rank_top_n');
  assert.equal(r.calculation.partial, false);
  assert.deepEqual(r.calculation.deduplication, { groups: [], applied: false });
  assert.equal(r.calculation.reproducibleQuery, r.reproducibleQuery);
  const rq = r.reproducibleQuery;
  assert.equal(rq.parserVersion, 'en-1');
  assert.equal(rq.validationVersion, VALIDATION_VERSION);
  assert.equal(rq.calculationVersion, CALCULATION_VERSION);
  assert.equal(rq.operation, 'rank_top_n');
  assert.equal(rq.resource.url, source.distribution.url);
  assert.equal(rq.columns.measure, 'COUNT');
  assert.equal(rq.params.n, 5);
  assert.equal(rq.params.ensureTies, true);
  assert.ok(rq.filters.requested.period.year === 2024);
  assert.ok(rq.filters.applied.exclusions.length >= 2);
  // Raw question/interpretation text must never leak into calculation output.
  assert.ok(!JSON.stringify(r).includes('RAW-QUESTION-TEXT-MUST-NOT-LEAK'));
});

test('Nova Scotia 2025 cutoff tie includes every tied name and explains row count', () => {
  const rows2025 = [
    [2025, 'F', 'Charlotte', 40],
    [2025, 'F', 'Amelia', 35],
    [2025, 'F', 'Isla', 30],
    [2025, 'F', 'Olivia', 25],
    [2025, 'F', 'Ivy', 20],
    [2025, 'F', 'Zoe', 20],
    [2025, 'M', 'Oliver', 45],
  ];
  const plan = nsPlan({ slots: { period: { kind: 'year', year: 2025 } } });
  const source = nsSource({
    period: { kind: 'year', year: 2025 },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'] },
  });
  const v = validate(plan, nsTable({ rows: rows2025 }), source);
  assert.equal(v.ok, true);
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.answer.rowCount, 6);
  assert.deepEqual(r.answer.rows, [
    [1, 'Charlotte', 40],
    [2, 'Amelia', 35],
    [3, 'Isla', 30],
    [4, 'Olivia', 25],
    [5, 'Ivy', 20],
    [5, 'Zoe', 20],
  ]);
  assert.deepEqual(r.calculation.ties, { cutoff: 20, exceedsRequestedN: true, rows: 6 });
  assert.ok(r.limitations.some((l) => /Top 5 requested; 6 rows/.test(l)));
  assert.ok(r.limitations.some((l) => l.includes('cutoff count 20')));
});

test('rank returns every cutoff-tied row beyond 300 without silent clipping', () => {
  const rows = [];
  for (let i = 0; i < 320; i++) {
    rows.push([2024, 'F', `Name${String(i).padStart(3, '0')}`, 5]);
  }
  const plan = nsPlan({ slots: { rank: { n: 100, ensureTies: true } } });
  const v = validate(plan, nsTable({ rows }), nsSource());
  assert.equal(v.ok, true);
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.answer.rowCount, 320);
  assert.equal(r.answer.rows.length, 320);
  assert.ok(r.answer.rows.every((row) => row[0] === 1 && row[2] === 5));
  assert.deepEqual(r.calculation.ties, { cutoff: 5, exceedsRequestedN: true, rows: 320 });
});

// ---------------------------------------------------------------------------
// Eurostat / Germany population on 1 January 2023
// ---------------------------------------------------------------------------

test('Eurostat Jan 1 2023 lookup validates geo/year/value and returns one value', () => {
  const plan = eurostatPlan();
  const v = validate(plan, eurostatTable(), eurostatSource());
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  assert.deepEqual(v.checks, Object.fromEntries(CHECK_KEYS.map((k) => [k, true])));
  const vm = v.validated;
  assert.equal(vm.measureColumn, 'value');
  assert.equal(vm.geographyColumn, 'geo');
  assert.equal(vm.periodColumn, 'year');
  assert.equal(vm.unit, 'unit:persons');
  assert.equal(vm.rowCount, 1);
  assert.ok(vm.exclusions.some((e) => /period\s+year=2022/i.test(e)));
  assert.ok(vm.exclusions.some((e) => /geography\s+geo=FR/i.test(e)));

  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.outcome, 'answered');
  assert.deepEqual(r.answer.columns, [
    { name: 'geo', type: 'string' },
    { name: 'year', type: 'integer' },
    { name: 'value', type: 'number' },
  ]);
  assert.deepEqual(r.answer.rows, [['DE', 2023, 84358844]]);
  assert.equal(r.value, 84358844);
  assert.equal(r.calculation.operation, 'lookup');
  assert.equal(r.calculation.ties, null);
  assert.equal(r.reproducibleQuery.scope.period.date, '2023-01-01');
  assert.equal(r.reproducibleQuery.resource.distributionKey, 'test:eurostat-demo-gind');
});

test('point-in-time date request without Jan 1 reference date is unsupported', () => {
  const v = validate(eurostatPlan(), eurostatTable(), eurostatSource({
    period: { kind: 'year' },
  }));
  assert.equal(v.ok, false);
  assert.equal(v.outcome, 'unsupported-by-available-data');
  assert.equal(v.checks.period, false);
  assert.ok(v.reasons.includes('period-reference-date-mismatch') || v.reasons.includes('period-reference-date-missing'));
  const r = calculate(eurostatPlan(), v);
  assert.equal(r.ok, false);
  assert.equal(r.answer, null);
  assert.equal(r.calculation, null);
});

// ---------------------------------------------------------------------------
// California unknown licence / valid fixture licence (generic, no region branch)
// ---------------------------------------------------------------------------

test('California fixture with unknown/general licence is refused before any figure', () => {
  const plan = californiaPlan();
  const source = californiaSource({
    licenceClaim: {
      status: 'unknown',
      normalizedId: '',
      url: 'https://data.chhs.ca.gov/terms',
      commercial: null,
      shareAlike: null,
      evidenceUrl: '',
      credit: 'General terms only',
    },
  });
  const v = validate(plan, californiaTable(), source);
  assert.equal(v.ok, false);
  assert.equal(v.queryable, false);
  assert.equal(v.outcome, 'ineligible-licence');
  assert.equal(v.checks.licence, false);
  assert.equal(v.validated, null);
  const r = calculate(plan, v);
  assert.equal(r.ok, false);
  assert.equal(r.outcome, 'ineligible-licence');
  assert.equal(r.answer, null);
  assert.equal(r.calculation, null);
  assert.equal(r.value, null);
});

test('catalog/dataset licence alone is insufficient without a distribution licence claim', () => {
  const plan = californiaPlan();
  const source = californiaSource();
  delete source.licenceClaim;
  source.dataset.licenceClaim = { ...NS_LICENCE };
  const v = validate(plan, californiaTable(), source);
  assert.equal(v.ok, false);
  assert.equal(v.outcome, 'ineligible-licence');
  assert.ok(v.reasons.includes('licence-missing'));
});

test('qualified California fixture with valid licence answers generically', () => {
  const plan = californiaPlan();
  const v = validate(plan, californiaTable(), californiaSource());
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.deepEqual(r.answer.rows, [
    [1, 'Olivia', 2700],
    [2, 'Emma', 2500],
    [3, 'Charlotte', 2300],
    [4, 'Amelia', 2100],
    [5, 'Sophia', 1900],
  ]);
  assert.deepEqual(r.calculation.ties, { cutoff: 1900, exceedsRequestedN: false, rows: 5 });
});

// ---------------------------------------------------------------------------
// Completeness, parser silent-data-loss, caps and coercion
// ---------------------------------------------------------------------------

const lossCases = [
  { name: 'truncated row cap', table: { truncated: true, complete: false, truncationReasons: ['row-cap'] }, reason: 'truncated', outcome: 'partial' },
  { name: 'complete flag false', table: { complete: false }, reason: 'table-incomplete', outcome: 'partial' },
  { name: 'late JSON keys', table: { lateJsonKeys: ['LATE_COLUMN'] }, reason: 'late-json-keys', outcome: 'unsupported-by-available-data' },
  { name: 'keys discovered after data', table: { keysDiscoveredAfterData: true }, reason: 'keys-discovered-after-data', outcome: 'unsupported-by-available-data' },
  { name: 'ragged arrays', table: { rows: [[2024, 'F', 'Charlotte', 35, 'extra'], [2024, 'F', 'Amelia', 31]] }, reason: 'ragged-arrays', outcome: 'partial' },
  { name: 'column cap / dropped columns', table: { columnsDropped: 2, truncationReasons: ['column-cap'] }, reason: 'column-cap', outcome: 'unsupported-by-available-data' },
  { name: 'object key cap', table: { truncationReasons: ['object-key-cap'] }, reason: 'object-key-cap', outcome: 'unsupported-by-available-data' },
  { name: 'array cap', table: { arrayCapHits: 1, truncated: true }, reason: 'array-cap', outcome: 'partial' },
  { name: 'byte cap', table: { truncated: true, bytes: 999999999, truncationReasons: ['byte-cap'] }, reason: 'byte-cap', outcome: 'partial' },
  { name: 'coercion lossy flag', table: { coercion: { ruleVersion: 'coercion-1', appliedRows: 5, rejectedRows: 2, markers: {}, lossy: true } }, reason: 'coercion-lossy', outcome: 'unsupported-by-available-data' },
  { name: 'coercion failure in scoped cell', table: { rows: [[2024, 'F', 'Charlotte', 'not-a-number'], ...NS_2024_ROWS.slice(1)] }, reason: 'coercion-failure', outcome: 'unsupported-by-available-data' },
];

for (const c of lossCases) {
  test(`parser/completeness refusal: ${c.name}`, () => {
    const v = validate(nsPlan(), nsTable(c.table), nsSource());
    assert.equal(v.ok, false);
    assert.equal(v.queryable, false);
    assert.equal(v.validated, null);
    assert.equal(v.outcome, c.outcome);
    assert.ok(v.reasons.includes(c.reason), `reasons=${v.reasons.join(',')}`);
    assert.ok(
      v.checks.completeness === false || v.checks.caps === false || v.checks.coercion === false || v.checks.columns === false,
      JSON.stringify(v.checks),
    );
    const r = calculate(nsPlan(), v);
    assert.equal(r.ok, false);
    assert.equal(r.outcome, c.outcome);
    assert.equal(r.answer, null);
    assert.equal(r.calculation, null);
    assert.equal(r.reproducibleQuery, null);
    assert.equal(r.value, null);
  });
}

test('empty vs no-qualifying-rows vs unsupported vs source-unavailable are distinct', () => {
  const empty = validate(nsPlan(), nsTable({ rows: [] }), nsSource());
  assert.equal(empty.ok, false);
  assert.equal(empty.outcome, 'empty');
  assert.equal(empty.validated, null);

  const noQualRows = validate(
    nsPlan(),
    nsTable({ rows: [[2024, 'M', 'Oliver', 41], [2023, 'F', 'Charlotte', 30]] }),
    nsSource(),
  );
  assert.equal(noQualRows.ok, false);
  assert.equal(noQualRows.outcome, 'no-qualifying-rows');
  assert.ok(noQualRows.reasons.includes('no-qualifying-rows'));

  const missingCols = validate(
    nsPlan(),
    nsTable({ columns: [{ name: 'YEAR', type: 'integer' }, { name: 'SEX', type: 'string' }, { name: 'OTHER', type: 'string' }], rows: [[2024, 'F', 'x']] }),
    nsSource(),
  );
  assert.equal(missingCols.ok, false);
  assert.equal(missingCols.outcome, 'unsupported-by-available-data');
  assert.equal(missingCols.checks.columns, false);

  // National scope must not accept state-level evidence.
  const nationalPlan = californiaPlan({ slots: { geography: ['geography:us'] } });
  const stateAsNational = validate(nationalPlan, californiaTable(), californiaSource());
  assert.equal(stateAsNational.ok, false);
  assert.equal(stateAsNational.outcome, 'unsupported-by-available-data');
  assert.equal(stateAsNational.checks.geography, false);
  assert.ok(stateAsNational.reasons.includes('geography-mismatch'));

  const unitMismatch = validate(nsPlan({ slots: { unit: ['unit:persons'] } }), nsTable(), nsSource());
  assert.equal(unitMismatch.ok, false);
  assert.equal(unitMismatch.outcome, 'unsupported-by-available-data');
  assert.equal(unitMismatch.checks.unit, false);

  const rowMeaningMismatch = validate(
    nsPlan(),
    nsTable(),
    nsSource({ rowMeaning: 'rowMeaning:population-count' }),
  );
  assert.equal(rowMeaningMismatch.ok, false);
  assert.equal(rowMeaningMismatch.outcome, 'unsupported-by-available-data');
  assert.equal(rowMeaningMismatch.checks.rowMeaning, false);

  const unavailable = validate(nsPlan(), nsTable(), { unavailable: true, reason: 'timeout' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.outcome, 'source-unavailable');
  assert.equal(unavailable.validated, null);
  const u = calculate(nsPlan(), unavailable);
  assert.equal(u.outcome, 'source-unavailable');
  assert.equal(u.answer, null);
});

// ---------------------------------------------------------------------------
// Totals, duplicates, missing values, overlapping coverage
// ---------------------------------------------------------------------------

test('total deduplicates identical rows, discloses groups, and refuses published/top lists', () => {
  const plan = nsPlan({ operation: 'total', slots: { rank: null } });
  const rows = [...NS_2024_ROWS, [2024, 'F', 'Charlotte', 35]]; // exact duplicate
  const v = validate(plan, nsTable({ rows }), nsSource());
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.calculation.operation, 'total');
  assert.equal(r.value, 151);
  assert.deepEqual(r.answer.rows, [[151]]);
  assert.equal(r.calculation.deduplication.applied, true);
  assert.equal(r.calculation.deduplication.groups.length, 1);
  assert.equal(r.calculation.deduplication.groups[0].rows, 2);
  assert.ok(r.limitations.some((l) => l.includes('duplicate')));

  const published = validate(
    nsPlan({ operation: 'total', slots: { rank: null } }),
    nsTable({ rows: NS_2024_ROWS.slice(0, 5) }),
    nsSource({ publishedTopN: 25, rankKind: 'published' }),
  );
  assert.equal(published.ok, true);
  const pr = calculate(nsPlan({ operation: 'total', slots: { rank: null } }), published);
  assert.equal(pr.ok, false);
  assert.equal(pr.outcome, 'unsupported-by-available-data');
  assert.ok(pr.reasons.includes('published-list-not-totalable'));
  assert.equal(pr.answer, null);

  const overlapping = validate(
    nsPlan({ operation: 'total', slots: { rank: null } }),
    nsTable({ rows: NS_2024_ROWS.slice(0, 5) }),
    nsSource({ overlapping: true }),
  );
  assert.equal(overlapping.ok, true);
  const or = calculate(nsPlan({ operation: 'total', slots: { rank: null } }), overlapping);
  assert.equal(or.ok, false);
  assert.ok(or.reasons.includes('overlapping-coverage'));
  assert.equal(or.answer, null);
});

test('missing measure values are disclosed for rank but block a complete total', () => {
  const rows = [...NS_2024_ROWS, [2024, 'F', 'Zoe', null]];
  const source = nsSource();
  const rankPlan = nsPlan();
  const v = validate(rankPlan, nsTable({ rows }), source);
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  assert.equal(v.validated.missingMeasureRows, 1);
  assert.ok(v.validated.exclusions.some((e) => e.includes('missing measure value')));
  const rr = calculate(rankPlan, v);
  assert.equal(rr.ok, true);
  assert.equal(rr.answer.rowCount, 5);
  assert.ok(rr.limitations.some((l) => l.includes('Exclusions:')));

  const totalPlan = nsPlan({ operation: 'total', slots: { rank: null } });
  const tv = validate(totalPlan, nsTable({ rows }), source);
  assert.equal(tv.ok, true);
  const tr = calculate(totalPlan, tv);
  assert.equal(tr.ok, false);
  assert.equal(tr.outcome, 'unsupported-by-available-data');
  assert.ok(tr.reasons.includes('missing-measure-values'));
  assert.equal(tr.answer, null);
});

test('conflicting duplicate key rows are refused with no figure', () => {
  const rows = [
    [2024, 'F', 'Charlotte', 35],
    [2024, 'F', 'Charlotte', 20],
    [2024, 'F', 'Amelia', 31],
  ];
  const v = validate(nsPlan(), nsTable({ rows }), nsSource());
  assert.equal(v.ok, true);
  const r = calculate(nsPlan(), v);
  assert.equal(r.ok, false);
  assert.equal(r.outcome, 'unsupported-by-available-data');
  assert.ok(r.reasons.includes('conflicting-duplicate-rows'));
  assert.equal(r.answer, null);
});

// ---------------------------------------------------------------------------
// Published top-N semantics and publisher-stated ranks
// ---------------------------------------------------------------------------

test('published top-N list: ranks beyond list refused, absent item not listed not zero', () => {
  const source = nsSource({ publishedTopN: 25, rankKind: 'published' });
  const rows = NS_2024_ROWS.slice(0, 5);
  const plan = nsPlan();
  const v = validate(plan, nsTable({ rows }), source);
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.ok(r.limitations.some((l) => l.includes('not listed, not zero')));

  const beyondPlan = nsPlan({ slots: { rank: { n: 30, ensureTies: true } } });
  const beyond = validate(beyondPlan, nsTable({ rows }), source);
  assert.equal(beyond.ok, false);
  assert.equal(beyond.outcome, 'unsupported-by-available-data');
  assert.ok(beyond.reasons.includes('published-list-limit'));

  const absentPlan = nsPlan({
    operation: 'lookup',
    slots: {
      rank: null,
      filters: { name: 'Zoe' },
    },
  });
  const absent = validate(absentPlan, nsTable({ rows }), source);
  assert.equal(absent.ok, false);
  assert.equal(absent.outcome, 'no-qualifying-rows');
  assert.ok(absent.reasons.includes('not-listed-in-published-top-n'));
  const ar = calculate(absentPlan, absent);
  assert.equal(ar.answer, null);
  assert.equal(ar.value, null);
});

test('publisher-stated rank column is distinguished from computed ranks', () => {
  const columns = [
    { name: 'YEAR', type: 'integer' },
    { name: 'SEX', type: 'string' },
    { name: 'FIRST NAME', type: 'string' },
    { name: 'RANK', type: 'integer' },
    { name: 'COUNT', type: 'integer' },
  ];
  const rows = [
    [2024, 'F', 'Charlotte', 1, 35],
    [2024, 'F', 'Amelia', 2, 31],
    [2024, 'F', 'Isla', 3, 29],
    [2024, 'F', 'Olivia', 4, 29],
    [2024, 'F', 'Ivy', 5, 27],
  ];
  const plan = nsPlan({ slots: { rank: { n: 3, ensureTies: true } } });
  const v = validate(
    plan,
    nsTable({ columns, rows }),
    nsSource({ publishedTopN: 25, rankKind: 'published' }),
  );
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  assert.equal(v.validated.rankColumn, 'RANK');
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.calculation.rankBasis, 'publisher-stated');
  assert.deepEqual(r.answer.rows, [
    [1, 'Charlotte', 35],
    [2, 'Amelia', 31],
    [3, 'Isla', 29],
    [4, 'Olivia', 29], // publisher-stated rank retained; count tie still included
  ]);
  assert.ok(r.limitations.some((l) => l.includes('publisher-stated')));
});

// ---------------------------------------------------------------------------
// Lookup edge cases
// ---------------------------------------------------------------------------

test('lookup requires exactly one row and dedupes identical rows', () => {
  const plan = nsPlan({
    operation: 'lookup',
    slots: { rank: null, filters: { name: 'Charlotte' } },
  });
  const rows = [
    [2024, 'F', 'Charlotte', 35],
    [2024, 'F', 'Charlotte', 35],
    [2024, 'F', 'Amelia', 31],
  ];
  const v = validate(plan, nsTable({ rows }), nsSource());
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  const r = calculate(plan, v);
  assert.equal(r.ok, true);
  assert.equal(r.answer.rowCount, 1);
  assert.equal(r.value, 35);
  assert.equal(r.calculation.deduplication.applied, true);
  assert.deepEqual(r.answer.rows[0].slice(-1), [35]);

  const multiPlan = nsPlan({
    operation: 'lookup',
    slots: { rank: null, filters: {} },
  });
  const mv = validate(multiPlan, nsTable({ rows: NS_2024_ROWS }), nsSource());
  assert.equal(mv.ok, true);
  assert.equal(mv.validated.rowCount, 5);
  const mr = calculate(multiPlan, mv);
  assert.equal(mr.ok, false);
  assert.equal(mr.outcome, 'unsupported-by-available-data');
  assert.ok(mr.reasons.includes('multiple-matching-rows'));
  assert.equal(mr.answer, null);
});

// ---------------------------------------------------------------------------
// Multi-source combination disclosure / coverage proof
// ---------------------------------------------------------------------------

function multiFixture(keys2 = ['part-b']) {
  const plan = nsPlan({ operation: 'total', slots: { rank: null } });
  const tableA = nsTable({
    rows: [
      [2024, 'F', 'Charlotte', 10],
      [2024, 'F', 'Amelia', 12],
    ],
  });
  const tableB = nsTable({
    rows: [
      [2024, 'F', 'Isla', 8],
      [2024, 'F', 'Ivy', 5],
    ],
  });
  const sourceA = nsSource({
    distribution: { key: 'test:source-a', url: 'https://data.novascotia.ca/a' },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'], keys: ['part-a'] },
  });
  const sourceB = nsSource({
    distribution: { key: 'test:source-b', url: 'https://data.novascotia.ca/b' },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'], keys: keys2 },
  });
  return {
    plan,
    a: validate(plan, tableA, sourceA),
    b: validate(plan, tableB, sourceB),
  };
}

test('multi-source total works only with disjoint declared coverage keys and discloses sources', () => {
  const { plan, a, b } = multiFixture();
  assert.equal(a.ok, true, JSON.stringify(a.issues));
  assert.equal(b.ok, true, JSON.stringify(b.issues));
  const r = calculate(plan, [a, b]);
  assert.equal(r.ok, true);
  assert.equal(r.value, 35);
  assert.deepEqual(r.answer.rows, [[35]]);
  assert.equal(r.calculation.combination.disclosed, true);
  assert.equal(r.calculation.combination.coverageKeysDisjoint, true);
  assert.equal(r.calculation.combination.sources.length, 2);
  assert.ok(r.calculation.combination.sources.every((x) => x.reproducibleQuery));
  assert.equal(r.calculation.inputs.perSource.length, 2);
  assert.ok(r.limitations.some((l) => l.includes('Combined total across 2 sources')));
  assert.equal(r.reproducibleQuery.resource.sources.length, 2);

  const overlap = multiFixture(['part-a']);
  const oa = overlap.a;
  const ob = overlap.b;
  const or = calculate(overlap.plan, [oa, ob]);
  assert.equal(or.ok, false);
  assert.equal(or.outcome, 'unsupported-by-available-data');
  assert.ok(or.reasons.includes('overlapping-coverage'));
  assert.equal(or.answer, null);

  // Remove coverage keys from source B.
  const plan2 = nsPlan({ operation: 'total', slots: { rank: null } });
  const a2 = validate(plan2, nsTable({ rows: [[2024, 'F', 'Charlotte', 10]] }), nsSource({
    distribution: { key: 'test:source-a', url: 'https://data.novascotia.ca/a' },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'], keys: ['part-a'] },
  }));
  const b2 = validate(plan2, nsTable({ rows: [[2024, 'F', 'Amelia', 12]] }), nsSource({
    distribution: { key: 'test:source-b', url: 'https://data.novascotia.ca/b' },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'] },
  }));
  assert.equal(a2.ok, true);
  assert.equal(b2.ok, true);
  const ur = calculate(plan2, [a2, b2]);
  assert.equal(ur.ok, false);
  assert.ok(ur.reasons.includes('combination-coverage-unproven'));
  assert.equal(ur.answer, null);
});

// ---------------------------------------------------------------------------
// Stability / contract surface
// ---------------------------------------------------------------------------

test('validation and calculation expose stable documented output fields', () => {
  const v = validate(nsPlan(), nsTable(), nsSource());
  for (const k of ['ok', 'queryable', 'outcome', 'reasons', 'issues', 'checks', 'validated']) {
    assert.ok(Object.hasOwn(v, k), `missing ${k}`);
  }
  const r = calculate(nsPlan(), v);
  for (const k of ['ok', 'outcome', 'reasons', 'issues', 'answer', 'calculation', 'reproducibleQuery', 'value', 'limitations']) {
    assert.ok(Object.hasOwn(r, k), `missing ${k}`);
  }
  for (const k of ['operation', 'params', 'inputs', 'ties', 'deduplication', 'partial', 'reproducibleQuery']) {
    assert.ok(Object.hasOwn(r.calculation, k), `missing calculation.${k}`);
  }
  const vm = v.validated;
  for (const k of ['id', 'checks', 'measureColumn', 'dimensions', 'geographyColumn', 'periodColumn', 'unitColumn', 'unit', 'population', 'rowMeaning', 'coercion', 'completenessDetails', 'exclusions']) {
    assert.ok(Object.hasOwn(vm, k), `missing validated.${k}`);
  }
});
