# Reviewed licence evidence (v1)

This directory is the reviewed rights ledger for the asset-verification pipeline.
It is an input to `src/assets/rights.js`; it is not generated index output and is
not edited by harvesters or automated text matching.

`v1.json` is intentionally an empty evidence set. The harvested index currently
contains 182 distribution `licenceClaim` values with `status: "confirmed-open"`
and 1,938 with `status: "unknown"`. Those claims are metadata only and are
recognized for accounting by `resolveRights()`, but they are not reviewed
evidence and do not grant permission. Do not fabricate evidence rows from them.

## Fail-closed rule

`resolveRights(asset, dataset, evidenceSet)` returns `allowed: true` only when:

1. the evidence set validates as a whole (`validateEvidenceSet`);
2. at least one `confirmed-open` record's scope explicitly matches the asset's
   exact key, the dataset's exact publisher (or the asset URL's exact host) under
   a defined scope type;
3. commercial use, redistribution, and modification are all `true`; and
4. the licence identifier is not noncommercial, no-derivatives, or otherwise
   restricted.

Anything else resolves to `allowed: false`:

- no evidence set or an empty `evidence` array -> `status: "unknown"`, `reason: "no-evidence"`;
- valid evidence that does not cover the asset -> `status: "unknown"`, `reason: "scope-mismatch"`;
- a matching `denied` record -> `status: "denied"`, `reason: "evidence-denied"`;
- any malformed record anywhere in the set -> the whole set is rejected
  (`reason: "invalid-evidence-set"`);
- malformed asset or dataset input -> `status: "denied"`, `reason: "invalid-asset"` or `"invalid-dataset"`.

An explicit denial matches with the same scope rules and wins over an approval.
A catalog or dataset-level licence claim is never used as a fallback.

## Evidence set shape

```json
{
  "version": 1,
  "updatedAt": "2026-12-29",
  "evidence": [
    {
      "evidenceId": "ev-2026-12-29-001",
      "licenceId": "CC-BY-4.0",
      "status": "confirmed-open",
      "scope": {
        "type": "publisher",
        "publisher": "Example Publisher",
        "host": "data.example.org"
      },
      "evidenceUrl": "https://data.example.org/terms",
      "evidenceQuote": "You may copy, redistribute, and adapt the data for commercial and non-commercial purposes.",
      "evidenceHash": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "retrievedAt": "2026-12-29T12:00:00.000Z",
      "permissions": {
        "commercialUse": true,
        "redistribution": true,
        "modification": true,
        "attribution": true,
        "shareAlike": false
      },
      "reviewer": "reviewer-id",
      "ruleId": "licence-review-v1"
    }
  ]
}
```

### Required fields

- `licenceId`: non-empty SPDX identifier or licence URI. Restricted identifiers
  (for example `CC-BY-NC-4.0`, `CC-BY-ND-4.0`, `gadm-non-commercial`) cannot be
  `confirmed-open`.
- `status`: `confirmed-open` or `denied`.
- `scope`: exact coverage object; see below.
- `evidenceUrl`: absolute HTTPS URL, no embedded credentials.
- `evidenceQuote` and/or `evidenceHash`: a non-empty quote and/or a lowercase
  `sha256:<64 hex>` digest. At least one is required; if both are present both
  are validated.
- `retrievedAt`: ISO 8601 timestamp with timezone (`Z` or offset).
- `permissions`: boolean `commercialUse`, `redistribution`, `modification`
  (all must be `true` for `confirmed-open`); optional booleans `attribution` and
  `shareAlike`.
- `reviewer`: non-empty reviewer identifier or role.
- `ruleId`: non-empty rule/decision identifier.
- `evidenceId`: optional non-empty identifier for tracing.

Unknown fields are rejected. The JSON Schema is in
`schema/v1.schema.json`.

### Scope types

Scopes match exactly; there is no substring, suffix, or wildcard shortcut.
Publisher names are compared after NFKC, whitespace collapse, and case-folding.
Hostnames must be lowercase exact hostnames without scheme, port, path, or `*`.

- `asset`: requires exact `assetKey` (distribution key). Optional exact
  constraints `datasetKey`, `publisher`, `publisherId`, and `host` must also
  match when present.
- `publisher`: requires exact `publisher`; optional `publisherId` and `host`
  additionally constrain the policy when present.
- `host`: requires exact `host`; optional `publisher` and `publisherId`
  additionally constrain the policy when present.

Use `asset` scope for per-distribution decisions. Use `publisher` or `host`
scope only for a reviewed policy that genuinely covers that exact publisher or
host. Adding an origin to `data/publisher-origins.json` remains a separate
review step.

## Library helpers

`src/assets/rights.js` exports:

- `validateEvidenceRecord(record)` -> `{ valid, errors }`
- `validateEvidenceSet(set)` -> `{ valid, errors, count }`
- `resolveRights(asset, dataset, evidenceSet)` -> rights result with `allowed`, `status`, `reason`, `claimStatus`, and matched evidence context
- `summarizeRights(results)` -> totals by status, reason, and harvested claim status

Validate with:

```bash
node --test test/asset-rights.test.mjs
```
