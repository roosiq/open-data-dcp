import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Problem, b64urlDecode } from "../src/lib.js";
import { handleQuestions } from "../src/questions/api.js";
import { validate } from "../src/questions/validate.js";
import { calculate } from "../src/questions/calculate.js";
import {
  answerDigest,
  createReplayToken,
  decodeReplayToken,
  encodeReplayToken,
  replayAnswer,
  sha256Hex,
  validateReplayToken,
} from "../src/questions/replay.js";

const ORIGIN = "https://demo.example.test";
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const NS_RECORD_KEY = "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2";
const NS_DIST_KEY = "socrata:emf8-vmuy";
const NS_TOKEN_URL = "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD";
const NS_SNAPSHOT_URL = "https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD";
const EUROSTAT_RECORD_KEY = "registry:eurostat:demo_gind";
const EUROSTAT_DIST_KEY = "registry:eurostat:demo_gind:population";
const UNKNOWN_LICENCE_RECORD_KEY = "data.europa.eu:83352-metrex-population-europe-1km-grid-eurostat-2021";
const UNKNOWN_LICENCE_DIST_KEY = `${UNKNOWN_LICENCE_RECORD_KEY}:30e6dfd5-b0b5-4556-87e7-b42bd4454cb1`;
const NS_LICENCE = {
  rawId: "ns-oglns",
  rawLabel: "Open Government Licence - Nova Scotia",
  level: "distribution",
  source: "open.canada.ca",
  normalizedId: "ns-oglns",
  url: "https://support.novascotia.ca/services/open-data-portal-licence",
  commercial: true,
  shareAlike: false,
  status: "confirmed-open",
  evidenceUrl: "https://support.novascotia.ca/services/open-data-portal-licence",
  credit: "Contains information licensed under the Open Government Licence – Nova Scotia",
};

function candidate(overrides = {}) {
  return {
    candidateId: "cand-ns",
    recordKey: NS_RECORD_KEY,
    distributionKey: NS_DIST_KEY,
    title: "Nova Scotia baby names",
    publisher: "Nova Scotia Open Data",
    licenceStatus: "confirmed-open",
    answerScore: 15.5,
    discoveryScore: 16,
    record: {
      key: NS_RECORD_KEY,
      source: "open.canada.ca",
      title: "Nova Scotia baby names",
      publisher: "Nova Scotia Open Data",
      landing: "https://open.canada.ca/data/en/dataset/d4935570-ff39-d216-3500-c8d1de513dc2",
    },
    distribution: {
      key: NS_DIST_KEY,
      recordKey: NS_RECORD_KEY,
      title: "Nova Scotia baby names",
      format: "CSV",
      mediaType: "text/csv",
      url: NS_TOKEN_URL,
      accessUrl: null,
      language: "en",
      modified: "2025-06-30",
      licenceClaim: { ...NS_LICENCE },
      tabularHint: "tabular",
    },
    searchStatus: { indexed: true, searchedLive: false, reachable: null, queryable: null, reasons: [] },
    ...overrides,
  };
}

function table(overrides = {}) {
  return {
    columns: [
      { name: "year", type: "integer" },
      { name: "sex", type: "string" },
      { name: "name", type: "string" },
      { name: "count", type: "integer" },
    ],
    rows: [
      [2024, "female", "Charlotte", 35],
      [2024, "female", "Amelia", 31],
      [2024, "female", "Isla", 29],
      [2024, "female", "Olivia", 29],
      [2024, "female", "Ivy", 27],
      [2024, "female", "Ava", 20],
      [2024, "male", "Noah", 40],
    ],
    dataRows: 7,
    bytes: 1200,
    truncated: false,
    truncationReasons: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    lateJsonKeys: [],
    keysDiscoveredAfterData: false,
    raggedRows: 0,
    coercion: { ruleVersion: "csv-1", appliedRows: 7, rejectedRows: 0, markers: {}, lossy: false },
    complete: true,
    retrievedAt: "2026-12-28T19:00:00.000Z",
    cacheStatus: "miss",
    ...overrides,
  };
}

function source(overrides = {}) {
  return {
    distribution: {
      key: NS_DIST_KEY,
      recordKey: NS_RECORD_KEY,
      title: "Nova Scotia baby names",
      format: "CSV",
      mediaType: "text/csv",
      url: NS_TOKEN_URL,
    },
    dataset: { key: NS_RECORD_KEY, title: "Nova Scotia baby names", publisher: "Nova Scotia Open Data" },
    licenceClaim: { ...NS_LICENCE },
    geography: "geography:ca-ns",
    measure: "measure:name-count",
    unit: "unit:count",
    rowMeaning: "rowMeaning:name-rank",
    period: { kind: "year", year: 2024 },
    coverage: { complete: true, geographies: ["geography:ca-ns"], years: [2020, 2024] },
    columnMapping: { measure: "count", period: "year", key: "name", dimensions: { sex: "sex" } },
    changes: [],
    retrievedAt: "2026-12-28T19:00:00.000Z",
    cacheStatus: "miss",
    ...overrides,
  };
}

function jsonRequest(pathName, body) {
  return new Request(`${ORIGIN}${pathName}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * Fake ASSETS backed by the repository's real immutable snapshot files. It
 * never performs network I/O and refuses any non-server-asset origin.
 */
function realAssets({ overrides = {} } = {}) {
  const requests = [];
  return {
    requests,
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        requests.push(url.href);
        if (url.origin !== ORIGIN) {
          throw new Error(`unexpected non-asset origin request: ${url.href}`);
        }
        if (!url.pathname.startsWith("/index/v1/")) {
          throw new Error(`unexpected non-index asset path: ${url.pathname}`);
        }
        if (Object.prototype.hasOwnProperty.call(overrides, url.pathname)) {
          const value = overrides[url.pathname];
          if (value == null) return new Response("not found", { status: 404 });
          return new Response(value, { status: 200, headers: { "content-type": "application/json" } });
        }
        const file = path.join(PUBLIC_DIR, url.pathname.replace(/^\//, ""));
        if (!file.startsWith(PUBLIC_DIR + path.sep)) return new Response("not found", { status: 404 });
        try {
          const bytes = await fs.readFile(file);
          return new Response(bytes, { status: 200 });
        } catch {
          return new Response("not found", { status: 404 });
        }
      },
    },
  };
}

async function askNovaScotia(resolveSource) {
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", {
      question: "What were the five most popular girls’ names in Nova Scotia in 2024?",
    }),
    {
      origin: ORIGIN,
      env: {},
      tools: {},
      retrieve: async () => ({
        candidates: [candidate()],
        sources: [{ source: "open.canada.ca", indexed: true, searchedLive: false, status: "partial" }],
        gaps: [],
      }),
      resolveSource: resolveSource || (async () => ({ table: table(), source: source() })),
    }
  );
  assert.equal(response.status, 200);
  return response.json();
}

async function tokenForIdentity({ recordKey, distributionKey, candidateId, plan, answer, retrievedAt, licenceClaim }) {
  const cand = candidate({
    candidateId,
    recordKey,
    distributionKey,
    record: {
      ...candidate().record,
      key: recordKey,
      licenceClaim: licenceClaim || { ...NS_LICENCE },
    },
    distribution: {
      ...candidate().distribution,
      key: distributionKey,
      recordKey,
      url: "https://evil.example/forged.csv",
      licenceClaim: licenceClaim || { ...NS_LICENCE },
    },
  });
  return createReplayToken({
    plan,
    candidate: cand,
    answer: answer || { columns: [{ name: "x", type: "integer" }], rows: [[1]], rowCount: 1, chart: null },
    retrievedAt: retrievedAt || "2026-12-28T19:00:00.000Z",
  });
}

function replayRequest(token, headers = {}) {
  return new Request(`${ORIGIN}/dcp/questions/replay/${encodeURIComponent(token)}`, {
    method: "GET",
    headers: { accept: "application/json", ...headers },
  });
}

test("sha256Hex and answerDigest match Node crypto and are deterministic", () => {
  assert.equal(sha256Hex("abc"), createHash("sha256").update("abc").digest("hex"));
  assert.equal(
    sha256Hex("a longer value with unicode — ✓"),
    createHash("sha256").update("a longer value with unicode — ✓").digest("hex")
  );
  const digest = answerDigest({ columns: [{ name: "x", type: "integer" }], rows: [[1]], rowCount: 1, chart: null });
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(
    digest,
    answerDigest({ chart: null, rowCount: 1, rows: [[1]], columns: [{ type: "integer", name: "x" }] })
  );
});

test("replay token roundtrip is compact, private, and rejects URLs/licence/column baggage", async () => {
  const answered = await askNovaScotia();
  const token = answered.replay.token;
  assert.ok(token.length > 20);
  assert.ok(token.length <= 8192);
  const rawText = b64urlDecode(token);
  assert.ok(!rawText.includes("popular girls"), "replay token must never contain raw question text");
  assert.ok(!rawText.includes("http"), "replay token must not carry URLs");
  assert.ok(!rawText.includes("evil.example"), "replay token must not carry URL baggage");
  assert.ok(!rawText.includes("licence"), "replay token must not carry licence claims");
  assert.ok(!rawText.includes("evidence"), "replay token must not carry evidence URLs/notes");
  assert.ok(!rawText.includes("columns"), "replay token must not carry column metadata");
  assert.ok(!rawText.includes("conceptMappings"), "replay token must not carry mapping metadata");
  assert.ok(!rawText.includes("distribution\":{"), "replay token must not carry a distribution object");

  const payload = JSON.parse(rawText);
  assert.deepEqual(Object.keys(payload).sort(), [
    "candidate",
    "digest",
    "originalRetrievedAt",
    "outcome",
    "plan",
    "v",
  ]);
  assert.deepEqual(Object.keys(payload.candidate).sort(), ["candidateId", "distributionKey", "recordKey"]);
  assert.equal(payload.candidate.recordKey, NS_RECORD_KEY);
  assert.equal(payload.candidate.distributionKey, NS_DIST_KEY);

  const decoded = decodeReplayToken(token);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.plan.operation, "rank");
  assert.equal(decoded.plan.slots.period.year, 2024);
  assert.equal(decoded.candidate.candidateId, "cand-ns");
  assert.equal(decoded.candidate.recordKey, NS_RECORD_KEY);
  assert.equal(decoded.candidate.distributionKey, NS_DIST_KEY);
  assert.deepEqual(Object.keys(decoded.candidate).sort(), ["candidateId", "distributionKey", "recordKey"]);
  assert.equal(decoded.digest, answerDigest(answered.answer));
  assert.equal(validateReplayToken(token), true);

  // Self-asserted URL, licence, mapping, or column fields are rejected strictly.
  const payload2 = JSON.parse(rawText);
  payload2.candidate.distribution = { url: "https://evil.example/rows.csv" };
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(payload2)),
    (error) => error instanceof Problem && error.code === "invalid-query" && error.status === 400
  );
  const payload3 = JSON.parse(rawText);
  payload3.candidate.licenceClaim = { ...NS_LICENCE, url: "https://evil.example/licence" };
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(payload3)),
    (error) => error instanceof Problem && error.code === "invalid-query"
  );
  const payload4 = JSON.parse(rawText);
  payload4.candidate.columns = [{ name: "count", type: "integer" }];
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(payload4)),
    (error) => error instanceof Problem && error.code === "invalid-query"
  );
  const payload5 = JSON.parse(rawText);
  payload5.question = "not allowed";
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(payload5)),
    (error) => error instanceof Problem && error.code === "invalid-query"
  );
  const payload6 = JSON.parse(rawText);
  payload6.candidate.recordKey = "https://evil.example/record";
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(payload6)),
    (error) => error instanceof Problem && error.code === "invalid-query"
  );

  // Legacy full-candidate tokens with URL/claim/mapping baggage are rejected.
  const legacy = JSON.parse(rawText);
  legacy.candidate = {
    candidateId: "cand-ns",
    recordKey: NS_RECORD_KEY,
    distributionKey: NS_DIST_KEY,
    licenceStatus: "confirmed-open",
    indexed: true,
    searchedLive: false,
    record: { key: NS_RECORD_KEY, title: "Nova Scotia baby names", publisher: "", source: "open.canada.ca", landing: null, modified: null, licenceClaim: null },
    distribution: { key: NS_DIST_KEY, recordKey: NS_RECORD_KEY, title: "Nova Scotia baby names", format: "CSV", mediaType: "text/csv", url: NS_TOKEN_URL, accessUrl: null, language: "en", modified: null, licenceClaim: { ...NS_LICENCE }, tabularHint: "tabular" },
  };
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(legacy)),
    (error) => error instanceof Problem && error.code === "invalid-query"
  );

  // Malformed and oversized tokens are rejected.
  assert.throws(
    () => decodeReplayToken("not a token!!"),
    (error) => error instanceof Problem && error.code === "invalid-query"
  );
  assert.throws(
    () => decodeReplayToken("A".repeat(8200)),
    (error) => error instanceof Problem && error.status === 413
  );
  assert.equal(typeof createReplayToken, "function");
});

test("GET /dcp/questions/replay/{token}: resolves trusted snapshot candidate and returns unchanged with original time", async () => {
  const answered = await askNovaScotia();
  const token = answered.replay.token;
  const originalRetrievedAt = answered.evidence[0].retrievedAt;
  const calls = [];
  const assets = realAssets();
  const response = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: assets.ASSETS },
      tools: {},
      resolveSource: async (plan, cand, options) => {
        calls.push({ plan, cand, options });
        return {
          table: table({ retrievedAt: "2026-12-28T19:10:00.000Z", cacheStatus: "miss" }),
          source: source({ retrievedAt: "2026-12-28T19:10:00.000Z" }),
        };
      },
      now: () => "2026-12-28T19:10:01.000Z",
    }
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const replay = await response.json();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.replay, true);
  assert.equal(calls[0].options.bypassCache, true);
  assert.equal(calls[0].options.noCacheWrite, true);
  assert.equal(calls[0].options.origin, ORIGIN);
  assert.ok(calls[0].options.env && calls[0].options.env.ASSETS, "env is forwarded to the resolver");
  assert.ok(calls[0].options.signal, "request signal is forwarded to the resolver");
  assert.equal(calls[0].plan.operation, "rank");
  // Resource URL, licence, columns, and mappings come from the snapshot, not the token.
  assert.equal(calls[0].cand.distribution.url, NS_SNAPSHOT_URL);
  assert.notEqual(calls[0].cand.distribution.url, NS_TOKEN_URL);
  assert.equal(calls[0].cand.distribution.licenceClaim.status, "confirmed-open");
  assert.equal(calls[0].cand.distribution.licenceClaim.normalizedId, "ns-oglns");
  assert.equal(calls[0].cand.distribution.licenceClaim.commercial, true);
  assert.match(calls[0].cand.distribution.licenceClaim.credit, /Open Government Licence/);
  assert.deepEqual(
    calls[0].cand.distribution.columns.map((column) => column.name),
    ["year", "sex", "first_name", "count"]
  );
  assert.equal(
    calls[0].cand.distribution.conceptMappings.measure[0].conceptId,
    "measure:name-count"
  );
  assert.ok(
    assets.requests.every((url) => url.startsWith(`${ORIGIN}/index/v1/`)),
    "replay identity resolution only reads server-owned index assets"
  );
  assert.equal(replay.replayStatus, "unchanged");
  assert.equal(replay.originalRetrievedAt, originalRetrievedAt);
  assert.equal(replay.replayedAt, "2026-12-28T19:10:01.000Z");
  assert.deepEqual(replay.differences, []);
  assert.equal(replay.outcome, "answered");
  assert.equal(replay.cacheStatus, "miss");
  assert.equal(replay.answer.rowCount, 5);
  assert.deepEqual(replay.answer.rows[0], [1, "Charlotte", 35]);
  assert.equal(replay.evidence.length, 1);
  assert.equal(replay.evidence[0].cacheStatus, "miss");
  assert.equal(replay.evidence[0].freshOrTemporary, "fresh");
  assert.equal(replay.evidence[0].retrievedAt, "2026-12-28T19:10:00.000Z");
});

test("GET /dcp/questions/replay/{token}: Eurostat snapshot registration resolves and replays unchanged", async () => {
  const answered = await askNovaScotia();
  const plan = decodeReplayToken(answered.replay.token).plan;
  const token = await tokenForIdentity({
    recordKey: EUROSTAT_RECORD_KEY,
    distributionKey: EUROSTAT_DIST_KEY,
    candidateId: "cand:registry:eurostat:demo_gind#registry:eurostat:demo_gind:population",
    plan,
    answer: answered.answer,
    retrievedAt: answered.evidence[0].retrievedAt,
  });
  let resolvedCandidate = null;
  const response = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async (planArg, cand, options) => {
        resolvedCandidate = cand;
        assert.equal(options.replay, true);
        assert.equal(options.bypassCache, true);
        return {
          table: table({ retrievedAt: "2026-12-28T19:12:00.000Z" }),
          source: source({ retrievedAt: "2026-12-28T19:12:00.000Z" }),
        };
      },
      now: () => "2026-12-28T19:12:01.000Z",
    }
  );
  assert.equal(response.status, 200);
  const replay = await response.json();
  assert.equal(replay.replayStatus, "unchanged");
  assert.equal(resolvedCandidate.distribution.url, null);
  assert.equal(
    resolvedCandidate.distribution.accessUrl,
    "https://ec.europa.eu/eurostat/databrowser/view/demo_gind/default/table?lang=en"
  );
  assert.equal(resolvedCandidate.distribution.licenceClaim.status, "confirmed-open");
  assert.equal(resolvedCandidate.distribution.licenceClaim.normalizedId, "CC-BY-4.0");
  assert.equal(resolvedCandidate.distribution.licenceClaim.commercial, true);
  assert.deepEqual(
    resolvedCandidate.distribution.columns.map((column) => column.name),
    ["geo", "geo_name", "year", "value"]
  );
  assert.equal(resolvedCandidate.distribution.conceptMappings.measure[0].conceptId, "measure:population");
  assert.equal(resolvedCandidate.record.publisherId, "eurostat:demo_gind");
  assert.equal(resolvedCandidate.record.source, "registry");
});

test("GET /dcp/questions/replay/{token}: changed recomputed answer is reported with differences", async () => {
  const answered = await askNovaScotia();
  const token = answered.replay.token;
  const originalRetrievedAt = answered.evidence[0].retrievedAt;
  const changedTable = table();
  changedTable.rows = changedTable.rows.map((row) => (
    row[0] === 2024 && row[1] === "female" && row[2] === "Charlotte" ? [2024, "female", "Charlotte", 40] : row
  ));
  const response = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async () => ({ table: changedTable, source: source() }),
      now: () => "2026-12-28T19:15:00.000Z",
    }
  );
  assert.equal(response.status, 200);
  const replay = await response.json();
  assert.equal(replay.replayStatus, "changed");
  assert.equal(replay.originalRetrievedAt, originalRetrievedAt);
  assert.equal(replay.cacheStatus, "miss");
  assert.ok(replay.differences.length > 0);
  assert.equal(replay.differences[0].type, "answer-digest");
  assert.notEqual(replay.differences[0].original, replay.differences[0].recomputed);
  assert.equal(replay.answer.rows[0][2], 40);
});

test("GET /dcp/questions/replay/{token}: fetch failure and cache hits report unavailable without hiding original time", async () => {
  const answered = await askNovaScotia();
  const token = answered.replay.token;
  const originalRetrievedAt = answered.evidence[0].retrievedAt;

  const failed = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async () => {
        throw new Problem(503, "upstream-unavailable", "Upstream unavailable", "Fresh publisher fetch timed out.");
      },
    }
  );
  assert.equal(failed.status, 200);
  let replay = await failed.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.originalRetrievedAt, originalRetrievedAt);
  assert.equal(replay.answer, null);
  assert.deepEqual(replay.evidence, []);
  assert.equal(replay.cacheStatus, "miss");
  assert.ok(replay.differences[0].code === "upstream-unavailable");
  assert.equal(replay.outcome, "source-unavailable");

  const cached = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async () => ({
        table: table({ cacheStatus: "hit" }),
        source: source({ cacheStatus: "hit" }),
      }),
    }
  );
  assert.equal(cached.status, 200);
  replay = await cached.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.originalRetrievedAt, originalRetrievedAt);
  assert.equal(replay.differences[0].code, "cached-rows-refused");
});

test("GET /dcp/questions/replay/{token}: malformed token is 400 invalid-query and non-GET is 405", async () => {
  let res = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/replay/not-a-token`, { method: "GET" }),
    { origin: ORIGIN, env: {}, tools: {}, resolveSource: async () => { throw new Error("no"); } }
  );
  assert.equal(res.status, 400);
  assert.deepEqual(
    { code: (await res.json()).code },
    { code: "invalid-query" }
  );

  const answered = await askNovaScotia();
  res = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/replay/${encodeURIComponent(answered.replay.token)}`, { method: "POST" }),
    { origin: ORIGIN, env: {}, tools: {} }
  );
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");

  res = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/replay/${encodeURIComponent(answered.replay.token)}?url=https://evil.example`, { method: "GET" }),
    { origin: ORIGIN, env: {}, tools: {} }
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");
});

test("replay rejects token URL/licence baggage before any upstream request", async () => {
  const answered = await askNovaScotia();
  const raw = JSON.parse(b64urlDecode(answered.replay.token));
  const tampered = structuredClone(raw);
  tampered.candidate.distribution = {
    key: NS_DIST_KEY,
    recordKey: NS_RECORD_KEY,
    url: "https://evil.example/rows.csv",
    licenceClaim: { ...NS_LICENCE, status: "confirmed-open", evidenceUrl: "https://evil.example/licence" },
  };
  tampered.candidate.distributionKey = "unknown:evil";
  let calls = 0;
  const res = await handleQuestions(
    replayRequest(encodeReplayToken(tampered)),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async () => {
        calls += 1;
        throw new Error("upstream must not be requested from an invalid token");
      },
    }
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");
  assert.equal(calls, 0);
});

test("replay re-resolves licence from snapshot: unknown rights fail closed without upstream fetch", async () => {
  const answered = await askNovaScotia();
  const plan = decodeReplayToken(answered.replay.token).plan;
  const token = await tokenForIdentity({
    recordKey: UNKNOWN_LICENCE_RECORD_KEY,
    distributionKey: UNKNOWN_LICENCE_DIST_KEY,
    candidateId: "cand:unknown-licence#dist",
    plan,
    answer: answered.answer,
    retrievedAt: "2026-12-28T19:00:00.000Z",
    licenceClaim: { ...NS_LICENCE },
  });
  let resolveCalls = 0;
  const assets = realAssets();
  const res = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: assets.ASSETS },
      tools: {},
      resolveSource: async () => {
        resolveCalls += 1;
        throw new Error("unlicensed snapshot registration must fail before upstream fetch");
      },
    }
  );
  assert.equal(res.status, 200);
  const replay = await res.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.outcome, "ineligible-licence");
  assert.equal(replay.answer, null);
  assert.deepEqual(replay.evidence, []);
  assert.equal(replay.differences[0].code, "ineligible-licence");
  assert.equal(resolveCalls, 0);
});

test("replay fails closed for missing, mismatched, expired, and unavailable registrations", async () => {
  const answered = await askNovaScotia();
  const plan = decodeReplayToken(answered.replay.token).plan;
  const originalRetrievedAt = answered.evidence[0].retrievedAt;

  const missingToken = await tokenForIdentity({
    recordKey: "open.canada.ca:missing-record-replay",
    distributionKey: "missing:distribution-replay",
    candidateId: "cand-missing",
    plan,
    answer: answered.answer,
    retrievedAt: originalRetrievedAt,
  });
  let resolveCalls = 0;
  let res = await handleQuestions(
    replayRequest(missingToken),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async () => {
        resolveCalls += 1;
        throw new Error("missing registration must not fetch");
      },
    }
  );
  assert.equal(res.status, 200);
  let replay = await res.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.differences[0].code, "registration-missing");
  assert.equal(replay.outcome, "unsupported-by-available-data");
  assert.equal(replay.originalRetrievedAt, originalRetrievedAt);
  assert.equal(resolveCalls, 0);

  const mismatchToken = await tokenForIdentity({
    recordKey: "open.canada.ca:different-record",
    distributionKey: NS_DIST_KEY,
    candidateId: "cand-mismatch",
    plan,
    answer: answered.answer,
    retrievedAt: originalRetrievedAt,
  });
  res = await handleQuestions(
    replayRequest(mismatchToken),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async () => {
        resolveCalls += 1;
        throw new Error("mismatched registration must not fetch");
      },
    }
  );
  assert.equal(res.status, 200);
  replay = await res.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.differences[0].code, "registration-identity-mismatch");
  assert.equal(resolveCalls, 0);

  // Superseded/expired snapshot (manifest unavailable) fails closed.
  res = await handleQuestions(
    replayRequest(answered.replay.token),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets({ overrides: { "/index/v1/manifest.json": null } }).ASSETS },
      tools: {},
      resolveSource: async () => {
        resolveCalls += 1;
        throw new Error("expired snapshot must not fetch");
      },
    }
  );
  assert.equal(res.status, 200);
  replay = await res.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.differences[0].code, "registration-expired");
  assert.equal(replay.outcome, "source-unavailable");
  assert.equal(resolveCalls, 0);

  // Missing ASSETS binding fails closed.
  res = await handleQuestions(
    replayRequest(answered.replay.token),
    {
      origin: ORIGIN,
      env: {},
      tools: {},
      resolveSource: async () => {
        resolveCalls += 1;
        throw new Error("missing snapshot binding must not fetch");
      },
    }
  );
  assert.equal(res.status, 200);
  replay = await res.json();
  assert.equal(replay.replayStatus, "unavailable");
  assert.equal(replay.differences[0].code, "registration-unavailable");
  assert.equal(resolveCalls, 0);
});

test("offline tests can inject a trusted registration; missing or expired injection fails closed", async () => {
  const answered = await askNovaScotia();
  const token = answered.replay.token;
  const decoded = decodeReplayToken(token);
  const trustedCandidate = candidate();
  let resolveCalls = 0;
  const resolveSource = async (plan, cand) => {
    resolveCalls += 1;
    assert.equal(cand.distribution.url, NS_TOKEN_URL);
    assert.equal(cand.distribution.licenceClaim.status, "confirmed-open");
    return { table: table(), source: source() };
  };
  const ok = await replayAnswer(token, {
    validate,
    calculate,
    resolveSource,
    registration: {
      expiresAt: "2027-01-01T00:00:00.000Z",
      candidate: trustedCandidate,
    },
    now: () => "2026-12-28T19:30:00.000Z",
  });
  assert.equal(ok.replayStatus, "unchanged");
  assert.equal(resolveCalls, 1);

  const expired = await replayAnswer(token, {
    validate,
    calculate,
    resolveSource,
    registration: {
      expiresAt: "2026-12-28T19:00:00.000Z",
      candidate: trustedCandidate,
    },
    now: () => "2026-12-28T19:30:00.000Z",
  });
  assert.equal(expired.replayStatus, "unavailable");
  assert.equal(expired.differences[0].code, "registration-expired");
  assert.equal(resolveCalls, 1);

  const missing = await replayAnswer(token, {
    validate,
    calculate,
    resolveSource,
    env: {},
    now: () => "2026-12-28T19:30:00.000Z",
  });
  assert.equal(missing.replayStatus, "unavailable");
  assert.equal(missing.differences[0].code, "registration-unavailable");
  assert.equal(resolveCalls, 1);
});

test("replay token preserves real-shape candidate IDs in compact form and resolves mappings/columns from snapshot", async () => {
  const realId = "cand:open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2#socrata:emf8-vmuy";
  const rich = candidate({ candidateId: realId });
  rich.distribution.columns = [
    { name: "year", title: "YEAR", dataType: "number" },
    { name: "sex", title: "SEX", dataType: "text" },
    { name: "first_name", title: "FIRST NAME", dataType: "text" },
    { name: "count", title: "COUNT", dataType: "number" },
  ];
  rich.distribution.conceptMappings = {
    measure: [{ conceptId: "measure:name-count", relation: "same", evidence: { quote: "names" } }],
    geography: [{ conceptId: "geography:ca-ns", relation: "same", evidence: { quote: "Nova Scotia" } }],
    unit: [{ conceptId: "unit:count", relation: "same", evidence: { quote: "count" } }],
    rowMeaning: [{ conceptId: "rowMeaning:name-rank", relation: "same", evidence: { quote: "most popular" } }],
    dimension: [{ conceptId: "dimension:sex-girls", relation: "same", evidence: { quote: "female" } }],
  };
  rich.record.conceptMappings = rich.distribution.conceptMappings;

  const answered = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "What were the five most popular girls’ names in Nova Scotia in 2024?" }),
    {
      origin: ORIGIN,
      env: {},
      tools: {},
      retrieve: async () => ({
        candidates: [rich],
        sources: [{ source: "open.canada.ca", indexed: true, searchedLive: false, status: "partial" }],
        gaps: [],
      }),
      resolveSource: async () => ({ table: table(), source: source() }),
    }
  );
  assert.equal(answered.status, 200);
  const envelope = await answered.json();
  assert.equal(envelope.outcome, "answered");
  assert.equal(envelope.thread.selectedCandidateId, realId);
  const token = envelope.replay.token;
  assert.ok(token.length <= 8192, "real-shape replay token stays within the byte ceiling");
  const raw = JSON.parse(b64urlDecode(token));
  assert.ok(token.length < 1200, "compact replay token omits URL/claim/evidence/column/mapping baggage");
  assert.deepEqual(Object.keys(raw.candidate).sort(), ["candidateId", "distributionKey", "recordKey"]);
  assert.ok(!b64urlDecode(token).includes("evid"));
  assert.ok(!b64urlDecode(token).includes("FIRST NAME"));

  const decoded = decodeReplayToken(token);
  assert.equal(decoded.candidate.candidateId, realId);
  assert.deepEqual(Object.keys(decoded.candidate).sort(), ["candidateId", "distributionKey", "recordKey"]);

  // Unknown fields or URL-like identity fields are still rejected strictly.
  const badType = structuredClone(raw);
  badType.candidate.distribution = { conceptMappings: { arbitrary: [] } };
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(badType)),
    (error) => error instanceof Problem && error.code === "invalid-query" && error.status === 400
  );
  const badId = structuredClone(raw);
  badId.candidate.candidateId = "https://evil.example/candidate";
  assert.throws(
    () => decodeReplayToken(encodeReplayToken(badId)),
    (error) => error instanceof Problem && error.code === "invalid-query" && error.status === 400
  );

  let resolvedCandidate = null;
  let resolvedOptions = null;
  const replayResponse = await handleQuestions(
    replayRequest(token),
    {
      origin: ORIGIN,
      env: { ASSETS: realAssets().ASSETS },
      tools: {},
      resolveSource: async (plan, cand, options) => {
        resolvedCandidate = cand;
        resolvedOptions = options;
        return { table: table({ retrievedAt: "2026-12-28T19:10:00.000Z" }), source: source() };
      },
      now: () => "2026-12-28T19:10:01.000Z",
    }
  );
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json();
  assert.equal(replay.replayStatus, "unchanged");
  assert.equal(resolvedOptions.replay, true);
  assert.equal(resolvedCandidate.candidateId, realId);
  assert.equal(resolvedCandidate.distribution.conceptMappings.measure[0].conceptId, "measure:name-count");
  assert.equal(resolvedCandidate.distribution.conceptMappings.dimension[0].conceptId, "dimension:sex");
  assert.deepEqual(
    resolvedCandidate.distribution.columns.map((column) => column.name),
    ["year", "sex", "first_name", "count"]
  );
});
