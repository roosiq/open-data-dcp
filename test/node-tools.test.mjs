import test from "node:test";
import assert from "node:assert/strict";

import contractTools from "../specs/001-open-data-questions/contracts/node-tools.json" with { type: "json" };
import { createNodeTools, handleNodeRequest, toolDefinitions } from "../src/nodes/tools.js";
import { Problem } from "../src/lib.js";

const ORIGIN = "https://demo.example.test";
const SNAPSHOT_HANDLE = "s1.idx-v1-3f9a2c1b7d4e5f60";
const NODE_ID = "distribution:socrata:emf8-vmuy";
const SEVEN_TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];

function snapshot() {
  return {
    handle: SNAPSHOT_HANDLE,
    snapshotId: "idx-v1-3f9a2c1b7d4e5f60",
    indexVersion: "v1",
    generatedAt: "2026-12-28T00:00:00Z",
    ontologyVersion: "1.0.0",
    immutableIndexed: true,
    overlay: null,
  };
}

function searchResponse(overrides = {}) {
  return {
    version: 1,
    tool: "search_nodes",
    snapshot: snapshot(),
    queryHash: "sha256:" + "a".repeat(64),
    results: [
      {
        nodeId: NODE_ID,
        kind: "distribution",
        label: "Nova Scotia baby names",
        labelLang: "en",
        rank: 1,
        why: {
          branches: {
            lexical: { rank: 1, bm25: 7.214, matchedFields: ["title", "description"], matchedTermCount: 2 },
            semantic: { rank: 1, cosine: 0.7071, matchedConceptIds: ["measure:name-count"] },
            graph: null,
          },
          rrf: { k: 60, score: 0.032787 },
        },
        source: "open.canada.ca",
        origin: "index",
        indexed: true,
        searchedLive: false,
      },
    ],
    page: {
      limit: 10,
      returned: 1,
      totalMatched: 1,
      totalMatchedIsLowerBound: false,
      nextCursor: null,
      truncated: false,
      capReasons: [],
    },
    sources: [
      {
        source: "open.canada.ca",
        indexed: true,
        searchedLive: false,
        indexStatus: "partial",
        exhaustive: false,
        sampled: 412,
        catalogTotal: 124000,
        harvestedAt: "2026-12-28T00:00:00Z",
        hits: 1,
        gaps: ["sample-shortfall"],
        live: { status: "not-attempted", hits: 0, added: 0, reason: null },
      },
    ],
    gaps: [],
    ...overrides,
  };
}

function mappings() {
  const byType = {};
  for (const type of SEVEN_TYPES) {
    byType[type] = [
      {
        conceptType: type,
        relation: "unresolved",
        concept: null,
        evidence: null,
        confidenceRule: "no-lexicon-evidence-v1",
        reason: "no-sufficient-evidence",
        provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "description" },
      },
    ];
  }
  return { byType, counts: { same: 0, related: 0, unresolved: 7, notApplicable: 0 } };
}

function nodeResponse(overrides = {}) {
  return {
    version: 1,
    tool: "get_node",
    snapshot: snapshot(),
    node: {
      nodeId: NODE_ID,
      kind: "distribution",
      label: "Nova Scotia baby names",
      labelLang: "en",
      origin: "index",
      source: "open.canada.ca",
      indexed: true,
      searchedLive: false,
      attributes: {
        distributionKey: "socrata:emf8-vmuy",
        recordKey: "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
        title: "Nova Scotia baby names",
        format: "CSV",
      },
      provenance: {
        basis: "declared",
        source: "open.canada.ca",
        sourcePath: "shards/open-canada-0001.json#records[12].distributions[0]",
        harvestedAt: "2026-12-28T00:00:00Z",
      },
      mappings: mappings(),
    },
    relationships: {
      edges: [],
      counts: { outbound: 0, inbound: 0, total: 0 },
      unresolved: [],
      page: { pageLimit: 100, returned: 0, nextCursor: null, pageTruncated: false },
      ordering: "direction(outbound,inbound),typeRank,otherNodeId,edgeId",
      depth: 1,
      recursive: false,
    },
    completeness: {
      scope: "published-snapshot",
      relationshipsComplete: true,
      pageTruncated: false,
      coverage: [],
      caveat:
        "Complete only for all direct relationships recorded in the published snapshot and attached session overlay; not a claim of completeness for publisher catalogs or live portals.",
    },
    ...overrides,
  };
}

function fixtureService({ searchImpl, detailImpl } = {}) {
  const calls = [];
  const service = {
    async search_nodes(args) {
      calls.push({ tool: "search_nodes", args });
      return searchImpl ? await searchImpl(args) : searchResponse();
    },
    async get_node(args) {
      calls.push({ tool: "get_node", args });
      return detailImpl ? await detailImpl(args) : nodeResponse();
    },
  };
  return { service, calls };
}

async function assertProblem(fn, status, code) {
  await assert.rejects(fn, (error) => {
    assert.ok(error instanceof Problem, `expected Problem, got ${error}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

function post(path, body, headers = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function responseProblem(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("content-type"), "application/problem+json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.status, status);
  assert.equal(body.code, code);
  return body;
}

// ---------------------------------------------------------------------------
// Schemas and shared tool contract
// ---------------------------------------------------------------------------

test("toolDefinitions are the published two-function schemas", () => {
  assert.deepEqual(toolDefinitions, contractTools);
  assert.equal(toolDefinitions.length, 2);
  assert.deepEqual(toolDefinitions.map((entry) => entry.function.name), ["search_nodes", "get_node"]);
  for (const entry of toolDefinitions) {
    assert.equal(entry.type, "function");
    assert.equal(entry.function.parameters.additionalProperties, false);
  }
  const search = toolDefinitions[0].function.parameters;
  assert.equal(search.properties.query.maxLength, 500);
  assert.equal(search.properties.limit.maximum, 50);
  assert.equal(search.required[0], "query");
  const detail = toolDefinitions[1].function.parameters;
  assert.deepEqual(detail.required, ["nodeId", "snapshot"]);
  assert.match(detail.properties.nodeId.pattern, /concept\|dataset/);
});

test("search_nodes validates and dispatches the exact arguments", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);
  const args = {
    query: "jobless rate",
    filters: {
      kinds: ["concept", "distribution"],
      sources: ["open.canada.ca"],
      conceptIds: ["measure:unemployment-rate"],
      conceptTypes: ["measure"],
      mappingRelations: ["same"],
      licenceStatuses: ["confirmed-open"],
      formats: ["CSV"],
      language: "en",
    },
    limit: 5,
    cursor: "abc_123-XYZ",
  };
  const result = await tools.search_nodes(args);
  assert.deepEqual(result, searchResponse());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, "search_nodes");
  assert.deepEqual(calls[0].args, args);
});

test("search_nodes rejects malformed and unknown arguments before dispatch", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);

  await assertProblem(() => tools.search_nodes(), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes([]), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes("query"), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({}), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "" }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "   " }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: 7 }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "jobless\u0000rate" }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "a".repeat(501) }), 413, "too-large");
  await assertProblem(() => tools.search_nodes({ query: "x", url: "https://evil.example" }), 400, "field-unknown");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { url: "https://evil.example" } }), 400, "field-unknown");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { kinds: ["dataset"], nested: {} } }), 400, "field-unknown");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: "kinds=dataset" }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { kinds: [] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { kinds: ["dataset", "dataset"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { kinds: ["rows"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { kinds: ["concept", "dataset", "distribution", "field", "concept"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { sources: ["Bad Source"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { sources: ["a", "a"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { conceptIds: ["not-a-concept"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { conceptTypes: ["not-a-type"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { mappingRelations: ["equals"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { licenceStatuses: ["open"] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { formats: [""] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { formats: ["a".repeat(33)] } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", filters: { language: "english" } }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", limit: 0 }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", limit: 51 }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", limit: 2.5 }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", limit: "5" }), 400, "invalid-query");
  await assertProblem(() => tools.search_nodes({ query: "x", cursor: "+bad" }), 400, "invalid-handle");
  await assertProblem(() => tools.search_nodes({ query: "x", cursor: "a".repeat(2049) }), 413, "too-large");
  assert.equal(calls.length, 0);
});

test("get_node validates handles and unknown fields before dispatch", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);
  const valid = await tools.get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, cursor: "abc_123-XYZ" });
  assert.deepEqual(valid, nodeResponse());
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, cursor: "abc_123-XYZ" });

  await assertProblem(() => tools.get_node(), 400, "invalid-query");
  await assertProblem(() => tools.get_node({}), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: NODE_ID }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ snapshot: SNAPSHOT_HANDLE }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: 7, snapshot: SNAPSHOT_HANDLE }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: "dataset:https://evil.example/x", snapshot: SNAPSHOT_HANDLE }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: "https://evil.example/x", snapshot: SNAPSHOT_HANDLE }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: "dataset:short", snapshot: "https://evil.example/x" }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: "dataset:short", snapshot: "bad-snapshot" }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: "dataset:" + "a".repeat(640), snapshot: SNAPSHOT_HANDLE }), 413, "too-large");
  await assertProblem(() => tools.get_node({ nodeId: NODE_ID, snapshot: "s1." + "a".repeat(160) }), 413, "too-large");
  await assertProblem(() => tools.get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, cursor: "+bad" }), 400, "invalid-handle");
  await assertProblem(() => tools.get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, cursor: "a".repeat(2049) }), 413, "too-large");
  await assertProblem(() => tools.get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, url: "https://evil.example" }), 400, "field-unknown");
  await assertProblem(() => tools.get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, depth: 2 }), 400, "field-unknown");
  assert.equal(calls.length, 1);
});

test("invalid service responses are rejected as internal errors without leaking payloads", async () => {
  const searchCases = [
    () => ({ ...searchResponse(), version: 2 }),
    () => ({ ...searchResponse(), tool: "get_node" }),
    () => ({ ...searchResponse(), query: "private search text" }),
    () => ({ ...searchResponse(), rows: [["private-row"]] }),
    () => {
      const response = searchResponse();
      response.results[0].rows = [["private-row"]];
      return response;
    },
    () => {
      const response = searchResponse();
      response.results[0].attributes = { rows: [] };
      return response;
    },
    () => {
      const response = searchResponse();
      response.page.returned = 2;
      return response;
    },
    () => {
      const response = searchResponse();
      delete response.snapshot;
      return response;
    },
    () => {
      const response = searchResponse();
      response.results[0].why.rrf.k = 61;
      return response;
    },
  ];
  for (const makeResponse of searchCases) {
    const { service } = fixtureService({ searchImpl: makeResponse });
    await assertProblem(() => createNodeTools(service).search_nodes({ query: "private search text" }), 500, "internal-error");
  }

  const detailCases = [
    (args) => {
      const response = nodeResponse();
      response.node.nodeId = "dataset:other";
      return response;
    },
    () => {
      const response = nodeResponse();
      response.node.attributes.rows = [["private-row"]];
      return response;
    },
    () => {
      const response = nodeResponse();
      response.snapshot.handle = "s1.idx-v1-other";
      return response;
    },
    () => {
      const response = nodeResponse();
      response.relationships.page.returned = 1;
      return response;
    },
    () => {
      const response = nodeResponse();
      response.relationships.depth = 2;
      return response;
    },
    () => {
      const response = nodeResponse();
      delete response.completeness.caveat;
      return response;
    },
  ];
  for (const makeResponse of detailCases) {
    const { service } = fixtureService({ detailImpl: makeResponse });
    await assertProblem(
      () => createNodeTools(service).get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE }),
      500,
      "internal-error"
    );
  }
});

test("valid concept detail and live hit invariants pass", async () => {
  const conceptId = "concept:measure:name-count";
  const concept = nodeResponse();
  concept.node = {
    nodeId: conceptId,
    kind: "concept",
    label: "name count",
    labelLang: "en",
    origin: "index",
    source: "ontology",
    indexed: true,
    searchedLive: false,
    attributes: { conceptId: "measure:name-count", conceptType: "measure" },
    provenance: { basis: "declared", source: "ontology", sourcePath: "ontology.json#concepts[0]" },
    mappings: null,
  };
  const live = searchResponse();
  live.results[0].origin = "live";
  live.results[0].indexed = false;
  live.results[0].searchedLive = true;
  const { service } = fixtureService({
    searchImpl: () => live,
    detailImpl: () => concept,
  });
  const tools = createNodeTools(service);
  assert.deepEqual(await tools.search_nodes({ query: "names" }), live);
  assert.deepEqual(await tools.get_node({ nodeId: conceptId, snapshot: SNAPSHOT_HANDLE }), concept);
});

test("service Problem instances propagate and unexpected errors are withheld", async () => {
  const { service } = fixtureService({
    detailImpl() {
      throw new Problem(409, "snapshot-expired", "Snapshot expired", "Retry search.", {
        retrySearch: { tool: "search_nodes", reason: "snapshot-expired" },
      });
    },
  });
  await assert.rejects(
    () => createNodeTools(service).get_node({ nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE }),
    (error) => {
      assert.ok(error instanceof Problem);
      assert.equal(error.status, 409);
      assert.equal(error.code, "snapshot-expired");
      assert.deepEqual(error.extra.retrySearch, { tool: "search_nodes", reason: "snapshot-expired" });
      return true;
    }
  );

  const { service: broken } = fixtureService({
    searchImpl() {
      throw new Error("leaked private search text");
    },
  });
  await assert.rejects(
    () => createNodeTools(broken).search_nodes({ query: "private search text" }),
    (error) => {
      assert.ok(error instanceof Problem);
      assert.equal(error.code, "internal-error");
      assert.ok(!error.detail.includes("private"));
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// HTTP wrapper
// ---------------------------------------------------------------------------

test("POST /dcp/search_nodes and /dcp/get_node return validated JSON", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);

  const searchReq = post("/dcp/search_nodes", { query: "jobless rate" });
  const searchRes = await handleNodeRequest(searchReq, tools);
  assert.equal(searchRes.status, 200);
  assert.match(searchRes.headers.get("content-type"), /^application\/json; charset=utf-8$/);
  assert.equal(searchRes.headers.get("cache-control"), "no-store");
  assert.equal(searchRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(searchRes.headers.get("content-security-policy"), /default-src 'self'/);
  const searchBody = await searchRes.json();
  assert.deepEqual(searchBody, searchResponse());
  assert.ok(!JSON.stringify(searchBody).includes("jobless"));
  assert.deepEqual(calls[0], { tool: "search_nodes", args: { query: "jobless rate" } });

  const charsetReq = post(
    "/dcp/search_nodes/",
    { query: "jobless rate" },
    { "content-type": "application/json; charset=UTF-8" }
  );
  const charsetRes = await handleNodeRequest(charsetReq, tools);
  assert.equal(charsetRes.status, 200);

  const detailReq = post("/dcp/get_node", { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE });
  const detailRes = await handleNodeRequest(detailReq, tools);
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(await detailRes.json(), nodeResponse());
  assert.equal(calls.length, 3);
  assert.equal(calls[2].tool, "get_node");
  assert.deepEqual(calls[2].args, { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE });
});

test("GET and other methods are rejected with 405 before reading query or body", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);

  for (const path of ["/dcp/search_nodes", "/dcp/get_node"]) {
    const request = new Request(`${ORIGIN}${path}?q=secret-question&query=secret-question`, { method: "GET" });
    const response = await handleNodeRequest(request, tools);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    const text = await response.text();
    assert.ok(!text.includes("secret-question"));
    const body = JSON.parse(text);
    assert.equal(body.status, 405);
    assert.equal(body.code, "invalid-query");
    assert.equal(response.headers.get("content-type"), "application/problem+json; charset=utf-8");
  }

  const put = await handleNodeRequest(
    new Request(`${ORIGIN}/dcp/search_nodes`, { method: "PUT", body: "{}" }),
    tools
  );
  assert.equal(put.status, 405);
  assert.equal(put.headers.get("allow"), "POST");
  assert.equal(calls.length, 0);
});

test("handleNodeRequest ignores routes outside the two node tools", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);
  const response = await handleNodeRequest(post("/dcp/questions", { question: "x" }), tools);
  assert.equal(response, null);
  const legacy = await handleNodeRequest(new Request(`${ORIGIN}/dcp/search?q=jobless`), tools);
  assert.equal(legacy, null);
  assert.equal(calls.length, 0);
});

test("HTTP wrapper rejects query strings, bad content types, malformed JSON, and non-objects", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);

  const withQuery = await handleNodeRequest(
    post("/dcp/search_nodes?query=secret-question", { query: "jobless rate" }),
    tools
  );
  const withQueryBody = await responseProblem(withQuery, 400, "invalid-query");
  assert.ok(!JSON.stringify(withQueryBody).includes("secret-question"));

  const wrongType = await handleNodeRequest(
    new Request(`${ORIGIN}/dcp/search_nodes`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ query: "jobless rate" }),
    }),
    tools
  );
  await responseProblem(wrongType, 400, "invalid-query");

  const noType = await handleNodeRequest(
    new Request(`${ORIGIN}/dcp/search_nodes`, {
      method: "POST",
      body: JSON.stringify({ query: "jobless rate" }),
    }),
    tools
  );
  await responseProblem(noType, 400, "invalid-query");

  const badJson = await handleNodeRequest(post("/dcp/search_nodes", "{not json"), tools);
  await responseProblem(badJson, 400, "invalid-query");

  for (const value of ["[]", "null", '"text"', "42"]) {
    const nonObject = await handleNodeRequest(post("/dcp/search_nodes", value), tools);
    await responseProblem(nonObject, 400, "invalid-query");
  }
  assert.equal(calls.length, 0);
});

test("HTTP wrapper enforces strict fields, limits, and handle errors", async () => {
  const { service, calls } = fixtureService();
  const tools = createNodeTools(service);

  const unknown = await handleNodeRequest(
    post("/dcp/search_nodes", { query: "jobless rate", secretValue: "do-not-echo" }),
    tools
  );
  const unknownBody = await responseProblem(unknown, 400, "field-unknown");
  assert.ok(!JSON.stringify(unknownBody).includes("do-not-echo"));
  assert.ok(!JSON.stringify(unknownBody).includes("secretValue"));

  const nestedUnknown = await handleNodeRequest(
    post("/dcp/search_nodes", { query: "jobless rate", filters: { url: "https://evil.example" } }),
    tools
  );
  await responseProblem(nestedUnknown, 400, "field-unknown");

  const detailUnknown = await handleNodeRequest(
    post("/dcp/get_node", { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, url: "https://evil.example" }),
    tools
  );
  await responseProblem(detailUnknown, 400, "field-unknown");

  const tooManyQuery = await handleNodeRequest(post("/dcp/search_nodes", { query: "a".repeat(501) }), tools);
  await responseProblem(tooManyQuery, 413, "too-large");

  const oversizedSearch = await handleNodeRequest(
    post("/dcp/search_nodes", { query: "x", padding: "a".repeat(17000) }),
    tools
  );
  await responseProblem(oversizedSearch, 413, "too-large");

  const oversizedDetail = await handleNodeRequest(
    post("/dcp/get_node", { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE, padding: "a".repeat(5000) }),
    tools
  );
  await responseProblem(oversizedDetail, 413, "too-large");

  const badLimit = await handleNodeRequest(post("/dcp/search_nodes", { query: "x", limit: 51 }), tools);
  await responseProblem(badLimit, 400, "invalid-query");

  const badHandle = await handleNodeRequest(
    post("/dcp/get_node", { nodeId: "https://evil.example/x", snapshot: SNAPSHOT_HANDLE }),
    tools
  );
  await responseProblem(badHandle, 400, "invalid-handle");

  const badSnapshot = await handleNodeRequest(
    post("/dcp/get_node", { nodeId: NODE_ID, snapshot: "https://evil.example/snapshot" }),
    tools
  );
  await responseProblem(badSnapshot, 400, "invalid-handle");

  assert.equal(calls.length, 0);
});

test("HTTP wrapper propagates service problems and hides internal failures", async () => {
  const expired = fixtureService({
    detailImpl() {
      throw new Problem(409, "snapshot-expired", "Snapshot expired", "Retry search.", {
        retrySearch: { tool: "search_nodes", reason: "snapshot-expired" },
      });
    },
  });
  const expiredRes = await handleNodeRequest(
    post("/dcp/get_node", { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE }),
    createNodeTools(expired.service)
  );
  const expiredBody = await responseProblem(expiredRes, 409, "snapshot-expired");
  assert.deepEqual(expiredBody.retrySearch, { tool: "search_nodes", reason: "snapshot-expired" });
  assert.equal(expiredRes.headers.get("cache-control"), "no-store");

  const missing = fixtureService({
    detailImpl() {
      throw new Problem(404, "node-not-found", "Node not found", "No such node.");
    },
  });
  const missingRes = await handleNodeRequest(
    post("/dcp/get_node", { nodeId: NODE_ID, snapshot: SNAPSHOT_HANDLE }),
    createNodeTools(missing.service)
  );
  await responseProblem(missingRes, 404, "node-not-found");

  const broken = fixtureService({
    searchImpl() {
      throw new Error("leaked private query and rows");
    },
  });
  const brokenRes = await handleNodeRequest(
    post("/dcp/search_nodes", { query: "private query" }),
    createNodeTools(broken.service)
  );
  const brokenBody = await responseProblem(brokenRes, 500, "internal-error");
  assert.ok(!JSON.stringify(brokenBody).includes("private"));
  assert.ok(!JSON.stringify(brokenBody).includes("rows"));

  const leaky = fixtureService({
    searchImpl() {
      return { ...searchResponse(), rows: [["secret-row-value"]] };
    },
  });
  const leakyRes = await handleNodeRequest(
    post("/dcp/search_nodes", { query: "jobless rate" }),
    createNodeTools(leaky.service)
  );
  const leakyBody = await responseProblem(leakyRes, 500, "internal-error");
  assert.ok(!JSON.stringify(leakyBody).includes("secret-row-value"));
});
