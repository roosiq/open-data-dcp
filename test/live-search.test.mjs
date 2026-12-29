import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { liveSearch } from "../src/questions/live-search.js";
import { run as runDataGov } from "../src/adapters/datagov.js";
import { run as runEuropa } from "../src/adapters/europa.js";
import { run as runCanada } from "../src/adapters/canadagov.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_DIR = path.join(ROOT, "test/fixtures/harvest");
const SEVEN_TYPES = ["dimension", "geography", "measure", "period", "population", "rowMeaning", "unit"];

async function loadJson(rel) {
  return JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, rel), "utf8"));
}

const dataGovItems = await loadJson("data-gov.json");
const europaItems = (await loadJson("data-europa.json")).result.results;
const canadaItems = (await loadJson("open-canada.json")).result.results;
const NS_RAW = canadaItems.find((p) => p.id === "d4935570-ff39-d216-3500-c8d1de513dc2");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function portalOf(url) {
  const host = new URL(url).hostname;
  if (host === "catalog.data.gov") return "data.gov";
  if (host === "data.europa.eu") return "data.europa.eu";
  if (host === "open.canada.ca") return "open.canada.ca";
  return host;
}

function bySource(sources) {
  return Object.fromEntries(sources.map((s) => [s.source, s]));
}

test("live search derives only canonical labels, preserves languages, and bounds portal paging", async () => {
  const rawQuestion =
    "What were the five most popular girls' names in California in 2023 for Charlotte?";
  const urls = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    urls.push(parsed);
    if (parsed.hostname === "catalog.data.gov") {
      if (!parsed.searchParams.has("after")) {
        return jsonResponse({ results: [dataGovItems[0]], after: "cursor-2" });
      }
      return jsonResponse({ results: [dataGovItems[1]], after: null });
    }
    if (parsed.hostname === "data.europa.eu") {
      return jsonResponse({ result: { count: europaItems.length, results: europaItems } });
    }
    if (parsed.hostname === "open.canada.ca") {
      return jsonResponse({ result: { count: 1, results: [NS_RAW] } });
    }
    throw new Error(`unexpected host ${parsed.hostname}`);
  };

  const result = await liveSearch({
    query: rawQuestion,
    conceptIds: ["measure:name-count", "geography:us-ca", "dimension:sex-girls"],
    filters: { language: "en" },
    fetchImpl,
  });

  assert.equal(urls.filter((u) => portalOf(u) === "data.gov").length, 2);
  assert.equal(urls.filter((u) => portalOf(u) === "data.europa.eu").length, 1);
  assert.equal(urls.filter((u) => portalOf(u) === "open.canada.ca").length, 1);
  assert.ok(urls.every((u) => ["data.gov", "data.europa.eu", "open.canada.ca"].includes(portalOf(u))));

  for (const url of urls) {
    const decoded = decodeURIComponent(url.toString());
    assert.ok(!decoded.includes("2023"), "free-form year must not be sent upstream");
    assert.ok(!decoded.includes("Charlotte"), "free-form person name must not be sent upstream");
    assert.ok(!decoded.includes("five most popular"));
    assert.ok(!decoded.includes("What were"));
  }

  const dataGovUrls = urls.filter((u) => portalOf(u) === "data.gov");
  assert.equal(dataGovUrls[0].searchParams.get("q"), "name count California girls");
  assert.equal(dataGovUrls[0].searchParams.get("per_page"), "20");
  assert.equal(dataGovUrls[0].searchParams.has("after"), false);
  assert.equal(dataGovUrls[1].searchParams.get("after"), "cursor-2");

  const euUrl = urls.find((u) => portalOf(u) === "data.europa.eu");
  assert.equal(euUrl.searchParams.get("limit"), "20");
  assert.equal(euUrl.searchParams.get("page"), "1");
  assert.equal(euUrl.searchParams.get("filter"), "dataset");
  const caUrl = urls.find((u) => portalOf(u) === "open.canada.ca");
  assert.equal(caUrl.searchParams.get("rows"), "50");
  assert.equal(caUrl.searchParams.get("start"), "0");

  // Five distinct normalized records: two Data.gov, two EU, one Open Canada.
  assert.equal(result.records.length, 5);
  for (const record of result.records) {
    assert.equal(record.searchedLive, true);
    assert.equal(typeof record.key, "string");
    assert.ok(record.key.length > 0);
    assert.deepEqual(Object.keys(record.conceptMappings).sort(), SEVEN_TYPES);
    assert.ok(record.provenance.length >= 1);
  }

  // EU multilingual metadata is preserved verbatim.
  const euRecord = result.records.find((r) => r.source === "data.europa.eu");
  assert.equal(euRecord.title, "Population on 1 January");
  assert.deepEqual(euRecord.localizedMetadata.map((m) => m.language).sort(), ["de", "fr"]);
  assert.equal(
    euRecord.localizedMetadata.find((m) => m.language === "de").title,
    "Bevölkerung am 1. Januar"
  );
  assert.equal(
    euRecord.localizedMetadata.find((m) => m.language === "fr").title,
    "Population au 1er janvier"
  );

  // Open Canada localized French title/keywords are preserved.
  const caRecord = result.records.find(
    (r) => r.key === "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2"
  );
  assert.ok(caRecord);
  assert.ok(caRecord.localizedMetadata.some((m) => m.language === "fr" && m.title));

  assert.equal(result.sources.length, 5);
  const sources = bySource(result.sources);
  assert.equal(sources["data.gov"].status, "ok");
  assert.equal(sources["data.gov"].paging.pages, 2);
  assert.equal(sources["data.gov"].paging.rewound, false);
  assert.equal(sources["data.gov"].added, 2);
  assert.equal(sources["data.gov"].live.status, "ok");
  assert.equal(sources["data.europa.eu"].paging.pages, 1);
  assert.equal(sources["data.europa.eu"].added, 2);
  assert.equal(sources["open.canada.ca"].added, 1);
  assert.equal(sources.statcan.status, "skipped");
  assert.equal(sources.statcan.gap, "no-bounded-live-endpoint");
  assert.equal(sources.registry.status, "skipped");
  assert.equal(sources.registry.gap, "local-registry-not-live");
  assert.ok(result.gaps.includes("no-bounded-live-endpoint"));
  assert.ok(result.gaps.includes("local-registry-not-live"));
});

test("live search reconciles cross-portal duplicates and keeps distinct provenance and licences", async () => {
  const sharedResource = "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD";
  const dataGovRaw = {
    slug: "shared-baby-names",
    title: "Shared baby names",
    publisher: "Publisher A",
    dcat: {
      title: "Shared baby names",
      description: "Baby names count by sex",
      modified: "2025-01-01T00:00:00Z",
      license: "https://creativecommons.org/publicdomain/zero/1.0/",
      distribution: [
        {
          title: "CSV",
          format: "CSV",
          mediaType: "text/csv",
          downloadURL: sharedResource,
          license: "https://creativecommons.org/publicdomain/zero/1.0/",
        },
      ],
    },
  };
  const canadaRaw = {
    id: "shared-canada-id",
    name: "shared-canada-id",
    title: "Shared baby names",
    notes: "Baby names count by sex",
    license_id: "ca-ogl-lgo",
    license_title: "Open Government Licence – Canada",
    license_url: "https://open.canada.ca/en/open-government-licence-canada",
    resources: [
      {
        id: "res-1",
        name: "Shared baby names CSV",
        format: "CSV",
        mimetype: "text/csv",
        url: sharedResource,
        license_id: "ca-ogl-lgo",
        license_title: "Open Government Licence – Canada",
        license_url: "https://open.canada.ca/en/open-government-licence-canada",
      },
    ],
  };
  const fetchImpl = async (url) => {
    const portal = portalOf(url);
    if (portal === "data.gov") return jsonResponse({ results: [dataGovRaw], after: null });
    if (portal === "data.europa.eu") return jsonResponse({ result: { count: 0, results: [] } });
    if (portal === "open.canada.ca") return jsonResponse({ result: { count: 1, results: [canadaRaw] } });
    throw new Error("unexpected");
  };

  const result = await liveSearch({
    conceptIds: ["measure:name-count", "geography:ca-ns"],
    fetchImpl,
  });

  assert.equal(result.records.length, 1);
  const merged = result.records[0];
  assert.equal(merged.searchedLive, true);
  assert.deepEqual(
    merged.provenance.map((p) => p.source).sort(),
    ["data.gov", "open.canada.ca"]
  );
  assert.equal(merged.duplicates.length, 1);
  assert.equal(merged.duplicates[0].source, "open.canada.ca");
  assert.equal(merged.distributions.length, 2);
  assert.deepEqual(
    merged.distributions.map((d) => d.licenceClaim.normalizedId).sort(),
    ["CC0-1.0", "OGL-Canada-2.0"]
  );

  const sources = bySource(result.sources);
  assert.equal(sources["data.gov"].hits, 1);
  assert.equal(sources["data.gov"].added, 1);
  assert.equal(sources["data.gov"].duplicates, 0);
  assert.equal(sources["open.canada.ca"].hits, 1);
  assert.equal(sources["open.canada.ca"].added, 0);
  assert.equal(sources["open.canada.ca"].duplicates, 1);
  assert.equal(sources["data.europa.eu"].hits, 0);
  assert.equal(sources["data.europa.eu"].added, 0);
});

test("upstream failures and later-page failures are recorded per source while good portals keep records", async () => {
  let dataGovCalls = 0;
  const fetchImpl = async (url) => {
    const portal = portalOf(url);
    if (portal === "data.gov") {
      dataGovCalls++;
      if (dataGovCalls === 1) {
        return jsonResponse({ results: [dataGovItems[0]], after: "next-page" });
      }
      return jsonResponse({ detail: "upstream failed" }, 500);
    }
    if (portal === "data.europa.eu") {
      throw new TypeError("network down");
    }
    if (portal === "open.canada.ca") {
      return jsonResponse({ result: { count: 1, results: [NS_RAW] } });
    }
    throw new Error("unexpected");
  };

  const result = await liveSearch({
    conceptIds: ["measure:name-count", "geography:ca-ns"],
    fetchImpl,
  });

  const sources = bySource(result.sources);
  assert.equal(sources["data.gov"].status, "partial");
  assert.equal(sources["data.gov"].hits, 1);
  assert.equal(sources["data.gov"].added, 1);
  assert.equal(sources["data.gov"].paging.pages, 1);
  assert.equal(sources["data.gov"].error.code, "upstream-unavailable");
  assert.equal(sources["data.gov"].error.status, 500);
  assert.equal(sources["data.gov"].live.status, "failed");
  assert.equal(sources["data.gov"].gap, "live-source-failed");

  assert.equal(sources["data.europa.eu"].status, "failed");
  assert.equal(sources["data.europa.eu"].hits, 0);
  assert.equal(sources["data.europa.eu"].error.code, "upstream-unavailable");
  assert.equal(sources["data.europa.eu"].live.status, "failed");

  assert.equal(sources["open.canada.ca"].status, "ok");
  assert.equal(sources["open.canada.ca"].added, 1);
  assert.ok(result.records.some((r) => r.source === "open.canada.ca"));
  assert.ok(result.gaps.includes("live-source-failed"));
  for (const source of result.sources) {
    if (source.error) {
      const serialized = JSON.stringify(source.error);
      assert.ok(!serialized.includes("network down"));
      assert.ok(!serialized.includes("upstream failed"));
    }
  }
});

test("live phase and per-source timeouts are bounded and reported as timeout failures", async () => {
  const started = Date.now();
  const fetchImpl = async () => new Promise(() => {});
  const result = await liveSearch({
    conceptIds: ["measure:population", "geography:de"],
    sourceTimeoutMs: 25,
    phaseTimeoutMs: 40,
    fetchImpl,
  });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 500, `expected bounded timeout, took ${elapsed}ms`);
  const sources = bySource(result.sources);
  for (const portal of ["data.gov", "data.europa.eu", "open.canada.ca"]) {
    assert.equal(sources[portal].status, "failed");
    assert.equal(sources[portal].error.code, "timeout");
    assert.equal(sources[portal].live.status, "failed");
    assert.equal(sources[portal].gap, "live-timeout");
  }
  assert.ok(result.gaps.includes("live-timeout"));
  assert.equal(result.records.length, 0);
});

test("free-form dates and names with no resolvable concepts never reach an upstream URL", async () => {
  let calls = 0;
  const result = await liveSearch({
    query: "Charlotte 2023-05-01",
    conceptIds: [],
    filters: {},
    fetchImpl: async () => {
      calls++;
      throw new Error("should not be called");
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.records.length, 0);
  const sources = bySource(result.sources);
  for (const portal of ["data.gov", "data.europa.eu", "open.canada.ca"]) {
    assert.equal(sources[portal].status, "skipped");
    assert.equal(sources[portal].gap, "no-safe-query");
    assert.equal(sources[portal].searchedLive, false);
  }
  assert.ok(result.gaps.includes("no-safe-query"));
});

test("language filter selects preserved-language canonical labels and source filter limits fanout", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(new URL(url));
    return jsonResponse({ result: { count: 0, results: [] } });
  };
  const result = await liveSearch({
    conceptIds: ["measure:population", "geography:de"],
    filters: { language: "de", sources: ["data.europa.eu"] },
    fetchImpl,
  });
  assert.equal(urls.length, 1);
  assert.equal(portalOf(urls[0]), "data.europa.eu");
  assert.equal(urls[0].searchParams.get("q"), "Bevölkerung Deutschland");
  const sources = bySource(result.sources);
  assert.equal(sources["data.europa.eu"].status, "ok");
  assert.equal(sources["data.gov"].status, "skipped");
  assert.equal(sources["data.gov"].gap, "not-requested");
  assert.equal(sources["open.canada.ca"].gap, "not-requested");
  assert.ok(!result.gaps.includes("not-requested"));
});

test("catalog adapters accept optional per-request timeout/fetchImpl while preserving paging", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(new URL(url));
    return jsonResponse({ results: [], result: { results: [], count: 0 }, after: null });
  };

  const dg = await runDataGov(
    {},
    { name: "datasets" },
    {
      limit: 2,
      offset: 0,
      filters: { title: [{ op: "contains", value: "population" }] },
      order: [],
      timeoutMs: 1234,
      fetchImpl,
    }
  );
  assert.deepEqual(dg.rows, []);
  assert.equal(seen[0].hostname, "catalog.data.gov");
  assert.equal(seen[0].searchParams.get("per_page"), "2");
  assert.equal(seen[0].searchParams.get("q"), "population");

  const eu = await runEuropa(
    {},
    { name: "datasets" },
    {
      limit: 2,
      offset: 0,
      filters: { title: [{ op: "contains", value: "population" }] },
      order: [],
      timeoutMs: 1234,
      fetchImpl,
    }
  );
  assert.deepEqual(eu.rows, []);
  const euUrl = seen.find((u) => u.hostname === "data.europa.eu");
  assert.equal(euUrl.searchParams.get("page"), "1");
  assert.equal(euUrl.searchParams.get("limit"), "2");
  assert.equal(euUrl.searchParams.get("filter"), "dataset");

  const ca = await runCanada(
    {},
    { name: "datasets" },
    {
      limit: 2,
      offset: 0,
      filters: { title: [{ op: "contains", value: "population" }] },
      order: [],
      timeoutMs: 1234,
      fetchImpl,
    }
  );
  assert.deepEqual(ca.rows, []);
  const caUrl = seen.find((u) => u.hostname === "open.canada.ca");
  assert.equal(caUrl.searchParams.get("start"), "0");
  assert.equal(caUrl.searchParams.get("rows"), "2");
  assert.equal(caUrl.searchParams.get("q"), "population");

  const started = Date.now();
  await assert.rejects(
    () =>
      runDataGov(
        {},
        { name: "datasets" },
        {
          limit: 1,
          offset: 0,
          filters: {},
          order: [],
          timeoutMs: 20,
          fetchImpl: async () => new Promise(() => {}),
        }
      ),
    (err) => err.status === 502 && err.code === "upstream-unavailable" && err.extra.reason === "timeout"
  );
  assert.ok(Date.now() - started < 500);
});

test("live query uses concise English canonical labels and bounds concept/token expansion", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(new URL(url));
    return jsonResponse({ results: [], result: { results: [], count: 0 }, after: null });
  };
  const result = await liveSearch({
    query: "unemployment rate taux de chômage Arbeitslosenquote jobless rate population Deutschland",
    conceptIds: [
      "measure:unemployment-rate",
      "geography:de",
      "measure:population",
      "geography:ca-ns",
      "dimension:sex-girls",
      "measure:name-count",
    ],
    filters: {},
    fetchImpl,
  });
  assert.ok(result.records.length === 0);
  const qs = [...new Set(urls.map((url) => url.searchParams.get("q")))];
  assert.equal(qs.length, 1);
  const q = qs[0];
  assert.ok(!/taux|chômage|Arbeitslosigkeit|Deutschland/i.test(q));
  const tokens = q.split(/\s+/).filter(Boolean);
  assert.ok(tokens.length <= 12, `too many query tokens: ${tokens.length}`);
  assert.ok(q.startsWith("unemployment rate"));
  assert.ok(q.length <= 180);
});
