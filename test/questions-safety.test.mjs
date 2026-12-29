import test from "node:test";
import assert from "node:assert/strict";

import { Problem, b64urlEncode, stableStringify } from "../src/lib.js";
import {
  safeFetch,
  isPublicAddress,
  validateFetchUrl,
  ALLOWED_CONTENT_TYPES,
} from "../src/safe-fetch.js";
import {
  cachedTable,
  resourceCacheKey,
  effectiveTtlSeconds,
  parseCacheControl,
  CACHE_VERSIONS,
} from "../src/resource-cache.js";
import { normalizeLicence, requireOpen, licenceTerms } from "../src/questions/licence.js";
import {
  tableFromCsv,
  tableFromJson,
  openTable,
  checkUrl,
  resourceCacheKey as openResourceCacheKey,
} from "../src/open.js";

class FakeCache {
  constructor() {
    this.store = new Map();
    this.lastRequest = null;
  }
  async match(req) {
    const key = typeof req === "string" ? req : req.url;
    const entry = this.store.get(key);
    if (!entry) return undefined;
    return new Response(entry.body, { status: entry.status, headers: entry.headers });
  }
  async put(req, res) {
    const key = typeof req === "string" ? req : req.url;
    this.lastRequest = key;
    const body = await res.text();
    this.store.set(key, {
      body,
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
    });
  }
  putRaw(key, obj, headers = { "content-type": "application/json" }) {
    this.store.set(key, { body: JSON.stringify(obj), status: 200, headers });
  }
}

function sampleTable(overrides = {}) {
  return {
    source: {
      url: "https://data.example.gov/readings.csv",
      requested: "https://data.example.gov/readings.csv",
      contentType: "text/csv",
      bytes: 12,
    },
    columns: [{ name: "a", type: "number" }],
    rows: [[1], [2]],
    dataRows: 2,
    truncated: false,
    truncationReasons: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    lateJsonKeys: [],
    keysDiscoveredAfterData: false,
    coercion: { ruleVersion: "open-legacy-1", appliedRows: 2, rejectedRows: 0, markers: {}, lossy: false },
    complete: true,
    retrievedAt: "2026-01-02T03:04:05.000Z",
    parserVersion: "open-parser-2",
    cacheControl: "public, max-age=300",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// safeFetch: registered origins, literal/DNS checks, redirects, caps
// ---------------------------------------------------------------------------

test("safeFetch: requires explicit registered https origins and refuses unsafe/unregistered URLs before fetch", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response("a,b\n1,2\n", { status: 200, headers: { "content-type": "text/csv" } });
  };
  const resolve = async () => ["93.184.216.34"];
  const url = "https://data.example.gov/readings.csv";

  await assert.rejects(
    () => safeFetch(url, { fetchImpl, resolve }),
    (e) => e instanceof Problem && e.code === "unregistered-origin"
  );
  await assert.rejects(
    () => safeFetch(url, { origins: [], fetchImpl, resolve }),
    (e) => e instanceof Problem && e.code === "unregistered-origin"
  );
  await assert.rejects(
    () => safeFetch(url, { origins: ["http://data.example.gov"], fetchImpl, resolve }),
    (e) => e instanceof Problem && e.code === "unregistered-origin"
  );
  await assert.rejects(
    () => safeFetch("https://evil.example/readings.csv", {
      origins: ["https://data.example.gov"],
      fetchImpl,
      resolve,
    }),
    (e) => e instanceof Problem && e.code === "unregistered-origin"
  );
  await assert.rejects(
    () => safeFetch("http://data.example.gov/readings.csv", {
      origins: ["https://data.example.gov"],
      fetchImpl,
      resolve,
    }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  await assert.rejects(
    () => safeFetch("https://user:pass@data.example.gov/readings.csv", {
      origins: ["https://data.example.gov"],
      fetchImpl,
      resolve,
    }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  await assert.rejects(
    () => safeFetch("https://data.example.gov:8443/readings.csv", {
      origins: ["https://data.example.gov"],
      fetchImpl,
      resolve,
    }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  await assert.rejects(
    () => safeFetch("https://127.0.0.1/readings.csv", {
      origins: ["https://data.example.gov"],
      fetchImpl,
      resolve,
    }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  await assert.rejects(
    () => safeFetch("https://localhost/readings.csv", {
      origins: ["https://data.example.gov"],
      fetchImpl,
      resolve,
    }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  // Literal public IPs are still refused: only exact registered hostnames.
  assert.throws(
    () => validateFetchUrl("https://93.184.216.34/readings.csv", ["https://93.184.216.34"]),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  assert.equal(calls, 0);

  const res = await safeFetch(url, {
    origins: ["https://data.example.gov"],
    fetchImpl,
    resolve,
  });
  assert.equal(res.status, 200);
  assert.equal(res.url, url);
  assert.equal(await res.text(), "a,b\n1,2\n");
  assert.equal(calls, 1);
  assert.deepEqual(res.safeFetchEvidence, {
    literalChecked: true,
    dnsResolvedFailClosed: true,
    redirectsChecked: [],
    registeredOrigin: "https://data.example.gov",
    dnsNotPreflightAlone: true,
  });
});

test("safeFetch: DNS resolution fails closed for private, mixed, failed or empty answers", async () => {
  const origins = ["https://data.example.gov"];
  const url = "https://data.example.gov/readings.csv";
  const cases = [
    async () => ["10.0.0.5"],
    async () => ["127.0.0.1"],
    async () => ["169.254.169.254"],
    async () => ["192.168.1.2"],
    async () => ["::1"],
    async () => ["fe80::1"],
    async () => ["fd00::1"],
    async () => ["::ffff:127.0.0.1"],
    async () => ["93.184.216.34", "10.1.2.3"],
    async () => [],
    async () => {
      throw new Error("dns down");
    },
    async () => ({ Answer: [{ type: 1, data: "10.1.2.3" }] }),
  ];
  for (const resolve of cases) {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response("a,b\n1,2\n", { headers: { "content-type": "text/csv" } });
    };
    await assert.rejects(
      () => safeFetch(url, { origins, fetchImpl, resolve }),
      (e) => e instanceof Problem && e.code === "blocked-url",
      `expected refusal for ${resolve.toString()}`
    );
    assert.equal(calls, 0);
  }

  assert.equal(isPublicAddress("93.184.216.34"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  assert.equal(isPublicAddress("10.0.0.5"), false);
  assert.equal(isPublicAddress("::ffff:10.0.0.5"), false);

  let called = false;
  const ok = await safeFetch(url, {
    origins,
    resolve: async () => ["2606:4700:4700::1111"],
    fetchImpl: async () => {
      called = true;
      return new Response("a,b\n1,2\n", { headers: { "content-type": "text/csv" } });
    },
  });
  assert.equal(called, true);
  assert.equal(ok.status, 200);
  await ok.text();
});

test("safeFetch: manual redirects are revalidated, max 5, and credentials are never forwarded", async () => {
  const origins = ["https://data.example.gov", "https://data2.example.gov"];
  const resolve = async () => ["93.184.216.34"];

  let privateCalls = 0;
  await assert.rejects(
    () =>
      safeFetch("https://data.example.gov/start.csv", {
        origins,
        resolve,
        fetchImpl: async (url) => {
          privateCalls++;
          if (url === "https://data.example.gov/start.csv") {
            return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" } });
          }
          throw new Error("must not fetch private redirect target");
        },
      }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );
  assert.equal(privateCalls, 1);

  await assert.rejects(
    () =>
      safeFetch("https://data.example.gov/start.csv", {
        origins,
        resolve,
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { location: "https://evil.example/readings.csv" } }),
      }),
    (e) => e instanceof Problem && e.code === "unregistered-origin"
  );

  await assert.rejects(
    () =>
      safeFetch("https://data.example.gov/start.csv", {
        origins,
        resolve,
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { location: "http://data.example.gov/readings.csv" } }),
      }),
    (e) => e instanceof Problem && e.code === "blocked-url"
  );

  const seen = [];
  const res = await safeFetch("https://data.example.gov/start.csv", {
    origins,
    resolve,
    headers: {
      authorization: "Bearer secret",
      cookie: "sid=1",
      "x-api-key": "k",
      accept: "text/csv",
    },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers) });
      if (url === "https://data.example.gov/start.csv") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://data2.example.gov/final.csv", "set-cookie": "sid=evil" },
        });
      }
      return new Response("a,b\n1,2\n", { status: 200, headers: { "content-type": "text/csv" } });
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.url, "https://data2.example.gov/final.csv");
  assert.deepEqual(res.safeFetchEvidence.redirectsChecked, ["https://data2.example.gov/final.csv"]);
  assert.equal(await res.text(), "a,b\n1,2\n");
  assert.equal(seen.length, 2);
  for (const call of seen) {
    assert.equal(call.headers.get("authorization"), null);
    assert.equal(call.headers.get("cookie"), null);
    assert.equal(call.headers.get("x-api-key"), null);
    assert.equal(call.headers.get("accept"), "text/csv");
  }

  let redirectFetches = 0;
  await assert.rejects(
    () =>
      safeFetch("https://data.example.gov/r0", {
        origins,
        resolve,
        fetchImpl: async () => {
          redirectFetches++;
          return new Response(null, {
            status: 302,
            headers: { location: `https://data.example.gov/r${redirectFetches}` },
          });
        },
      }),
    (e) => e instanceof Problem && e.code === "too-many-redirects"
  );
  assert.equal(redirectFetches, 6);
});

test("safeFetch: content-type allowlist, streaming/content-length byte caps and timeout", async () => {
  const origins = ["https://data.example.gov"];
  const resolve = async () => ["93.184.216.34"];
  const url = "https://data.example.gov/readings.csv";

  for (const contentType of ["text/html", "image/jpeg", "application/octet-stream", ""]) {
    await assert.rejects(
      () =>
        safeFetch(url, {
          origins,
          resolve,
          fetchImpl: async () =>
            new Response(contentType === "" ? new Uint8Array([97, 98]) : "a,b\n1,2\n", {
              status: 200,
              headers: contentType ? { "content-type": contentType } : {},
            }),
        }),
      (e) => e instanceof Problem && e.code === "unsupported-resource"
    );
  }

  for (const contentType of [
    "text/csv; charset=utf-8",
    "text/tab-separated-values",
    "application/json",
    "application/geo+json",
    "application/ld+json",
  ]) {
    const res = await safeFetch(url, {
      origins,
      resolve,
      fetchImpl: async () => new Response("a,b\n1,2\n", { headers: { "content-type": contentType } }),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "a,b\n1,2\n");
  }
  assert.ok(ALLOWED_CONTENT_TYPES.includes("text/csv"));

  await assert.rejects(
    () =>
      safeFetch(url, {
        origins,
        resolve,
        fetchImpl: async () =>
          new Response("x", {
            headers: { "content-type": "text/csv", "content-length": String(99 * 1024 * 1024) },
          }),
      }),
    (e) => e instanceof Problem && e.code === "too-large"
  );

  const streamed = await safeFetch(url, {
    origins,
    resolve,
    maxBytes: 4,
    fetchImpl: async () => new Response("123456", { headers: { "content-type": "text/csv" } }),
  });
  await assert.rejects(() => streamed.text(), (e) => e.code === "too-large");

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      safeFetch(url, {
        origins,
        resolve,
        timeoutMs: 30,
        fetchImpl: () => new Promise(() => {}),
      }),
    (e) => e instanceof Problem && e.code === "upstream-unavailable" && e.extra?.reason === "timeout"
  );
  assert.ok(Date.now() - startedAt < 1000);
});

// ---------------------------------------------------------------------------
// resource cache: versioned envelope, truncation and timestamp preservation
// ---------------------------------------------------------------------------

test("resource cache: cold miss -> hit preserves truncated, completeness fields and original retrievedAt", async () => {
  const cache = new FakeCache();
  const origin = "https://demo.example.test";
  const url = "https://data.example.gov/readings.csv";
  let loads = 0;

  const first = await cachedTable(
    url,
    () => {
      loads++;
      return sampleTable({
        rows: [[1]],
        dataRows: 1,
        truncated: true,
        truncationReasons: ["row-cap"],
        complete: false,
        coercion: { ruleVersion: "open-legacy-1", appliedRows: 1, rejectedRows: 0, markers: {}, lossy: false },
        retrievedAt: "2026-01-02T03:04:05.000Z",
        cacheControl: "public, max-age=300",
      });
    },
    { origin, cache }
  );
  assert.equal(loads, 1);
  assert.equal(first.cache, "miss");
  assert.equal(first.truncated, true);
  assert.deepEqual(first.truncationReasons, ["row-cap"]);
  assert.equal(first.complete, false);
  assert.equal(first.retrievedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(first.ttlSeconds, 300);
  assert.equal(cache.store.size, 1);

  const key = cache.lastRequest;
  assert.equal(key, resourceCacheKey(origin, url, { cacheKind: "legacy-open" }));
  assert.equal(key, openResourceCacheKey(origin, url));
  const oldV2Key = `${origin}/dcp/open/c/${b64urlEncode(stableStringify({ v: 2, u: url }))}`;
  assert.notEqual(key, oldV2Key);

  const entry = cache.store.get(key);
  assert.equal(entry.headers["cache-control"], "public, max-age=300");
  assert.match(entry.headers["content-type"], /application\/json/);
  const envelope = JSON.parse(entry.body);
  assert.equal(envelope.cacheKind, "legacy-open");
  assert.equal(envelope.cacheVersion, "4");
  assert.notEqual(key, resourceCacheKey(origin, url, { cacheKind: "legacy-open", cacheVersion: "3" }));
  assert.equal(envelope.parserVersion, CACHE_VERSIONS.parserVersion);
  assert.equal(envelope.truncated, true);
  assert.equal(envelope.complete, false);
  assert.deepEqual(envelope.truncationReasons, ["row-cap"]);
  assert.equal(envelope.retrievedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(envelope.ttlSeconds, 300);
  assert.equal(envelope.columnsDropped, 0);
  assert.equal(envelope.arrayCapHits, 0);
  assert.deepEqual(envelope.lateJsonKeys, []);
  assert.equal(envelope.keysDiscoveredAfterData, false);
  assert.equal(typeof envelope.coercion, "object");

  let secondLoads = 0;
  const second = await cachedTable(
    url,
    () => {
      secondLoads++;
      throw new Error("cache hit must not call load");
    },
    { origin, cache }
  );
  assert.equal(secondLoads, 0);
  assert.equal(loads, 1);
  assert.equal(second.cache, "hit");
  assert.equal(second.truncated, true);
  assert.deepEqual(second.truncationReasons, ["row-cap"]);
  assert.equal(second.complete, false);
  assert.equal(second.retrievedAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(second.rows, [[1]]);
});

test("resource cache: keys are versioned by kind/version and never include question text", () => {
  const origin = "https://demo.example.test";
  const url = "https://data.example.gov/readings.csv";
  const base = resourceCacheKey(origin, url, { cacheKind: "legacy-open" });
  const oldVersion = resourceCacheKey(origin, url, { cacheKind: "legacy-open", cacheVersion: "2" });
  const semantic = resourceCacheKey(origin, url, { cacheKind: "question-semantic" });
  const withQuestion = resourceCacheKey(origin, url, {
    cacheKind: "legacy-open",
    question: "secret question text",
    q: "secret search",
    thread: "secret-thread",
  });
  assert.notEqual(base, oldVersion);
  assert.notEqual(base, semantic);
  assert.equal(base, withQuestion);
  assert.ok(!base.includes("secret"));
  assert.ok(!base.includes("question"));
});

test("resource cache: missing completeness fields and version mismatch are misses, never complete hits", async () => {
  const origin = "https://demo.example.test";
  const url = "https://data.example.gov/readings.csv";
  const key = resourceCacheKey(origin, url, { cacheKind: "legacy-open" });

  const legacyEnvelope = {
    cacheKind: "legacy-open",
    cacheVersion: "2",
    parserVersion: "open-parser-2",
    policyVersion: "1",
    validationVersion: "1",
    url,
    retrievedAt: "2025-01-01T00:00:00.000Z",
    source: { url },
    columns: [],
    rows: [],
    truncated: false,
  };
  const cacheA = new FakeCache();
  cacheA.putRaw(key, legacyEnvelope);
  let loadsA = 0;
  const outA = await cachedTable(url, () => {
    loadsA++;
    return sampleTable();
  }, { origin, cache: cacheA });
  assert.equal(loadsA, 1);
  assert.equal(outA.cache, "miss");

  const missingFields = {
    cacheKind: "legacy-open",
    cacheVersion: CACHE_VERSIONS.cacheVersion,
    parserVersion: CACHE_VERSIONS.parserVersion,
    policyVersion: CACHE_VERSIONS.policyVersion,
    validationVersion: CACHE_VERSIONS.validationVersion,
    url,
    retrievedAt: "2025-01-01T00:00:00.000Z",
    source: { url },
    columns: [],
    rows: [],
    truncationReasons: [],
  };
  const cacheB = new FakeCache();
  cacheB.putRaw(resourceCacheKey(origin, url, { cacheKind: "legacy-open" }), missingFields);
  let loadsB = 0;
  const outB = await cachedTable(url, () => {
    loadsB++;
    return sampleTable();
  }, { origin, cache: cacheB });
  assert.equal(loadsB, 1);
  assert.equal(outB.cache, "miss");
});

test("resource cache: TTL is bounded by upstream Cache-Control; no-store/private and errors are not cached; replay bypasses cache", async () => {
  const origin = "https://demo.example.test";
  const url = "https://data.example.gov/readings.csv";

  for (const cacheControl of ["no-store", "private, max-age=300"]) {
    const cache = new FakeCache();
    const out = await cachedTable(url, () => sampleTable({ cacheControl }), { origin, cache });
    assert.equal(out.cache, "miss");
    assert.equal(out.ttlSeconds, 0);
    assert.equal(cache.store.size, 0);
  }

  {
    const cache = new FakeCache();
    const out = await cachedTable(url, () => sampleTable({ cacheControl: "public, max-age=99999" }), { origin, cache });
    assert.equal(out.ttlSeconds, 3600);
    assert.equal(cache.store.get(cache.lastRequest).headers["cache-control"], "public, max-age=3600");
  }
  {
    const cache = new FakeCache();
    const out = await cachedTable(url, () => sampleTable({ cacheControl: "public, max-age=120" }), {
      origin,
      cache,
      ttlSeconds: 60,
    });
    assert.equal(out.ttlSeconds, 60);
  }
  {
    const cache = new FakeCache();
    const out = await cachedTable(url, () => sampleTable({ cacheControl: "private, max-age=0" }), { origin, cache });
    assert.equal(out.ttlSeconds, 0);
    assert.equal(cache.store.size, 0);
  }
  assert.deepEqual(parseCacheControl("public, max-age=120"), { public: true, "max-age": "120" });
  assert.equal(effectiveTtlSeconds({ cacheControl: "no-store" }, { ttlSeconds: 3600 }), 0);
  assert.equal(effectiveTtlSeconds({ cacheControl: "public, max-age=10" }, { ttlSeconds: 3600 }), 10);

  {
    const cache = new FakeCache();
    let calls = 0;
    await assert.rejects(
      () =>
        cachedTable(
          url,
          () => {
            calls++;
            throw new Problem(502, "upstream-unavailable", "Resource unavailable", "boom");
          },
          { origin, cache }
        ),
      (e) => e instanceof Problem && e.code === "upstream-unavailable"
    );
    assert.equal(cache.store.size, 0);
    const ok = await cachedTable(
      url,
      () => {
        calls++;
        return sampleTable();
      },
      { origin, cache }
    );
    assert.equal(ok.cache, "miss");
    assert.equal(calls, 2);
  }

  {
    const cache = new FakeCache();
    const first = await cachedTable(
      url,
      () => sampleTable({ retrievedAt: "2026-01-01T00:00:00.000Z", cacheControl: "public, max-age=300" }),
      { origin, cache }
    );
    assert.equal(first.cache, "miss");
    assert.equal(cache.store.size, 1);
    let replayLoads = 0;
    const replay = await cachedTable(
      url,
      () => {
        replayLoads++;
        return sampleTable({ retrievedAt: "2026-06-01T00:00:00.000Z", cacheControl: "public, max-age=300" });
      },
      { origin, cache, replay: true }
    );
    assert.equal(replayLoads, 1);
    assert.equal(replay.cache, "miss");
    assert.equal(replay.retrievedAt, "2026-06-01T00:00:00.000Z");
    assert.equal(cache.store.size, 1);
    const hit = await cachedTable(url, () => {
      throw new Error("hit expected");
    }, { origin, cache });
    assert.equal(hit.cache, "hit");
    assert.equal(hit.retrievedAt, "2026-01-01T00:00:00.000Z");
  }
});

// ---------------------------------------------------------------------------
// Licence preflight
// ---------------------------------------------------------------------------

test("licence preflight: confirmed provincial OGL_NOVA_SCOTIA / ns-oglns and Eurostat CC BY 4.0 pass with evidence", () => {
  const ns = normalizeLicence("OGL_NOVA_SCOTIA");
  assert.equal(ns.status, "confirmed-open");
  assert.equal(ns.normalizedId, "ns-oglns");
  assert.equal(ns.commercial, true);
  assert.equal(ns.shareAlike, false);
  assert.equal(ns.url, "https://support.novascotia.ca/services/open-data-portal-licence");
  assert.equal(ns.evidenceUrl, "https://support.novascotia.ca/services/open-data-portal-licence");
  assert.match(ns.credit, /Open Government Licence – Nova Scotia/);

  const nsObj = normalizeLicence({
    rawId: "ns-oglns",
    rawLabel: "Open Government Licence – Nova Scotia",
    rawLanguage: "en",
    level: "distribution",
    url: "https://support.novascotia.ca/services/open-data-portal-licence",
  });
  assert.equal(nsObj.status, "confirmed-open");
  assert.equal(nsObj.normalizedId, "ns-oglns");
  assert.equal(nsObj.rawLabel, "Open Government Licence – Nova Scotia");
  assert.equal(nsObj.rawLanguage, "en");
  assert.deepEqual(requireOpen(nsObj), nsObj);

  const eu = normalizeLicence({
    rawId: "CC-BY-4.0",
    rawLabel: "CC BY 4.0",
    publisher: "Eurostat",
    level: "distribution",
  });
  assert.equal(eu.status, "confirmed-open");
  assert.equal(eu.normalizedId, "CC-BY-4.0");
  assert.equal(eu.commercial, true);
  assert.equal(eu.shareAlike, false);
  assert.match(eu.evidenceUrl, /^https:\/\//);
  assert.match(eu.credit, /Eurostat/);
  assert.deepEqual(requireOpen(eu), eu);

  const byUrl = normalizeLicence("https://support.novascotia.ca/services/open-data-portal-licence");
  assert.equal(byUrl.status, "confirmed-open");
  assert.equal(byUrl.normalizedId, "ns-oglns");

  // Raw label in another language is preserved and may be matched by URL, never guessed.
  const french = normalizeLicence({
    rawId: "",
    rawLabel: "Licence du gouvernement ouvert – Nouvelle-Écosse",
    rawLanguage: "fr",
    url: "https://support.novascotia.ca/services/open-data-portal-licence",
    level: "distribution",
  });
  assert.equal(french.status, "confirmed-open");
  assert.equal(french.rawLanguage, "fr");
  assert.equal(french.rawLabel, "Licence du gouvernement ouvert – Nouvelle-Écosse");
  const labelOnly = normalizeLicence({
    rawLabel: "Licence du gouvernement ouvert – Nouvelle-Écosse",
    rawLanguage: "fr",
  });
  assert.equal(labelOnly.status, "unknown");
});

test("licence preflight: unknown CHHS terms, catalog-only claims and GADM are refused before fetch; share-alike disclosed", () => {
  const chhsLabel = "California Health and Human Services Open Data Policy — general terms of use";
  const chhs = normalizeLicence({
    rawId: "",
    rawLabel: chhsLabel,
    rawLanguage: "en",
    url: "https://data.chhs.ca.gov/terms-of-use",
    level: "distribution",
    source: "data.gov",
  });
  assert.equal(chhs.status, "unknown");
  assert.equal(chhs.normalizedId, null);
  assert.equal(chhs.commercial, null);
  assert.equal(chhs.shareAlike, null);
  assert.equal(chhs.rawLabel, chhsLabel);
  assert.equal(chhs.rawLanguage, "en");
  assert.equal(chhs.credit, null);
  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls++;
  };
  assert.throws(
    () => {
      requireOpen(chhs);
    },
    (e) =>
      e instanceof Problem &&
      e.code === "ineligible-licence" &&
      e.status === 403 &&
      e.extra.outcome === "ineligible-licence" &&
      e.extra.reason === "licence-unresolved" &&
      e.extra.licenceStatus === "unknown"
  );
  assert.equal(fetchCalls, 0);
  assert.equal(licenceTerms(chhs).rawLabel, chhsLabel);
  void fakeFetch;

  for (const level of ["record", "source-metadata"]) {
    const catalogOnly = normalizeLicence({
      rawId: "CC-BY-4.0",
      rawLabel: "CC BY 4.0",
      level,
      source: "data.gov",
    });
    assert.equal(catalogOnly.status, "unknown");
    assert.throws(() => requireOpen(catalogOnly), (e) => e instanceof Problem && e.code === "ineligible-licence");
  }
  const canadaCatalog = normalizeLicence({ rawId: "ca-ogl-lgo", level: "record", source: "open.canada.ca" });
  assert.equal(canadaCatalog.status, "unknown");

  const gadm = normalizeLicence({
    rawId: "GADM",
    rawLabel: "GADM License",
    url: "https://gadm.org/license.html",
    level: "distribution",
  });
  assert.equal(gadm.status, "ineligible");
  assert.equal(gadm.normalizedId, "gadm-non-commercial");
  assert.equal(gadm.commercial, false);
  assert.throws(
    () => requireOpen(gadm),
    (e) =>
      e instanceof Problem &&
      e.code === "ineligible-licence" &&
      e.extra.reason === "licence-ineligible" &&
      e.extra.licenceStatus === "ineligible"
  );

  const shareAlike = normalizeLicence("CC-BY-SA-4.0");
  assert.equal(shareAlike.status, "confirmed-open");
  assert.equal(shareAlike.commercial, true);
  assert.equal(shareAlike.shareAlike, true);
  assert.match(shareAlike.evidenceNote, /share-alike/i);
  assert.equal(requireOpen(shareAlike).shareAlike, true);
});

// ---------------------------------------------------------------------------
// Legacy parser metadata / silent data loss / truncation
// ---------------------------------------------------------------------------

test("legacy open parser metadata: CSV caps, ragged rows, row cap and lossless coercion are reported", () => {
  const wideHeader = Array.from({ length: 62 }, (_, i) => `c${i}`).join(",");
  const wideRow = Array.from({ length: 62 }, (_, i) => String(i)).join(",");
  const wide = tableFromCsv(`${wideHeader}\n${wideRow}\n`);
  assert.equal(wide.columns.length, 60);
  assert.equal(wide.columnsDropped, 2);
  assert.equal(wide.truncated, true);
  assert.ok(wide.truncationReasons.includes("column-cap"));
  assert.equal(wide.complete, false);

  const ragged = tableFromCsv("a,b\n1,2,3\n4,5\n");
  assert.equal(ragged.raggedRows, 1);
  assert.equal(ragged.truncated, false);
  assert.equal(ragged.complete, false);
  assert.equal(ragged.rows[0].length, 2);

  const lossless = tableFromCsv("code,big,value\n007,9007199254740993,1\n008,9007199254740995,N/A\n");
  assert.deepEqual(lossless.columns.map((c) => c.type), ["string", "string", "string"]);
  assert.equal(lossless.rows[0][0], "007");
  assert.equal(lossless.rows[0][1], "9007199254740993");
  assert.equal(lossless.rows[1][2], "N/A");
  assert.equal(lossless.coercion.ruleVersion, "open-legacy-1");
  assert.equal(lossless.coercion.lossy, false);
  assert.equal(lossless.coercion.markers["N/A"], 1);
  assert.equal(lossless.complete, true);

  const many = "a\n" + Array.from({ length: 50001 }, (_, i) => String(i)).join("\n") + "\n";
  const capped = tableFromCsv(many);
  assert.equal(capped.rows.length, 50000);
  assert.equal(capped.dataRows, 50000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.truncationReasons.includes("row-cap"));
  assert.equal(capped.complete, false);
});

test("legacy open parser metadata: JSON late keys, ragged arrays and array/object/row caps are detected, not silently dropped", () => {
  const rows = Array.from({ length: 60 }, (_, i) =>
    i < 59 ? { a: i, b: i * 2 } : { a: i, b: i * 2, c: "late" }
  );
  const late = tableFromJson({ data: rows });
  assert.ok(late.columns.some((c) => c.name === "c"));
  assert.equal(late.keysDiscoveredAfterData, true);
  assert.deepEqual(late.lateJsonKeys, ["c"]);
  assert.equal(late.truncated, false);
  assert.equal(late.complete, true);

  const wideBase = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]));
  const wide = tableFromJson({ rows: [wideBase, { ...wideBase, extra: "overflow" }] });
  assert.equal(wide.columns.length, 60);
  assert.equal(wide.columnsDropped, 1);
  assert.ok(wide.truncationReasons.includes("column-cap"));
  assert.ok(wide.lateJsonKeys.includes("extra"));
  assert.equal(wide.complete, false);

  const nested = tableFromJson({ rows: [{ a: 1, b: Array.from({ length: 1001 }, (_, i) => i) }] });
  assert.equal(nested.arrayCapHits, 1);
  assert.equal(nested.truncated, true);
  assert.ok(nested.truncationReasons.includes("array-cap"));
  assert.equal(nested.complete, false);
  assert.equal(nested.rows[0][1].length, 1000);

  const bigObj = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`p${i}`, i]));
  const objTable = tableFromJson({ rows: [bigObj] });
  assert.equal(objTable.columns.length, 60);
  assert.ok(objTable.columnsDropped > 0);
  assert.ok(objTable.truncationReasons.includes("object-key-cap"));
  assert.equal(objTable.complete, false);

  const many = Array.from({ length: 50001 }, (_, i) => ({ a: i }));
  const capped = tableFromJson({ rows: many });
  assert.equal(capped.rows.length, 50000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.truncationReasons.includes("row-cap"));
  assert.equal(capped.complete, false);

  const ragged = tableFromJson([["a", "b"], [1, 2, 3], [4]]);
  assert.equal(ragged.raggedRows, 2);
  assert.equal(ragged.complete, false);
});

test("legacy openTable records original retrievedAt and completeness metadata; cache preserves truncated state and timestamp", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async input => String(input).startsWith("https://cloudflare-dns.com/dns-query?")
      ? Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] })
      : new Response("site,reading\nA,1\nB,2\n", {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "cache-control": "public, max-age=120",
        },
      });
    const table = await openTable("https://data.example.gov/readings.csv");
    assert.match(table.retrievedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(table.truncated, false);
    assert.equal(table.complete, true);
    assert.equal(table.httpStatus, 200);
    assert.equal(table.cacheControl, "public, max-age=120");
    assert.equal(table.parserVersion, "open-parser-2");
    assert.deepEqual(table.truncationReasons, []);
    assert.equal(table.columnsDropped, 0);
    assert.equal(table.arrayCapHits, 0);
    assert.deepEqual(table.lateJsonKeys, []);
    assert.equal(table.keysDiscoveredAfterData, false);
    assert.equal(table.coercion.ruleVersion, "open-legacy-1");
    assert.equal(table.coercion.lossy, false);
    assert.equal(table.rows.length, 2);
    assert.equal(table.dataRows, 2);

    globalThis.fetch = async input => String(input).startsWith("https://cloudflare-dns.com/dns-query?")
      ? Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] })
      : new Response(JSON.stringify({ data: [{ a: 1, b: Array.from({ length: 1001 }, (_, i) => i) }] }), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
      });
    const truncated = await openTable("https://data.example.gov/data.json");
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.truncationReasons.includes("array-cap"));
    assert.equal(truncated.arrayCapHits, 1);
    assert.equal(truncated.complete, false);

    const cache = new FakeCache();
    const first = await cachedTable(
      "https://data.example.gov/data.json",
      () => openTable("https://data.example.gov/data.json"),
      { origin: "https://demo.example.test", cache }
    );
    assert.equal(first.cache, "miss");
    assert.equal(first.truncated, true);
    assert.equal(first.arrayCapHits, 1);
    assert.equal(first.complete, false);
    const originalTime = first.retrievedAt;
    const second = await cachedTable(
      "https://data.example.gov/data.json",
      async () => {
        throw new Error("cache hit should not reload");
      },
      { origin: "https://demo.example.test", cache }
    );
    assert.equal(second.cache, "hit");
    assert.equal(second.truncated, true);
    assert.equal(second.arrayCapHits, 1);
    assert.equal(second.complete, false);
    assert.equal(second.retrievedAt, originalTime);
  } finally {
    globalThis.fetch = realFetch;
  }
});
