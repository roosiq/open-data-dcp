// Bounded CSV/TSV/delimited-text reader for asset verification and profiling.
//
// Design constraints:
// - No dependencies and no Node built-ins (Workers-compatible).
// - Cells are never evaluated or coerced. Every cell is returned as a string.
// - Invalid encoding, malformed quoting, duplicate headers, ragged rows, and
//   every hard cap are reported as structured issues instead of being hidden.
// - Ragged rows keep their parsed width: short rows are not padded and extra
//   cells are not silently discarded (unless the column cap applies).
//
// Return shape:
//   { columns: string[], rows: string[][], totalRows: number,
//     truncated: boolean, issues: Array<{ code: string, ... }> }
//
// `totalRows` counts every non-blank data row in the bounded input, including
// rows past `maxRows` that were not retained in `rows`.

export const CSV_DEFAULTS = Object.freeze({
  maxBytes: 12 * 1024 * 1024,
  maxRows: 50000,
  maxColumns: 60,
  maxIssues: 1000,
});

const DELIMITER_CANDIDATES = [',', '\t', ';'];

function normalizeLimit(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.floor(number));
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (input === undefined || input === null) return new Uint8Array(0);
  return new TextEncoder().encode(String(input));
}

function normalizeDelimiter(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value);
  if (!raw) return null;
  if (raw.length === 1) return raw;
  const lower = raw.trim().toLowerCase();
  if (lower === '' || lower === 'auto' || lower === 'detect') return null;
  if (lower === 'comma' || lower === 'csv') return ',';
  if (lower === 'tab' || lower === 'tsv' || lower === '\\t') return '\t';
  if (lower === 'semicolon' || lower === 'semi' || lower === 'scsv') return ';';
  return null;
}

function delimiterHint(options) {
  const parts = [
    options.format,
    options.contentType,
    options.mediaType,
    options.mimeType,
    options.url,
    options.filename,
  ].filter((value) => value !== undefined && value !== null);
  if (!parts.length) return null;
  const joined = parts.join(' ').toLowerCase();
  if (/(tab[-_ ]?separated|\btsv\b|\.tsv(?:$|[?#\s]))/.test(joined)) return '\t';
  return null;
}

function decodeInput(bytes, wasByteLimited, addIssue) {
  let view = bytes;
  let utf16 = null;

  if (view.length >= 3 && view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) {
    view = view.subarray(3);
  }
  if (view.length >= 2 && view[0] === 0xff && view[1] === 0xfe) utf16 = 'utf-16le';
  else if (view.length >= 2 && view[0] === 0xfe && view[1] === 0xff) utf16 = 'utf-16be';

  if (utf16) {
    addIssue({
      code: 'unsupported-encoding',
      encoding: utf16,
      message: 'Input starts with a UTF-16 byte-order mark; only UTF-8 is supported.',
    });
  }

  let text;
  if (utf16) {
    text = new TextDecoder('utf-8', { fatal: false }).decode(view);
  } else {
    try {
      // stream: true tolerates an incomplete trailing sequence caused by the
      // byte cap without misreporting it as invalid UTF-8.
      text = new TextDecoder('utf-8', { fatal: true }).decode(view, { stream: wasByteLimited });
    } catch {
      addIssue({
        code: 'invalid-utf8',
        message: 'Input contains bytes that are not valid UTF-8.',
      });
      text = new TextDecoder('utf-8', { fatal: false }).decode(view);
    }
  }

  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, utf16 };
}

// Quote-aware light scan used only for delimiter sniffing.
function sampleRowsForDelimiter(text, delimiter, maxRows = 25, maxChars = 65536) {
  const rows = [];
  const end = Math.min(text.length, maxChars);
  const sampleTruncated = end < text.length;
  let row = [];
  let field = '';
  let inQuotes = false;

  const pushRow = () => {
    if (row.length === 0 && field === '') return;
    row.push(field);
    rows.push(row);
    row = [];
    field = '';
  };

  for (let i = 0; i < end; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      pushRow();
      if (rows.length >= maxRows) return rows;
      continue;
    }
    field += ch;
  }
  if (!sampleTruncated && !inQuotes) pushRow();
  return rows;
}

function delimiterScore(text, delimiter) {
  const rows = sampleRowsForDelimiter(text, delimiter);
  if (!rows.length) return { score: 0, modeWidth: 0, consistency: 0 };
  const widths = rows.map((row) => row.length).filter((width) => width > 0);
  if (!widths.length) return { score: 0, modeWidth: 0, consistency: 0 };

  const counts = new Map();
  let totalDelimiters = 0;
  let rowsWithDelimiter = 0;
  for (const width of widths) {
    counts.set(width, (counts.get(width) || 0) + 1);
    if (width > 1) rowsWithDelimiter += 1;
    totalDelimiters += width - 1;
  }
  let modeWidth = 0;
  let modeCount = 0;
  for (const [width, count] of counts) {
    if (count > modeCount || (count === modeCount && width > modeWidth)) {
      modeWidth = width;
      modeCount = count;
    }
  }
  const consistency = modeCount / widths.length;
  if (modeWidth <= 1 || rowsWithDelimiter === 0) {
    return { score: 0, modeWidth, consistency, totalDelimiters };
  }
  const score = consistency * 200 + Math.min(modeWidth, 60) +
    Math.min(totalDelimiters, 10000) * 0.00001;
  return { score, modeWidth, consistency, totalDelimiters };
}

export function detectDelimiter(text) {
  let best = ',';
  let bestScore = 0;
  for (const candidate of DELIMITER_CANDIDATES) {
    const result = delimiterScore(String(text ?? ''), candidate);
    if (result.score > bestScore) {
      bestScore = result.score;
      best = candidate;
    }
  }
  return best;
}

function expectedColumnNames(options) {
  const raw = options.expectedColumns ??
    (options.schema && !Array.isArray(options.schema) ? options.schema.columns : options.schema);
  if (!Array.isArray(raw)) return null;
  return raw.map((column) => {
    if (typeof column === 'string') return column.trim();
    if (column && typeof column === 'object' && column.name !== undefined && column.name !== null) {
      return String(column.name).trim();
    }
    return String(column).trim();
  });
}

function validateExpectedColumns(columns, options, addIssue) {
  const expected = expectedColumnNames(options);
  if (!expected) return;
  const actualSet = new Set(columns);
  const expectedSet = new Set(expected);
  for (const name of expected) {
    if (!actualSet.has(name)) {
      addIssue({
        code: 'missing-column',
        column: name,
        message: `Expected column "${name}" is not present in the header.`,
      });
    }
  }
  for (let index = 0; index < columns.length; index += 1) {
    if (!expectedSet.has(columns[index])) {
      addIssue({
        code: 'unexpected-column',
        column: columns[index],
        index,
        message: `Header column "${columns[index]}" was not in the expected schema.`,
      });
    }
  }
}

export function parseDelimited(bytesOrString, options = {}) {
  const opts = typeof options === 'string'
    ? { delimiter: options }
    : (options && typeof options === 'object' ? options : {});
  const maxBytes = normalizeLimit(opts.maxBytes ?? opts.byteLimit, CSV_DEFAULTS.maxBytes);
  const maxRows = normalizeLimit(opts.maxRows ?? opts.rowLimit, CSV_DEFAULTS.maxRows);
  const maxColumns = normalizeLimit(
    opts.maxColumns ?? opts.columnLimit ?? opts.colLimit,
    CSV_DEFAULTS.maxColumns,
  );
  const maxIssues = normalizeLimit(opts.maxIssues ?? opts.issueLimit, CSV_DEFAULTS.maxIssues);

  const issues = [];
  let suppressedIssues = 0;
  const addIssue = (issue) => {
    if (issues.length < maxIssues) issues.push(issue);
    else suppressedIssues += 1;
  };

  const sourceBytes = toBytes(bytesOrString);
  let bytes = sourceBytes;
  let byteCapHit = false;
  if (bytes.length > maxBytes) {
    bytes = bytes.subarray(0, maxBytes);
    byteCapHit = true;
  }

  const { text, utf16 } = decodeInput(bytes, byteCapHit, addIssue);

  if (byteCapHit) {
    addIssue({
      code: 'byte-cap',
      limit: maxBytes,
      actualBytes: sourceBytes.length,
      message: `Input was truncated to the first ${maxBytes} bytes.`,
    });
  }

  if (!utf16 && text.includes('\u0000')) {
    addIssue({
      code: 'binary-content',
      message: 'Decoded text contains NUL bytes, which is unusual for delimited text.',
    });
  }

  let delimiter = normalizeDelimiter(opts.delimiter ?? opts.separator ?? opts.sep);
  if (!delimiter) {
    const rawDelimiter = opts.delimiter ?? opts.separator ?? opts.sep;
    if (rawDelimiter !== undefined && rawDelimiter !== null && String(rawDelimiter).trim() !== '') {
      const lower = String(rawDelimiter).trim().toLowerCase();
      if (!['auto', 'detect'].includes(lower)) {
        addIssue({
          code: 'invalid-delimiter',
          delimiter: String(rawDelimiter),
          message: 'Delimiter override was not recognized; delimiter was detected automatically.',
        });
      }
    }
    delimiter = delimiterHint(opts) || detectDelimiter(text);
  }

  let truncated = byteCapHit;
  let columns = [];
  const rows = [];
  let totalRows = 0;
  let headerParsed = false;
  const headerEnabled = opts.header !== false;
  let headerWidth = 0;
  let maxObservedColumns = 0;
  let rowCapHit = false;
  let physicalRecords = 0;

  const processRecord = (cells) => {
    if (!headerParsed) {
      headerParsed = true;
      headerWidth = cells.length;
      if (cells.length > maxObservedColumns) maxObservedColumns = cells.length;

      if (headerEnabled) {
        const names = cells.map((cell) => String(cell).trim());
        const seen = new Map();
        for (let index = 0; index < names.length; index += 1) {
          const name = names[index];
          if (seen.has(name)) {
            addIssue({
              code: 'duplicate-header',
              name,
              column: index,
              index,
              firstIndex: seen.get(name),
              message: `Duplicate header "${name}" at column ${index + 1}; first seen at column ${seen.get(name) + 1}.`,
            });
          } else {
            seen.set(name, index);
          }
          if (name === '') {
            addIssue({
              code: 'empty-header',
              column: index,
              index,
              message: `Header at column ${index + 1} is empty.`,
            });
          }
        }
        columns = names.slice(0, maxColumns);
        validateExpectedColumns(columns, opts, addIssue);
        return;
      }

      columns = Array.from(
        { length: Math.min(cells.length, maxColumns) },
        (_, index) => `column_${index + 1}`,
      );
      validateExpectedColumns(columns, opts, addIssue);
    }

    totalRows += 1;
    const rowNumber = totalRows;
    if (cells.length !== headerWidth) {
      addIssue({
        code: 'ragged-row',
        row: rowNumber,
        rowIndex: rowNumber - 1,
        expected: headerWidth,
        actual: cells.length,
        missing: Math.max(0, headerWidth - cells.length),
        extra: Math.max(0, cells.length - headerWidth),
        message: `Row ${rowNumber} has ${cells.length} field(s); header has ${headerWidth}.`,
      });
    }
    if (cells.length > maxObservedColumns) maxObservedColumns = cells.length;

    if (rowNumber <= maxRows) {
      // Keep actual parsed width (bounded by the column cap); never pad.
      rows.push(cells.length > maxColumns ? cells.slice(0, maxColumns) : cells.slice());
    } else {
      rowCapHit = true;
    }
  };

  let row = [];
  let field = '';
  let fieldStarted = false;
  let inQuotes = false;
  let afterQuote = false;
  let fieldQuoteIssue = false;

  const resetField = () => {
    field = '';
    fieldStarted = false;
    afterQuote = false;
    fieldQuoteIssue = false;
  };

  const finishRow = () => {
    const isBlank = row.length === 0 && field === '' && !fieldStarted && !afterQuote;
    inQuotes = false;
    if (isBlank) {
      row = [];
      resetField();
      return;
    }
    row.push(field);
    const cells = row;
    row = [];
    resetField();
    physicalRecords += 1;
    processRecord(cells);
  };

  const reportQuoteIssue = (message) => {
    if (fieldQuoteIssue) return;
    fieldQuoteIssue = true;
    addIssue({
      code: 'invalid-quote',
      row: physicalRecords + 1,
      column: row.length,
      message,
    });
  };

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];

    if (inQuotes) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (afterQuote) {
      if (ch === delimiter) {
        row.push(field);
        resetField();
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[index + 1] === '\n') index += 1;
        finishRow();
        continue;
      }
      reportQuoteIssue('Unexpected characters after a closing quote.');
      field += ch;
      fieldStarted = true;
      afterQuote = false;
      continue;
    }

    if (ch === '"') {
      if (!fieldStarted && field === '') {
        inQuotes = true;
        fieldStarted = true;
      } else {
        reportQuoteIssue('Unexpected quote inside an unquoted field.');
        field += ch;
        fieldStarted = true;
      }
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      resetField();
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[index + 1] === '\n') index += 1;
      finishRow();
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    addIssue({
      code: 'unterminated-quote',
      row: physicalRecords + 1,
      column: row.length,
      message: 'Quoted field was not closed before the end of input.',
    });
  }
  if (inQuotes || afterQuote || fieldStarted || field !== '' || row.length > 0) {
    finishRow();
  }

  if (maxObservedColumns > maxColumns) {
    truncated = true;
    issues.push({
      code: 'column-cap',
      limit: maxColumns,
      observed: maxObservedColumns,
      headerWidth,
      message: `Observed ${maxObservedColumns} columns; only the first ${maxColumns} were retained.`,
    });
  }
  if (rowCapHit) {
    truncated = true;
    issues.push({
      code: 'row-cap',
      limit: maxRows,
      totalRows,
      message: `Input has ${totalRows} data rows; only the first ${maxRows} were retained.`,
    });
  }
  if (suppressedIssues > 0) {
    issues.push({
      code: 'issues-truncated',
      limit: maxIssues,
      suppressed: suppressedIssues,
      message: `${suppressedIssues} additional issue(s) were suppressed after the issue cap.`,
    });
  }

  return { columns, rows, totalRows, truncated, issues };
}

export default parseDelimited;
