# Contract: Additive Question API

**Feature**: `001-open-data-questions` | **Date**: 2026-12-28 | **Status**: Gate 2 design.

All routes are additive. Existing routes (`/dcp/search`, `/dcp/query`, `/dcp/sql`, `/dcp/open`, `/dcp/q/{token}`, `/dcp/datasets*`, `/dcp/schemas/*`, `/dcp/catalog`, `/dcp/service`, `/.well-known/dcp`, `/dcp/openapi.json`, `/dcp`) keep their current behavior and response shapes. New envelopes are `application/json` (UTF-8) described in OpenAPI 3.1; error responses remain RFC 9457 `application/problem+json` with the existing stable codes. No new `dcp:` vocabulary terms.

## Routes

| Route | Purpose |
|---|---|
| `POST /dcp/questions` | Ask a question or typed follow-up; body JSON; default JSON response or NDJSON progress when requested. The only route that accepts a user's raw question text. |
| `GET /dcp/questions/replay/{token}` | Semantic replay: strictly fresh re-fetch, revalidation, recomputation, and comparison of a previous answer (replay token). Does not mutate state or read cached rows. |
| `GET /dcp/questions/manifest` | Public index metadata: per-source stratified harvest counts (200–500 target per external portal, ≤ 3,000/source; registry enumerated), failures/coverage gaps/staleness, multilingual label retention, compact concept/lexical index bounds, and seven-type mapping coverage. |
| `POST /dcp/search_nodes` | Shared hybrid metadata node search: BM25 lexical + sparse semantic cosine over evidence-grounded ontology concept IDs + bounded typed graph expansion, RRF k=60; compact hits and snapshot; no rows. |
| `POST /dcp/get_node` | Shared node detail by `nodeId` + `snapshot`: all directly attached inbound/outbound ontology relationships and data mappings including field-level and unresolved claims, via exact counts and cursor pages; no rows, no recursion. |

There is **no** `GET /dcp/questions` route and no `q` or `thread` query parameters. `GET /dcp/questions` with or without a query string is rejected with `405 invalid-query` before any query text is parsed, logged, cached, or echoed. User question text is accepted only by `POST /dcp/questions` in a POST JSON body and is never logged, cached, placed in a URL, or embedded in a replay token. `search_nodes.query` is search text (the question flow derives it from canonical slots/labels/geography) and follows the same no-log, no-cache, no-URL rule. Replay tokens carry structured slots, resource identity, and digests only, never raw question text. Question responses are not stored in the shared edge cache. Legacy routes, including `GET /dcp/search?q=...` and `/dcp/q/{token}`, remain unchanged for existing clients.

## Node tools (shared search and detail)

`POST /dcp/search_nodes` and `POST /dcp/get_node` expose `search_nodes({query, filters?, limit?, cursor?})` and `get_node({nodeId, snapshot, cursor?})`; their exact wire schemas are fixed in `contracts/node-tools.md`/`node-tools.json`. The question flow, UI, agent clients, and external callers share these two functions. Both are POST JSON (request body ≤ 16 KiB for `search_nodes`, ≤ 4 KiB for `get_node`; no query-string input); query/question text is never logged, cached, placed in a URL/token, or used in cache keys. Neither fetches or returns publisher rows, and neither validates eligibility or sets `queryable`. Existing `/dcp/search` is unchanged.

- `search_nodes` returns `{version, tool, snapshot, queryHash, results, page, sources, gaps}` per `contracts/node-tools.md` §4. `snapshot` is the object `{handle, snapshotId, indexVersion, generatedAt, ontologyVersion, immutableIndexed, overlay|null}`; `handle` (`s1.<snapshotId>[.<overlayId>]`) is the opaque input to `get_node`. Hits are compact (`nodeId, kind, label, labelLang, rank, why, source, origin, indexed, searchedLive`) with `kind` in `concept|dataset|distribution|field` and `origin` in `index|live`; no full detail or rows. `query` is trimmed 1–500 characters; `limit` is 1–50 (default 10); `cursor` is opaque and snapshot-scoped; `page.totalMatchedIsLowerBound` discloses caps. Ordering is `contracts/retrieval-and-scoring.md` §1.1: independent BM25 lexical + sparse semantic cosine over evidence-grounded ontology concept IDs + bounded depth-1 typed graph expansion, fused with RRF k=60 and `nodeId` tie-break; no dense model and no title TF as semantic.
- `get_node` requires `nodeId` and the `snapshot` handle; `cursor` is an optional section cursor. It returns `{version, tool, snapshot, node, relationships, completeness}` per `contracts/node-tools.md` §5: node identity/attributes/provenance, `node.mappings` for all seven types (field-level, unresolved, conflicting, `declared` vs metadata-only `observed`), all direct typed inbound/outbound edges (`maps_to`, `has_distribution`/`in_dataset`, `has_field`/`in_distribution`, `broader`/`narrower`/`related`, `duplicate_of` where present), explicit `relationships.unresolved[]`, exact full-scope counts, and fixed 100-edge lossless cursor pages independent of search ranking caps. Direct edges only, never a recursive graph dump. Unknown node → `404 node-not-found`; malformed handle/cursor → `400 invalid-handle`; missing, superseded, or expired snapshot/overlay → `409 snapshot-expired` with a `retrySearch` hint; the caller reruns `search_nodes` (no automatic re-search).

Snapshot relationships are complete only for the indexed snapshot/overlay scope, never universal coverage; harvest metadata caps, sampling gaps, and drops are disclosed (for example ≤ 20 distributions/record, declared columns only), and unresolved mappings never invent concept IDs.

## Request

```json
{
  "question": "What were the five most popular girls' names in Nova Scotia in 2024?",
  "context": {
    "version": 1,
    "threadId": "t-optional-opaque",
    "slots": {
      "operation": "rank",
      "measure": ["measure:name-count"],
      "dimensions": ["dimension:sex-girls"],
      "geography": ["geography:ca-ns"],
      "period": {"kind": "year", "year": 2024},
      "population": [],
      "unit": ["unit:count"],
      "rowMeaning": ["rowMeaning:name-rank"],
      "rank": {"n": 5, "ensureTies": true},
      "filters": {}
    },
    "selectedCandidateId": "optional-previous-candidate"
  },
  "source": {"candidateId": "optional-candidate-from-previous-result"},
  "stream": false
}
```

- `question`: required, trimmed length 1–500 characters; English baseline.
- `context`: optional, session-only, max 4 KB serialized; validated as untrusted input and never treated as evidence, logged, cached, or placed in a URL. Client stores it in memory only (no localStorage/cookies). `threadId` is an opaque session token, not an identity.
- `source` / `selectedCandidateId`: optional choice among candidates from the previous response; server re-resolves a registered candidate and re-validates it; a client cannot inject an arbitrary URL or origin.
- Unknown request properties are rejected with `400 invalid-query` (strict validation); request body max 64 KB.
- No GET form exists: question text must not travel in a query string.

## Response envelope (200 for domain outcomes)

The response does not echo the raw question text; the client already holds it. The example is the validated Nova Scotia 2024 outcome. California's unresolved-licence record must never show this numeric outcome.

```json
{
  "outcome": "answered",
  "plan": {
    "parseVersion": "en-1",
    "operation": "rank",
    "slots": { "…": "…" },
    "interpretation": "Top 5 girls' names in Nova Scotia in 2024, ties included",
    "unresolved": [],
    "clarification": null
  },
  "scope": {
    "measure": "count of occurrences by given name",
    "geography": "Nova Scotia (CA-NS)",
    "period": "2024 calendar year",
    "filters": ["sex = female"],
    "ranking": "top 5, ties included",
    "source": "Nova Scotia Open Data"
  },
  "answer": {
    "columns": [
      {"name": "rank", "type": "integer"},
      {"name": "name", "type": "string"},
      {"name": "count", "type": "integer"}
    ],
    "rows": [
      [1, "Charlotte", 35],
      [2, "Amelia", 31],
      [3, "Isla", 29],
      [3, "Olivia", 29],
      [5, "Ivy", 27]
    ],
    "rowCount": 5,
    "chart": null
  },
  "evidence": [
    {
      "publisher": "Nova Scotia Open Data",
      "dataset": "Nova Scotia baby names",
      "resourceUrl": "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD",
      "retrievedAt": "2026-12-28T19:00:00Z",
      "period": "2024",
      "filters": {"sex": "female"},
      "calculation": {
        "operation": "rank_top_n",
        "params": {"n": 5, "ensureTies": true},
        "inputs": {"columns": ["name", "count"], "filters": "…", "exclusions": []},
        "ties": {"cutoff": 27, "exceedsRequestedN": false, "rows": 5},
        "deduplication": {"groups": [], "applied": false},
        "partial": false,
        "reproducibleQuery": {"…": "…"}
      },
      "licence": {
        "id": "ns-oglns",
        "url": "https://support.novascotia.ca/services/open-data-portal-licence",
        "commercial": true,
        "shareAlike": false,
        "credit": "Contains information licensed under the Open Government Licence – Nova Scotia"
      },
      "credit": "Contains information licensed under the Open Government Licence – Nova Scotia",
      "limitations": ["2024 calendar year; Isla and Olivia tie at 29; five names requested."],
      "changes": ["Catalog distribution URL returned HTTP 410; the publisher v3 export was recovered after a metadata-only identity preflight."],
      "freshOrTemporary": "fresh",
      "cacheStatus": "miss",
      "sourceStatus": {"indexed": true, "searchedLive": false, "reachable": true, "queryable": true},
      "reproducibleQuery": {"…": "…"}
    }
  ],
  "search": {
    "indexed": true,
    "searchedLive": false,
    "liveOutcome": null,
    "candidates": [
      {
        "candidateId": "…",
        "recordKey": "…",
        "distributionKey": "…",
        "title": "Nova Scotia baby names",
        "publisher": "Nova Scotia Open Data",
        "licenceStatus": "confirmed-open",
        "answerScore": 15.5,
        "discoveryScore": 16.0,
        "searchStatus": {
          "indexed": true,
          "searchedLive": false,
          "reachable": true,
          "queryable": true,
          "reasons": []
        },
        "conceptEvidence": [
          {"conceptType": "measure", "conceptId": "measure:name-count", "relation": "same", "quote": "given name", "sourcePath": "description"}
        ],
        "duplicates": []
      }
    ]
  },
  "limitations": ["2024 calendar year; Isla and Olivia tie at 29."],
  "thread": { "version": 1, "threadId": "…", "slots": { "…": "…" } },
  "replay": {
    "token": "…",
    "query": { "…": "reproducible query object for copy…" }
  }
}
```

### Non-answer example (California unknown licence)

When only California's metadata record with general terms is available, the outcome is `ineligible-licence` with `answer: null`, no rows fetched, no figure, and the record remains visible:

```json
{
  "outcome": "ineligible-licence",
  "plan": {
    "interpretation": "California girls' names in 2023",
    "unresolved": [],
    "clarification": null
  },
  "scope": {"measure": "count of occurrences by given name", "geography": "California (US-CA)", "period": "2023 calendar year", "filters": ["sex = female"], "ranking": "top 5, ties included"},
  "answer": null,
  "evidence": [],
  "search": {
    "indexed": true,
    "searchedLive": false,
    "liveOutcome": null,
    "candidates": [
      {
        "candidateId": "…",
        "title": "California baby names",
        "publisher": "California Health and Human Services",
        "licenceStatus": "unresolved",
        "searchStatus": {"indexed": true, "searchedLive": false, "reachable": null, "queryable": false, "reasons": ["licence-unresolved"]}
      }
    ]
  },
  "limitations": ["Publisher metadata has general terms and no confirmed open licence; rows were not fetched; no substitute region was used."],
  "thread": { "version": 1, "threadId": "…", "slots": { "…": "…" } },
  "replay": null
}
```

### Outcome states

`outcome` is one of:

| Outcome | `answer` | Meaning |
|---|---|---|
| `answered` | table (required) | Validated figure(s) with full evidence; optional `chart` only when an equivalent table is present. |
| `clarification` | `null` | Material ambiguity; one focused question + options in `plan.clarification`; no retrieval/figures. |
| `empty` | `null` | Reachable readable table has no data rows; names resource/tried. |
| `partial` | `null` (first release) | Known incomplete coverage (byte/row/column caps, truncation) or detected parser data loss (late JSON keys, ragged arrays, column cap, coercion failure); no complete ranking/total/figure; known coverage reported. Any future safe operation must be labelled `partial: true`; never presented as complete. |
| `no-qualifying-rows` | `null` | Readable table has rows but stated filters exclude all; names resource searched. |
| `source-unavailable` | `null` | Unreachable/refused/timeout/HTTP error/blocked URL/410 unrecovered; includes resource, time, reason code, what was tried. |
| `unsupported-by-available-data` | `null` | Metadata-only match, non-row format, columns/unit/geography/row-meaning mismatch, unsupported joins/totals, truncated complete request; explains missing support. |
| `ineligible-licence` | `null` | Unknown or restrictive licence; refused before fetch; terms/reason shown; record remains visible; no substitute region. |
| `not-found-in-searchable-sources` | `null` | No candidate in indexed or live in-scope sources; names sources searched. |

Client-side `loading` is a UI state before the response. Non-answers never include figures; they include `search`, `scope`, `plan`, `limitations`, `thread`, and what was tried. `replay` is null unless `answered`.

### Search transparency and fetch boundary

- `search.indexed` / `search.searchedLive` describe whether index/live paths participated.
- Every candidate has independent `searchStatus.indexed`, `searchedLive`, `reachable`, `queryable`; `queryable` is `null` until validated and never true for metadata-only.
- Execution order: parse → `search_nodes` → `get_node` detail for candidates → downstream suitability scoring → licence preflight/validation → row retrieval. A hit or rank never establishes eligibility, equivalence, or queryability; inspected node detail is required before selecting a candidate for new row retrieval.
- Live-only nodes appear only through the bounded expiring public-metadata overlay (`origin: live`); `search_nodes` returns the snapshot object/handle including overlay expiry, and `get_node` after expiry returns `409 snapshot-expired` so the caller reruns search. Node-tool responses are never cached as question responses or row data.
- Duplicate records appear once with `duplicates` noted; live additions/misses/failures appear in `search.liveOutcome.searchedSources`.
- Changing source passes the candidate ID in `source.candidateId`; the same question slots are re-evaluated with the chosen candidate. The client never supplies or chooses an arbitrary upstream address for a question.
- Question retrieval is limited to **registered public publisher origins** recorded from registered registry/catalog/publisher metadata, with literal-address, DNS-resolution, and redirect-hop safeguards as defense in depth. DNS preflight alone is not treated as SSRF protection. Unregistered origins are refused (`blocked-url` or `unsupported-resource`) without a fetch.
- Live metadata search is bounded to Data.gov (`after` cursor), data.europa.eu (`page`/`limit`), and Open Canada CKAN (`start`/`rows` with `count`); Statistics Canada is an offline harvested snapshot, not a per-question live source; the local registry is never live-searched.

## Progress streaming

For requests that may exceed 2 seconds, the client may send `Accept: application/x-ndjson` (or `stream: true`) and receive one JSON object per line. Events contain stage names and elapsed times only; no question text appears in progress events.

```json
{"event":"stage","stage":"search","elapsedMs":80}
{"event":"stage","stage":"retrieve","elapsedMs":2050}
{"event":"stage","stage":"validate","elapsedMs":2520}
{"event":"stage","stage":"calculate","elapsedMs":2600}
{"event":"result","body":{ "…": "same envelope as above (question text omitted)" }}
```

- Stages: `search`, `retrieve`, `validate`, `calculate`; emitted on actual transitions and as a heartbeat for stages exceeding 2 s.
- A stream ends with exactly one `result` (or `problem` event for a request error). Default non-stream responses remain a single JSON envelope.
- UI announces stage/status changes via `aria-live` and shows them visually; stage text is plain language.
- Stream responses are not cached.

## Replay

`GET /dcp/questions/replay/{token}` is a semantic replay separate from any cached response. It decodes the versioned replay token (base64url JSON; max 8 KB; strict schema; no raw question text, no arbitrary URL or code), re-resolves the registered publisher origin, re-runs licence preflight, fetches the original resource **fresh** (bypassing temporary cached rows), re-parses with loss detection, strictly re-validates columns/unit/denominator/population/period/geography/row meaning/coverage/completeness, and recomputes the same calculation. It returns:

```json
{
  "replayStatus": "unchanged",
  "originalRetrievedAt": "2026-12-28T19:00:00Z",
  "replayedAt": "2026-12-28T19:10:00Z",
  "differences": [],
  "answer": { "…": "recomputed answer or null" },
  "evidence": ["…"],
  "outcome": "answered"
}
```

- `replayStatus`: `unchanged`, `changed`, or `unavailable`.
- `originalRetrievedAt` always remains visible; changed values and unavailable reasons are listed; unavailability does not hide the original retrieval time.
- Replay returns `cacheStatus: "miss"` for its fresh retrieval and never reuses a cached envelope, cached rows, or the original answer digest as evidence for recomputed values.
- Replay accepts no arbitrary URL or code; token fields are validated against known registered resource identity/pattern and limits. Malformed token → `400 invalid-query`.

## Errors (RFC 9457)

- `GET /dcp/questions` (including any `q`/`thread` query string) → `405 invalid-query` without parsing or logging question text.
- Malformed JSON/body/unknown field/oversized request/token → `400 invalid-query` or `413 too-large` problem documents.
- Existing stable codes reused: `invalid-query`, `field-unknown`, `filter-not-allowed`, `too-large`, `licence-denied`, `blocked-url`, `unsupported-resource`, `upstream-unavailable`, `not-offered`, `rate-limited`, `auth-required`, `dataset-not-found`.
- Node tools: unknown node → `404 node-not-found`; malformed/tampered `nodeId`, `snapshot`, or `cursor` → `400 invalid-handle`; missing, superseded, or expired snapshot/overlay → `409 snapshot-expired` with `retrySearch` (caller reruns `search_nodes`). Oversized node-tool bodies/handles → `413 too-large`.
- Domain non-answers are 200 envelopes with outcome states, not generic 500s. Internal errors are `500 internal-error` without stack/secrets/user question text in logs or response.
- Security headers identical to existing responses (CSP `'self'`, `nosniff`, referrer policy, permissions policy, frame-ancestors none); CORS remains explicit `*` for public GET/POST consistent with current API.

## Limits and abuse controls

- Question length ≤ 500 characters; request body ≤ 64 KB; context ≤ 4 KB; replay token ≤ 8 KB.
- Node tools: query ≤ 500 characters; `limit` 1–50 (default 10); body ≤ 16 KiB (`search_nodes`) / ≤ 4 KiB (`get_node`); `get_node` edges fixed 100/page with exact counts; overlay TTL ≤ 900 s, ≤ 100 nodes, ≤ 500 edges, ≤ 256 KiB; neither tool fetches publisher rows.
- Candidate evaluation ≤ 200 after compact concept/lexical index filtering (bounded shard reads, no full-index scan); distributions per record ≤ 20; live external catalog attempts ≤ 3 portals (Data.gov, data.europa.eu, Open Canada; Statistics Canada is an offline snapshot and the local registry is never live-searched); live metadata paging is bounded by the portal-specific cursor/`start`/`page` rules above; top candidate fetch attempts ≤ 2; row fetch ≤ 1 per candidate (a Socrata v3 recovery performs a metadata-only identity check before the single export; no sample rows); live phase ≤ 8 s; data fetch timeout ≤ 15 s; overall upstream budget ≤ 25 s; bytes ≤ 12 MiB; rows ≤ 50,000; columns ≤ 60.
- Parser data loss is never silent: late JSON keys beyond inspected rows, ragged/oversized arrays, column-cap overflow, and number/boolean coercion failures set loss/truncation flags and produce a `partial` outcome with no figure.
- Answer rows include the full validated result set within caps; the UI paginates with controls so every row beyond 300 is reachable (subject to fetch caps), with no silent clipping.
- Public successful metadata/resource responses may be cached with versioned keys and TTL ≤ 1 h (bounded by upstream `Cache-Control`, never `no-store`/private, never errors). The resource cache envelope preserves `truncated` and the original `retrievedAt` across cold misses and hits, fixing the existing `src/index.js:283` truncated-drop and `src/index.js:189` timestamp bug, with a bumped cache-key version. Question flow responses are not cached in the shared edge cache; replay always bypasses cached rows.
- Question text is not logged, cached, used in cache keys, placed in URLs, or included in replay tokens/progress events. Operational logs contain path, outcome/problem code, upstream host, and latency only.
- Limits are named constants exposed in `/dcp`/OpenAPI and documented in README/spec so drift is caught by tests.

## Compatibility requirements

- Existing catalog browser, query builder, custom SQL, `/dcp/search?q=`, `/dcp/open`, and `/dcp/q/{token}` replay keep their previous behavior and tests (`npm test`, existing 40 tests unchanged except additions for hardening regressions). No deployment configuration, binding, secret, route, or compatibility-date change is required; no paid service or LLM is used.
- The node-tool routes are additive; existing `/dcp/search` remains unchanged. No binding or configuration change is required for the node snapshot (served by `ASSETS`) or the bounded metadata overlay (existing Worker Cache API).
- `/dcp` index, `/dcp/openapi.json`, `README.md`, and `public/spec.md` document new routes/limits consistently in the same change.