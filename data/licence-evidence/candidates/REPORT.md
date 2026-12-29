# Licence evidence candidates (v1) — review report

Generated: 2026-12-29T18:36:23Z  
File: `data/licence-evidence/candidates/v1.candidates.json`  
Status: **candidate ledger only — not activated**. `data/licence-evidence/v1.json` is unchanged and remains empty.

## Scope and method

The current harvested index has 182 distribution-level `licenceClaim.status == "confirmed-open"` claims. This ledger converts 175 of them into exact-asset, `confirmed-open` candidate evidence records. Every record uses `scope: { type: "asset", assetKey: <exact distribution key> }`; no publisher- or host-scoped evidence is emitted.

Terms pages were fetched over HTTPS on 2026-12-29 between 18:34:17Z and 18:34:20Z. Each `evidenceQuote` was checked as an exact substring of the fetched page text. `reviewer` is the automated review role `automated-review:hermes-licence-candidate-v1`; it is not a human reviewer. All records require commercial use, redistribution, and modification; attribution is recorded per licence (false where CC0 does not require it). No `evidenceHash` was added because the ledger schema does not define the digest input; quotes are the evidence anchor.

## Counts by licence

| licenceId | Count | Evidence page(s) |
|---|---:|---|
| `CC-BY-4.0` | 123 | Creative Commons BY 4.0 deed (121 data.europa.eu distribution claims); World Bank Dataset Terms (2 World Bank indicators) |
| `CC0-1.0` | 41 | Creative Commons CC0 1.0 deed (39 data.europa.eu distribution claims); OpenAlex "How it's built" (1); Wikidata:Licensing (1) |
| `OGL-Canada-2.0` | 2 | Open Government Licence – Canada (open.canada.ca catalogue metadata connectors) |
| `LicenseRef-NovaScotia-OGL` | 7 | Nova Scotia Open Data Portal: Open Government Licence |
| `LicenseRef-Statistics-Canada-Open-Licence` | 1 | Statistics Canada Open Licence |
| `LicenseRef-Eurostat-Reuse-Policy` | 1 | Eurostat copyright notice |
| **Total** | **175** | |

Notes on non-distribution-level claims retained:

- `registry:statcan:cubes:tables` was labelled `OGL-Canada-2.0` in the harvest, but the authoritative Statistics Canada Open Licence terms govern the Statistics Canada WDS tables. It is recorded under `LicenseRef-Statistics-Canada-Open-Licence`, not OGL-Canada-2.0.
- `registry:eurostat:demo_gind:population` was labelled `CC-BY-4.0` in the harvest, but the Eurostat page distinguishes editorial content (CC BY 4.0) from statistical data, which is reused under the Commission reuse policy with source acknowledgement. It is recorded under `LicenseRef-Eurostat-Reuse-Policy`.
- `registry:canada:catalog:datasets` and `registry:canada:catalog:resources` are metadata catalogue connectors; OGL-Canada-2.0 covers the catalogue metadata rows, not third-party dataset bodies.

## Excluded claims (7)

| Asset key | Harvested claim | Reason excluded |
|---|---|---|
| `data.gov:local-area-unemployment-statistics:a429ff6c2935fda8` | `CC0-1.0`, source `data.gov`, empty `rawLabel` | Data.gov record-level licence URL applied to a BLS HTML home page; no publisher asset-level CC0 evidence and no readable licence label. Ambiguous metadata-derived claim. |
| `registry:datacite:dois:datasets` | `CC0-1.0`, label "DataCite, CC0 1.0 (metadata)" | DataCite's CC0 waiver covers the DataCite Data File (DOIs and deposited metadata) only, not linked research datasets; the asset represents research datasets, so the metadata-only scope does not cover it. |
| `registry:europa:catalog:datasets` | `CC-BY-4.0`, label "data.europa.eu metadata, CC BY 4.0" | The claim mislabels portal metadata as CC BY 4.0; the data.europa.eu copyright notice dedicates portal metadata to CC0 and says published resource licences vary. Metadata-only/ambiguous scope for a dataset-catalogue asset. |
| `registry:europa:catalog:distributions` | `CC-BY-4.0`, label "data.europa.eu metadata, CC BY 4.0" | Same as above; individual distribution licences vary and are not a portal-wide CC-BY-4.0 grant. |
| `registry:usgov:catalog:datasets` | `CC0-1.0`, label "Data.gov catalog metadata — US Government work, public domain (CC0 1.0)" | Unsupported portal-metadata claim: Data.gov aggregates federal and non-federal records and directs users to each dataset's Access & Use Information; no portal-wide metadata CC0 statement. |
| `registry:usgov:catalog:resources` | `CC0-1.0`, label "Data.gov catalog metadata — US Government work, public domain (CC0 1.0)" | Same as above. |
| `registry:usgov:federal-register:documents` | `CC0-1.0`, label "Federal Register — US Government work, public domain (CC0 1.0)" | Conflates U.S. Government public-domain status with a CC0 dedication; no Federal Register or NARA terms page establishing CC0 for these documents. Ambiguous/unsupported. |

## Validation

`validateEvidenceSet()` validates all 175 records with zero errors. Existing `data/licence-evidence/v1.json` still has `evidence: []` and its original SHA-256 digest:
`669a048ed7e0612531228872452c54325948f9259348446e964f642e27d1aa54`.

Run:

```bash
node --test test/asset-licence-candidates.test.mjs
node --test test/asset-rights.test.mjs
```
