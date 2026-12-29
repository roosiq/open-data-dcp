// Portal metadata normalisers and deterministic phrase-based concept mapping.
// Metadata only: this module never reads publisher data rows and uses no Node builtins.

export const SOURCE_IDS = Object.freeze([
  "data.gov",
  "data.europa.eu",
  "open.canada.ca",
  "statcan",
  "registry",
  "huggingface",
  "kaggle",
]);

const TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];

function label(value, language = "en") {
  return { value, language };
}

function concept(id, pref, alts, extra = {}) {
  const type = id.slice(0, id.indexOf(":"));
  const prefLabels = typeof pref === "string" ? [label(pref)] : pref;
  const altLabels = (alts || []).map((x) => (typeof x === "string" ? label(x) : x));
  return {
    id,
    type,
    prefLabels,
    altLabels,
    broader: extra.broader || [],
    narrower: extra.narrower || [],
    related: extra.related || [],
    externalMatches: extra.externalMatches || [],
    evidenceNote: extra.evidenceNote || "Curated vocabulary concept for deterministic metadata mapping.",
  };
}

// Canonical fallback scheme. The harvester prefers data/ontology.json when present.
export const DEFAULT_ONTOLOGY = Object.freeze({
  id: "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1",
  version: "1.0.0",
  concepts: [
    concept("measure:name-count", "name count", [
      "baby names", "popular baby names", "top baby names", "top twenty baby names",
      "name counts", "given name count", "first name count", "counts for the top 25 baby names",
      "names", "prénoms", "prénoms de bébés",
    ], { related: ["measure:birth-count"], evidenceNote: "Counts/ranks of given names (baby-name tables)." }),
    concept("measure:birth-count", "birth count", ["live births", "number of births", "births", "birth certificates"], { related: ["measure:name-count"] }),
    concept("measure:population", "population", [
      "total population", "population total", "inhabitants", "residents", "usual residents",
      "population on 1 january", "population count", "residential population", "school population",
      { value: "population", language: "fr" }, { value: "population", language: "de" },
      { value: "Bevölkerung", language: "de" }, { value: "popolazione", language: "it" },
      { value: "población", language: "es" }, { value: "população", language: "pt" },
      { value: "bevolking", language: "nl" }, { value: "populacja", language: "pl" },
      { value: "befolkning", language: "sv" }, { value: "befolkning", language: "da" },
      { value: "väestö", language: "fi" }, { value: "populace", language: "cs" },
    ], { related: ["measure:population-change", "measure:birth-count"], evidenceNote: "Total/resident population counts." }),
    concept("measure:population-change", "population change", ["population growth", "natural population movement", "population movement", "change in population"]),
    concept("measure:unemployment-rate", "unemployment rate", [
      "jobless rate", "rate of unemployment", "unemployment percentage", "unemployment",
      { value: "taux de chômage", language: "fr" }, { value: "Arbeitslosenquote", language: "de" },
      { value: "tasso di disoccupazione", language: "it" }, { value: "tasa de desempleo", language: "es" },
    ], {
      related: ["measure:quasi-jobless-households", "measure:unemployment-count"],
      evidenceNote: "Unemployment/jobless rate; related-but-distinct from quasi-jobless households.",
    }),
    concept("measure:quasi-jobless-households", "quasi-jobless households", [
      "quasi-jobless household", "jobless households", "jobless household rate",
    ], {
      related: ["measure:unemployment-rate"],
      evidenceNote: "Distinct from unemployment rate; never an altLabel of unemployment-rate.",
    }),
    concept("measure:unemployment-count", "unemployment count", [
      "unemployment insurance initial claims", "initial claims", "unemployment claims",
      "unemployed persons", "unemployment level", "unemployment insurance recipients",
    ], { related: ["measure:unemployment-rate"] }),
    concept("measure:air-quality-index", "air quality index", ["air quality", "AQI"], {
      related: ["measure:air-pollutant-concentration"],
      evidenceNote: "Air-quality summary measurement.",
    }),
    concept("measure:air-pollutant-concentration", "air pollutant concentration", [
      "air pollution", "ozone", "carbon monoxide", "particulate matter", "particulate pollution",
      "pollutant concentration", "air quality maintenance area", "sulphur dioxide", "nitrogen dioxide",
    ], { related: ["measure:air-quality-index"] }),
    concept("measure:gdp-per-capita", "GDP per capita", ["gdp per capita", "gross domestic product per capita", "gdp per capita (current us$)"]),

    concept("dimension:sex-girls", "girls", ["female", "females", "girl", "girls' names", "girl names", "filles", "féminin"]),
    concept("dimension:sex-boys", "boys", ["male", "males", "boy", "boy names", "garçons", "masculin"]),
    concept("dimension:sex", "sex", ["gender"]),
    concept("dimension:age", "age", ["age group", "age groups"]),
    concept("dimension:country", "country", ["countries", "nation"]),
    concept("dimension:year", "year", ["calendar year"]),

    concept("unit:count", "count", ["counts", "number", "number of", "persons", "people", "inhabitants", "residents", "births"]),
    concept("unit:persons", "persons", ["people", "inhabitants", "residents", "population"]),
    concept("unit:percentage", "percentage", ["percent", "rate", "%"]),
    concept("unit:currency", "currency", ["usd", "dollars", "current us$"]),

    concept("geography:ca-ns", "Nova Scotia", ["Nouvelle-Écosse", "NS", "N.S."]),
    concept("geography:us-ca", "California", ["Calif.", "CA"]),
    concept("geography:us", "United States", ["USA", "U.S.", "US", "United States of America"]),
    concept("geography:ca", "Canada", ["Canadian"]),
    concept("geography:de", "Germany", ["Deutschland", "Allemagne", "German"]),
    concept("geography:fr", "France", ["French", "Frankreich"]),
    concept("geography:europe", "Europe", ["European", "EUROPE", "European Union", "EU", "EU27"]),
    concept("geography:uk", "United Kingdom", ["Great Britain", "UK"]),
    concept("geography:it", "Italy", ["Italia", "Italian"]),
    concept("geography:es", "Spain", ["España", "Spanish"]),
    concept("geography:mt", "Malta", ["Maltese"]),

    concept("period:year", "year", ["annual", "yearly", "by year", "per year"]),
    concept("period:point-in-time", "point in time", ["as at", "on 1 january", "1 january", "as of"]),
    concept("period:quarter", "quarter", ["quarterly"]),
    concept("period:month", "month", ["monthly"]),

    concept("population:live-births", "live births", ["births", "birth certificates"]),
    concept("population:residents", "residents", ["population", "inhabitants", "usual residents"]),
    concept("population:households", "households", ["household", "families"]),
    concept("population:labor-force", "labor force", ["labour force", "workforce", "employment"]),
    concept("population:babies", "babies", ["infants", "children"]),

    concept("rowMeaning:ranked-name-count", "ranked baby name count", ["rank", "ranks and counts", "top 25 baby names", "most popular baby names", "top twenty baby names"]),
    concept("rowMeaning:population-estimate", "population estimate", ["population on 1 january", "population estimate"]),
    concept("rowMeaning:unemployment-rate-observation", "unemployment rate observation", ["unemployment rate", "jobless rate"]),
    concept("rowMeaning:air-quality-measurement", "air quality measurement", ["air quality", "air pollutant concentration"]),
  ],
});

export function normalizeScheme(scheme = DEFAULT_ONTOLOGY) {
  const raw = scheme && Array.isArray(scheme.concepts) ? scheme : DEFAULT_ONTOLOGY;
  const concepts = raw.concepts.map((c) => {
    const prefLabels = toLabels(c.prefLabels ?? c.prefLabel);
    const altLabels = toAltLabels(c.altLabels ?? c.altLabel);
    return {
      id: c.id,
      type: c.type || c.id.slice(0, c.id.indexOf(":")),
      prefLabels,
      altLabels,
      broader: Array.isArray(c.broader) ? c.broader : [],
      narrower: Array.isArray(c.narrower) ? c.narrower : [],
      related: Array.isArray(c.related) ? c.related : [],
      externalMatches: Array.isArray(c.externalMatches) ? c.externalMatches : [],
      evidenceNote: c.evidenceNote || "",
    };
  });
  return { id: raw.id || "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1", version: String(raw.version || "1.0.0"), concepts };
}

function toLabels(v) {
  if (!v) return [];
  if (typeof v === "string") return [label(v)];
  if (Array.isArray(v)) return v.filter((x) => x && x.value != null).map((x) => ({ value: String(x.value), language: x.language || "en" }));
  if (typeof v === "object") {
    const out = [];
    for (const [language, value] of Object.entries(v)) {
      if (Array.isArray(value)) for (const x of value) if (x != null) out.push({ value: String(x), language });
      else if (value != null) out.push({ value: String(value), language });
    }
    return out;
  }
  return [];
}

function toAltLabels(v) {
  if (!v) return [];
  if (typeof v === "string") return [label(v)];
  if (Array.isArray(v)) return v.filter((x) => x && x.value != null).map((x) => ({ value: String(x.value), language: x.language || "en" }));
  if (typeof v === "object") {
    const out = [];
    for (const [language, value] of Object.entries(v)) {
      if (Array.isArray(value)) for (const x of value) if (x != null) out.push({ value: String(x), language });
      else if (value != null) out.push({ value: String(value), language });
    }
    return out;
  }
  return [];
}

const BCP47 = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;
function validLanguage(v) {
  if (typeof v !== "string" || !v.trim()) return null;
  const s = v.trim();
  return BCP47.test(s) ? s : null;
}

function sanitizeHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[")) return null;
  if (!host.includes(".")) return null;
  if (url.port && url.port !== "443") return null;
  return url.toString();
}

function firstUrl(v) {
  if (!v) return null;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    for (const x of v) { const u = firstUrl(x); if (u) return u; }
    return null;
  }
  if (typeof v === "object") return firstUrl(v.resource || v.access_url || v.url || v.download_url || v.id || null);
  return null;
}

function firstString(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    for (const x of v) { const s = firstString(x); if (s) return s; }
    return "";
  }
  if (typeof v === "object") {
    if (typeof v.en === "string") return v.en;
    if (typeof v.label === "string") return v.label;
    if (typeof v.name === "string") return v.name;
    if (typeof v.title === "string") return v.title;
    for (const x of Object.values(v)) { const s = firstString(x); if (s) return s; }
  }
  return "";
}

function stringArray(v) {
  if (v == null) return [];
  if (typeof v === "string") return v.split(/;\s*/).map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.flatMap((x) => stringArray(x));
  if (typeof v === "object") {
    if (Array.isArray(v.label) || typeof v.label === "string") return stringArray(v.label);
    return Object.values(v).flatMap((x) => stringArray(x));
  }
  return [String(v)];
}

function uniqStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const s of arr) {
    if (typeof s !== "string" || !s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function hashKey(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 16777619);
    h2 ^= c; h2 = Math.imul(h2, 2246822519);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Licence normalisation (self-contained fallback; src/questions/licence.js may replace it)
// ---------------------------------------------------------------------------

const OPEN_LICENCES = [
  {
    id: "CC0-1.0", labels: ["cc0", "cc0-1.0", "creative commons zero", "public domain dedication"],
    urls: ["creativecommons.org/publicdomain/zero/1.0", "spdx.org/licenses/cc0-1.0"],
    rawIds: ["cc0", "cc0-1.0"], normalizedId: "CC0-1.0",
    url: "https://spdx.org/licenses/CC0-1.0", evidenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    commercial: true, shareAlike: false, status: "confirmed-open",
  },
  {
    id: "CC-BY-4.0", labels: ["creative commons attribution 4.0", "cc by 4.0", "cc-by-4.0"],
    urls: ["creativecommons.org/licenses/by/4.0", "spdx.org/licenses/cc-by-4.0"],
    rawIds: ["cc-by-4.0", "cc_by_4_0", "cc-by-4"], normalizedId: "CC-BY-4.0",
    url: "https://spdx.org/licenses/CC-BY-4.0", evidenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    commercial: true, shareAlike: false, status: "confirmed-open",
  },
  {
    id: "OGL-Canada-2.0", labels: ["open government licence - canada", "open government licence – canada", "open government licence canada"],
    urls: ["open.canada.ca/en/open-government-licence-canada"],
    rawIds: ["ca-ogl-lgo", "ogl-canada-2.0", "ogl-canada"], normalizedId: "OGL-Canada-2.0",
    url: "https://open.canada.ca/en/open-government-licence-canada", evidenceUrl: "https://open.canada.ca/en/open-government-licence-canada",
    commercial: true, shareAlike: false, status: "confirmed-open",
  },
  {
    id: "ns-oglns", labels: ["nova scotia open government licence", "open government licence – nova scotia", "open government licence - nova scotia"],
    urls: ["novascotia.ca/opendata/licence.asp", "support.novascotia.ca/services/open-data-portal-licence"],
    rawIds: ["ns-oglns", "ogl_nova_scotia", "ogl-novascotia"], normalizedId: "ns-oglns",
    url: "https://novascotia.ca/opendata/licence.asp", evidenceUrl: "https://novascotia.ca/opendata/licence.asp",
    commercial: true, shareAlike: false, status: "confirmed-open",
  },
  {
    id: "OGL-UK-3.0", labels: ["open government licence v3.0", "open government licence v3"],
    urls: ["nationalarchives.gov.uk/doc/open-government-licence/version/3"],
    rawIds: ["ogl-uk-3.0", "ogl-uk"], normalizedId: "OGL-UK-3.0",
    url: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/", evidenceUrl: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    commercial: true, shareAlike: false, status: "confirmed-open",
  },
  {
    id: "PD", labels: ["public domain", "natural earth public domain"],
    urls: ["naturalearthdata.com/about/terms-of-use"],
    rawIds: ["pd", "public-domain"], normalizedId: "PD",
    url: "https://www.naturalearthdata.com/about/terms-of-use/", evidenceUrl: "https://www.naturalearthdata.com/about/terms-of-use/",
    commercial: true, shareAlike: false, status: "confirmed-open",
  },
];

function matchesKnown(rawId, rawLabel, rawUrl) {
  const id = rawId.toLowerCase().trim();
  const lbl = rawLabel.toLowerCase().trim();
  const url = rawUrl.toLowerCase().trim();
  for (const k of OPEN_LICENCES) {
    if (id && k.rawIds.includes(id)) return k;
    if (lbl && k.labels.some((l) => lbl === l || lbl.includes(l))) return k;
    if (url && k.urls.some((u) => url.includes(u))) return k;
  }
  return null;
}

function looksIneligible(rawId, rawLabel) {
  const s = `${rawId} ${rawLabel}`.toLowerCase();
  return /(non[- ]?commercial|academic and other non-commercial|no[- ]?derivatives|all rights reserved|forbidden|proprietary)/.test(s);
}

export function normalizeLicenceClaim(raw, evidenceUrl, context = {}) {
  const checkedAt = context.checkedAt || new Date().toISOString();
  const source = context.source || null;
  const level = context.level || "source-metadata";
  const obj = raw && typeof raw === "object" ? raw : { rawId: typeof raw === "string" ? raw : "" };
  const rawId = clean(obj.rawId ?? obj.id ?? obj.licenseId ?? obj.raw ?? "");
  const rawLabel = clean(obj.rawLabel ?? obj.label ?? obj.name ?? obj.title ?? "");
  const rawLanguage = validLanguage(obj.rawLanguage ?? obj.language ?? null);
  const suppliedUrl = obj.url ?? obj.termsLink ?? obj.resource ?? obj.license_url ?? (/^https?:\/\//i.test(rawId) ? rawId : null);
  const cleanSupplied = typeof suppliedUrl === "string" ? sanitizeHttpsUrl(suppliedUrl) : (typeof suppliedUrl === "string" && suppliedUrl.startsWith("http://") ? null : null);
  const httpUpgraded = typeof suppliedUrl === "string" && suppliedUrl.startsWith("http://") ? sanitizeHttpsUrl(suppliedUrl.replace(/^http:\/\//i, "https://")) : null;
  const rawUrl = cleanSupplied || httpUpgraded;
  const evCandidate = sanitizeHttpsUrl(evidenceUrl) || sanitizeHttpsUrl(typeof evidenceUrl === "string" && evidenceUrl.startsWith("http://") ? evidenceUrl.replace(/^http:\/\//i, "https://") : null);

  const known = matchesKnown(rawId, rawLabel, rawUrl || cleanSupplied || "");
  if (known) {
    return {
      rawId, rawLabel, rawLanguage, level, source,
      normalizedId: known.normalizedId,
      url: rawUrl && known.urls.some((u) => rawUrl.includes(u)) ? rawUrl : known.url,
      commercial: known.commercial,
      shareAlike: known.shareAlike,
      status: known.status,
      evidenceUrl: evCandidate || (rawUrl && known.urls.some((u) => rawUrl.includes(u)) ? rawUrl : known.evidenceUrl),
      evidenceNote: `Matched known open licence ${known.id}; commercial reuse permitted, attribution/share-alike disclosed.`,
      checkedAt,
    };
  }
  if (obj.commercial === false || looksIneligible(rawId, rawLabel)) {
    return {
      rawId, rawLabel, rawLanguage, level, source,
      normalizedId: rawId || "LicenseRef-Ineligible",
      url: rawUrl || evCandidate || null,
      commercial: false,
      shareAlike: typeof obj.shareAlike === "boolean" ? obj.shareAlike : null,
      status: "ineligible",
      evidenceUrl: evCandidate || rawUrl || null,
      evidenceNote: "Publisher terms indicate non-commercial, no-derivatives, or otherwise ineligible use.",
      checkedAt,
    };
  }
  return {
    rawId, rawLabel, rawLanguage, level, source,
    normalizedId: null,
    url: rawUrl || null,
    commercial: null,
    shareAlike: null,
    status: "unknown",
    evidenceUrl: evCandidate || rawUrl || null,
    evidenceNote: rawId || rawLabel || rawUrl ? "Licence value did not match a confirmed open licence rule." : "No licence recorded in this object's metadata.",
    checkedAt,
  };
}

function clean(v) {
  return typeof v === "string" ? v : (v == null ? "" : String(v));
}

// ---------------------------------------------------------------------------
// Deterministic phrase mapping
// ---------------------------------------------------------------------------

const normText = (s) => String(s).normalize("NFKC").toLowerCase();

function isBoundaryChar(ch) {
  return Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
}

function findPhrase(haystack, phrase) {
  if (!phrase) return -1;
  const h = normText(haystack);
  const p = normText(phrase);
  if (!p) return -1;
  const needsCase = [...phrase].some((c) => /\p{Lu}/u.test(c)) && phrase.replace(/[^\p{L}\p{N}]/gu, "").length <= 3;
  const source = needsCase ? String(haystack).normalize("NFKC") : h;
  const needle = needsCase ? String(phrase).normalize("NFKC") : p;
  let idx = source.indexOf(needle);
  while (idx >= 0) {
    const before = source[idx - 1];
    const after = source[idx + needle.length];
    if (!isBoundaryChar(before) && !isBoundaryChar(after)) return idx;
    idx = source.indexOf(needle, idx + 1);
  }
  return -1;
}

function quoteAround(text, idx, len) {
  const s = String(text);
  if (!Number.isFinite(idx) || idx < 0) return s.slice(0, Math.min(200, s.length));
  if (s.length <= 200) return s;
  const start = Math.max(0, idx - 60);
  const end = Math.min(s.length, Math.max(idx + len + 120, start + 200));
  const slice = s.slice(start, end);
  const trimmed = slice.trim();
  if (trimmed.length <= 200) return trimmed;
  return s.slice(idx, Math.min(s.length, idx + 200));
}

function textFieldsForRecord(record) {
  const fields = [];
  const out = [];
  const push = (value, sourcePath, language) => {
    if (typeof value !== "string" || !value.trim()) return;
    out.push({ text: value, sourcePath, language: validLanguage(language) });
  };
  push(record.title, "title", record.language);
  push(record.description, "description", record.language);
  (record.keywords || []).forEach((k, i) => push(k, `keywords[${i}]`, record.language));
  (record.themes || []).forEach((k, i) => push(k, `themes[${i}]`, record.language));
  push(record.publisher, "publisher", record.language);
  (record.localizedMetadata || []).forEach((m, i) => {
    push(m.title, `localizedMetadata[${i}].title`, m.language);
    push(m.description, `localizedMetadata[${i}].description`, m.language);
    (m.keywords || []).forEach((k, j) => push(k, `localizedMetadata[${i}].keywords[${j}]`, m.language));
    push(m.publisher, `localizedMetadata[${i}].publisher`, m.language);
  });
  fields.push(...out);
  return fields;
}

function textFieldsForDistribution(dist) {
  const out = [];
  const push = (value, sourcePath, language) => {
    if (typeof value !== "string" || !value.trim()) return;
    out.push({ text: value, sourcePath, language: validLanguage(language) });
  };
  push(dist.title, "title", dist.language);
  push(dist.description, "description", dist.language);
  (dist.localizedMetadata || []).forEach((m, i) => {
    push(m.title, `localizedMetadata[${i}].title`, m.language);
    push(m.description, `localizedMetadata[${i}].description`, m.language);
    (m.keywords || []).forEach((k, j) => push(k, `localizedMetadata[${i}].keywords[${j}]`, m.language));
  });
  (dist.columns || []).forEach((col, i) => {
    push(col.name, `columns[${i}].name`, dist.language);
    push(col.description, `columns[${i}].description`, dist.language);
  });
  return out;
}

function indexScheme(scheme) {
  const normalized = normalizeScheme(scheme);
  const entries = [];
  for (const c of normalized.concepts) {
    for (const l of c.prefLabels) entries.push({ conceptId: c.id, type: c.type, phrase: l.value, language: l.language, alias: false });
    for (const l of c.altLabels) entries.push({ conceptId: c.id, type: c.type, phrase: l.value, language: l.language, alias: true });
  }
  entries.sort((a, b) => b.phrase.length - a.phrase.length || a.conceptId.localeCompare(b.conceptId) || a.phrase.localeCompare(b.phrase));
  return { scheme: normalized, entries };
}

function resolveMappings(fields, schemeInfo, options = {}) {
  const { scheme, entries } = schemeInfo;
  const validIds = new Set(scheme.concepts.map((c) => c.id));
  const found = new Map();
  for (const field of fields) {
    for (const entry of entries) {
      if (found.has(entry.conceptId)) continue;
      const idx = findPhrase(field.text, entry.phrase);
      if (idx < 0) continue;
      if (entry.type === "measure" && entry.conceptId === "measure:unemployment-rate") {
        const lower = normText(field.text);
        if (/unemployment insurance|initial claims|unemployment claims/.test(lower) && !/unemployment rate|jobless rate/.test(lower)) continue;
      }
      if (entry.type === "measure" && entry.conceptId === "measure:unemployment-count") {
        const lower = normText(field.text);
        if (!/initial claims|unemployment claims|unemployment insurance|unemployed persons|unemployment level|unemployment insurance recipients/.test(lower)) continue;
      }
      if (entry.conceptId === "measure:name-count" && entry.phrase === "names") {
        const lower = normText(field.text);
        if (!/baby|first name|given name|prénom|top twenty|top 25/.test(lower)) continue;
      }
      found.set(entry.conceptId, {
        conceptType: entry.type,
        relation: "same",
        conceptId: entry.conceptId,
        evidence: {
          quote: quoteAround(field.text, idx, entry.phrase.length),
          quoteLanguage: field.language,
          sourcePath: field.sourcePath,
          retrievedAt: options.retrievedAt || new Date().toISOString(),
        },
        confidenceRule: entry.alias ? "lexicon-exact-v1" : "lexicon-exact-v1",
      });
    }
  }
  const byType = Object.fromEntries(TYPES.map((t) => [t, []]));
  for (const [conceptId, mapping] of [...found.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!validIds.has(conceptId)) continue;
    byType[mapping.conceptType].push(mapping);
  }
  for (const t of TYPES) {
    if (byType[t].length) continue;
    if (t === "rowMeaning" && options.tabularHint === "non-tabular") {
      byType[t].push({
        conceptType: t, relation: "not-applicable", conceptId: null, evidence: null,
        confidenceRule: "non-tabular-format-v1",
      });
    } else {
      byType[t].push({
        conceptType: t, relation: "unresolved", conceptId: null, evidence: null,
        confidenceRule: "no-lexicon-evidence-v1",
      });
    }
  }
  return byType;
}

export function mapMetadata(record, scheme = DEFAULT_ONTOLOGY, options = {}) {
  const info = options._schemeInfo || indexScheme(scheme);
  return resolveMappings(textFieldsForRecord(record), info, { retrievedAt: options.retrievedAt || record.harvestedAt, tabularHint: "unknown" });
}

export function mapDistributionMetadata(dist, scheme = DEFAULT_ONTOLOGY, options = {}) {
  const info = options._schemeInfo || indexScheme(scheme);
  return resolveMappings(textFieldsForDistribution(dist), info, { retrievedAt: options.retrievedAt || new Date().toISOString(), tabularHint: dist.tabularHint || "unknown" });
}

// ---------------------------------------------------------------------------
// Field helpers and portal normalisers
// ---------------------------------------------------------------------------

function tabularHint(format, mediaType) {
  const f = `${format || ""} ${mediaType || ""}`.toLowerCase();
  if (!f.trim()) return "unknown";
  if (/(pdf|html|htm|map|png|jpe?g|gif|rdf|rss|xml)/.test(f) && !/(xlsx|xls|csv|json|xml spreadsheet)/.test(f)) return "non-tabular";
  if (/(csv|tsv|json|geojson|excel|xlsx|xls|ods|spreadsheet|vnd\.ms-excel|text\/csv|application\/json|application\/geo\+json)/.test(f)) return "tabular";
  return "unknown";
}

function localizedLanguageEntry(map, lang, values) {
  const language = validLanguage(lang);
  if (!language && lang != null && lang !== "") return null;
  const entry = { language: language || null };
  if (values.title) entry.title = values.title;
  if (values.description) entry.description = values.description;
  if (values.keywords && values.keywords.length) entry.keywords = values.keywords;
  if (values.publisher) entry.publisher = values.publisher;
  return Object.keys(entry).length > 1 ? entry : null;
}

function normalizeDist(source, recordKey, rawDist, index, harvestedAt, schemeInfo, options) {
  const dist = {
    key: rawDist.key || `${source}:${recordKey}:${index}`,
    recordKey,
    language: validLanguage(rawDist.language) || null,
    title: clean(rawDist.title),
    description: clean(rawDist.description),
    localizedMetadata: rawDist.localizedMetadata || [],
    format: rawDist.format || null,
    mediaType: rawDist.mediaType || null,
    url: rawDist.url == null ? null : sanitizeHttpsUrl(rawDist.url),
    accessUrl: rawDist.accessUrl == null ? null : sanitizeHttpsUrl(rawDist.accessUrl),
    modified: rawDist.modified || null,
    licenceClaim: normalizeLicenceClaim(rawDist.licenceRaw || {}, rawDist.licenceEvidenceUrl || null, {
      checkedAt: harvestedAt, level: "distribution", source,
    }),
    columns: Array.isArray(rawDist.columns) ? rawDist.columns : [],
    conceptMappings: {},
    tabularHint: tabularHint(rawDist.format, rawDist.mediaType),
  };
  const drops = [];
  if (rawDist.url && !dist.url) drops.push({ reason: "non-https-url", field: "url", recordKey, distributionKey: dist.key });
  if (rawDist.accessUrl && !dist.accessUrl) drops.push({ reason: "non-https-url", field: "accessUrl", recordKey, distributionKey: dist.key });
  dist.conceptMappings = mapDistributionMetadata(dist, schemeInfo.scheme, { retrievedAt: harvestedAt, _schemeInfo: schemeInfo });
  return { dist, drops };
}

function finalizeRecord(rec, harvestedAt, schemeInfo) {
  rec.key = clean(rec.key);
  rec.source = clean(rec.source);
  rec.publisherId = rec.publisherId == null ? null : clean(rec.publisherId);
  rec.language = validLanguage(rec.language);
  rec.title = clean(rec.title);
  rec.description = clean(rec.description);
  rec.localizedMetadata = Array.isArray(rec.localizedMetadata) ? rec.localizedMetadata : [];
  rec.publisher = clean(rec.publisher);
  rec.landing = rec.landing == null ? null : sanitizeHttpsUrl(rec.landing);
  rec.keywords = Array.isArray(rec.keywords) ? rec.keywords : [];
  rec.themes = Array.isArray(rec.themes) ? rec.themes : [];
  rec.modified = rec.modified || null;
  rec.provenance = Array.isArray(rec.provenance) ? rec.provenance : [];
  rec.distributions = Array.isArray(rec.distributions) ? rec.distributions : [];
  const seenDistKeys = new Set();
  for (const dist of rec.distributions) {
    if (!dist || typeof dist !== "object") continue;
    if (seenDistKeys.has(dist.key)) {
      let suffix = 2;
      let candidate = `${dist.key}:${suffix}`;
      while (seenDistKeys.has(candidate)) candidate = `${dist.key}:${++suffix}`;
      dist.key = candidate;
    }
    seenDistKeys.add(dist.key);
  }
  rec.harvestedAt = harvestedAt;
  rec.rawSourcePath = clean(rec.rawSourcePath);
  rec.conceptMappings = mapMetadata(rec, schemeInfo.scheme, { retrievedAt: harvestedAt, _schemeInfo: schemeInfo });
  if (!rec.licenceClaim) {
    rec.licenceClaim = normalizeLicenceClaim({}, null, { checkedAt: harvestedAt, level: "record", source: rec.source });
  }
  return rec;
}

export function normalizeRecord(source, raw, harvestedAt, options = {}) {
  const schemeInfo = options._schemeInfo || indexScheme(options.scheme || DEFAULT_ONTOLOGY);
  const retrievedAt = harvestedAt || new Date().toISOString();
  const src = canonicalSource(source);
  let record;
  if (src === "data.gov") record = normalizeDataGov(raw || {}, retrievedAt, schemeInfo, options);
  else if (src === "open.canada.ca") record = normalizeOpenCanada(raw || {}, retrievedAt, schemeInfo, options);
  else if (src === "data.europa.eu") record = normalizeDataEuropa(raw || {}, retrievedAt, schemeInfo, options);
  else if (src === "statcan") record = normalizeStatcan(raw || {}, retrievedAt, schemeInfo, options);
  else if (src === "registry") record = normalizeRegistry(raw || {}, retrievedAt, schemeInfo, options);
  else if (src === "huggingface") record = normalizeHuggingFace(raw || {}, retrievedAt, schemeInfo, options);
  else if (src === "kaggle") record = normalizeKaggle(raw || {}, retrievedAt, schemeInfo, options);
  else throw new Error(`Unsupported catalog source: ${source}`);
  const drops = record.__drops || [];
  finalizeRecord(record, retrievedAt, schemeInfo);
  Object.defineProperty(record, "__drops", { value: drops, enumerable: false, configurable: true });
  return record;
}

export function canonicalSource(source) {
  const s = clean(source).toLowerCase();
  if (s === "data.gov" || s === "datagov") return "data.gov";
  if (s === "data.europa.eu" || s === "europa" || s === "dataeuropa") return "data.europa.eu";
  if (s === "open.canada.ca" || s === "canada" || s === "opencanada") return "open.canada.ca";
  if (s === "statcan" || s === "statistics canada") return "statcan";
  if (s === "registry" || s === "local") return "registry";
  if (s === "huggingface" || s === "hugging face" || s === "hf") return "huggingface";
  if (s === "kaggle") return "kaggle";
  return source;
}

function normalizeDataGov(raw, harvestedAt, schemeInfo, options) {
  const dcat = raw.dcat || {};
  const slug = clean(raw.slug || dcat.identifier || raw.identifier || hashKey(clean(raw.title)));
  const publisherId = clean(raw.identifier || slug);
  const title = clean(raw.title || dcat.title);
  const description = clean(raw.description || dcat.description);
  const publisher = firstString(raw.publisher) || firstString(dcat.publisher?.name) || firstString(raw.organization?.name || raw.organization?.title);
  const keywords = uniqStrings([...stringArray(raw.keyword), ...stringArray(dcat.keyword)]);
  const themes = uniqStrings([...stringArray(raw.theme), ...stringArray(dcat.theme)]);
  const language = validLanguage(firstString(dcat.language) || (typeof raw.language === "string" ? raw.language : ""));
  const landingRaw = firstUrl(dcat.landingPage) || (slug ? `https://catalog.data.gov/dataset/${slug}` : "https://catalog.data.gov/");
  const licenseRaw = dcat.license || raw.license || "";
  const licenceRaw = { rawId: clean(licenseRaw), rawLabel: "", url: clean(licenseRaw), rawLanguage: language };
  const licenceClaim = normalizeLicenceClaim(licenceRaw, typeof licenseRaw === "string" && licenseRaw.startsWith("https:") ? licenseRaw : null, {
    checkedAt: harvestedAt, level: "record", source: "data.gov",
  });
  const drops = [];
  const rawDists = Array.isArray(dcat.distribution) ? dcat.distribution : [];
  if (rawDists.length > 20) drops.push({ reason: "distribution-cap", field: "distributions", recordKey: `data.gov:${slug}`, count: rawDists.length - 20 });
  const distributions = [];
  rawDists.slice(0, 20).forEach((d, i) => {
    const urlRaw = d.downloadURL || "";
    const accessRaw = d.accessURL || "";
    const distId = clean(d.identifier) || hashKey(`${urlRaw}|${accessRaw}|${clean(d.title)}|${i}`);
    const distLicence = d.license ? { rawId: clean(d.license), rawLabel: "", url: clean(d.license), rawLanguage: language } : {};
    const rawDist = {
      key: `data.gov:${slug}:${distId}`,
      language,
      title: firstString(d.title) || "",
      description: firstString(d.description) || "",
      format: firstString(d.format) || null,
      mediaType: firstString(d.mediaType) || null,
      url: urlRaw || null,
      accessUrl: accessRaw || null,
      modified: d.modified || null,
      licenceRaw: distLicence,
      licenceEvidenceUrl: typeof d.license === "string" && d.license.startsWith("https:") ? d.license : null,
      columns: Array.isArray(d.columns) ? d.columns : [],
    };
    const { dist, drops: dd } = normalizeDist("data.gov", `data.gov:${slug}`, rawDist, i, harvestedAt, schemeInfo, options);
    drops.push(...dd);
    distributions.push(dist);
  });
  return {
    __drops: drops,
    key: `data.gov:${slug}`,
    source: "data.gov",
    publisherId,
    language,
    title,
    description,
    localizedMetadata: [],
    publisher,
    landing: landingRaw,
    keywords,
    themes,
    modified: dcat.modified || raw.last_harvested_date || raw.modified || null,
    licenceClaim,
    provenance: [{ source: "data.gov", rawSourcePath: `https://catalog.data.gov/dataset/${slug}`, publisherId, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions,
    rawSourcePath: `https://catalog.data.gov/dataset/${slug}`,
  };
}

function translationAllowed(details, lang) {
  const d = details && details[lang];
  if (d && d.machine_translated === true) return false;
  return true;
}

function localizedMapFromObject(map, allowedFn) {
  const out = {};
  if (!map) return out;
  if (typeof map === "string") { out.en = map; return out; }
  if (typeof map !== "object" || Array.isArray(map)) return out;
  for (const [lang, value] of Object.entries(map)) {
    if (allowedFn && !allowedFn(lang)) continue;
    const s = firstString(value);
    if (!s) continue;
    const l = validLanguage(lang);
    if (l) out[l] = s;
  }
  return out;
}

function normalizeOpenCanada(raw, harvestedAt, schemeInfo, options) {
  const id = clean(raw.id || raw.name || hashKey(clean(raw.title)));
  const titleTranslated = raw.title_translated && typeof raw.title_translated === "object" && !Array.isArray(raw.title_translated) ? raw.title_translated : null;
  const notesTranslated = raw.notes_translated && typeof raw.notes_translated === "object" && !Array.isArray(raw.notes_translated) ? raw.notes_translated : null;
  const keywordsRaw = raw.keywords;
  let primaryLang = validLanguage(raw.language) || (titleTranslated && titleTranslated.en ? "en" : (keywordsRaw && typeof keywordsRaw === "object" && !Array.isArray(keywordsRaw) && keywordsRaw.en ? "en" : null));
  if (!primaryLang) {
    const firstLang = titleTranslated ? Object.keys(titleTranslated).map(validLanguage).find(Boolean) : null;
    primaryLang = firstLang || null;
  }
  const title = clean(raw.title || (titleTranslated && (titleTranslated[primaryLang] || titleTranslated.en)));
  const description = clean(raw.notes || (notesTranslated && (notesTranslated[primaryLang] || notesTranslated.en)));
  let keywords = [];
  if (keywordsRaw && typeof keywordsRaw === "object" && !Array.isArray(keywordsRaw)) {
    keywords = uniqStrings(stringArray(keywordsRaw[primaryLang] || keywordsRaw.en || []));
  } else {
    keywords = uniqStrings(stringArray(keywordsRaw));
  }
  const couldNotHaveLangs = new Set([primaryLang].filter(Boolean));
  const localizedByLang = {};
  const addLoc = (lang, field, value) => {
    const l = validLanguage(lang);
    if (!l || couldNotHaveLangs.has(l)) return;
    if (!value) return;
    localizedByLang[l] = localizedByLang[l] || {};
    if (field === "keywords") localizedByLang[l].keywords = uniqStrings(stringArray(value));
    else localizedByLang[l][field] = firstString(value);
  };
  if (titleTranslated) for (const [lang, val] of Object.entries(titleTranslated)) addLoc(lang, "title", val);
  if (notesTranslated) for (const [lang, val] of Object.entries(notesTranslated)) addLoc(lang, "description", val);
  if (keywordsRaw && typeof keywordsRaw === "object" && !Array.isArray(keywordsRaw)) for (const [lang, val] of Object.entries(keywordsRaw)) addLoc(lang, "keywords", val);
  const localizedMetadata = Object.entries(localizedByLang).sort(([a], [b]) => a.localeCompare(b))
    .map(([lang, vals]) => localizedLanguageEntry(localizedByLang, lang, vals)).filter(Boolean);
  const publisher = clean(raw.organization?.title || raw.organization?.name || raw.publisher || "");
  const landing = `https://open.canada.ca/data/en/dataset/${encodeURIComponent(clean(raw.name || id))}`;
  const themes = uniqStrings([...stringArray(raw.topic_category), ...stringArray(raw.subject)]);
  const licenceClaim = normalizeLicenceClaim({
    rawId: clean(raw.license_id), rawLabel: clean(raw.license_title), url: clean(raw.license_url), rawLanguage: primaryLang,
  }, sanitizeHttpsUrl(raw.license_url) || sanitizeHttpsUrl(String(raw.license_url || "").replace(/^http:\/\//i, "https://")), {
    checkedAt: harvestedAt, level: "record", source: "open.canada.ca",
  });
  const drops = [];
  const rawResources = Array.isArray(raw.resources) ? raw.resources : [];
  if (rawResources.length > 20) drops.push({ reason: "distribution-cap", field: "distributions", recordKey: `open.canada.ca:${id}`, count: rawResources.length - 20 });
  const distributions = [];
  rawResources.slice(0, 20).forEach((r, i) => {
    const resourceUrl = clean(r.url);
    const socrata = r._socrata || null;
    let viewId = null;
    const m = resourceUrl.match(/\/api\/views\/([a-z0-9-]+)/i);
    if (m) viewId = m[1];
    const urlRaw = resourceUrl;
    const socrataDesc = socrata && typeof socrata.description === "string" ? socrata.description : "";
    const socrataCols = socrata && Array.isArray(socrata.columns) ? socrata.columns.map((c) => ({
      name: clean(c.fieldName || c.name), title: clean(c.name), dataType: clean(c.dataTypeName), description: clean(c.description || ""),
    })) : [];
    let format = clean(r.format) || null;
    if (format === "other" && socrata) format = "CSV";
    const mediaType = clean(r.mimetype) || (format === "CSV" ? "text/csv" : null);
    const distLicence = {};
    if (r.license_id) {
      distLicence.rawId = clean(r.license_id);
      distLicence.rawLabel = clean(r.license_title || r.license_id);
      distLicence.url = clean(r.license_url || "");
      distLicence.rawLanguage = validLanguage(r.language) || primaryLang;
    } else if (socrata && (socrata.license || socrata.licenseId)) {
      const lic = socrata.license || {};
      distLicence.rawId = clean(socrata.licenseId || lic.id || lic.name);
      distLicence.rawLabel = clean(lic.name || lic.label || socrata.licenseId);
      const terms = lic.termsLink || lic.url || "";
      distLicence.url = typeof terms === "string" && terms.startsWith("http://") ? terms.replace(/^http:\/\//i, "https://") : clean(terms);
      distLicence.rawLanguage = primaryLang;
    }
    const distLang = validLanguage(r.language) || primaryLang;
    const rawDist = {
      key: viewId ? `socrata:${viewId}` : `open.canada.ca:${clean(r.id || hashKey(`${resourceUrl}|${i}`))}`,
      language: distLang,
      title: clean(r.name || r.name_translated?.en || r.name_translated?.[primaryLang] || ""),
      description: clean(r.description || socrataDesc),
      format,
      mediaType,
      url: urlRaw || null,
      accessUrl: null,
      modified: r.last_modified || r.metadata_modified || (socrata && socrata.viewLastModified ? new Date(socrata.viewLastModified * 1000).toISOString() : null),
      licenceRaw: distLicence,
      licenceEvidenceUrl: distLicence.url || null,
      columns: socrataCols.length ? socrataCols : (Array.isArray(r.columns) ? r.columns : []),
    };
    const { dist, drops: dd } = normalizeDist("open.canada.ca", `open.canada.ca:${id}`, rawDist, i, harvestedAt, schemeInfo, options);
    drops.push(...dd);
    distributions.push(dist);
  });
  return {
    __drops: drops,
    key: `open.canada.ca:${id}`,
    source: "open.canada.ca",
    publisherId: id,
    language: primaryLang,
    title,
    description,
    localizedMetadata,
    publisher,
    landing,
    keywords,
    themes,
    modified: raw.metadata_modified || raw.date_modified || raw.metadata_created || null,
    licenceClaim,
    provenance: [{ source: "open.canada.ca", rawSourcePath: `https://open.canada.ca/data/api/3/action/package_show?id=${encodeURIComponent(id)}`, publisherId: id, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions,
    rawSourcePath: `https://open.canada.ca/data/api/3/action/package_show?id=${encodeURIComponent(id)}`,
  };
}

function normalizeDataEuropa(raw, harvestedAt, schemeInfo, options) {
  const id = clean(raw.id || raw.identifier || hashKey(clean(firstString(raw.title))));
  const details = raw.translation_meta && typeof raw.translation_meta === "object" && raw.translation_meta.details ? raw.translation_meta.details : null;
  const allowed = (lang) => translationAllowed(details, lang);
  const titleMap = localizedMapFromObject(raw.title, allowed);
  const descMap = localizedMapFromObject(raw.description, allowed);
  let primaryLang = null;
  if (details) {
    for (const [lang, d] of Object.entries(details)) {
      if (d && d.machine_translated === false && validLanguage(lang)) { primaryLang = validLanguage(lang); break; }
    }
    if (!primaryLang) {
      for (const d of Object.values(details)) {
        if (d && d.original_language && validLanguage(d.original_language)) { primaryLang = validLanguage(d.original_language); break; }
      }
    }
  }
  if (!primaryLang && Array.isArray(raw.language) && raw.language[0]) primaryLang = validLanguage(raw.language[0].id || raw.language[0].label || raw.language[0]);
  if (!primaryLang && typeof raw.language === "string") primaryLang = validLanguage(raw.language);
  if (!primaryLang) primaryLang = Object.keys(titleMap)[0] || null;
  const title = titleMap[primaryLang] || titleMap.en || Object.values(titleMap)[0] || firstString(raw.title);
  const description = descMap[primaryLang] || descMap.en || Object.values(descMap)[0] || firstString(raw.description);
  const kw = raw.keywords;
  const keywordsByLang = {};
  if (Array.isArray(kw)) {
    for (const k of kw) {
      if (typeof k === "string") { keywordsByLang[primaryLang || "en"] = keywordsByLang[primaryLang || "en"] || []; keywordsByLang[primaryLang || "en"].push(k); }
      else if (k && typeof k === "object") {
        const l = validLanguage(k.language) || primaryLang || "en";
        const val = clean(k.label || k.id || k.title);
        if (val) { keywordsByLang[l] = keywordsByLang[l] || []; keywordsByLang[l].push(val); }
      }
    }
  } else if (kw && typeof kw === "object") {
    for (const [lang, v] of Object.entries(kw)) if (allowed(lang)) keywordsByLang[validLanguage(lang) || primaryLang || "en"] = stringArray(v);
  }
  const keywords = uniqStrings(keywordsByLang[primaryLang] || keywordsByLang.en || []);
  const localizedByLang = {};
  const addLoc = (lang, field, value) => {
    const l = validLanguage(lang);
    if (!l || l === primaryLang) return;
    if (!value) return;
    localizedByLang[l] = localizedByLang[l] || {};
    if (field === "keywords") localizedByLang[l].keywords = uniqStrings(stringArray(value));
    else localizedByLang[l][field] = firstString(value);
  };
  for (const [lang, val] of Object.entries(titleMap)) addLoc(lang, "title", val);
  for (const [lang, val] of Object.entries(descMap)) addLoc(lang, "description", val);
  for (const [lang, val] of Object.entries(keywordsByLang)) addLoc(lang, "keywords", val);
  const localizedMetadata = Object.entries(localizedByLang).sort(([a], [b]) => a.localeCompare(b))
    .map(([lang, vals]) => localizedLanguageEntry(localizedByLang, lang, vals)).filter(Boolean);
  const publisher = firstString(raw.publisher?.name || raw.publisher) || "";
  const landing = firstUrl(raw.landing_page) || `https://data.europa.eu/data/datasets/${encodeURIComponent(id)}`;
  const themes = uniqStrings([...stringArray(raw.categories), ...stringArray(raw.subject)]);
  const recordLicenceRaw = raw.license && typeof raw.license === "object" ? {
    rawId: clean(raw.license.id), rawLabel: clean(raw.license.label), url: clean(raw.license.resource), rawLanguage: primaryLang,
  } : {};
  const licenceClaim = normalizeLicenceClaim(recordLicenceRaw, null, { checkedAt: harvestedAt, level: "record", source: "data.europa.eu" });
  const drops = [];
  const rawDists = Array.isArray(raw.distributions) ? raw.distributions : [];
  if (rawDists.length > 20) drops.push({ reason: "distribution-cap", field: "distributions", recordKey: `data.europa.eu:${id}`, count: rawDists.length - 20 });
  const distributions = [];
  rawDists.slice(0, 20).forEach((d, i) => {
    const dTitleMap = localizedMapFromObject(d.title, allowed);
    const dDescMap = localizedMapFromObject(d.description, allowed);
    const dTitle = dTitleMap[primaryLang] || dTitleMap.en || Object.values(dTitleMap)[0] || firstString(d.title);
    const dDesc = dDescMap[primaryLang] || dDescMap.en || Object.values(dDescMap)[0] || firstString(d.description);
    const dLocs = [];
    for (const [lang, val] of Object.entries(dTitleMap)) {
      if (lang === primaryLang) continue;
      const entry = localizedLanguageEntry({}, lang, { title: val });
      if (entry) dLocs.push(entry);
    }
    const format = firstString(d.format?.id || d.format?.label || d.format);
    const mediaType = clean(d.media_type) || null;
    const dl = firstUrl(d.download_url);
    const access = firstUrl(d.access_url) || firstUrl(d.page);
    const dLicence = d.license && typeof d.license === "object" ? {
      rawId: clean(d.license.id), rawLabel: clean(d.license.label), url: clean(d.license.resource), rawLanguage: primaryLang,
    } : {};
    const rawDist = {
      key: `data.europa.eu:${id}:${clean(d.id || hashKey(`${dl}|${access}|${dTitle}|${i}`))}`,
      language: primaryLang,
      title: dTitle,
      description: dDesc,
      localizedMetadata: dLocs,
      format: format || null,
      mediaType,
      url: dl || null,
      accessUrl: access || null,
      modified: d.modified || d.issued || null,
      licenceRaw: dLicence,
      licenceEvidenceUrl: dLicence.url || null,
      columns: Array.isArray(d.columns) ? d.columns : [],
    };
    const { dist, drops: dd } = normalizeDist("data.europa.eu", `data.europa.eu:${id}`, rawDist, i, harvestedAt, schemeInfo, options);
    drops.push(...dd);
    distributions.push(dist);
  });
  return {
    __drops: drops,
    key: `data.europa.eu:${id}`,
    source: "data.europa.eu",
    publisherId: id,
    language: primaryLang,
    title,
    description,
    localizedMetadata,
    publisher,
    landing,
    keywords,
    themes,
    modified: raw.modified || raw.catalog_record?.modified || null,
    licenceClaim,
    provenance: [{ source: "data.europa.eu", rawSourcePath: `https://data.europa.eu/data/datasets/${encodeURIComponent(id)}`, publisherId: id, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions,
    rawSourcePath: `https://data.europa.eu/data/datasets/${encodeURIComponent(id)}`,
  };
}

function normalizeStatcan(raw, harvestedAt, schemeInfo, options) {
  const productId = clean(raw.productId ?? raw.cansimId ?? hashKey(clean(raw.cubeTitleEn)));
  const titleEn = clean(raw.cubeTitleEn || raw.title || "");
  const titleFr = clean(raw.cubeTitleFr || "");
  const localizedMetadata = [];
  if (titleFr) localizedMetadata.push({ language: "fr", title: titleFr });
  const metadataLicence = options.metadataLicence || {
    rawId: "statcan-open-licence", rawLabel: "Statistics Canada Open Licence",
    url: "https://www.statcan.gc.ca/en/reference/licence",
    rawLanguage: "en",
  };
  const licenceClaim = normalizeLicenceClaim(metadataLicence, sanitizeHttpsUrl(metadataLicence.url) || null, {
    checkedAt: harvestedAt, level: "record", source: "statcan",
  });
  const landing = `https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=${encodeURIComponent(productId)}`;
  const keywords = [];
  if (raw.cansimId) keywords.push(clean(raw.cansimId));
  return {
    __drops: [],
    key: `statcan:${productId}`,
    source: "statcan",
    publisherId: productId,
    language: titleEn ? "en" : (titleFr ? "fr" : null),
    title: titleEn || titleFr,
    description: "",
    localizedMetadata,
    publisher: "Statistics Canada",
    landing,
    keywords,
    themes: [],
    modified: raw.issueDate || raw.releaseTime || null,
    licenceClaim,
    provenance: [{ source: "statcan", rawSourcePath: `https://www150.statcan.gc.ca/t1/wds/rest/getAllCubesListLite#${productId}`, publisherId: productId, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions: [],
    rawSourcePath: `https://www150.statcan.gc.ca/t1/wds/rest/getAllCubesListLite#${productId}`,
  };
}

function normalizeRegistry(raw, harvestedAt, schemeInfo, options) {
  const id = clean(raw.id || hashKey(clean(raw.title)));
  const recordKey = `registry:${id}`;
  const lic = raw.licence || {};
  const licenceClaim = normalizeLicenceClaim({
    rawId: clean(lic.id), rawLabel: clean(lic.credit || lic.label || lic.id), url: clean(lic.url), rawLanguage: "en",
  }, sanitizeHttpsUrl(lic.url) || null, { checkedAt: harvestedAt, level: "record", source: "registry" });
  const landing = sanitizeHttpsUrl(raw.landingPage) || null;
  const drops = [];
  const distributions = [];
  const makeDist = (d, i, kind) => {
    const viewTitle = kind === "bulk" ? clean(d.title || raw.title) : clean(`${raw.title} — ${d.name}`);
    const rawDist = {
      key: kind === "bulk" ? `registry:${id}:bulk:${clean(d.slug || hashKey(clean(d.url || viewTitle)))}` : `registry:${id}:${clean(d.name)}`,
      language: "en",
      title: viewTitle,
      description: kind === "bulk" ? clean(raw.description) : clean(d.description || (d.shape ? `${d.shape} view of ${raw.title}` : raw.description)),
      format: clean(d.format || "") || null,
      mediaType: clean(d.mediaType || "") || null,
      url: d.url || null,
      accessUrl: landing,
      modified: raw.modified || null,
      licenceRaw: { rawId: clean(lic.id), rawLabel: clean(lic.credit || lic.id), url: clean(lic.url), rawLanguage: "en" },
      licenceEvidenceUrl: sanitizeHttpsUrl(lic.url) || null,
      columns: Array.isArray(d.columns) ? d.columns.map((c) => ({
        name: clean(c.name), type: clean(c.type || ""), role: clean(c.role || ""), unit: clean(c.unit || ""),
        description: clean(c.description || ""),
      })) : [],
      tabularHintOverride: kind === "bulk" ? null : "tabular",
    };
    const { dist, drops: dd } = normalizeDist("registry", recordKey, rawDist, i, harvestedAt, schemeInfo, options);
    if (kind !== "bulk" && ["table", "nested"].includes(d.shape)) dist.tabularHint = "tabular";
    drops.push(...dd);
    distributions.push(dist);
  };
  (raw.views || []).forEach((v, i) => makeDist(v, i, "view"));
  (raw.bulk || []).forEach((b, i) => makeDist(b, i + (raw.views || []).length, "bulk"));
  return {
    __drops: drops,
    key: recordKey,
    source: "registry",
    publisherId: id,
    language: "en",
    title: clean(raw.title),
    description: clean(raw.description),
    localizedMetadata: [],
    publisher: clean(raw.publisher),
    landing,
    keywords: Array.isArray(raw.keywords) ? raw.keywords.map(clean).filter(Boolean) : [],
    themes: raw.theme ? [clean(raw.theme)] : [],
    modified: raw.modified || null,
    licenceClaim,
    provenance: [{ source: "registry", rawSourcePath: `src/registry.js#${id}`, publisherId: id, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions,
    rawSourcePath: `src/registry.js#${id}`,
  };
}

function hfLicence(raw) {
  const card = raw && raw.cardData && typeof raw.cardData === "object" ? raw.cardData : {};
  const direct = firstString(card.license);
  if (direct) return direct;
  const tags = Array.isArray(raw?.tags) ? raw.tags : [];
  const tag = tags.find((t) => typeof t === "string" && t.toLowerCase().startsWith("license:"));
  return tag ? tag.slice(tag.indexOf(":") + 1) : "";
}

function normalizeHuggingFace(raw, harvestedAt, schemeInfo, options) {
  const id = clean(raw.id || raw._id || hashKey(clean(raw.title)));
  const card = raw.cardData && typeof raw.cardData === "object" ? raw.cardData : {};
  const title = clean(firstString(card.pretty_name) || firstString(raw.title) || id);
  const description = clean(firstString(card.description) || firstString(raw.description));
  const publisher = clean(raw.author || (id.includes("/") ? id.slice(0, id.indexOf("/")) : "Hugging Face"));
  const tags = uniqStrings(stringArray(raw.tags));
  const keywords = uniqStrings(tags.flatMap((t) => t.split(":")).filter((t) => t && t.toLowerCase() !== "license"));
  const licence = hfLicence(raw);
  const licenceClaim = normalizeLicenceClaim(
    { rawId: licence, rawLabel: licence, rawLanguage: "en" },
    licence ? null : "https://huggingface.co/datasets",
    { checkedAt: harvestedAt, level: "record", source: "huggingface" }
  );
  const primaryLang = validLanguage(firstString(card.language) || (typeof raw.language === "string" ? raw.language : "")) || null;
  return {
    __drops: [],
    key: `huggingface:${id}`,
    source: "huggingface",
    publisherId: id,
    language: primaryLang,
    title,
    description,
    localizedMetadata: [],
    publisher,
    landing: `https://huggingface.co/datasets/${id}`,
    keywords,
    themes: [],
    modified: raw.lastModified || raw.createdAt || null,
    licenceClaim,
    provenance: [{ source: "huggingface", rawSourcePath: `https://huggingface.co/datasets/${id}`, publisherId: id, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions: [],
    rawSourcePath: `https://huggingface.co/datasets/${id}`,
  };
}

function normalizeKaggle(raw, harvestedAt, schemeInfo, options) {
  const ref = clean(raw.ref || raw.slug || raw.id || hashKey(clean(raw.title)));
  const title = clean(raw.title || raw.titleNullable || ref);
  const description = clean(raw.description || raw.subtitle || raw.subtitleNullable || "");
  const publisher = clean(raw.ownerName || raw.ownerNameNullable || raw.ownerRef || "Kaggle");
  const licence = clean(raw.licenseName || raw.licenseNameNullable || "");
  const tagsRaw = Array.isArray(raw.tags) ? raw.tags : [];
  const keywords = uniqStrings(tagsRaw.map((t) => typeof t === "string" ? t : (t && (t.name || t.label)) || "").filter(Boolean));
  const licenceClaim = normalizeLicenceClaim(
    { rawId: licence, rawLabel: licence, rawLanguage: "en" },
    licence ? null : "https://www.kaggle.com/datasets",
    { checkedAt: harvestedAt, level: "record", source: "kaggle" }
  );
  const landing = clean(raw.url || raw.urlNullable) || `https://www.kaggle.com/datasets/${ref}`;
  return {
    __drops: [],
    key: `kaggle:${ref}`,
    source: "kaggle",
    publisherId: ref,
    language: "en",
    title,
    description,
    localizedMetadata: [],
    publisher,
    landing,
    keywords,
    themes: [],
    modified: raw.lastUpdated || null,
    licenceClaim,
    provenance: [{ source: "kaggle", rawSourcePath: landing, publisherId: ref, licenceClaim: { ...licenceClaim }, harvestedAt }],
    distributions: [],
    rawSourcePath: landing,
  };
}

export function serializeSkos(scheme = DEFAULT_ONTOLOGY, base = "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1") {
  const s = normalizeScheme(scheme);
  const uri = (id) => `${base}#${id}`;
  const concepts = [...s.concepts].sort((a, b) => a.id.localeCompare(b.id));
  const top = concepts.filter((c) => !c.broader.length).map((c) => uri(c.id));
  return {
    "@context": {
      skos: "http://www.w3.org/2004/02/skos/core#",
      dct: "http://purl.org/dc/terms/",
    },
    "@id": base,
    "@type": "skos:ConceptScheme",
    "dct:title": "Open Data Question Concepts",
    "dct:hasVersion": s.version,
    "skos:hasTopConcept": top,
    "skos:Concept": concepts.map((c) => ({
      "@id": uri(c.id),
      "@type": "skos:Concept",
      "skos:inScheme": base,
      "skos:notation": c.id,
      "skos:prefLabel": [...c.prefLabels].sort((a, b) => `${a.language || ""}|${a.value}`.localeCompare(`${b.language || ""}|${b.value}`)).map((l) => ({ "@language": l.language, "@value": l.value })),
      "skos:altLabel": [...c.altLabels].sort((a, b) => `${a.language || ""}|${a.value}`.localeCompare(`${b.language || ""}|${b.value}`)).map((l) => ({ "@language": l.language, "@value": l.value })),
      "skos:broader": c.broader.map(uri),
      "skos:narrower": c.narrower.map(uri),
      "skos:related": c.related.map(uri),
    })),
  };
}

export function conceptTypeKeys() {
  return [...TYPES];
}

export function isHttpsUrl(value) {
  return Boolean(sanitizeHttpsUrl(value));
}
