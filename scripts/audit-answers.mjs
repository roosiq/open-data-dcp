// Independent live publisher-parity audit for the 20-answer acceptance check
// (SC-003). No expected figures are stored in this file: every expected value
// is fetched fresh from the publisher and compared with the API answer,
// evidence, filters, calculation metadata, and fresh replay.
//
// Network is opt-in only. Provide a base URL with --base-url, a positional
// URL argument, or the BASE_URL environment variable. Offline checks:
//   node scripts/audit-answers.mjs --help
//   node scripts/audit-answers.mjs --dry-run
//
// Full audit (default = 20 answers):
//   node scripts/audit-answers.mjs --base-url http://127.0.0.1:8787
//   BASE_URL=http://127.0.0.1:8787 node scripts/audit-answers.mjs
//
// Optional mixed suite (still 20 answers: 18 Eurostat + 2 Nova Scotia):
//   node scripts/audit-answers.mjs --suite mixed --base-url http://127.0.0.1:8787

import path from "node:path";
import { pathToFileURL } from "node:url";

export const AUDIT_SUITE_SIZE = 20;
export const EUROSTAT_DATASET = "demo_gind";
export const EUROSTAT_ORIGIN = "https://ec.europa.eu";
export const NS_EXPORT_URL =
  "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD";

const EUROSTAT_YEARS = [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024];
const MIXED_EUROSTAT_YEARS = [2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024];
const EUROSTAT_COUNTRIES = [
  { geo: "DE", geoName: "Germany", geographyId: "geography:de" },
  { geo: "FR", geoName: "France", geographyId: "geography:fr" },
];

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameValue(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

function isObj(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function eurostatQuestion(geoName, year) {
  return `What was the resident population of ${geoName} on 1 January ${year}?`;
}

function nsNamesQuestion(year) {
  return `Which five girls' names were most common in Nova Scotia in ${year}?`;
}

export function buildAuditPlan({ suite = "eurostat" } = {}) {
  if (suite !== "eurostat" && suite !== "mixed") {
    throw new Error(`unknown suite: ${suite}`);
  }
  const items = [];
  const years = suite === "mixed" ? MIXED_EUROSTAT_YEARS : EUROSTAT_YEARS;
  for (const country of EUROSTAT_COUNTRIES) {
    for (const year of years) {
      items.push({
        id: `eurostat-${country.geo.toLowerCase()}-${year}`,
        kind: "eurostat",
        question: eurostatQuestion(country.geoName, year),
        geo: country.geo,
        geoName: country.geoName,
        geographyId: country.geographyId,
        year,
      });
    }
  }
  if (suite === "mixed") {
    for (const year of [2024, 2025]) {
      items.push({
        id: `ns-names-${year}`,
        kind: "ns-names",
        question: nsNamesQuestion(year),
        year,
        sex: "F",
        sexLabel: "female",
        n: 5,
      });
    }
  }
  if (items.length !== AUDIT_SUITE_SIZE) {
    throw new Error(`suite ${suite} planned ${items.length} answers, expected ${AUDIT_SUITE_SIZE}`);
  }
  return items;
}

// Independent JSON-stat reader: locate (freq=A, indic_de=JAN, geo, time) via
// the publisher's declared dimension order/size and read the value directly.
export function parseEurostatJsonStatValue(json, { geo, year, indic = "JAN" }) {
  if (!isObj(json) || !isObj(json.dimension) || !isObj(json.value)) {
    throw new Error("invalid Eurostat JSON-stat response");
  }
  const ids = Array.isArray(json.id) ? json.id : Object.keys(json.dimension);
  const sizes = Array.isArray(json.size) ? json.size : null;
  if (!sizes || ids.length !== sizes.length || sizes.length === 0) {
    throw new Error("Eurostat JSON-stat response lacks id/size dimensions");
  }
  const coords = { freq: "A", indic_de: indic, geo, time: String(year) };
  let flat = 0;
  for (let i = 0; i < ids.length; i += 1) {
    const dimId = ids[i];
    const dim = json.dimension[dimId];
    if (!isObj(dim) || !isObj(dim.category) || !isObj(dim.category.index)) {
      throw new Error(`Eurostat JSON-stat missing dimension ${dimId}`);
    }
    const code = Object.prototype.hasOwnProperty.call(coords, dimId)
      ? coords[dimId]
      : Object.keys(dim.category.index)[0];
    const pos = dim.category.index[code];
    if (pos === undefined || !Number.isInteger(pos)) {
      throw new Error(`Eurostat JSON-stat missing category ${dimId}=${code}`);
    }
    flat = flat * sizes[i] + pos;
  }
  const raw = json.value[String(flat)];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`Eurostat JSON-stat missing numeric value at index ${flat}`);
  }
  const geoLabel = json.dimension.geo?.category?.label?.[geo];
  return {
    geo,
    year: Number(year),
    geoName: typeof geoLabel === "string" && geoLabel ? geoLabel : geo,
    value: raw,
  };
}

// Independent RFC-4180-style CSV parser (quoted fields, escaped quotes, CRLF).
export function parseCsv(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (quoted) throw new Error("CSV ended inside a quoted field");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((entry) => entry.length > 0);
}

export function parseNsCsv(text) {
  const parsed = parseCsv(text);
  if (parsed.length < 1) throw new Error("Nova Scotia CSV is empty");
  const header = parsed[0].map((name) => String(name ?? "").trim().toUpperCase());
  const required = ["YEAR", "SEX", "FIRST NAME", "COUNT"];
  const index = {};
  for (const name of required) {
    const pos = header.indexOf(name);
    if (pos < 0) throw new Error(`Nova Scotia CSV missing column ${name}`);
    index[name] = pos;
  }
  const records = [];
  for (const row of parsed.slice(1)) {
    const year = Number(String(row[index.YEAR] ?? "").trim());
    const sex = String(row[index.SEX] ?? "").trim().toUpperCase();
    const name = String(row[index["FIRST NAME"]] ?? "").trim();
    const count = Number(String(row[index.COUNT] ?? "").trim());
    if (!Number.isInteger(year) || !name || !Number.isFinite(count)) continue;
    records.push({ year, sex, name, count });
  }
  return records;
}

function compareNameKeys(a, b) {
  const al = String(a).toLowerCase();
  const bl = String(b).toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function computeNsNameRank(records, { year, sex = "F", n = 5 }) {
  const filtered = records.filter((row) => row.year === year && row.sex === sex);
  const sorted = [...filtered].sort(
    (a, b) => b.count - a.count || compareNameKeys(a.name, b.name),
  );
  if (sorted.length < n) {
    throw new Error(`Nova Scotia publisher data has only ${sorted.length} rows for ${year} ${sex}`);
  }
  const cutoff = sorted[n - 1].count;
  const selected = sorted.filter((row) => row.count >= cutoff);
  let previousCount = null;
  let previousRank = 0;
  const rows = selected.map((row, i) => {
    const rank = i > 0 && row.count === previousCount ? previousRank : i + 1;
    previousCount = row.count;
    previousRank = rank;
    return [rank, row.name, row.count];
  });
  return {
    rows,
    cutoff,
    rowsAtCutoff: selected.filter((row) => row.count === cutoff).length,
    qualifyingRows: filtered.length,
    selectedRows: selected.length,
    exceedsRequestedN: selected.length > n,
  };
}

async function fetchWithTimeout(url, options, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    const text = await response.text();
    return { status: response.status, ok: response.ok, text };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonOrError(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

async function loadEurostatExpected(items, options) {
  const euroItems = items.filter((item) => item.kind === "eurostat");
  if (euroItems.length === 0) return new Map();
  const years = [...new Set(euroItems.map((item) => item.year))].sort((a, b) => a - b);
  const geos = [...new Set(euroItems.map((item) => item.geo))];
  const url = new URL(
    `${EUROSTAT_ORIGIN}/eurostat/api/dissemination/statistics/1.0/data/${EUROSTAT_DATASET}`,
  );
  url.searchParams.set("format", "JSON");
  url.searchParams.set("lang", "EN");
  for (const geo of geos) url.searchParams.append("geo", geo);
  for (const year of years) url.searchParams.append("time", String(year));
  const response = await fetchWithTimeout(
    url.toString(),
    { method: "GET", headers: { accept: "application/json" } },
    options,
  );
  if (!response.ok) {
    throw new Error(`Eurostat publisher fetch failed with HTTP ${response.status}`);
  }
  const json = parseJsonOrError(response.text, "Eurostat publisher");
  const out = new Map();
  for (const item of euroItems) {
    const expected = parseEurostatJsonStatValue(json, {
      geo: item.geo,
      year: item.year,
    });
    out.set(item.id, {
      ...expected,
      columns: [
        { name: "geo", type: "string" },
        { name: "year", type: "integer" },
        { name: "geo_name", type: "string" },
        { name: "value", type: "integer" },
      ],
      rows: [[expected.geo, expected.year, expected.geoName, expected.value]],
    });
  }
  return out;
}

async function loadNsExpected(items, options) {
  const nsItems = items.filter((item) => item.kind === "ns-names");
  if (nsItems.length === 0) return new Map();
  const response = await fetchWithTimeout(
    NS_EXPORT_URL,
    { method: "GET", headers: { accept: "text/csv" } },
    options,
  );
  if (!response.ok) {
    throw new Error(`Nova Scotia publisher fetch failed with HTTP ${response.status}`);
  }
  const records = parseNsCsv(response.text);
  const out = new Map();
  for (const item of nsItems) {
    const ranked = computeNsNameRank(records, {
      year: item.year,
      sex: item.sex,
      n: item.n,
    });
    out.set(item.id, {
      ...ranked,
      columns: [
        { name: "rank", type: "integer" },
        { name: "name", type: "string" },
        { name: "count", type: "integer" },
      ],
      rows: ranked.rows,
    });
  }
  return out;
}

async function loadPublisherExpectations(items, options) {
  const [euro, ns] = await Promise.all([
    loadEurostatExpected(items, options),
    loadNsExpected(items, options),
  ]);
  return new Map([...euro, ...ns]);
}

async function askQuestion(baseUrl, question, options) {
  const response = await fetchWithTimeout(
    `${baseUrl}/dcp/questions`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ question }),
    },
    options,
  );
  let body = null;
  try {
    body = JSON.parse(response.text);
  } catch {
    return {
      status: response.status,
      body: null,
      error: `POST /dcp/questions returned invalid JSON (HTTP ${response.status})`,
    };
  }
  if (!response.ok) {
    return {
      status: response.status,
      body,
      error: `POST /dcp/questions HTTP ${response.status}: ${body?.detail || body?.title || "request failed"}`,
    };
  }
  return { status: response.status, body, error: null };
}

async function fetchReplay(baseUrl, token, options) {
  const response = await fetchWithTimeout(
    `${baseUrl}/dcp/questions/replay/${encodeURIComponent(token)}`,
    { method: "GET", headers: { accept: "application/json" } },
    options,
  );
  let body = null;
  try {
    body = JSON.parse(response.text);
  } catch {
    return {
      status: response.status,
      body: null,
      error: `GET replay returned invalid JSON (HTTP ${response.status})`,
    };
  }
  if (!response.ok) {
    return {
      status: response.status,
      body,
      error: `GET replay HTTP ${response.status}: ${body?.detail || body?.title || "request failed"}`,
    };
  }
  return { status: response.status, body, error: null };
}

function expectedFilters(item) {
  if (item.kind === "eurostat") {
    return {
      evidenceFilters: {},
      requested: {
        measure: ["measure:population"],
        geography: [item.geographyId],
        period: { kind: "date", year: item.year, month: 1, day: 1 },
        dimensions: [],
        filters: {},
      },
      calculationFilters: {
        geography: [item.geographyId],
        period: { kind: "date", year: item.year, month: 1, day: 1 },
        dimensions: [],
        filters: {},
      },
    };
  }
  return {
    evidenceFilters: { sex: "female" },
    requested: {
      measure: ["measure:name-count"],
      geography: ["geography:ca-ns"],
      period: { kind: "year", year: item.year },
      dimensions: ["dimension:sex-girls"],
      filters: {},
    },
    calculationFilters: {
      geography: ["geography:ca-ns"],
      period: { kind: "year", year: item.year },
      dimensions: ["dimension:sex-girls"],
      filters: {},
    },
  };
}

function checkResourceUrl(item, rawUrl, errors) {
  let url;
  try {
    url = new URL(String(rawUrl || ""));
  } catch {
    errors.push("evidence.resourceUrl is not a valid URL");
    return;
  }
  if (url.protocol !== "https:") {
    errors.push(`evidence.resourceUrl must be https, got ${url.protocol}`);
    return;
  }
  if (item.kind === "eurostat") {
    if (url.hostname.toLowerCase() !== "ec.europa.eu") {
      errors.push(`evidence.resourceUrl host is ${url.hostname}, expected ec.europa.eu`);
    }
    if (!url.pathname.includes(`/eurostat/api/dissemination/statistics/1.0/data/${EUROSTAT_DATASET}`)) {
      errors.push("evidence.resourceUrl is not the Eurostat demo_gind dissemination endpoint");
    }
    const geos = url.searchParams.getAll("geo").map((value) => value.toUpperCase());
    if (!geos.includes(item.geo)) {
      errors.push(`evidence.resourceUrl geo missing ${item.geo}`);
    }
    const times = url.searchParams.getAll("time");
    if (!times.includes(String(item.year))) {
      errors.push(`evidence.resourceUrl time missing ${item.year}`);
    }
    return;
  }
  if (url.hostname.toLowerCase() !== "data.novascotia.ca") {
    errors.push(`evidence.resourceUrl host is ${url.hostname}, expected data.novascotia.ca`);
  }
  if (!url.pathname.startsWith("/api/v3/views/emf8-vmuy/export.csv")) {
    errors.push("evidence.resourceUrl is not the Nova Scotia v3 export path");
  }
}

function checkEvidence(item, body, expected, errors) {
  const evidence = Array.isArray(body?.evidence) ? body.evidence : [];
  if (evidence.length !== 1) {
    errors.push(`evidence must contain exactly 1 item, got ${evidence.length}`);
    return null;
  }
  const ev = evidence[0];
  if (!isObj(ev)) {
    errors.push("evidence[0] is not an object");
    return null;
  }
  for (const field of [
    "publisher",
    "dataset",
    "resourceUrl",
    "period",
    "filters",
    "calculation",
    "retrievedAt",
    "licence",
    "credit",
    "limitations",
    "changes",
    "freshOrTemporary",
    "sourceStatus",
    "reproducibleQuery",
  ]) {
    if (!(field in ev)) errors.push(`evidence missing required field ${field}`);
  }
  if (!isIsoTimestamp(ev.retrievedAt)) errors.push("evidence.retrievedAt is not ISO 8601");
  if (typeof ev.publisher !== "string" || !ev.publisher.trim()) {
    errors.push("evidence.publisher is empty");
  }
  if (typeof ev.dataset !== "string" || !ev.dataset.trim()) {
    errors.push("evidence.dataset is empty");
  }
  if (typeof ev.credit !== "string" || !ev.credit.trim()) {
    errors.push("evidence.credit is empty");
  }
  if (!Array.isArray(ev.limitations)) errors.push("evidence.limitations must be an array");
  if (!Array.isArray(ev.changes)) errors.push("evidence.changes must be an array");
  if (!isObj(ev.sourceStatus)) errors.push("evidence.sourceStatus must be an object");
  checkResourceUrl(item, ev.resourceUrl, errors);

  if (item.kind === "eurostat") {
    if (!/eurostat/i.test(String(ev.publisher || ""))) {
      errors.push(`evidence.publisher ${JSON.stringify(ev.publisher)} is not Eurostat`);
    }
    if (!/demo_gind|population on 1 january/i.test(String(ev.dataset || ""))) {
      errors.push(`evidence.dataset ${JSON.stringify(ev.dataset)} is not the Eurostat Jan 1 dataset`);
    }
    if (!/1 january/i.test(String(ev.period || "")) || !String(ev.period || "").includes(String(item.year))) {
      errors.push(`evidence.period ${JSON.stringify(ev.period)} is not 1 January ${item.year}`);
    }
  } else {
    if (!/nova scotia|nouvelle-écosse/i.test(String(ev.publisher || ""))) {
      errors.push(`evidence.publisher ${JSON.stringify(ev.publisher)} is not Nova Scotia`);
    }
    if (!/baby names/i.test(String(ev.dataset || ""))) {
      errors.push(`evidence.dataset ${JSON.stringify(ev.dataset)} is not the baby names dataset`);
    }
    if (!String(ev.period || "").toLowerCase().includes("calendar year") ||
        !String(ev.period || "").includes(String(item.year))) {
      errors.push(`evidence.period ${JSON.stringify(ev.period)} is not the ${item.year} calendar year`);
    }
  }

  const licence = ev.licence;
  if (!isObj(licence)) {
    errors.push("evidence.licence must be an object");
  } else {
    const wantLicence = item.kind === "eurostat" ? "CC-BY-4.0" : "ns-oglns";
    if (licence.id !== wantLicence) {
      errors.push(`evidence.licence.id expected ${wantLicence}, got ${JSON.stringify(licence.id)}`);
    }
    try {
      const licenceUrl = new URL(String(licence.url || ""));
      if (licenceUrl.protocol !== "https:") errors.push("evidence.licence.url must be https");
    } catch {
      errors.push("evidence.licence.url is not a valid URL");
    }
    if (licence.commercial !== true) errors.push("evidence.licence.commercial must be true");
    if (licence.shareAlike !== false) errors.push("evidence.licence.shareAlike must be false");
    if (typeof licence.credit !== "string" || !licence.credit.trim()) {
      errors.push("evidence.licence.credit is empty");
    }
  }

  const calc = ev.calculation;
  if (!isObj(calc)) {
    errors.push("evidence.calculation must be an object");
  } else {
    if (item.kind === "eurostat") {
      if (calc.operation !== "lookup") {
        errors.push(`evidence.calculation.operation expected lookup, got ${JSON.stringify(calc.operation)}`);
      }
    } else {
      if (calc.operation !== "rank_top_n") {
        errors.push(`evidence.calculation.operation expected rank_top_n, got ${JSON.stringify(calc.operation)}`);
      }
      if (calc.params?.n !== item.n) {
        errors.push(`evidence.calculation.params.n expected ${item.n}, got ${JSON.stringify(calc.params?.n)}`);
      }
      if (calc.params?.ensureTies !== true) {
        errors.push("evidence.calculation.params.ensureTies must be true");
      }
      const wantTies = {
        cutoff: expected.cutoff,
        exceedsRequestedN: expected.exceedsRequestedN,
        rows: expected.selectedRows,
      };
      if (!sameValue(calc.ties, wantTies)) {
        errors.push(
          `evidence.calculation.ties expected ${JSON.stringify(wantTies)}, got ${JSON.stringify(calc.ties)}`,
        );
      }
      if (calc.inputs?.rowCount !== expected.qualifyingRows) {
        errors.push(
          `evidence.calculation.inputs.rowCount expected ${expected.qualifyingRows}, got ${JSON.stringify(calc.inputs?.rowCount)}`,
        );
      }
    }
    if (calc.partial !== false) errors.push("evidence.calculation.partial must be false");
  }

  const rq = ev.reproducibleQuery;
  if (!isObj(rq)) {
    errors.push("evidence.reproducibleQuery must be an object");
  } else {
    if (rq.resource?.url !== ev.resourceUrl) {
      errors.push("evidence.reproducibleQuery.resource.url differs from evidence.resourceUrl");
    }
    if (!isObj(rq.filters) || !isObj(rq.filters.requested)) {
      errors.push("evidence.reproducibleQuery.filters.requested is missing");
    }
  }
  return ev;
}

function checkFilters(item, body, ev, errors) {
  const want = expectedFilters(item);
  if (!isObj(ev?.filters) || !sameValue(ev.filters, want.evidenceFilters)) {
    errors.push(
      `evidence.filters expected ${JSON.stringify(want.evidenceFilters)}, got ${JSON.stringify(ev?.filters)}`,
    );
  }
  const requested = ev?.reproducibleQuery?.filters?.requested;
  if (!isObj(requested)) {
    errors.push("reproducibleQuery.filters.requested missing");
  } else {
    for (const [key, value] of Object.entries(want.requested)) {
      if (!sameValue(requested[key], value)) {
        errors.push(
          `reproducibleQuery.filters.requested.${key} expected ${JSON.stringify(value)}, got ${JSON.stringify(requested[key])}`,
        );
      }
    }
  }
  const calcFilters = ev?.calculation?.inputs?.filters;
  if (!isObj(calcFilters)) {
    errors.push("evidence.calculation.inputs.filters missing");
  } else {
    for (const [key, value] of Object.entries(want.calculationFilters)) {
      if (!sameValue(calcFilters[key], value)) {
        errors.push(
          `evidence.calculation.inputs.filters.${key} expected ${JSON.stringify(value)}, got ${JSON.stringify(calcFilters[key])}`,
        );
      }
    }
  }
  const rqScope = ev?.reproducibleQuery?.scope;
  if (isObj(rqScope)) {
    if (!sameValue(rqScope.geography, want.requested.geography)) {
      errors.push(
        `reproducibleQuery.scope.geography expected ${JSON.stringify(want.requested.geography)}, got ${JSON.stringify(rqScope.geography)}`,
      );
    }
    if (!sameValue(rqScope.period, want.requested.period)) {
      errors.push(
        `reproducibleQuery.scope.period expected ${JSON.stringify(want.requested.period)}, got ${JSON.stringify(rqScope.period)}`,
      );
    }
  } else {
    errors.push("reproducibleQuery.scope missing");
  }
  if (!sameValue(body?.scope?.filters, item.kind === "eurostat" ? [] : ["sex = female"])) {
    errors.push(
      `response.scope.filters expected ${JSON.stringify(item.kind === "eurostat" ? [] : ["sex = female"])}, got ${JSON.stringify(body?.scope?.filters)}`,
    );
  }
}

function checkAnswer(item, body, expected, errors) {
  if (body?.outcome !== "answered") {
    errors.push(`outcome expected answered, got ${JSON.stringify(body?.outcome)}`);
    return null;
  }
  const answer = body.answer;
  if (!isObj(answer) || !Array.isArray(answer.columns) || !Array.isArray(answer.rows)) {
    errors.push("answered response lacks answer.columns/rows");
    return null;
  }
  if (!sameValue(answer.columns, expected.columns)) {
    errors.push(
      `answer.columns expected ${JSON.stringify(expected.columns)}, got ${JSON.stringify(answer.columns)}`,
    );
  }
  if (answer.rowCount !== expected.rows.length || answer.rows.length !== expected.rows.length) {
    errors.push(
      `answer row count expected ${expected.rows.length}, got rowCount=${answer.rowCount} rows=${answer.rows.length}`,
    );
  }
  if (!sameValue(answer.rows, expected.rows)) {
    errors.push(
      `answer rows expected ${JSON.stringify(expected.rows)}, got ${JSON.stringify(answer.rows)}`,
    );
  }
  if (answer.chart !== null) errors.push("answer.chart expected null");
  if (JSON.stringify(body).includes(item.question)) {
    errors.push("privacy: response echoed raw question text");
  }
  return answer;
}

async function checkReplay(item, baseUrl, body, answer, ev, options, errors) {
  const replayRef = body?.replay;
  if (!isObj(replayRef) || typeof replayRef.token !== "string" || !replayRef.token) {
    errors.push("answered response lacks replay.token");
    return;
  }
  if (replayRef.token.length > 8192) errors.push("replay token exceeds 8 KB");
  if (!sameValue(replayRef.query, ev?.reproducibleQuery)) {
    errors.push("response.replay.query differs from evidence.reproducibleQuery");
  }
  const replay = await fetchReplay(baseUrl, replayRef.token, options);
  if (replay.error) {
    errors.push(replay.error);
    return;
  }
  const rb = replay.body;
  if (rb?.replayStatus !== "unchanged") {
    errors.push(`replayStatus expected unchanged, got ${JSON.stringify(rb?.replayStatus)}`);
  }
  if (!Array.isArray(rb?.differences) || rb.differences.length !== 0) {
    errors.push(`replay differences expected [], got ${JSON.stringify(rb?.differences)}`);
  }
  if (rb?.outcome !== "answered") {
    errors.push(`replay outcome expected answered, got ${JSON.stringify(rb?.outcome)}`);
  }
  if (rb?.cacheStatus !== "miss") {
    errors.push(`replay cacheStatus expected miss, got ${JSON.stringify(rb?.cacheStatus)}`);
  }
  if (rb?.originalRetrievedAt !== ev?.retrievedAt) {
    errors.push(
      `replay originalRetrievedAt expected ${JSON.stringify(ev?.retrievedAt)}, got ${JSON.stringify(rb?.originalRetrievedAt)}`,
    );
  }
  if (!isIsoTimestamp(rb?.replayedAt)) errors.push("replay replayedAt is not ISO 8601");
  if (!sameValue(rb?.answer, answer)) {
    errors.push("replay answer differs from original answer");
  }
  const replayEvidence = Array.isArray(rb?.evidence) ? rb.evidence : [];
  if (replayEvidence.length !== 1) {
    errors.push(`replay evidence expected 1 item, got ${replayEvidence.length}`);
  } else {
    if (!sameValue(replayEvidence[0].filters, ev?.filters)) {
      errors.push("replay evidence.filters differs from original evidence.filters");
    }
    if (replayEvidence[0].resourceUrl !== ev?.resourceUrl) {
      errors.push("replay evidence.resourceUrl differs from original evidence.resourceUrl");
    }
  }
}

async function auditItem(item, baseUrl, expected, options) {
  const errors = [];
  const checks = {
    answer: false,
    publisherParity: false,
    evidence: false,
    filters: false,
    replay: false,
  };
  const result = {
    id: item.id,
    kind: item.kind,
    question: item.question,
    httpStatus: null,
    outcome: null,
    checks,
    errors,
    expectedRows: expected.rows,
    actualRows: null,
  };

  const response = await askQuestion(baseUrl, item.question, options);
  result.httpStatus = response.status;
  if (response.error) {
    errors.push(response.error);
    return result;
  }
  const body = response.body;
  result.outcome = body?.outcome ?? null;
  result.actualRows = body?.answer?.rows ?? null;

  const answerErrors = [];
  const answer = checkAnswer(item, body, expected, answerErrors);
  if (answerErrors.length === 0) {
    checks.answer = true;
    checks.publisherParity = true;
  } else {
    errors.push(...answerErrors.map((error) => `answer: ${error}`));
  }
  if (!answer) return result;

  const evidenceErrors = [];
  const ev = checkEvidence(item, body, expected, evidenceErrors);
  if (evidenceErrors.length === 0) checks.evidence = true;
  else errors.push(...evidenceErrors.map((error) => `evidence: ${error}`));

  const filterErrors = [];
  checkFilters(item, body, ev, filterErrors);
  if (filterErrors.length === 0) checks.filters = true;
  else errors.push(...filterErrors.map((error) => `filters: ${error}`));

  const replayErrors = [];
  await checkReplay(item, baseUrl, body, answer, ev, options, replayErrors);
  if (replayErrors.length === 0) checks.replay = true;
  else errors.push(...replayErrors.map((error) => `replay: ${error}`));

  return result;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function runAudit(options = {}) {
  const {
    baseUrl,
    suite = "eurostat",
    limit = null,
    filter = null,
    timeoutMs = 60000,
    concurrency = 2,
    fetchImpl = globalThis.fetch,
  } = options;
  if (!baseUrl || typeof baseUrl !== "string") {
    throw new Error("base URL is required (--base-url, positional URL, or BASE_URL)");
  }
  if (typeof fetchImpl !== "function") throw new Error("fetch implementation unavailable");
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const plan = buildAuditPlan({ suite });
  let selected = plan;
  if (filter) {
    const needle = String(filter).toLowerCase();
    selected = selected.filter(
      (item) =>
        item.id.toLowerCase().includes(needle) ||
        item.question.toLowerCase().includes(needle),
    );
  }
  if (limit !== null && limit !== undefined) {
    const count = Number(limit);
    if (!Number.isInteger(count) || count < 1) throw new Error("--limit must be a positive integer");
    selected = selected.slice(0, count);
  }
  if (selected.length === 0) throw new Error("no audit questions selected");

  const fetchOptions = { fetchImpl, timeoutMs };
  const expectations = await loadPublisherExpectations(selected, fetchOptions);
  const results = await mapLimit(selected, concurrency, async (item) => {
    const expected = expectations.get(item.id);
    if (!expected) throw new Error(`missing publisher expectation for ${item.id}`);
    return auditItem(item, normalizedBase, expected, fetchOptions);
  });

  const count = (predicate) => results.filter(predicate).length;
  const failed = results.filter((result) => Object.values(result.checks).some((value) => value !== true));
  const outcomes = {};
  for (const result of results) {
    const key = result.outcome === null ? "none" : String(result.outcome);
    outcomes[key] = (outcomes[key] || 0) + 1;
  }
  const summary = {
    planned: plan.length,
    selected: selected.length,
    requested: results.length,
    complete: selected.length === plan.length,
    answered: count((result) => result.checks.answer),
    publisherParityChecked: results.length,
    publisherParityPassed: count((result) => result.checks.publisherParity),
    evidenceChecked: results.length,
    evidencePassed: count((result) => result.checks.evidence),
    filtersChecked: results.length,
    filtersPassed: count((result) => result.checks.filters),
    replayChecked: count((result) => result.checks.answer),
    replayPassed: count((result) => result.checks.replay),
    failed: failed.length,
    outcomes,
  };
  const ok =
    summary.complete &&
    summary.requested === AUDIT_SUITE_SIZE &&
    summary.answered === AUDIT_SUITE_SIZE &&
    summary.publisherParityPassed === AUDIT_SUITE_SIZE &&
    summary.evidencePassed === AUDIT_SUITE_SIZE &&
    summary.filtersPassed === AUDIT_SUITE_SIZE &&
    summary.replayPassed === AUDIT_SUITE_SIZE &&
    summary.failed === 0;

  return {
    ok,
    mode: "live-audit",
    baseUrl: normalizedBase,
    suite,
    summary,
    failures: failed.map((result) => ({
      id: result.id,
      outcome: result.outcome,
      errors: result.errors,
    })),
    results,
  };
}

function usage() {
  return [
    "Usage: node scripts/audit-answers.mjs [options]",
    "",
    "Independent live publisher-parity audit for 20 answered questions (SC-003).",
    "Expected values are fetched fresh from the publisher; none are hardcoded.",
    "Network is opt-in: pass --base-url, a positional URL, or set BASE_URL.",
    "",
    "Options:",
    "  --base-url <url>       API base URL (also BASE_URL env or positional URL)",
    "  --suite <name>         eurostat (default, 20 Eurostat Jan 1 answers) or mixed",
    "                         (18 Eurostat + 2 Nova Scotia answers, still 20 total)",
    "  --dry-run              Print the planned question list without network",
    "  --limit <n>            Run only the first n selected questions (not a complete audit)",
    "  --filter <text>        Run only questions whose id or text contains <text>",
    "  --timeout-ms <ms>      Per-request timeout (default 60000)",
    "  --concurrency <n>      Concurrent questions (default 2)",
    "  --json                 Print JSON report (default)",
    "  --help, -h             Show this help",
    "",
    "Checks per answer: exact publisher rows and columns, evidence publisher/dataset/",
    "resource URL/period/licence/calculation/ties/reproducible query, evidence and",
    "requested filters, raw-question non-echo, and fresh unchanged replay (cache miss).",
  ].join("\n");
}

function parseArgs(argv) {
  const args = {
    baseUrl: null,
    suite: "eurostat",
    dryRun: false,
    limit: null,
    filter: null,
    timeoutMs: 60000,
    concurrency: 2,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--json") continue;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--base-url" || arg === "--base" || arg === "--url") {
      args.baseUrl = argv[++i];
      if (!args.baseUrl) throw new Error(`${arg} requires a URL`);
    } else if (arg === "--suite") {
      args.suite = argv[++i];
      if (!args.suite) throw new Error("--suite requires a value");
    } else if (arg === "--limit") {
      args.limit = Number(argv[++i]);
      if (!Number.isInteger(args.limit) || args.limit < 1) {
        throw new Error("--limit requires a positive integer");
      }
    } else if (arg === "--filter") {
      args.filter = argv[++i];
      if (!args.filter) throw new Error("--filter requires a value");
    } else if (arg === "--timeout-ms") {
      args.timeoutMs = Number(argv[++i]);
      if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
        throw new Error("--timeout-ms requires a positive number");
      }
    } else if (arg === "--concurrency") {
      args.concurrency = Number(argv[++i]);
      if (!Number.isInteger(args.concurrency) || args.concurrency < 1) {
        throw new Error("--concurrency requires a positive integer");
      }
    } else if (/^https?:\/\//i.test(arg) && !args.baseUrl) {
      args.baseUrl = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const plan = buildAuditPlan({ suite: args.suite });
  if (args.dryRun) {
    let selected = plan;
    if (args.filter) {
      const needle = args.filter.toLowerCase();
      selected = selected.filter(
        (item) =>
          item.id.toLowerCase().includes(needle) ||
          item.question.toLowerCase().includes(needle),
      );
    }
    if (args.limit !== null) selected = selected.slice(0, args.limit);
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          mode: "dry-run",
          suite: args.suite,
          planned: plan.length,
          selected: selected.length,
          baseUrl: null,
          items: selected.map((item) => ({
            id: item.id,
            kind: item.kind,
            question: item.question,
            geo: item.geo ?? null,
            year: item.year,
          })),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const baseUrl = args.baseUrl || process.env.BASE_URL || process.env.AUDIT_BASE_URL || null;
  if (!baseUrl) {
    throw new Error("no base URL: pass --base-url <url>, a positional URL, or set BASE_URL");
  }
  const report = await runAudit({
    baseUrl,
    suite: args.suite,
    limit: args.limit,
    filter: args.filter,
    timeoutMs: args.timeoutMs,
    concurrency: args.concurrency,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: error && error.message ? error.message : String(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
