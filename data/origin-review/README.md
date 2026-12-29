# Origin review queue

Generated, deterministic candidate registry for every distribution URL host in
the current harvested index. It is a review queue only: it does not modify
`data/publisher-origins.json`, approve origins, or make network requests.

Regenerate and verify:

```bash
node src/assets/origin-review.js
node src/assets/origin-review.js --check
node --test test/asset-origin-review.test.mjs
```

## Current totals

- Dataset records: 813
- Distributions: 2,120 (2,048 with a distribution URL, 72 without)
- Unique hosts / exact origins: 209 / 209
- Production allowlisted origins: 16, matching 15 hosts in the index
  (`https://api.worldbank.org` is allowlisted but absent from index URLs)
- Unreviewed hosts: 194

## Record fields

- `host`: lowercase URL hostname.
- `origins`: sorted exact origins (`scheme://host[:port]`) seen for the host.
- `approvedOrigins`: exact origins currently present in the production allowlist.
- `currentlyApproved`: true only when every exact origin for the host is allowlisted.
- `distributionCount` / `datasetCount`: asset and unique dataset counts.
- `sources`: sorted source labels from the harvested records.
- `sampleLabels`: up to five sorted dataset titles for review context.
- `status`: `unreviewed` for new origins, `allowlisted` for origins already in
  the production allowlist (with empty review fields). A future reviewed
  approval uses `approved` and must pass `validateOriginReviewRecord`, which
  requires a non-empty `reviewer` (owner) and explicit `evidence`.
- `reviewer`, `reviewedAt`, `evidence`: empty until a person records a review.
