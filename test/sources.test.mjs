import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { planQuestion } from '../src/questions/planner.js';
import { resolveSource } from '../src/questions/sources.js';
import { validate } from '../src/questions/validate.js';
import { calculate } from '../src/questions/calculate.js';
import { parseTextAsTable } from '../src/questions/source-parse.js';

const INDEX_DIR = new URL('../public/index/v1/', import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', INDEX_DIR), 'utf8'));

let cachedRecords = null;
function allRecords() {
  if (cachedRecords) return cachedRecords;
  const records = [];
  for (const shard of manifest.shards) {
    const parsed = JSON.parse(fs.readFileSync(new URL(shard.path, INDEX_DIR), 'utf8'));
    records.push(...parsed.records);
  }
  cachedRecords = records;
  return records;
}

function liveCandidate(recordKey, distributionKey) {
  const record = allRecords().find((item) => item.key === recordKey);
  assert.ok(record, `index record ${recordKey} must exist`);
  const distribution = record.distributions.find((item) => item.key === distributionKey);
  assert.ok(distribution, `distribution ${distributionKey} must exist`);
  return { candidateId: `test:${distributionKey}`, record, distribution };
}

function openClaim() {
  return {
    rawId: 'CC-BY-4.0',
    normalizedId: 'CC-BY-4.0',
    level: 'distribution',
    source: 'test',
    evidenceUrl: 'https://spdx.org/licenses/CC-BY-4.0',
    url: 'https://creativecommons.org/licenses/by/4.0/',
    commercial: true,
    shareAlike: false,
  };
}

function mockCandidate(overrides = {}) {
  const distribution = {
    key: 'test:dist',
    recordKey: 'test:record',
    title: 'Test resource',
    url: 'https://data.example.test/resource.csv',
    format: 'CSV',
    mediaType: 'text/csv',
    tabularHint: 'tabular',
    columns: [
      { name: 'year', role: 'time', type: 'integer' },
      { name: 'value', role: 'measure', type: 'number' },
    ],
    conceptMappings: {
      measure: [{ conceptId: 'measure:population', relation: 'same', conceptType: 'measure' }],
      unit: [{ conceptId: 'unit:persons', relation: 'same', conceptType: 'unit' }],
      geography: [{ conceptId: 'geography:de', relation: 'same', conceptType: 'geography' }],
      rowMeaning: [{ conceptId: 'rowMeaning:population-values', relation: 'same', conceptType: 'rowMeaning' }],
      period: [{ conceptId: 'period:year', relation: 'same', conceptType: 'period' }],
      population: [],
      dimension: [],
    },
    licenceClaim: openClaim(),
    ...(overrides.distribution || {}),
  };
  const record = {
    key: 'test:record',
    source: 'test',
    title: 'Test resource',
    publisher: 'Test Publisher',
    description: 'Synthetic test resource',
    conceptMappings: distribution.conceptMappings,
    ...(overrides.record || {}),
  };
  return { candidateId: 'test:candidate', record, distribution };
}

const publicResolve = async () => ['93.184.216.34'];

// ---------------------------------------------------------------------------
// Live integration: Nova Scotia Socrata 410 recovery + rank
// ---------------------------------------------------------------------------

test('live Nova Scotia resolves via Socrata metadata preflight and answers rank', { timeout: 45000 }, async () => {
  const candidate = liveCandidate(
    'open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2',
    'socrata:emf8-vmuy'
  );
  assert.equal(candidate.distribution.licenceClaim.status, 'confirmed-open');
  const plan = planQuestion("What were the five most popular girls' names in Nova Scotia in 2024?");
  assert.equal(plan.operation, 'rank');

  const { table, source } = await resolveSource(plan, candidate, {});
  assert.equal(table.resolver.kind, 'socrata-v3-recovery');
  assert.equal(table.resolver.legacyProbeStatus, 410);
  assert.equal(table.identityVerified, true);
  assert.equal(table.requestedUrl, candidate.distribution.url);
  assert.match(table.url, /\/api\/v3\/views\/emf8-vmuy\/export\.csv/);
  assert.ok(table.rows.length > 1000);
  assert.equal(table.complete, true);
  assert.equal(table.truncated, false);
  assert.equal(table.coercion.lossy, false);
  assert.equal(table.originAllowlisted, true);
  assert.ok(table.safeFetchEvidence?.registeredOrigin === 'https://data.novascotia.ca');

  assert.equal(source.distribution.key, candidate.distribution.key);
  assert.equal(source.distribution.recordKey, candidate.record.key);
  assert.equal(source.licenceClaim.status, 'confirmed-open');
  assert.equal(source.licenceClaim.normalizedId, 'ns-oglns');
  assert.equal(source.measure.includes('measure:name-count'), true);
  assert.equal(source.publishedTopN, 20);
  assert.equal(source.rankKind, 'published');

  const validation = validate(plan, table, source);
  assert.equal(validation.ok, true, JSON.stringify(validation.reasons));
  assert.equal(validation.outcome, null);
  assert.ok(Object.values(validation.checks).every(Boolean));

  const calc = calculate(plan, validation);
  assert.equal(calc.ok, true, JSON.stringify(calc.reasons));
  assert.equal(calc.outcome, 'answered');
  assert.deepEqual(calc.answer.columns.map((c) => c.name), ['rank', 'name', 'count']);
  assert.equal(calc.answer.rowCount, 5);
  // The five rows must be the top of the real 2024 F rows, with ties included.
  const yearIdx = table.columns.findIndex((c) => c.name === 'YEAR');
  const sexIdx = table.columns.findIndex((c) => c.name === 'SEX');
  const nameIdx = table.columns.findIndex((c) => c.name === 'FIRST NAME');
  const countIdx = table.columns.findIndex((c) => c.name === 'COUNT');
  const live2024 = table.rows
    .filter((row) => row[yearIdx] === 2024 && String(row[sexIdx]).toUpperCase() === 'F')
    .map((row) => ({ name: row[nameIdx], count: row[countIdx] }))
    .sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name)));
  const cutoff = live2024[4].count;
  const expected = live2024.filter((row) => row.count >= cutoff);
  assert.equal(calc.answer.rows.length, expected.length);
  for (let i = 0; i < calc.answer.rows.length; i += 1) {
    assert.equal(calc.answer.rows[i][1], expected[i].name);
    assert.equal(calc.answer.rows[i][2], expected[i].count);
  }
  assert.ok(calc.answer.rows.some((row) => row[0] === 3));
});

// ---------------------------------------------------------------------------
// Live integration: Eurostat JSON-stat lookup
// ---------------------------------------------------------------------------

test('live Eurostat resolves JSON-stat population and answers lookup', { timeout: 45000 }, async () => {
  const candidate = liveCandidate('registry:eurostat:demo_gind', 'registry:eurostat:demo_gind:population');
  assert.equal(candidate.distribution.licenceClaim.status, 'confirmed-open');
  const plan = planQuestion('What was the population of Germany on 1 January 2024?');
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.period, { kind: 'date', year: 2024, month: 1, day: 1 });

  const { table, source } = await resolveSource(plan, candidate, {});
  assert.equal(table.resolver.kind, 'eurostat-jsonstat');
  assert.equal(table.resolver.dataset, 'demo_gind');
  assert.match(table.url, /^https:\/\/ec\.europa\.eu\/eurostat\/api\/dissemination\/statistics\/1\.0\/data\/demo_gind\?/);
  assert.deepEqual(table.columns.map((c) => c.name), ['geo', 'geo_name', 'year', 'value']);
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0][0], 'DE');
  assert.equal(table.rows[0][1], 'Germany');
  assert.equal(table.rows[0][2], 2024);
  assert.equal(typeof table.rows[0][3], 'number');
  assert.equal(table.complete, true);
  assert.equal(table.truncated, false);
  assert.equal(table.coercion.lossy, false);

  assert.equal(source.licenceClaim.status, 'confirmed-open');
  assert.equal(source.licenceClaim.normalizedId, 'CC-BY-4.0');
  assert.deepEqual(source.measure, ['measure:population']);
  assert.deepEqual(source.unit, ['unit:persons']);
  assert.deepEqual(source.period, {
    kind: 'date',
    year: 2024,
    month: 1,
    day: 1,
    referenceDate: '2024-01-01',
  });

  const validation = validate(plan, table, source);
  assert.equal(validation.ok, true, JSON.stringify(validation.reasons));
  assert.ok(Object.values(validation.checks).every(Boolean));
  const calc = calculate(plan, validation);
  assert.equal(calc.ok, true, JSON.stringify(calc.reasons));
  assert.equal(calc.outcome, 'answered');
  assert.equal(calc.value, table.rows[0][3]);
  assert.ok(calc.value > 80_000_000 && calc.value < 90_000_000);
});

// ---------------------------------------------------------------------------
// Licence gate: unknown/uncertain never fetches (California record)
// ---------------------------------------------------------------------------

test('unknown licence refuses before any fetch (California index record)', async () => {
  const candidate = liveCandidate(
    'data.gov:most-popular-baby-names',
    'data.gov:most-popular-baby-names:2561233b06f3b0c7'
  );
  assert.notEqual(candidate.distribution.licenceClaim.status, 'confirmed-open');
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('fetch must not be called');
  };
  const plan = planQuestion("What were the five most popular girls' names in California in 2024?");
  await assert.rejects(
    () => resolveSource(plan, candidate, { fetchImpl, resolve: publicResolve }),
    (err) => {
      assert.equal(err.code, 'ineligible-licence');
      assert.equal(err.status, 403);
      assert.equal(err.extra?.outcome, 'ineligible-licence');
      return true;
    }
  );
  assert.equal(calls, 0);
});

test('distribution licence is required even when the record claim is open', async () => {
  const candidate = mockCandidate({
    distribution: {
      licenceClaim: {
        rawId: '',
        rawLabel: '',
        level: 'distribution',
        source: 'test',
        evidenceUrl: null,
        commercial: null,
        shareAlike: null,
        status: 'unknown',
      },
    },
    record: {
      licenceClaim: {
        ...openClaim(),
        level: 'record',
        status: 'confirmed-open',
      },
    },
  });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('fetch must not be called');
  };
  await assert.rejects(
    () => resolveSource({ operation: 'lookup', slots: {} }, candidate, { fetchImpl, resolve: publicResolve }),
    (err) => {
      assert.equal(err.code, 'ineligible-licence');
      assert.equal(err.status, 403);
      return true;
    }
  );
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// Socrata recovery with injected fetch/DNS
// ---------------------------------------------------------------------------

test('Socrata 410 recovery checks metadata identity before v3 export and preserves identity/licence', async () => {
  const candidate = mockCandidate({
    distribution: {
      key: 'socrata:abcd-1234',
      url: 'https://data.novascotia.ca/api/views/abcd-1234/rows.csv?accessType=DOWNLOAD',
      title: 'Synthetic baby names (CSV)',
      columns: [
        { name: 'year', role: 'time' },
        { name: 'sex' },
        { name: 'first_name' },
        { name: 'count', role: 'measure' },
      ],
    },
    record: { key: 'test:k', title: 'Synthetic baby names' },
  });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.startsWith('https://data.novascotia.ca/api/views/abcd-1234/rows.csv')) {
      return new Response(JSON.stringify({ error: true }), {
        status: 410,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://data.novascotia.ca/api/views/abcd-1234.json') {
      return new Response(JSON.stringify({
        id: 'abcd-1234',
        name: 'Synthetic baby names',
        viewType: 'tabular',
        columns: [
          { fieldName: 'year' },
          { fieldName: 'sex' },
          { fieldName: 'first_name' },
          { fieldName: 'count' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://data.novascotia.ca/api/v3/views/abcd-1234/export.csv')) {
      return new Response('"YEAR","SEX","FIRST NAME","COUNT"\n"2024","F","Alice","5"\n"2024","M","Bob","4"\n', {
        status: 200,
        headers: { 'content-type': 'text/csv' },
      });
    }
    throw new Error(`unexpected mock URL ${url}`);
  };
  const { table, source } = await resolveSource(
    { operation: 'rank', slots: { measure: ['measure:name-count'], period: { kind: 'year', year: 2024 } } },
    candidate,
    { fetchImpl, resolve: publicResolve }
  );
  assert.equal(calls.length, 3);
  assert.match(calls[0], /api\/views\/abcd-1234\/rows\.csv/);
  assert.equal(calls[1], 'https://data.novascotia.ca/api/views/abcd-1234.json');
  assert.match(calls[2], /api\/v3\/views\/abcd-1234\/export\.csv/);
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0][2], 'Alice');
  assert.equal(table.complete, true);
  assert.equal(table.identityVerified, true);
  assert.equal(table.resolver.kind, 'socrata-v3-recovery');
  assert.equal(source.distribution.key, 'socrata:abcd-1234');
  assert.equal(source.dataset.key, 'test:k');
  assert.equal(source.licenceClaim.normalizedId, 'CC-BY-4.0');
  assert.equal(source.licenceClaim.status, 'confirmed-open');
  assert.match(source.changes[0], /410/);
});

test('canonical Socrata v3 URL verifies metadata identity before reading rows', async () => {
  const candidate = mockCandidate({
    distribution: {
      key: 'socrata:abcd-1234',
      url: 'https://data.novascotia.ca/api/v3/views/abcd-1234/export.csv?accessType=DOWNLOAD',
      title: 'Synthetic baby names (CSV)',
      columns: [{ name: 'year' }, { name: 'count' }],
    },
    record: { key: 'test:k3', title: 'Synthetic baby names' },
  });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === 'https://data.novascotia.ca/api/views/abcd-1234.json') {
      return new Response(JSON.stringify({
        id: 'abcd-1234',
        name: 'Synthetic baby names',
        viewType: 'tabular',
        columns: [{ fieldName: 'year' }, { fieldName: 'count' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://data.novascotia.ca/api/v3/views/abcd-1234/export.csv')) {
      return new Response('year,count\n2024,7\n', { status: 200, headers: { 'content-type': 'text/csv' } });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const { table, source } = await resolveSource(
    { operation: 'lookup', slots: { period: { kind: 'year', year: 2024 } } },
    candidate,
    { fetchImpl, resolve: publicResolve }
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0], 'https://data.novascotia.ca/api/views/abcd-1234.json');
  assert.match(calls[1], /api\/v3\/views\/abcd-1234\/export\.csv/);
  assert.equal(table.resolver.kind, 'socrata-v3');
  assert.equal(table.resolver.legacyProbeStatus, null);
  assert.equal(table.identityVerified, true);
  assert.deepEqual(source.changes, []);
  assert.equal(table.rows[0][1], 7);
});

test('Socrata metadata identity mismatch refuses without reading export rows', async () => {
  const candidate = mockCandidate({
    distribution: {
      key: 'socrata:abcd-1234',
      url: 'https://data.novascotia.ca/api/views/abcd-1234/rows.csv?accessType=DOWNLOAD',
      title: 'Synthetic baby names (CSV)',
      columns: [{ name: 'year' }, { name: 'count' }],
    },
    record: { key: 'test:k2', title: 'Synthetic baby names' },
  });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/api/views/abcd-1234/rows.csv')) {
      return new Response('{}', { status: 410, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/views/abcd-1234.json')) {
      return new Response(JSON.stringify({
        id: 'zzzz-9999',
        name: 'Synthetic baby names',
        columns: [{ fieldName: 'year' }, { fieldName: 'count' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  await assert.rejects(
    () => resolveSource({ operation: 'rank', slots: {} }, candidate, { fetchImpl, resolve: publicResolve }),
    (err) => {
      assert.equal(err.code, 'unsupported-resource');
      assert.equal(err.status, 422);
      assert.equal(err.extra?.outcome, 'unsupported-by-available-data');
      assert.equal(err.extra?.reason, 'identity-mismatch');
      return true;
    }
  );
  assert.equal(calls.length, 2);
  assert.ok(!calls.some((url) => url.includes('/api/v3/')));
});

// ---------------------------------------------------------------------------
// Generic tabular parsing loss detection
// ---------------------------------------------------------------------------

test('CSV ragged rows are flagged incomplete', () => {
  const table = parseTextAsTable('year,value\n2024,10\n2023\n', { contentType: 'text/csv' });
  assert.equal(table.ragged, true);
  assert.equal(table.raggedRows, 1);
  assert.equal(table.complete, false);
  assert.equal(table.rows[1][1], null);
  const validation = validate(
    { operation: 'lookup', slots: { measure: ['measure:population'], geography: ['geography:de'], period: { kind: 'year', year: 2024 } } },
    table,
    {
      distribution: { key: 't:d', url: 'https://data.example.test/x.csv' },
      dataset: { key: 't:r' },
      licenceClaim: {
        status: 'confirmed-open', normalizedId: 'CC-BY-4.0',
        commercial: true, shareAlike: false,
        evidenceUrl: 'https://spdx.org/licenses/CC-BY-4.0',
        credit: 'Contains information licensed under CC BY 4.0',
      },
      geography: 'geography:de', unit: 'unit:persons', measure: 'measure:population',
      rowMeaning: 'rowMeaning:population-values', period: { kind: 'range', startYear: 2023, endYear: 2024 },
    }
  );
  assert.equal(validation.ok, false);
  assert.equal(validation.outcome, 'partial');
  assert.ok(validation.reasons.includes('ragged-arrays'));
  const calc = calculate(
    { operation: 'lookup', slots: {} },
    validation
  );
  assert.equal(calc.ok, false);
  assert.equal(calc.answer, null);
});

test('JSON late keys are flagged incomplete', () => {
  const table = parseTextAsTable(
    JSON.stringify([{ year: 2024, value: 10 }, { year: 2023, value: 9, extra: 1 }]),
    { contentType: 'application/json' }
  );
  assert.deepEqual(table.lateJsonKeys, ['extra']);
  assert.equal(table.keysDiscoveredAfterData, true);
  assert.equal(table.complete, false);
  assert.equal(table.columns.length, 3);
});

test('column cap, row cap and coercion failures are reported, not silent', () => {
  const header = Array.from({ length: 61 }, (_, i) => `c${i + 1}`).join(',');
  const row = Array.from({ length: 61 }, (_, i) => String(i + 1)).join(',');
  const capped = parseTextAsTable(`${header}\n${row}\n`, { contentType: 'text/csv' });
  assert.equal(capped.columns.length, 60);
  assert.equal(capped.columnsDropped, 1);
  assert.equal(capped.truncated, true);
  assert.ok(capped.truncationReasons.includes('column-cap'));
  assert.equal(capped.complete, false);

  const lines = ['id,value'];
  for (let i = 0; i < 101; i += 1) lines.push(`${i},${i}`);
  lines.push('101,not-a-number');
  const coerced = parseTextAsTable(`${lines.join('\n')}\n`, { contentType: 'text/csv' });
  assert.equal(coerced.coercion.lossy, true);
  assert.equal(coerced.coercion.rejectedRows, 1);
  assert.equal(coerced.complete, false);

  const identifiers = parseTextAsTable('code,value\n00123,5\n00456,6\n', { contentType: 'text/csv' });
  assert.equal(identifiers.columns[0].type, 'string');
  assert.equal(identifiers.rows[0][0], '00123');
});

test('parser loss distinguishes schema/coercion loss from row/byte/array truncation', () => {
  const plan = {
    operation: 'lookup',
    slots: {
      measure: ['measure:population'],
      geography: ['geography:de'],
      period: { kind: 'year', year: 2024 },
    },
  };
  const source = {
    distribution: { key: 't:d', url: 'https://data.example.test/x.csv' },
    dataset: { key: 't:r' },
    licenceClaim: {
      status: 'confirmed-open', normalizedId: 'CC-BY-4.0',
      commercial: true, shareAlike: false,
      evidenceUrl: 'https://spdx.org/licenses/CC-BY-4.0',
      credit: 'Contains information licensed under CC BY 4.0',
    },
    geography: 'geography:de', unit: 'unit:persons', measure: 'measure:population',
    rowMeaning: 'rowMeaning:population-values',
    period: { kind: 'year', year: 2024 },
    coverage: { complete: true, geographies: ['geography:de'], years: [2024, 2024] },
  };

  const late = parseTextAsTable(
    JSON.stringify([{ year: 2024, value: 10 }, { year: 2023, value: 9, extra: 1 }]),
    { contentType: 'application/json' }
  );
  assert.equal(validate(plan, late, source).outcome, 'unsupported-by-available-data');
  assert.ok(validate(plan, late, source).reasons.includes('late-json-keys'));

  const objectCap = parseTextAsTable(
    JSON.stringify([{ year: 2024, value: 10, ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i])) }]),
    { contentType: 'application/json' }
  );
  assert.ok(objectCap.truncationReasons.includes('object-key-cap'));
  assert.equal(objectCap.complete, false);
  const objectValidation = validate(plan, objectCap, source);
  assert.equal(objectValidation.outcome, 'unsupported-by-available-data');
  assert.ok(objectValidation.reasons.includes('object-key-cap'));

  const header = Array.from({ length: 61 }, (_, i) => `c${i + 1}`).join(',');
  const row = Array.from({ length: 61 }, (_, i) => String(i + 1)).join(',');
  const columnCap = parseTextAsTable(`${header}\n${row}\n`, { contentType: 'text/csv' });
  assert.ok(columnCap.truncationReasons.includes('column-cap'));
  const columnValidation = validate(plan, columnCap, source);
  assert.equal(columnValidation.outcome, 'unsupported-by-available-data');
  assert.ok(columnValidation.reasons.includes('column-cap'));

  const lines = ['year,value'];
  for (let i = 0; i < 101; i += 1) lines.push(`${2024 - (i % 2)},${i + 1}`);
  lines.push('2024,not-a-number');
  const coercion = parseTextAsTable(`${lines.join('\n')}\n`, { contentType: 'text/csv' });
  assert.equal(coercion.coercion.lossy, true);
  const coercionValidation = validate(plan, coercion, source);
  assert.equal(coercionValidation.outcome, 'unsupported-by-available-data');
  assert.ok(coercionValidation.reasons.includes('coercion-lossy'));

  const arrayCap = parseTextAsTable(
    JSON.stringify([{ year: 2024, value: 10, extra: Array.from({ length: 1001 }, (_, i) => i) }]),
    { contentType: 'application/json' }
  );
  assert.ok(arrayCap.truncationReasons.includes('array-cap'));
  assert.equal(arrayCap.truncated, true);
  assert.equal(validate(plan, arrayCap, source).outcome, 'partial');

  const byteCapped = parseTextAsTable('year,value\n2024,10\n', {
    contentType: 'text/csv',
    bytes: 13 * 1024 * 1024,
  });
  assert.equal(validate(plan, byteCapped, source).outcome, 'partial');
});

test('GeoJSON feature properties flatten to a table', () => {
  const table = parseTextAsTable(JSON.stringify({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'A', count: 3 }, geometry: { type: 'Point', coordinates: [0, 0] } },
      { type: 'Feature', properties: { name: 'B', count: 4 }, geometry: { type: 'Point', coordinates: [1, 1] } },
    ],
  }), { contentType: 'application/geo+json' });
  assert.deepEqual(table.columns.map((c) => c.name), ['name', 'count', 'geometry']);
  assert.equal(table.columns.find((c) => c.name === 'count').type, 'integer');
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[1][1], 4);
  assert.equal(table.complete, true);
});

test('SDMX-JSON observations decode to rows', () => {
  const table = parseTextAsTable(JSON.stringify({
    header: { id: 'test' },
    structure: {
      dimensions: {
        observation: [
          { id: 'geo', values: [{ id: 'DE' }, { id: 'FR' }] },
          { id: 'time', values: [{ id: '2024' }] },
        ],
      },
    },
    dataSets: [{ observations: { '0:0': [83456045], '1:0': [68669303] } }],
  }), { contentType: 'application/json' });
  assert.deepEqual(table.columns.map((c) => c.name), ['geo', 'time', 'value']);
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0][0], 'DE');
  assert.equal(table.rows[0][2], 83456045);
  assert.equal(table.complete, true);
});

test('live metadata and a registered access URL cannot register a different row host', async () => {
  let calls = 0;
  const unexpected = async () => { calls++; throw new Error('unexpected upstream access'); };
  const candidate = mockCandidate({ distribution: {
    url: 'https://data.example.test/resource.csv', accessUrl: 'https://data.novascotia.ca/',
    licenceClaim: openClaim(),
  } });
  candidate.searchedLive = true;
  await assert.rejects(resolveSource({ operation: 'lookup', slots: {} }, candidate,
    { fetchImpl: unexpected, resolve: unexpected }), { code: 'unregistered-origin' });
  assert.equal(calls, 0);
});

test('unknown source metadata degrades honestly instead of inventing facts', async () => {
  const candidate = mockCandidate({
    distribution: {
      url: 'https://data.novascotia.ca/resource.csv',
      title: 'Unlabelled resource',
      columns: [],
      conceptMappings: {},
      licenceClaim: openClaim(),
    },
    record: {
      title: 'Unlabelled resource',
      conceptMappings: {},
    },
  });
  const fetchImpl = async () => new Response('year,value\n2024,42\n', {
    status: 200,
    headers: { 'content-type': 'text/csv' },
  });
  const plan = {
    operation: 'lookup',
    parseVersion: 'en-1',
    slots: {
      measure: ['measure:population'],
      geography: ['geography:de'],
      period: { kind: 'year', year: 2024 },
      dimensions: [],
      population: [],
      unit: [],
      rowMeaning: [],
      rank: null,
      filters: {},
    },
  };
  const { table, source } = await resolveSource(plan, candidate, { fetchImpl, resolve: publicResolve });
  assert.deepEqual(table.columns.map((c) => c.name), ['year', 'value']);
  assert.deepEqual(source.measure, []);
  assert.deepEqual(source.geography, []);
  assert.deepEqual(source.unit, []);
  assert.deepEqual(source.rowMeaning, []);
  const validation = validate(plan, table, source);
  assert.equal(validation.ok, false);
  assert.equal(validation.outcome, 'unsupported-by-available-data');
  assert.ok(validation.reasons.includes('measure-declaration-missing'));
});
