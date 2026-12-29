import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { DATASETS, findDataset } from "../src/registry.js";
import { catalogJsonLd, datasetToJsonLd, frictionlessSchema, wellKnownJsonLd } from "../src/dcat.js";
import { parseQueryInput, canonicalToken, searchDatasets } from "../src/query.js";
import { decodeJsonStat } from "../src/adapters/eurostat.js";
import { parseSql } from "../src/sql.js";
import { checkUrl, tableFromCsv, tableFromJson, openTable, parseCsv } from "../src/open.js";
import { Problem } from "../src/lib.js";

const ORIGIN = "https://demo.example.test";
const realFetch = globalThis.fetch;

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://cloudflare-dns.com/dns-query?")) {
      return json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    }
    calls.push(url);
    return handler(url, init);
  };
  return calls;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------------------
// Registry and DCAT
// ---------------------------------------------------------------------------

test("registry: ids are unique and views are well formed", () => {
  const ids = DATASETS.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const ds of DATASETS) {
    assert.ok(ds.title && ds.publisher && ds.licence.id);
    for (const v of ds.views || []) {
      assert.ok(v.name && v.shape && v.maxPageSize > 0);
      for (const c of v.columns) {
        assert.ok(c.name && c.type);
        if (c.filters) assert.ok(Array.isArray(c.filters));
      }
    }
  }
  assert.equal(findDataset("gadm:gadm41").status, "excluded");
});

test("dcat: catalog is DCAT 3 with all datasets; dataset record has view distributions", () => {
  const cat = catalogJsonLd(ORIGIN);
  assert.equal(cat["@type"], "dcat:Catalog");
  assert.equal(cat["dcat:dataset"].length, DATASETS.length);
  assert.equal(cat["dcat:service"][0]["@type"], "dcat:DataService");

  const wb = datasetToJsonLd(findDataset("worldbank:NY.GDP.PCAP.CD"), ORIGIN);
  assert.equal(wb["@type"], "dcat:Dataset");
  assert.equal(wb["dct:identifier"], "worldbank:NY.GDP.PCAP.CD");
  assert.equal(wb["dct:license"], "https://spdx.org/licenses/CC-BY-4.0");
  const dist = wb["dcat:distribution"][0];
  assert.equal(dist["@type"], "dcat:Distribution");
  assert.equal(dist["dcp:shape"], "table");
  assert.equal(dist["dcat:accessURL"], `${ORIGIN}/dcp/query`);
  assert.ok(dist["dcp:filter"].includes("in"));
  assert.ok(dist["dcp:schema"].startsWith(ORIGIN));

  const schema = frictionlessSchema(findDataset("worldbank:NY.GDP.PCAP.CD"), findDataset("worldbank:NY.GDP.PCAP.CD").views[0], ORIGIN);
  assert.equal(schema.fields.find((f) => f.name === "country").role, "entity");
  assert.equal(schema.fields.find((f) => f.name === "value").unit, "USD");

  const wk = wellKnownJsonLd(ORIGIN);
  assert.equal(wk["@type"], "dcat:Catalog");
  assert.equal(wk["dcat:dataset"].length, DATASETS.length);
});

// ---------------------------------------------------------------------------
// Query validation
// ---------------------------------------------------------------------------

test("parseQueryInput: valid table query", () => {
  const plan = parseQueryInput({
    view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita",
    select: ["country", "year", "value"],
    filter: { country: { in: ["USA", "DEU"] }, year: { gte: 2010, lte: 2023 } },
    limit: 50,
    licence: { requireCommercial: true },
  });
  assert.equal(plan.limit, 50);
  assert.deepEqual(plan.select, ["country", "year", "value"]);
  assert.equal(plan.filters.country[0].op, "in");
  assert.equal(plan.filters.year[0].value, 2010);
  assert.ok(canonicalToken(plan).length > 20);
});

test("parseQueryInput: rejects unknown field, disallowed filter and too-large limit", () => {
  assert.throws(
    () => parseQueryInput({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", select: ["nope"] }),
    (e) => e instanceof Problem && e.code === "field-unknown" && e.status === 400
  );
  assert.throws(
    () => parseQueryInput({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", filter: { year: { contains: "x" } } }),
    (e) => e instanceof Problem && e.code === "filter-not-allowed"
  );
  assert.throws(
    () => parseQueryInput({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", limit: 5000 }),
    (e) => e instanceof Problem && e.code === "too-large"
  );
});

test("parseQueryInput: excluded dataset is refused with licence-denied", () => {
  assert.throws(
    () => parseQueryInput({ view: "gadm:gadm41#any", limit: 1 }),
    (e) => e instanceof Problem && e.code === "licence-denied" && e.status === 403
  );
});

test("parseQueryInput: range expands to gte/lte; cursor round-trips", () => {
  const plan = parseQueryInput({
    view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita",
    filter: { year: { range: ["2010", "2023"] } },
  });
  assert.deepEqual(plan.filters.year, [
    { op: "gte", value: 2010 },
    { op: "lte", value: 2023 },
  ]);
  const cursor = Buffer.from(JSON.stringify({ o: 100 })).toString("base64url");
  const plan2 = parseQueryInput({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", cursor });
  assert.equal(plan2.offset, 100);
});

test("searchDatasets: finds excluded GADM by keyword and World Bank by gdp", () => {
  const gadm = searchDatasets("gadm");
  assert.ok(gadm.some((d) => d.id === "gadm:gadm41" && d.status === "excluded"));
  const gdp = searchDatasets("gdp");
  assert.ok(gdp.some((d) => d.id === "worldbank:NY.GDP.PCAP.CD"));
});

// ---------------------------------------------------------------------------
// Adapters (through the Worker fetch with mocked upstream)
// ---------------------------------------------------------------------------

const WB_FIXTURE = [
  { page: 1, pages: 1, per_page: 1000, total: 3 },
  [
    { countryiso3code: "USA", country: { value: "United States" }, date: "2023", value: 81695.0 },
    { countryiso3code: "USA", country: { value: "United States" }, date: "2022", value: 77500.0 },
    { countryiso3code: "DEU", country: { value: "Germany" }, date: "2023", value: 52745.6 },
  ],
];

test("worker: POST /dcp/query runs the World Bank adapter and returns rows + receipt", async () => {
  const calls = mockFetch(() => json(WB_FIXTURE));
  const request = new Request(`${ORIGIN}/dcp/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita",
      select: ["country", "year", "value"],
      filter: { country: { in: ["USA", "DEU"] }, year: { range: ["2010", "2023"] } },
      order: ["country", "year"],
      limit: 10,
      licence: { requireCommercial: true },
    }),
  });
  const res = await worker.fetch(request, {}, { waitUntil() {} });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 3);
  assert.deepEqual(body.columns.map((c) => c.name), ["country", "year", "value"]);
  assert.deepEqual(body.rows[0], ["DEU", 2023, 52745.6]);
  assert.equal(body.receipt.dataset, "worldbank:NY.GDP.PCAP.CD");
  assert.equal(body.receipt.licence.id, "CC-BY-4.0");
  assert.equal(body.receipt.licence.commercial, true);
  assert.ok(body.receipt.credit.includes("CC BY 4.0"));
  assert.ok(body.receipt.sources[0].includes("country/USA;DEU/indicator/NY.GDP.PCAP.CD"));
  assert.ok(body.receipt.sources[0].includes("date=2010"));
  assert.ok(body.receipt.canonical.startsWith(`${ORIGIN}/dcp/q/`));
  assert.equal(body.receipt.cache, "miss");
  assert.equal(calls[0], body.receipt.sources[0]);
});

test("worker: canonical GET replays the same query", async () => {
  mockFetch(() => json(WB_FIXTURE));
  const post = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", select: ["country", "year", "value"], limit: 10 }),
    }),
    {},
    {}
  );
  const first = await post.json();
  const token = first.receipt.canonical.split("/").pop();
  mockFetch(() => json(WB_FIXTURE));
  const res = await worker.fetch(new Request(`${ORIGIN}/dcp/q/${token}`), {}, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 3);
  assert.deepEqual(body.rows, first.rows);
});

test("worker: canonical token round-trips a filtered query through GET", async () => {
  mockFetch(() => json(WB_FIXTURE));
  const post = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita",
        select: ["country", "year", "value"],
        filter: { country: { in: ["USA", "DEU"] }, year: { range: ["2010", "2023"] } },
        limit: 10,
      }),
    }),
    {},
    {}
  );
  const first = await post.json();
  const token = first.receipt.canonical.split("/").pop();
  mockFetch(() => json(WB_FIXTURE));
  const res = await worker.fetch(new Request(`${ORIGIN}/dcp/q/${token}`), {}, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.rows, first.rows);
  assert.equal(body.receipt.canonical, first.receipt.canonical);
});

test("worker: OpenAlex nested view maps dotted columns and builds search/filter params", async () => {
  const calls = mockFetch(() =>
    json({
      meta: { count: 2 },
      results: [
        { id: "https://openalex.org/W1", title: "Open data one", publication_year: 2021, cited_by_count: 5, doi: "https://doi.org/a", open_access: { is_oa: true } },
        { id: "https://openalex.org/W2", title: "Open data two", publication_year: 2022, cited_by_count: 9, doi: null, open_access: { is_oa: false } },
      ],
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "openalex:works#works",
        select: ["id", "title", "year", "citations", "is_oa"],
        filter: { title: { contains: "open data" }, year: { range: ["2020", "2023"] } },
        limit: 10,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.rows[0], ["https://openalex.org/W1", "Open data one", 2021, 5, true]);
  assert.equal(body.rows[1][4], false);
  assert.ok(calls[0].includes("search=open+data"));
  assert.ok(calls[0].includes("publication_year%3A2020-2023") || calls[0].includes("publication_year:2020-2023"));
});

test("worker: Wikidata RDF view turns filters into a SPARQL VALUES query", async () => {
  const calls = mockFetch(() =>
    json({
      results: {
        bindings: [
          {
            subject: { value: "http://www.wikidata.org/entity/Q183" },
            predicate: { value: "http://www.wikidata.org/prop/direct/P36" },
            object: { value: "http://www.wikidata.org/entity/Q64" },
          },
        ],
      },
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "wikidata:triples#triples",
        filter: { subject: { eq: "wd:Q183" }, predicate: { eq: "wdt:P36" } },
        limit: 5,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 1);
  assert.deepEqual(body.rows[0], [
    "http://www.wikidata.org/entity/Q183",
    "http://www.wikidata.org/prop/direct/P36",
    "http://www.wikidata.org/entity/Q64",
  ]);
  const sparql = new URL(calls[0]).searchParams.get("query");
  assert.ok(sparql.includes("VALUES ?subject { wd:Q183 }"));
  assert.ok(sparql.includes("VALUES ?predicate { wdt:P36 }"));
  assert.ok(sparql.includes("LIMIT 5"));
});

test("worker: Wikidata refuses a query with no filters", async () => {
  mockFetch(() => json({ results: { bindings: [] } }));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "wikidata:triples#triples", limit: 5 }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, "invalid-query");
});

test("eurostat: JSON-stat decodes to rows", () => {
  const rows = decodeJsonStat({
    id: ["freq", "indic_de", "geo", "time"],
    size: [1, 1, 2, 1],
    dimension: {
      freq: { category: { index: { A: 0 }, label: { A: "Annual" } } },
      indic_de: { category: { index: { JAN: 0 }, label: { JAN: "Population on 1 January" } } },
      geo: { category: { index: { DE: 0, FR: 1 }, label: { DE: "Germany", FR: "France" } } },
      time: { category: { index: { 2023: 0 }, label: { 2023: "2023" } } },
    },
    value: { 0: 83118501, 1: 68436003 },
  });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { geo: "DE", geo_name: "Germany", year: 2023, value: 83118501 });
  assert.deepEqual(rows[1], { geo: "FR", geo_name: "France", year: 2023, value: 68436003 });
});

test("worker: Eurostat view filters geo and returns a receipt", async () => {
  const calls = mockFetch(() =>
    json({
      id: ["freq", "indic_de", "geo", "time"],
      size: [1, 1, 2, 1],
      dimension: {
        freq: { category: { index: { A: 0 } } },
        indic_de: { category: { index: { JAN: 0 } } },
        geo: { category: { index: { DE: 0, FR: 1 }, label: { DE: "Germany", FR: "France" } } },
        time: { category: { index: { 2023: 0 }, label: { 2023: "2023" } } },
      },
      value: { 0: 83118501, 1: 68436003 },
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "eurostat:demo_gind#population",
        filter: { geo: { in: ["DE", "FR"] }, year: { eq: 2023 } },
        select: ["geo", "geo_name", "year", "value"],
        limit: 10,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 2);
  assert.deepEqual(body.rows[0], ["DE", "Germany", 2023, 83118501]);
  assert.ok(calls[0].includes("indic_de=JAN"));
  assert.ok(calls[0].includes("geo=DE&geo=FR"));
  assert.equal(body.receipt.licence.id, "CC-BY-4.0");
});


// ---------------------------------------------------------------------------
// Custom SQL over views
// ---------------------------------------------------------------------------

test("parseSql: SELECT / FROM / WHERE IN / BETWEEN / ORDER BY / LIMIT", () => {
  const q = parseSql(
    "SELECT country, year, value FROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita " +
      "WHERE country IN ('USA', 'DEU') AND year BETWEEN 2010 AND 2023 ORDER BY year DESC LIMIT 5"
  );
  assert.equal(q.view, "worldbank:NY.GDP.PCAP.CD#gdp_per_capita");
  assert.deepEqual(q.select, ["country", "year", "value"]);
  assert.deepEqual(q.filter, { country: { in: ["USA", "DEU"] }, year: { gte: 2010, lte: 2023 } });
  assert.deepEqual(q.order, [{ field: "year", dir: "desc" }]);
  assert.equal(q.limit, 5);
});

test("parseSql: star select, LIKE, unquoted values and OFFSET", () => {
  const q = parseSql("SELECT * FROM openalex:works#works WHERE title LIKE '%open data%' AND year >= 2020 LIMIT 3 OFFSET 10");
  assert.equal(q.select, undefined);
  assert.deepEqual(q.filter, { title: { contains: "open data" }, year: { gte: 2020 } });
  assert.ok(q.cursor);
  const plan = parseQueryInput({ ...q, view: "openalex:works#works" });
  assert.equal(plan.offset, 10);
});

test("parseSql: OR and trailing garbage are refused with a clear error", () => {
  assert.throws(
    () => parseSql("SELECT * FROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita WHERE year = 2020 OR year = 2021"),
    (e) => e instanceof Problem && e.code === "invalid-query" && /OR is not supported/.test(e.detail)
  );
  assert.throws(
    () => parseSql("SELECT * FROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita LIMIT 5 extra"),
    (e) => e instanceof Problem && e.code === "invalid-query"
  );
});

test("worker: POST /dcp/sql translates and executes a custom query", async () => {
  const calls = mockFetch(() => json(WB_FIXTURE));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/sql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT country, year, value FROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita WHERE country IN ('USA', 'DEU') AND year BETWEEN 2010 AND 2023 ORDER BY country, year LIMIT 2",
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 2);
  assert.deepEqual(body.rows[0], ["DEU", 2023, 52745.6]);
  assert.equal(body.query.view, "worldbank:NY.GDP.PCAP.CD#gdp_per_capita");
  assert.deepEqual(body.query.filter.year, { gte: 2010, lte: 2023 });
  assert.ok(calls[0].includes("country/USA;DEU"));
  assert.ok(body.receipt.canonical.startsWith(`${ORIGIN}/dcp/q/`));
});

test("worker: /dcp/sql returns problem+json for bad SQL", async () => {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/sql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sql: "DELETE FROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita" }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 400);
  assert.match(res.headers.get("content-type"), /application\/problem\+json/);
  const body = await res.json();
  assert.equal(body.code, "invalid-query");
});

const DC_FIXTURE = {
  data: [
    {
      id: "10.1234/abc",
      type: "dois",
      attributes: {
        doi: "10.1234/abc",
        titles: [{ title: "Open data for cities" }],
        publicationYear: 2022,
        publisher: "Zenodo",
        types: { resourceTypeGeneral: "Dataset" },
        rightsList: [{ rights: "CC0 1.0" }],
        version: "1.0",
        creators: [{ name: "Ada Lovelace" }],
        url: "https://doi.org/10.1234/abc",
      },
    },
    {
      id: "10.1234/def",
      type: "dois",
      attributes: {
        doi: "10.1234/def",
        titles: [{ title: "Open data for rivers" }],
        publicationYear: 2023,
        publisher: "Dryad",
        types: { resourceTypeGeneral: "Dataset" },
        rightsList: [{ rights: "CC BY 4.0" }],
        version: "",
        creators: [{ name: "Grace Hopper" }],
        url: "https://doi.org/10.1234/def",
      },
    },
  ],
  meta: { total: 2 },
};

test("worker: DataCite nested view pushes query down and maps records", async () => {
  const calls = mockFetch(() => json(DC_FIXTURE));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "datacite:dois#datasets",
        select: ["doi", "title", "year", "publisher", "resource_type", "rights"],
        filter: { title: { contains: "open data" }, year: { range: ["2020", "2023"] }, resource_type: { eq: "Dataset" } },
        order: ["-year"],
        limit: 10,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.rows[0], ["10.1234/def", "Open data for rivers", 2023, "Dryad", "Dataset", "CC BY 4.0"]);
  assert.equal(body.rowCount, 2);
  const u = new URL(calls[0]);
  assert.equal(u.origin + u.pathname, "https://api.datacite.org/dois");
  assert.ok(u.searchParams.get("query").includes('titles.title:("open data")'));
  assert.ok(u.searchParams.get("query").includes("publicationYear:[2020 TO 2023]"));
  assert.equal(u.searchParams.get("resource-type-id"), "dataset");
  assert.equal(u.searchParams.get("page[size]"), "10");
  assert.equal(body.receipt.licence.id, "CC0-1.0");
});

test("worker: OPENALEX_API_KEY secret is forwarded when present", async () => {
  const calls = mockFetch(() => json({ meta: { count: 0 }, results: [] }));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "openalex:works#works", limit: 5 }),
    }),
    { OPENALEX_API_KEY: "test-key-123" },
    {}
  );
  assert.equal(res.status, 200);
  assert.ok(calls[0].includes("api_key=test-key-123"));
});

test("worker: data.gov catalog adapter maps records and walks the cursor", async () => {
  const calls = mockFetch(() =>
    json({
      after: "NEXT_TOKEN",
      results: [
        {
          slug: "drinking-water-public-water-system",
          title: "Drinking Water - Public Water System Information",
          publisher: "California State Water Resources Control Board",
          theme: ["Water"],
          dcat: { title: "Drinking Water - Public Water System Information", license: "http://www.opendefinition.org/licenses/cc-by", modified: "2026-10-13T21:49:09" },
        },
        { slug: "water-use", title: "Water Use in Agriculture", publisher: "USDA", theme: ["Agriculture"], dcat: { license: "https://creativecommons.org/publicdomain/zero/1.0/" } },
      ],
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "usgov:catalog#datasets", filter: { title: { contains: "water" } }, limit: 2 }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 2);
  assert.equal(body.rows[0][0], "drinking-water-public-water-system");
  assert.equal(body.rows[0][1], "Drinking Water - Public Water System Information");
  assert.equal(body.rows[0][4], "http://www.opendefinition.org/licenses/cc-by");
  assert.equal(body.rows[0][6], "https://catalog.data.gov/dataset/drinking-water-public-water-system");
  assert.equal(body.receipt.licence.id, "CC0-1.0");
  const u = new URL(calls[0]);
  assert.equal(u.origin + u.pathname, "https://catalog.data.gov/search");
  assert.equal(u.searchParams.get("q"), "water");
  assert.equal(u.searchParams.get("per_page"), "2");
  assert.ok(body.next, "has next page while the upstream cursor exists");
});

test("worker: data.europa.eu catalog adapter maps multilingual records and string landing", async () => {
  const calls = mockFetch(() =>
    json({
      result: {
        count: 500,
        results: [
          {
            id: "water-balance-lt",
            title: { lt: "Vandens balansas", en: "Water balance in Lithuania" },
            publisher: { name: "Statistics Lithuania" },
            catalog: { id: "data-gov-lt", title: { en: "data.gov.lt" } },
            country: { label: "Lithuania" },
            modified: "2026-09-17T13:28:21Z",
            landing_page: [{ resource: "https://data.gov.lt/dataset/water-balance" }],
            distributions: [{ license: { label: "CC BY 4.0" } }],
          },
          { id: "other", title: { en: "Water other" }, publisher: { name: "X" }, catalog: {}, country: {}, distributions: [] },
        ],
      },
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "europa:catalog#datasets", filter: { title: { contains: "water" } }, limit: 1 }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 1);
  assert.deepEqual(body.rows[0], [
    "water-balance-lt",
    "Water balance in Lithuania",
    "Statistics Lithuania",
    "data.gov.lt",
    "Lithuania",
    "CC BY 4.0",
    "2026-09-17T13:28:21Z",
    "https://data.gov.lt/dataset/water-balance",
  ]);
  const u = new URL(calls[0]);
  assert.equal(u.origin + u.pathname, "https://data.europa.eu/api/hub/search/search");
  assert.equal(u.searchParams.get("filter"), "dataset");
  assert.equal(u.searchParams.get("q"), "water");
  assert.equal(u.searchParams.get("page"), "1");
  assert.equal(body.receipt.licence.id, "CC-BY-4.0");
});

test("worker: open.canada.ca catalog adapter maps CKAN packages", async () => {
  const calls = mockFetch(() =>
    json({
      result: {
        count: 3100,
        results: [
          {
            name: "a1218645-water",
            title: "Canada's water quality | Qualité de l'eau au Canada",
            organization: { title: "Environment and Climate Change Canada | Environnement et Changement climatique Canada" },
            keywords: { en: ["water", "quality"] },
            num_resources: 8,
            license_id: "ca-ogl-lgo",
            metadata_modified: "2026-12-24T15:30:58",
          },
        ],
      },
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "canada:catalog#datasets", filter: { title: { contains: "water" } }, limit: 5 }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 1);
  assert.equal(body.rows[0][0], "a1218645-water");
  assert.equal(body.rows[0][1], "Canada's water quality");
  assert.equal(body.rows[0][2], "Environment and Climate Change Canada");
  assert.equal(body.rows[0][3], "water; quality");
  assert.equal(body.rows[0][4], 8);
  assert.equal(body.rows[0][5], "ca-ogl-lgo");
  assert.equal(body.rows[0][7], "https://open.canada.ca/data/en/dataset/a1218645-water");
  assert.equal(body.receipt.licence.id, "OGL-Canada-2.0");
  const u = new URL(calls[0]);
  assert.equal(u.origin + u.pathname, "https://open.canada.ca/data/api/3/action/package_search");
  assert.equal(u.searchParams.get("start"), "0");
  assert.equal(u.searchParams.get("rows"), "5");
});

test("worker: Statistics Canada WDS cube catalogue filters locally", async () => {
  const calls = mockFetch(() =>
    json([
      { productId: 10100001, cansimId: "183-0021", cubeTitleEn: "Federal public sector employment", frequencyCode: 12, cubeStartDate: "1999-01-01T05:00:00Z", cubeEndDate: "2011-01-01T05:00:00Z", issueDate: "2012-08-01T04:00:00Z", subjectCode: 11, surveyCode: 3901, archived: "1" },
      { productId: 17100001, cansimId: "171-0001", cubeTitleEn: "Population estimates, quarterly", frequencyCode: 6, cubeStartDate: "2018-01-01T05:00:00Z", cubeEndDate: "2025-01-01T05:00:00Z", issueDate: "2026-03-19T04:00:00Z", subjectCode: 17, surveyCode: 3601, archived: "1" },
      { productId: 17100002, cansimId: "171-0002", cubeTitleEn: "Population projections", frequencyCode: 6, cubeStartDate: "2021-01-01T05:00:00Z", cubeEndDate: "2068-01-01T05:00:00Z", issueDate: "2022-08-22T04:00:00Z", subjectCode: 17, surveyCode: 3602, archived: "2" },
    ])
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "statcan:cubes#tables",
        select: ["product_id", "cansim_id", "title", "frequency_code", "landing"],
        filter: { title: { contains: "population" }, frequency_code: { eq: 6 } },
        order: ["product_id"],
        limit: 10,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 2);
  assert.deepEqual(body.rows[0], [17100001, "171-0001", "Population estimates, quarterly", 6, "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=17100001"]);
  assert.equal(body.receipt.licence.id, "OGL-Canada-2.0");
  assert.ok(calls[0].includes("getAllCubesListLite"));
});

test("worker: Federal Register adapter maps documents and pushes down filters", async () => {
  const calls = mockFetch(() =>
    json({
      count: 1200,
      results: [
        { document_number: "2026-26360", title: "Water conservation rule", type: "Rule", publication_date: "2026-12-28", agencies: [{ name: "Commerce Department", raw_name: "DEPARTMENT OF COMMERCE" }], citation: "91 FR 86165", html_url: "https://www.federalregister.gov/d/2026-26360" },
        { document_number: "2026-26361", title: "Water notice", type: "Notice", publication_date: "2024-02-01", agencies: [], citation: "89 FR 1001", html_url: "https://www.federalregister.gov/d/2026-26361" },
      ],
    })
  );
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: "usgov:federal-register#documents",
        filter: { title: { contains: "water" }, year: { range: ["2026", "2026"] } },
        limit: 10,
      }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 1);
  assert.equal(body.rows[0][0], "2026-26360");
  assert.equal(body.rows[0][5], "Commerce Department");
  assert.equal(body.rows[0][4], 2026);
  const u = new URL(calls[0]);
  assert.equal(u.origin + u.pathname, "https://www.federalregister.gov/api/v1/documents.json");
  assert.equal(u.searchParams.get("conditions[term]"), "water");
  assert.equal(u.searchParams.get("conditions[publication_date][gte]"), "2026-01-01");
  assert.equal(u.searchParams.get("conditions[publication_date][lte]"), "2026-12-31");
  assert.equal(u.searchParams.get("order"), "newest");
});

// ---------------------------------------------------------------------------
// Catalog items -> resources -> open the resource
// ---------------------------------------------------------------------------

test("open: CSV parser handles quotes, CRLF and a preamble row", () => {
  const csv = '"Report title, 2026",\r\n,\r\n"name","value","note"\r\n"Alpha",1,ok\r\n"Beta",2,"quoted, comma"\r\n';
  const t = tableFromCsv(csv);
  assert.deepEqual(t.columns.map((c) => c.name), ["name", "value", "note"]);
  assert.deepEqual(t.columns.map((c) => c.type), ["string", "number", "string"]);
  assert.deepEqual(t.rows[0], ["Alpha", 1, "ok"]);
  assert.deepEqual(t.rows[1], ["Beta", 2, "quoted, comma"]);
  assert.deepEqual(parseCsv('a,"b""c"\n1,2')[0], ["a", 'b"c']);
});

test("open: JSON tables from arrays, wrappers and GeoJSON", () => {
  const t1 = tableFromJson({ results: [{ a: 1, b: "x" }, { a: 2, b: "y" }] });
  assert.deepEqual(t1.columns, [{ name: "a", type: "number" }, { name: "b", type: "string" }]);
  assert.deepEqual(t1.rows, [[1, "x"], [2, "y"]]);
  const t2 = tableFromJson({ type: "FeatureCollection", features: [{ type: "Feature", properties: { name: "A", pop: 5 }, geometry: { type: "Point", coordinates: [1, 2] } }] });
  assert.deepEqual(t2.columns.map((c) => c.name), ["name", "pop", "geometry"]);
  assert.equal(t2.rows[0][0], "A");
  assert.equal(t2.rows[0][1], 5);
  assert.ok(t2.rows[0][2].includes("Point"));
});

test("open: URL policy blocks http, localhost and IP literals", () => {
  assert.throws(() => checkUrl("http://example.com/data.csv"), (e) => e.code === "blocked-url");
  assert.throws(() => checkUrl("https://localhost/data.csv"), (e) => e.code === "blocked-url");
  assert.throws(() => checkUrl("https://127.0.0.1/data.csv"), (e) => e.code === "blocked-url");
  assert.throws(() => checkUrl("not a url"), (e) => e.code === "invalid-query");
  assert.equal(checkUrl("https://example.gov/data.csv").hostname, "example.gov");
});

test("open: openTable reads a CSV resource and rejects HTML", async () => {
  mockFetch(() => new Response("id,score\n1,9.5\n2,8\n3,7\n", { status: 200, headers: { "content-type": "text/csv; charset=utf-8" } }));
  const t = await openTable("https://data.example.gov/scores.csv");
  assert.deepEqual(t.columns, [{ name: "id", type: "number" }, { name: "score", type: "number" }]);
  assert.equal(t.rows.length, 3);
  assert.equal(t.source.bytes > 0, true);

  mockFetch(() => new Response("<html><body>nope</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
  await assert.rejects(() => openTable("https://data.example.gov/page"), (e) => e.code === "unsupported-resource");

  mockFetch(() => new Response("x", { status: 200, headers: { "content-type": "text/csv", "content-length": String(99 * 1024 * 1024) } }));
  await assert.rejects(() => openTable("https://data.example.gov/big.csv"), (e) => e.code === "too-large");

  mockFetch(() => new Response("a,b\n1,2\n", { status: 200, headers: { "content-type": "image/jpeg" } }));
  await assert.rejects(() => openTable("https://data.example.gov/photo.jpg"), (e) => e.code === "unsupported-resource");
});

test("worker: POST /dcp/open parses CSV and pages with a cursor", async () => {
  mockFetch(() => new Response("site,reading\nA,1\nB,2\nC,3\n", { status: 200, headers: { "content-type": "text/csv" } }));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://data.example.gov/readings.csv", limit: 2 }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rowCount, 2);
  assert.equal(body.totalRows, 3);
  assert.deepEqual(body.columns.map((c) => c.name), ["site", "reading"]);
  assert.deepEqual(body.rows[0], ["A", 1]);
  assert.ok(body.next);
  assert.equal(body.source.url, "https://data.example.gov/readings.csv");
  assert.equal(body.receipt.publisher, "data.example.gov");

  mockFetch(() => new Response("site,reading\nA,1\nB,2\nC,3\n", { status: 200, headers: { "content-type": "text/csv" } }));
  const res2 = await worker.fetch(
    new Request(`${ORIGIN}/dcp/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://data.example.gov/readings.csv", limit: 2, cursor: body.next }),
    }),
    {},
    {}
  );
  const body2 = await res2.json();
  assert.deepEqual(body2.rows, [["C", 3]]);
  assert.equal(body2.next, null);
});

test("worker: /dcp/open refuses http and HTML resources with problem+json", async () => {
  const bad = await worker.fetch(
    new Request(`${ORIGIN}/dcp/open`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "http://example.com/x.csv" }) }),
    {},
    {}
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "blocked-url");

  mockFetch(() => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }));
  const html = await worker.fetch(
    new Request(`${ORIGIN}/dcp/open`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.gov/page" }) }),
    {},
    {}
  );
  assert.equal(html.status, 422);
  assert.equal((await html.json()).code, "unsupported-resource");
});

test("worker: catalog resources views map distributions for one record", async () => {
  // Data.gov resources
  mockFetch(() =>
    json({
      results: [
        {
          slug: "austin-water-drinking-water-quality-reports",
          title: "Austin Water quality reports",
          dcat: {
            license: "https://creativecommons.org/publicdomain/zero/1.0/",
            distribution: [{ title: "Report page", downloadURL: "https://www.austintexas.gov/water-quality-reports", mediaType: "text/html", description: "Annual report" }],
          },
        },
      ],
    })
  );
  const us = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "usgov:catalog#resources", filter: { dataset: { eq: "austin-water-drinking-water-quality-reports" } }, limit: 5 }),
    }),
    {},
    {}
  );
  assert.equal(us.status, 200);
  const usBody = await us.json();
  assert.equal(usBody.rowCount, 1);
  assert.equal(usBody.rows[0][0], "austin-water-drinking-water-quality-reports");
  assert.equal(usBody.rows[0][2], "https://www.austintexas.gov/water-quality-reports");

  // Canada resources
  mockFetch(() =>
    json({
      result: {
        resources: [
          { name: "Data", format: "CSV", mimetype: "text/csv", url: "https://www.canada.ca/x.csv", size: 2315, last_modified: "2026-01-01", datastore_active: false },
        ],
      },
    })
  );
  const ca = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "canada:catalog#resources", filter: { dataset: { eq: "01313060-f926-4460-a" } }, limit: 5 }),
    }),
    {},
    {}
  );
  assert.equal(ca.status, 200);
  const caBody = await ca.json();
  assert.equal(caBody.rowCount, 1);
  assert.equal(caBody.rows[0][0], "01313060-f926-4460-a");
  assert.equal(caBody.rows[0][1], "Data");
  assert.equal(caBody.rows[0][3], "text/csv");
  assert.equal(caBody.rows[0][4], "https://www.canada.ca/x.csv");
  assert.equal(caBody.rows[0][6], 2315);

  // Resources view without the required filter is refused
  const missing = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "canada:catalog#resources", limit: 5 }),
    }),
    {},
    {}
  );
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, "invalid-query");
});

test("worker: opened resource becomes a queryable ephemeral dataset (query, SQL, DCAT, schema)", async () => {
  const csv = "site,reading,note\nA,1,ok\nB,2,ok\nC,3,warn\n";
  const csvFetch = () => new Response(csv, { status: 200, headers: { "content-type": "text/csv" } });

  mockFetch(csvFetch);
  const opened = await worker.fetch(
    new Request(`${ORIGIN}/dcp/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://data.example.gov/readings.csv", limit: 1 }),
    }),
    {},
    {}
  );
  const ob = await opened.json();
  assert.ok(ob.dataset.startsWith("open:"));
  assert.equal(ob.view, `${ob.dataset}#rows`);
  assert.ok(ob.schema.endsWith("--rows.json"));

  mockFetch(csvFetch);
  const rec = await worker.fetch(new Request(`${ORIGIN}/dcp/datasets/${encodeURIComponent(ob.dataset)}`), {}, {});
  assert.equal(rec.status, 200);
  const recBody = await rec.json();
  assert.equal(recBody["dct:identifier"], ob.dataset);
  const dist = recBody["dcat:distribution"][0];
  assert.equal(dist["dcp:shape"], "table");
  assert.ok(dist["dcp:filter"].includes("contains"));
  assert.equal(dist["dct:title"], "rows");

  mockFetch(csvFetch);
  const sch = await worker.fetch(new Request(ob.schema), {}, {});
  assert.equal(sch.status, 200);
  const sb = await sch.json();
  assert.deepEqual(
    sb.fields.map((f) => [f.name, f.type]),
    [["site", "string"], ["reading", "number"], ["note", "string"]]
  );

  mockFetch(csvFetch);
  const q = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        view: ob.view,
        select: ["site", "reading"],
        filter: { reading: { gte: 2 } },
        order: ["-reading"],
        limit: 5,
        licence: { requireCommercial: true },
      }),
    }),
    {},
    {}
  );
  assert.equal(q.status, 200);
  const qb = await q.json();
  assert.deepEqual(qb.rows, [["C", 3], ["B", 2]]);
  assert.equal(qb.receipt.dataset, ob.dataset);
  assert.equal(qb.receipt.licence.commercial, null);

  mockFetch(csvFetch);
  const sqlRes = await worker.fetch(
    new Request(`${ORIGIN}/dcp/sql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sql: `SELECT site, reading FROM ${ob.view} WHERE note = 'warn' ORDER BY reading DESC LIMIT 5` }),
    }),
    {},
    {}
  );
  assert.equal(sqlRes.status, 200);
  const sqb = await sqlRes.json();
  assert.deepEqual(sqb.rows, [["C", 3]]);

  const bad = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "open:not-a-token#rows", limit: 1 }),
    }),
    {},
    {}
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "invalid-query");
});

// ---------------------------------------------------------------------------
// API surface, errors and assets
// ---------------------------------------------------------------------------

test("worker: discovery, list, describe, search and schema endpoints", async () => {
  const well = await worker.fetch(new Request(`${ORIGIN}/.well-known/dcp`), {}, {});
  assert.equal(well.status, 200);
  const wk = await well.json();
  assert.equal(wk["@type"], "dcat:Catalog");
  assert.ok(wk["dcat:dataset"].length === DATASETS.length);

  const list = await worker.fetch(new Request(`${ORIGIN}/dcp/datasets`), {}, {});
  const listBody = await list.json();
  assert.equal(listBody.count, DATASETS.length);

  const desc = await worker.fetch(new Request(`${ORIGIN}/dcp/datasets/${encodeURIComponent("worldbank:NY.GDP.PCAP.CD")}`), {}, {});
  assert.equal(desc.status, 200);
  const d = await desc.json();
  assert.equal(d["dct:identifier"], "worldbank:NY.GDP.PCAP.CD");
  assert.equal(d["dcp:shape"], undefined); // dcp terms live on distributions, not the dataset

  const search = await worker.fetch(new Request(`${ORIGIN}/dcp/search?q=population`), {}, {});
  const s = await search.json();
  assert.ok(s.count >= 2);

  const schema = await worker.fetch(new Request(`${ORIGIN}/dcp/schemas/worldbank-NY.GDP.PCAP.CD--gdp_per_capita.json`), {}, {});
  assert.equal(schema.status, 200);
  const sc = await schema.json();
  assert.ok(sc.fields.some((f) => f.name === "country" && f.role === "entity"));

  const bulk = await worker.fetch(new Request(`${ORIGIN}/dcp/datasets/${encodeURIComponent("naturalearth:countries-110m")}/bulk`), {}, {});
  const bulkBody = await bulk.json();
  assert.equal(bulkBody.files[0].mediaType, "application/zip");

  const none = await worker.fetch(new Request(`${ORIGIN}/dcp/datasets/${encodeURIComponent("worldbank:NY.GDP.PCAP.CD")}/bulk`), {}, {});
  assert.equal(none.status, 404);
  assert.equal((await none.json()).code, "not-offered");
});

test("worker: errors are RFC 9457 problem documents", async () => {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", select: ["nope"] }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 400);
  assert.match(res.headers.get("content-type"), /application\/problem\+json/);
  const body = await res.json();
  assert.equal(body.code, "field-unknown");
  assert.equal(body.status, 400);
  assert.equal(body.type, `${ORIGIN}/errors/field-unknown`);
  assert.ok(Array.isArray(body.available));

  const excluded = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "gadm:gadm41#any", limit: 1 }),
    }),
    {},
    {}
  );
  assert.equal(excluded.status, 403);
  assert.equal((await excluded.json()).code, "licence-denied");
});

test("worker: upstream failure becomes upstream-unavailable", async () => {
  mockFetch(() => new Response("boom", { status: 503 }));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/dcp/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ view: "worldbank:NY.GDP.PCAP.CD#gdp_per_capita", limit: 5 }),
    }),
    {},
    {}
  );
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.code, "upstream-unavailable");
  assert.equal(body.upstream_status, 503);
});

test("worker: static assets get security headers; unknown path without assets is 404", async () => {
  const env = {
    ASSETS: {
      fetch: async () => new Response("<!doctype html><title>ok</title>", { headers: { "content-type": "text/html" } }),
    },
  };
  const res = await worker.fetch(new Request(`${ORIGIN}/`), env, {});
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("content-security-policy").includes("script-src 'self'"));
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");

  const missing = await worker.fetch(new Request(`${ORIGIN}/nope`), {}, {});
  assert.equal(missing.status, 404);
});

test("worker: OPTIONS preflight and /dcp index", async () => {
  const pre = await worker.fetch(new Request(`${ORIGIN}/dcp/query`, { method: "OPTIONS" }), {}, {});
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  const idx = await worker.fetch(new Request(`${ORIGIN}/dcp`), {}, {});
  assert.equal(idx.status, 200);
  const body = await idx.json();
  assert.equal(body.protocol, "DCP 0.1");
});
