import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonTable } from '../src/assets/readers/json.js';
import { sniffFormat } from '../src/assets/formats.js';

const enc = new TextEncoder();

test('parseJsonTable reads a top-level array of objects with stable field union', () => {
  const text = JSON.stringify([
    { id: 1, name: 'Alpha', active: true },
    { id: 2, score: 4.5, note: null },
    { id: 3, name: 'Gamma', extra: 'late key' },
  ]);
  const table = parseJsonTable(text);
  assert.deepEqual(table.columns, ['id', 'name', 'active', 'score', 'note', 'extra']);
  assert.equal(table.totalRows, 3);
  assert.equal(table.truncated, false);
  assert.deepEqual(table.issues, []);
  assert.deepEqual(table.rows, [
    [1, 'Alpha', true, null, null, null],
    [2, null, null, 4.5, null, null],
    [3, 'Gamma', null, null, null, 'late key'],
  ]);
});

test('parseJsonTable accepts UTF-8 bytes, Buffer views and BOM', () => {
  const text = '\uFEFF[{"a":1},{"a":2}]';
  const fromBytes = parseJsonTable(enc.encode(text));
  assert.deepEqual(fromBytes.rows, [[1], [2]]);
  const fromBuffer = parseJsonTable(Buffer.from(text, 'utf8'));
  assert.deepEqual(fromBuffer.rows, [[1], [2]]);
  const fromArrayBuffer = parseJsonTable(enc.encode('[{"a":3}]').buffer);
  assert.deepEqual(fromArrayBuffer.rows, [[3]]);
});

test('parseJsonTable returns an empty table for empty input and empty arrays', () => {
  const emptyText = parseJsonTable('   \n');
  assert.deepEqual(emptyText.columns, []);
  assert.deepEqual(emptyText.rows, []);
  assert.equal(emptyText.totalRows, 0);
  assert.equal(emptyText.truncated, false);
  assert.deepEqual(emptyText.issues, []);

  const emptyArray = parseJsonTable('[]');
  assert.deepEqual(emptyArray.rows, []);
  assert.equal(emptyArray.totalRows, 0);
  assert.deepEqual(emptyArray.issues, []);
});

test('parseJsonTable resolves an object with one unambiguous top-level array column', () => {
  const text = JSON.stringify({
    meta: { title: 'Dataset' },
    results: [{ id: 'x', n: 1 }, { id: 'y', n: 2 }],
  });
  const table = parseJsonTable(text);
  assert.deepEqual(table.columns, ['id', 'n']);
  assert.deepEqual(table.rows, [['x', 1], ['y', 2]]);
  assert.equal(table.totalRows, 2);

  const withEmptyMetadataArray = parseJsonTable(JSON.stringify({
    data: [{ a: 1 }],
    errors: [],
  }));
  assert.deepEqual(withEmptyMetadataArray.rows, [[1]]);
  assert.deepEqual(withEmptyMetadataArray.issues, []);
});

test('parseJsonTable requires an explicit path for ambiguous or nested object envelopes', () => {
  const ambiguous = parseJsonTable(JSON.stringify({
    first: [{ a: 1 }],
    second: [{ b: 2 }],
  }));
  assert.equal(ambiguous.rows.length, 0);
  assert.ok(ambiguous.issues.some((issue) => issue.code === 'ambiguous-array'));

  const resolved = parseJsonTable(JSON.stringify({
    first: [{ a: 1 }],
    second: [{ b: 2 }],
  }), { path: 'second' });
  assert.deepEqual(resolved.columns, ['b']);
  assert.deepEqual(resolved.rows, [[2]]);

  const nested = parseJsonTable(JSON.stringify({
    payload: { items: [{ k: 'v' }] },
  }), { tablePath: 'payload.items' });
  assert.deepEqual(nested.columns, ['k']);
  assert.deepEqual(nested.rows, [['v']]);

  const missingPath = parseJsonTable(JSON.stringify({ data: [] }), { path: 'nope' });
  assert.equal(missingPath.rows.length, 0);
  assert.ok(missingPath.issues.some((issue) => issue.code === 'path-not-found'));

  const notArray = parseJsonTable(JSON.stringify({ data: { a: 1 } }), { path: 'data' });
  assert.equal(notArray.rows.length, 0);
  assert.ok(notArray.issues.some((issue) => issue.code === 'not-an-array'));

  const noArray = parseJsonTable(JSON.stringify({ a: 1, b: 'two' }));
  assert.equal(noArray.rows.length, 0);
  assert.ok(noArray.issues.some((issue) => issue.code === 'unsupported-shape'));
});

test('parseJsonTable reads NDJSON with blank lines, CRLF and field union', () => {
  const text = [
    '{"id":1,"name":"Alpha"}',
    '',
    '{"id":2,"extra":true}',
    '{"id":3,"name":"Gamma","extra":false}',
    '',
  ].join('\r\n');
  const table = parseJsonTable(text);
  assert.deepEqual(table.columns, ['id', 'name', 'extra']);
  assert.deepEqual(table.rows, [
    [1, 'Alpha', null],
    [2, null, true],
    [3, 'Gamma', false],
  ]);
  assert.equal(table.totalRows, 3);
  assert.equal(table.truncated, false);
  assert.deepEqual(table.issues, []);
});

test('parseJsonTable reports malformed NDJSON lines and keeps valid lines', () => {
  const text = '{"a":1}\nnot json at all\n{"a":2,"b":"ok"}\n{"a":3,';
  const table = parseJsonTable(text);
  assert.equal(table.totalRows, 2);
  assert.deepEqual(table.columns, ['a', 'b']);
  assert.deepEqual(table.rows, [[1, null], [2, 'ok']]);
  const malformed = table.issues.filter((issue) => issue.code === 'malformed-line');
  assert.equal(malformed.length, 2);
  assert.deepEqual(malformed.map((issue) => issue.line), [2, 4]);
});

test('parseJsonTable can force NDJSON parsing for a single record', () => {
  const table = parseJsonTable('{"a":1,"b":2}\n', { format: 'ndjson' });
  assert.deepEqual(table.columns, ['a', 'b']);
  assert.deepEqual(table.rows, [[1, 2]]);
  assert.equal(table.totalRows, 1);
});

test('parseJsonTable reports invalid JSON without throwing', () => {
  const table = parseJsonTable('{"a": 1,');
  assert.deepEqual(table.rows, []);
  assert.equal(table.totalRows, 0);
  assert.ok(table.issues.some((issue) => issue.code === 'invalid-json'));

  const scalar = parseJsonTable('42');
  assert.deepEqual(scalar.rows, []);
  assert.ok(scalar.issues.some((issue) => issue.code === 'unsupported-shape'));

  const badInput = parseJsonTable(null);
  assert.deepEqual(badInput.rows, []);
  assert.ok(badInput.issues.some((issue) => issue.code === 'invalid-input'));
});

test('parseJsonTable serializes nested values as JSON strings and records issues', () => {
  const table = parseJsonTable(JSON.stringify([
    { id: 1, tags: ['a', 'b'], meta: { region: 'NS', nested: { deep: true } } },
    { id: 2, tags: null, meta: 'flat' },
  ]));
  assert.deepEqual(table.columns, ['id', 'tags', 'meta']);
  assert.deepEqual(table.rows[0], [1, '["a","b"]', '{"region":"NS","nested":{"deep":true}}']);
  assert.deepEqual(table.rows[1], [2, null, 'flat']);
  const nestedIssues = table.issues.filter((issue) => issue.code === 'nested-value');
  assert.equal(nestedIssues.length, 2);
  assert.deepEqual(
    nestedIssues.map((issue) => [issue.column, issue.row, issue.valueType]),
    [['tags', 0, 'array'], ['meta', 0, 'object']]
  );
  assert.ok(!table.columns.includes('region'), 'nested fields must not be flattened');
});

test('parseJsonTable enforces row limits and reports totalRows', () => {
  const records = Array.from({ length: 5 }, (_, i) => ({ id: i + 1 }));
  const table = parseJsonTable(JSON.stringify(records), { maxRows: 2 });
  assert.equal(table.rows.length, 2);
  assert.equal(table.totalRows, 5);
  assert.equal(table.truncated, true);
  const issue = table.issues.find((item) => item.code === 'row-limit');
  assert.ok(issue);
  assert.equal(issue.limit, 2);
  assert.equal(issue.omitted, 3);
  assert.deepEqual(table.rows, [[1], [2]]);
});

test('parseJsonTable enforces column limits and keeps stable leading columns', () => {
  const text = JSON.stringify([
    { a: 1, b: 2, c: 3, d: 4 },
    { a: 5, b: 6, c: 7, d: 8 },
  ]);
  const table = parseJsonTable(text, { maxColumns: 2 });
  assert.deepEqual(table.columns, ['a', 'b']);
  assert.deepEqual(table.rows, [[1, 2], [5, 6]]);
  assert.equal(table.truncated, true);
  const issue = table.issues.find((item) => item.code === 'column-limit');
  assert.ok(issue);
  assert.equal(issue.limit, 2);
  assert.equal(issue.omittedCount, 2);
});

test('parseJsonTable enforces byte limits on bytes and text input', () => {
  const text = '[{"a":1},{"a":2},{"a":3}]';
  const bytesTable = parseJsonTable(enc.encode(text), { maxBytes: 10 });
  assert.equal(bytesTable.truncated, true);
  assert.ok(bytesTable.issues.some((issue) => issue.code === 'byte-limit'));
  assert.ok(bytesTable.issues.some((issue) => issue.code === 'invalid-json'));

  const ndjson = '{"a":1}\n{"a":2}\n{"a":3}\n';
  const cut = parseJsonTable(ndjson, { maxBytes: 16 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.issues[0].code, 'byte-limit');
  assert.equal(cut.totalRows, 2);
  assert.deepEqual(cut.rows, [[1], [2]]);
});

test('parseJsonTable caps issue volume without dropping the limit notice', () => {
  const records = Array.from({ length: 5 }, (_, i) => ({
    id: i,
    nested: { x: i },
  }));
  const table = parseJsonTable(JSON.stringify(records), { maxIssues: 2 });
  assert.equal(table.issues.length, 3);
  assert.equal(table.issues.at(-1).code, 'issue-limit');
});

// ---------------------------------------------------------------------------
// sniffFormat
// ---------------------------------------------------------------------------

test('sniffFormat detects JSON, NDJSON and GeoJSON', () => {
  assert.equal(sniffFormat({ firstBytes: '{"a":1}' }), 'json');
  assert.equal(sniffFormat({ firstBytes: '[{"a":1}]' }), 'json');
  assert.equal(sniffFormat({ contentType: 'application/json; charset=utf-8', firstBytes: '' }), 'json');
  assert.equal(sniffFormat({ firstBytes: '{\n  "a": 1\n}\n' }), 'json');
  assert.equal(sniffFormat({ firstBytes: '{"a":1}\n{"a":2}\n' }), 'ndjson');
  assert.equal(sniffFormat({ firstBytes: '{"a":1}\nbroken\n' }), 'ndjson');
  assert.equal(sniffFormat({ contentType: 'application/x-ndjson', firstBytes: '{"a":1}\n' }), 'ndjson');
  assert.equal(sniffFormat({ firstBytes: '{"type":"FeatureCollection","features":[]}' }), 'geojson');
  assert.equal(sniffFormat({ contentType: 'application/geo+json', firstBytes: '{"type":"FeatureCollection"}' }), 'geojson');
  assert.equal(sniffFormat({ firstBytes: '{"type":"Feature","geometry":null,"properties":{}}' }), 'geojson');
});

test('sniffFormat detects HTML masquerading as CSV or JSON', () => {
  const html = '<!DOCTYPE html><html><body>Not found</body></html>';
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: html }), 'html');
  assert.equal(sniffFormat({ contentType: 'application/json', firstBytes: html }), 'html');
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: '\uFEFF  <html><body>Error</body></html>' }), 'html');
  assert.equal(sniffFormat({ contentType: 'application/json', firstBytes: '<html><body>Error</body></html>' }), 'html');
  assert.equal(sniffFormat({ url: 'https://example.test/data.csv', firstBytes: html }), 'html');
  assert.equal(sniffFormat({ firstBytes: '<!-- page --><html><body>x</body></html>' }), 'html');
});

test('sniffFormat detects XML and HTML from content types and bytes', () => {
  assert.equal(sniffFormat({ firstBytes: '<?xml version="1.0"?><root/>' }), 'xml');
  assert.equal(sniffFormat({ firstBytes: '<rss version="2.0"><channel/></rss>' }), 'xml');
  assert.equal(sniffFormat({ contentType: 'application/xml', firstBytes: '' }), 'xml');
  assert.equal(sniffFormat({ contentType: 'text/html', firstBytes: '<!DOCTYPE html><html></html>' }), 'html');
});

test('sniffFormat detects PDF and ZIP/XLSX magic', () => {
  assert.equal(sniffFormat({ firstBytes: '%PDF-1.7\n...' }), 'pdf');
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: '%PDF-1.4' }), 'pdf');
  assert.equal(sniffFormat({ contentType: 'application/pdf', firstBytes: '' }), 'pdf');

  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
  assert.equal(sniffFormat({ firstBytes: zip }), 'zip');
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: zip }), 'zip');
  assert.equal(sniffFormat({ firstBytes: new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0]) }), 'zip');

  const xlsxBytes = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from('xl/workbook.xml'),
  ]);
  assert.equal(sniffFormat({ firstBytes: xlsxBytes }), 'xlsx');
  assert.equal(sniffFormat({
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    firstBytes: '',
  }), 'xlsx');
  assert.equal(sniffFormat({ url: 'https://example.test/book.xlsx', firstBytes: zip }), 'xlsx');
  assert.equal(sniffFormat({
    contentType: 'application/zip',
    url: 'https://example.test/archive.xlsx',
    firstBytes: zip,
  }), 'xlsx');
});

test('sniffFormat detects CSV and TSV from bytes and content types', () => {
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: 'a,b\n1,2\n' }), 'csv');
  assert.equal(sniffFormat({ contentType: 'text/tab-separated-values', firstBytes: 'a\tb\n1\t2\n' }), 'tsv');
  assert.equal(sniffFormat({ firstBytes: 'id,name\n1,Alpha\n2,Beta\n' }), 'csv');
  assert.equal(sniffFormat({ firstBytes: 'id\tname\n1\tAlpha\n2\tBeta\n' }), 'tsv');
  assert.equal(sniffFormat({ firstBytes: 'name,age,city' }), 'csv');
  assert.equal(sniffFormat({ firstBytes: enc.encode('a,b\n1,2\n') }), 'csv');
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: 'onlyonecolumn\nvalue\n' }), 'csv');
});

test('sniffFormat does not trust extensions alone', () => {
  assert.equal(sniffFormat({ url: 'https://example.test/data.csv' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.json', contentType: '' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.ndjson', firstBytes: '' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.xlsx', firstBytes: '' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.pdf', firstBytes: '' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.csv', contentType: 'text/plain', firstBytes: 'hello world' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.json', contentType: 'text/csv', firstBytes: 'a,b\n1,2\n' }), 'csv');
  assert.equal(sniffFormat({ url: 'https://example.test/data.csv', contentType: 'application/json', firstBytes: '{"a":1}' }), 'json');
});

test('sniffFormat returns unknown for prose and empty input', () => {
  assert.equal(sniffFormat({}), 'unknown');
  assert.equal(sniffFormat({ firstBytes: '' }), 'unknown');
  assert.equal(sniffFormat({ firstBytes: 'hello world, this is prose.' }), 'unknown');
  assert.equal(sniffFormat({ contentType: 'application/octet-stream', firstBytes: 'plain' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.csv', contentType: 'text/plain', firstBytes: 'not,really\ncsv? maybe' }), 'unknown');
  assert.equal(sniffFormat({ url: 'https://example.test/data.csv', contentType: 'text/plain', firstBytes: 'a,b' }), 'csv');
});

test('sniffFormat prioritizes byte structure over contradictory declarations', () => {
  assert.equal(sniffFormat({ contentType: 'application/json', firstBytes: 'a,b\n1,2\n' }), 'csv');
  assert.equal(sniffFormat({ contentType: 'application/xml', firstBytes: '{"a":1}' }), 'json');
  assert.equal(sniffFormat({ contentType: 'text/html', firstBytes: '{"a":1}' }), 'json');
  assert.equal(sniffFormat({ contentType: 'text/csv', firstBytes: '<?xml version="1.0"?><root/>' }), 'xml');
});
