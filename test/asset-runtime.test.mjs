import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { DATASETS } from "../src/registry.js";
import { createAssetRuntime, verifiedDatasetId } from "../src/assets/runtime.js";

const ORIGIN = "https://example.test";
const realFetch = globalThis.fetch;
const realCaches = globalThis.caches;
const CHECKSUM = "a".repeat(64);

test.afterEach(() => {
  globalThis.fetch = realFetch;
  if (realCaches !== undefined) globalThis.caches = realCaches;
  else delete globalThis.caches;
});

function makeActiveProfile(overrides = {}) {
  const assetKey = overrides.assetKey || "srcA:dataset-a:asset-1";
  const canonicalUrl = overrides.canonicalUrl || "https://data.example.test/rows.csv";
  const origin = overrides.origin || { url: new URL(canonicalUrl).origin, reviewed: true };
  const columns = overrides.columns || [
    { name: "label", type: "string" },
    { name: "value", type: "number" },
  ];
  return {
    assetKey,
    datasetKey: overrides.datasetKey || assetKey.split(":").slice(0, 2).join(":"),
    status: "active",
    adapter: "generic-csv",
    canonicalUrl,
    origin,
    columns,
    observedFields: overrides.observedFields || columns,
    licenceEvidence: {
      status: "confirmed-open",
      evidenceUrl: "https://creativecommons.org/licenses/by/4.0/",
      commercial: true,
      shareAlike: false,
    },
    checkedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    schemaComplete: true,
    checksum: CHECKSUM,
    disposition: "active-connector",
    source: overrides.source || "srcA",
    title: overrides.title || "Example rows",
    datasetTitle: overrides.datasetTitle || "Example dataset",
    publisher: overrides.publisher || "Example Publisher",
    landing: overrides.landing || canonicalUrl,
    format: overrides.format || "csv",
    rowCount: overrides.rowCount ?? 3,
    columnCount: overrides.columnCount ?? columns.length,
    licenceId: overrides.licenceId || "CC-BY-4.0",
    ...overrides,
    origin,
    columns,
    observedFields: overrides.observedFields || columns,
  };
}

function makePendingProfile(overrides = {}) {
  return {
    assetKey: "srcB:dataset-b:asset-2",
    datasetKey: "srcB:dataset-b",
    status: "pending",
    adapter: null,
    canonicalUrl: "https://data.example.test/pending.csv",
    origin: null,
    columns: [],
    observedFields: [],
    licenceEvidence: null,
    checkedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    schemaComplete: false,
    checksum: null,
    disposition: "metadata-only",
    source: "srcB",
    title: "Pending asset",
    datasetTitle: "Pending dataset",
    publisher: "Example Publisher",
    landing: null,
    format: null,
    rowCount: null,
    columnCount: null,
    licenceId: null,
    ...overrides,
  };
}

function makeManifest(profiles, overrides = {}) {
  return {
    schemaVersion: 1,
    generatedAt: "2026-01-01T00:00:00.000Z",
    totals: { distributions: profiles.length },
    shards: [
      {
        id: "0001",
        path: "profiles/0001.json",
        count: profiles.length,
        firstAssetKey: profiles.length ? [...profiles].map((p) => p.assetKey).sort()[0] : null,
        lastAssetKey: profiles.length ? [...profiles].map((p) => p.assetKey).sort().slice(-1)[0] : null,
      },
    ],
    ...overrides,
  };
}

function makeAssets(files) {
  const calls = [];
  const state = { files: { ...files }, calls };
  const ASSETS = {
    async fetch(input) {
      const request = input instanceof Request ? input : new Request(input);
      const url = new URL(request.url);
      calls.push({
        path: url.pathname,
        search: url.search,
        cacheControl: request.headers.get("cache-control"),
        cache: request.cache,
        method: request.method,
      });
      const body = state.files[url.pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      if (body instanceof Response) return body;
      return new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
  return { env: { ASSETS }, state, calls };
}

function fixtureFiles(profiles, manifestOverrides = {}) {
  const manifest = makeManifest(profiles, manifestOverrides);
  return {
    "/assets/v1/manifest.json": manifest,
    "/assets/v1/profiles/0001.json": {
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00.000Z",
      shardId: "0001",
      count: profiles.length,
      profiles,
    },
  };
}

function get(path, env = {}) {
  return worker.fetch(new Request(`${ORIGIN}${path}`, { method: "GET" }), env, {});
}

function post(path, body, env = {}) {
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    {}
  );
}

// ---------------------------------------------------------------------------
// Published asset routes
// ---------------------------------------------------------------------------

test("GET /dcp/assets/manifest returns the published manifest with security headers and no-store", async () => {
  const profiles = [makeActiveProfile()];
  const { env, state, calls } = makeAssets(fixtureFiles(profiles));

  const res = await get("/dcp/assets/manifest", env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok(res.headers.get("x-content-type-options"));
  assert.ok(res.headers.get("referrer-policy"));
  assert.ok(res.headers.get("permissions-policy"));
  assert.ok(res.headers.get("content-security-policy"));
  const body = await res.json();
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.shards.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/assets/v1/manifest.json");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].cacheControl, "no-cache");
  assert.equal(calls[0].cache, "no-store");

  // A new request re-reads the published manifest instead of using a stale
  // module-level copy.
  state.files["/assets/v1/manifest.json"] = {
    ...state.files["/assets/v1/manifest.json"],
    generatedAt: "2026-02-02T00:00:00.000Z",
  };
  const res2 = await get("/dcp/assets/manifest", env);
  const body2 = await res2.json();
  assert.equal(body2.generatedAt, "2026-02-02T00:00:00.000Z");
  assert.equal(calls.length, 2);
});

test("GET /dcp/assets lists profiles with exact status/source filters and cursor pagination", async () => {
  const profiles = [
    makeActiveProfile({ assetKey: "srcA:ds1:a1", datasetKey: "srcA:ds1", source: "srcA" }),
    makeActiveProfile({ assetKey: "srcA:ds2:a2", datasetKey: "srcA:ds2", source: "srcA" }),
    makeActiveProfile({ assetKey: "srcB:ds3:a3", datasetKey: "srcB:ds3", source: "srcB" }),
    makePendingProfile({ assetKey: "srcA:ds4:p4", datasetKey: "srcA:ds4", source: "srcA" }),
  ];
  const { env } = makeAssets(fixtureFiles(profiles));

  const first = await get("/dcp/assets?status=active&source=srcA&limit=1", env);
  assert.equal(first.status, 200);
  const page1 = await first.json();
  assert.equal(page1.total, 2);
  assert.equal(page1.count, 1);
  assert.equal(page1.assets[0].assetKey, "srcA:ds1:a1");
  assert.ok(page1.next);
  assert.equal(page1.filters.status, "active");
  assert.equal(page1.filters.source, "srcA");

  const second = await get(
    `/dcp/assets?status=active&source=srcA&limit=1&cursor=${encodeURIComponent(page1.next)}`,
    env
  );
  const page2 = await second.json();
  assert.equal(page2.total, 2);
  assert.equal(page2.count, 1);
  assert.equal(page2.assets[0].assetKey, "srcA:ds2:a2");
  assert.equal(page2.next, null);

  const active = await (await get("/dcp/assets?status=active", env)).json();
  assert.equal(active.total, 3);
  assert.ok(active.assets.every((asset) => asset.status === "active"));

  const bySource = await (await get("/dcp/assets?source=srcB", env)).json();
  assert.equal(bySource.total, 1);
  assert.equal(bySource.assets[0].assetKey, "srcB:ds3:a3");

  const badCursor = await get("/dcp/assets?cursor=not-a-cursor", env);
  assert.equal(badCursor.status, 400);
  assert.equal((await badCursor.json()).code, "invalid-query");

  const badLimit = await get("/dcp/assets?limit=0", env);
  assert.equal(badLimit.status, 400);
});

test("asset runtime caches manifest and shards only for the lifetime of the runtime instance", async () => {
  const profiles = [
    makeActiveProfile({ assetKey: "srcA:ds1:a1", datasetKey: "srcA:ds1" }),
    makeActiveProfile({ assetKey: "srcA:ds2:a2", datasetKey: "srcA:ds2" }),
  ];
  const { env, calls } = makeAssets(fixtureFiles(profiles));
  const runtime = createAssetRuntime({ env, origin: ORIGIN });

  const one = await runtime.listAssets({ status: "active" });
  assert.equal(one.total, 2);
  assert.equal(calls.length, 2); // manifest + one shard

  const two = await runtime.listAssets({ status: "active" });
  assert.equal(two.total, 2);
  assert.equal(calls.length, 2); // request-scoped memoization

  const fresh = createAssetRuntime({ env, origin: ORIGIN });
  await fresh.listAssets({ status: "active" });
  assert.equal(calls.length, 4); // a new runtime has no stale global cache
});

test("GET /dcp/assets/{encodedKey} returns one profile or a 404 Problem", async () => {
  const target = makeActiveProfile({ assetKey: "srcA:ds1:with+special:key", datasetKey: "srcA:ds1" });
  const { env } = makeAssets(fixtureFiles([target]));

  const res = await get(`/dcp/assets/${encodeURIComponent(target.assetKey)}`, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok(res.headers.get("content-security-policy"));
  const body = await res.json();
  assert.equal(body.assetKey, target.assetKey);
  assert.equal(body.status, "active");

  const missing = await get(`/dcp/assets/${encodeURIComponent("srcA:missing:nope")}`, env);
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("content-type"), /application\/problem\+json/);
  const problem = await missing.json();
  assert.equal(problem.code, "asset-not-found");
  assert.equal(problem.status, 404);
});

// ---------------------------------------------------------------------------
// Explore catalog additions (keep the original 13 datasets intact)
// ---------------------------------------------------------------------------

test("GET /dcp/datasets keeps the original 13 datasets and adds verifiedDatasets summaries", async () => {
  const active1 = makeActiveProfile({
    assetKey: "srcA:ds1:a1",
    datasetKey: "srcA:ds1",
    title: "Active rows",
    datasetTitle: "Active dataset",
    publisher: "Active Publisher",
    source: "srcA",
    rowCount: 42,
  });
  const active2 = makeActiveProfile({
    assetKey: "srcA:ds2:a2",
    datasetKey: "srcA:ds2",
    title: "Second active",
    source: "srcA",
  });
  const expired = makeActiveProfile({
    assetKey: "srcA:ds3:expired",
    datasetKey: "srcA:ds3",
    checkedAt: "1999-01-01T00:00:00.000Z",
    expiresAt: "2000-01-01T00:00:00.000Z",
  });
  const pending = makePendingProfile({ assetKey: "srcA:ds4:p4", datasetKey: "srcA:ds4" });
  const { env } = makeAssets(fixtureFiles([active1, active2, expired, pending]));

  const res = await get("/dcp/datasets", env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.count, DATASETS.length);
  assert.equal(body.count, 13);
  assert.equal(body.datasets.length, 13);
  assert.ok(body.datasets.every((dataset) => !String(dataset.id).startsWith("verified:")));
  assert.equal(body.verifiedCount, 2);
  assert.equal(body.verifiedDatasets.length, 2);
  const first = body.verifiedDatasets[0];
  assert.equal(first.id, verifiedDatasetId(active1.assetKey));
  assert.equal(first.title, "Active rows");
  assert.equal(first.datasetTitle, "Active dataset");
  assert.equal(first.publisher, "Active Publisher");
  assert.equal(first.source, "srcA");
  assert.equal(first.licence.id, "CC-BY-4.0");
  assert.equal(first.licence.url, "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(first.format, "csv");
  assert.equal(first.rowCount, 42);
  assert.equal(first.verified, true);
  assert.deepEqual(first.views, [{ name: "rows", shape: "table" }]);

  // Without ASSETS the original route still works and reports no verified assets.
  const plain = await (await get("/dcp/datasets", {})).json();
  assert.equal(plain.count, 13);
  assert.equal(plain.verifiedCount, 0);
  assert.deepEqual(plain.verifiedDatasets, []);
});

test("verified dataset detail returns DCAT JSON-LD and its schema route returns filterable fields", async () => {
  const profile = makeActiveProfile({
    assetKey: "srcA:ds1:a1",
    datasetKey: "srcA:ds1",
    title: "Verified rows",
    publisher: "Verified Publisher",
  });
  const { env } = makeAssets(fixtureFiles([profile]));
  const id = verifiedDatasetId(profile.assetKey);

  const detail = await get(`/dcp/datasets/${encodeURIComponent(id)}`, env);
  assert.equal(detail.status, 200);
  assert.match(detail.headers.get("content-type"), /application\/ld\+json/);
  const doc = await detail.json();
  assert.equal(doc["@type"], "dcat:Dataset");
  assert.equal(doc["dct:identifier"], id);
  assert.equal(doc["dct:title"], "Verified rows");
  assert.equal(doc["dcat:distribution"].length, 1);
  const distribution = doc["dcat:distribution"][0];
  assert.equal(distribution["dct:title"], "rows");
  assert.equal(distribution["dcp:shape"], "table");
  assert.ok(distribution["dcp:schema"].includes("/dcp/schemas/"));
  assert.ok(distribution["dcp:schema"].endsWith("--rows.json"));

  const schemaRes = await get(new URL(distribution["dcp:schema"]).pathname, env);
  assert.equal(schemaRes.status, 200);
  const schema = await schemaRes.json();
  assert.ok(Array.isArray(schema.fields));
  assert.deepEqual(
    schema.fields.map((f) => ({ name: f.name, type: f.type })),
    [
      { name: "label", type: "string" },
      { name: "value", type: "number" },
    ]
  );
  assert.ok(schema.fields.every((field) => Array.isArray(field.filters) && field.filters.includes("eq")));
});

// ---------------------------------------------------------------------------
// Active verified queries through the existing query/SQL engine
// ---------------------------------------------------------------------------

function mockDataSource(canonicalUrl, csv) {
  const contentCalls = [];
  const dnsCalls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://cloudflare-dns.com/dns-query?")) {
      dnsCalls.push(url);
      return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    }
    contentCalls.push({ url, init });
    if (url === canonicalUrl) {
      return new Response(csv, { headers: { "content-type": "text/csv" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { contentCalls, dnsCalls };
}

test("active verified profile runs through /dcp/query with standard rows, planner filters and receipt", async () => {
  const canonicalUrl = "https://data.example.test/rows.csv";
  const profile = makeActiveProfile({
    assetKey: "srcA:ds1:a1",
    datasetKey: "srcA:ds1",
    canonicalUrl,
    title: "Verified rows",
    publisher: "Verified Publisher",
  });
  const { env } = makeAssets(fixtureFiles([profile]));
  const { contentCalls } = mockDataSource(canonicalUrl, "label,value\nalpha,2\nbeta,10\ngamma,1\n");
  const id = verifiedDatasetId(profile.assetKey);

  const first = await post(
    "/dcp/query",
    {
      view: `${id}#rows`,
      select: ["label", "value"],
      filter: { value: { gte: 2 } },
      order: ["-value"],
      limit: 1,
    },
    env
  );
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.deepEqual(body.columns, [
    { name: "label", type: "string" },
    { name: "value", type: "number" },
  ]);
  assert.deepEqual(body.rows, [["beta", 10]]);
  assert.equal(body.rowCount, 1);
  assert.ok(body.next);
  assert.equal(body.receipt.dataset, id);
  assert.equal(body.receipt.publisher, "Verified Publisher");
  assert.equal(body.receipt.licence.id, "CC-BY-4.0");
  assert.deepEqual(body.receipt.sources, [canonicalUrl]);
  assert.equal(typeof body.receipt.fetchedAt, "string");
  assert.ok(body.receipt.canonical.includes("/dcp/q/"));
  assert.equal(contentCalls.length, 1);

  const second = await post(
    "/dcp/query",
    {
      view: `${id}#rows`,
      select: ["label", "value"],
      filter: { value: { gte: 2 } },
      order: ["-value"],
      limit: 1,
      cursor: body.next,
    },
    env
  );
  assert.equal(second.status, 200);
  const body2 = await second.json();
  assert.deepEqual(body2.rows, [["alpha", 2]]);
  assert.equal(body2.next, null);
});

test("active verified profile runs through /dcp/sql and replays via canonical token", async () => {
  const canonicalUrl = "https://data.example.test/sql.csv";
  const profile = makeActiveProfile({
    assetKey: "srcA:ds1:sql",
    datasetKey: "srcA:ds1",
    canonicalUrl,
  });
  const { env } = makeAssets(fixtureFiles([profile]));
  mockDataSource(canonicalUrl, "label,value\nalpha,2\nbeta,10\ngamma,1\n");
  const id = verifiedDatasetId(profile.assetKey);

  const res = await post(
    "/dcp/sql",
    {
      sql: `SELECT label, value FROM ${id}#rows WHERE value >= 2 ORDER BY value DESC LIMIT 5`,
    },
    env
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.rows, [
    ["beta", 10],
    ["alpha", 2],
  ]);
  assert.equal(body.receipt.dataset, id);
  assert.equal(body.query.view, `${id}#rows`);

  const replay = await get(new URL(body.receipt.canonical).pathname, env);
  assert.equal(replay.status, 200);
  const replayed = await replay.json();
  assert.deepEqual(replayed.rows, [
    ["beta", 10],
    ["alpha", 2],
  ]);
});

test("pending, quarantined, expired, unreviewed and unknown verified profiles fail with zero outbound fetch", async () => {
  const profiles = [
    makePendingProfile({ assetKey: "srcB:ds:pending", datasetKey: "srcB:ds" }),
    makeActiveProfile({
      assetKey: "srcA:ds:quarantined",
      datasetKey: "srcA:ds",
      status: "quarantined",
      quarantineReason: "schema drift",
      quarantinedAt: "2026-01-02T00:00:00.000Z",
    }),
    makeActiveProfile({
      assetKey: "srcA:ds:expired",
      datasetKey: "srcA:ds",
      checkedAt: "1999-01-01T00:00:00.000Z",
      expiresAt: "2000-01-01T00:00:00.000Z",
    }),
    makeActiveProfile({
      assetKey: "srcA:ds:unreviewed",
      datasetKey: "srcA:ds",
      origin: { url: "https://data.example.test", reviewed: false },
    }),
  ];
  const { env } = makeAssets(fixtureFiles(profiles));
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("outbound fetch must not happen for ineligible verified profiles");
  };

  const cases = [
    { assetKey: "srcB:ds:pending", status: 403, reason: "pending" },
    { assetKey: "srcA:ds:quarantined", status: 403, reason: "quarantined" },
    { assetKey: "srcA:ds:expired", status: 403, reason: "expired" },
    { assetKey: "srcA:ds:unreviewed", status: 403, reason: "unreviewed-origin" },
    {
      assetKey: "srcA:ds:not-in-shards",
      status: 404,
      code: "dataset-not-found",
    },
  ];

  for (const testCase of cases) {
    const id = verifiedDatasetId(testCase.assetKey);
    const res = await post("/dcp/query", { view: `${id}#rows`, limit: 1 }, env);
    assert.equal(res.status, testCase.status, `query ${testCase.assetKey}`);
    const body = await res.json();
    if (testCase.code) {
      assert.equal(body.code, testCase.code, `query ${testCase.assetKey}`);
    } else {
      assert.equal(body.code, "asset-not-eligible", `query ${testCase.assetKey}`);
      assert.equal(body.reason, testCase.reason, `query ${testCase.assetKey}`);
      assert.match(body.detail, /cannot be queried/);
    }

    const sqlRes = await post(
      "/dcp/sql",
      { sql: `SELECT * FROM ${id}#rows LIMIT 1` },
      env
    );
    assert.equal(sqlRes.status, testCase.status, `sql ${testCase.assetKey}`);
  }

  // The detail/schema metadata routes for non-active profiles also fail without fetching.
  const expiredId = verifiedDatasetId("srcA:ds:expired");
  const detail = await get(`/dcp/datasets/${encodeURIComponent(expiredId)}`, env);
  assert.equal(detail.status, 403);
  assert.equal((await detail.json()).reason, "expired");

  assert.equal(fetchCalls, 0);
});

// ---------------------------------------------------------------------------
// Existing routes stay intact
// ---------------------------------------------------------------------------

test("existing catalog, search, discovery and query routes are unchanged", async () => {
  const listRes = await get("/dcp/datasets", {});
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.count, 13);
  assert.equal(list.datasets.length, 13);

  const search = await (await get("/dcp/search?q=population", {})).json();
  assert.ok(search.count >= 2);

  const discovery = await (await get("/dcp", {})).json();
  assert.equal(discovery.name, "open-data-dcp");
  assert.ok(discovery.endpoints.includes("/dcp/assets"));
  assert.ok(discovery.endpoints.includes("/dcp/assets/manifest"));
  assert.ok(discovery.endpoints.includes("/dcp/assets/{encodedKey}"));

  const desc = await get(`/dcp/datasets/${encodeURIComponent("worldbank:NY.GDP.PCAP.CD")}`, {});
  assert.equal(desc.status, 200);
  assert.equal((await desc.json())["dct:identifier"], "worldbank:NY.GDP.PCAP.CD");

  const bulk = await get(`/dcp/datasets/${encodeURIComponent("naturalearth:countries-110m")}/bulk`, {});
  assert.equal(bulk.status, 200);
  assert.equal((await bulk.json()).files[0].mediaType, "application/zip");

  const excluded = await post("/dcp/query", { view: "gadm:gadm41#any", limit: 1 }, {});
  assert.equal(excluded.status, 403);
  assert.equal((await excluded.json()).code, "licence-denied");

  assert.equal(DATASETS.length, 13);
});
