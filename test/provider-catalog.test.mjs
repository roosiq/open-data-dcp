import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { liveSearch } from "../src/questions/live-search.js";

const ORIGIN = "https://demo.example.test";
const realFetch = globalThis.fetch;

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, headers: init.headers || {} });
    return handler(url, init);
  };
  return calls;
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const HF_ITEMS = [
  {
    id: "org/open-dataset",
    author: "org",
    cardData: { pretty_name: "Open Dataset", license: "cc-by-4.0" },
    tags: ["license:cc-by-4.0"],
    gated: false,
    private: false,
    downloads: 1200,
    likes: 42,
    lastModified: "2026-12-01T00:00:00.000Z",
  },
  {
    id: "org/private-dataset",
    author: "org",
    cardData: { pretty_name: "Private Dataset" },
    gated: false,
    private: true,
    downloads: 999,
    likes: 9,
    lastModified: "2026-12-02T00:00:00.000Z",
  },
];

const KAGGLE_ITEMS = [
  {
    ref: "owner/open-data", title: "Open Kaggle Dataset", ownerName: "Owner",
    licenseName: "CC0: Public Domain", lastUpdated: "2026-12-03T00:00:00.000Z",
    downloadCount: 5000, voteCount: 120, totalBytes: 2048, isPrivate: false,
    url: "https://www.kaggle.com/datasets/owner/open-data",
  },
  {
    ref: "owner/private-data", title: "Private Kaggle Dataset", ownerName: "Owner",
    licenseName: "Unknown", lastUpdated: "2026-12-04T00:00:00.000Z",
    downloadCount: 10, voteCount: 1, totalBytes: 1024, isPrivate: true,
    url: "https://www.kaggle.com/datasets/owner/private-data",
  },
];

test("Hugging Face catalog query sends server token only upstream and excludes private rows", async () => {
  const calls = mockFetch((url) => {
    if (url.startsWith("https://huggingface.co/api/datasets?")) return json(HF_ITEMS);
    throw new Error(`unexpected ${url}`);
  });
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "huggingface:catalog#datasets",
        filter: { title: { contains: "open" } },
        limit: 5,
      }),
    }),
    { HF_TOKEN: "hf_secret_server_token" },
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0][0], "org/open-dataset");
  assert.equal(body.rows[0][2], "org");
  assert.equal(body.rows[0][3], "cc-by-4.0");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, "Bearer hf_secret_server_token");
  assert.ok(new URL(calls[0].url).searchParams.get("search").includes("open"));
  assert.equal(JSON.stringify(body).includes("hf_secret_server_token"), false);
});

test("Hugging Face files view lists repository entries and validates dataset id", async () => {
  mockFetch((url) => {
    if (url === "https://huggingface.co/api/datasets/org/open-dataset/tree/main") {
      return json([{ type: "file", path: "data/train.csv", size: 123, oid: "abc" }]);
    }
    throw new Error(`unexpected ${url}`);
  });
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "huggingface:catalog#files",
        filter: { dataset: { eq: "org/open-dataset" } },
        limit: 5,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rows[0][1], "data/train.csv");
  assert.equal(body.rows[0][2], "file");
  assert.equal(body.rows[0][3], 123);

  const bad = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "huggingface:catalog#files", filter: { dataset: { eq: "../bad" } } }),
    }),
    {},
    {}
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "invalid-query");
});

test("Kaggle catalog query uses bearer auth, maps rows and excludes private rows", async () => {
  const calls = mockFetch((url) => {
    if (url.startsWith("https://www.kaggle.com/api/v1/datasets/list?")) return json(KAGGLE_ITEMS);
    throw new Error(`unexpected ${url}`);
  });
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "kaggle:catalog#datasets",
        filter: { title: { contains: "open" } },
        limit: 5,
      }),
    }),
    { KAGGLE_API_TOKEN: "KGAT_secret_token" },
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0][0], "owner/open-data");
  assert.equal(body.rows[0][3], "CC0: Public Domain");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, "Bearer KGAT_secret_token");
  assert.ok(new URL(calls[0].url).searchParams.get("search").includes("open"));
  assert.equal(JSON.stringify(body).includes("KGAT_secret_token"), false);
});

test("Kaggle files view lists dataset files", async () => {
  mockFetch((url) => {
    if (url === "https://www.kaggle.com/api/v1/datasets/list/owner/open-data") {
      return json({
        datasetFiles: [
          { name: "table.csv", description: "main table", fileType: "", totalBytes: 2048, creationDate: "2026-01-01T00:00:00.000Z" },
        ],
      });
    }
    throw new Error(`unexpected ${url}`);
  });
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "kaggle:catalog#files",
        filter: { dataset: { eq: "owner/open-data" } },
        limit: 5,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rows[0][1], "table.csv");
  assert.equal(body.rows[0][2], "main table");
});

test("provider catalogs join live node search when opted in, with server auth headers", async () => {
  const calls = mockFetch((url, init = {}) => {
    if (url.startsWith("https://huggingface.co/api/datasets?")) return json(HF_ITEMS);
    if (url.startsWith("https://www.kaggle.com/api/v1/datasets/list?")) return json(KAGGLE_ITEMS);
    throw new Error(`unexpected ${url}`);
  });
  const result = await liveSearch({
    query: "population",
    conceptIds: ["measure:population"],
    filters: { sources: ["huggingface", "kaggle"] },
    providerSearch: true,
    env: { HF_TOKEN: "hf_live_token", KAGGLE_API_TOKEN: "KGAT_live_token" },
  });
  assert.equal(result.records.length, 2);
  assert.deepEqual(result.records.map((r) => r.source).sort(), ["huggingface", "kaggle"]);
  const hfCall = calls.find((c) => c.url.startsWith("https://huggingface.co/"));
  const kaggleCall = calls.find((c) => c.url.startsWith("https://www.kaggle.com/"));
  assert.equal(hfCall.headers.authorization, "Bearer hf_live_token");
  assert.equal(kaggleCall.headers.authorization, "Bearer KGAT_live_token");
  assert.equal(JSON.stringify(result).includes("hf_live_token"), false);
  assert.equal(JSON.stringify(result).includes("KGAT_live_token"), false);
  const hfRecord = result.records.find((r) => r.key === "huggingface:org/open-dataset");
  assert.ok(hfRecord);
  assert.equal(hfRecord.licenceClaim.normalizedId, "CC-BY-4.0");
});

test("auth status route reports configured providers without leaking credentials", async () => {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/auth`, { method: "GET" }),
    { HF_TOKEN: "hf_super_secret", KAGGLE_API_TOKEN: "KGAT_super_secret" },
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.providers.length, 2);
  assert.ok(body.providers.every((p) => p.configured));
  assert.equal(JSON.stringify(body).includes("hf_super_secret"), false);
  assert.equal(JSON.stringify(body).includes("KGAT_super_secret"), false);

  const one = await worker.fetch(new Request(`${ORIGIN}/dcp/auth/huggingface`), {}, {});
  assert.equal(one.status, 200);
  assert.equal((await one.json()).provider, "huggingface");

  const missing = await worker.fetch(new Request(`${ORIGIN}/dcp/auth/nope`), {}, {});
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "provider-not-found");
});
