// Stable identity, canonical URL, and duplicate reconciliation helpers.
// Runtime module: no Node built-ins and no title-based matching.

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "yclid",
  "twclid",
  "_ga",
  "_gl",
]);

function isTrackingParam(key) {
  const lower = String(key).toLowerCase();
  return lower.startsWith("utm_") || TRACKING_PARAMS.has(lower);
}

function looksLikeUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Canonicalize an HTTP(S) URL without consulting the network. */
export function canonicalUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
    url.port = "";
  }
  const params = [];
  for (const [key, val] of url.searchParams) {
    if (!isTrackingParam(key)) params.push([key, val]);
  }
  params.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  const sorted = new URLSearchParams();
  for (const [key, val] of params) sorted.append(key, val);
  url.search = sorted.toString();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname) url.pathname = "/";
  return url.toString();
}

function normalizeSource(source) {
  if (source == null) return "";
  return String(source).trim().toLowerCase().replace(/\/+$/, "");
}

function fnv1a64Hex(value) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = new TextEncoder().encode(String(value));
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function shortUrlHash(canonical) {
  return fnv1a64Hex(canonical);
}

/** Stable dataset record key: publisher identifier, or a hash of canonical landing URL. */
export function recordKey(source, id) {
  const normalizedSource = normalizeSource(source);
  if (!normalizedSource) return null;
  if (id == null) return null;
  const raw = String(id).trim();
  if (!raw) return null;
  if (looksLikeUrl(raw)) {
    const canonical = canonicalUrl(raw);
    if (!canonical) return null;
    return `${normalizedSource}:${shortUrlHash(canonical)}`;
  }
  return `${normalizedSource}:${raw}`;
}

function sourceFromRecordKey(key) {
  if (typeof key !== "string") return "";
  const trimmed = key.trim();
  if (!trimmed) return "";
  const index = trimmed.indexOf(":");
  return index > 0 ? normalizeSource(trimmed.slice(0, index)) : trimmed;
}

function extractSocrataViewId(resource) {
  if (typeof resource === "string") {
    const trimmed = resource.trim();
    const direct = trimmed.match(/^socrata:([a-z0-9-]+)$/i);
    if (direct) return direct[1].toLowerCase();
  }
  if (resource && typeof resource === "object") {
    for (const key of ["viewId", "view_id"]) {
      if (typeof resource[key] === "string" && resource[key].trim()) {
        return resource[key].trim().toLowerCase();
      }
    }
  }
  const candidates = [];
  if (typeof resource === "string") candidates.push(resource);
  else if (resource && typeof resource === "object") {
    for (const key of ["url", "accessUrl", "link", "downloadURL", "href"]) {
      if (typeof resource[key] === "string") candidates.push(resource[key]);
    }
  }
  for (const candidate of candidates) {
    if (!looksLikeUrl(candidate)) continue;
    let parsed;
    try {
      parsed = new URL(candidate.trim());
    } catch {
      continue;
    }
    const match = parsed.pathname.match(
      /\/(?:api\/(?:v3\/)?views|resource|datasets)\/([a-z0-9]{4}-[a-z0-9]{4})(?:\.json|\/|$)/i
    );
    if (match) return match[1].toLowerCase();
  }
  return null;
}

function distributionResourceId(resource) {
  if (typeof resource === "string") {
    const trimmed = resource.trim();
    if (!trimmed || looksLikeUrl(trimmed)) return null;
    return trimmed;
  }
  if (!resource || typeof resource !== "object") return null;
  for (const key of ["resourceId", "resource_id", "id", "identifier", "viewId", "view_id"]) {
    if (typeof resource[key] === "string" && resource[key].trim()) return resource[key].trim();
    if (typeof resource[key] === "number") return String(resource[key]);
  }
  return null;
}

function firstDistributionUrl(resource) {
  if (typeof resource === "string" && looksLikeUrl(resource)) return resource;
  if (!resource || typeof resource !== "object") return null;
  for (const key of ["url", "accessUrl", "link", "downloadURL"]) {
    if (typeof resource[key] === "string" && looksLikeUrl(resource[key])) return resource[key];
  }
  return null;
}

/**
 * Stable distribution key: Socrata view ID when present, otherwise publisher
 * resource ID or canonical resource URL hash.
 */
export function distributionKey(recordKeyValue, resource) {
  if (resource == null) return null;
  const socrataId = extractSocrataViewId(resource);
  if (socrataId) return `socrata:${socrataId}`;
  const source = sourceFromRecordKey(recordKeyValue);
  const resourceId = distributionResourceId(resource);
  if (resourceId && !looksLikeUrl(resourceId)) {
    return source ? `${source}:${resourceId}` : resourceId;
  }
  const url = firstDistributionUrl(resource);
  if (url) {
    const canonical = canonicalUrl(url);
    if (canonical) return `url:${shortUrlHash(canonical)}`;
  }
  return null;
}

function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = deepClone(val);
    return out;
  }
  return value;
}

function stableKey(value) {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function normalizeIdentifier(value) {
  if (value == null) return "";
  let text = String(value).trim();
  if (!text) return "";
  if (looksLikeUrl(text)) {
    const canonical = canonicalUrl(text);
    if (canonical) text = canonical;
  }
  return text
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .toLowerCase();
}

function recordIdentityTokens(record) {
  const tokens = new Set();
  if (!record || typeof record !== "object") return tokens;
  if (typeof record.key === "string" && record.key.trim()) tokens.add(`key:${record.key.trim()}`);
  const addIdentifier = (value) => {
    const id = normalizeIdentifier(value);
    if (!id) return;
    tokens.add(`identifier:${id}`);
    if (/^10\.\d{4,9}\/\S+$/.test(id)) tokens.add(`doi:${id}`);
  };
  if (record.publisherId != null) addIdentifier(record.publisherId);
  if (record.doi != null) addIdentifier(record.doi);
  if (Array.isArray(record.identifiers)) {
    for (const identifier of record.identifiers) {
      const value =
        identifier && typeof identifier === "object"
          ? identifier.value ?? identifier.id ?? identifier.identifier
          : identifier;
      addIdentifier(value);
    }
  }
  if (typeof record.landing === "string" && looksLikeUrl(record.landing)) {
    const canonical = canonicalUrl(record.landing);
    if (canonical) tokens.add(`url:${canonical}`);
  }
  if (typeof record.url === "string" && looksLikeUrl(record.url)) {
    const canonical = canonicalUrl(record.url);
    if (canonical) tokens.add(`url:${canonical}`);
  }
  if (Array.isArray(record.distributions)) {
    for (const distribution of record.distributions) {
      if (!distribution || typeof distribution !== "object") continue;
      for (const key of ["key"]) {
        if (typeof distribution[key] === "string" && distribution[key].trim()) {
          tokens.add(`dkey:${distribution[key].trim()}`);
        }
      }
      for (const key of ["url", "accessUrl", "link"]) {
        if (typeof distribution[key] === "string" && looksLikeUrl(distribution[key])) {
          const canonical = canonicalUrl(distribution[key]);
          if (canonical) tokens.add(`url:${canonical}`);
        }
      }
      const socrataId = extractSocrataViewId(distribution);
      if (socrataId) tokens.add(`socrata:${socrataId}`);
    }
  }
  return tokens;
}

function provenanceEntry(record, extra = {}) {
  const entry = {
    source: record?.source ?? null,
    rawSourcePath: record?.rawSourcePath ?? null,
    publisherId: record?.publisherId ?? null,
    licenceClaim: record?.licenceClaim ? deepClone(record.licenceClaim) : null,
    harvestedAt: record?.harvestedAt ?? null,
  };
  return { ...entry, ...extra };
}

function mergeLocalizedMetadata(records) {
  const byKey = new Map();
  for (const record of records) {
    if (!Array.isArray(record?.localizedMetadata)) continue;
    for (const entry of record.localizedMetadata) {
      if (!entry || typeof entry !== "object") continue;
      const key = stableKey(entry);
      if (!byKey.has(key)) byKey.set(key, deepClone(entry));
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const lang = String(a.language ?? "").localeCompare(String(b.language ?? ""));
    if (lang !== 0) return lang;
    const title = String(a.title ?? "").localeCompare(String(b.title ?? ""));
    if (title !== 0) return title;
    const desc = String(a.description ?? "").localeCompare(String(b.description ?? ""));
    if (desc !== 0) return desc;
    return stableKey(a).localeCompare(stableKey(b));
  });
}

function mergeStringArrays(records, field) {
  const values = new Set();
  for (const record of records) {
    if (!Array.isArray(record?.[field])) continue;
    for (const item of record[field]) if (typeof item === "string") values.add(item);
  }
  return [...values].sort();
}

function mergeProvenance(records) {
  const entries = [];
  const seen = new Set();
  const push = (entry) => {
    if (!entry || typeof entry !== "object") return;
    const key = stableKey(entry);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(deepClone(entry));
  };
  for (const record of records) {
    if (Array.isArray(record?.provenance) && record.provenance.length) {
      for (const entry of record.provenance) push(entry);
    } else {
      push(provenanceEntry(record));
    }
  }
  return entries;
}

function mergeDistributions(records) {
  const seen = new Map();
  const out = [];
  for (const record of records) {
    if (!Array.isArray(record?.distributions)) continue;
    for (const distribution of record.distributions) {
      if (!distribution || typeof distribution !== "object") continue;
      const copy = deepClone(distribution);
      const identity =
        (typeof copy.key === "string" && copy.key) ||
        canonicalUrl(copy.url) ||
        canonicalUrl(copy.accessUrl) ||
        stableKey(copy);
      // Keep distinct licence claims rather than silently collapsing them.
      const key = `${identity}\u0000${stableKey(copy.licenceClaim ?? null)}`;
      if (seen.has(key)) continue;
      seen.set(key, true);
      out.push(copy);
    }
  }
  return out;
}

function mergeGroup(records) {
  const base = deepClone(records[0]);
  if (!base || typeof base !== "object") return base;
  for (const record of records.slice(1)) {
    if (!record || typeof record !== "object") continue;
    for (const field of ["key", "source", "publisherId", "language", "title", "description", "publisher", "landing", "modified", "harvestedAt", "rawSourcePath"]) {
      const current = base[field];
      if ((current === undefined || current === null || current === "") && record[field] !== undefined && record[field] !== null && record[field] !== "") {
        base[field] = deepClone(record[field]);
      }
    }
    if (!base.licenceClaim && record.licenceClaim) base.licenceClaim = deepClone(record.licenceClaim);
  }
  if (records.some((r) => Array.isArray(r?.keywords))) base.keywords = mergeStringArrays(records, "keywords");
  if (records.some((r) => Array.isArray(r?.themes))) base.themes = mergeStringArrays(records, "themes");
  if (records.some((r) => Array.isArray(r?.localizedMetadata))) {
    base.localizedMetadata = mergeLocalizedMetadata(records);
  }
  base.provenance = mergeProvenance(records);
  if (records.some((r) => Array.isArray(r?.distributions))) {
    base.distributions = mergeDistributions(records);
  }
  if (records.length > 1) {
    base.duplicates = records.slice(1).map((record) => ({
      key: record?.key ?? null,
      source: record?.source ?? null,
      publisherId: record?.publisherId ?? null,
      landing: record?.landing ?? null,
      rawSourcePath: record?.rawSourcePath ?? null,
      licenceClaim: record?.licenceClaim ? deepClone(record.licenceClaim) : null,
    }));
  }
  return base;
}

/**
 * Group and merge duplicate records using only authoritative identifiers and
 * canonical URLs. Identical titles alone never merge records.
 */
export function dedupeRecords(records) {
  if (!Array.isArray(records)) return [];
  const items = records.filter((record) => record && typeof record === "object");
  if (items.length < 2) return items.map(deepClone);

  const parent = items.map((_, index) => index);
  const find = (index) => {
    let current = index;
    while (parent[current] !== current) current = parent[current];
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = current;
      index = next;
    }
    return current;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };

  const firstByToken = new Map();
  items.forEach((record, index) => {
    for (const token of recordIdentityTokens(record)) {
      if (firstByToken.has(token)) union(firstByToken.get(token), index);
      else firstByToken.set(token, index);
    }
  });

  const groups = new Map();
  items.forEach((_, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(index);
  });

  const out = [];
  const emitted = new Set();
  items.forEach((_, index) => {
    const root = find(index);
    if (emitted.has(root)) return;
    emitted.add(root);
    const indices = groups.get(root);
    out.push(mergeGroup(indices.map((i) => items[i])));
  });
  return out;
}
