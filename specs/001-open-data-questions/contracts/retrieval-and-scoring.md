# Contract: Semantic Retrieval, Validation, and Scoring

**Feature**: `001-open-data-questions` | **Date**: 2026-12-28 | **Status**: Gate 2 design, reconciled with catalog findings and fixed decisions.

This contract fixes the deterministic rules shared by the index store, lookup index, live fallback, licence preflight, validation, cache boundaries, and calculation. It is an implementation contract for `src/questions/*`; no runtime model decides matches or figures.

Semantic discovery is two callables over this same metadata layer: `search_nodes` (§1.1) returns compact ranked nodes, then `get_node` (§1.1) returns complete direct relationships and data mappings for a candidate. The suitability scores in §2 are downstream selection only and never define node-search rank.

## 1. Candidate unit, concept matching, and bounded lookup

- A candidate for computation is always a `(MetadataRecord, DistributionRecord)` pair. Keep records with no distribution as discovery-only results with `queryable: false`. Never fabricate a distribution. Dataset-level mappings never satisfy a distribution slot and never validate rows.
- Query slots are expanded through the SKOS scheme in any supported language: a query mentioning any label/altLabel resolves to one canonical `Concept.id`. A distribution mapping satisfies a required query concept only when:
  - `ConceptMapping.relation === "same"`, and
  - `ConceptMapping.conceptId === requiredConceptId` (after synonym canonicalisation), and
  - `ConceptMapping.evidence` is present with an exact original-language quote (`quoteLanguage` when determinable); translations are never evidence.
- `related` mappings are displayed as related links but contribute **zero** to slot satisfaction and scoring. `unresolved`/missing contributes zero. `not-applicable` never satisfies.
- Literal token overlap is a discovery-only fallback and cannot satisfy a required slot or make a candidate queryable. Lexical lookup never equates related concepts.
- Ambiguous aliases resolve to a set of IDs. If evidence and carried scope cannot select one and the answer would differ, ask a single clarification before fetching rows. Multiple unambiguous synonyms (in any language) map to the same concept ID; distinct related concepts remain separate IDs. Source literals and aliases stay verbatim in their original language and are never translated or overwritten.
- **Required distinction test:** “jobless rate” resolves to `measure:unemployment-rate` via its synonym; it must not resolve to `measure:quasi-jobless-households`. A quasi-jobless-households distribution must receive zero measure-slot satisfaction for unemployment rate, at most literal discovery credit for the token “jobless”, and must never be `queryable` from that overlap.

### Bounded index lookup (no shard scanning, no DB)

1. Resolve query concepts from typed slots through the ontology; tokenize remaining query content with the lookup normalization (Unicode NFKC + case-fold, split on non-alphanumeric; no stemming/translation) and cap at 32 distinct query tokens (extra tokens are ignored with a disclosed `query-token-cap` gap).
2. Load `/index/v1/manifest.json` and only the manifest-listed per-source lookup files for in-scope sources. Validate shard/lookup hashes and bounds lazily. Never scan every shard.
3. Union and dedup posting refs from `concepts` (concept IDs) and `tokens` (lexical tokens), prioritizing exact concept refs then token refs by source order and shard order. Record-level refs (`distributionOrdinal = -1`) expand to their distributions only for record discovery credit; explicit distribution refs map directly to candidates.
4. Evaluate at most 200 candidate refs and fetch at most 8 distinct referenced shards; parsed shards may be cached in module memory only. If the candidate ref cap or shard-fetch cap is hit, keep the deterministic bounded subset and record `candidate-cap` or `shard-fetch-cap` as a gap reason.
5. Missing, corrupt, or schema-invalid manifest/lookup/shard, `cappedKeys` entries, absent lookup keys, candidate caps, or shard caps are explicit gaps (`lookup-missing`, `lookup-corrupt`, `lookup-capped`, `candidate-cap`, `shard-fetch-cap`, `shard-missing`). An absent key is not proof of absence; any relevant gap triggers live fallback (§4) and is disclosed in search reasons. No database is used.
6. A sampled-partial source (`sampled < catalogTotal` or `exhaustive: false`) is not exhaustive; absence from the index is never proof of absence.

These candidate/shard caps bound suitability lookup only. They never cap `get_node` adjacency pages: the deterministic adjacency index provides exact counts and lossless cursors over the full snapshot (see `contracts/index-and-ontology.md` §4.1). The concept-matching and required-distinction rules above remain the normative semantics for mappings and downstream suitability.

## 1.1 Node discovery: `search_nodes` then `get_node`

The shared entry points are `POST /dcp/search_nodes` (`search_nodes({query, filters?, limit?, cursor?})`) and `POST /dcp/get_node` (`get_node({nodeId, snapshot, cursor?})`); wire schemas live in `contracts/node-tools.md`/`node-tools.json`. The question flow, UI, and external callers use these same two functions. Neither function fetches or returns publisher rows, and neither validates or sets `queryable`.

`search_nodes` builds one ranked result from three independent lanes over the immutable node snapshot and any bounded live overlay:

1. **BM25 lexical** — normalized metadata tokens (NFKC + case-fold, split on non-alphanumeric; no stemming/translation) from titles, descriptions, keywords, labels/aliases, and declared column names in all preserved languages. Standard BM25 with `k1 = 1.2`, `b = 0.75` and snapshot document-frequency/length statistics, using manifest-listed lookup postings only (≤ 200 candidate refs, ≤ 8 shards, no full-index scan; branch list ≤ 200). Postings are bounded and any cap (`bm25-df-capped`, `lookup-*`) is disclosed, never silent.
2. **Sparse semantic cosine** — independent of BM25 and term frequency. `V(x)` is the set of concept IDs for which node `x` itself has an evidence-backed `same` mapping at record, distribution, or field level (dataset mappings never fill distributions/fields; unresolved, not-applicable, related, and evidence-less mappings are excluded; a concept node's `V(x)` is its own concept ID). `V(q)` holds concept IDs resolved from canonical labels/altLabels in any supported language (see `contracts/node-tools.md` §4 for resolution caps); cosine is `|V(q) ∩ V(x)| / sqrt(|V(q)| · |V(x)|)`, with no score when either set is empty. No dense model or embedding is used, and term frequency on titles is never a semantic signal. `related`, `unresolved`, and `not-applicable` mappings contribute zero to this lane.
3. **Typed graph expansion** — depth 1 only, never recursive. Compute preliminary RRF over the lexical and semantic lists to pick ≤ 10 seed nodes plus resolved concept nodes (≤ 16); expand direct edges in priority order `maps_to` → `has_distribution`/`in_dataset` → `has_field`/`in_distribution` → `broader`/`narrower` → `related` → `duplicate_of`, ≤ 25 neighbors/seed and ≤ 100 expanded nodes total, ordered by relation priority then `nodeId`; caps are disclosed (`graph-expansion-cap`). Unresolved mappings never expand. `why` records the relation and seed; `related` concepts remain separate and never become synonyms or satisfying `same` matches.

Fuse lane ranks by Reciprocal Rank Fusion: `rrf(node) = Σ_l 1 / (60 + rank_l(node))`, with 1-based lane rank, one occurrence per lane at the node's best rank, and 0 when absent. Sort by `rrf` descending, ties by `nodeId` ascending (code-point); `limit`/`cursor` page the fused order. No other ordering, randomness, or time term is permitted. Search relevance never establishes concept equivalence or `queryable`.

Each hit is compact (see `contracts/node-tools.md` §4): `{nodeId, kind, label, labelLang, rank, why, source, origin, indexed, searchedLive}`; `kind` is `concept | dataset | distribution | field`; `origin` is `index | live`; `why` holds branch ranks/scores and non-text explanations (matched fields/concepts, graph predicate), never raw query tokens. Hits carry no relationships, detail, or rows. The response includes the `snapshot` object (`handle`, immutable identity, overlay expiry if any), `page`, `sources[]`, and `gaps[]`; `filters` is the flat filter object defined in `contracts/node-tools.md` (no expression, SQL, or URL).

`get_node` resolves one node by `nodeId` and the `snapshot` handle without repeating search. It returns node identity/attributes/provenance, `node.mappings` (all seven types incl field-level, unresolved and conflicting claims, `declared` vs metadata-only `observed` basis, unit/scope/transformation/validation status where recorded), and `relationships.edges[]` (all direct typed inbound/outbound edges with predicate, endpoints, provenance; unresolved declared links in `relationships.unresolved[]`, never invented endpoints). It returns direct edges only and never recursively dumps the graph. High-degree lists expose exact full-scope counts and fixed 100-edge lossless cursor pages with no search rank cutoff; every relationship and mapping recorded in the snapshot remains reachable. Snapshot edges are complete for the snapshot/overlay scope, never universal coverage; harvest metadata caps (for example ≤ 20 distributions/record, declared columns only, sampling and gaps/drops) are disclosed, and unresolved mappings never invent a concept ID.

Snapshot and overlay: the indexed snapshot is immutable (`contracts/index-and-ontology.md` §4.1; `snapshotId` derives from manifest bytes). Live-only public catalog metadata found by the bounded live fallback in §4 may be held in the bounded expiring Worker Cache API overlay at the fixed internal key `https://dcp.invalid/__dcp/overlay/v1/<snapshotId>/<overlayId>` (TTL ≤ 900 s, ≤ 100 nodes, ≤ 500 edges, ≤ 256 KiB), tagged `origin: live` / `indexed: false` / `searchedLive: true`. The `snapshot` object returned by `search_nodes` carries the opaque `handle` (`s1.<snapshotId>[.<overlayId>]`) plus overlay expiry. If the snapshot is superseded or the overlay is missing/expired/corrupt/unavailable, `get_node` returns `409 snapshot-expired` with a `retrySearch` hint and the caller reruns `search_nodes`; it never silently re-searches. Raw query/question text is never written to logs, URLs, cache keys/entries, or tokens.

## 2. Exact suitability scoring (downstream selection)

These scores are applied only after node discovery and inspected `get_node` detail, to select among candidates for downstream validation and row retrieval. RRF rank, match reasons, and search relevance never set score components, `slot(t, D)`, `queryable`, or concept equivalence.

Let `Q` be the typed query slots. For a candidate `(R, D)`:

```text
w = { measure: 6.0, geography: 3.0, period: 2.5, population: 2.0,
      unit: 1.5, rowMeaning: 1.5 }
dimension weight = 1.0 per matched required dimension concept, capped at 3.0 total
```

For each required slot type `t` present in `Q` with required concept set `Req_t`:

```text
slot(t, D) = 1.0 if every required concept in Req_t has a satisfying "same"
             distribution mapping, else 0.0
```

- For single-valued slots (`measure`, `geography`, `period`, `population`, `unit`, `rowMeaning`) matching is equality after synonym canonicalisation. If a query supplies multiple alternatives for a slot, any one matching concept satisfies that slot; the slot counts once.
- For `dimensions`, each required dimension concept matched in `D` adds 1.0, capped at 3.0 total for dimensions.

```text
coverageBonus(D, Q) = 1.0 if Q specifies a period and D's declared temporal
                      coverage explicitly contains it; 0.0 if unknown or absent
staleBonus = -1.5 if the candidate is stale (Section 5), else 0.0

answerScore(R, D, Q) = Σ_t (w[t] * slot(t, D))
                     + dimensionScore(D, Q)
                     + coverageBonus(D, Q)
                     + staleBonus

recordDiscoveryCredit = 0.5 * Σ_t (w[t] * recordSlot(t, R)) + 0.5 * dimensionRecordCredit
                        where recordSlot uses only R's conceptMappings and only when
                        D has no satisfying mapping for that slot
literalCredit = min(2.0, 0.5 * count(distinct normalized query content tokens found in
                  D.title/D.description or R.title/R.description/R.keywords and their
                  preserved source-language literals))
discoveryScore(R, D, Q) = answerScore(R, D, Q) + recordDiscoveryCredit + literalCredit
```

- `recordDiscoveryCredit` is discovery-only and never sets `slot(t, D)=1`, never sets `queryable`, and never permits answer calculation.
- `literalCredit` uses normalized tokens from preserved metadata in all languages; it never translates, stems, or treats related concepts as equivalent.
- `answerScore` can be `0` (metadata/none); negative scores remain visible only in discovery/ineligible lists if otherwise returned.
- Scores are rounded to 4 decimal places for display; comparisons use full floating-point values deterministically (no random or time-dependent terms). Lookup gaps/caps alter reasons and fallback, never scores.

### Candidate ordering

Sort all returned candidates by:

1. Group rank: `0` = validated queryable for this question; `1` = likely answer candidate (`answerScore > 0`, not yet validated); `2` = discovery-only (`discoveryScore > 0` or related concept evidence); `3` = ineligible/excluded licence or excluded registry dataset (visible with reason).
2. `answerScore` descending.
3. `discoveryScore` descending.
4. Licence status rank: `confirmed-open` (0), `unknown` (1), `ineligible` (2).
5. Source order in `data/harvest-sources.json`.
6. `recordKey` ascending (code-point order), then `distributionKey` ascending.

No other tie-break or randomness is permitted.

## 3. Status facts

Every candidate in `AnswerEnvelope.search.candidates` includes:

```json
{
  "candidateId": "…",
  "recordKey": "…",
  "distributionKey": "…",
  "searchStatus": {
    "indexed": true,
    "searchedLive": false,
    "reachable": null,
    "queryable": null,
    "reasons": ["not-yet-validated"]
  },
  "answerScore": 10.5,
  "discoveryScore": 12.0
}
```

- `indexed` is true only for candidates loaded from a manifest shard; live-only candidates set it false and `searchedLive` true when live search returned them.
- `reachable` is `null` until a safe fetch is attempted; `true` only after a successful allowed read; `false` on blocked/unsupported/failed fetch.
- `queryable` is `null` until validation; `true` only when a `ValidatedMeasure` exists with all `ValidatedMeasure.checks` true for the requested measure; metadata-only matches are `false` (or `null` before attempt) and never `true`.
- `searchStatus.reasons` uses named reasons including metadata-only/unresolved/stale/licence-ineligible/truncated and the lookup/index gap codes (`lookup-missing`, `lookup-corrupt`, `lookup-capped`, `query-token-cap`, `candidate-cap`, `shard-fetch-cap`, `shard-missing`, `sample-partial`, `index-gap`, `unregistered-origin`).

## 4. Live metadata fallback triggers

Run bounded live catalog metadata search when **any** of these holds:

1. The manifest or a needed shard or lookup is missing, corrupt, capped, or fails schema/hash validation; lookup candidate/shard caps prevented evaluating a plausible match (`lookup-*`, `candidate-cap`, `shard-fetch-cap`).
2. No index candidate has `answerScore > 0` for a required measure (no candidate with satisfying distribution mappings for all required slots).
3. Any required query slot (measure, geography, dimension, period, population, unit, row meaning) has only `unresolved` mappings across matching index candidates.
4. Matching candidates are stale: source `harvestedAt` is older than the source's `stalenessDays` (default 7), or the requested period lies after the candidate's declared temporal coverage end, or the record's `modified` is older than the requested period while the source's stated update frequency implies a newer release (recorded as stale reason).
5. Requested geography is outside every candidate's declared spatial/geographic mapping.
6. The manifest records a harvest failure, sample shortfall (`target` not met), sampled-partial source (`sampled < catalogTotal`), drop, or incomplete harvest for an in-scope source that could cover the question, and no index candidate is validated queryable.
7. After attempting the top ranked eligible candidate(s) (≤ 2), none produces `answered`, `no-qualifying-rows`, or `empty` (i.e., validation/support fails).

Live search behavior:

- Query at most **3 live portals** per question (Data.gov, data.europa.eu, Open Canada; Statistics Canada and the registry are index-only).
- One metadata query per source derived only from canonical labels/synonyms (all preserved languages) and geography in the question; **raw question text is never placed in a URL, query parameter, log, or cache**; no client-supplied query text is sent as SQL or code.
- Source-native bounded paging: Data.gov uses the opaque `after` cursor forward-only and **never rewinds/resets** an earlier cursor; CKAN uses `start`/`rows` and returns `count`; data.europa.eu uses `page`/`limit`; at most 2 metadata pages per source within budget. Statistics Canada is offline-only in this release; it records `no-bounded-live-endpoint` and **never** fetches the full cube snapshot at runtime (the snapshot is an offline harvester input only).
- Per-source timeout 6 s and overall live phase ≤ 8 s; results beyond the 8 s phase are ignored and recorded as failed/timeout. Skipped StatCan/bounded endpoints are recorded as gaps, not silent omissions.
- Reconcile returned records/distributions through identity rules (Section 6): merge duplicates deterministically, keep distinct licence claims/source literals, mark `searchedLive: true`, record `{source, query, status, added, duplicates, gap?, error?}` in `LiveSearchOutcome.searchedSources`.
- Live metadata must pass the same licence preflight, validation, registered-origin, and safe fetch rules; a live distribution on an unregistered origin stays visible with reason `unregistered-origin` and is not fetched. Live metadata is never written into snapshot files. When `search_nodes` exposes live-only nodes, they are held only in the bounded expiring public-metadata overlay in the Worker Cache API at the fixed internal key `https://dcp.invalid/__dcp/overlay/v1/<snapshotId>/<overlayId>` (TTL ≤ 900 s, ≤ 100 nodes, ≤ 500 edges, ≤ 256 KiB), tagged `origin: live`; the overlay stores public catalog metadata nodes/edges/mappings only — never publisher rows, secrets, raw query text, filters, or identity. Live search inside node discovery uses the same triggers, query derivation, and caps, and never sends raw query/question text.

## 5. Staleness rules

A candidate is stale when any is true:

- `IndexManifest.sources[source].harvestedAt` is older than `stalenessDays` from the current time;
- requested period is after the candidate distribution's declared coverage end (including `temporal.end` or declared end date);
- the record's `modified` is older than requested period and source config declares a max expected update interval that implies a newer version should exist.

Stale candidates are shown with `searchStatus.reasons` including `"stale"` and trigger live fallback. Stale alone never makes a candidate unqueryable if validation succeeds; evidence records index age and any fresh fetch. Sampling gaps/partial samples are separate `sample-partial`/`gap` reasons, not staleness.

## 6. Identity and deduplication

Canonicalisation:

- URL: require HTTPS (after safe-fetch checks); lowercase scheme and host; drop default ports; strip fragments; remove tracking parameters (`utm_*`, `fbclid`, `gclid`); sort remaining query parameters by name then value; preserve case of path and non-tracking values.
- Record key: use publisher identifier (e.g., DOI, package ID) prefixed by source-independent namespace when globally unique; otherwise `sha256(canonical landing URL)`; if no landing URL, `sha256(source + ":" + raw source record id)`.
- Distribution key: publisher view/resource ID when present; otherwise `sha256(canonical resource URL or canonical access URL)`; if both absent, `sha256(recordKey + ":" + title + ":" + format)`.
- Duplicate group: records/distributions sharing any of: identical publisher identifier, canonical landing URL, canonical resource URL, or identical `(DOI or explicit sameAs URI)`. Duplicates display once with all catalog sources listed and `duplicates` noted. Never sum duplicate records or overlapping tables. Title-only similarity is not a duplicate rule.
- Deterministic dedup/upsert: process candidates in `(sourceOrder, canonicalKey, rawSourceId)` order; first supplies deterministic scalar fields; keywords and multilingual literal variants are unioned and sorted; each source's provenance, source-language literals, and licence claims are retained separately and never collapsed. Duplicate merges are counted/disclosed; identical records must produce identical keys across refreshes and live/index merge.

## 7. Licence preflight

Before any row fetch:

1. Resolve the distribution's own licence claim, falling back to a confirmed publisher terms page only if the distribution metadata explicitly points to it or `data/licences.json` maps the publisher's standard licence URL. Catalog/record-level open licence alone is not sufficient where distribution terms are absent; mark `unknown`. A distribution claim is never inherited from its record or merged from a duplicate catalog; duplicate candidates keep distinct claims and eligibility is evaluated per fetched distribution.
2. `data/licences.json` maps known IDs/labels/URLs to `{normalizedId, url, commercial, shareAlike}`. Match by ID/URL first; raw labels in any language are preserved (`rawLabel`, `rawLanguage`) and never guessed. Only `commercial === true` passes; share-alike is allowed with disclosure; non-commercial or no-derivatives are `ineligible`.
3. `LicenceClaim.status` must be `confirmed-open` with `evidenceUrl` before fetch. Else outcome `ineligible-licence` (status ineligible or unknown), terms and reason shown, rows not fetched, record stays visible; no substitute geography is used. If another qualifying candidate exists for the same scope, it may answer.
4. Socrata view metadata or catalogue metadata fetches used to confirm identity/licence are metadata probes, not row reads, but still pass the registered-origin and safe-fetch rules.

## 8. Validation rules (`ValidatedMeasure.checks`)

Each check must be a boolean with recorded evidence; all must be true for `queryable: true` and any figure:

| Check | Requirement |
|---|---|
| `columns` | Safe fetch produced readable rows with identifiable columns; declared/retrieved format supported; row-structured table; ≤ 60 columns; late JSON keys and late column discoveries resolved (see §8.1). Metadata-only, HTML, PDF, image, map, ZIP, unknown formats fail. |
| `unit` | Unit/scale identified from actual column metadata/values and matched to requested unit concept; no guessing/unit conversion unless explicitly derived and listed. |
| `denominatorPopulation` | Population/denominator definition (e.g., residents, live births) matches requested concept; mismatches fail rather than substitute. |
| `period` | Actual period column/parameter exists and covers requested year/date/range; point-in-time definitions (e.g., 1 January vs annual) must match; no silent substitution. |
| `geography` | Actual geography column/codes cover requested geography; national scope requires national evidence; state/province rows never relabelled as national; mismatched geography fails. |
| `rowMeaning` | Actual row granularity matches requested (e.g., one row per name/sex/year); published top-N list flagged so absent items are "not listed", not zero. |
| `coverage` | Distribution declared/actual coverage includes requested scope; partial/unknown coverage flagged. |
| `licence` | Licence preflight confirmed open for this distribution before fetch. |
| `coercion` | Numeric/date/period/geography coercion is lossless and documented; suppressed/missing markers are not coerced to zero; no in-scope row is silently dropped or altered. |
| `caps` | No column, object-key, array, row, or byte cap was hit; late JSON keys are resolved and included; no field/array element was dropped. |
| `completeness` | `RetrievalRecord.truncated === false`, `truncationReasons` empty, `RetrievalRecord.complete === true`, duplicate groups resolved/not summed, no overlapping rows summed, and no coercion/late-key loss. |

### 8.1 Coercion, late JSON keys, column/array/row caps

- **Complete-read schema discovery.** Parsers read the entire accepted document/stream (up to caps) before finalizing columns or semantics. JSON object keys that first appear after data rows/arrays/values have begun are “late keys”: they are recorded (`lateJsonKeys`, `keysDiscoveredAfterData`), added deterministically to the schema when within caps, and never silently ignored. If a late key exceeds the 60-column/200-key-per-object cap or changes row meaning ambiguously, the candidate fails `columns`/`caps` and cannot produce a complete figure.
- **Coercion.** Values are preserved raw; numeric parsing accepts only documented grammar; leading zeros, postal codes, reference dates, and integers beyond safe integer range remain strings unless a declared rule parses them losslessly. Missing/suppressed markers (e.g. `..`, `x`, `N/A`, `s`, `c`, `—`) are recognized and counted, never converted to 0. Any lossy/ambiguous coercion or unrecognized marker in in-scope rows sets `coercion: false` and blocks complete rankings/totals; exclusions are listed.
- **Caps.** Byte ≤ 12 MiB; rows ≤ 50,000; columns ≤ 60; JSON array elements per array value ≤ 1,000; object keys per object ≤ 200. Hitting any cap sets `RetrievalRecord.truncated: true` with named `truncationReasons` (`byte-cap`, `row-cap`, `column-cap`, `array-cap`, `object-key-cap`) and/or dropped counts; nothing is dropped silently. Cache and validation must preserve these fields.
- **Completeness gate.** A complete figure requires all checks true, including no caps, no unresolved late keys, and no coercion loss. Truncated known coverage (row/byte/array cap) yields `partial` with no complete figure in the first release; column-cap/object-key-cap/late-key/coercion loss yields `unsupported-by-available-data` with named reason and known coverage details.

Validation failure outcomes:

- Row-structured table readable but zero data rows → `empty`.
- Rows exist but stated filters exclude all → `no-qualifying-rows` (names resource searched).
- Non-row/unsupported format or actual columns/unit/geography/row meaning mismatch, identity mismatch, column/cap/late-key/coercion failure → `unsupported-by-available-data` with named reason.
- Truncated/partial retrieval (byte/row/array cap) that cannot support the requested complete operation → `unsupported-by-available-data` with reason `truncated` and known coverage details, or `partial` when coverage is known-incomplete and no safe operation can be offered (first release returns `partial` with no figure); any future operation valid on known coverage must be labelled `partial: true` and cannot be ranked/totalled as complete.
- Fetch refusal/timeout/HTTP error/blocked URL/unregistered origin/410 without successful recovery → `source-unavailable` (include resource, time, attempted URL, and reason code such as `blocked-url`, `unregistered-origin`, `too-large`, `upstream-unavailable`).
- No candidates after index and live search → `not-found-in-searchable-sources`.
- Candidates exist but all ineligible licence → `ineligible-licence`.
- Material ambiguity (place/measure/period/population/unit) → `clarification` with one focused question and options; no retrieval/figures until resolved. Multiple materially different validated population reference-date definitions (e.g., Canada population without a date) require clarification.

Outcome precedence and attempt accounting: try ranked eligible candidates up to 2 row-read attempts; return `answered` if any validates and calculates; otherwise return the highest-ranked attempted candidate's specific non-answer (or `ineligible-licence` when all candidates are ineligible, `not-found-in-searchable-sources` when none exist), and list all attempts under `search`. Metadata probes — catalog metadata, Socrata view metadata, and legacy v2 export resolution returning 410 — do not consume the ≤ 2 row-read attempts; only actual row-read attempts at canonical endpoints do.

## 9. Calculation rules

Only these operations may produce figures:

- **`lookup`**: validated measure, exact period/geography/filter match, exactly one matching row (duplicate identical rows deduped and disclosed; conflicting duplicate rows are `unsupported-by-available-data`). Returns value with unit.
- **`rank_top_n`**: validated numeric count measure and dimension column; filter to requested geography/period/scope; sort descending by value; include every row tied at the Nth value. If the result exceeds N because of a cutoff tie, `Calculation.ties.exceedsRequestedN: true` and evidence explains why (e.g., "five names, ties included → six rows"). For a published top-N list, absent items are "not listed" (never zero), ranks beyond the published list cannot be produced, and a publisher-stated rank is distinguished from a computed rank.
- **`total`**: only when coverage is complete, rows are non-overlapping, duplicates are not summed, and scope/unit match. Partial/truncated/overlapping data returns a non-answer.

Not allowed: estimates, imputation, joins, cross-geography sums, converting state results to national, arbitrary SQL/code from the question flow, or combining sources unless measures are compatible, coverage complete for the claim, and combination is disclosed per source. Figure production requires every `ValidatedMeasure.checks` entry including `coercion`, `caps`, and `completeness` to be true.

All calculations record inputs, filters, exclusions, dedup groups, unit conversions (none silently), ordering, ties, coercion/cap state, and a `Calculation.reproducibleQuery` (resource identity/URL, filters, operation, params, parser/validation version) on every answered result.

## 10. Source resolvers, registered origins, and safe fetch

- Registry/publisher adapters are preferred where a dataset/view already exists.
- **Socrata / Nova Scotia flow (generic, no record-specific branch):**
  1. Derive the Socrata view ID from the catalog distribution metadata (including old/legacy export URLs) and confirm the host is a registered publisher origin on an HTTPS default port.
  2. Before any distribution row read, fetch the Socrata view metadata endpoint on the same registered host (`/api/views/{viewId}.json` pattern) through the safe-fetch rules and verify view ID, publisher/title, columns, and licence link against the catalog record. Identity mismatch → `unsupported-by-available-data` reason `identity-mismatch`, no row read.
  3. Run licence preflight using distribution/publisher evidence; no rows are fetched until licence and identity are confirmed.
  4. Fetch the canonical documented v3 export URL `https://<host>/api/v3/views/<viewId>/export.csv?accessType=DOWNLOAD` (HTTPS only, same registered host, same safe-fetch checks). Prefer canonical v3 directly; do not fetch legacy rows to test availability. If a metadata probe of a legacy v2 URL returns HTTP 410, that 410 is a resolution probe and **never consumes** a candidate row-read attempt or the single row-read attempt; retry canonical v3. Record the recovery and verified identity in evidence. Only canonical v3 can count as the single row-read attempt. This generic path covers Nova Scotia record `d4935570-ff39-d216-3500-c8d1de513dc2`.
- New catalog distributions resolve via declared URL/format: CSV/TSV/JSON/GeoJSON through `src/safe-fetch.js`; statistical JSON-stat/SDMX via existing Eurostat JSON-stat logic or declared SDMX adapter with the same validation. Unsupported formats are non-answers.
- **Registered publisher origins (SSRF boundary):** only HTTPS URLs whose origin is on the bundled registered publisher origin allowlist (configured in `data/harvest-sources.json`/publisher config, including known data hosts such as `data.novascotia.ca`) are fetchable. No arbitrary subdomains, IP-literal hosts, userinfo, non-443 ports, or unregistered hosts/resource URLs. Question flow accepts candidate IDs only — **no client-supplied URLs**; replay tokens are validated against known resource identity/allowlisted origin. Each redirect hop (max 5) is rechecked against HTTPS, the registered-origin allowlist, and public-address rules; credentials, cookies, and auth headers are never forwarded.
- **Safe fetch not relying on DNS preflight alone:** reject private/loopback/link-local/reserved/multicast/unspecified IPv4/IPv6 literals at parse time; resolve hostnames per hop via Cloudflare DoH with an injectable resolver and fail closed if resolution fails or any address is non-public. Because preflight DNS can be rebound, the primary boundary is the registered-origin allowlist plus exact hostname pinning, mandatory TLS via HTTPS, every-hop/redirect revalidation, content-type allowlist before parsing, and strict byte/row/column/array caps — never DNS preflight alone. Existing protected `/dcp/open` behavior remains compatible but is not usable as a URL-injection path for the question flow.

## 11. Replay comparison

Replay recomputes the same resource/filters/operation through the same licence preflight, registered-origin, safe fetch, validation, and calculation path (bypassing temporary cached rows), compares values against the original result digest, sets `ReplayRecord.status` to `unchanged`, `changed`, or `unavailable`, and always preserves original `retrievedAt` in the response. Replay tokens carry canonical scope/identity/digest, never raw question text or arbitrary URLs. Original answers remain auditable with their original retrieval time.

## 12. Cache boundaries, completeness preservation, and privacy

- Cache keys include a cache kind (`legacy-open` or `question-semantic`), `cacheVersion`, parser/validation/policy versions, and canonical resource identity/URL; keys and entries never contain raw question text. Semantic queries never accept client URLs; legacy Open URL remains separately policy-checked.
- Envelope fields that must be stored and restored exactly include source/requested/final URLs, content type, bytes, data row count, columns, language metadata, `truncated`, `truncationReasons`, dropped column/key/array counts, `lateJsonKeys`, `keysDiscoveredAfterData`, coercion summary, `complete`, `retrievedAt`, `httpStatus`, and cache kind/versions. A cache hit that lacks any required completeness field or has a version mismatch is treated as a miss and refetched; truncation, coercion, late-key, or cap state is never cleared or omitted on a hit.
- Legacy `/dcp/open` cache entries are never reused by the semantic question path, and semantic entries are never exposed to legacy responses; boundaries are enforced by cache kind and versioned keys. TTL ≤ 3600 s capped by upstream `Cache-Control`; `no-store`/private responses and errors are never cached. Replay bypasses temporary cached rows.
- Raw questions are never written to logs, cache keys/entries, URLs/query strings, telemetry, or replay tokens; operational logs contain only path, outcome/problem code, upstream host, and latency.
- The node overlay uses a separate fixed internal key namespace (`/__dcp/overlay/v1/<snapshotId>/<overlayId>`, never query text), never shares entries with `legacy-open` or `question-semantic` row caches, expires after ≤ 900 s, and holds public metadata only. Node search/detail responses are never cached; if the snapshot is superseded or the overlay expires/is unavailable, `get_node` returns `409 snapshot-expired` and the caller reruns `search_nodes`.