# Contract: Metadata Index Shards, Lookup, and SKOS Ontology

**Feature**: `001-open-data-questions` | **Date**: 2026-12-28 | **Status**: Gate 2 design, reconciled with catalog findings and fixed decisions.

Generated artifacts live under `public/index/v1/` and `public/ontology/v1/` and are served by the existing `ASSETS` binding. They contain metadata, lookup postings, and concept mappings only — never source data rows, secrets, credentials, cookies, or raw user questions. Paths are fixed for schema version 1; breaking changes use a new version path and `schemaVersion`. No database or runtime write store is added.

## 1. Harvester command and refresh

```bash
# Build metadata-only shards, per-source lookup files, and manifest from configured catalogs
node scripts/harvest-index.mjs \
  --config data/harvest-sources.json \
  --ontology data/ontology.json \
  --out public/index/v1 \
  [--now 2026-12-28T00:00:00Z] \
  [--fixture test/fixtures/harvest] \
  [--sample-target 500] \
  [--max-records 3000]

# Validate an existing build (schema, bounds, hashes, lookup refs, sampling/gaps, no rows/secrets)
node scripts/harvest-index.mjs --check --out public/index/v1 --ontology data/ontology.json

# Publish the SKOS JSON-LD view
node scripts/harvest-index.mjs --ontology data/ontology.json --ontology-out public/ontology/v1/scheme.jsonld
```

- Repeatable, deterministic Node ES module (no dependencies): same inputs, `--now`, and recorded sample seed produce byte-identical manifest, shard, and lookup files; records sorted by `MetadataRecord.key`; posting refs sorted; object keys serialised in fixed order.
- **Stratified real sample.** Each external portal (`data.gov`, `data.europa.eu`, `open.canada.ca`, `statcan`) harvests a deterministic stratified sample of real catalog records with a target of **200–500 records per portal** (`--sample-target`, default 500, constrained to 200–500) and a hard cap of **3,000 records/source**. Small sources exhaust naturally: harvest all available records and report the shortfall as a gap; never pad with fixtures or synthetic records. Stratification uses only publisher-declared facets that actually exist (theme/sector, format/tabular kind, publisher/organization, recency bucket, language, geographic coverage), with deterministic selection from a recorded seed; per-stratum available/sampled counts are published. `registry` is included in full from `src/registry.js` (datasets/views as records/distributions), not sampled.
- **Source-native paging.**
  - `data.gov`: cursor pagination via opaque `after`; forward-only, never rewind, reset, or replay an earlier cursor within a run, and never synthesise numeric offsets. Stop at target, page cap, or absent `after`; an expired/missing cursor before target is a recorded gap.
  - `open.canada.ca` (CKAN): `package_search` with `start`/`rows` offsets and total `count`, deterministic sort, bounded pages.
  - `data.europa.eu`: search API `page`/`limit`, bounded pages, recorded total count.
  - `statcan`: WDS `getAllCubesListLite` is a full cube snapshot (~5 MB) with no server-side filter/paging, so the harvester fetches it **offline only** and selects the stratified subset locally. Runtime live StatCan search is enabled only if config declares a real bounded targeted endpoint (documented and probe-verified); otherwise live search records `no-bounded-live-endpoint` and never fetches the full snapshot.
  - `registry`: complete local source.
- **Caps and disclosure.** ≤ 3,000 records/source, ≤ 500 records and ≤ 1,048,576 UTF-8 bytes per shard, ≤ 512 KiB per-source lookup file, ≤ 20 distributions per record, ≤ 200 postings per lookup key, ≤ 8 shards fetched per query. Per-source fetch timeout ≤ 20 s. The harvester never fetches distribution data rows. Every dropped record/field/URL/distribution is counted in the manifest `drops` with a reason code; every sampling shortfall, paging stop/failure, missing catalog total, skipped live endpoint, or corrupt source is listed in `gaps`. Silent truncation is forbidden.
- **Deterministic dedup and upserts.** Identity follows `contracts/retrieval-and-scoring.md` §6. Repeated records across pages, sources, or refreshes upsert by canonical record/distribution key. Inputs are ordered deterministically by `(sourceOrder, canonicalKey, rawSourceId)`; first wins core scalars, while keywords/language variants are unioned and sorted, and each source's licence claim and raw literals are retained in provenance. Distinct licence claims are never collapsed into one, and duplicate rows are never summed. Manifest reports added/updated/unchanged/removed/duplicate-merged counts.
- **Source literals, languages, and licences.** Preserve verbatim publisher titles, descriptions, keywords, aliases, and labels in their original language(s) with BCP 47 tags where publisher supplies them; never translate, transliterate, or overwrite source literals, and retain all supplied language variants. Source aliases and mapping evidence keep the original-language quote plus `quoteLanguage`. Licences are kept distinct per source metadata, record, and distribution: distribution licence claims are never inherited from the record or merged across duplicate catalogs.
- **No rows or secrets.** Shards, lookups, and manifest contain metadata/postings only — no source data rows, table values, API keys, auth headers, cookies, raw user questions, or secrets. Only public catalog metadata endpoints are requested.
- **Refresh.** Local build plus normal deployment authorization; stale, sampled-partial, gapped, or incomplete index triggers live fallback. Reverting a refresh restores prior manifest/shards/lookups (no runtime migration).
- **Node snapshot artifacts.** Each build also emits the immutable node snapshot under `public/index/v1/snapshots/<snapshotId>/` (node records, sparse concept vectors, deterministic adjacency pages, and a `node-manifest.json` file inventory; §4.1). `--check` validates counts, hashes, edge inventory, and lossless pagination.

## 2. Manifest (`public/index/v1/manifest.json`)

```json
{
  "schemaVersion": 1,
  "indexVersion": "v1",
  "fixture": false,
  "generatedAt": "2026-12-28T00:00:00Z",
  "ontology": { "version": "1.0.0", "sha256": "<64 hex>" },
  "sample": {
    "targetPerPortal": 500,
    "maxPerSource": 3000,
    "seed": "v1-2026-12-28",
    "strata": ["theme", "format", "publisher", "recency", "language", "geography"]
  },
  "totalRecords": 412,
  "sources": [
    {
      "source": "open.canada.ca",
      "catalogUrl": "https://open.canada.ca/data/en/dataset",
      "apiKind": "ckan",
      "metadataLicence": { "rawId": "ca-ogl-lgo", "url": "https://open.canada.ca/en/open-government-licence-canada" },
      "harvestedAt": "2026-12-28T00:00:00Z",
      "stalenessDays": 7,
      "target": 500,
      "catalogTotal": 124000,
      "records": 412,
      "sampled": 412,
      "exhaustive": false,
      "strata": [
        { "facet": "theme", "value": "society", "available": 4100, "sampled": 50 }
      ],
      "paging": { "mode": "ckan-start-rows", "pages": 9, "exhausted": false, "rewound": false },
      "status": "partial",
      "failures": [],
      "gaps": [
        { "code": "sample-shortfall", "message": "target 500, sampled 412", "requested": 500, "sampled": 412 }
      ],
      "drops": [],
      "duplicates": { "groups": 3, "recordsMerged": 3 },
      "liveSearch": { "available": true, "paging": "ckan-start-rows", "bounded": true }
    }
  ],
  "lookup": {
    "schemaVersion": 1,
    "maxPostingsPerKey": 200,
    "maxShardsPerQuery": 8,
    "files": [
      {
        "source": "open.canada.ca",
        "path": "/index/v1/lookup/open-canada.json",
        "bytes": 18234,
        "sha256": "<64 hex>",
        "conceptKeys": 212,
        "tokenKeys": 1804,
        "cappedKeys": []
      }
    ]
  },
  "shards": [
    {
      "shardId": "open-canada-0001",
      "source": "open.canada.ca",
      "recordCount": 412,
      "bytes": 184320,
      "sha256": "<64 hex>",
      "path": "/index/v1/shards/open-canada-0001.json"
    }
  ]
}
```

Rules:

- `schemaVersion` is exactly `1`; `indexVersion` `v1` matches the path. `fixture` is `true` only for test builds; public index checks reject `fixture: true`.
- `totalRecords` equals the sum of `shards[].recordCount` and the sum of source `records`; every shard file exists, parses, matches `bytes` and `sha256`, and has `schemaVersion: 1`.
- Every configured source has an entry with `target`, `catalogTotal` (or null plus `catalog-total-unknown` gap), `sampled`, `exhaustive`, `strata`, `paging`, `status` (`complete|partial|failed|skipped`), `failures`, `gaps`, `drops`, `duplicates`, and `liveSearch` capability. External targets are 200–500; registry is exhaustive; records < target or catalogTotal > sampled is a disclosed gap/partial state, never treated as proof of absence. `paging.rewound` must be `false`; `data.gov` paging mode is cursor-after.
- Harvest failures, gaps, and drops are listed with safe error detail and do not abort other sources. A failed/skipped source remains discoverable and triggers live fallback if in scope.
- `ontology.sha256` matches the generated SKOS file bytes. Every per-source lookup file exists, parses, matches `bytes`, `sha256`, and `schemaVersion`, and its `cappedKeys` are disclosed.
- `nodeSnapshot` is required additive metadata: `{schemaVersion: 1, nodeCount, edgeCount, mappingCount}`. `snapshotId = "idx-" + indexVersion + "-" + first16Hex(sha256(exact manifest.json bytes))`; any manifest change yields a new ID and directory. The node snapshot's `node-manifest.json` lists `{kind, path, bytes, sha256, count}` for every file under `snapshots/<snapshotId>/`; each matches size/hash and is immutable; unlisted files are ignored.
- A shard or lookup file not listed in the manifest is ignored. A missing/unreadable listed shard or lookup is an index gap (live fallback) and must not produce a 500.

## 3. Shard (`public/index/v1/shards/<shardId>.json`)

```json
{
  "schemaVersion": 1,
  "shardId": "open-canada-0001",
  "source": "open.canada.ca",
  "records": [
    {
      "key": "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
      "source": "open.canada.ca",
      "publisherId": "d4935570-ff39-d216-3500-c8d1de513dc2",
      "language": "en",
      "title": "…",
      "description": "…",
      "publisher": "…",
      "landing": "https://open.canada.ca/data/en/dataset/d4935570-ff39-d216-3500-c8d1de513dc2",
      "keywords": ["…"],
      "themes": [],
      "modified": "2025-…",
      "harvestedAt": "2026-12-28T00:00:00Z",
      "rawSourcePath": "https://open.canada.ca/data/api/3/action/package_show?id=…",
      "localizedMetadata": [
        { "language": "fr", "title": "…", "description": "…", "keywords": ["…"] }
      ],
      "provenance": [
        { "source": "open.canada.ca", "rawSourcePath": "…", "publisherId": "…", "licenceClaim": { "…": "own claim" } }
      ],
      "licenceClaim": {
        "rawId": "ns-oglns",
        "rawLabel": "Open Government Licence – Nova Scotia",
        "rawLanguage": "en",
        "normalizedId": "ns-oglns",
        "url": "https://support.novascotia.ca/services/open-data-portal-licence",
        "commercial": true,
        "shareAlike": false,
        "status": "confirmed-open",
        "evidenceUrl": "https://support.novascotia.ca/services/open-data-portal-licence",
        "evidenceNote": "…",
        "checkedAt": "2026-12-28T00:00:00Z"
      },
      "conceptMappings": {
        "measure": [{ "conceptType": "measure", "relation": "same", "conceptId": "measure:name-count", "evidence": { "quote": "…", "quoteLanguage": "en", "sourcePath": "description", "retrievedAt": "2026-12-28T00:00:00Z" }, "confidenceRule": "lexicon-exact-v1" }],
        "dimension": [{ "conceptType": "dimension", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
        "unit": [{ "conceptType": "unit", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
        "geography": [{ "conceptType": "geography", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
        "period": [{ "conceptType": "period", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
        "population": [{ "conceptType": "population", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
        "rowMeaning": [{ "conceptType": "rowMeaning", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }]
      },
      "distributions": [
        {
          "key": "socrata:emf8-vmuy",
          "recordKey": "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
          "language": "en",
          "title": "…",
          "description": "…",
          "format": "CSV",
          "mediaType": "text/csv",
          "url": "https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD",
          "accessUrl": "https://data.novascotia.ca/…",
          "modified": "…",
          "licenceClaim": { "…": "distribution or publisher-confirmed licence evidence; never inherited" },
          "columns": [],
          "conceptMappings": {
            "measure": [{ "conceptType": "measure", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
            "dimension": [{ "conceptType": "dimension", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
            "unit": [{ "conceptType": "unit", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
            "geography": [{ "conceptType": "geography", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
            "period": [{ "conceptType": "period", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
            "population": [{ "conceptType": "population", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }],
            "rowMeaning": [{ "conceptType": "rowMeaning", "relation": "unresolved", "conceptId": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1" }]
          },
          "tabularHint": "tabular"
        }
      ]
    }
  ]
}
```

Mapping rules:

- Every record and every distribution has all seven keys in `conceptMappings`, each with a non-empty array; a `not-applicable`/`unresolved` entry is represented explicitly.
- `relation: "same"` or `"related"` requires a valid `conceptId` in the scheme and an evidence quote from that object's own metadata/source path. Quotes are exact original-language publisher text with `quoteLanguage`; translations are never evidence. Distribution mappings are computed independently; dataset mappings never fill distribution gaps.
- `title`/`description`/`keywords` and distribution literals remain verbatim in their source language; when a publisher supplies multiple languages, `localizedMetadata` preserves every variant (BCP 47 tagged; `null` if the publisher gives none) without translating or overwriting. Source aliases follow the same rule.
- `licenceClaim` is the object's own claim; distinct licence claims across distributions, records, and duplicate catalog sources are kept separately in `provenance` and never inherited or merged.
- No source rows, no inferred values, no question strings, no secrets, and no model-generated labels are stored in shards.
- `DistributionRecord.url` is HTTPS when present; old/dead URLs remain as metadata (they are not fetched during harvest) and are handled by runtime safe fetch/recovery.

## 4. Compact per-source lookup (`public/index/v1/lookup/<source>.json`)

```json
{
  "schemaVersion": 1,
  "indexVersion": "v1",
  "lookupVersion": "1",
  "source": "open.canada.ca",
  "concepts": {
    "measure:unemployment-rate": [[0, 12, 3], [1, 4, 0]],
    "measure:quasi-jobless-households": [[1, 4, 1]]
  },
  "tokens": {
    "unemployment": [[0, 12, 3], [1, 4, 0]],
    "jobless": [[0, 12, 3], [1, 4, 1]]
  },
  "cappedKeys": [
    { "kind": "token", "key": "population", "kept": 200, "total": 417 }
  ],
  "counts": { "concepts": 2, "tokens": 2, "postings": 6 }
}
```

- A posting ref is `[shardIndex, recordOrdinal, distributionOrdinal]`: `shardIndex` indexes manifest `shards[]` in order, `recordOrdinal` is sorted position in that shard, and `distributionOrdinal` is sorted position in the record (`-1` = record-level mapping, used only for record discovery credit). Refs are unique and sorted; mapping relation (`same`/`related`) is read from the shard after fetch.
- `concepts` contains keys for every canonical concept ID appearing as a `same` or `related` mapping on a record or distribution. `tokens` contains normalized lexical tokens extracted only from publisher metadata (title, description, keywords, distribution title/description, declared column names, source aliases) in all preserved languages; never from source rows. Normalization is deterministic Unicode NFKC + case-folding + split on non-alphanumeric; no stemming, translation, or transliteration.
- Each lookup file is metadata-only and ≤ 512 KiB (524,288 bytes). Postings per key are capped at 200 in deterministic ref order; any capped key is listed in `cappedKeys` with its original total. If a file would exceed the byte cap after capping, the build fails `--check` rather than silently emitting an unbounded file.
- Runtime reads only the manifest-listed lookup files for in-scope sources, resolves query concepts via ontology labels/aliases plus bounded query tokens (≤ 32 distinct tokens), unions/dedups refs, evaluates at most 200 candidate refs and fetches at most 8 referenced shards. It never scans every shard and uses no DB. Missing/corrupt lookup files, capped keys, candidate-cap hits, or shard-fetch-cap hits are explicit gap reasons that trigger live fallback (`contracts/retrieval-and-scoring.md` §4); an absent lookup key is not proof of absence. These caps bound suitability/ranking lookup only; `get_node` uses the deterministic adjacency index in §4.1 with exact counts and lossless cursors, not these ranking caps.

## 4.1 Node snapshot, hybrid node-search index, and adjacency index

- **Immutable node snapshot.** From the manifest records, ontology, and mappings the harvester writes `public/index/v1/snapshots/<snapshotId>/` with deterministic sorted files: compact node records; sparse concept vectors; adjacency pages; and `node-manifest.json` listing the files and checksums. `snapshotId = "idx-" + indexVersion + "-" + first16Hex(sha256(exact manifest.json bytes))`; file paths in `node-manifest.json` are relative to that directory. Same inputs and `--now` produce byte-identical files. A rebuild writes a new snapshot directory and manifest; it never edits an existing snapshot. `node-manifest.json` is the authority for node files; unlisted files are ignored. No rows, secrets, raw queries, or question text are stored.
- **Nodes and edges.** Node kinds are `concept` (scheme concept), `dataset` (record), `distribution`, and `field` (declared column/path only). `nodeId` is the stable ASCII `<kind>:<canonicalKey>` from `contracts/node-tools.json`. Every edge endpoint resolves to a node in the same snapshot; cycles are allowed and never recursed.
- **Hybrid node-search index.** The lexical lane uses normalized publisher metadata tokens in all preserved languages with BM25 (`k1=1.2`, `b=0.75`) from the manifest-listed lookup postings only (≤ 200 candidate refs, ≤ 8 shards; capped/absent df disclosed). The semantic lane stores sparse vectors over evidence-grounded ontology concept IDs only, one dimension per concept with an evidence-backed `same` mapping at record, distribution, or field level (concept nodes use their own concept ID); `related`/`unresolved`/`not-applicable` mappings contribute nothing. No dense model or embedding and no title term-frequency-as-semantic is used. The graph lane uses typed ontology, containment, and data-mapping edges. Search expansion is bounded one-hop; RRF/ranking rules are in `contracts/retrieval-and-scoring.md` §1.1.
- **Deterministic adjacency index.** Materialize every direct snapshot relationship in both endpoints' inbound/outbound lists with the canonical edge types: `maps_to` (`same`/`related`), `has_distribution`/`in_dataset`, `has_field`/`in_distribution`, `broader`/`narrower`/`related`, and `duplicate_of` where a duplicate group exists. Every mapping (`same`, `related`, `unresolved`, `not-applicable`) is a `NodeMapping` record with provenance; `same`/`related` also materialize `maps_to` edges, while `unresolved`/`not-applicable` and conflicting claims stay unresolved records with no invented target. Field-level mappings come only from declared column metadata/evidence; observed row mappings are never invented, and unresolved provenance is retained. Edge/mapping IDs are deterministic; inventories are deduplicated, sorted, and exact.
- **Counts and cursor paging.** Each node stores exact inbound/outbound relationship and mapping counts over the full snapshot. Edges are packed into deterministic 100-edge pages (≤ 256 KiB serialized); the opaque cursor binds snapshot identity, nodeId, page offset, and an integrity checksum, is stateless, validated, and lossless. Every page of a high-degree node is reachable in any order; page size is a delivery bound, never a ranking/candidate cap. Index reads expand no node recursively; clients continue by calling `get_node` again.
- **Coverage disclosure.** Adjacency holds every edge recorded in this snapshot, not universal coverage. Harvest metadata caps (for example ≤ 20 distributions/record, declared columns only, per-source 200–500 sample target, and manifest drops/gaps) are disclosed on node results and never silently filled. A mapping absent from the snapshot is not proof of absence.
- **Live-only overlay.** Bounded live metadata fallback may add live-only public catalog nodes/edges/mappings. They are held only in a bounded expiring Worker Cache API overlay at the fixed internal key `https://dcp.invalid/__dcp/overlay/v1/<snapshotId>/<overlayId>` (TTL ≤ 900 s, ≤ 100 nodes, ≤ 500 edges, ≤ 256 KiB), tagged `origin: live` / `indexed: false` / `searchedLive: true`, and never merged into snapshot files. The search response’s `snapshot` object (`handle`, `snapshotId`, `overlay {id, expiresAt, nodeCount, edgeCount}`) names the overlay and expiry. If the snapshot is superseded or the overlay is missing/expired/corrupt/unavailable, `get_node` returns `409 snapshot-expired` with a `retrySearch` hint; the caller reruns `search_nodes`. No rows, raw query text, filters, or identity enter the overlay.
- **`--check`.** Rejects hash/size/count mismatch, missing/dangling/duplicate edges, non-deterministic ordering, missing unresolved provenance, page/count mismatch, mutation under an existing `snapshotId`, fixture data in public output, row/question/secret fields, and `observed` mappings without metadata-only probe provenance.

## 5. SKOS ontology (`data/ontology.json` → `public/ontology/v1/scheme.jsonld`)

JSON-LD uses `@context` with `skos`, `dct`, `schema`/`prov` as needed and only standard terms (no `dcp:` additions). Example:

```json
{
  "@context": {
    "skos": "http://www.w3.org/2004/02/skos/core#",
    "dct": "http://purl.org/dc/terms/"
  },
  "@id": "https://<worker-origin>/dcp/ontology/v1",
  "@type": "skos:ConceptScheme",
  "dct:title": "Open Data Question Concepts",
  "dct:hasVersion": "1.0.0",
  "skos:hasTopConcept": ["https://<worker-origin>/dcp/ontology/v1#measure:population"],
  "skos:Concept": [
    {
      "@id": "https://<worker-origin>/dcp/ontology/v1#measure:population",
      "@type": "skos:Concept",
      "skos:inScheme": "https://<worker-origin>/dcp/ontology/v1",
      "skos:prefLabel": [
        { "@language": "en", "@value": "population" },
        { "@language": "fr", "@value": "population" }
      ],
      "skos:altLabel": [
        { "@language": "en", "@value": "inhabitants" },
        { "@language": "en", "@value": "residents" },
        { "@language": "fr", "@value": "habitants" }
      ],
      "skos:broader": [],
      "skos:narrower": [],
      "skos:related": ["https://<worker-origin>/dcp/ontology/v1#measure:birth-count"]
    }
  ]
}
```

- Concept IDs match `^(measure|dimension|unit|geography|period|population|rowMeaning):[a-z0-9-]+$` and remain stable ASCII identifiers; labels and aliases are language-tagged. `data/ontology.json` stores label entries with language and alias provenance/evidence (source/quote/retrievedAt); JSON-LD carries standard language-tagged labels, with source evidence in standard terms only where emitted (no new vocabulary).
- Synonyms are `skos:altLabel` language-tagged aliases for the same concept; related-but-distinct concepts use `skos:related` and never become synonyms or altLabels.
- **Required distinction test:** `measure:unemployment-rate` has `altLabel` “jobless rate” (same concept), while `measure:quasi-jobless-households` is a distinct concept connected only as `related`/separate. A query “jobless rate” must resolve to `measure:unemployment-rate`; a quasi-jobless-households distribution must never satisfy that measure slot, and literal “jobless” overlap is discovery-only.
- `data/places.json` holds standard place codes/labels (ISO 3166-1 countries, ISO 3166-2 subdivisions for Canada/US, plus standard names such as provinces/states) with preserved multilingual place labels; it is reference vocabulary, not a dataset registry.
- Source data in `data/ontology.json` is versioned; the generated JSON-LD is deterministic and checked against `IndexManifest.ontology.sha256`.

## 6. Index access and coverage reporting

- Runtime loads `/index/v1/manifest.json` via `env.ASSETS.fetch()` on demand, validates schema/hash lazily, reads only in-scope per-source lookup files and shards referenced by bounded lookup results, and reads the computed snapshot directory's `node-manifest.json` and listed files on demand by node ID, section, and cursor. Node search/detail never scans all shards or all adjacency pages; each requested page is bounded and stateless. Parsed shards/snapshots may be cached in module memory; no KV/D1 writes. The only live write is the bounded expiring public-metadata overlay in the Worker Cache API (TTL ≤ 900 s, never rows or question text).
- `GET /dcp/questions/manifest` returns public index metadata: schema/index version, generatedAt, ontology version, per-source sample/target/catalog totals/exhaustive status/strata/paging, harvest failures, gaps/drops/duplicates, shard and lookup counts, node snapshot id/node/edge/mapping counts and metadata-cap disclosure, staleness, live-search availability, and seven-type mapping coverage statistics (100% required for every record and distribution, or explicit `unresolved`/`not-applicable` entries).
- `--check` exits non-zero on: schema/size/count bounds violation, hash/size/total mismatch, lookup ref out of range/unsorted/capped-key mismatch, missing seven-type keys, mapping with missing evidence for `same`/`related`, missing/contradictory sample/gap/drop disclosure, `fixture: true` in public output, `rewound: true` or non-native paging, loss of multilingual source literals/language tags, inherited/merged distinct licence claims, any source-row/secret/question-string field, node snapshot/adjacency violations (§4.1), or the unemployment-rate vs quasi-jobless-households synonym/related violation.