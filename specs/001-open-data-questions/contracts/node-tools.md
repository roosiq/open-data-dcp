# Contract: Two-Function Hybrid Retrieval Tools (`search_nodes`, `get_node`)

**Feature**: `001-open-data-questions` | **Date**: 2026-12-28 | **Status**: Gate 2 proposal, design only. No implementation, deployment, or commits.

Machine-readable OpenAI-compatible tool definitions: [`node-tools.json`](./node-tools.json). This contract owns only the tool surface and its HTTP endpoints. It reuses the index, ontology, scoring, source, privacy, and safe-fetch rules in [`index-and-ontology.md`](./index-and-ontology.md), [`retrieval-and-scoring.md`](./retrieval-and-scoring.md), [`questions-api.md`](./questions-api.md), and `data-model.md`; conflicts resolve in that order. Existing `/dcp/search` is unchanged.

## 1. Tools and routes

| Tool (function name) | Route | Purpose |
|---|---|---|
| `search_nodes` | `POST /dcp/search_nodes` | Hybrid metadata search over indexed nodes plus bounded live metadata and session overlay; returns compact ranked hits and an opaque `snapshot.handle`. |
| `get_node` | `POST /dcp/get_node` | Returns one node with all typed direct inbound/outbound relationships and data mappings, paged for high-degree nodes. |

- Both are async tool calls. Typical flow: a client calls `const result = await search_nodes({query})`, then calls `await get_node({nodeId: hit.nodeId, snapshot: result.snapshot.handle})` for each chosen hit, then repeats `get_node` on returned `nodeId`s to traverse. No response contains raw query text, and no request accepts a URL.
- Routes accept only `POST` with `application/json` (UTF-8). `GET`/other methods return `405 invalid-query` with `Allow: POST`; no query text is read from a query string. Unknown properties are rejected (`400 field-unknown`). Bodies are limited to **16 KiB** (`search_nodes`) and **4 KiB** (`get_node`); larger → `413 too-large`.
- Tool arguments and returned handles are **untrusted input**. Every `nodeId`, `snapshot`, `cursor`, `query`, and filter value is validated strictly against the published schemas before use. `snapshot`, `nodeId`, and `cursor` are opaque handles, never identifiers derived from a client URL.
- Responses are `application/json` and are not stored in the shared edge cache. Operational logs may contain path, outcome/problem code, upstream host, and latency only — never query text, cursor contents, or node evidence quotes.
- No database is added. No source row is fetched by either tool. Neither tool consults `ValidatedMeasure` or sets `reachable`/`queryable`; those remain question-flow facts.

## 2. Node model and stable identities

Kinds are fixed: **`concept`**, **`dataset`**, **`distribution`**, **`field`**.

| Kind | Source in snapshot | Node ID derivation |
|---|---|---|
| `concept` | `data/ontology.json` concept scheme | `concept:<conceptId>` (for example `concept:measure:unemployment-rate`); `<conceptId>` must match `^(measure\|dimension\|unit\|geography\|period\|population\|rowMeaning):[a-z0-9-]+$`. |
| `dataset` | `MetadataRecord` | `dataset:<recordKey>` where `<recordKey>` is exactly the published canonical `MetadataRecord.key` (for example `dataset:open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2`). |
| `distribution` | `DistributionRecord` | `distribution:<distributionKey>` where `<distributionKey>` is exactly the published canonical `DistributionRecord.key` (for example `distribution:socrata:emf8-vmuy`). |
| `field` | One publisher/catalog-declared entry in `DistributionRecord.columns[]`, when non-empty | `field:<distributionKey>#<fieldKey>`; `fieldKey = "f" + sha256(UTF-8(distributionKey + U+0000 + columnOrdinal + U+0000 + columnName))[0..23]`. `columnName` is the exact declared name; `columnOrdinal` is the 0-based published order. No field node is synthesized for an undeclared column. |

- Node IDs are stable within a snapshot and refresh-stable whenever the underlying key/column tuple is unchanged. A `field` node is created only from declared column metadata in the snapshot/overlay; empty `columns[]` means zero field nodes, not invented columns.
- A `nodeId` is valid only if the kind prefix, length (≤ 640), and charset are valid **and** the exact identifier exists in the referenced snapshot/overlay. It is never a URL (`://` rejected). Parsed prefixes are routing hints, not trust.
- **Origin**: `index` (immutable indexed snapshot) or `live` (bounded live catalog metadata held in the session overlay). A live-only node is never assigned an indexed origin.
- **Provenance basis**: every mapping and relationship carries `provenance.basis`:
  - `declared` — asserted in publisher/catalog metadata (indexed snapshot or live catalog response). `provenance` includes `source`, `sourcePath`, and `retrievedAt` when published.
  - `observed` — asserted by a bounded **metadata-only** source probe captured during live search (for example a Socrata view-metadata column list). `provenance.probe` records `{kind: "metadata-only", origin, endpointPath, retrievedAt, status}` and only registered public origins are allowed. `observed` is never row-derived and is never fabricated when no probe ran.
- Source literals, languages, labels, evidence quotes, licence claims, and provenance are preserved verbatim and separately; no translation, overwrite, or claim merging.

## 3. Immutable snapshot and expiring session overlay

- **Indexed snapshot**: one immutable versioned view of the published index. `snapshotId = "idx-" + manifest.indexVersion + "-" + first16Hex(sha256(exact manifest.json bytes))` (for example `idx-v1-3f9a2c1b7d4e5f60`). A published index and its shards are read-only; any refresh that changes manifest bytes produces a new `snapshotId`. No database or write store is used.
- **Snapshot handle** (`snapshot` field in responses, `snapshot` input to `get_node`): `s1.<snapshotId>` for indexed-only, or `s1.<snapshotId>.<overlayId>` when live-only nodes/edges are present. `overlayId` is 22–64 base64url characters from ≥128 random bits and is never derived from query text. Handles match `^s1\.[a-z0-9-]{1,64}(\.[A-Za-z0-9_-]{22,64})?$`; anything else → `400 invalid-handle`.
- **Session metadata overlay**: written through the Worker Cache API under the fixed internal key `https://dcp.invalid/__dcp/overlay/v1/<snapshotId>/<overlayId>` (never a client-supplied URL, never a query in the key). Stored JSON is metadata only:
  - `{v:1, snapshotId, overlayId, createdAt, expiresAt, nodes[], edges[], sourceOutcomes[], caps, checksum}`; TTL ≤ **900 s**, ≤ **100 nodes**, ≤ **500 edges**, ≤ **256 KiB** serialized. TTL is capped at the build constant and never extended by reads.
  - It contains public catalog metadata, labels, evidence quotes, provenance, source IDs, and source statuses only. It contains **no raw query text, no query tokens, no filter echo, no client identity/IP/headers, and no source rows**. `checksum` is a truncated SHA-256 of the canonical payload for corruption detection.
  - Only registered public catalog metadata endpoints from the bounded live-search allowlist can contribute; no arbitrary URL is accepted or stored as a fetch target.
- **Expiry and availability**: `get_node` requires the current served `snapshotId` and, when present, a live, unexpired overlay entry. If the snapshot was superseded, the overlay is missing/expired/corrupt, or Cache API is unavailable at read, return `409 snapshot-expired` with `retrySearch: {tool: "search_nodes", reason: "snapshot-expired"}`. Never report a live-only node as `node-not-found` when its overlay is gone. An indexed-only handle remains valid while its `snapshotId` is the current served snapshot; otherwise `snapshot-expired`.
- **Cursor expiry**: search cursors carrying an overlay handle and all `get_node` cursors expire with that overlay/snapshot (`409 snapshot-expired`). Retry `search_nodes`.
- **Live search write failure**: if live metadata returns nodes that would require an overlay but the overlay cannot be written, omit those live-only hits, keep indexed hits, and disclose `gaps: [{code: "overlay-unavailable", omittedLiveNodes: n}]`. Never return a live `nodeId` that cannot be traversed by `get_node`.
- **Search clean-up**: every indexed or live node in scope is traversable with the same contract; indexed nodes remain reachable from an indexed-only or overlay handle while the snapshot is current.

## 4. `search_nodes`

### Request

`{"query": "...", "filters": {...}, "limit": 10, "cursor": "..."}` — `query` required (trimmed length 1–500; no NUL/control characters), `filters` optional, `limit` optional integer 1–50 (default 10), `cursor` optional base64url ≤ 2048 chars. Unknown properties rejected. `filters` is a flat object with these optional keys; array values are disjunctive, keys are conjunctive, and all are applied to candidate nodes **before** ranking:

| Filter | Type / allowed values | Semantics |
|---|---|---|
| `kinds` | non-empty unique subset of `concept,dataset,distribution,field` | Keep only these kinds. |
| `sources` | 1–20 configured source IDs matching `^[a-z0-9][a-z0-9._-]*$` | Keep nodes whose `source` matches. `concept` nodes have no catalog source and are excluded. |
| `conceptIds` | 1–20 concept IDs matching the ontology ID pattern | Keep nodes that have their own mapping to at least one listed concept. Never satisfied by another node's mapping. |
| `conceptTypes` | non-empty unique subset of the seven concept types | Keep nodes with at least one own mapping of a listed type. |
| `mappingRelations` | non-empty unique subset of `same,related,unresolved,not-applicable` | Keep nodes with at least one own mapping of a listed relation; combined conjunctively with `conceptIds`/`conceptTypes` on the same node. |
| `licenceStatuses` | non-empty unique subset of `confirmed-open,unknown,ineligible` | Keep dataset/distribution nodes whose own `licenceClaim.status` matches; concept/field nodes excluded. |
| `formats` | 1–20 strings, 1–32 chars | Keep distribution nodes whose declared `format` matches under NFKC + case-folding; nodes without format excluded. |
| `language` | BCP 47 tag `^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$` | Keep dataset/distribution/field nodes whose declared metadata language matches, or concept nodes with a preferred label in that language. |

### Hybrid pipeline (deterministic, no dense model, no database)

1. **Normalize**: Unicode NFKC, case-fold, split on non-alphanumeric; no stemming, translation, or transliteration. Cap query tokens at **32**; excess tokens are ignored with gap `query-token-cap`. Tokenization and token extraction use only publisher metadata (title, description, keywords, themes, localized metadata, distribution titles/descriptions/declared columns, field names, concept labels/aliases); never source rows.
2. **Query concept resolution** (`semantic` input): resolve ontology concepts whose `skos:prefLabel`/`skos:altLabel` in any supported language matches a query token n-gram (longest n-gram first, non-overlapping, union of matches). Ambiguous labels contribute all matching concept IDs; cap at **16** concepts and disclose `concept-resolution-cap`. **`skos:related`, `broader`, and `narrower` links are never expanded as synonyms here.** The resulting set is `V(q)`.
3. **Lexical branch (BM25)**: BM25 (`k1=1.2`, `b=0.75`) over each node's own metadata tokens, using manifest-listed lookup postings only and the existing bounded lookup rules: ≤ **200** candidate refs evaluated, ≤ **8** shards fetched, never a full-index scan. `N` is the number of node documents in the filtered snapshot scope; `df` is posting document frequency (capped/absent keys use kept counts, disclosed as `bm25-df-capped`/`lookup-*` gaps). Duplicate terms in a query or labels do not create an additional semantic signal. Ranked list `L_lex`: BM25 score desc, `nodeId` code-point asc; keep top **200**.
4. **Semantic branch (sparse concept cosine)**: independent of BM25 and of term frequency. For node `x` of kind dataset/distribution/field, `V(x)` is the set of concept IDs for which **`x` itself** has a mapping with `relation: "same"` **and** non-empty mapping `evidence` (`quote`, `sourcePath`, `retrievedAt`). Dataset mappings use only the record's own set and never fill a distribution or field vector; distribution mappings never fill a field vector; unresolved, not-applicable, related, and evidence-less mappings are excluded. For a concept node, `V(x) = {its own conceptId}`. Cosine = `|V(q) ∩ V(x)| / sqrt(|V(q)| · |V(x)|)`; if either set is empty, no semantic score. Ranked list `L_sem`: cosine desc, `nodeId` code-point asc; keep top **200**. Related-but-distinct concepts are distinct IDs and score zero unless the query resolves to that exact ID; `jobless rate` resolves to `measure:unemployment-rate`, never `measure:quasi-jobless-households`.
5. **Typed graph expansion**: compute preliminary RRF over `L_lex ∪ L_sem` (`k=60`) to pick at most **10** seed nodes, plus the concept nodes for resolved `V(q)` (≤ 16). Expand **direct edges only, depth 1**, from each seed, never recursively: `maps_to` (`same`, evidence-backed) → `has_distribution`/`in_dataset` → `has_field`/`in_distribution` → `broader`/`narrower` → `related` → `duplicate_of`. Unresolved mappings never expand (no target exists). Per seed ≤ **25** neighbors, ≤ **100** expanded nodes total; relation priority and `nodeId` ascending order pick the bounded subset. A cap hit is disclosed (`graph-expansion-cap`, `expandedNodesIsLowerBound: true`). Expanded neighbors respect all filters. Ranked list `L_graph`: seed preliminary-RRF desc, relation priority desc-as-listed, neighbor `nodeId` code-point asc; keep top **200**.
6. **Fusion**: reciprocal rank fusion, **`k = 60`**: `rrf(node) = Σ_{L ∈ {L_lex, L_sem, L_graph}} 1 / (60 + rank_L(node))`, where `rank_L` is 1-based within branch and a node absent from a branch contributes `0`. Final order: `rrf` desc using full floating-point values, then **`nodeId` code-point ascending**. Display scores rounded to 6 decimals only. No other tie-break, randomness, time term, or model score is allowed.
7. **Unified ranked set and caps**: dedupe by `nodeId`; retain at most **200** ranked nodes; `rank` is 1-based in the final order. If a cap truncated candidate evaluation or ranking, `page.totalMatchedIsLowerBound: true` and named `gaps` are returned (never silent). Deterministic re-execution on the same snapshot, filters, query, and overlay yields identical ranks; cursor pages re-run the pipeline and slice the same order.
8. **Live metadata fallback** (optional, same request): run only through the bounded live metadata channels and triggers analogous to `retrieval-and-scoring.md` §4 — manifest/lookup missing, corrupt, capped, stale, or sampled-partial; no semantic candidate with evidence; or an index gap. Channels: Data.gov (`after` cursor, forward-only), data.europa.eu (`page`/`limit`), Open Canada CKAN (`start`/`rows`); at most **3** portals, ≤ 2 metadata pages each, ≤ 6 s per source, ≤ 8 s live phase. Statistics Canada is offline-only in the snapshot; the local registry is never live-searched. Live search is metadata-only, reuses identity reconciliation, preserves distinct licence claims/literals, and records per-source outcomes. No raw query text is placed in any URL, query parameter, log, or cache key; derive bounded metadata queries only from canonical labels/aliases and concept IDs, or use only allowed source-native cursors. Every live hit has `origin: "live"`, `indexed: false`, `searchedLive: true` and its own source status. Live nodes/edges enter the session overlay (§3) when retained in the candidate scope.

### Response output schema

```json
{
  "version": 1,
  "tool": "search_nodes",
  "snapshot": {
    "handle": "s1.idx-v1-3f9a2c1b7d4e5f60.aQ7xK2m9Pz0Lr4TbU362Sw",
    "snapshotId": "idx-v1-3f9a2c1b7d4e5f60",
    "indexVersion": "v1",
    "generatedAt": "2026-12-28T00:00:00Z",
    "ontologyVersion": "1.0.0",
    "immutableIndexed": true,
    "overlay": {"id": "aQ7xK2m9Pz0Lr4TbU362Sw", "expiresAt": "2026-12-28T19:15:00Z", "nodeCount": 1, "edgeCount": 2}
  },
  "queryHash": "sha256:…",
  "results": [
    {
      "nodeId": "distribution:socrata:emf8-vmuy",
      "kind": "distribution",
      "label": "Nova Scotia baby names",
      "labelLang": "en",
      "rank": 1,
      "why": {
        "branches": {
          "lexical": {"rank": 1, "bm25": 7.214, "matchedFields": ["title", "description"], "matchedTermCount": 2},
          "semantic": {"rank": 1, "cosine": 0.7071, "matchedConceptIds": ["measure:name-count"]},
          "graph": null
        },
        "rrf": {"k": 60, "score": 0.032787}
      },
      "source": "open.canada.ca",
      "origin": "index",
      "indexed": true,
      "searchedLive": false
    }
  ],
  "page": {"limit": 10, "returned": 1, "totalMatched": 1, "totalMatchedIsLowerBound": false, "nextCursor": null, "truncated": false, "capReasons": []},
  "sources": [
    {"source": "open.canada.ca", "indexed": true, "searchedLive": false, "indexStatus": "partial", "exhaustive": false, "sampled": 412, "catalogTotal": 124000, "harvestedAt": "2026-12-28T00:00:00Z", "hits": 1, "gaps": ["sample-shortfall"], "live": {"status": "not-attempted", "hits": 0, "added": 0, "reason": null}}
  ],
  "gaps": []
}
```

| Field | Type / required | Rule |
|---|---|---|
| `version`, `tool` | integer `1`, string `search_nodes` | Required. |
| `snapshot.handle`, `snapshot.snapshotId`, `snapshot.indexVersion`, `snapshot.generatedAt`, `snapshot.ontologyVersion`, `snapshot.immutableIndexed` | required | Immutable index identity; `handle` is the opaque value to pass to `get_node`. `immutableIndexed` is always `true`. |
| `snapshot.overlay` | object or `null`, required | `{id, expiresAt, nodeCount, edgeCount}` when a session overlay is attached; `null` for indexed-only. |
| `queryHash` | string, required | SHA-256 over canonical `{normalized query, filters, limit}`; no query text is present. Used for cursor binding; not reversible. |
| `results[]` | required array (may be empty) | Compact hits in final rank order. |
| `results[].nodeId`, `kind`, `label`, `labelLang`, `rank` | required | Stable kind ∈ `concept,dataset,distribution,field`; `label` is the preferred/display label in a preserved language; `labelLang` BCP 47 or `null`; `rank` 1-based over the full ranked set, continuous across pages. |
| `results[].why` | object, required | `{branches: {lexical, semantic, graph}, rrf: {k: 60, score}}`; each branch is `null` or `{rank, ...}` with branch score and non-text explanation (`matchedFields`, `matchedTermCount`, `matchedConceptIds`, or for graph `{rank, viaNodeId, relation, seedNodeId}`). Raw query tokens are never echoed. |
| `results[].source`, `origin`, `indexed`, `searchedLive` | required | `source` is configured source ID (`null` for ontology concepts); `origin` ∈ `index,live`; `indexed` true only for indexed nodes; `searchedLive` true when live metadata returned the node. |
| `page` | object, required | `{limit, returned, totalMatched, totalMatchedIsLowerBound, nextCursor, truncated, capReasons}`. `totalMatched` is exact unless a cap was hit, in which case `totalMatchedIsLowerBound: true`. `nextCursor` is an opaque base64url string or `null`. |
| `sources[]` | required array | One entry per configured source in scope: `{source, indexed, searchedLive, indexStatus, exhaustive, sampled, catalogTotal, harvestedAt, hits, gaps, live}`. `indexStatus` ∈ `complete,partial,failed,skipped,missing`; `live` = `{status: not-attempted\|ok\|failed\|skipped, hits, added, reason}`. Departed/absent source entries always appear with a gap, never silently omitted. |
| `gaps[]` | required array | Named lookup, cap, graph, overlay, and live-search gaps/codes, including the existing `lookup-*`, `candidate-cap`, `shard-fetch-cap`, `query-token-cap`, `sample-partial`, `index-gap`, `unregistered-origin` codes and new `bm25-df-capped`, `concept-resolution-cap`, `graph-expansion-cap`, `overlay-unavailable`. |

## 5. `get_node`

### Request

`{"nodeId": "...", "snapshot": "...", "cursor": "..."}` — `nodeId` and `snapshot` required; `cursor` optional base64url ≤ 2048 chars. No other properties (there is no filter, URL, depth, or bulk parameter).

### Node detail and response output schema

```json
{
  "version": 1,
  "tool": "get_node",
  "snapshot": {
    "handle": "s1.idx-v1-3f9a2c1b7d4e5f60.aQ7xK2m9Pz0Lr4TbU362Sw",
    "snapshotId": "idx-v1-3f9a2c1b7d4e5f60",
    "indexVersion": "v1",
    "generatedAt": "2026-12-28T00:00:00Z",
    "ontologyVersion": "1.0.0",
    "immutableIndexed": true,
    "overlay": {"id": "aQ7xK2m9Pz0Lr4TbU362Sw", "expiresAt": "2026-12-28T19:15:00Z", "nodeCount": 1, "edgeCount": 2}
  },
  "node": {
    "nodeId": "distribution:socrata:emf8-vmuy",
    "kind": "distribution",
    "label": "Nova Scotia baby names",
    "labelLang": "en",
    "origin": "index",
    "source": "open.canada.ca",
    "indexed": true,
    "searchedLive": false,
    "attributes": {
      "distributionKey": "socrata:emf8-vmuy",
      "recordKey": "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
      "title": "Nova Scotia baby names",
      "description": "",
      "format": "CSV",
      "mediaType": "text/csv",
      "url": "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD",
      "accessUrl": null,
      "language": "en",
      "modified": "2025-06-30",
      "tabularHint": "tabular",
      "licenceClaim": {"status": "confirmed-open", "normalizedId": "ns-oglns", "url": "https://support.novascotia.ca/services/open-data-portal-licence", "commercial": true, "shareAlike": false, "evidenceUrl": "https://support.novascotia.ca/services/open-data-portal-licence"}
    },
    "provenance": {"basis": "declared", "source": "open.canada.ca", "sourcePath": "shards/open-canada-0001.json#records[12].distributions[0]", "harvestedAt": "2026-12-28T00:00:00Z"},
    "mappings": {
      "byType": {
        "measure": [
          {"conceptType": "measure", "relation": "same", "concept": {"nodeId": "concept:measure:name-count", "conceptId": "measure:name-count", "label": "name count"}, "evidence": {"quote": "given name", "quoteLanguage": "en", "sourcePath": "description", "retrievedAt": "2026-12-28T00:00:00Z"}, "confidenceRule": "lexicon-exact-v1", "provenance": {"basis": "declared", "source": "open.canada.ca", "sourcePath": "description"}},
          {"conceptType": "measure", "relation": "unresolved", "concept": null, "evidence": null, "confidenceRule": "no-lexicon-evidence-v1", "reason": "no-sufficient-evidence", "provenance": {"basis": "declared", "source": "open.canada.ca", "sourcePath": "description"}}
        ],
        "dimension": [{"…": "explicit evidence-backed or unresolved entry; all seven keys populated"}],
        "unit": [{"…": "explicit entry"}], "geography": [{"…": "explicit entry"}],
        "period": [{"…": "explicit entry"}], "population": [{"…": "explicit entry"}],
        "rowMeaning": [{"…": "explicit entry"}]
      },
      "counts": {"same": 1, "related": 0, "unresolved": 7, "notApplicable": 0}
    }
  },
  "relationships": {
    "edges": [
      {"edgeId": "e_9c1d7a4b3e2f0a61", "direction": "outbound", "type": "maps_to", "from": {"nodeId": "distribution:socrata:emf8-vmuy", "kind": "distribution", "label": "Nova Scotia baby names"}, "to": {"nodeId": "concept:measure:name-count", "kind": "concept", "label": "name count"}, "relation": "same", "conceptType": "measure", "status": "resolved", "origin": "index", "provenance": {"basis": "declared", "source": "open.canada.ca", "sourcePath": "description", "evidence": {"quote": "given name", "quoteLanguage": "en", "sourcePath": "description", "retrievedAt": "2026-12-28T00:00:00Z"}}}
    ],
    "counts": {"outbound": 4, "inbound": 0, "total": 4, "byType": {"maps_to": 1, "in_dataset": 1, "has_field": 2}, "unresolvedMappings": 7, "unresolvedRelations": 0},
    "unresolved": [],
    "page": {"pageLimit": 100, "returned": 1, "nextCursor": "eyJ2IjoxLC…", "pageTruncated": true},
    "ordering": "direction(outbound,inbound),typeRank,otherNodeId,edgeId",
    "depth": 1,
    "recursive": false
  },
  "completeness": {
    "scope": "published-snapshot+session-overlay",
    "relationshipsComplete": true,
    "pageTruncated": true,
    "coverage": [{"source": "open.canada.ca", "indexStatus": "partial", "exhaustive": false, "sampled": 412, "catalogTotal": 124000, "gaps": ["sample-shortfall"]}],
    "caveat": "Complete only for all direct relationships recorded in the published snapshot and attached session overlay; not a claim of completeness for publisher catalogs or live portals, and coverage gaps are listed above."
  }
}
```

| Field | Type / required | Rule |
|---|---|---|
| `snapshot` | object, required | Same schema as `search_nodes`; `handle` echoes the validated handle. |
| `node.nodeId`, `kind`, `label`, `labelLang`, `origin`, `source`, `indexed`, `searchedLive` | required | Identity and origin facts; `source` is `null`/`"ontology"` for concepts as published; no `reachable`/`queryable` claims. |
| `node.attributes` | object, required | Kind-specific full metadata (see below); verbatim source literals/languages preserved. |
| `node.provenance` | object, required | `{basis: declared\|observed, source, sourcePath, retrievedAt?, harvestedAt?, probe?}`; `probe` only for observed metadata-only source probes. |
| `node.mappings` | object, required for dataset/distribution/field; `null` for concept | `{byType: {<seven types>: MappingEntry[]}, counts: {same, related, unresolved, notApplicable}}`. Every dataset/distribution has all seven keys populated with at least one entry; explicit `unresolved`/`not-applicable` where no evidence. Each entry: `{conceptType, relation, concept: {nodeId, conceptId, label} \| null, evidence: {quote, quoteLanguage, sourcePath, retrievedAt} \| null, confidenceRule, provenance, reason?}`. `same`/`related` require a valid concept and evidence; `unresolved`/`not-applicable` require `concept: null` and `evidence: null`. No entry is invented, guessed, or inherited from another node. |
| `relationships.edges[]` | array, required | All direct typed edges in deterministic order; each has `edgeId` (stable `e_` + first16Hex SHA-256 of canonical `[snapshotId, fromNodeId, toNodeId, type, relation, conceptType, basis, source, sourcePath, quote]`), `direction` (`outbound`/`inbound`), `type`, `from`/`to` node stubs `{nodeId, kind, label}`, `status` (`resolved`; unresolved relations appear only in `relationships.unresolved[]`), `origin`, and `provenance`. Distinguishable duplicate edges with different provenance/evidence keep distinct `edgeId`s and are never collapsed. |
| `relationships.counts` | object, required | Exact full-scope counts independent of the current page: `outbound`, `inbound`, `total`, `byType` (canonical types), `unresolvedMappings` (count of unresolved/not-applicable entries in `node.mappings`), `unresolvedRelations` (declared links without a resolvable target in scope). |
| `relationships.page` | object, required | `{pageLimit: 100, returned, nextCursor, pageTruncated}`. `pageLimit` is a fixed server constant, not client-controlled. |
| `relationships.unresolved` | array, required (may be empty) | Explicit declared-but-unresolved/not-applicable relations that have no resolvable target: `{type, from, toExpected: {kind, nodeId?} \| null, conceptType?, relation: "unresolved"\|"not-applicable", status: "unresolved", evidence: {…} \| null, provenance, reason}`. These are never emitted as `maps_to`/other edges and never invent a target; `counts.unresolvedRelations` equals their full-scope total. |
| `relationships.depth`, `recursive`, `ordering` | required | Always `1`, `false`, and the fixed order `direction(outbound,inbound),typeRank,otherNodeId,edgeId`; edge endpoints are stubs only, never recursive expansion. |
| `completeness` | object, required | `{scope: "published-snapshot"\|"published-snapshot+session-overlay", relationshipsComplete, pageTruncated, coverage: [{source, indexStatus, exhaustive, sampled, catalogTotal, gaps}], caveat, integrity?}`. `relationshipsComplete` is true when every direct edge and mapping recorded in the scoped snapshot/overlay is represented across the paged list, all endpoints resolve, and counts match; paging alone does not make it false (`pageTruncated` reports the page). Source coverage gaps are always disclosed separately. |

**Typed edge vocabulary** (canonical `type`; direction is derived from `from`/`to`):

| `type` | From → To | Notes |
|---|---|---|
| `maps_to` | dataset/distribution/field → concept | Data mapping with `relation: "same"\|"related"`, `conceptType` (one of seven), evidence, provenance. Unresolved/not-applicable mappings are **not** edges; they remain explicit in `node.mappings`. |
| `has_distribution` | dataset → distribution | Structural, declared. |
| `in_dataset` | distribution → dataset | Inverse rendered as its own directional type. |
| `has_field` | distribution → field | Field-level relationship; one edge per declared column. |
| `in_distribution` | field → distribution | Inverse of `has_field`. |
| `broader` / `narrower` | concept → concept | SKOS hierarchy links in the published scheme; both directions are materialized as typed edges from their published links. |
| `related` | concept → concept | SKOS related-but-distinct link; never equivalent, never synonym-expanded. |
| `duplicate_of` | dataset → dataset | Present only when the published snapshot records a duplicate group; distinct provenance retained. |

**Data bindings**: Each `MappingEntry` and corresponding `maps_to` edge carries the same stable `mappingId` and `binding` object. This includes inbound concept edges, so concept inspection exposes all directly linked data bindings, not just a destination label. `binding` provides `source`, `datasetNodeId`, `distributionNodeId`, `fieldNodeId`, `fieldPath`, `unit`, `scope`, `transformation` and `validationStatus`. Use `null` and a reason for unavailable values; never manufacture a field from a title or promote a declaration to a validated measure. Transformations are descriptive, not executable. Preserve distinct provenance for conflicting claims. Every known linked node ID is resolvable in the same snapshot. For paged detail, node-local mappings form a single inventory keyed by `mappingId`; repeated node headers are not new mappings. Count a self-loop once by `edgeId`, assigned to outbound, not once per endpoint.

**Kind-specific `attributes`**:

- `concept`: `{conceptId, conceptType, prefLabels: [{language, value}], altLabels: [{language, value}], externalMatches: [...], ontologyVersion}`. All direct ontology relationships (`broader`, `narrower`, `related`) appear in `relationships.edges` in both directions; inbound `maps_to` edges list every node mapping to the concept. Aliases are attributes, not edges.
- `dataset`: published `MetadataRecord` fields (`recordKey`, `title`, `description`, `publisher`, `publisherId`, `language`, `landing`, `keywords`, `themes`, `modified`, `harvestedAt`, `licenceClaim`, `provenance`, `source`, and preserved `localizedMetadata`); its distributions are reached through `has_distribution` edges.
- `distribution`: published `DistributionRecord` fields (`distributionKey`, `recordKey`, `title`, `description`, `format`, `mediaType`, `url`, `accessUrl`, `language`, `modified`, `licenceClaim`, declared `columns`, `tabularHint`, `source`). URLs are returned as provenance metadata only and are never fetched by `get_node`.
- `field`: `{fieldKey, distributionKey, columnOrdinal, name, declared: true, columnMetadata: <published column object or string verbatim>, observed?: <metadata-only probe observation>}` plus `node.mappings`: for each of the seven types, entries whose mapping `evidence.sourcePath` resolves to this exact column ordinal/path (for example `columns[3]`, `columns[3].name`). Distribution- or dataset-level mappings are **not** copied onto fields. Missing types are explicit `unresolved` entries with `reason: "no-field-level-evidence"`; `not-applicable` only when published evidence says so. If `columns[]` is empty, no field node exists.

**Completeness semantics**: `relationshipsComplete` and counts are scoped to the **published snapshot** (plus the attached session overlay) — every direct inbound and outbound edge and every mapping recorded there for the node is represented, including unresolved mappings and declared/observed distinctions. It does not assert that the publisher's live catalog contains no additional records or relationships; source `exhaustive`/`sampled`/gaps state that limitation. An inconsistency (for example a dangling target or count mismatch) sets `relationshipsComplete: false`, adds `integrity.problems`, and lists declared-but-unresolvable links in `unresolvedRelations` without inventing endpoints.

## 6. Pagination and cursor integrity

- **`search_nodes`**: `rank` is global over the full ranked candidate set for the query/filters/limit/snapshot (1..`totalMatched`). `nextCursor` is base64url of a compact JSON payload `{v:1, k:"s", qh, sh, fh, lim, off, totalLB, ck}` where `qh` is the query+filters hash, `sh` is the snapshot handle, `fh` is a filters fingerprint, `lim` is the page limit, `off` is the next offset, `totalLB` is the lower-bound flag, and `ck` is a truncated SHA-256 checksum. The server validates strict schema/size/base64url, checksum, and exact equality of `qh`, `sh`, `fh`, and `lim` with the current request and snapshot; mismatch/corruption → `400 invalid-handle`. Cursor contains no raw query/filter text or data; it is integrity-checked, not authenticated. A cursor whose snapshot/overlay is gone → `409 snapshot-expired`. Pages are non-overlapping, gap-free slices of one re-derived deterministic ranking; no duplicate or omitted rank is permitted.
- **`get_node`**: combined edge order is fixed (`direction(outbound,inbound)`, `typeRank`, `otherNodeId`, `edgeId`), page size fixed at 100. Cursor payload `{v:1, k:"n", nh, sh, off, ck}` binds nodeId and snapshot; mismatch/corruption → `400 invalid-handle`, expired snapshot → `409 snapshot-expired`. `counts` always describe the full scoped edge set, never only the current page. Following `nextCursor` until `null` yields exactly `counts.total` unique edges and all seven mapping types/mappings for the node (via `node.mappings` and edges), with high-degree concepts/datasets/distributions paged without truncation or recursion.
- Cursors are never stored in the shared edge cache; no query text enters any cursor.

## 7. Errors (`application/problem+json`, RFC 9457)

| Status | Code | When |
|---|---|---|
| 405 | `invalid-query` | Non-POST on either route; no body/query parsing. |
| 400 | `invalid-query` | Malformed JSON, bad `query`/`limit`/`filters` values, non-object body. |
| 400 | `field-unknown` | Unknown request property at any level. |
| 400 | `invalid-handle` | Malformed/tampered/mismatched `nodeId`, `snapshot`, or `cursor` (including fingerprint mismatch on pagination). |
| 404 | `node-not-found` | Well-formed `nodeId` absent from a valid, available snapshot/overlay (never used for expired overlays). |
| 409 | `snapshot-expired` | Referenced snapshot superseded, or attached overlay missing/expired/corrupt/unavailable; body includes `retrySearch: {tool: "search_nodes", reason: "snapshot-expired"}`. |
| 413 | `too-large` | Request body above the route limit, or handle/query above max length. |
| 429 | `rate-limited` | Existing abuse controls. |
| 500 | `internal-error` | No stack, query text, or secrets in response/logs. |

Existing stable problem codes are reused where they apply; the three additive codes `invalid-handle`, `node-not-found`, `snapshot-expired` (plus no-change use of existing `invalid-query`, `field-unknown`, `too-large`, `rate-limited`) are documented in `/dcp/openapi.json` with these routes. Problem documents never echo query text or raw node evidence.

## 8. Limits (named constants shared with code/tests/docs)

| Limit | Value |
|---|---|
| Query | 1–500 chars; ≤ 32 distinct normalized tokens; body ≤ 16 KiB (`search_nodes`), ≤ 4 KiB (`get_node`) |
| `limit` | 1–50, default 10 |
| Filters | flat object; ≤ 8 keys; each array ≤ 20 values (kinds ≤ 4, conceptTypes ≤ 7, mappingRelations ≤ 4, licenceStatuses ≤ 3); no nesting |
| Handles | `nodeId` ≤ 640 chars; `snapshot` ≤ 160 chars; `cursor` ≤ 2048 chars |
| Hybrid retrieval | ≤ 16 resolved query concepts; ≤ 200 candidate refs evaluated; ≤ 8 shards fetched; branch lists ≤ 200; ranked set ≤ 200; graph seeds ≤ 10 (+ ≤ 16 concept seeds), ≤ 25 neighbors/seed, ≤ 100 expanded nodes, depth 1; live phase ≤ 8 s, ≤ 3 portals, ≤ 2 pages/portal, ≤ 6 s/source |
| Overlay | TTL ≤ 900 s; ≤ 100 nodes; ≤ 500 edges; ≤ 256 KiB serialized |
| `get_node` paging | fixed 100 edges/page; exact full-scope counts |
| Cache/privacy | search responses not edge-cached; overlay key fixed internal template; no query text/tokens/identity in overlay, cursors, keys, logs, or URLs; no source rows |

## 9. Concise examples

**Search**

```http
POST /dcp/search_nodes
Content-Type: application/json

{"query":"jobless rate","filters":{"kinds":["concept","distribution"],"sources":["open.canada.ca"]},"limit":5}
```

```json
{"version":1,"tool":"search_nodes","snapshot":{"handle":"s1.idx-v1-3f9a2c1b7d4e5f60","snapshotId":"idx-v1-3f9a2c1b7d4e5f60","indexVersion":"v1","generatedAt":"2026-12-28T00:00:00Z","ontologyVersion":"1.0.0","immutableIndexed":true,"overlay":null},"queryHash":"sha256:…","results":[{"nodeId":"concept:measure:unemployment-rate","kind":"concept","label":"unemployment rate","labelLang":"en","rank":1,"why":{"branches":{"lexical":{"rank":2,"bm25":4.12,"matchedFields":["label"],"matchedTermCount":2},"semantic":{"rank":1,"cosine":1.0,"matchedConceptIds":["measure:unemployment-rate"]},"graph":null},"rrf":{"k":60,"score":0.032522}},"source":"ontology","origin":"index","indexed":true,"searchedLive":false}],"page":{"limit":5,"returned":1,"totalMatched":1,"totalMatchedIsLowerBound":false,"nextCursor":null,"truncated":false,"capReasons":[]},"sources":[{"source":"open.canada.ca","indexed":true,"searchedLive":false,"indexStatus":"partial","exhaustive":false,"sampled":412,"catalogTotal":124000,"harvestedAt":"2026-12-28T00:00:00Z","hits":1,"gaps":["sample-shortfall"],"live":{"status":"not-attempted","hits":0,"added":0,"reason":null}}],"gaps":[]}
```

**Detail**

```http
POST /dcp/get_node
Content-Type: application/json

{"nodeId":"distribution:socrata:emf8-vmuy","snapshot":"s1.idx-v1-3f9a2c1b7d4e5f60.aQ7xK2m9Pz0Lr4TbU362Sw"}
```

Returns the schema in §5: `node.mappings` contains all seven concept types with evidence/provenance/unresolved states; `relationships.edges` contains typed direct inbound and outbound edges (`maps_to`, `in_dataset`, `has_field`, and the inverse types); `relationships.counts` gives exact totals and `page.nextCursor` continues a high-degree list.

**Expired overlay**

```json
{"type":"about:blank","title":"snapshot-expired","status":409,"detail":"The referenced session overlay or snapshot is no longer available. Retry search_nodes.","retrySearch":{"tool":"search_nodes","reason":"snapshot-expired"}}
```

## 10. Conformance cases (actionable)

| ID | Setup / action | Expected |
|---|---|---|
| C1 | Parse `node-tools.json`; call both functions through an OpenAI-compatible tool-call harness. | Exactly two `type:function` entries named `search_nodes`/`get_node`; parameters reject unknown properties, missing `query`/`nodeId`/`snapshot`, bad enums, over-limit arrays/strings; schemas match this contract. |
| C2 | `GET /dcp/search_nodes`, GET with `?q=...`, malformed JSON, unknown field, oversized body, >500-char query. | `405 invalid-query` without parsing/logging query; `400`/`413` per §7; no query text in logs, cache keys, overlays, or problem bodies. Existing `GET /dcp/search?q=...` responses unchanged. |
| C3 | Fixture with known lexical/semantic/graph ranks for nodes A/B/C; repeat request 10×; force equal RRF. | `rrf = Σ 1/(60+rank)` exact; absent branch adds 0; ties break by `nodeId` code-point ascending; output order identical across repeats; scores round only for display. |
| C4 | Query `jobless rate` against fixtures mapping a distribution `same` to `measure:unemployment-rate` and another `related` to `measure:quasi-jobless-households`. | Unemployment distribution gets semantic cosine > 0 and high rank; quasi-jobless distribution gets **zero** semantic cosine for that query and appears, if at all, only via graph expansion labelled `related` below direct same-concept hits; literal token overlap is lexical-only; repeating the word "jobless" never increases semantic cosine. |
| C5 | Mapping fixtures: one distribution with `same` + evidence; one with `same` but missing evidence (invalid); one `unresolved`; one dataset `same` only; one field mapping attributed to `columns[2]`. | Only evidence-backed own `same` mappings enter `V(x)`; invalid/unresolved/related excluded; dataset mapping never gives its distribution or field semantic score; field semantic vector uses only field-attributed mapping; cosine formula and ordering match §4. |
| C6 | Fixture with high-degree concept (e.g., 250 mapped datasets), nested concept `related`/`broader`/`narrower` links, and a distribution with 2 fields. | Graph expansion stops at depth 1, respects ≤25/seed and ≤100 total caps, discloses `graph-expansion-cap`; no recursive traversal; high-degree mapping list is represented via counts and paged `get_node`; field nodes are returned with `has_field` edges. |
| C7 | Search hit `origin:index`; force live-only hit with overlay; call `get_node` on both; wait past TTL/delete overlay; call `get_node` with old handle. | Indexed node resolves from indexed snapshot; live-only node resolves from overlay and has `origin:"live"`, `indexed:false`, `searchedLive:true`; after deletion/expiry returns `409 snapshot-expired` with retry hint, never `node-not-found`; overlay entry contains no query text/tokens/identity/rows and TTL ≤ 900 s. |
| C8 | Call `get_node` with malformed `nodeId`, `https://evil.example/x`, fabricated `snapshot` URL, valid-format absent node, handle with mismatched snapshotId. | `400 invalid-handle` for malformed/URL-like handles; `404 node-not-found` only for well-formed absent node in a valid snapshot; `409 snapshot-expired` for unavailable snapshot; no network request to any client-supplied URL. |
| C9 | Search page 1 with limit 2, follow `nextCursor` to completion; then reuse cursor with changed query/filters/limit; corrupt cursor; expire overlay between pages. | Ranks 1..N unique, gap-free, no duplicates/omissions; changed parameters → `400 invalid-handle`; corruption → `400 invalid-handle`; expired overlay → `409 snapshot-expired`; `totalMatched` exact unless caps set `totalMatchedIsLowerBound:true`; cursor has no raw query. |
| C10 | `get_node` on dataset, distribution, field, concept; compare `relationships.counts` to full snapshot adjacency; page through high-degree node to `nextCursor:null`; repeat with reordered calls. | Every direct typed inbound **and** outbound edge returned once (`maps_to`, `has_distribution`, `in_dataset`, `has_field`, `in_distribution`, `broader`, `narrower`, `related`, `duplicate_of` when present); all seven mapping types shown with provenance/evidence; unresolved and not-applicable explicit; `declared` vs `observed` distinguished (observed requires metadata-only probe provenance, never rows); no invented mapping; counts equal enumerated unique `edgeId`s and stable across pages/calls. |
| C11 | Fixture with a source marked `partial`/`sampled < catalogTotal` and one failed live portal; request search; inspect `sources[]`/`gaps`/`completeness`. | All in-scope sources appear with `indexStatus`, `exhaustive`, `sampled`, `catalogTotal`, `gaps`, and `live.status`; live attempts limited to 3 portals with StatCan/registry not live-searched; `completeness.scope` and caveat state snapshot/overlay-only completeness; `relationshipsComplete` does not claim live-world completeness. |
| C12 | Tamper with overlay payload checksum/expiry; inspect overlay key and contents; force Cache API write failure with live hits. | Corrupt/unavailable overlay → `409 snapshot-expired`; cache key is fixed internal template with opaque random IDs; no private text/rows; write failure omits untraversable live hits, keeps indexed hits, discloses `overlay-unavailable`; no response or overlay is stored in the shared edge cache. |
| C13 | Distribution with `columns: []`; distribution with declared columns and one distribution-level mapping sourced only from `description`. | Empty columns produce no field nodes; field node exists only for declared columns; distribution-level `description` mapping is not copied onto fields; field missing mappings are explicit `unresolved` with `no-field-level-evidence`; no source rows are ever requested or returned. |
| C14 | Run existing `/dcp/search`, `/dcp/open`, `/dcp/questions` regression suite alongside new route tests. | Legacy route behavior and shapes unchanged; new routes are additive with RFC 9457 errors; no new bindings, secrets, database, dense model, or deployment-config change. |