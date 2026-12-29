// Content-format sniffing for fetched assets.
//
// sniffFormat({ contentType, url, firstBytes }) -> one of:
//   'csv' | 'tsv' | 'json' | 'ndjson' | 'geojson' | 'xml' | 'html' |
//   'pdf' | 'zip' | 'xlsx' | 'unknown'
//
// Rules:
//   - URL extensions are never sufficient on their own: a bare `.csv` URL with
//     no content type and no bytes returns 'unknown'.
//   - Byte magic (PDF, ZIP/XLSX, HTML) overrides declared content types so
//     HTML error pages masquerading as CSV/JSON are classified as HTML.
//   - Text structure (XML/HTML, JSON/NDJSON/GeoJSON, delimited rows) is checked
//     before falling back to declared content type.
//   - Extensions are only used as tiebreakers alongside real byte evidence
//     (for example ZIP magic + `.xlsx`, or single-line comma text + `.csv`).

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8');

const CONTENT_TYPE_MAP = new Map([
  ['text/csv', 'csv'],
  ['application/csv', 'csv'],
  ['text/x-csv', 'csv'],
  ['application/x-csv', 'csv'],
  ['text/tsv', 'tsv'],
  ['text/tab-separated-values', 'tsv'],
  ['application/tab-separated-values', 'tsv'],
  ['application/json', 'json'],
  ['text/json', 'json'],
  ['application/json-stat', 'json'],
  ['application/vnd.json-stat', 'json'],
  ['application/vnd.sdmx+json', 'json'],
  ['application/ld+json', 'json'],
  ['application/x-ndjson', 'ndjson'],
  ['application/ndjson', 'ndjson'],
  ['application/jsonl', 'ndjson'],
  ['application/x-jsonlines', 'ndjson'],
  ['application/json-seq', 'ndjson'],
  ['application/geo+json', 'geojson'],
  ['application/xml', 'xml'],
  ['text/xml', 'xml'],
  ['application/rss+xml', 'xml'],
  ['application/atom+xml', 'xml'],
  ['application/rdf+xml', 'xml'],
  ['text/html', 'html'],
  ['application/xhtml+xml', 'html'],
  ['application/pdf', 'pdf'],
  ['application/zip', 'zip'],
  ['application/x-zip-compressed', 'zip'],
  ['application/x-zip', 'zip'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
]);

const GEOJSON_TYPES = new Set([
  'FeatureCollection', 'Feature', 'Point', 'MultiPoint', 'LineString',
  'MultiLineString', 'Polygon', 'MultiPolygon', 'GeometryCollection',
]);

const JSON_MEDIA_TYPES = new Set([
  'application/json', 'text/json', 'application/json-stat', 'application/vnd.json-stat',
  'application/vnd.sdmx+json', 'application/ld+json', 'application/geo+json',
]);

const NDJSON_MEDIA_TYPES = new Set([
  'application/x-ndjson', 'application/ndjson', 'application/jsonl',
  'application/x-jsonlines', 'application/json-seq',
]);

const XLSX_MEDIA_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function normalizeContentType(contentType) {
  if (typeof contentType !== 'string') return '';
  return contentType.split(';')[0].trim().toLowerCase();
}

function contentTypeToFormat(type) {
  if (!type) return null;
  const direct = CONTENT_TYPE_MAP.get(type);
  if (direct) return direct;
  if (type.endsWith('+json')) return 'json';
  if (type.endsWith('+xml')) return 'xml';
  return null;
}

function toBytes(input) {
  if (input === null || input === undefined) return new Uint8Array(0);
  if (typeof input === 'string') return TEXT_ENCODER.encode(input);
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(0);
}

function toLatin1(bytes) {
  let out = '';
  const limit = Math.min(bytes.length, 32768);
  for (let i = 0; i < limit; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function urlPath(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    return new URL(url.trim()).pathname.toLowerCase();
  } catch {
    return url.toLowerCase().split(/[?#]/)[0] || '';
  }
}

function isZipMagic(bytes) {
  if (bytes.length < 4) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  const a = bytes[2];
  const b = bytes[3];
  return (a === 0x03 && b === 0x04) ||
    (a === 0x05 && b === 0x06) ||
    (a === 0x07 && b === 0x08);
}

function zipLooksLikeXlsx(bytes, type, path) {
  if (type === XLSX_MEDIA_TYPE) return true;
  if (path.endsWith('.xlsx') || path.endsWith('.xlsm') || path.endsWith('.xltx')) return true;
  const latin = toLatin1(bytes);
  if (/xl\/workbook\.xml/i.test(latin)) return true;
  if (/xl\/worksheets\//i.test(latin)) return true;
  if (/\[Content_Types\]\.xml/i.test(latin) && /spreadsheetml/i.test(latin)) return true;
  return false;
}

function stripLeadingNoise(text) {
  let s = text.replace(/^\uFEFF/, '').trimStart();
  let changed = true;
  while (changed) {
    changed = false;
    const comment = /^<!--[\s\S]*?-->/.exec(s);
    if (comment) {
      s = s.slice(comment[0].length).trimStart();
      changed = true;
    }
  }
  return s;
}

function looksHtml(trimmed) {
  const s = stripLeadingNoise(trimmed);
  if (/^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|<meta[\s>]|<title[\s>])/i.test(s)) {
    return true;
  }
  if (/^<\?xml[^>]*\?>\s*<html[\s>]/i.test(s)) return true;
  return /<html[\s>][\s\S]*<\/html>/i.test(s.slice(0, 1024));
}

function looksXml(trimmed) {
  const s = trimLeads(trimmed);
  if (/^<\?xml\b/i.test(s)) return true;
  if (/^<[A-Za-z_][\w:.-]*(?:\s[^>]*)?>/.test(s)) return true;
  if (/^<![A-Z]/.test(s)) return true;
  return false;
}

function trimLeads(text) {
  return String(text).replace(/^\uFEFF/, '').trimStart();
}

function isGeoJson(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const type = value.type;
  if (!GEOJSON_TYPES.has(type)) return false;
  if (type === 'FeatureCollection') return Array.isArray(value.features);
  if (type === 'Feature') {
    return Object.prototype.hasOwnProperty.call(value, 'geometry') ||
      Object.prototype.hasOwnProperty.call(value, 'properties');
  }
  return Object.prototype.hasOwnProperty.call(value, 'coordinates') ||
    Object.prototype.hasOwnProperty.call(value, 'geometries');
}

function sniffJsonText(trimmed, type) {
  const startsJson = trimmed.startsWith('{') || trimmed.startsWith('[');
  const declaredJson = JSON_MEDIA_TYPES.has(type) || NDJSON_MEDIA_TYPES.has(type);
  if (!startsJson) return null;

  const lines = trimmed.split(/\r\n|\n|\r/).filter((line) => line.trim() !== '');

  let parsed;
  let parsedOk = false;
  try {
    parsed = JSON.parse(trimmed);
    parsedOk = true;
  } catch {
    parsedOk = false;
  }

  if (parsedOk) {
    if (NDJSON_MEDIA_TYPES.has(type)) return 'ndjson';
    if (isGeoJson(parsed) || type === 'application/geo+json') return 'geojson';
    return 'json';
  }

  if (lines.length >= 2) {
    let firstObjectLike = false;
    try {
      const first = JSON.parse(lines[0]);
      firstObjectLike = first !== null && typeof first === 'object';
    } catch {
      firstObjectLike = false;
    }
    if (firstObjectLike) return 'ndjson';

    let parsedLines = 0;
    for (const line of lines.slice(0, 5)) {
      try {
        const value = JSON.parse(line);
        if (value !== null && typeof value === 'object') {
          parsedLines += 1;
          if (parsedLines >= 2) return 'ndjson';
        }
      } catch {
        // ignore malformed line in sniff sample
      }
    }
  }

  if (NDJSON_MEDIA_TYPES.has(type)) return 'ndjson';
  if (type === 'application/geo+json') return 'geojson';
  if (!declaredJson && !startsJson) return null;
  return 'json';
}

function countDelimiterOutsideQuotes(line, delimiter) {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === delimiter && !inQuotes) count += 1;
  }
  return count;
}

function delimiterStats(lines, delimiter, path, type) {
  const counts = lines.map((line) => countDelimiterOutsideQuotes(line, delimiter));
  if (lines.length === 1) {
    const count = counts[0];
    if (count >= 2) {
      return { delimiter, consistency: 1, dominantCount: count, linesWithDelim: 1 };
    }
    const matchesExtension = delimiter === ','
      ? path.endsWith('.csv') || type === 'text/csv' || type === 'application/csv'
      : path.endsWith('.tsv') || type === 'text/tab-separated-values';
    if (count >= 1 && matchesExtension) {
      return { delimiter, consistency: 1, dominantCount: count, linesWithDelim: 1 };
    }
    return null;
  }

  const withDelim = counts.filter((count) => count > 0).length;
  if (withDelim < 2) return null;

  const freq = new Map();
  for (const count of counts) freq.set(count, (freq.get(count) || 0) + 1);
  let dominantCount = 0;
  let dominantFreq = 0;
  for (const [count, n] of freq) {
    if (count <= 0) continue;
    if (n > dominantFreq || (n === dominantFreq && count > dominantCount)) {
      dominantFreq = n;
      dominantCount = count;
    }
  }
  if (dominantFreq < 2) return null;
  if (dominantFreq / lines.length < 0.5) return null;
  return {
    delimiter,
    consistency: dominantFreq / lines.length,
    dominantCount,
    linesWithDelim: withDelim,
  };
}

function sniffDelimited(text, path, type) {
  const rawLines = text.slice(0, 4096).split(/\r\n|\n|\r/);
  const lines = rawLines.filter((line) => line.trim() !== '').slice(0, 20);
  if (lines.length === 0) return null;

  const tab = delimiterStats(lines, '\t', path, type);
  const comma = delimiterStats(lines, ',', path, type);
  if (tab && comma) {
    if (tab.consistency > comma.consistency) return 'tsv';
    if (comma.consistency > tab.consistency) return 'csv';
    if (tab.dominantCount >= comma.dominantCount) return 'tsv';
    return 'csv';
  }
  if (tab) return 'tsv';
  if (comma) return 'csv';
  return null;
}

function likelyBinary(bytes) {
  const limit = Math.min(bytes.length, 1024);
  if (limit === 0) return false;
  let control = 0;
  for (let i = 0; i < limit; i += 1) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) control += 1;
  }
  return control / limit > 0.3;
}

export function sniffFormat({ contentType = '', url = '', firstBytes } = {}) {
  const type = normalizeContentType(contentType);
  const path = urlPath(url);
  const bytes = toBytes(firstBytes);
  const hasBytes = bytes.length > 0;
  const sample = hasBytes ? TEXT_DECODER.decode(bytes.subarray(0, 8192)) : '';
  const trimmed = stripLeadingNoise(sample);

  if (hasBytes) {
    // Strong binary magic overrides declared media types.
    if (/^%PDF-/i.test(trimmed)) return 'pdf';
    if (isZipMagic(bytes)) {
      return zipLooksLikeXlsx(bytes, type, path) ? 'xlsx' : 'zip';
    }
    // HTML masquerading as CSV/JSON/XML must be caught before text sniffing.
    if (looksHtml(trimmed)) return 'html';
    if (trimmed.startsWith('<')) {
      if (looksXml(trimmed)) return 'xml';
      if (/^<[A-Za-z_!?]/.test(trimmed)) return 'xml';
    }
    const jsonFormat = sniffJsonText(trimmed, type);
    if (jsonFormat) return jsonFormat;
    if (!likelyBinary(bytes)) {
      const delimited = sniffDelimited(sample, path, type);
      if (delimited) return delimited;
    }
  }

  // Declared content type is evidence (unlike an extension-only guess).
  const mapped = contentTypeToFormat(type);
  if (mapped) return mapped;

  return 'unknown';
}

export default sniffFormat;
