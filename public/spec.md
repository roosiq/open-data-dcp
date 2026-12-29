# A simple shared way to ask for data — built on DCAT and open standards

**Plain-English spec.** Protocol: Data Context Protocol (DCP). Reference web app: **Talk to public data**. Revision 3, 28 December 2026.

*Revision 3 keeps revision 2's tiny core — views of rows behind swappable connection, shape and metadata adapters — and aligns every piece with an existing open standard wherever one exists. Dataset descriptions are **DCAT 3** (JSON-LD). Schemas are Frictionless Table Schema, JSON Schema, SHACL or SDMX. Licences are SPDX. Provenance is PROV-O. Errors are RFC 9457. Only five small extra terms are ours.*

---

## The short version

Every source — a SQL table, a CSV in cloud storage, a JSON API, an RDF store, a graph database — is offered the same way: as a **dataset** with the usual catalogue fields, plus one or more **views**. A view is a named table of rows.

- The **dataset description** is a DCAT 3 record in JSON-LD. Readers who already handle DCAT (catalogues, harvesters, DCAT-AP and DCAT-US tools) can read it without knowing this protocol.
- A **view** is a `dcat:Distribution` of that dataset, served by a `dcat:DataService`. Its column schema uses Frictionless Table Schema (tables), JSON Schema (nested), or SHACL (RDF).
- A **query** asks a view for columns, filters, a sort order and a row limit.
- A **result** is rows plus a **receipt** (DCAT licence, credit line, source address, time; PROV-O terms).
- Differences between sources live in three plug-in adapters: **connection**, **shape**, **metadata**.

Only five terms are new (`dcp:shape`, `dcp:filter`, `dcp:schema`, `dcp:rowCount`, `dcp:maxPageSize`). Everything else comes from DCAT, XSD, SPDX, PROV-O, RFC 9457, RFC 8288 and friends.

---

## What a dataset looks like (DCAT 3)

| Our word | DCAT / open standard |
|---|---|
| Dataset | `dcat:Dataset` (also `dcat:DatasetSeries` for a series) |
| Title, description | `dct:title`, `dct:description` |
| Publisher | `dct:publisher` (a `foaf:Agent` / `vcard:Organization`) |
| Stable id | `dct:identifier`; the record itself has an HTTP `@id` |
| Licence | `dct:license` (an SPDX or licence URI); credit line as `dct:rights` |
| Version, last changed | `dcat:version`, `dct:modified` |
| Topic, keywords | `dcat:theme` (EU theme list), `dcat:keyword` |
| Time covered | `dct:temporal` (`dct:PeriodOfTime`, `dcat:startDate`, `dcat:endDate`) |
| Time step | `dcat:temporalResolution` (ISO 8601 duration, e.g. `P1Y`) |
| Update rate | `dct:accrualPeriodicity` (EU frequency list) |
| Place covered | `dct:spatial` (`dct:Location` with `dcat:bbox` in WGS 84) |
| Landing page | `dcat:landingPage` |
| View (queryable table) | `dcat:Distribution` with `dcat:accessURL`, `dcat:accessService`, `dcat:mediaType` |
| Bulk file | `dcat:Distribution` with `dcat:downloadURL`, `dcat:mediaType`, `dcat:byteSize`, `spdx:checksum` |
| Query service | `dcat:DataService` with `dcat:endpointURL`, `dcat:endpointDescription` (link to an OpenAPI 3.1 file), `dcat:servesDataset` |
| Protocol profile | `dct:conformsTo` → the DCP spec URI |

This is a profile of **DCAT 3**; sites that must publish **DCAT-AP 3** (EU) or **DCAT-US 3** (US federal) use the same terms. Geospatial catalogues can add **GeoDCAT-AP** and a **STAC** link. A `schema.org/Dataset` copy can be generated for Google Dataset Search.

### The five small additions

| Term | Why DCAT alone is not enough |
|---|---|
| `dcp:shape` | Says how the view is laid out: `table`, `nested`, `rdf` or `graph`. |
| `dcp:filter` | Lists the filter operations the view allows (`eq`, `in`, `range`, …). |
| `dcp:schema` | Points to the column schema (Frictionless, JSON Schema or SHACL). |
| `dcp:rowCount` | DCAT has byte size but no row count. |
| `dcp:maxPageSize` | The largest page a view will return in one query. |

They live in one small namespace (for example `https://example.org/ns/dcp#`) and never replace a DCAT term.

### Example: a dataset record

```json
{
  "@context": {
    "dcat": "http://www.w3.org/ns/dcat#",
    "dct": "http://purl.org/dc/terms/",
    "foaf": "http://xmlns.com/foaf/0.1/",
    "dcp": "https://example.org/ns/dcp#"
  },
  "@id": "https://gateway.example.org/dcp/datasets/worldbank-NY.GDP.PCAP.CD",
  "@type": "dcat:Dataset",
  "dct:identifier": "worldbank:NY.GDP.PCAP.CD",
  "dct:title": "GDP per capita (current US$)",
  "dct:description": "GDP per capita in current US dollars, annual, World Bank national accounts.",
  "dct:publisher": {"@type": "foaf:Agent", "foaf:name": "World Bank"},
  "dct:license": "https://spdx.org/licenses/CC-BY-4.0",
  "dct:rights": "World Bank, GDP per capita (current US$), CC BY 4.0",
  "dcat:version": "2026-12-16",
  "dct:modified": "2026-12-16",
  "dct:temporal": {"@type": "dct:PeriodOfTime",
                   "dcat:startDate": "1960-01-01", "dcat:endDate": "2024-12-31"},
  "dcat:temporalResolution": "P1Y",
  "dcat:landingPage": "https://data.worldbank.org/indicator/NY.GDP.PCAP.CD",
  "dcat:distribution": [{
    "@id": "https://gateway.example.org/dcp/views/worldbank-gdp-per-capita",
    "@type": "dcat:Distribution",
    "dct:title": "gdp_per_capita",
    "dcp:shape": "table",
    "dcp:schema": "https://gateway.example.org/dcp/schemas/worldbank-gdp-per-capita.json",
    "dcp:filter": ["eq", "in", "range"],
    "dcp:rowCount": 16000,
    "dcp:maxPageSize": 1000,
    "dcat:accessURL": "https://gateway.example.org/dcp/query",
    "dcat:accessService": "https://gateway.example.org/dcp/service",
    "dcat:mediaType": "application/json",
    "dct:conformsTo": "https://example.org/spec/dcp/0.1"
  }]
}
```

The service itself is a `dcat:DataService` record:

```json
{
  "@id": "https://gateway.example.org/dcp/service",
  "@type": "dcat:DataService",
  "dcat:endpointURL": "https://gateway.example.org/dcp/query",
  "dcat:endpointDescription": "https://gateway.example.org/dcp/openapi.json",
  "dcat:servesDataset": ["https://gateway.example.org/dcp/datasets/worldbank-NY.GDP.PCAP.CD"]
}
```

The whole server is a `dcat:Catalog` at `/dcp/catalog` (JSON-LD), listing `dcat:dataset` and `dcat:service`. `GET /.well-known/dcp` returns a small JSON-LD pointer to that catalogue and the OpenAPI description. Content negotiation: JSON-LD is the default; Turtle is an optional alternative.

---

## Column schemas

A view points (`dcp:schema`) at a schema document in an existing standard:

| Shape | Schema standard |
|---|---|
| table | **Frictionless Table Schema**: fields with `name`, `type`, `constraints`, `foreignKeys`; types map to XSD (`string`, `integer`, `number`, `boolean`, `date`, `date-time`) |
| nested | **JSON Schema** for the document; dotted paths for filtering |
| rdf | **SHACL** (with RDFS/OWL labels where the endpoint has them) |
| statistical | **SDMX 3.0** data structure definitions and codelists (dimensions vs measures) |
| geospatial | **STAC** items and **GeoJSON** (RFC 7946) geometry, WGS 84 |

Two optional per-field additions cover what the schema standards do not: `role` (`entity`, `time`, `measure`, `unit`, `geometry`, `link`) and `unit` (a UCUM code). Links between views use Frictionless `foreignKeys` where possible; in graph and RDF shapes the edge's `source`/`target` or the triple's `subject`/`object` names the linked field.

Example table schema:

```json
{
  "resource": "https://gateway.example.org/dcp/views/worldbank-gdp-per-capita",
  "fields": [
    {"name": "country", "type": "string", "role": "entity"},
    {"name": "year", "type": "integer", "role": "time"},
    {"name": "value", "type": "number", "role": "measure", "unit": "USD"}
  ],
  "primaryKey": ["country", "year"]
}
```

---

## The modular part: three plug-in adapters

A dataset is assembled from three small pieces. Any piece can be swapped without touching the core.

### 1. Connection adapter — how to reach the store

| Adapter | Reaches |
|---|---|
| `http` | A web API or a file over HTTPS |
| `file` | A local or cloud file: CSV, JSON, JSONL, Parquet, GeoJSON, ZIP |
| `sql` | A SQL database: Postgres, SQLite, DuckDB, MySQL (read-only) |
| `sparql` | A SPARQL 1.1 endpoint |
| `graph` | A property-graph database (read-only) |
| `document` | A document store (read-only) |

Small dialect adapters know common API families: `sdmx` (official statistics), `ckan` and `socrata` (government portals), `stac` (map and satellite catalogues), `odata`.

### 2. Shape adapter — how the data is laid out

| Shape | What it exposes | How a query maps |
|---|---|---|
| **table** | One view: the rows as they are. Covers CSV, SQL tables, Parquet, most REST lists. | Filters become SQL `WHERE`, API parameters, or a local filter. |
| **nested** | One view per collection of documents. Columns are dotted paths (`address.city`); nested values come back as JSON. | Filters apply to dotted paths; select can return a sub-object. |
| **rdf** | A view of triples: `subject`, `predicate`, `object`, optional `graph`. | Filters on subject, predicate, object or graph; the adapter turns them into SPARQL patterns. |
| **graph** | A `nodes` view (id, type, label, properties) and an `edges` view (source, relation, target, properties). | Filters on node or edge properties; source and target link to nodes. |

Nothing is flattened without saying so: a nested document stays JSON unless the shape adapter declares separate columns; a triple stays a row of four values.

### 3. Metadata adapter — how to read the description

| Adapter | Reads from | Produces |
|---|---|---|
| SQL catalogue | `information_schema`, column types, keys | DCAT + Frictionless |
| File schema | Parquet/Arrow schema, CSV header and types | DCAT + Frictionless |
| JSON Schema / OpenAPI | Field names, types, required fields | DCAT + JSON Schema |
| DCAT / DCAT-AP / DCAT-US | Catalogue records | DCAT (pass-through) |
| schema.org/Dataset | Web page metadata | DCAT (mapped) |
| CKAN / Socrata | Portal metadata APIs | DCAT (mapped) |
| SDMX | Data structure definitions, codelists | DCAT + SDMX |
| STAC | Collection and item metadata | DCAT + STAC |
| RDF schema | RDFS/OWL labels, SHACL shapes | DCAT + SHACL |
| Hand-written | A short YAML or JSON file | DCAT |

Every metadata adapter produces the same DCAT record. It may keep the original record unchanged in a `raw` field. Undocumented fields are marked unknown, not guessed.

---

## The query and the result

A query names a view, columns, filters, an order, a limit and an optional cursor. The filter list is deliberately short: `eq`, `ne`, `in`, `gt`, `gte`, `lt`, `lte`, `contains`, `isNull`, `bbox`. Dotted names work for nested data.

```json
POST /dcp/query

{
  "view": "worldbank:NY.GDP.PCAP.CD#gdp_per_capita",
  "select": ["country", "year", "value"],
  "filter": {"country": {"in": ["USA", "DEU", "JPN"]},
             "year": {"gte": 2010, "lte": 2023}},
  "order": ["country", "year"],
  "limit": 100
}
```

```json
{
  "columns": [{"name": "country", "type": "string"},
              {"name": "year", "type": "integer"},
              {"name": "value", "type": "number"}],
  "rows": [["DEU", 2023, 52745.6], ["JPN", 2023, 33834.4], ["USA", 2023, 81695.0]],
  "rowCount": 42,
  "next": null,
  "receipt": {
    "dataset": "worldbank:NY.GDP.PCAP.CD",
    "publisher": "World Bank",
    "sources": ["https://api.worldbank.org/v2/country/USA;DEU;JPN/indicator/NY.GDP.PCAP.CD?format=json&date=2010:2023"],
    "fetchedAt": "2026-12-28T15:55:00Z",
    "licence": {"id": "CC-BY-4.0", "url": "https://spdx.org/licenses/CC-BY-4.0",
                "commercial": true, "shareAlike": false},
    "credit": "World Bank, GDP per capita (current US$), CC BY 4.0",
    "changes": [],
    "canonical": "https://gateway.example.org/dcp/q/9f2c",
    "cache": "miss"
  }
}
```

- **Paging** uses the standard `Link` header: `Link: <…>; rel="next"` (RFC 8288), with the same value in the body.
- **Caching** uses HTTP `ETag` and `Cache-Control` (RFC 9110); a result has a canonical GET link that returns the same rows while the cache lasts.
- **Big results** use streaming (`application/x-ndjson`, Arrow IPC) or a bulk `dcat:Distribution` link. Media types are IANA-registered: `text/csv`, `application/json`, `application/geo+json`, `application/vnd.apache.parquet`, `application/x-ndjson`.
- **Receipt** uses W3C **PROV-O** terms: `prov:used` for the source addresses, `prov:generatedAtTime` for the fetch time, `prov:wasAttributedTo` for the publisher, `prov:wasDerivedFrom` for the dataset; the licence is `dct:license`.

### Errors use RFC 9457

A refusal is a standard HTTP problem document (`application/problem+json`), with a short code:

```
HTTP/1.1 403 Forbidden
Content-Type: application/problem+json

{
  "type": "https://gateway.example.org/errors/licence-denied",
  "title": "Licence does not allow commercial use",
  "status": 403,
  "detail": "This dataset is CC BY-NC 4.0 and the request requires commercial use.",
  "code": "licence-denied"
}
```

Codes: `dataset-not-found`, `field-unknown`, `filter-not-allowed`, `invalid-query`, `licence-denied`, `auth-required`, `rate-limited`, `too-large`, `ambiguous-entity`, `upstream-unavailable`, `not-offered`.

---

## Standards reused (and nothing invented twice)

| Need | Standard |
|---|---|
| Dataset and catalogue metadata | W3C **DCAT 3** (JSON-LD); profiles DCAT-AP 3, DCAT-US 3, GeoDCAT-AP |
| Search-engine discovery | **schema.org/Dataset** (mapped from DCAT) |
| Column schema, tables | **Frictionless Table Schema** (CSVW-compatible) |
| Document schema | **JSON Schema** |
| RDF schema | **RDFS / OWL / SHACL** |
| Query language for RDF (inside the adapter) | **SPARQL 1.1** |
| Statistical data and metadata | **SDMX 3.0** |
| Geospatial metadata and items | **STAC**; **GeoJSON** (RFC 7946); WGS 84 / OGC CRS84 |
| Scalar types | **XSD** datatypes |
| Dates, durations, timestamps | **ISO 8601**; RFC 3339 |
| Units and currencies | **UCUM**; ISO 4217 |
| Languages and countries | **BCP 47**; ISO 3166-1/-2; UN M49 |
| Licences | **SPDX** identifiers and URIs; ODRL optional |
| Provenance | W3C **PROV-O** |
| HTTP errors | **RFC 9457** Problem Details |
| Paging and links | **RFC 8288** Web Linking |
| Caching | RFC 9110 / 9111 (`ETag`, `Cache-Control`) |
| Media types | **IANA** |
| Service description | **OpenAPI 3.1** |
| Assistant integration | **MCP** bridge |

---

## Rules, in one place

1. **Read only.** Querying never changes anything.
2. **Use the standard word.** Dataset metadata is DCAT 3. Table schemas are Frictionless. RDF shapes are SHACL. Licences are SPDX. Do not rename them.
3. **Five extra terms at most.** `dcp:shape`, `dcp:filter`, `dcp:schema`, `dcp:rowCount`, `dcp:maxPageSize` — and only where no standard covers the need.
4. **Only declared filters.** The client sends filters, not SQL, SPARQL or code. The adapters translate.
5. **No invented fields or names.** Unknown gives an error. Ambiguous gives choices ("Congo, Rep. or Congo, Dem. Rep.?").
6. **No silent conversions.** A different unit or definition is a different view; any change is listed in the receipt.
7. **Every result has a receipt** tied to the DCAT licence block. A client can require commercial use or refuse share-alike before any read happens.
8. **No login by default.** A free key only when declared. No payment anywhere.
9. **The client never supplies a web address.** The server calls only sources on its own list.
10. **Only open sources.** In the work behind this spec, 113 sources passed an open-licence test and 23 did not; exclusions stay listed with reasons.

---

## What is deliberately left out

- Writes, server-side joins, arbitrary SQL from clients.
- Graph path syntax in the core (neighbours = filter the edges view; a path can be a ready-made view).
- Scraping, paid sources, non-open licences.
- Replacing MCP. MCP is how assistants call tools; this is how data is asked for.

---

## How it gets built

- **Week 1 — the core.** DCAT 3 descriptor, catalogue, describe, query, receipt. `http` and `file` connections; `table` and `nested` shapes; SQL-catalogue and JSON-Schema metadata adapters. Three sources: World Bank, Eurostat, OpenAlex. 20 test questions. Done when all three answer through the same calls and validate against the DCAT shape (for example with a DCAT validator or SHACL check).
- **Weeks 2–3 — the rest of the adapters.** `sql`, `sparql`, `graph`, `sdmx`, `ckan`, `socrata`; `rdf` and `graph` shapes; Frictionless and SHACL schemas. 12 to 15 sources. 50 test questions. Done when no non-open source is admitted and every excluded one refuses with a reason.
- **Weeks 4–6 — the edges.** Paging with `Link`, cache, bulk distributions, search, streaming, the MCP bridge, an OpenAPI file. 100 test questions. Done when at least 90% are answered or correctly refused, and none are silently wrong.
- **Then choose.** Keep the gateway private, or publish the spec and code so other sites can offer the same views.

---

## Addendum (draft): asking questions and searching the metadata graph

*This addendum describes an additive, locally implemented workflow. Nothing in it is deployed or live-verified. Revision 3 above is unchanged; where the two differ, this section describes the new question flow, while existing routes keep their current behaviour.*

### Ask a question

`POST /dcp/questions` accepts `{ "question": "…" }` (1–500 characters, English baseline), optionally `context` (session-only slots and `threadId`, at most 4 KB) and `source.candidateId` to choose a previously returned source. There is no GET form: `GET /dcp/questions`, with or without query parameters, returns `405 invalid-query`. Question text is never logged, cached, placed in a URL or embedded in a replay token. The response omits the raw question; the client keeps the thread in memory only.

The flow is: parse → metadata search (`search_nodes`) → node detail (`get_node`) for candidates → suitability scoring → licence preflight and validation → row retrieval → calculation. A search hit or rank never proves eligibility or queryability.

Answers (`outcome: "answered"`) carry the table and evidence: publisher, dataset, exact resource, period, filters, calculation and parameters, ties, retrieval time, licence and credit, limitations, changes, and a reproducible query. Non-answers carry no figures and explain what was tried: `clarification`, `empty`, `partial`, `no-qualifying-rows`, `source-unavailable`, `unsupported-by-available-data`, `ineligible-licence`, `not-found-in-searchable-sources`. A truncated, partially covered or loss-detected table returns `partial` with known coverage rather than a complete figure. Client-side `loading` precedes the response.

**Licence evidence.** A licence passes only when confirmed open and allowing commercial use (disclosed attribution/share-alike is allowed). Unknown or general terms and non-commercial terms return `ineligible-licence` before any row is fetched; the metadata record stays visible and no substitute geography is used. Record-level terms never silently fill a missing distribution licence; publisher evidence and original-language literals are preserved.

**Replay.** `GET /dcp/questions/replay/{token}` is a semantic replay, separate from cached responses. It decodes a versioned token (≤ 8 KB, structured scope and digests, no raw question or arbitrary URL/code), re-resolves the registered publisher origin, re-runs licence preflight, fetches fresh rows (bypassing cached rows), revalidates and recomputes. It reports `replayStatus` of `unchanged`, `changed` or `unavailable`, lists differences or reasons, keeps `originalRetrievedAt` visible, and returns `cacheStatus: "miss"` for its fresh retrieval.

### Two metadata functions

The semantic layer and the UI share two POST-only functions (also exposed at `POST /dcp/search_nodes` and `POST /dcp/get_node`, with OpenAI-style schemas in `specs/001-open-data-questions/contracts/node-tools.json`). Neither fetches or returns publisher rows, neither validates eligibility or sets `queryable`, and the question flow uses these same functions rather than a separate retrieval path.

```json
// search_nodes({ query, filters?, limit?, cursor? })
{"query": "jobless rate", "filters": {"kinds": ["concept", "distribution"], "sources": ["open.canada.ca"]}, "limit": 5}
```

`query` is 1–500 characters and limited to 32 tokens; `limit` is 1–50 (default 10); `filters` is a flat object with optional `kinds`, `sources`, `conceptIds`, `conceptTypes`, `mappingRelations`, `licenceStatuses`, `formats`, `language`; `cursor` is an opaque base64url page cursor. Hits are compact (`nodeId`, `kind` in `concept|dataset|distribution|field`, `label`, `labelLang`, `rank`, `why`) with per-source status, named gaps and an opaque snapshot handle. Ranking is deterministic: BM25 lexical + sparse cosine over evidence-backed ontology concept IDs + depth-1 typed graph expansion, fused with reciprocal rank fusion `k = 60` and a `nodeId` tie-break. Related concepts are distinct, never synonyms (`jobless rate` maps to `measure:unemployment-rate`, not `measure:quasi-jobless-households`). Live metadata search, when triggered, is bounded to Data.gov, data.europa.eu and Open Canada; StatCan is offline-only and the local registry is never live-searched.

```json
// get_node({ nodeId, snapshot, cursor? })
{"nodeId": "distribution:socrata:emf8-vmuy", "snapshot": "s1.idx-v1-3f9a2c1b7d4e5f60"}
```

`nodeId` and `snapshot` (the handle from `search_nodes`) are required; there is no filter, URL, depth or bulk parameter. It returns the node's metadata and all seven mapping types (including explicit `unresolved` entries, evidence quotes, and `declared` versus metadata-only `observed` provenance) and every directly attached inbound/outbound edge at depth 1, never recursive. Edge pages are lossless, fixed at 100, with exact full-scope counts. Completeness is only for the published snapshot plus any session overlay, never for a publisher's live catalogue.

Errors are RFC 9457 problem documents; new codes are `invalid-handle`, `node-not-found` and `snapshot-expired`. Snapshots are immutable and content-addressed; live-only nodes sit in an expiring public-metadata overlay (≤ 900 s, ≤ 100 nodes, ≤ 500 edges, ≤ 256 KiB). When a snapshot or overlay expires, `get_node` returns `409 snapshot-expired` with a `retrySearch` hint, never `node-not-found` or stale data. If the overlay cannot be written, live-only hits are omitted and disclosed as `overlay-unavailable`.

### Index, coverage and cache

- The public metadata index (`public/index/v1/`, `public/ontology/v1/scheme.jsonld`) holds harvested publisher metadata, lookup postings, concept mappings and evidence only — no rows, secrets or user questions. External portals are stratified samples (200–500 target, ≤ 3,000/source) and the local registry is exhaustive; samples are not proof of absence.
- Run `npm run harvest` to build both metadata and its immutable graph, then `npm run harvest:check` to validate both. Use `node scripts/build-nodes.mjs` and its `--check` switch for graph-only operations. Harvester output never auto-edits the app or scripts.
- Mapping coverage is reported per concept type and distinguishes entries (which may be `unresolved`) from validated `same`/`related` mappings. Manifest coverage, failures, drops, staleness and gaps are visible in `GET /dcp/questions/manifest` and in search `sources`/`gaps`; missing or corrupt index files trigger live fallback rather than a 500.
- Row caches last at most 1 h (bounded by source `Cache-Control`, skipping `no-store`/private), are keyed by a versioned canonical URL only, and preserve `truncated` and the original `retrievedAt`. Question responses are never edge-cached; replay bypasses cached rows.
- Question and node-tool bodies are limited (64 KB question, 16 KB search, 4 KB detail), strictly validated, and unknown fields are rejected. Upstream fetches use registered public publisher origins only, HTTPS, literal-address/DNS/redirect checks as defence in depth (not a claim that DNS alone prevents SSRF), tabular content-type allowlists, 12 MiB / 50,000-row / 60-column caps, 15 s per fetch and 25 s overall. The semantic flow never accepts a client-supplied URL. Only `POST /dcp/open` accepts an explicit resource URL. It requires HTTPS on port 443, checks for public DNS addresses and revalidates up to three redirects, one hop at a time. Legacy `/dcp/search` retains its existing catalog search behavior.

---

## Questions for you

1. **DCAT as the description.** Confirm DCAT 3 JSON-LD as the canonical dataset record (with DCAT-AP 3 / DCAT-US 3 profiles and a schema.org copy for Google).
2. **Views as distributions.** Is representing a queryable view as a `dcat:Distribution` served by a `dcat:DataService` (with the five `dcp:` extras) the right shape — or would you rather have a separate `dcp:View` class?
3. **Column schema.** Frictionless Table Schema for tables, JSON Schema for documents, SHACL for RDF, SDMX for statistics, STAC for geospatial — with only `role` and `unit` as extras. Agreed?
4. **Wire format.** Ordinary HTTP GET/POST with JSON, a `Link` header for paging, and RFC 9457 for errors; JSON-RPC 2.0 only as an optional binding.
5. **Name and first sources.** DCP (or another name), and which 12 sources for the first release.

---

## Small glossary

- **DCAT** — the W3C standard for describing datasets and catalogues (version 3, 2024). DCAT-AP and DCAT-US are regional profiles.
- **JSON-LD** — JSON that carries a `@context`, so it reads as linked data.
- **Distribution** — in DCAT, one way to get a dataset (a file, an API, a feed).
- **DataService** — in DCAT, an API endpoint that serves datasets.
- **Frictionless Table Schema** — an open standard for describing the columns of a table.
- **SHACL** — the W3C language for describing the shape an RDF graph must have.
- **SDMX** — the standard for official statistics (dimensions, measures, codelists).
- **STAC** — the standard for listing map and satellite items.
- **SPDX** — the standard list of licence identifiers (e.g. `CC-BY-4.0`).
- **PROV-O** — the W3C vocabulary for provenance (what was used, when, by whom).
- **RFC 9457** — the standard for HTTP error bodies ("problem details").
- **View** — our word for a queryable table inside a dataset; in DCAT it is a distribution.
- **Adapter** — a small module handling one kind of difference: connection, shape or metadata.
- **MCP** — the Model Context Protocol, a standard way for AI assistants to use tools.
