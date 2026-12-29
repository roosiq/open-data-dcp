import test from "node:test";
import assert from "node:assert/strict";

import { Problem } from "../src/lib.js";
import { handleQuestions } from "../src/questions/api.js";

const ORIGIN = "https://demo.example.test";
const NS_RECORD_KEY = "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2";
const NS_DIST_KEY = "socrata:emf8-vmuy";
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

function nsCandidate(overrides = {}) {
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
      url: "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD",
      accessUrl: null,
      language: "en",
      modified: "2025-06-30",
      licenceClaim: NS_LICENCE,
      tabularHint: "tabular",
    },
    searchStatus: {
      indexed: true,
      searchedLive: false,
      reachable: null,
      queryable: null,
      reasons: [],
    },
    conceptEvidence: [
      {
        conceptType: "measure",
        conceptId: "measure:name-count",
        relation: "same",
        quote: "given name",
        sourcePath: "description",
      },
    ],
    ...overrides,
  };
}

function nsTable(overrides = {}) {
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
      [2023, "female", "Oldname", 50],
    ],
    dataRows: 8,
    bytes: 1200,
    truncated: false,
    truncationReasons: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    lateJsonKeys: [],
    keysDiscoveredAfterData: false,
    ragged: false,
    raggedRows: 0,
    coercion: { ruleVersion: "csv-1", appliedRows: 8, rejectedRows: 0, markers: {}, lossy: false },
    complete: true,
    retrievedAt: "2026-12-28T19:00:00.000Z",
    cacheStatus: "miss",
    ...overrides,
  };
}

function nsSource(overrides = {}) {
  return {
    distribution: {
      key: NS_DIST_KEY,
      recordKey: NS_RECORD_KEY,
      title: "Nova Scotia baby names",
      format: "CSV",
      mediaType: "text/csv",
      url: "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD",
    },
    dataset: {
      key: NS_RECORD_KEY,
      title: "Nova Scotia baby names",
      publisher: "Nova Scotia Open Data",
    },
    licenceClaim: { ...NS_LICENCE },
    geography: "geography:ca-ns",
    measure: "measure:name-count",
    unit: "unit:count",
    rowMeaning: "rowMeaning:name-rank",
    period: { kind: "year", year: 2024 },
    coverage: { complete: true, geographies: ["geography:ca-ns"], years: [2020, 2024] },
    columnMapping: {
      measure: "count",
      period: "year",
      key: "name",
      dimensions: { sex: "sex" },
    },
    changes: [],
    retrievedAt: "2026-12-28T19:00:00.000Z",
    cacheStatus: "miss",
    ...overrides,
  };
}

function californiaCandidate() {
  return {
    candidateId: "cand-ca",
    recordKey: "data.gov:california-baby-names",
    distributionKey: "data.gov:california-baby-names:dist",
    title: "California baby names",
    publisher: "California Health and Human Services",
    licenceStatus: "unknown",
    answerScore: 13,
    discoveryScore: 13,
    record: {
      key: "data.gov:california-baby-names",
      source: "data.gov",
      title: "California baby names",
      publisher: "California Health and Human Services",
      landing: "https://catalog.data.gov/dataset/california-baby-names",
    },
    distribution: {
      key: "data.gov:california-baby-names:dist",
      recordKey: "data.gov:california-baby-names",
      title: "California baby names",
      format: "CSV",
      mediaType: "text/csv",
      url: "https://data.chhs.ca.gov/dataset/baby-names/resource/abc/download.csv",
      licenceClaim: {
        rawId: "",
        rawLabel: "General terms of use",
        level: "distribution",
        source: "data.gov",
        normalizedId: null,
        url: null,
        commercial: null,
        shareAlike: null,
        status: "unknown",
        evidenceUrl: null,
      },
      tabularHint: "tabular",
    },
    searchStatus: {
      indexed: true,
      searchedLive: false,
      reachable: null,
      queryable: null,
      reasons: [],
    },
  };
}

function ineligibleCandidate(id) {
  const base = californiaCandidate();
  return {
    ...base,
    candidateId: id,
    recordKey: `data.gov:${id}`,
    distributionKey: `data.gov:${id}:dist`,
    title: `Ineligible ${id}`,
    record: { ...base.record, key: `data.gov:${id}`, title: `Ineligible ${id}` },
    distribution: {
      ...base.distribution,
      key: `data.gov:${id}:dist`,
      recordKey: `data.gov:${id}`,
      title: `Ineligible ${id}`,
    },
  };
}

function jsonRequest(path, body, headers = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function makeEnv({ manifest = null } = {}) {
  return {
    ASSETS: {
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/index/v1/manifest.json")) {
          if (!manifest) return new Response("not found", { status: 404 });
          return new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    },
  };
}

function retrieveReturning(candidates, sources = null) {
  return async () => ({
    candidates,
    sources: sources || [{ source: "open.canada.ca", indexed: true, searchedLive: false, status: "partial" }],
    gaps: [],
    snapshot: { handle: "s1.idx-v1-test", snapshotId: "idx-v1-test", indexVersion: "v1" },
  });
}

test("POST /dcp/questions: Nova Scotia 2024 answered with evidence, search status, and replay", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  let retrieveOptions = null;
  let resolveArgs = null;
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question, stream: false }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async (plan, tools, options) => {
        retrieveOptions = options;
        assert.equal(plan.operation, "rank");
        assert.equal(options.question, undefined, "raw question must not be passed for answer retrieval");
        return {
          candidates: [nsCandidate()],
          sources: [{ source: "open.canada.ca", indexed: true, searchedLive: false, status: "partial" }],
          gaps: [],
        };
      },
      resolveSource: async (plan, candidate, options) => {
        resolveArgs = { plan, candidate, options };
        return { table: nsTable(), source: nsSource() };
      },
    }
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  const text = await response.text();
  assert.ok(!text.includes(question), "raw question text must not be echoed");
  const env = JSON.parse(text);

  assert.equal(env.outcome, "answered");
  assert.equal(env.answer.rowCount, 5);
  assert.deepEqual(env.answer.columns, [
    { name: "rank", type: "integer" },
    { name: "name", type: "string" },
    { name: "count", type: "integer" },
  ]);
  assert.deepEqual(env.answer.rows, [
    [1, "Charlotte", 35],
    [2, "Amelia", 31],
    [3, "Isla", 29],
    [3, "Olivia", 29],
    [5, "Ivy", 27],
  ]);
  assert.equal(env.plan.parseVersion, "en-1");
  assert.equal(env.plan.operation, "rank");
  assert.equal(env.plan.clarification, null);
  assert.equal(env.scope.geography, "Nova Scotia (CA-NS)");
  assert.equal(env.scope.period, "2024 calendar year");
  assert.deepEqual(env.scope.filters, ["sex = female"]);
  assert.match(env.scope.ranking, /^top 5/);

  assert.equal(env.evidence.length, 1);
  const ev = env.evidence[0];
  assert.equal(ev.publisher, "Nova Scotia Open Data");
  assert.equal(ev.dataset, "Nova Scotia baby names");
  assert.equal(ev.resourceUrl, "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD");
  assert.equal(ev.retrievedAt, "2026-12-28T19:00:00.000Z");
  assert.equal(ev.cacheStatus, "miss");
  assert.equal(ev.freshOrTemporary, "fresh");
  assert.equal(ev.licence.id, "ns-oglns");
  assert.equal(ev.licence.commercial, true);
  assert.equal(ev.licence.shareAlike, false);
  assert.equal(ev.calculation.operation, "rank_top_n");
  assert.equal(ev.calculation.ties.cutoff, 27);
  assert.equal(ev.calculation.ties.rows, 5);
  assert.ok(ev.reproducibleQuery && ev.reproducibleQuery.resource);
  assert.equal(ev.sourceStatus.indexed, true);
  assert.equal(ev.sourceStatus.reachable, true);
  assert.equal(ev.sourceStatus.queryable, true);
  assert.ok(Array.isArray(ev.changes));
  assert.ok(Array.isArray(ev.limitations));

  assert.equal(env.search.indexed, true);
  assert.equal(env.search.searchedLive, false);
  assert.equal(env.search.candidates.length, 1);
  const cand = env.search.candidates[0];
  assert.equal(cand.candidateId, "cand-ns");
  assert.equal(cand.licenceStatus, "confirmed-open");
  assert.equal(cand.searchStatus.indexed, true);
  assert.equal(cand.searchStatus.reachable, true);
  assert.equal(cand.searchStatus.queryable, true);
  assert.equal(cand.conceptEvidence[0].conceptId, "measure:name-count");

  assert.equal(env.thread.version, 1);
  assert.equal(env.thread.slots.operation, "rank");
  assert.equal(env.thread.slots.period.year, 2024);
  assert.equal(env.thread.selectedCandidateId, "cand-ns");
  assert.ok(Array.isArray(env.limitations));

  assert.ok(env.replay.token);
  assert.ok(env.replay.query);
  assert.ok(retrieveOptions && retrieveOptions.env);
  assert.equal(resolveArgs.options.replay, false);
  assert.equal(resolveArgs.candidate.distributionKey, NS_DIST_KEY);
});

test("POST /dcp/questions: California unknown licence is ineligible without any fetch", async () => {
  const question = "What were the five most popular girls’ names in California in 2023?";
  let resolveCalls = 0;
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([californiaCandidate()], [
        { source: "data.gov", indexed: true, searchedLive: false, status: "partial" },
      ]),
      resolveSource: async () => {
        resolveCalls += 1;
        throw new Error("resolveSource must not be called before licence confirmation");
      },
    }
  );
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes(question));
  const env = JSON.parse(text);
  assert.equal(env.outcome, "ineligible-licence");
  assert.equal(env.answer, null);
  assert.deepEqual(env.evidence, []);
  assert.equal(env.replay, null);
  assert.equal(resolveCalls, 0);
  const cand = env.search.candidates[0];
  assert.equal(cand.licenceStatus, "unknown");
  assert.equal(cand.searchStatus.reachable, null);
  assert.equal(cand.searchStatus.queryable, false);
  assert.ok(cand.searchStatus.reasons.includes("licence-unresolved"));
  assert.match(env.limitations.join(" "), /rows were not fetched/i);
  assert.match(env.limitations.join(" "), /no substitute region/i);
  assert.equal(env.scope.geography, "California (US-CA)");
  assert.equal(env.thread.slots.geography[0], "geography:us-ca");
});

test("POST /dcp/questions: clarification short-circuits retrieval and returns one focused question", async () => {
  let retrieveCalls = 0;
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "What was the population of Ontario in 2024?" }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async () => {
        retrieveCalls += 1;
        return { candidates: [] };
      },
      resolveSource: async () => {
        throw new Error("must not resolve");
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(retrieveCalls, 0);
  assert.equal(env.outcome, "clarification");
  assert.equal(env.answer, null);
  assert.deepEqual(env.evidence, []);
  assert.equal(env.search.indexed, false);
  assert.equal(env.search.candidates.length, 0);
  assert.equal(env.replay, null);
  assert.ok(env.plan.clarification);
  assert.match(env.plan.clarification.question, /Which Ontario/);
  assert.equal(env.plan.clarification.options.length, 2);
});

test("POST /dcp/questions: source candidate selection re-evaluates the chosen candidate", async () => {
  let seenCandidateId = null;
  let resolveCandidateId = null;
  const other = { ...californiaCandidate(), candidateId: "cand-other" };
  const ns = nsCandidate({ candidateId: "cand-ns" });
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", {
      question: "What were the five most popular girls’ names in Nova Scotia in 2024?",
      source: { candidateId: "cand-ns" },
    }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async (plan, tools, options) => {
        seenCandidateId = options.candidateId || null;
        const list = options.candidateId === "cand-ns" ? [ns] : [other, ns];
        return { candidates: list, sources: [] };
      },
      resolveSource: async (plan, candidate) => {
        resolveCandidateId = candidate.candidateId;
        return { table: nsTable(), source: nsSource() };
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(env.outcome, "answered");
  assert.equal(seenCandidateId, "cand-ns");
  assert.equal(resolveCandidateId, "cand-ns");
  assert.equal(env.search.candidates.length, 1);
  assert.equal(env.search.candidates[0].candidateId, "cand-ns");
  assert.equal(env.thread.selectedCandidateId, "cand-ns");
});

test("POST /dcp/questions: failed follow-up keeps prior thread scope", async () => {
  const question1 = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const first = await handleQuestions(
    jsonRequest("/dcp/questions", { question: question1 }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([nsCandidate()]),
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  const firstEnv = await first.json();
  assert.equal(firstEnv.outcome, "answered");
  assert.equal(firstEnv.thread.slots.period.year, 2024);

  const response = await handleQuestions(
    jsonRequest("/dcp/questions", {
      question: "And in 2025?",
      context: firstEnv.thread,
    }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([nsCandidate()]),
      resolveSource: async () => {
        throw new Problem(503, "upstream-unavailable", "Upstream unavailable", "The 2025 export timed out.");
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(env.outcome, "source-unavailable");
  assert.equal(env.answer, null);
  assert.equal(env.evidence.length, 0);
  assert.equal(env.plan.slots.period.year, 2025);
  assert.equal(env.thread.threadId, firstEnv.thread.threadId);
  assert.equal(env.thread.slots.period.year, 2024, "prior scope is preserved after a failed follow-up");
  assert.ok(env.search.candidates[0].searchStatus.reasons.includes("upstream-unavailable"));
  assert.equal(env.replay, null);
});

test("POST /dcp/questions: no candidates yields not-found non-answer", async () => {
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "What were the five most popular girls’ names in Nova Scotia in 2024?" }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([], [{ source: "data.gov", indexed: true, searchedLive: false, status: "partial" }]),
      resolveSource: async () => {
        throw new Error("must not resolve");
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(env.outcome, "not-found-in-searchable-sources");
  assert.equal(env.answer, null);
  assert.equal(env.evidence.length, 0);
  assert.equal(env.search.candidates.length, 0);
  assert.equal(env.replay, null);
  assert.match(env.limitations.join(" "), /data\.gov/);
});

test("GET /dcp/questions rejected 405 before parsing/echoing query", async () => {
  const response = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions?q=secret-question-text&thread=secret-thread`, { method: "GET" }),
    { origin: ORIGIN, env: makeEnv(), tools: {} }
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
  assert.match(response.headers.get("content-type") || "", /application\/problem\+json/);
  const text = await response.text();
  assert.ok(!text.includes("secret-question-text"));
  assert.ok(!text.includes("secret-thread"));
  const body = JSON.parse(text);
  assert.equal(body.code, "invalid-query");
  assert.equal(body.status, 405);
});

test("POST /dcp/questions strict request validation and limits", async () => {
  const ctx = { origin: ORIGIN, env: makeEnv(), tools: {} };

  let res = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    }),
    ctx
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");

  res = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "hi", extra: true }),
    ctx
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "field-unknown");

  res = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "x".repeat(501) }),
    ctx
  );
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, "too-large");

  res = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "hi", context: { version: 1, slots: { measure: ["x".repeat(5000)] } } }),
    ctx
  );
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, "too-large");

  res = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "   " }),
    ctx
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");

  res = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "hello", source: { candidateId: "https://evil.example/x" } }),
    ctx
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");

  res = await handleQuestions(
    jsonRequest("/dcp/questions?q=should-not-be-here", { question: "hello" }),
    ctx
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");

  res = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    }),
    ctx
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "invalid-query");

  const huge = JSON.stringify({ question: "a".repeat(66000) });
  res = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: huge,
    }),
    ctx
  );
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, "too-large");
});

test("POST /dcp/questions NDJSON stream emits stage events, result, and no raw question", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const response = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ question, stream: true }),
    }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([nsCandidate()]),
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /application\/x-ndjson/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.ok(!text.includes(question), "raw question text must not appear in progress events");
  const events = text.trim().split("\n").map((line) => JSON.parse(line));
  const stages = events.filter((event) => event.event === "stage").map((event) => event.stage);
  assert.deepEqual(stages.slice(0, 4), ["search", "retrieve", "validate", "calculate"]);
  for (const event of events.filter((e) => e.event === "stage")) {
    assert.deepEqual(Object.keys(event).sort(), ["elapsedMs", "event", "stage"]);
    assert.equal(typeof event.elapsedMs, "number");
  }
  const results = events.filter((event) => event.event === "result");
  assert.equal(results.length, 1);
  assert.equal(results[0].body.outcome, "answered");
  assert.equal(results[0].body.answer.rowCount, 5);
  assert.equal(results[0].body.replay.token.length > 20, true);
});

test("POST /dcp/questions NDJSON stream sends heartbeats for a stage over the threshold", async () => {
  const response = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ question: "What were the five most popular girls’ names in Nova Scotia in 2024?" }),
    }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      heartbeatMs: 30,
      retrieve: async (plan, tools, options) => {
        await new Promise((resolve) => setTimeout(resolve, 110));
        return {
          candidates: [nsCandidate()],
          sources: [],
          gaps: [],
        };
      },
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  const searchStages = events.filter((event) => event.event === "stage" && event.stage === "search");
  assert.ok(searchStages.length >= 2, "a long stage re-emits elapsed time without question text");
  assert.ok(events.some((event) => event.event === "result"));
});

test("GET /dcp/questions/manifest summarizes coverage, staleness, failures, strata gaps, and bounds", async () => {
  const manifest = {
    schemaVersion: 1,
    indexVersion: "v1",
    generatedAt: "2026-12-28T00:00:00Z",
    fixture: false,
    totalRecords: 200,
    ontology: { version: "1.0.0", sha256: "abc123" },
    sample: { targetPerPortal: 200, maxPerSource: 3000, seed: "s", strata: ["language", "format"] },
    coverage: {
      records: 200,
      distributions: 400,
      fullSevenTypeRecords: 200,
      fullSevenTypeDistributions: 400,
      byType: {
        measure: { recordsWithEntry: 200, distributionsWithEntry: 400, sameOrRelated: 50 },
        geography: { recordsWithEntry: 200, distributionsWithEntry: 400, sameOrRelated: 80 },
      },
    },
    lookup: {
      schemaVersion: 1,
      maxPostingsPerKey: 200,
      maxShardsPerQuery: 8,
      files: [
        {
          source: "open.canada.ca",
          path: "lookup/open-canada.json",
          bytes: 1000,
          sha256: "f".repeat(64),
          conceptKeys: 12,
          tokenKeys: 34,
          cappedKeys: [{ kind: "token", key: "data", kept: 200, total: 201 }],
        },
      ],
    },
    sources: [
      {
        source: "open.canada.ca",
        catalogUrl: "https://open.canada.ca/data/en/dataset",
        apiKind: "ckan",
        target: 200,
        records: 200,
        sampled: 200,
        catalogTotal: 48624,
        exhaustive: false,
        status: "partial",
        harvestedAt: "2026-12-01T00:00:00Z",
        stalenessDays: 7,
        strata: [
          { facet: "language", value: "en", available: 100, sampled: 100 },
          { facet: "language", value: "fr", available: 100, sampled: 80 },
        ],
        paging: { mode: "ckan", pages: 4, exhausted: false, rewound: false },
        failures: [{ code: "page-failed", message: "one page failed" }],
        gaps: [{ code: "sampled-partial", message: "sampled 200 of 48624" }],
        drops: [],
        duplicates: { groups: 1, recordsMerged: 1 },
        liveSearch: { available: true, paging: "start-rows", bounded: true },
        metadataLicence: { rawId: "ogl-canada", rawLabel: "Open Government Licence - Canada" },
      },
    ],
  };
  const response = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/manifest`, { method: "GET" }),
    {
      origin: ORIGIN,
      env: makeEnv({ manifest }),
      tools: {},
      now: () => Date.parse("2026-12-29T00:00:00Z"),
    }
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.version, 1);
  assert.equal(body.indexVersion, "v1");
  assert.equal(body.totalRecords, 200);
  assert.equal(body.sources.length, 1);
  assert.equal(body.sources[0].stale, true);
  assert.deepEqual(body.staleSources, ["open.canada.ca"]);
  assert.equal(body.sources[0].failures[0].code, "page-failed");
  assert.equal(body.failures[0].source, "open.canada.ca");
  assert.equal(body.gaps[0].code, "sampled-partial");
  assert.equal(body.strataGaps.length, 1);
  assert.equal(body.strataGaps[0].facet, "language");
  assert.equal(body.strataGaps[0].value, "fr");
  assert.equal(body.multilingual.preservedFields.includes("localizedMetadata"), true);
  assert.deepEqual(body.multilingual.languages, ["en", "fr"]);
  assert.equal(body.lookup.counts.cappedKeys, 1);
  assert.equal(body.lookup.maxShardsPerQuery, 8);
  assert.equal(body.mappings.sevenTypeCoverage.fullSevenTypeRecords, 200);

  const wrongMethod = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/manifest`, { method: "POST" }),
    { origin: ORIGIN, env: makeEnv({ manifest }), tools: {} }
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET");
});

test("POST /dcp/questions: real-shape candidate IDs work for year/national followups, source change, and stale context scope", async () => {
  const NS_ID = "cand:open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2#socrata:emf8-vmuy";
  const NS_ID_ALT = `${NS_ID}:2`;
  const ns = nsCandidate({ candidateId: NS_ID });
  const alt = nsCandidate({ candidateId: NS_ID_ALT, distributionKey: `${NS_DIST_KEY}:2` });

  const first = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "What were the five most popular girls’ names in Nova Scotia in 2024?" }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([ns]),
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  assert.equal(first.status, 200);
  const firstEnv = await first.json();
  assert.equal(firstEnv.outcome, "answered");
  assert.equal(firstEnv.thread.selectedCandidateId, NS_ID);

  const table2025 = nsTable({
    rows: [
      [2025, "female", "Charlotte", 35],
      [2025, "female", "Amelia", 31],
      [2025, "male", "Noah", 40],
    ],
    dataRows: 3,
  });
  const source2025 = nsSource({
    period: { kind: "year", year: 2025 },
    coverage: { complete: true, geographies: ["geography:ca-ns"], years: [2020, 2025] },
  });
  let followupCandidateId = null;
  const second = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "And in 2025?", context: firstEnv.thread }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async (plan, tools, options) => {
        followupCandidateId = options.candidateId || null;
        return { candidates: [ns], sources: [{ source: "open.canada.ca", indexed: true }] };
      },
      resolveSource: async () => ({ table: table2025, source: source2025 }),
    }
  );
  assert.equal(second.status, 200);
  const secondEnv = await second.json();
  assert.equal(secondEnv.outcome, "answered");
  assert.equal(followupCandidateId, NS_ID);
  assert.equal(secondEnv.thread.slots.period.year, 2025);

  // A scope-changing follow-up keeps the prior thread's selectedCandidateId,
  // but when that source is not in the new candidate set the follow-up must
  // rerank instead of failing with 400.
  const national = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "What about the whole US?", context: secondEnv.thread }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async () => ({ candidates: [], sources: [{ source: "data.gov", indexed: true }] }),
      resolveSource: async () => {
        throw new Error("must not resolve without candidates");
      },
    }
  );
  assert.equal(national.status, 200);
  const nationalEnv = await national.json();
  assert.equal(nationalEnv.plan.slots.geography[0], "geography:us");
  assert.equal(nationalEnv.outcome, "not-found-in-searchable-sources");

  // Change-source passes the replacement candidate in source.candidateId while
  // the previous thread still carries the original real-shape candidate ID.
  let changedId = null;
  const changed = await handleQuestions(
    jsonRequest("/dcp/questions", {
      question: "What were the five most popular girls’ names in Nova Scotia in 2024?",
      context: firstEnv.thread,
      source: { candidateId: NS_ID_ALT },
    }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async (plan, tools, options) => {
        changedId = options.candidateId || null;
        return { candidates: [ns, alt], sources: [{ source: "open.canada.ca", indexed: true }] };
      },
      resolveSource: async (plan, candidate) => {
        assert.equal(candidate.candidateId, NS_ID_ALT);
        return { table: nsTable(), source: nsSource() };
      },
    }
  );
  assert.equal(changed.status, 200);
  const changedEnv = await changed.json();
  assert.equal(changedEnv.outcome, "answered");
  assert.equal(changedId, NS_ID_ALT);
  assert.equal(changedEnv.thread.selectedCandidateId, NS_ID_ALT);

  // An explicit source that is not available still fails loudly.
  const missing = await handleQuestions(
    jsonRequest("/dcp/questions", {
      question: "What were the five most popular girls’ names in Nova Scotia in 2024?",
      source: { candidateId: NS_ID_ALT },
    }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: async () => ({ candidates: [ns], sources: [{ source: "open.canada.ca", indexed: true }] }),
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, "invalid-query");
});

test("POST /dcp/questions: compact unique search candidates expose licence, statuses, and concise evidence", async () => {
  const longQuote = `Central Statistical Office ${"population ".repeat(60)}`;
  const baseCandidate = nsCandidate({
    candidateId: "cand:open.canada.ca:dup-key#socrata:emf8-vmuy",
    duplicates: Array(40).fill("data.gov:duplicate-record"),
    conceptEvidence: [
      {
        conceptType: "measure",
        conceptId: "measure:name-count",
        relation: "same",
        quote: longQuote,
        quoteLanguage: "en",
        confidenceRule: "lexicon-exact-v1",
      },
      {
        conceptType: "dimension",
        conceptId: "dimension:sex-girls",
        relation: "same",
        quote: "female babies",
        quoteLanguage: "en",
        confidenceRule: "lexicon-exact-v1",
      },
      {
        conceptType: "dimension",
        conceptId: "dimension:sex-boys",
        relation: "same",
        quote: "male babies",
        quoteLanguage: "en",
        confidenceRule: "lexicon-exact-v1",
      },
      {
        conceptType: "geography",
        conceptId: "geography:ca-ns",
        relation: "same",
        quote: "Nova Scotia",
        quoteLanguage: "en",
        confidenceRule: "lexicon-exact-v1",
      },
    ],
  });
  const candidates = [baseCandidate, baseCandidate];
  for (let i = 1; i < 40; i += 1) {
    candidates.push(nsCandidate({
      candidateId: `cand:open.canada.ca:item-${i}#socrata:emf8-vmuy`,
      recordKey: `open.canada.ca:item-${i}`,
      distributionKey: `socrata:emf8-vmuy:${i}`,
    }));
  }
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question: "What were the five most popular girls’ names in Nova Scotia in 2024?" }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning(candidates),
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();

  assert.equal(env.search.candidatesTotal, 40, "duplicate candidate entries are counted once");
  assert.equal(env.search.candidatesTruncated, true);
  assert.ok(env.search.candidates.length <= 25);
  assert.equal(env.search.candidates.length, env.search.candidatesTotal <= 25 ? env.search.candidatesTotal : 25);
  assert.equal(new Set(env.search.candidates.map((c) => c.candidateId)).size, env.search.candidates.length);
  const first = env.search.candidates[0];
  assert.equal(first.candidateId, "cand:open.canada.ca:dup-key#socrata:emf8-vmuy", "top candidate remains first");
  assert.equal(first.licenceStatus, "confirmed-open");
  assert.equal(first.licence.id, "ns-oglns");
  assert.equal(first.licence.url, NS_LICENCE.url);
  assert.equal(first.licence.commercial, true);
  assert.equal(first.searchStatus.indexed, true);
  assert.equal(first.searchStatus.reachable, true);
  assert.equal(first.searchStatus.queryable, true);
  assert.deepEqual(first.duplicates, ["data.gov:duplicate-record"]);
  assert.equal(first.conceptEvidence.length <= 7, true);
  assert.equal(first.conceptEvidence[0].conceptId, "measure:name-count");
  assert.equal(first.conceptEvidence[0].quote.length <= 240, true);
  assert.equal("quoteLanguage" in first.conceptEvidence[0], false);
  assert.equal("confidenceRule" in first.conceptEvidence[0], false);
  assert.equal(first.conceptEvidence.filter((e) => e.conceptType === "dimension").length, 1);
  assert.ok(JSON.stringify(env.search.candidates).length < 40000, "candidate list stays compact");
});

test("POST /dcp/questions: ineligible candidates do not consume the two eligible attempt budget", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const resolved = [];
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([
        ineligibleCandidate("cand-ca-1"),
        ineligibleCandidate("cand-ca-2"),
        nsCandidate(),
      ]),
      resolveSource: async (plan, candidate) => {
        resolved.push(candidate.candidateId);
        return { table: nsTable(), source: nsSource() };
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(env.outcome, "answered");
  assert.deepEqual(resolved, ["cand-ns"], "only eligible candidates reach the resolver");
  assert.equal(env.search.candidates.length, 3);
  assert.ok(env.search.candidates[0].searchStatus.reasons.includes("licence-unresolved"));
  assert.ok(env.search.candidates[1].searchStatus.reasons.includes("licence-unresolved"));
});

test("POST /dcp/questions: explicit source selection targets the chosen eligible candidate first", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const selected = nsCandidate({ candidateId: "cand-selected", distributionKey: "socrata:selected" });
  const resolved = [];
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question, source: { candidateId: "cand-selected" } }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([
        nsCandidate({ candidateId: "cand-other" }),
        ineligibleCandidate("cand-ca-1"),
        selected,
      ]),
      resolveSource: async (plan, candidate) => {
        resolved.push(candidate.candidateId);
        return { table: nsTable(), source: nsSource() };
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(env.outcome, "answered");
  assert.deepEqual(resolved, ["cand-selected"]);
  assert.equal(env.thread.selectedCandidateId, "cand-selected");
});

test("POST /dcp/questions: caps eligible resolver calls at two and explains unattempted candidates", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const calls = [];
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([
        nsCandidate({ candidateId: "cand-1" }),
        nsCandidate({ candidateId: "cand-2" }),
        nsCandidate({ candidateId: "cand-3" }),
      ]),
      resolveSource: async (plan, candidate) => {
        calls.push(candidate.candidateId);
        throw new Problem(503, "upstream-unavailable", "Upstream unavailable", `Synthetic failure for ${candidate.candidateId}.`);
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.deepEqual(calls, ["cand-1", "cand-2"]);
  assert.equal(env.outcome, "source-unavailable");
  assert.match(env.limitations.join(" "), /additional eligible candidate/i);
});

test("POST /dcp/questions: shared 25s-bounded budget spans retrieval and reads across attempts", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const resolveSignals = [];
  let retrieveSignal = null;
  const started = Date.now();
  const response = await handleQuestions(
    jsonRequest("/dcp/questions", { question }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      upstreamMs: 80,
      retrieve: async (plan, tools, options) => {
        retrieveSignal = options.signal;
        assert.equal(options.signal.aborted, false);
        return { candidates: [nsCandidate({ candidateId: "cand-a" }), nsCandidate({ candidateId: "cand-b" })], sources: [] };
      },
      resolveSource: async (plan, candidate, options) => {
        resolveSignals.push(options.signal);
        if (candidate.candidateId === "cand-a") {
          await new Promise((resolve) => setTimeout(resolve, 25));
          throw new Problem(503, "upstream-unavailable", "Upstream unavailable", "First attempt failed quickly.");
        }
        await new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    }
  );
  assert.equal(response.status, 200);
  const env = await response.json();
  const elapsed = Date.now() - started;
  assert.equal(resolveSignals.length, 2);
  assert.equal(resolveSignals[0], retrieveSignal, "one shared budget signal is passed to retrieval and every read");
  assert.equal(resolveSignals[1], retrieveSignal);
  assert.equal(retrieveSignal.aborted, true);
  assert.ok(elapsed >= 70 && elapsed < 500, `budget fired near 80ms (elapsed ${elapsed}ms)`);
  assert.equal(env.outcome, "source-unavailable");
  const second = env.search.candidates.find((candidate) => candidate.candidateId === "cand-b");
  assert.ok(second.searchStatus.reasons.includes("timeout"));
});

test("POST /dcp/questions: incoming cancellation combines with the timer and stops further attempts", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const controller = new AbortController();
  let seenSignal = null;
  const pending = handleQuestions(
    jsonRequest("/dcp/questions", { question }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      signal: controller.signal,
      upstreamMs: 1000,
      retrieve: retrieveReturning([nsCandidate(), nsCandidate({ candidateId: "cand-2" })]),
      resolveSource: async (plan, candidate, options) => {
        seenSignal = options.signal;
        return new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      },
    }
  );
  setTimeout(() => controller.abort(), 20);
  const response = await pending;
  assert.equal(response.status, 200);
  const env = await response.json();
  assert.equal(seenSignal.aborted, true);
  assert.equal(env.outcome, "source-unavailable");
  assert.match(env.limitations.join(" "), /cancelled/i);
});

test("GET /dcp/questions/replay: passes env, ctx, origin, and one bounded signal to replayAnswer", async () => {
  const question = "What were the five most popular girls’ names in Nova Scotia in 2024?";
  const firstResponse = await handleQuestions(
    jsonRequest("/dcp/questions", { question }),
    {
      origin: ORIGIN,
      env: makeEnv(),
      tools: {},
      retrieve: retrieveReturning([nsCandidate()]),
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
    }
  );
  const first = await firstResponse.json();
  const token = first.replay.token;
  const env = makeEnv();
  const ctx = { marker: "worker-ctx" };
  let seenFast = null;
  const fast = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/replay/${encodeURIComponent(token)}`, { method: "GET" }),
    {
      origin: ORIGIN,
      env,
      ctx,
      tools: {},
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
      replayAnswer: async (t, deps) => {
        seenFast = deps;
        return {
          replayStatus: "unchanged",
          originalRetrievedAt: deps.now ? deps.now() : "2026-12-28T19:00:00.000Z",
          replayedAt: "2026-12-28T19:10:01.000Z",
          differences: [],
          answer: null,
          evidence: [],
          outcome: "answered",
          cacheStatus: "miss",
          limitations: [],
        };
      },
    }
  );
  assert.equal(fast.status, 200);
  assert.equal(seenFast.env, env);
  assert.equal(seenFast.ctx, ctx);
  assert.equal(seenFast.origin, ORIGIN);
  assert.equal(typeof seenFast.signal?.aborted, "boolean");
  assert.equal(seenFast.signal.aborted, false);

  let seenTimed = null;
  const timed = await handleQuestions(
    new Request(`${ORIGIN}/dcp/questions/replay/${encodeURIComponent(token)}`, { method: "GET" }),
    {
      origin: ORIGIN,
      env,
      ctx,
      tools: {},
      upstreamMs: 30,
      resolveSource: async () => ({ table: nsTable(), source: nsSource() }),
      replayAnswer: async (t, deps) => {
        seenTimed = deps;
        return new Promise(() => {});
      },
    }
  );
  assert.equal(timed.status, 200);
  const timedBody = await timed.json();
  assert.equal(seenTimed.env, env);
  assert.equal(seenTimed.ctx, ctx);
  assert.equal(seenTimed.origin, ORIGIN);
  assert.equal(seenTimed.signal.aborted, true);
  assert.equal(timedBody.replayStatus, "unavailable");
  assert.equal(timedBody.outcome, "source-unavailable");
  assert.match(timedBody.limitations.join(" "), /30 ms upstream budget/);
});
