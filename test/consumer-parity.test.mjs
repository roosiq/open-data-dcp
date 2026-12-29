import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import contractTools from "../specs/001-open-data-questions/contracts/node-tools.json" with { type: "json" };
import worker from "../src/index.js";
import { createNodeService } from "../src/nodes/service.js";
import { createNodeTools, handleNodeRequest, toolDefinitions } from "../src/nodes/tools.js";
import { handleQuestions } from "../src/questions/api.js";
import { candidateLicenceStatus } from "../src/questions/conversation.js";
import { resolveSource as actualResolveSource } from "../src/questions/sources.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const ORIGIN = "https://parity.example";
const QUESTION = "What were the five most popular girls\u2019 names in Nova Scotia in 2024?";
const SENTINEL_NAME = "ParitySentinelName";
const SEVEN_TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];
const ROW_KEYS = new Set([
  "rows",
  "rawrows",
  "raw_rows",
  "rowdata",
  "row_data",
  "publisherrows",
  "publisher_rows",
  "sourcerows",
  "source_rows",
]);
const CSV_ROWS = [
  "year,sex,name,count",
  "2024,female,Charlotte,35",
  "2024,female,Amelia,31",
  "2024,female,Isla,29",
  "2024,female,Olivia,29",
  "2024,female,Ivy,27",
  "2024,female,Ava,20",
  "2024,female,ParitySentinelName,1",
  "2023,female,Oldname,50",
  "2024,male,Noah,40",
].join("\n") + "\n";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeAssetsBinding(assetRequests) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      assetRequests.push(url.pathname);
      if (!url.pathname.startsWith("/index/v1/")) {
        return new Response("not found", { status: 404 });
      }
      const filePath = path.join(PUBLIC_DIR, decodeURIComponent(url.pathname));
      if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        const bytes = fs.readFileSync(filePath);
        return new Response(bytes, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
  };
}

async function waitFor(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function canonical(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertNoPublisherRows(value, location = "$") {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoPublisherRows(item, `${location}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    assert.equal(
      ROW_KEYS.has(key.toLowerCase()),
      false,
      `publisher row field ${key} leaked at ${location}.${key}`
    );
    assertNoPublisherRows(child, `${location}.${key}`);
  }
}

test("T070 consumer parity and no-bypass trace across UI HTTP, OpenAI-style agent, and planner", async (t) => {
  // No production API changes: use the real public snapshot as ASSETS and
  // deterministic injected upstream metadata/rows. No network is allowed.
  const manifestBytes = fs.readFileSync(path.join(PUBLIC_DIR, "index", "v1", "manifest.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const snapshotId = `idx-${manifest.indexVersion}-${crypto
    .createHash("sha256")
    .update(manifestBytes)
    .digest("hex")
    .slice(0, 16)}`;
  const expectedHandle = `s1.${snapshotId}`;
  assert.ok(
    fs.existsSync(path.join(PUBLIC_DIR, "index", "v1", "snapshots", snapshotId, "node-manifest.json")),
    "actual public snapshot directory exists"
  );

  const assetRequests = [];
  const env = { ASSETS: makeAssetsBinding(assetRequests) };

  const networkFetchCalls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    networkFetchCalls.push(String(url));
    throw new Error("network access is disabled in this test");
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const cachePuts = [];
  const cacheMatches = [];
  const previousCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(request) {
        cacheMatches.push(typeof request === "string" ? request : request.url);
        return undefined;
      },
      async put(request, response) {
        const url = typeof request === "string" ? request : request.url;
        let text = "";
        try {
          text = await response.clone().text();
        } catch {
          text = "";
        }
        cachePuts.push({ url, text });
      },
    },
  };
  t.after(() => {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
  });

  const logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const original = console[level];
    console[level] = (...args) => {
      logs.push({
        level,
        text: args
          .map((arg) => (typeof arg === "string" ? arg : (() => {
            try {
              return JSON.stringify(arg);
            } catch {
              return String(arg);
            }
          })()))
          .join(" "),
      });
    };
    t.after(() => {
      console[level] = original;
    });
  }

  const sharedService = createNodeService(
    env,
    { origin: ORIGIN },
    { origin: ORIGIN, liveSearch: false }
  );
  const events = [];
  const captured = { searchCalls: [], getCalls: [] };
  const instrumentedService = {
    async search_nodes(args) {
      const clonedArgs = structuredClone(args);
      events.push({ type: "search_nodes", args: clonedArgs });
      const response = await sharedService.search_nodes(args);
      captured.searchCalls.push({ args: clonedArgs, response: structuredClone(response) });
      return response;
    },
    async get_node(args) {
      const clonedArgs = structuredClone(args);
      events.push({ type: "get_node", args: clonedArgs });
      const response = await sharedService.get_node(args);
      captured.getCalls.push({ args: clonedArgs, response: structuredClone(response) });
      return response;
    },
  };
  const tools = createNodeTools(instrumentedService);

  let releaseRetrieve;
  const retrieveSeen = new Promise((resolve) => {
    releaseRetrieve = resolve;
  });
  const metadataFetches = [];
  const rowFetches = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    const parsed = new URL(href);
    if (parsed.hostname === "data.novascotia.ca") {
      rowFetches.push(href);
      await waitFor(retrieveSeen, 5000, "question retrieve stage");
      events.push({ type: "row-fetch", url: href });
      return new Response(CSV_ROWS, {
        status: 200,
        headers: { "content-type": "text/csv" },
      });
    }
    metadataFetches.push(href);
    if (parsed.hostname === "catalog.data.gov") {
      return jsonResponse({ results: [], resultCount: 0 });
    }
    if (parsed.hostname === "data.europa.eu") {
      return jsonResponse({ result: { results: [], count: 0 } });
    }
    if (parsed.hostname === "open.canada.ca") {
      return jsonResponse({ success: true, result: { results: [], count: 0 } });
    }
    throw new Error(`Unexpected deterministic upstream URL: ${href}`);
  };

  let resolveSourceCalls = 0;
  const resolveSource = async (plan, candidate, options) => {
    // handleQuestions calls resolveSource only after the API licence preflight
    // has explicitly permitted this candidate.
    resolveSourceCalls += 1;
    events.push({ type: "permission" });
    assert.equal(candidateLicenceStatus(candidate), "confirmed-open");
    assert.equal(candidate.distribution?.licenceClaim?.status, "confirmed-open");
    assert.equal(candidate.distribution?.licenceClaim?.commercial, true);
    assert.match(candidate.distribution?.licenceClaim?.evidenceUrl || "", /^https:\/\//);
    return actualResolveSource(plan, candidate, options);
  };
  const dnsResolutions = [];
  const resolve = async (hostname) => {
    dnsResolutions.push(hostname);
    return ["93.184.216.34"];
  };

  const streamRequest = new Request(`${ORIGIN}/dcp/questions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/x-ndjson",
    },
    body: JSON.stringify({ question: QUESTION, stream: true }),
  });
  const streamResponse = await handleQuestions(streamRequest, {
    origin: ORIGIN,
    env,
    tools,
    fetchImpl,
    resolveSource,
    resolve,
  });
  assert.equal(streamResponse.status, 200);
  assert.match(streamResponse.headers.get("content-type") || "", /application\/x-ndjson/);

  const stages = [];
  const streamEvents = [];
  const streamProblems = [];
  let resultBody = null;
  let rawStream = "";
  const reader = streamResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    rawStream += chunk;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      streamEvents.push(event);
      if (event.event === "stage") {
        stages.push(event.stage);
        if (event.stage === "retrieve") releaseRetrieve();
        if (event.stage === "validate") events.push({ type: "validation" });
      } else if (event.event === "result") {
        resultBody = event.body;
      } else {
        streamProblems.push(event);
      }
    }
  }

  assert.deepEqual(streamProblems, []);
  assert.equal(streamEvents.filter((event) => event.event === "result").length, 1);
  assert.ok(resultBody, "question stream returned a result envelope");
  assert.equal(resultBody.outcome, "answered");
  assert.ok(resultBody.answer && resultBody.answer.rowCount > 0);
  assert.ok(resultBody.evidence && resultBody.evidence.length === 1);
  assert.ok(!rawStream.includes(QUESTION), "raw question text must not appear in stream events");

  // Actual planner/question run order: search -> get_node -> permission -> row fetch -> validation.
  const permissionIndex = events.findIndex((event) => event.type === "permission");
  assert.ok(permissionIndex > 0, "permission event observed");
  const beforePermission = events.slice(0, permissionIndex);
  assert.ok(beforePermission.length >= 2);
  assert.equal(beforePermission[0].type, "search_nodes");
  assert.ok(beforePermission.slice(1).every((event) => event.type === "get_node"));
  assert.ok(beforePermission.some((event) => event.type === "get_node"));
  const rowFetchIndex = events.findIndex((event) => event.type === "row-fetch");
  assert.equal(rowFetchIndex, permissionIndex + 1);
  const validationIndex = events.findIndex((event) => event.type === "validation");
  assert.equal(validationIndex, rowFetchIndex + 1);
  assert.equal(events.length, validationIndex + 1);
  assert.equal(events.filter((event) => event.type === "permission").length, 1);
  assert.equal(events.filter((event) => event.type === "row-fetch").length, 1);
  assert.equal(resolveSourceCalls, 1);
  assert.equal(rowFetches.length, 1);
  assert.match(rowFetches[0], /^https:\/\/data\.novascotia\.ca\//);
  assert.ok(dnsResolutions.length >= 1);
  assert.ok(dnsResolutions.every((hostname) => hostname === "data.novascotia.ca"));
  assert.ok(stages.includes("search"));
  assert.ok(stages.includes("retrieve"));
  assert.ok(stages.includes("validate"));
  assert.ok(stages.includes("calculate"));
  assert.ok(stages.indexOf("search") < stages.indexOf("retrieve"));
  assert.ok(stages.indexOf("retrieve") < stages.indexOf("validate"));
  assert.ok(stages.indexOf("validate") < stages.indexOf("calculate"));

  // Every planner get_node uses the same immutable snapshot handle from search.
  const plannerGetEvents = beforePermission.slice(1);
  assert.ok(plannerGetEvents.every((event) => event.args.snapshot === expectedHandle));
  assert.ok(captured.searchCalls.length === 1);
  const plannerSearchCall = captured.searchCalls[0];
  const plannerSearchResponse = plannerSearchCall.response;
  const searchArgs = plannerSearchCall.args;
  const searchQuery = searchArgs.query;
  assert.equal(plannerSearchResponse.snapshot.handle, expectedHandle);
  assert.equal(plannerSearchResponse.snapshot.snapshotId, snapshotId);
  assert.equal(plannerSearchResponse.snapshot.immutableIndexed, true);
  assert.equal(plannerSearchResponse.snapshot.overlay, null);

  const detailCallIndex = captured.getCalls.findIndex(
    (call) =>
      call.response?.node?.mappings?.byType &&
      SEVEN_TYPES.every((type) => Array.isArray(call.response.node.mappings.byType[type])) &&
      call.response.relationships?.edges?.length > 0
  );
  assert.ok(detailCallIndex >= 0, "planner fetched a node with mappings and relationships");
  const plannerDetailCall = captured.getCalls[detailCallIndex];
  const plannerDetailResponse = plannerDetailCall.response;
  assert.equal(plannerDetailResponse.snapshot.handle, expectedHandle);
  assert.equal(plannerDetailResponse.snapshot.immutableIndexed, true);
  assert.equal(plannerDetailResponse.snapshot.overlay, null);

  // Shared published schemas and only the two shared tool names.
  assert.deepEqual(toolDefinitions, contractTools);
  assert.equal(toolDefinitions.length, 2);
  assert.deepEqual(
    toolDefinitions.map((entry) => entry.function.name),
    ["search_nodes", "get_node"]
  );

  // UI path: the actual POST HTTP wrapper used by public/questions.js.
  const uiSearchHttp = await handleNodeRequest(
    new Request(`${ORIGIN}/dcp/search_nodes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(searchArgs),
    }),
    tools
  );
  assert.ok(uiSearchHttp);
  assert.equal(uiSearchHttp.status, 200);
  assert.equal(uiSearchHttp.headers.get("cache-control"), "no-store");
  assert.equal(uiSearchHttp.headers.get("x-content-type-options"), "nosniff");
  const uiSearchResponse = await uiSearchHttp.json();

  const uiDetailHttp = await handleNodeRequest(
    new Request(`${ORIGIN}/dcp/get_node`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(plannerDetailCall.args),
    }),
    tools
  );
  assert.ok(uiDetailHttp);
  assert.equal(uiDetailHttp.status, 200);
  assert.equal(uiDetailHttp.headers.get("cache-control"), "no-store");
  const uiDetailResponse = await uiDetailHttp.json();

  // Agent path: resolve the OpenAI-style function schema by name, pass JSON
  // arguments, and invoke the same shared tool implementation.
  async function openAiToolCall(name, args) {
    const definition = toolDefinitions.find(
      (entry) => entry.type === "function" && entry.function?.name === name
    );
    assert.ok(definition, `OpenAI-style function schema missing for ${name}`);
    assert.equal(definition.function.parameters.type, "object");
    return tools[definition.function.name](JSON.parse(JSON.stringify(args)));
  }
  const agentSearchResponse = await openAiToolCall("search_nodes", searchArgs);
  const agentDetailResponse = await openAiToolCall("get_node", plannerDetailCall.args);

  // No tool call may have fetched publisher rows or used the network; the one
  // eligible question row fetch happened only after permission and validation.
  assert.equal(rowFetches.length, 1);
  assert.equal(networkFetchCalls.length, 0, "no network fetch calls");
  assert.deepEqual(metadataFetches, [], "planner must respect liveSearch:false on the shared service");
  for (const url of metadataFetches) {
    const host = new URL(url).hostname;
    assert.ok(["catalog.data.gov", "data.europa.eu", "open.canada.ca"].includes(host));
    assert.ok(!url.includes(QUESTION));
    assert.ok(!url.includes(encodeURIComponent(QUESTION)));
    assert.ok(!url.includes(encodeURIComponent(searchQuery)));
  }
  assert.ok(!rowFetches[0].includes(QUESTION));
  assert.ok(!rowFetches[0].includes(encodeURIComponent(searchQuery)));

  // Same ranked identities, order, snapshot, page, gaps, reasons.
  const searchProjection = (body) => ({
    snapshot: body.snapshot,
    queryHash: body.queryHash,
    ranked: body.results.map((hit) => ({
      rank: hit.rank,
      nodeId: hit.nodeId,
      kind: hit.kind,
      label: hit.label,
      labelLang: hit.labelLang,
      why: hit.why,
      source: hit.source,
      origin: hit.origin,
      indexed: hit.indexed,
      searchedLive: hit.searchedLive,
    })),
    page: body.page,
    gaps: body.gaps,
    sources: body.sources,
  });
  const detailProjection = (body) => ({
    snapshot: body.snapshot,
    node: {
      nodeId: body.node.nodeId,
      kind: body.node.kind,
      label: body.node.label,
      origin: body.node.origin,
      source: body.node.source,
      attributes: body.node.attributes,
      provenance: body.node.provenance,
      mappings: body.node.mappings,
    },
    relationships: body.relationships,
    completeness: body.completeness,
  });

  assert.deepEqual(canonical(uiSearchResponse), canonical(plannerSearchResponse));
  assert.deepEqual(canonical(agentSearchResponse), canonical(plannerSearchResponse));
  assert.deepEqual(searchProjection(uiSearchResponse), searchProjection(plannerSearchResponse));
  assert.deepEqual(searchProjection(agentSearchResponse), searchProjection(plannerSearchResponse));

  const ranked = searchProjection(plannerSearchResponse).ranked;
  assert.ok(ranked.length >= 2);
  assert.deepEqual(ranked.map((hit) => hit.rank), ranked.map((_, index) => index + 1));
  assert.equal(new Set(ranked.map((hit) => hit.nodeId)).size, ranked.length);
  assert.equal(searchProjection(plannerSearchResponse).snapshot.handle, expectedHandle);

  // Same complete relationships and mappings for the same get_node arguments.
  assert.deepEqual(canonical(uiDetailResponse), canonical(plannerDetailResponse));
  assert.deepEqual(canonical(agentDetailResponse), canonical(plannerDetailResponse));
  assert.deepEqual(detailProjection(uiDetailResponse), detailProjection(plannerDetailResponse));
  assert.deepEqual(detailProjection(agentDetailResponse), detailProjection(plannerDetailResponse));
  assert.deepEqual(
    Object.keys(plannerDetailResponse.node.mappings.byType).sort(),
    [...SEVEN_TYPES].sort()
  );
  for (const type of SEVEN_TYPES) {
    assert.ok(plannerDetailResponse.node.mappings.byType[type].length > 0);
  }
  assert.ok(plannerDetailResponse.relationships.edges.length > 0);
  assert.equal(
    new Set(plannerDetailResponse.relationships.edges.map((edge) => edge.edgeId)).size,
    plannerDetailResponse.relationships.edges.length
  );

  // Neither shared tool returns publisher rows or row sentinel values.
  const toolResponses = [
    plannerSearchResponse,
    uiSearchResponse,
    agentSearchResponse,
    plannerDetailResponse,
    uiDetailResponse,
    agentDetailResponse,
  ];
  for (const body of toolResponses) {
    assertNoPublisherRows(body);
    assert.ok(!JSON.stringify(body).includes(SENTINEL_NAME), "no publisher row values in node tools");
    assert.ok(!JSON.stringify(body).includes(searchQuery), "no raw node query echoed");
    assert.ok(!JSON.stringify(body).includes(QUESTION), "no raw question echoed");
  }

  // No raw query/question text in logs, cache keys/values, asset URLs, or tokens
  // (the replay token format is intentionally not inspected here).
  for (const entry of logs) {
    assert.ok(!entry.text.includes(QUESTION));
    assert.ok(!entry.text.includes(searchQuery));
  }
  for (const put of cachePuts) {
    assert.ok(!put.url.includes(QUESTION));
    assert.ok(!put.url.includes(encodeURIComponent(QUESTION)));
    assert.ok(!put.url.includes(encodeURIComponent(searchQuery)));
    assert.ok(!put.text.includes(QUESTION));
    assert.ok(!put.text.includes(searchQuery));
  }
  for (const key of cacheMatches) {
    assert.ok(!key.includes(QUESTION));
    assert.ok(!key.includes(encodeURIComponent(QUESTION)));
    assert.ok(!key.includes(encodeURIComponent(searchQuery)));
  }
  for (const assetPath of assetRequests) {
    assert.ok(
      assetPath === "/index/v1/manifest.json" ||
        assetPath.startsWith(`/index/v1/snapshots/${snapshotId}/`),
      `unexpected asset path ${assetPath}`
    );
    assert.ok(!assetPath.includes(QUESTION));
    assert.ok(!assetPath.includes(encodeURIComponent(searchQuery)));
  }
  assert.ok(!rawStream.includes(searchQuery));

  // Existing /dcp/search remains present and unchanged in shape.
  const legacyResponse = await worker.fetch(
    new Request(`${ORIGIN}/dcp/search?q=baby`, { method: "GET" }),
    env,
    { origin: ORIGIN }
  );
  assert.equal(legacyResponse.status, 200);
  const legacyBody = await legacyResponse.json();
  assert.equal(legacyBody.query, "baby");
  assert.equal(typeof legacyBody.count, "number");
  assert.ok(Array.isArray(legacyBody.results));
});
