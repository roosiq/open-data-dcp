#!/usr/bin/env node
// Metadata-only catalog harvester, deterministic shard/lookup builder, SKOS exporter, and validator.
// Node ES module; no dependencies. Never fetches distribution data rows.

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DATASETS } from "../src/registry.js";
import { LIMITS } from "../src/questions/limits.js";
import {
  DEFAULT_ONTOLOGY,
  normalizeScheme,
  normalizeRecord,
  mapMetadata,
  mapDistributionMetadata,
  normalizeLicenceClaim,
  serializeSkos,
  isHttpsUrl,
} from "../src/questions/catalogs.js";

const UA = "open-data-dcp-demo/0.1 (https://open-data-dcp.r-k-cook.workers.dev)";
const TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];
const FORBIDDEN_KEYS = new Set([
  "rows", "row", "data", "dataRows", "data_rows", "rowValues", "sourceRows", "rawRows", "observations", "values", "question", "questions",
  "rawQuery", "queryLog", "headers", "cookie", "cookies", "authorization", "apiKey", "secret", "secrets",
  "password", "token", "accessToken", "body",
]);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}
function shortHash(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}
function sortKeysDeep(v) {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeysDeep(v[k]);
    return out;
  }
  return v;
}
function stableStringify(v, pretty = false) {
  return JSON.stringify(sortKeysDeep(v), null, pretty ? 2 : 0) + (pretty ? "\n" : "");
}
function jsonBytes(v, pretty = false) {
  const s = stableStringify(v, pretty);
  return { text: s, bytes: Buffer.byteLength(s, "utf8") };
}
function clone(v) {
  return JSON.parse(JSON.stringify(v));
}
function clean(v) {
  return typeof v === "string" ? v : (v == null ? "" : String(v));
}
function firstString(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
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
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(stringArray);
  return [String(v)];
}

export class HarvestError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// CLI / option parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opts.check = true;
    else if (a === "--config") opts.configPath = argv[++i];
    else if (a === "--ontology") opts.ontologyPath = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--ontology-out") opts.ontologyOut = argv[++i];
    else if (a === "--now") opts.now = argv[++i];
    else if (a === "--fixture") opts.fixtureDir = argv[++i];
    else if (a === "--sample-target") opts.sampleTarget = Number(argv[++i]);
    else if (a === "--max-records") opts.maxRecords = Number(argv[++i]);
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new HarvestError("invalid-arguments", `Unknown argument: ${a}`);
  }
  return opts;
}

function usage() {
  return `Usage:
  node scripts/harvest-index.mjs [--config data/harvest-sources.json] [--ontology data/ontology.json]
    [--out public/index/v1] [--ontology-out public/ontology/v1/scheme.jsonld]
    [--now ISO8601] [--fixture test/fixtures/harvest]
    [--sample-target 200..500] [--max-records <=3000]
  node scripts/harvest-index.mjs --check [--config data/harvest-sources.json]
    [--ontology data/ontology.json] [--out public/index/v1]
`;
}

// ---------------------------------------------------------------------------
// Ontology and module integration
// ---------------------------------------------------------------------------

async function fileExists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function loadScheme(ontologyPath) {
  if (ontologyPath) {
    const abs = path.resolve(ontologyPath);
    if (await fileExists(abs)) {
      const raw = JSON.parse(await fs.readFile(abs, "utf8"));
      return { scheme: raw, source: abs, builtin: false };
    }
    // If the caller explicitly points somewhere else, still fall back only for the default path.
    const defaultPath = path.resolve(REPO_ROOT, "data/ontology.json");
    if (abs !== defaultPath) throw new HarvestError("ontology-missing", `Ontology file not found: ${ontologyPath}`);
  }
  const modPath = path.resolve(REPO_ROOT, "src/questions/ontology.js");
  if (await fileExists(modPath)) {
    try {
      const mod = await import(pathToFileURL(modPath).href);
      const candidate = mod.ontology || mod.default || null;
      if (candidate && Array.isArray(candidate.concepts)) return { scheme: candidate, source: modPath, builtin: false };
    } catch {
      // Fall through to the built-in scheme when the sibling module is still incomplete.
    }
  }
  return { scheme: clone(DEFAULT_ONTOLOGY), source: "builtin:catalogs.js", builtin: true };
}

async function loadExternalModules() {
  const out = { mapper: null, licence: null };
  const ontologyMod = path.resolve(REPO_ROOT, "src/questions/ontology.js");
  if (await fileExists(ontologyMod)) {
    try {
      const mod = await import(pathToFileURL(ontologyMod).href);
      if (typeof mod.mapMetadata === "function") out.mapper = mod.mapMetadata;
    } catch { /* sibling module not ready */ }
  }
  const licenceMod = path.resolve(REPO_ROOT, "src/questions/licence.js");
  if (await fileExists(licenceMod)) {
    try {
      const mod = await import(pathToFileURL(licenceMod).href);
      if (typeof mod.normalizeLicence === "function") out.licence = mod.normalizeLicence;
    } catch { /* sibling module not ready */ }
  }
  return out;
}

function validMappingSetShape(m) {
  if (!m || typeof m !== "object") return false;
  for (const t of TYPES) {
    if (!Array.isArray(m[t]) || !m[t].length) return false;
  }
  return true;
}

function integrateExternal(record, scheme, ext) {
  if (ext.mapper) {
    try {
      const mapped = ext.mapper(record, scheme, { retrievedAt: record.harvestedAt });
      if (validMappingSetShape(mapped)) record.conceptMappings = mapped;
    } catch { /* keep deterministic built-in mapping */ }
    for (const dist of record.distributions || []) {
      try {
        const mapped = ext.mapper(dist, scheme, { retrievedAt: record.harvestedAt });
        if (validMappingSetShape(mapped)) dist.conceptMappings = mapped;
      } catch { /* keep built-in mapping */ }
    }
  }
  if (ext.licence) {
    const apply = (obj) => {
      if (!obj || !obj.licenceClaim) return;
      const c = obj.licenceClaim;
      try {
        const raw = {
          rawId: c.rawId || "", rawLabel: c.rawLabel || "", url: c.url || c.evidenceUrl || "",
          rawLanguage: c.rawLanguage || null, level: c.level, source: c.source,
        };
        const normalized = ext.licence(raw, c.evidenceUrl || c.url || undefined);
        if (normalized && typeof normalized === "object" && typeof normalized.status === "string") {
          obj.licenceClaim = {
            rawId: c.rawId || normalized.rawId || "",
            rawLabel: c.rawLabel || normalized.rawLabel || "",
            rawLanguage: c.rawLanguage ?? normalized.rawLanguage ?? null,
            level: c.level || normalized.level || "record",
            source: c.source || normalized.source || null,
            normalizedId: normalized.normalizedId ?? null,
            url: normalized.url ?? c.url ?? null,
            commercial: normalized.commercial ?? null,
            shareAlike: normalized.shareAlike ?? null,
            status: normalized.status,
            evidenceUrl: normalized.evidenceUrl ?? c.evidenceUrl ?? null,
            evidenceNote: normalized.evidenceNote || c.evidenceNote || "",
            checkedAt: c.checkedAt || normalized.checkedAt || obj.harvestedAt || new Date().toISOString(),
          };
        }
      } catch { /* keep built-in claim */ }
    };
    apply(record);
    for (const dist of record.distributions || []) apply(dist);
  }
}

// ---------------------------------------------------------------------------
// Live / fixture fetching (metadata only)
// ---------------------------------------------------------------------------

class FetchFailure extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

async function fetchJsonSafe(url, timeoutMs, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const fn = fetchImpl || globalThis.fetch;
    const res = await fn(url, {
      headers: { "user-agent": UA, accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new FetchFailure(`upstream HTTP ${res.status}`, res.status);
    try { return await res.json(); } catch { throw new FetchFailure("upstream returned invalid JSON", res.status); }
  } catch (e) {
    if (e instanceof FetchFailure) throw e;
    if (e && e.name === "AbortError") throw new FetchFailure("upstream timeout", null);
    throw new FetchFailure("upstream fetch failed", null);
  } finally {
    clearTimeout(timer);
  }
}

function fixtureFiles(source) {
  const names = {
    "data.gov": ["data-gov.json", "data.gov.json"],
    "data.europa.eu": ["data-europa.json", "data.europa.eu.json"],
    "open.canada.ca": ["open-canada.json", "open.canada.ca.json"],
    "statcan": ["statcan.json"],
    "registry": ["registry.json"],
  };
  return names[source] || [];
}

function flattenFixtureResults(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  if (Array.isArray(data.pages)) return data.pages.flatMap(flattenFixtureResults);
  if (data.result && Array.isArray(data.result.results)) return data.result.results;
  if (data.result && Array.isArray(data.result)) return data.result;
  if (Array.isArray(data.results)) return data.results;
  if (Array.isArray(data.items)) return data.items;
  return [];
}

async function readFixtureSource(fixtureDir, source) {
  for (const name of fixtureFiles(source)) {
    const p = path.join(fixtureDir, name);
    if (await fileExists(p)) {
      const data = JSON.parse(await fs.readFile(p, "utf8"));
      return flattenFixtureResults(data);
    }
  }
  throw new HarvestError("fixture-missing", `Fixture file missing for source ${source}`);
}

function recordKeyFromRaw(source, raw) {
  if (source === "data.gov") {
    const slug = clean(raw.slug || raw.dcat?.identifier || raw.identifier || shortHash(clean(raw.title)));
    return `data.gov:${slug}`;
  }
  if (source === "open.canada.ca") {
    const id = clean(raw.id || raw.name || shortHash(clean(raw.title)));
    return `open.canada.ca:${id}`;
  }
  if (source === "data.europa.eu") {
    const id = clean(raw.id || raw.identifier || shortHash(clean(firstString(raw.title))));
    return `data.europa.eu:${id}`;
  }
  if (source === "statcan") {
    const id = clean(raw.productId ?? raw.cansimId ?? shortHash(clean(raw.cubeTitleEn)));
    return `statcan:${id}`;
  }
  if (source === "registry") return `registry:${clean(raw.id)}`;
  return `${source}:${shortHash(JSON.stringify(raw))}`;
}

function requiredKeysFromQuery(source, q) {
  const out = [];
  for (const slug of q.requiredSlugs || []) out.push(source === "data.gov" ? `data.gov:${slug}` : slug);
  for (const id of q.requiredIds || []) out.push(source === "open.canada.ca" ? `open.canada.ca:${id}` : id);
  for (const key of q.requiredKeys || []) out.push(key);
  return out;
}

function deterministicOrder(items, seedText, keyFn) {
  return items
    .map((item) => ({ item, h: shortHash(`${seedText}|${keyFn(item)}`), k: keyFn(item) }))
    .sort((a, b) => a.h.localeCompare(b.h) || a.k.localeCompare(b.k))
    .map((x) => x.item);
}

async function fetchDataGov(config, options, failures) {
  const candidates = [];
  const perSource = { pages: 0, exhaustedAll: true, catalogTotal: null };
  const seenCursors = new Set();
  for (const q of config.queries || []) {
    const perPage = q.perPage || config.paging.perPage || 50;
    const maxPages = q.maxPages || config.paging.maxPages || 1;
    const target = q.target || 0;
    const want = Math.max(target, Math.ceil(target * (q.fetchFactor || 1.2)));
    let after = null;
    let queryExhausted = false;
    let got = 0;
    for (let p = 0; p < maxPages; p++) {
      const url = new URL("https://catalog.data.gov/search");
      url.searchParams.set("q", q.query || "");
      url.searchParams.set("per_page", String(perPage));
      if (after) url.searchParams.set("after", after);
      let data;
      try {
        data = await fetchJsonSafe(url.toString(), q.timeoutMs || config.timeoutMs || 20000, options.fetchImpl);
      } catch (e) {
        failures.push({ code: "page-fetch-failed", stratum: q.id, page: p + 1, status: e.status ?? null, message: e.message });
        perSource.exhaustedAll = false;
        break;
      }
      perSource.pages++;
      const items = Array.isArray(data.results) ? data.results : [];
      for (const raw of items) candidates.push({ raw, stratumId: q.id });
      got += items.length;
      const next = data.after || null;
      if (!next || items.length < perPage) { queryExhausted = true; break; }
      if (seenCursors.has(next) || next === after) {
        failures.push({ code: "cursor-not-advancing", stratum: q.id, page: p + 1, message: "Data.gov cursor did not advance" });
        perSource.exhaustedAll = false;
        break;
      }
      if (got >= want) break;
      seenCursors.add(next);
      after = next;
    }
    if (!queryExhausted) perSource.exhaustedAll = false;
  }
  return { candidates, pages: perSource.pages, exhausted: perSource.exhaustedAll, catalogTotal: perSource.catalogTotal };
}

async function fetchOpenCanada(config, options, failures) {
  const candidates = [];
  let pages = 0;
  let catalogTotal = null;
  let exhaustedAll = true;
  // Metadata-only catalog total (no rows).
  try {
    const url = new URL("https://open.canada.ca/data/api/3/action/package_search");
    url.searchParams.set("q", "");
    url.searchParams.set("rows", "1");
    url.searchParams.set("start", "0");
    const data = await fetchJsonSafe(url.toString(), config.timeoutMs || 20000, options.fetchImpl);
    pages++;
    const total = data.result?.count;
    if (typeof total === "number") catalogTotal = total;
    else failures.push({ code: "catalog-total-unknown", message: "Open Canada did not report a total count" });
  } catch (e) {
    failures.push({ code: "catalog-total-failed", status: e.status ?? null, message: e.message });
  }
  for (const q of config.queries || []) {
    const rows = q.rows || config.paging.rows || 100;
    const maxPages = q.maxPages || config.paging.maxPages || 1;
    const target = q.target || 0;
    const want = Math.max(target, Math.ceil(target * (q.fetchFactor || 1.2)));
    let start = 0;
    let got = 0;
    let queryExhausted = false;
    for (let p = 0; p < maxPages; p++) {
      const url = new URL("https://open.canada.ca/data/api/3/action/package_search");
      if (q.query) url.searchParams.set("q", q.query);
      url.searchParams.set("rows", String(rows));
      url.searchParams.set("start", String(start));
      url.searchParams.set("sort", "metadata_modified desc");
      let data;
      try {
        data = await fetchJsonSafe(url.toString(), config.timeoutMs || 20000, options.fetchImpl);
      } catch (e) {
        failures.push({ code: "page-fetch-failed", stratum: q.id, page: p + 1, status: e.status ?? null, message: e.message });
        exhaustedAll = false;
        break;
      }
      pages++;
      const result = data.result || {};
      const items = Array.isArray(result.results) ? result.results : [];
      for (const raw of items) candidates.push({ raw, stratumId: q.id });
      got += items.length;
      const total = typeof result.count === "number" ? result.count : null;
      if (total == null && catalogTotal == null) {
        failures.push({ code: "catalog-total-unknown", stratum: q.id, message: "Open Canada query did not report a total count" });
      }
      if (items.length < rows || (total != null && start + rows >= total)) { queryExhausted = true; break; }
      if (got >= want) break;
      start += rows;
    }
    if (!queryExhausted) exhaustedAll = false;
  }
  return { candidates, pages, exhausted: exhaustedAll, catalogTotal };
}

async function fetchDataEuropa(config, options, failures) {
  const candidates = [];
  let pages = 0;
  let catalogTotal = null;
  let exhaustedAll = true;
  try {
    const url = new URL("https://data.europa.eu/api/hub/search/search");
    url.searchParams.set("q", "");
    url.searchParams.set("limit", "1");
    url.searchParams.set("page", "1");
    url.searchParams.set("filter", "dataset");
    const data = await fetchJsonSafe(url.toString(), config.timeoutMs || 20000, options.fetchImpl);
    pages++;
    const count = data.result?.count;
    if (typeof count === "number") catalogTotal = count;
    else failures.push({ code: "catalog-total-unknown", message: "Data.europa.eu did not report a total count" });
  } catch (e) {
    failures.push({ code: "catalog-total-failed", status: e.status ?? null, message: e.message });
  }
  for (const q of config.queries || []) {
    const limit = q.limit || config.paging.limit || 50;
    const maxPages = q.maxPages || config.paging.maxPages || 1;
    const target = q.target || 0;
    const want = Math.max(target, Math.ceil(target * (q.fetchFactor || 1.2)));
    let got = 0;
    let queryExhausted = false;
    for (let page = 1; page <= maxPages; page++) {
      const url = new URL("https://data.europa.eu/api/hub/search/search");
      if (q.query) url.searchParams.set("q", q.query);
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("page", String(page));
      url.searchParams.set("filter", "dataset");
      let data;
      try {
        data = await fetchJsonSafe(url.toString(), config.timeoutMs || 20000, options.fetchImpl);
      } catch (e) {
        failures.push({ code: "page-fetch-failed", stratum: q.id, page, status: e.status ?? null, message: e.message });
        exhaustedAll = false;
        break;
      }
      pages++;
      const result = data.result || {};
      const items = Array.isArray(result.results) ? result.results : [];
      for (const raw of items) candidates.push({ raw, stratumId: q.id });
      got += items.length;
      const total = typeof result.count === "number" ? result.count : null;
      if (items.length < limit || (total != null && page * limit >= total)) { queryExhausted = true; break; }
      if (got >= want) break;
    }
    if (!queryExhausted) exhaustedAll = false;
  }
  return { candidates, pages, exhausted: exhaustedAll, catalogTotal };
}

async function attachSocrataMetadata(config, selected, options, failures) {
  const sc = config.socrataMetadata;
  if (!sc || !sc.enabled) return;
  const wanted = new Set(sc.viewIds || []);
  if (!wanted.size) return;
  const cache = new Map();
  for (const entry of selected) {
    const raw = entry.raw;
    const resources = Array.isArray(raw.resources) ? raw.resources : [];
    for (const res of resources) {
      const url = clean(res.url);
      const m = url.match(/\/api\/views\/([a-z0-9-]+)/i);
      if (!m) continue;
      const viewId = m[1];
      if (!wanted.has(viewId)) continue;
      let meta = cache.get(viewId);
      if (!meta) {
        let origin;
        try { origin = new URL(url).origin; } catch { continue; }
        const metadataUrl = `${origin}/api/views/${encodeURIComponent(viewId)}.json`;
        try {
          meta = await fetchJsonSafe(metadataUrl, sc.timeoutMs || 15000, options.fetchImpl);
          cache.set(viewId, meta);
        } catch (e) {
          failures.push({ code: "socrata-metadata-failed", viewId, status: e.status ?? null, message: e.message });
          continue;
        }
      }
      // Keep only publisher metadata fields; never cachedContents or data rows.
      res._socrata = {
        id: meta.id || viewId,
        name: meta.name || "",
        description: meta.description || "",
        columns: Array.isArray(meta.columns) ? meta.columns.map((c) => ({
          fieldName: c.fieldName || c.name || "",
          name: c.name || c.fieldName || "",
          dataTypeName: c.dataTypeName || "",
          description: c.description || "",
        })) : [],
        license: meta.license || null,
        licenseId: meta.licenseId || null,
        viewLastModified: meta.viewLastModified || null,
        rowsUpdatedAt: meta.rowsUpdatedAt || null,
      };
    }
  }
}

async function fetchStatcan(config, options, failures) {
  let items;
  if (options.fixtureDir) {
    try {
      items = await readFixtureSource(options.fixtureDir, "statcan");
    } catch (e) {
      failures.push({ code: "snapshot-fetch-failed", status: null, message: e.message || "Statistics Canada fixture unavailable" });
      return { candidates: [], pages: 1, exhausted: true, catalogTotal: null };
    }
  } else {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        items = await fetchJsonSafe(config.snapshotUrl || config.catalogUrl, config.timeoutMs || 20000, options.fetchImpl);
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
      }
    }
    if (lastError) {
      failures.push({ code: "snapshot-fetch-failed", status: lastError.status ?? null, message: lastError.message || "Statistics Canada snapshot unavailable" });
      return { candidates: [], pages: 1, exhausted: true, catalogTotal: null };
    }
  }
  if (!Array.isArray(items)) {
    failures.push({ code: "snapshot-invalid", message: "Statistics Canada snapshot did not return a cube array" });
    return { candidates: [], pages: 1, exhausted: true, catalogTotal: null };
  }
  return {
    candidates: items.map((raw) => ({ raw, stratumId: null })),
    pages: 1,
    exhausted: true,
    catalogTotal: items.length,
  };
}

// ---------------------------------------------------------------------------
// Deterministic stratified selection
// ---------------------------------------------------------------------------

function selectExternal(source, candidates, config, target, seed, queries) {
  const queryAvailable = new Map();
  const querySampled = new Map();
  const selected = [];
  const selectedKeys = new Set();
  const attemptedCounts = new Map();
  const addSelected = (cand, queryId, required = false) => {
    const key = recordKeyFromRaw(source, cand.raw);
    attemptedCounts.set(key, (attemptedCounts.get(key) || 0) + 1);
    if (selectedKeys.has(key)) return false;
    selectedKeys.add(key);
    selected.push({ ...cand, queryId: queryId || cand.stratumId || "fill", required });
    return true;
  };
  for (const q of queries || []) {
    const pool = candidates.filter((c) => c.stratumId === q.id);
    queryAvailable.set(q.id, pool.length);
    const requiredKeys = new Set(requiredKeysFromQuery(source, q));
    const required = pool.filter((c) => requiredKeys.has(recordKeyFromRaw(source, c.raw)));
    const reqSelected = [];
    for (const c of required) {
      if (addSelected(c, q.id, true)) reqSelected.push(c);
    }
    const rest = pool.filter((c) => !requiredKeys.has(recordKeyFromRaw(source, c.raw)));
    const ordered = deterministicOrder(rest, `${seed}|${source}|${q.id}`, (c) => recordKeyFromRaw(source, c.raw));
    const cap = q.target || 0;
    let count = reqSelected.length;
    for (const c of ordered) {
      if (count >= cap) break;
      if (addSelected(c, q.id)) count++;
    }
    querySampled.set(q.id, count);
  }
  if (selected.length < target) {
    const leftovers = candidates.filter((c) => !selectedKeys.has(recordKeyFromRaw(source, c.raw)));
    const ordered = deterministicOrder(leftovers, `${seed}|${source}|fill`, (c) => `${c.stratumId || ""}|${recordKeyFromRaw(source, c.raw)}`);
    for (const c of ordered) {
      if (selected.length >= target) break;
      if (addSelected(c, c.stratumId || "fill")) {
        querySampled.set(c.stratumId || "fill", (querySampled.get(c.stratumId || "fill") || 0) + 1);
      }
    }
  }
  const groups = new Set();
  let recordsMerged = 0;
  for (const [key, count] of attemptedCounts) if (count > 1) { groups.add(key); recordsMerged += count - 1; }
  return {
    selected,
    queryAvailable,
    querySampled,
    duplicates: { groups: groups.size, recordsMerged },
  };
}

function selectStatcan(candidates, config, target, seed) {
  const queryAvailable = new Map();
  const querySampled = new Map();
  const selected = [];
  const selectedKeys = new Set();
  const attemptedCounts = new Map();
  const add = (cand, queryId) => {
    const key = recordKeyFromRaw("statcan", cand.raw);
    attemptedCounts.set(key, (attemptedCounts.get(key) || 0) + 1);
    if (selectedKeys.has(key)) return false;
    selectedKeys.add(key);
    selected.push({ ...cand, queryId });
    return true;
  };
  const all = candidates.filter((c) => c.raw && typeof c.raw === "object");
  for (const q of config.queries || []) {
    const terms = (q.titleContains || []).map((t) => String(t).toLowerCase());
    const pool = all.filter((c) => {
      const title = `${clean(c.raw.cubeTitleEn)} ${clean(c.raw.cubeTitleFr)}`.toLowerCase();
      return terms.some((t) => title.includes(t));
    });
    queryAvailable.set(q.id, pool.length);
    const ordered = deterministicOrder(pool, `${seed}|statcan|${q.id}`, (c) => recordKeyFromRaw("statcan", c.raw));
    let count = 0;
    for (const c of ordered) {
      if (count >= (q.target || 0)) break;
      if (add(c, q.id)) count++;
    }
    querySampled.set(q.id, count);
  }
  // Fill remaining deterministically, stratified by subjectCode.
  if (selected.length < target) {
    const groupsBySubject = new Map();
    for (const c of all) {
      const key = recordKeyFromRaw("statcan", c.raw);
      if (selectedKeys.has(key)) continue;
      const subject = stringArray(c.raw.subjectCode).filter(Boolean).sort()[0] || "unknown";
      if (!groupsBySubject.has(subject)) groupsBySubject.set(subject, []);
      groupsBySubject.get(subject).push(c);
    }
    const orderedGroups = [...groupsBySubject.keys()].sort().map((subject) => ({
      subject,
      items: deterministicOrder(groupsBySubject.get(subject), `${seed}|statcan|subject|${subject}`, (c) => recordKeyFromRaw("statcan", c.raw)),
      pos: 0,
    }));
    let progress = true;
    while (selected.length < target && progress) {
      progress = false;
      for (const g of orderedGroups) {
        if (selected.length >= target) break;
        while (g.pos < g.items.length && selectedKeys.has(recordKeyFromRaw("statcan", g.items[g.pos].raw))) g.pos++;
        if (g.pos < g.items.length) {
          const c = g.items[g.pos++];
          if (add(c, c.stratumId || "subject-fill")) progress = true;
        }
      }
    }
  }
  const groups = new Set();
  let recordsMerged = 0;
  for (const [key, count] of attemptedCounts) if (count > 1) { groups.add(key); recordsMerged += count - 1; }
  return {
    selected,
    queryAvailable,
    querySampled,
    duplicates: { groups: groups.size, recordsMerged },
  };
}

// ---------------------------------------------------------------------------
// Facets / strata metadata
// ---------------------------------------------------------------------------

function recencyYear(value) {
  if (!value) return null;
  const m = String(value).match(/(\d{4})/);
  return m ? m[1] : null;
}

function facetValues(source, raw) {
  const out = {};
  const put = (facet, value) => {
    if (value == null) return;
    const s = clean(value).trim();
    if (s) out[facet] = s;
  };
  if (source === "data.gov") {
    const dcat = raw.dcat || {};
    put("theme", firstString(raw.theme) || firstString(dcat.theme));
    const pub = firstString(raw.publisher) || firstString(dcat.publisher?.name) || firstString(raw.organization?.name || raw.organization?.title);
    put("publisher", pub);
    const dists = Array.isArray(dcat.distribution) ? dcat.distribution : [];
    const fmt = dists.map((d) => firstString(d.format || d.mediaType)).find(Boolean);
    put("format", fmt);
    put("recency", recencyYear(dcat.modified || raw.last_harvested_date || raw.modified));
    const lang = firstString(dcat.language || raw.language);
    if (lang) put("language", lang);
  } else if (source === "open.canada.ca") {
    put("theme", firstString(raw.topic_category) || firstString(raw.subject));
    put("publisher", firstString(raw.organization?.title || raw.organization?.name));
    const res = Array.isArray(raw.resources) ? raw.resources : [];
    put("format", firstString(res[0]?.format));
    put("recency", recencyYear(raw.metadata_modified || raw.date_modified));
    if (raw.title_translated && typeof raw.title_translated === "object") {
      const langs = Object.keys(raw.title_translated).map((x) => x.split("-")[0]).filter(Boolean).sort();
      if (langs.length) put("language", [...new Set(langs)].join("+"));
    }
    const geo = firstString(raw.geographic_region);
    if (geo) put("geography", geo);
  } else if (source === "data.europa.eu") {
    put("geography", firstString(raw.country?.label || raw.country?.id));
    put("publisher", firstString(raw.publisher?.name || raw.publisher));
    put("recency", recencyYear(raw.modified || raw.catalog_record?.modified));
    let lang = null;
    const details = raw.translation_meta?.details;
    if (details) {
      for (const [l, d] of Object.entries(details)) {
        if (d && d.machine_translated === false) { lang = l; break; }
      }
      if (!lang) {
        for (const d of Object.values(details)) if (d && d.original_language) { lang = d.original_language; break; }
      }
    }
    if (!lang && Array.isArray(raw.language) && raw.language[0]) lang = raw.language[0].id || raw.language[0];
    put("language", lang);
    const dists = Array.isArray(raw.distributions) ? raw.distributions : [];
    put("format", firstString(dists[0]?.format?.id || dists[0]?.format?.label || dists[0]?.format));
  } else if (source === "statcan") {
    put("subject", stringArray(raw.subjectCode).filter(Boolean).sort()[0]);
    if (raw.frequencyCode != null) put("frequency", String(raw.frequencyCode));
    put("recency", recencyYear(raw.issueDate || raw.releaseTime));
    put("language", "en+fr");
  } else if (source === "registry") {
    put("theme", raw.theme || "none");
    put("publisher", raw.publisher);
    const view = (raw.views || [])[0];
    put("format", view?.shape || (raw.bulk?.[0]?.format || null));
    const lic = raw.licence || {};
    put("licence-status", lic.commercial === false ? "ineligible" : (lic.commercial === true ? "confirmed-open" : "unknown"));
  }
  return out;
}

function buildStrata(source, config, candidates, selected, queryAvailable, querySampled) {
  const out = [];
  const targetedSampled = new Map();
  for (const s of selected) targetedSampled.set(s.queryId || "fill", (targetedSampled.get(s.queryId || "fill") || 0) + 1);
  const targetedValues = new Set([...(config.queries || []).map((q) => q.id), ...queryAvailable.keys(), ...querySampled.keys(), ...targetedSampled.keys()]);
  for (const id of [...targetedValues].sort()) {
    const sampled = targetedSampled.get(id) ?? (querySampled.get(id) || 0);
    const available = queryAvailable.has(id) ? queryAvailable.get(id) : Math.max(querySampled.get(id) || 0, sampled);
    if (available || sampled) out.push({ facet: "targeted", value: id, available, sampled });
  }
  const requestedFacets = (config.sample?.strata || []).filter((f) => f !== "targeted");
  const availCounts = {};
  const sampCounts = {};
  const add = (target, sourceList) => {
    for (const c of sourceList) {
      const fv = facetValues(source, c.raw);
      for (const [facet, value] of Object.entries(fv)) {
        if (requestedFacets.length && !requestedFacets.includes(facet)) continue;
        target[facet] = target[facet] || {};
        target[facet][value] = (target[facet][value] || 0) + 1;
      }
    }
  };
  add(availCounts, candidates);
  add(sampCounts, selected);
  const facets = [...new Set([...Object.keys(availCounts), ...Object.keys(sampCounts)])].sort();
  for (const facet of facets) {
    const values = [...new Set([...Object.keys(availCounts[facet] || {}), ...Object.keys(sampCounts[facet] || {})])].sort();
    for (const value of values) {
      out.push({
        facet, value,
        available: (availCounts[facet] && availCounts[facet][value]) || 0,
        sampled: (sampCounts[facet] && sampCounts[facet][value]) || 0,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shards and lookups
// ---------------------------------------------------------------------------

function packShards(source, records, limits) {
  const slug = source.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const maxRecords = Math.min(limits.shardRecords || LIMITS.recordsPerShard, LIMITS.recordsPerShard);
  const maxBytes = Math.min(limits.shardBytes || LIMITS.shardBytes, LIMITS.shardBytes);
  const groups = [];
  let cur = [];
  let estBytes = 256;
  const flush = () => {
    if (!cur.length) return;
    groups.push(cur);
    cur = [];
    estBytes = 256;
  };
  for (const rec of records) {
    const rb = Buffer.byteLength(JSON.stringify(rec), "utf8");
    if (cur.length && (cur.length >= maxRecords || estBytes + rb + 2 > maxBytes)) flush();
    cur.push(rec);
    estBytes += rb + 2;
  }
  flush();
  // Defensive exact cap check: split any shard whose serialized content exceeds 1 MiB.
  const checked = [];
  for (const group of groups) {
    if (jsonBytes(shardBody("tmp", source, group)).bytes <= maxBytes) { checked.push(group); continue; }
    if (group.length <= 1) throw new HarvestError("shard-too-large", `A single record from ${source} exceeds the shard byte cap`);
    const half = Math.max(1, Math.floor(group.length / 2));
    checked.push(...packShards(source, group.slice(0, half), limits).map((s) => s.records));
    checked.push(...packShards(source, group.slice(half), limits).map((s) => s.records));
  }
  return checked.map((group, i) => ({
    shardId: `${slug}-${String(i + 1).padStart(4, "0")}`,
    source,
    records: group,
  }));
}

function shardBody(shardId, source, records) {
  return { schemaVersion: 1, shardId, source, recordCount: records.length, records };
}

function tokenizeText(text) {
  if (typeof text !== "string" || !text) return [];
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);
}

function collectTokens(record) {
  const tokens = new Set();
  const add = (text) => { for (const t of tokenizeText(text)) tokens.add(t); };
  add(record.title);
  add(record.description);
  for (const k of record.keywords || []) add(k);
  for (const t of record.themes || []) add(t);
  for (const m of record.localizedMetadata || []) {
    add(m.title); add(m.description);
    for (const k of m.keywords || []) add(k);
  }
  return tokens;
}

function collectDistributionTokens(dist) {
  const tokens = new Set();
  const add = (text) => { for (const t of tokenizeText(text)) tokens.add(t); };
  add(dist.title);
  add(dist.description);
  for (const m of dist.localizedMetadata || []) {
    add(m.title); add(m.description);
    for (const k of m.keywords || []) add(k);
  }
  for (const c of dist.columns || []) { add(c.name); add(c.description); add(c.title); }
  return tokens;
}

function refSort(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function cmpStr(a, b) {
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function buildLookup(source, shardsWithIndex, maxPostings) {
  const conceptMap = new Map();
  const tokenMap = new Map();
  const addRef = (map, key, ref) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(ref.join(","), ref);
  };
  for (const shard of shardsWithIndex) {
    shard.records.forEach((record, recordOrdinal) => {
      const recordRef = [shard.shardIndex, recordOrdinal, -1];
      for (const t of TYPES) {
        for (const m of record.conceptMappings?.[t] || []) {
          if ((m.relation === "same" || m.relation === "related") && m.conceptId) addRef(conceptMap, m.conceptId, recordRef);
        }
      }
      for (const tok of collectTokens(record)) addRef(tokenMap, tok, recordRef);
      (record.distributions || []).forEach((dist, j) => {
        const distRef = [shard.shardIndex, recordOrdinal, j];
        for (const t of TYPES) {
          for (const m of dist.conceptMappings?.[t] || []) {
            if ((m.relation === "same" || m.relation === "related") && m.conceptId) addRef(conceptMap, m.conceptId, distRef);
          }
        }
        for (const tok of collectDistributionTokens(dist)) addRef(tokenMap, tok, distRef);
      });
    });
  }
  const cappedKeys = [];
  const finalizeMap = (map, kind) => {
    const out = {};
    let postings = 0;
    for (const key of [...map.keys()].sort()) {
      const refs = [...map.get(key).values()].sort(refSort);
      const total = refs.length;
      const keptRefs = refs.slice(0, maxPostings);
      if (total > maxPostings) cappedKeys.push({ kind, key, kept: keptRefs.length, total });
      out[key] = keptRefs;
      postings += keptRefs.length;
    }
    return { out, postings };
  };
  const concepts = finalizeMap(conceptMap, "concept");
  const tokens = finalizeMap(tokenMap, "token");
  cappedKeys.sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
  return {
    schemaVersion: 1,
    indexVersion: "v1",
    lookupVersion: "1",
    source,
    concepts: concepts.out,
    tokens: tokens.out,
    cappedKeys,
    counts: {
      concepts: Object.keys(concepts.out).length,
      tokens: Object.keys(tokens.out).length,
      postings: concepts.postings + tokens.postings,
    },
  };
}

function countMappingCoverage(records) {
  const stats = {
    records: records.length,
    distributions: 0,
    fullSevenTypeRecords: 0,
    fullSevenTypeDistributions: 0,
    byType: Object.fromEntries(TYPES.map((t) => [t, { recordsWithEntry: 0, distributionsWithEntry: 0, sameOrRelated: 0 }])),
  };
  const check = (m) => {
    if (!m || typeof m !== "object") return false;
    for (const t of TYPES) if (!Array.isArray(m[t]) || !m[t].length) return false;
    return true;
  };
  for (const rec of records) {
    if (check(rec.conceptMappings)) stats.fullSevenTypeRecords++;
    for (const t of TYPES) {
      if (Array.isArray(rec.conceptMappings?.[t]) && rec.conceptMappings[t].length) stats.byType[t].recordsWithEntry++;
      for (const m of rec.conceptMappings?.[t] || []) if (m.relation === "same" || m.relation === "related") stats.byType[t].sameOrRelated++;
    }
    for (const dist of rec.distributions || []) {
      stats.distributions++;
      if (check(dist.conceptMappings)) stats.fullSevenTypeDistributions++;
      for (const t of TYPES) {
        if (Array.isArray(dist.conceptMappings?.[t]) && dist.conceptMappings[t].length) stats.byType[t].distributionsWithEntry++;
        for (const m of dist.conceptMappings?.[t] || []) if (m.relation === "same" || m.relation === "related") stats.byType[t].sameOrRelated++;
      }
    }
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Harvest build
// ---------------------------------------------------------------------------

function validateConfig(config, options) {
  const errs = [];
  if (!config || typeof config !== "object") throw new HarvestError("invalid-config", "Harvest config must be an object");
  if (config.schemaVersion !== 1) errs.push("schemaVersion must be 1");
  const sample = config.sample || {};
  let target = sample.targetPerPortal;
  if (options.sampleTarget != null) target = options.sampleTarget;
  if (!Number.isInteger(target) || target < 200 || target > 500) errs.push("sample target must be an integer between 200 and 500");
  let maxSource = sample.maxPerSource ?? LIMITS.recordsPerSource;
  if (options.maxRecords != null) maxSource = options.maxRecords;
  if (!Number.isInteger(maxSource) || maxSource < 1 || maxSource > LIMITS.recordsPerSource) errs.push(`maxRecords must be between 1 and ${LIMITS.recordsPerSource}`);
  if ((sample.shardRecords ?? LIMITS.recordsPerShard) > LIMITS.recordsPerShard) errs.push("shard record cap exceeds 500");
  if ((sample.shardBytes ?? LIMITS.shardBytes) > LIMITS.shardBytes) errs.push("shard byte cap exceeds 1048576");
  if ((sample.lookupBytes ?? 524288) > 524288) errs.push("lookup byte cap exceeds 524288");
  if ((sample.maxPostingsPerKey ?? LIMITS.candidates) > 200) errs.push("maxPostingsPerKey exceeds 200");
  if ((sample.maxShardsPerQuery ?? LIMITS.shardReads) > LIMITS.shardReads) errs.push("maxShardsPerQuery exceeds 8");
  const sources = Array.isArray(config.sources) ? config.sources : [];
  if (!sources.length) errs.push("sources must be non-empty");
  const seen = new Set();
  for (const s of sources) {
    if (!s.source) errs.push("source entry missing source id");
    if (seen.has(s.source)) errs.push(`duplicate source ${s.source}`);
    seen.add(s.source);
    if (s.source !== "registry") {
      const st = s.target ?? target;
      if (!Number.isInteger(st) || st < 200 || st > 500) errs.push(`source ${s.source} target must be 200-500`);
    }
    if ((s.maxRecords ?? maxSource) > LIMITS.recordsPerSource || (s.maxRecords ?? maxSource) < 1) errs.push(`source ${s.source} maxRecords exceeds hard cap`);
    if ((s.timeoutMs ?? 20000) > 20000) errs.push(`source ${s.source} timeout exceeds 20s`);
    if (s.paging && s.paging.rewind === true) errs.push(`source ${s.source} must not rewind paging`);
    if (s.source === "data.gov" && s.paging?.mode !== "cursor-after") errs.push("data.gov paging must be cursor-after");
    if (s.source === "open.canada.ca" && s.paging?.mode !== "ckan-start-rows") errs.push("open.canada.ca paging must be ckan-start-rows");
    if (s.source === "data.europa.eu" && s.paging?.mode !== "eu-page-limit") errs.push("data.europa.eu paging must be eu-page-limit");
    if (s.source === "statcan" && s.paging?.mode !== "offline-full-snapshot") errs.push("statcan paging must be offline-full-snapshot");
    if (s.source === "registry" && s.paging?.mode !== "registry-local") errs.push("registry paging must be registry-local");
  }
  if (errs.length) throw new HarvestError("invalid-config", `Invalid harvest config: ${errs.join("; ")}`, { errors: errs });
  return { target, maxSource };
}

export async function harvest(options = {}) {
  const configPath = path.resolve(options.configPath || path.join(REPO_ROOT, "data/harvest-sources.json"));
  const config = options.config || JSON.parse(await fs.readFile(configPath, "utf8"));
  const { target, maxSource } = validateConfig(config, options);
  const outDir = path.resolve(options.outDir || path.join(REPO_ROOT, "public/index/v1"));
  const outIsPublic = outDir === path.resolve(REPO_ROOT, "public/index/v1");
  const now = options.now || new Date().toISOString();
  const seed = config.seed || `v1-${String(now).slice(0, 10)}`;
  const fixtureDir = options.fixtureDir ? path.resolve(options.fixtureDir) : null;
  const loadedScheme = options.scheme
    ? { scheme: options.scheme, source: "options.scheme", builtin: false }
    : await loadScheme(options.ontologyPath || path.join(REPO_ROOT, "data/ontology.json"));
  const scheme = loadedScheme.scheme;
  const schemeInfo = { scheme: normalizeScheme(scheme) };
  schemeInfo.scheme = scheme;
  const ext = options.disableExternalModules ? { mapper: null, licence: null } : await loadExternalModules();

  const ontologyOut = options.ontologyOut
    ? path.resolve(options.ontologyOut)
    : (outIsPublic ? path.resolve(REPO_ROOT, "public/ontology/v1/scheme.jsonld") : null);
  const skosBase = scheme.id || "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1";
  const skos = serializeSkos(scheme, skosBase);
  const skosFile = jsonBytes(skos, true);
  const ontologyMeta = { version: String(scheme.version || "1.0.0"), sha256: sha256Hex(Buffer.from(skosFile.text, "utf8")) };

  const sources = [...config.sources].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.source.localeCompare(b.source));
  const builtSources = [];
  const allRecords = [];

  for (const s of sources) {
    const failures = [];
    const gaps = [];
    const drops = [];
    let selection = { selected: [], queryAvailable: new Map(), querySampled: new Map(), duplicates: { groups: 0, recordsMerged: 0 } };
    let pages = 1;
    let exhausted = true;
    let catalogTotal = null;
    let sourceCandidates = [];

    if (fixtureDir || options.fixtureDir) {
      if (s.source === "registry") {
        const raws = Array.isArray(options.registryDatasets) ? options.registryDatasets : DATASETS;
        sourceCandidates = raws.map((raw) => ({ raw, stratumId: null }));
        catalogTotal = sourceCandidates.length;
        selection = {
          selected: sourceCandidates.map((c) => ({ ...c, queryId: "registry" })),
          queryAvailable: new Map(), querySampled: new Map(), duplicates: { groups: 0, recordsMerged: 0 },
        };
        pages = 1; exhausted = true;
      } else {
        let raws;
        try {
          raws = await readFixtureSource(fixtureDir, s.source);
        } catch (e) {
          failures.push({ code: "fixture-missing", message: e.message });
          raws = [];
        }
        catalogTotal = raws.length;
        const candidates = raws.map((raw) => ({ raw, stratumId: s.queries?.[0]?.id || "fixture" }));
        sourceCandidates = candidates;
        if (s.source === "statcan") {
          selection = selectStatcan(candidates, { ...s, queries: s.queries || [] }, target, seed);
        } else {
          // Fixture files represent the complete available page; select with configured query targets.
          selection = selectExternal(s.source, candidates, s, target, seed, s.queries || []);
        }
        pages = 1;
        exhausted = true;
      }
    } else if (!s.enabled) {
      failures.push({ code: "source-disabled", message: "Source disabled by configuration" });
      gaps.push({ code: "source-skipped", message: "Configured source is disabled" });
      pages = 0; exhausted = true;
    } else if (s.source === "registry") {
      const raws = Array.isArray(options.registryDatasets) ? options.registryDatasets : DATASETS;
      sourceCandidates = raws.map((raw) => ({ raw, stratumId: null }));
      catalogTotal = sourceCandidates.length;
      selection = {
        selected: sourceCandidates.map((c) => ({ ...c, queryId: "registry" })),
        queryAvailable: new Map(), querySampled: new Map(), duplicates: { groups: 0, recordsMerged: 0 },
      };
      pages = 1; exhausted = true;
    } else if (s.source === "data.gov") {
      const fetched = await fetchDataGov(s, options, failures);
      sourceCandidates = fetched.candidates;
      pages = fetched.pages; exhausted = fetched.exhausted; catalogTotal = fetched.catalogTotal;
      selection = selectExternal("data.gov", sourceCandidates, s, target, seed, s.queries || []);
    } else if (s.source === "open.canada.ca") {
      const fetched = await fetchOpenCanada(s, options, failures);
      sourceCandidates = fetched.candidates;
      pages = fetched.pages; exhausted = fetched.exhausted; catalogTotal = fetched.catalogTotal;
      selection = selectExternal("open.canada.ca", sourceCandidates, s, target, seed, s.queries || []);
      await attachSocrataMetadata(s, selection.selected, options, failures);
    } else if (s.source === "data.europa.eu") {
      const fetched = await fetchDataEuropa(s, options, failures);
      sourceCandidates = fetched.candidates;
      pages = fetched.pages; exhausted = fetched.exhausted; catalogTotal = fetched.catalogTotal;
      selection = selectExternal("data.europa.eu", sourceCandidates, s, target, seed, s.queries || []);
    } else if (s.source === "statcan") {
      const fetched = await fetchStatcan(s, options, failures);
      sourceCandidates = fetched.candidates;
      pages = fetched.pages; exhausted = fetched.exhausted; catalogTotal = fetched.catalogTotal;
      selection = selectStatcan(sourceCandidates, s, target, seed);
    } else {
      failures.push({ code: "unsupported-source", message: `No harvester for ${s.source}` });
    }

    const sourceTarget = s.source === "registry" ? (catalogTotal ?? selection.selected.length) : target;
    const sourceMax = Math.min(s.maxRecords ?? maxSource, maxSource);
    let selected = selection.selected;
    if (selected.length > sourceMax) {
      drops.push({ reason: "source-record-cap", count: selected.length - sourceMax, limit: sourceMax });
      selected = selected.slice(0, sourceMax);
    }

    const records = [];
    const seenRecordKeys = new Set();
    for (const entry of selected) {
      const rec = normalizeRecord(s.source, entry.raw, now, {
        scheme,
        metadataLicence: s.metadataLicence,
      });
      integrateExternal(rec, scheme, ext);
      const recDrops = rec.__drops || [];
      for (const d of recDrops) drops.push(d);
      try { delete rec.__drops; } catch { /* non-enumerable */ }
      if (seenRecordKeys.has(rec.key)) continue;
      seenRecordKeys.add(rec.key);
      records.push(rec);
    }
    records.sort((a, b) => cmpStr(a.key, b.key));
    allRecords.push(...records);

    const sampled = records.length;
    const strata = buildStrata(s.source, s, sourceCandidates, selected, selection.queryAvailable, selection.querySampled);
    const isRegistry = s.source === "registry";
    const exhaustive = isRegistry ? true : (catalogTotal != null && sampled >= catalogTotal && !!exhausted);
    if (!isRegistry) {
      if (sampled < target) gaps.push({ code: "sample-shortfall", message: `target ${target}, sampled ${sampled}`, requested: target, sampled });
      if (catalogTotal == null) gaps.push({ code: "catalog-total-unknown", message: "Catalog total was not reported; coverage cannot be bounded by total." });
      else if (sampled < catalogTotal) gaps.push({ code: "sampled-partial", message: `sampled ${sampled} of catalog total ${catalogTotal}`, requested: target, sampled, catalogTotal });
      if (s.source === "statcan") gaps.push({ code: "no-bounded-live-endpoint", message: "Statistics Canada is harvested from the offline full snapshot and has no bounded live endpoint." });
      if (failures.length) gaps.push({ code: "source-failures", message: `${failures.length} source failure(s) recorded`, failures: failures.length });
      if (drops.length) gaps.push({ code: "source-drops", message: `${drops.length} record/field/url drop(s) recorded`, drops: drops.length });
    }
    let status = "complete";
    if (failures.length && !sampled) status = "failed";
    else if (failures.length || gaps.length) status = "partial";
    if (!s.enabled && !fixtureDir) status = "skipped";

    builtSources.push({
      source: s.source,
      catalogUrl: s.catalogUrl,
      apiKind: s.apiKind,
      metadataLicence: clone(s.metadataLicence || {}),
      harvestedAt: now,
      stalenessDays: s.stalenessDays ?? 7,
      target: sourceTarget,
      catalogTotal: catalogTotal ?? null,
      records: sampled,
      sampled,
      exhaustive,
      strata,
      paging: {
        mode: s.paging?.mode || "unknown",
        pages,
        exhausted: Boolean(exhausted),
        rewound: false,
      },
      status,
      failures,
      gaps,
      drops: drops.map((d) => sortKeysDeep(d)),
      duplicates: selection.duplicates || { groups: 0, recordsMerged: 0 },
      liveSearch: clone(s.liveSearch || { available: false, paging: null, bounded: false }),
    });
  }

  // Build shards in deterministic manifest order (source order, then shard order).
  const shardFiles = [];
  const manifestShards = [];
  const recordsBySource = new Map();
  for (const src of builtSources) recordsBySource.set(src.source, []);
  for (const rec of allRecords) {
    if (!recordsBySource.has(rec.source)) recordsBySource.set(rec.source, []);
    recordsBySource.get(rec.source).push(rec);
  }
  for (const src of builtSources) {
    const recs = (recordsBySource.get(src.source) || []).slice().sort((a, b) => cmpStr(a.key, b.key));
    const groups = packShards(src.source, recs, config.sample || {});
    for (const g of groups) {
      const body = shardBody(g.shardId, src.source, g.records);
      const file = jsonBytes(body, false);
      if (file.bytes > (config.sample?.shardBytes || LIMITS.shardBytes) || file.bytes > LIMITS.shardBytes) {
        throw new HarvestError("shard-too-large", `Shard ${g.shardId} exceeds byte cap`);
      }
      if (g.records.length < 1 || g.records.length > LIMITS.recordsPerShard) {
        throw new HarvestError("shard-count-invalid", `Shard ${g.shardId} has invalid record count`);
      }
      const sha = sha256Hex(Buffer.from(file.text, "utf8"));
      const relPath = `shards/${g.shardId}.json`;
      shardFiles.push({ path: relPath, text: file.text, body });
      manifestShards.push({
        shardId: g.shardId,
        source: src.source,
        recordCount: g.records.length,
        records: g.records.length,
        bytes: file.bytes,
        sha256: sha,
        path: relPath,
      });
    }
  }

  // Build per-source lookups against final global shard indexes.
  const shardsWithIndex = [];
  let globalShardIndex = 0;
  for (const m of manifestShards) {
    const file = shardFiles.find((f) => f.path === m.path);
    shardsWithIndex.push({ shardIndex: globalShardIndex, shardId: m.shardId, source: m.source, records: file.body.records });
    globalShardIndex++;
  }
  const lookupFiles = [];
  const manifestLookupFiles = [];
  const maxPostings = Math.min(config.sample?.maxPostingsPerKey ?? 200, 200);
  const lookupByteCap = Math.min(config.sample?.lookupBytes ?? 524288, 524288);
  const sourcesWithRecords = new Set(builtSources.map((s) => s.source));
  for (const src of builtSources) {
    const sourceShards = shardsWithIndex.filter((s) => s.source === src.source);
    const lookup = buildLookup(src.source, sourceShards, maxPostings);
    const file = jsonBytes(lookup, false);
    if (file.bytes > lookupByteCap) {
      throw new HarvestError("lookup-too-large", `Lookup for ${src.source} is ${file.bytes} bytes; cap is ${lookupByteCap}`);
    }
    const sha = sha256Hex(Buffer.from(file.text, "utf8"));
    const slug = src.source.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
    const relPath = `lookup/${slug}.json`;
    lookupFiles.push({ path: relPath, text: file.text });
    manifestLookupFiles.push({
      source: src.source,
      path: relPath,
      bytes: file.bytes,
      sha256: sha,
      conceptKeys: lookup.counts.concepts,
      tokenKeys: lookup.counts.tokens,
      cappedKeys: lookup.cappedKeys,
    });
  }

  const totalRecords = manifestShards.reduce((n, s) => n + s.recordCount, 0);
  const coverage = countMappingCoverage(allRecords);
  const manifest = {
    schemaVersion: 1,
    indexVersion: "v1",
    fixture: Boolean(fixtureDir || options.fixture),
    generatedAt: now,
    ontology: ontologyMeta,
    sample: {
      targetPerPortal: target,
      maxPerSource: maxSource,
      seed,
      strata: Array.isArray(config.sample?.strata) ? config.sample.strata : ["targeted", "theme", "format", "publisher", "recency", "language", "geography"],
    },
    totalRecords,
    sources: builtSources,
    lookup: {
      schemaVersion: 1,
      maxPostingsPerKey: maxPostings,
      maxShardsPerQuery: Math.min(config.sample?.maxShardsPerQuery ?? LIMITS.shardReads, LIMITS.shardReads),
      files: manifestLookupFiles,
    },
    shards: manifestShards,
    coverage,
  };

  if (options.write !== false) {
    await fs.mkdir(path.join(outDir, "shards"), { recursive: true });
    await fs.mkdir(path.join(outDir, "lookup"), { recursive: true });
    // Remove stale generated index files inside shards/lookup only; never touch snapshots/.
    for (const dir of ["shards", "lookup"]) {
      const dirPath = path.join(outDir, dir);
      for (const name of await fs.readdir(dirPath)) {
        if (name.endsWith(".json")) await fs.rm(path.join(dirPath, name), { force: true });
      }
    }
    for (const f of shardFiles) await fs.writeFile(path.join(outDir, f.path), f.text, "utf8");
    for (const f of lookupFiles) await fs.writeFile(path.join(outDir, f.path), f.text, "utf8");
    if (ontologyOut) {
      await fs.mkdir(path.dirname(ontologyOut), { recursive: true });
      await fs.writeFile(ontologyOut, skosFile.text, "utf8");
    }
    await fs.writeFile(path.join(outDir, "manifest.json"), jsonBytes(manifest, true).text, "utf8");
  }

  return { manifest, records: allRecords.slice().sort((a, b) => cmpStr(a.key, b.key)) };
}

// ---------------------------------------------------------------------------
// --check validation
// ---------------------------------------------------------------------------

function resolveManifestPath(outDir, relPath) {
  if (typeof relPath !== "string" || !relPath) return null;
  let p = relPath;
  if (p.startsWith("/index/v1/")) p = p.slice("/index/v1/".length);
  else if (p.startsWith("/")) p = p.replace(/^\/+/, "");
  return path.resolve(outDir, p);
}

function scanForbidden(value, trail, errors) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForbidden(v, `${trail}[${i}]`, errors));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) errors.push(`forbidden field "${k}" at ${trail}.${k}`);
    scanForbidden(v, `${trail}.${k}`, errors);
  }
}

function validEvidenceUrl(u) {
  return typeof u === "string" && isHttpsUrl(u);
}

function validateMappingSet(m, where, schemeInfo, errors) {
  if (!m || typeof m !== "object") { errors.push(`${where}: conceptMappings missing`); return; }
  const ids = schemeInfo.conceptIds;
  for (const t of TYPES) {
    if (!Array.isArray(m[t]) || !m[t].length) { errors.push(`${where}: missing conceptMappings.${t}`); continue; }
    for (const mapping of m[t]) {
      if (!mapping || typeof mapping !== "object") { errors.push(`${where}.${t}: mapping is not an object`); continue; }
      if (mapping.conceptType !== t) errors.push(`${where}.${t}: conceptType mismatch`);
      if (!["same", "related", "unresolved", "not-applicable"].includes(mapping.relation)) errors.push(`${where}.${t}: invalid relation ${mapping.relation}`);
      if (!mapping.confidenceRule || typeof mapping.confidenceRule !== "string") errors.push(`${where}.${t}: missing confidenceRule`);
      if (mapping.relation === "same" || mapping.relation === "related") {
        if (typeof mapping.conceptId !== "string" || !ids.has(mapping.conceptId)) errors.push(`${where}.${t}: unknown conceptId ${mapping.conceptId}`);
        else if (!mapping.conceptId.startsWith(`${t}:`)) errors.push(`${where}.${t}: conceptId type mismatch ${mapping.conceptId}`);
        const ev = mapping.evidence;
        if (!ev || typeof ev !== "object") errors.push(`${where}.${t}: evidence required for ${mapping.relation}`);
        else {
          if (typeof ev.quote !== "string" || ev.quote.length < 1 || ev.quote.length > 200) errors.push(`${where}.${t}: evidence quote length invalid`);
          if (!(ev.quoteLanguage == null || typeof ev.quoteLanguage === "string")) errors.push(`${where}.${t}: evidence quoteLanguage invalid`);
          if (typeof ev.sourcePath !== "string" || !ev.sourcePath) errors.push(`${where}.${t}: evidence sourcePath missing`);
          if (!ev.retrievedAt || Number.isNaN(Date.parse(ev.retrievedAt))) errors.push(`${where}.${t}: evidence retrievedAt invalid`);
        }
      } else {
        if (mapping.conceptId != null) errors.push(`${where}.${t}: conceptId must be null for ${mapping.relation}`);
        if (mapping.evidence != null) errors.push(`${where}.${t}: evidence must be null for ${mapping.relation}`);
      }
    }
  }
}

function validateRecord(record, shardSource, where, schemeInfo, errors, sourceIds) {
  if (!record || typeof record !== "object") { errors.push(`${where}: record is not an object`); return; }
  if (typeof record.key !== "string" || !record.key) errors.push(`${where}: key missing`);
  if (record.source !== shardSource) errors.push(`${where}: source mismatch`);
  if (!sourceIds.has(record.source)) errors.push(`${where}: source not in manifest`);
  for (const f of ["title", "description", "publisher", "harvestedAt", "rawSourcePath", "licenceClaim", "conceptMappings", "localizedMetadata", "provenance", "distributions"]) {
    if (!(f in record)) errors.push(`${where}: missing field ${f}`);
  }
  if (!Number.isFinite(Date.parse(record.harvestedAt))) errors.push(`${where}: harvestedAt invalid`);
  if (record.landing != null && !isHttpsUrl(record.landing)) errors.push(`${where}: landing is not a valid HTTPS URL`);
  if (record.language != null && typeof record.language !== "string") errors.push(`${where}: language invalid`);
  if (!record.licenceClaim || typeof record.licenceClaim !== "object") errors.push(`${where}: licenceClaim missing`);
  else {
    if (!["confirmed-open", "ineligible", "unknown"].includes(record.licenceClaim.status)) errors.push(`${where}: licenceClaim.status invalid`);
    if (record.licenceClaim.status === "confirmed-open" && !validEvidenceUrl(record.licenceClaim.evidenceUrl)) errors.push(`${where}: confirmed-open licence needs HTTPS evidenceUrl`);
    if (!["record", "source-metadata"].includes(record.licenceClaim.level)) errors.push(`${where}: record licenceClaim level invalid`);
  }
  if (!Array.isArray(record.provenance) || !record.provenance.length) errors.push(`${where}: provenance missing`);
  if (!Array.isArray(record.localizedMetadata)) errors.push(`${where}: localizedMetadata must be array`);
  for (let i = 0; i < (record.localizedMetadata || []).length; i++) {
    const m = record.localizedMetadata[i];
    if (!m || typeof m !== "object") { errors.push(`${where}: localizedMetadata[${i}] invalid`); continue; }
    if (!(m.language == null || typeof m.language === "string")) errors.push(`${where}: localizedMetadata[${i}].language invalid`);
    if (m.title != null && typeof m.title !== "string") errors.push(`${where}: localizedMetadata[${i}].title invalid`);
    if (m.description != null && typeof m.description !== "string") errors.push(`${where}: localizedMetadata[${i}].description invalid`);
  }
  validateMappingSet(record.conceptMappings, `${where}.conceptMappings`, schemeInfo, errors);
  if (!Array.isArray(record.distributions)) errors.push(`${where}: distributions must be array`);
  else {
    const distKeys = new Set();
    record.distributions.forEach((d, i) => {
      const dw = `${where}.distributions[${i}]`;
      if (!d || typeof d !== "object") { errors.push(`${dw}: not object`); return; }
      if (typeof d.key !== "string" || !d.key) errors.push(`${dw}: key missing`);
      if (distKeys.has(d.key)) errors.push(`${dw}: duplicate distribution key`);
      distKeys.add(d.key);
      if (d.recordKey !== record.key) errors.push(`${dw}: recordKey mismatch`);
      if (d.url != null && !isHttpsUrl(d.url)) errors.push(`${dw}: url must be HTTPS with no IP/userinfo/non-443 port`);
      if (d.accessUrl != null && !isHttpsUrl(d.accessUrl)) errors.push(`${dw}: accessUrl must be HTTPS`);
      if (!d.licenceClaim || !["confirmed-open", "ineligible", "unknown"].includes(d.licenceClaim.status)) errors.push(`${dw}: licenceClaim invalid`);
      else if (d.licenceClaim.status === "confirmed-open" && !validEvidenceUrl(d.licenceClaim.evidenceUrl)) errors.push(`${dw}: confirmed-open licence needs HTTPS evidenceUrl`);
      if (d.licenceClaim && !["distribution", "publisher-terms"].includes(d.licenceClaim.level)) errors.push(`${dw}: distribution licenceClaim level must not be inherited from the record`);
      if (!["tabular", "non-tabular", "unknown"].includes(d.tabularHint)) errors.push(`${dw}: tabularHint invalid`);
      validateMappingSet(d.conceptMappings, `${dw}.conceptMappings`, schemeInfo, errors);
    });
  }
}

function builtSourceIds(sources) {
  return new Set((sources || []).map((s) => s?.source).filter(Boolean));
}

function validateScheme(scheme, errors) {
  const s = normalizeScheme(scheme);
  const idRe = /^(measure|dimension|unit|geography|period|population|rowMeaning):[a-z0-9-]+$/;
  const ids = new Set();
  for (const c of s.concepts) {
    if (!idRe.test(c.id)) errors.push(`ontology: invalid concept id ${c.id}`);
    if (c.type !== c.id.slice(0, c.id.indexOf(":"))) errors.push(`ontology: type mismatch ${c.id}`);
    if (ids.has(c.id)) errors.push(`ontology: duplicate concept ${c.id}`);
    ids.add(c.id);
    if (!c.prefLabels.some((l) => l.language === "en")) errors.push(`ontology: ${c.id} lacks en prefLabel`);
    if (!c.prefLabels.length) errors.push(`ontology: ${c.id} lacks prefLabels`);
    for (const l of [...c.prefLabels, ...c.altLabels]) {
      if (!l.language || !l.value) errors.push(`ontology: ${c.id} has untagged label`);
    }
    for (const rel of [...c.broader, ...c.narrower, ...c.related]) {
      if (!ids.has(rel) && !s.concepts.some((x) => x.id === rel)) errors.push(`ontology: ${c.id} links unknown ${rel}`);
    }
  }
  const ur = s.concepts.find((c) => c.id === "measure:unemployment-rate");
  const qj = s.concepts.find((c) => c.id === "measure:quasi-jobless-households");
  if (!ur || !qj) errors.push("ontology: required unemployment-rate/quasi-jobless-households concepts missing");
  else {
    const urLabels = [...ur.prefLabels, ...ur.altLabels].map((l) => l.value.toLowerCase());
    const qjLabels = [...qj.prefLabels, ...qj.altLabels].map((l) => l.value.toLowerCase());
    if (!urLabels.includes("jobless rate")) errors.push("ontology: measure:unemployment-rate must include altLabel \"jobless rate\"");
    if (qjLabels.includes("jobless rate")) errors.push("ontology: quasi-jobless households must not include \"jobless rate\"");
    if (urLabels.some((l) => l.includes("quasi-jobless"))) errors.push("ontology: unemployment-rate must not include quasi-jobless synonyms");
    if (!qj.related.includes("measure:unemployment-rate")) errors.push("ontology: quasi-jobless households must be related to unemployment-rate");
  }
  return { ...s, conceptIds: ids };
}

export async function checkIndex(options = {}) {
  const outDir = path.resolve(options.outDir || path.join(REPO_ROOT, "public/index/v1"));
  const manifestPath = path.join(outDir, "manifest.json");
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch (e) {
    throw new HarvestError("manifest-missing", `Cannot read manifest at ${manifestPath}: ${e.message}`);
  }
  const loaded = await loadScheme(options.ontologyPath || path.join(REPO_ROOT, "data/ontology.json"));
  const schemeInfo = validateScheme(loaded.scheme, errors);
  const skosBase = loaded.scheme.id || "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1";
  const skos = serializeSkos(loaded.scheme, skosBase);
  const skosFile = jsonBytes(skos, true);
  const expectedOntologySha = sha256Hex(Buffer.from(skosFile.text, "utf8"));
  const outIsPublic = outDir === path.resolve(REPO_ROOT, "public/index/v1") || outDir.startsWith(path.resolve(REPO_ROOT, "public/index/v1") + path.sep);

  if (manifest.schemaVersion !== 1) errors.push("manifest.schemaVersion must be 1");
  if (manifest.indexVersion !== "v1") errors.push("manifest.indexVersion must be v1");
  if (outIsPublic && manifest.fixture === true) errors.push("public index must not have fixture: true");
  if (!Number.isFinite(Date.parse(manifest.generatedAt))) errors.push("manifest.generatedAt invalid");
  if (!manifest.ontology || manifest.ontology.sha256 !== expectedOntologySha) errors.push("manifest.ontology.sha256 does not match generated SKOS bytes");
  if (manifest.ontology && manifest.ontology.version !== String(loaded.scheme.version || "1.0.0")) errors.push("manifest.ontology.version mismatch");
  if (outIsPublic) {
    const expectedOntologyPath = path.resolve(REPO_ROOT, "public/ontology/v1/scheme.jsonld");
    if (!(await fileExists(expectedOntologyPath))) errors.push("public ontology scheme.jsonld is missing");
    else {
      const bytes = await fs.readFile(expectedOntologyPath);
      if (sha256Hex(bytes) !== manifest.ontology?.sha256) errors.push("public ontology scheme.jsonld hash does not match manifest");
    }
  }
  const sample = manifest.sample || {};
  if (!(Number.isInteger(sample.targetPerPortal) && sample.targetPerPortal >= 200 && sample.targetPerPortal <= 500)) errors.push("manifest.sample.targetPerPortal must be 200-500");
  if (!(Number.isInteger(sample.maxPerSource) && sample.maxPerSource >= 1 && sample.maxPerSource <= LIMITS.recordsPerSource)) errors.push("manifest.sample.maxPerSource must be <= 3000");
  if (!sample.seed || typeof sample.seed !== "string") errors.push("manifest.sample.seed missing");
  if (!Array.isArray(sample.strata) || !sample.strata.length) errors.push("manifest.sample.strata missing");

  scanForbidden(manifest, "manifest", errors);
  const sourceIds = builtSourceIds(manifest.sources);
  if (!Array.isArray(manifest.sources) || !manifest.sources.length) errors.push("manifest.sources missing");
  for (const s of manifest.sources || []) {
    const w = `manifest.sources[${s.source}]`;
    if (!s.source || !s.catalogUrl || !s.apiKind) errors.push(`${w}: source/catalogUrl/apiKind missing`);
    if (!s.metadataLicence || typeof s.metadataLicence !== "object") errors.push(`${w}: metadataLicence missing`);
    if (!Number.isFinite(Date.parse(s.harvestedAt))) errors.push(`${w}: harvestedAt invalid`);
    if (!Number.isFinite(s.stalenessDays)) errors.push(`${w}: stalenessDays missing`);
    if (!Number.isInteger(s.records) || s.records < 0) errors.push(`${w}: records invalid`);
    if (s.records > (sample.maxPerSource || 3000)) errors.push(`${w}: records exceed maxPerSource`);
    if (s.source !== "registry" && !(Number.isInteger(s.target) && s.target >= 200 && s.target <= 500)) errors.push(`${w}: external target must be 200-500`);
    if (s.source === "registry" && s.exhaustive !== true) errors.push(`${w}: registry must be exhaustive`);
    if (!Array.isArray(s.strata) || (!s.strata.length && !["failed", "skipped"].includes(s.status))) errors.push(`${w}: strata missing`);
    for (const st of s.strata || []) {
      if (!st.facet || st.value == null || !Number.isInteger(st.available) || !Number.isInteger(st.sampled) || st.sampled < 0 || st.available < st.sampled) errors.push(`${w}: invalid stratum entry`);
    }
    if (!s.paging || s.paging.rewound !== false) errors.push(`${w}: paging.rewound must be false`);
    if (s.source === "data.gov" && s.paging?.mode !== "cursor-after") errors.push(`${w}: data.gov paging mode must be cursor-after`);
    if (s.source === "open.canada.ca" && s.paging?.mode !== "ckan-start-rows") errors.push(`${w}: Open Canada paging mode must be ckan-start-rows`);
    if (s.source === "data.europa.eu" && !/page/.test(String(s.paging?.mode))) errors.push(`${w}: EU paging mode must use page`);
    if (s.source === "statcan" && s.paging?.mode !== "offline-full-snapshot") errors.push(`${w}: StatCan paging mode must be offline-full-snapshot`);
    if (!["complete", "partial", "failed", "skipped"].includes(s.status)) errors.push(`${w}: invalid status`);
    for (const f of ["failures", "gaps", "drops"]) if (!Array.isArray(s[f])) errors.push(`${w}: ${f} must be array`);
    if (!s.duplicates || !Number.isInteger(s.duplicates.groups) || !Number.isInteger(s.duplicates.recordsMerged)) errors.push(`${w}: duplicates missing`);
    if (!s.liveSearch || typeof s.liveSearch.available !== "boolean" || typeof s.liveSearch.bounded !== "boolean") errors.push(`${w}: liveSearch missing`);
    if (s.source === "statcan" && (s.liveSearch.available || s.liveSearch.bounded)) errors.push(`${w}: StatCan must not declare a bounded live endpoint`);
    if (s.source !== "registry") {
      if (s.records < s.target && !(s.gaps || []).some((g) => g.code === "sample-shortfall")) errors.push(`${w}: records < target without sample-shortfall gap`);
      if (s.catalogTotal == null && !(s.gaps || []).some((g) => g.code === "catalog-total-unknown")) errors.push(`${w}: unknown catalogTotal without gap`);
      if (s.catalogTotal != null && s.records < s.catalogTotal && !(s.gaps || []).some((g) => g.code === "sampled-partial")) errors.push(`${w}: sampled < catalogTotal without sampled-partial gap`);
      if (s.source === "statcan" && !(s.gaps || []).some((g) => g.code === "no-bounded-live-endpoint")) errors.push(`${w}: StatCan skipped live endpoint not disclosed`);
    }
    if (!s.source || !sourceIds.has(s.source)) errors.push(`${w}: source missing`);
  }

  const shards = Array.isArray(manifest.shards) ? manifest.shards : [];
  if (!shards.length) errors.push("manifest.shards missing");
  let loadedShards = [];
  let totalFromShards = 0;
  const globalRecordKeys = new Set();
  const bytesByShardPath = new Map();
  for (let i = 0; i < shards.length; i++) {
    const entry = shards[i];
    const w = `manifest.shards[${i}]`;
    for (const f of ["shardId", "source", "recordCount", "bytes", "sha256", "path"]) {
      if (entry[f] == null) errors.push(`${w}: missing ${f}`);
    }
    if (!/^[a-f0-9]{64}$/.test(String(entry.sha256 || ""))) errors.push(`${w}: sha256 must be 64 lowercase hex`);
    if (!(Number.isInteger(entry.recordCount) && entry.recordCount >= 1 && entry.recordCount <= LIMITS.recordsPerShard)) errors.push(`${w}: recordCount must be 1-500`);
    if (!(Number.isInteger(entry.bytes) && entry.bytes >= 1 && entry.bytes <= LIMITS.shardBytes)) errors.push(`${w}: bytes must be 1-1048576`);
    const full = resolveManifestPath(outDir, entry.path);
    if (!full) { errors.push(`${w}: invalid path`); continue; }
    let buf;
    try { buf = await fs.readFile(full); } catch { errors.push(`${w}: shard file missing ${entry.path}`); continue; }
    if (buf.length !== entry.bytes) errors.push(`${w}: byte size mismatch`);
    if (sha256Hex(buf) !== entry.sha256) errors.push(`${w}: sha256 mismatch`);
    let shard;
    try { shard = JSON.parse(buf.toString("utf8")); } catch { errors.push(`${w}: shard is not valid JSON`); continue; }
    if (shard.schemaVersion !== 1) errors.push(`${w}: shard.schemaVersion must be 1`);
    if (shard.shardId !== entry.shardId) errors.push(`${w}: shardId mismatch`);
    if (shard.source !== entry.source) errors.push(`${w}: source mismatch`);
    if (!Array.isArray(shard.records)) { errors.push(`${w}: records missing`); continue; }
    if (shard.records.length !== entry.recordCount) errors.push(`${w}: recordCount mismatch`);
    if (shard.recordCount != null && shard.recordCount !== shard.records.length) errors.push(`${w}: shard.recordCount mismatch`);
    if (shard.records.length < 1 || shard.records.length > LIMITS.recordsPerShard) errors.push(`${w}: record count out of bounds`);
    let prevKey = null;
    for (let j = 0; j < shard.records.length; j++) {
      const rec = shard.records[j];
      const rw = `${w}.records[${j}]`;
      if (prevKey != null && String(rec.key) <= prevKey) errors.push(`${rw}: records not sorted by key or duplicate`);
      prevKey = String(rec.key);
      if (globalRecordKeys.has(rec.key)) errors.push(`${rw}: duplicate global record key ${rec.key}`);
      globalRecordKeys.add(rec.key);
      scanForbidden(rec, rw, errors);
      validateRecord(rec, entry.source, rw, schemeInfo, errors, sourceIds);
    }
    loadedShards.push({ index: i, entry, shard });
    totalFromShards += shard.records.length;
    bytesByShardPath.set(entry.path, buf.length);
  }
  if (manifest.totalRecords !== totalFromShards) errors.push("manifest.totalRecords does not equal sum of shard recordCount");
  const sumSourceRecords = (manifest.sources || []).reduce((n, s) => n + (s.records || 0), 0);
  if (sumSourceRecords !== manifest.totalRecords) errors.push("manifest.totalRecords does not equal sum of source records");
  for (const s of manifest.sources || []) {
    const count = loadedShards.filter((x) => x.entry.source === s.source).reduce((n, x) => n + x.shard.records.length, 0);
    if (count !== s.records) errors.push(`source ${s.source}: records field does not match shard records`);
  }
  // Shard per-source record count / byte caps.
  const perSourceShardCount = new Map();
  for (const x of loadedShards) perSourceShardCount.set(x.entry.source, (perSourceShardCount.get(x.entry.source) || 0) + 1);

  const lookup = manifest.lookup;
  if (!lookup || lookup.schemaVersion !== 1) errors.push("manifest.lookup.schemaVersion must be 1");
  if (!lookup || lookup.maxPostingsPerKey !== 200) errors.push("manifest.lookup.maxPostingsPerKey must be 200");
  if (!lookup || !(lookup.maxShardsPerQuery >= 1 && lookup.maxShardsPerQuery <= LIMITS.shardReads)) errors.push("manifest.lookup.maxShardsPerQuery must be <= 8");
  const lookupFileEntries = Array.isArray(lookup?.files) ? lookup.files : [];
  if (!lookupFileEntries.length) errors.push("manifest.lookup.files missing");
  for (let i = 0; i < lookupFileEntries.length; i++) {
    const e = lookupFileEntries[i];
    const w = `manifest.lookup.files[${i}]`;
    const full = resolveManifestPath(outDir, e.path);
    if (!full) { errors.push(`${w}: invalid path`); continue; }
    let buf;
    try { buf = await fs.readFile(full); } catch { errors.push(`${w}: lookup file missing ${e.path}`); continue; }
    if (buf.length !== e.bytes) errors.push(`${w}: byte size mismatch`);
    if (buf.length > 524288) errors.push(`${w}: lookup file exceeds 512 KiB`);
    if (sha256Hex(buf) !== e.sha256) errors.push(`${w}: sha256 mismatch`);
    let lf;
    try { lf = JSON.parse(buf.toString("utf8")); } catch { errors.push(`${w}: invalid JSON`); continue; }
    if (lf.schemaVersion !== 1 || lf.indexVersion !== "v1" || lf.lookupVersion !== "1") errors.push(`${w}: schema/version mismatch`);
    if (lf.source !== e.source) errors.push(`${w}: source mismatch`);
    if (!lf.counts || lf.counts.concepts !== Object.keys(lf.concepts || {}).length || lf.counts.tokens !== Object.keys(lf.tokens || {}).length) errors.push(`${w}: counts mismatch`);
    let postings = 0;
    let cappedKeysSeen = new Set();
    for (const kind of ["concepts", "tokens"]) {
      const obj = lf[kind];
      if (!obj || typeof obj !== "object") { errors.push(`${w}: ${kind} missing`); continue; }
      for (const [key, refs] of Object.entries(obj)) {
        if (!Array.isArray(refs)) { errors.push(`${w}: ${kind}.${key} not array`); continue; }
        if (!refs.length) errors.push(`${w}: ${kind}.${key} empty`);
        if (refs.length > 200) errors.push(`${w}: ${kind}.${key} exceeds 200 postings`);
        postings += refs.length;
        let prev = null;
        const seen = new Set();
        for (const ref of refs) {
          if (!Array.isArray(ref) || ref.length !== 3 || !ref.every((x) => Number.isInteger(x))) { errors.push(`${w}: ${kind}.${key} invalid postingRef`); continue; }
          const [si, ro, doIdx] = ref;
          const sh = loadedShards[si];
          if (!sh) { errors.push(`${w}: ${kind}.${key} shard index out of range`); continue; }
          if (ro < 0 || ro >= sh.shard.records.length) { errors.push(`${w}: ${kind}.${key} record ordinal out of range`); continue; }
          const rec = sh.shard.records[ro];
          if (doIdx < -1 || doIdx >= (rec.distributions || []).length) { errors.push(`${w}: ${kind}.${key} distribution ordinal out of range`); continue; }
          if (sh.entry.source !== lf.source) errors.push(`${w}: ${kind}.${key} ref source mismatch`);
          const tuple = ref.join(",");
          if (seen.has(tuple)) errors.push(`${w}: ${kind}.${key} duplicate ref`);
          seen.add(tuple);
          if (prev != null && refSort(prev, ref) >= 0) errors.push(`${w}: ${kind}.${key} refs not sorted`);
          prev = ref;
          if (kind === "concepts") {
            const target = doIdx === -1 ? rec : rec.distributions[doIdx];
            let found = false;
            for (const t of TYPES) for (const m of target.conceptMappings?.[t] || []) {
              if ((m.relation === "same" || m.relation === "related") && m.conceptId === key) found = true;
            }
            if (!found) errors.push(`${w}: concepts.${key} ref does not match a same/related mapping`);
          }
        }
      }
    }
    if (lf.counts && lf.counts.postings !== postings) errors.push(`${w}: counts.postings mismatch`);
    const capped = Array.isArray(lf.cappedKeys) ? lf.cappedKeys : [];
    if (!Array.isArray(lf.cappedKeys)) errors.push(`${w}: cappedKeys must be array`);
    for (const ck of capped) {
      if (!ck || !["concept", "token"].includes(ck.kind) || !ck.key || !Number.isInteger(ck.kept) || !Number.isInteger(ck.total)) { errors.push(`${w}: invalid cappedKeys entry`); continue; }
      const map = ck.kind === "concept" ? lf.concepts : lf.tokens;
      if (!map || !map[ck.key]) errors.push(`${w}: cappedKeys key absent ${ck.key}`);
      else if (map[ck.key].length !== ck.kept) errors.push(`${w}: cappedKeys kept mismatch ${ck.key}`);
      if (ck.kept > 200 || ck.total < ck.kept) errors.push(`${w}: cappedKeys bounds invalid ${ck.key}`);
      cappedKeysSeen.add(`${ck.kind}:${ck.key}`);
    }
    for (const kind of ["concepts", "tokens"]) {
      for (const [key, refs] of Object.entries(lf[kind] || {})) {
        if (refs.length === 200 && !cappedKeysSeen.has(`${kind === "concepts" ? "concept" : "token"}:${key}`)) {
          // Exactly 200 may be an uncapped boundary case; only >200 is unambiguous, which is rejected above.
        }
      }
    }
    if (e.cappedKeys && Array.isArray(e.cappedKeys) && e.cappedKeys.length !== capped.length) errors.push(`${w}: manifest cappedKeys count mismatch`);
    if (e.conceptKeys !== Object.keys(lf.concepts || {}).length) errors.push(`${w}: conceptKeys mismatch`);
    if (e.tokenKeys !== Object.keys(lf.tokens || {}).length) errors.push(`${w}: tokenKeys mismatch`);
  }
  const lookupSources = new Set(lookupFileEntries.map((e) => e.source));
  for (const s of manifest.sources || []) {
    if (!lookupSources.has(s.source)) errors.push(`manifest.lookup: missing lookup file for source ${s.source}`);
  }
  if (errors.length) {
    const err = new HarvestError("check-failed", `Index check failed with ${errors.length} error(s): ${errors.slice(0, 20).join("; ")}`, { errors });
    throw err;
  }
  const coverage = manifest.coverage || countMappingCoverage(loadedShards.flatMap((x) => x.shard.records));
  return {
    ok: true,
    outDir,
    manifest,
    shards: loadedShards.length,
    records: totalFromShards,
    lookupFiles: lookupFileEntries.length,
    coverage,
    ontologySource: loaded.source,
  };
}

// ---------------------------------------------------------------------------
// CLI main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { process.stdout.write(usage()); return; }
  // CLI refreshes are complete only with a matching immutable graph. Library
  // callers can still use harvest() / checkIndex() independently for staging.
  const { buildNodeSnapshot, checkNodeSnapshot } = await import("./build-nodes.mjs");
  const graphOptions = { outDir: opts.outDir, ontologyPath: opts.ontologyPath };
  if (opts.check) {
    const result = await checkIndex({
      ontologyPath: opts.ontologyPath,
      outDir: opts.outDir,
    });
    const graph = await checkNodeSnapshot(graphOptions);
    process.stdout.write(`OK: ${graph.snapshotId}, ${graph.nodeCount} nodes, ${graph.edgeCount} edges\n`);
    const cov = result.coverage;
    process.stdout.write(`OK: ${result.records} records in ${result.shards} shard(s), ${result.lookupFiles} lookup file(s), 7-type coverage ${cov.fullSevenTypeRecords}/${cov.records} records and ${cov.fullSevenTypeDistributions}/${cov.distributions} distributions, ontology ${result.ontologySource}\n`);
    return;
  }
  const result = await harvest({
    configPath: opts.configPath,
    ontologyPath: opts.ontologyPath,
    outDir: opts.outDir,
    ontologyOut: opts.ontologyOut,
    now: opts.now,
    fixtureDir: opts.fixtureDir,
    sampleTarget: opts.sampleTarget,
    maxRecords: opts.maxRecords,
  });
  const graph = await buildNodeSnapshot(graphOptions);
  await checkNodeSnapshot(graphOptions);
  process.stdout.write(`Verified ${graph.snapshotId}, ${graph.nodeCount} nodes, ${graph.edgeCount} edges\n`);
  const m = result.manifest;
  process.stdout.write(`Harvested ${m.totalRecords} metadata records across ${m.sources.length} source(s); fixture=${m.fixture}; shards=${m.shards.length}; generatedAt=${m.generatedAt}\n`);
  for (const s of m.sources) {
    process.stdout.write(`- ${s.source}: records=${s.records}/${s.target} catalogTotal=${s.catalogTotal ?? "unknown"} status=${s.status} gaps=${s.gaps.length} failures=${s.failures.length} drops=${s.drops.length}\n`);
  }
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  main().catch((e) => {
    const msg = e instanceof HarvestError ? `${e.code}: ${e.message}` : (e && e.message ? e.message : String(e));
    process.stderr.write(`harvest-index error: ${msg}\n`);
    process.exitCode = 1;
  });
}
