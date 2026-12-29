import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDelimited, detectDelimiter, CSV_DEFAULTS } from '../src/assets/readers/csv.js';

const enc = (text) => new TextEncoder().encode(text);
const issueCodes = (result) => result.issues.map((issue) => issue.code);

test('parses a basic comma file and keeps numeric-looking cells as strings', () => {
  const result = parseDelimited('id,value,flag,code\n1,2.5,true,007\n2,1e3,false,00123\n');
  assert.deepEqual(result.columns, ['id', 'value', 'flag', 'code']);
  assert.deepEqual(result.rows, [
    ['1', '2.5', 'true', '007'],
    ['2', '1e3', 'false', '00123'],
  ]);
  assert.equal(result.totalRows, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.issues, []);
  for (const row of result.rows) {
    for (const cell of row) assert.equal(typeof cell, 'string');
  }
});

test('handles quoted fields, escaped quotes, delimiters, and embedded newlines', () => {
  const input = 'name,note\r\n' +
    '"Doe, Jane","said ""hello""\nnext line"\r\n' +
    '"plain","multi\r\nline"\n';
  const result = parseDelimited(input);
  assert.deepEqual(result.columns, ['name', 'note']);
  assert.deepEqual(result.rows, [
    ['Doe, Jane', 'said "hello"\nnext line'],
    ['plain', 'multi\r\nline'],
  ]);
  assert.equal(result.totalRows, 2);
  assert.equal(result.issues.length, 0);
});

test('detects tab-delimited input and supports a delimiter override', () => {
  const tsv = 'a\tb\tc\n1\t2\t3\n4\t5\t6\n';
  const auto = parseDelimited(tsv);
  assert.deepEqual(auto.columns, ['a', 'b', 'c']);
  assert.deepEqual(auto.rows, [['1', '2', '3'], ['4', '5', '6']]);
  assert.deepEqual(auto.issues, []);

  const forced = parseDelimited('a;b;c\n1;2;3\n', { delimiter: 'semicolon' });
  assert.deepEqual(forced.columns, ['a', 'b', 'c']);
  assert.deepEqual(forced.rows, [['1', '2', '3']]);

  const forcedTab = parseDelimited('a\tb\n1\t2\n', { delimiter: '\t' });
  assert.deepEqual(forcedTab.columns, ['a', 'b']);
  assert.deepEqual(forcedTab.rows, [['1', '2']]);

  // Semicolon CSV with decimal commas: sniffing should pick semicolon.
  const semicolonCsv = 'name;amount;note\nalpha;1,5;"x;y"\nbeta;2,25;"z;w"\n';
  assert.equal(detectDelimiter(semicolonCsv), ';');
  const semicolon = parseDelimited(semicolonCsv);
  assert.deepEqual(semicolon.columns, ['name', 'amount', 'note']);
  assert.deepEqual(semicolon.rows, [
    ['alpha', '1,5', 'x;y'],
    ['beta', '2,25', 'z;w'],
  ]);
});

test('strips UTF-8 BOM from bytes and from strings', () => {
  const bytes = enc('\uFEFFid,name\n1,Ada\n');
  assert.equal(bytes[0], 0xef);
  const fromBytes = parseDelimited(bytes);
  assert.deepEqual(fromBytes.columns, ['id', 'name']);
  assert.deepEqual(fromBytes.rows, [['1', 'Ada']]);
  assert.deepEqual(fromBytes.issues, []);

  const fromString = parseDelimited('\uFEFFid,name\n1,Ada\n');
  assert.deepEqual(fromString.columns, ['id', 'name']);
  assert.deepEqual(fromString.rows, [['1', 'Ada']]);
});

test('empty and blank inputs return an empty table without throwing', () => {
  for (const input of ['', new Uint8Array(0), '\n\n', '\r\n']) {
    const result = parseDelimited(input);
    assert.deepEqual(result.columns, []);
    assert.deepEqual(result.rows, []);
    assert.equal(result.totalRows, 0);
    assert.equal(result.truncated, false);
  }
});

test('preserves duplicate headers and reports them', () => {
  const result = parseDelimited('name,name,age\nAda,Lovelace,36\n');
  assert.deepEqual(result.columns, ['name', 'name', 'age']);
  assert.deepEqual(result.rows, [['Ada', 'Lovelace', '36']]);
  const dupes = result.issues.filter((issue) => issue.code === 'duplicate-header');
  assert.equal(dupes.length, 1);
  assert.equal(dupes[0].name, 'name');
  assert.equal(dupes[0].firstIndex, 0);
  assert.equal(dupes[0].index, 1);
});

test('ragged rows keep their actual width and are recorded, not padded', () => {
  const result = parseDelimited('a,b,c\n1\n2,3,4,5\n6,7,8\n');
  assert.deepEqual(result.columns, ['a', 'b', 'c']);
  assert.deepEqual(result.rows, [
    ['1'],
    ['2', '3', '4', '5'],
    ['6', '7', '8'],
  ]);
  const ragged = result.issues.filter((issue) => issue.code === 'ragged-row');
  assert.equal(ragged.length, 2);
  assert.equal(ragged[0].row, 1);
  assert.equal(ragged[0].expected, 3);
  assert.equal(ragged[0].actual, 1);
  assert.equal(ragged[1].row, 2);
  assert.equal(ragged[1].actual, 4);
  assert.equal(result.truncated, false);
});

test('enforces the row cap but reports the total data row count', () => {
  const input = 'a,b\n1,2\n3,4\n5,6\n7,8\n';
  const result = parseDelimited(input, { maxRows: 2 });
  assert.equal(result.rows.length, 2);
  assert.deepEqual(result.rows, [['1', '2'], ['3', '4']]);
  assert.equal(result.totalRows, 4);
  assert.equal(result.truncated, true);
  assert.ok(result.issues.some((issue) => issue.code === 'row-cap'));
});

test('enforces the column cap and discloses it', () => {
  const header = Array.from({ length: 8 }, (_, i) => `c${i + 1}`).join(',');
  const data = Array.from({ length: 8 }, (_, i) => String(i + 1)).join(',');
  const result = parseDelimited(`${header}\n${data}\n`, { maxColumns: 3 });
  assert.deepEqual(result.columns, ['c1', 'c2', 'c3']);
  assert.deepEqual(result.rows, [['1', '2', '3']]);
  assert.equal(result.truncated, true);
  assert.ok(result.issues.some((issue) => issue.code === 'column-cap' && issue.limit === 3));
  assert.equal(result.totalRows, 1);
});

test('enforces the byte cap on bytes and strings', () => {
  const input = 'a,b\n1,2\n3,4\n';
  const result = parseDelimited(enc(input), { maxBytes: enc('a,b\n1,2').length });
  assert.equal(result.truncated, true);
  assert.ok(result.issues.some((issue) => issue.code === 'byte-cap'));
  assert.ok(result.totalRows <= 2);

  const stringResult = parseDelimited('abcdefghij', { maxBytes: 4 });
  assert.equal(stringResult.truncated, true);
  assert.ok(stringResult.issues.some((issue) => issue.code === 'byte-cap'));
  assert.deepEqual(stringResult.columns, ['abcd']);
});

test('reports invalid UTF-8 bytes structurally instead of throwing', () => {
  const bytes = new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0xff, 0xfe, 0x0a]);
  const result = parseDelimited(bytes);
  assert.ok(result.issues.some((issue) => issue.code === 'invalid-utf8'));
  assert.deepEqual(result.columns, ['a', 'b']);
  assert.equal(result.totalRows, 1);
});

test('reports unterminated and malformed quoting without throwing', () => {
  const unterminated = parseDelimited('a,b\n"x,1\n');
  assert.ok(unterminated.issues.some((issue) => issue.code === 'unterminated-quote'));
  assert.deepEqual(unterminated.rows, [['x,1\n']]);

  const malformed = parseDelimited('a,b\n"ok"x,2\nfoo"bar,3\n');
  assert.ok(malformed.issues.filter((issue) => issue.code === 'invalid-quote').length >= 2);
  assert.deepEqual(malformed.rows, [['okx', '2'], ['foo"bar', '3']]);
});

test('supports headerless input and schema-aware expected-column validation', () => {
  const headerless = parseDelimited('1,2\n3,4\n', { header: false });
  assert.deepEqual(headerless.columns, ['column_1', 'column_2']);
  assert.deepEqual(headerless.rows, [['1', '2'], ['3', '4']]);
  assert.equal(headerless.totalRows, 2);

  const schemaChecked = parseDelimited('a,c,d\n1,2,3\n', { expectedColumns: ['a', 'b', 'c'] });
  const codes = issueCodes(schemaChecked);
  assert.ok(codes.includes('missing-column'));
  assert.ok(codes.includes('unexpected-column'));
  assert.equal(schemaChecked.truncated, false);
});

test('never evaluates cell contents such as formulas or URLs', () => {
  const result = parseDelimited('a,b,c\n=1+1,true,javascript:alert(1)\n');
  assert.deepEqual(result.rows, [['=1+1', 'true', 'javascript:alert(1)']]);
  assert.deepEqual(result.columns, ['a', 'b', 'c']);
});

test('default limits match the asset verification contract', () => {
  assert.equal(CSV_DEFAULTS.maxBytes, 12 * 1024 * 1024);
  assert.equal(CSV_DEFAULTS.maxRows, 50000);
  assert.equal(CSV_DEFAULTS.maxColumns, 60);
});
