import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import evidenceV1 from "../data/licence-evidence/v1.json" with { type: "json" };
import {
  EVIDENCE_SET_VERSION,
  resolveRights,
  summarizeRights,
  validateEvidenceRecord,
  validateEvidenceSet,
} from "../src/assets/rights.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const SHARD_DIR = path.join(REPO, "public/index/v1/shards");

const ASSET = {
  key: "data.example:dataset-1:asset-1",
  recordKey: "data.example:dataset-1",
  url: "https://data.example.org/table.csv",
  accessUrl: null,
  title: "Example table",
  licenceClaim: { status: "unknown", commercial: null, shareAlike: null },
};

const DATASET = {
  key: "data.example:dataset-1",
  source: "data.example",
  publisher: "Example Publisher",
  publisherId: "publisher-1",
  licenceClaim: { status: "confirmed-open", commercial: true, shareAlike: false },
};

const HASH = `sha256:${"a".repeat(64)}`;

function evidence(overrides = {}) {
  return {
    evidenceId: "ev-001",
    licenceId: "CC-BY-4.0",
    status: "confirmed-open",
    scope: { type: "asset", assetKey: ASSET.key },
    evidenceUrl: "https://data.example.org/terms",
    evidenceQuote: "You may copy, redistribute, and adapt the data for any purpose.",
    evidenceHash: HASH,
    retrievedAt: "2026-12-29T12:00:00.000Z",
    permissions: {
      commercialUse: true,
      redistribution: true,
      modification: true,
      attribution: true,
      shareAlike: false,
    },
    reviewer: "reviewer-1",
    ruleId: "rule-v1",
    ...overrides,
  };
}

function evidenceSet(...records) {
  return { version: EVIDENCE_SET_VERSION, updatedAt: "2026-12-29", evidence: records };
}

function withAsset(assetOverrides = {}, datasetOverrides = {}) {
  return {
    asset: { ...ASSET, ...assetOverrides },
    dataset: { ...DATASET, ...datasetOverrides },
  };
}

function assertDenied(result, reason) {
  assert.equal(result.allowed, false, `expected denied, got ${JSON.stringify(result)}`);
  assert.notEqual(result.status, "allowed");
  if (reason) assert.equal(result.reason, reason);
  assert.equal(result.evidence, result.reason === "invalid-evidence-set" ? null : result.evidence);
}

test("v1 ledger and schema are valid", () => {
  const schemaPath = path.join(REPO, "data/licence-evidence/schema/v1.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.properties.version.const, 1);

  const result = validateEvidenceSet(evidenceV1);
  assert.equal(result.valid, true);
  assert.equal(result.count, 175);
  assert.ok(evidenceV1.evidence.every((entry) => entry.scope.type === "asset"));
  assert.equal(validateEvidenceRecord(evidence()).valid, true);
  assert.equal(validateEvidenceRecord(evidence()).errors.length, 0);
});

test("approved exact asset evidence allows only that exact asset", () => {
  const result = resolveRights(ASSET, DATASET, evidenceSet(evidence()));
  assert.equal(result.allowed, true);
  assert.equal(result.status, "allowed");
  assert.equal(result.reason, "evidence-confirmed-open");
  assert.equal(result.licenceId, "CC-BY-4.0");
  assert.equal(result.claimStatus, "unknown");
  assert.equal(result.datasetClaimStatus, "confirmed-open");
  assert.equal(result.matchedEvidenceId, "ev-001");
  assert.equal(result.matchedScopeType, "asset");
  assert.equal(result.evidence.evidenceUrl, "https://data.example.org/terms");
  assert.equal(result.evidence.permissions.commercialUse, true);
  assert.equal(result.evidence.permissions.redistribution, true);
  assert.equal(result.evidence.permissions.modification, true);

  const other = resolveRights(
    { ...ASSET, key: "data.example:dataset-1:asset-2" },
    DATASET,
    evidenceSet(evidence())
  );
  assertDenied(other, "scope-mismatch");
  assert.equal(other.status, "unknown");
});

test("publisher policy matches exact publisher with optional exact host", () => {
  const publisherPolicy = evidence({
    evidenceId: "ev-publisher",
    scope: {
      type: "publisher",
      publisher: "Example Publisher",
      host: "data.example.org",
    },
  });

  const allowed = resolveRights(ASSET, DATASET, evidenceSet(publisherPolicy));
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.matchedScopeType, "publisher");

  // No substring or fuzzy publisher matching.
  const otherPublisher = withAsset({}, { publisher: "Example Publisher Inc" });
  assertDenied(
    resolveRights(otherPublisher.asset, otherPublisher.dataset, evidenceSet(publisherPolicy)),
    "scope-mismatch"
  );

  // Publisher matches, but the host constraint does not.
  const otherHost = withAsset({ url: "https://mirror.example.net/table.csv" });
  assertDenied(
    resolveRights(otherHost.asset, otherHost.dataset, evidenceSet(publisherPolicy)),
    "scope-mismatch"
  );

  // A publisher-only policy covers the exact publisher on another host.
  const publisherOnly = evidence({
    scope: { type: "publisher", publisher: "Example Publisher" },
  });
  assert.equal(resolveRights(otherHost.asset, otherHost.dataset, evidenceSet(publisherOnly)).allowed, true);

  // Publisher name comparison tolerates only case/whitespace normalization.
  const spaced = withAsset({}, { publisher: "  example   publisher " });
  assert.equal(resolveRights(spaced.asset, spaced.dataset, evidenceSet(publisherOnly)).allowed, true);
});

test("host policy matches exact host only, never wildcards or subdomains", () => {
  const hostPolicy = evidence({
    evidenceId: "ev-host",
    scope: { type: "host", host: "data.example.org" },
  });

  const allowed = resolveRights(ASSET, DATASET, evidenceSet(hostPolicy));
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.matchedScopeType, "host");

  for (const url of [
    "https://sub.data.example.org/table.csv",
    "https://data.example.org.evil.test/table.csv",
    "https://other.org/table.csv",
  ]) {
    const candidate = withAsset({ url });
    assertDenied(
      resolveRights(candidate.asset, candidate.dataset, evidenceSet(hostPolicy)),
      "scope-mismatch"
    );
  }

  // Host plus publisher constraint must match both.
  const constrained = evidence({
    scope: { type: "host", host: "data.example.org", publisher: "Other Publisher" },
  });
  assertDenied(resolveRights(ASSET, DATASET, evidenceSet(constrained)), "scope-mismatch");

  // Wildcard hosts are malformed input, not broad grants.
  const wildcard = evidence({ scope: { type: "host", host: "*.example.org" } });
  assert.equal(validateEvidenceSet(evidenceSet(wildcard)).valid, false);
  assertDenied(resolveRights(ASSET, DATASET, evidenceSet(wildcard)), "invalid-evidence-set");
});

test("denied evidence blocks access and wins over a matching approval", () => {
  const deniedRecord = evidence({
    evidenceId: "ev-denied",
    status: "denied",
    licenceId: "CC-BY-NC-4.0",
    permissions: {
      commercialUse: false,
      redistribution: false,
      modification: false,
    },
    evidenceQuote: "This data may not be used for commercial purposes.",
  });
  const denied = resolveRights(ASSET, DATASET, evidenceSet(deniedRecord));
  assertDenied(denied, "evidence-denied");
  assert.equal(denied.status, "denied");
  assert.equal(denied.licenceId, "CC-BY-NC-4.0");
  assert.equal(denied.matchedEvidenceId, "ev-denied");

  const approvePublisher = evidence({
    evidenceId: "ev-allow",
    scope: { type: "publisher", publisher: "Example Publisher" },
  });
  const conflict = resolveRights(ASSET, DATASET, evidenceSet(approvePublisher, deniedRecord));
  assertDenied(conflict, "evidence-denied");
  assert.equal(conflict.matchedEvidenceId, "ev-denied");
});

test("no evidence, empty ledger, and catalog claims never allow content reads", () => {
  for (const input of [undefined, null, evidenceSet()]) {
    const result = resolveRights(ASSET, DATASET, input);
    assertDenied(result, "no-evidence");
    assert.equal(result.status, "unknown");
    assert.equal(result.claimStatus, "unknown");
    assert.equal(result.datasetClaimStatus, "confirmed-open");
    assert.equal(result.evidence, null);
  }

  // A harvested confirmed-open claim is recognized for accounting but is not evidence.
  const claimOnly = withAsset({
    licenceClaim: {
      status: "confirmed-open",
      normalizedId: "CC-BY-4.0",
      commercial: true,
      evidenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    },
  });
  const result = resolveRights(claimOnly.asset, claimOnly.dataset, evidenceSet());
  assertDenied(result, "no-evidence");
  assert.equal(result.claimStatus, "confirmed-open");
  assert.equal(result.licenceId, null);
});

test("scope mismatches fail closed across asset, dataset, publisher, and host constraints", () => {
  const cases = [
    {
      label: "asset key differs",
      record: evidence({ scope: { type: "asset", assetKey: "data.example:other:asset" } }),
    },
    {
      label: "asset datasetKey differs",
      record: evidence({
        scope: {
          type: "asset",
          assetKey: ASSET.key,
          datasetKey: "data.example:other-dataset",
        },
      }),
    },
    {
      label: "asset publisher constraint differs",
      record: evidence({
        scope: {
          type: "asset",
          assetKey: ASSET.key,
          publisher: "Different Publisher",
        },
      }),
    },
    {
      label: "asset host constraint differs",
      record: evidence({
        scope: {
          type: "asset",
          assetKey: ASSET.key,
          host: "other.example.org",
        },
      }),
    },
    {
      label: "publisher differs",
      record: evidence({ scope: { type: "publisher", publisher: "Other Publisher" } }),
    },
    {
      label: "publisherId differs",
      record: evidence({
        scope: {
          type: "publisher",
          publisher: "Example Publisher",
          publisherId: "publisher-2",
        },
      }),
    },
    {
      label: "host differs",
      record: evidence({ scope: { type: "host", host: "other.example.org" } }),
    },
  ];

  for (const { label, record } of cases) {
    const result = resolveRights(ASSET, DATASET, evidenceSet(record));
    assert.equal(result.allowed, false, label);
    assert.equal(result.status, "unknown", label);
    assert.equal(result.reason, "scope-mismatch", label);
  }
});

test("noncommercial and no-derivatives evidence cannot allow", () => {
  for (const key of ["commercialUse", "redistribution", "modification"]) {
    const record = evidence({
      permissions: {
        commercialUse: true,
        redistribution: true,
        modification: true,
        [key]: false,
      },
    });
    const validation = validateEvidenceRecord(record);
    assert.equal(validation.valid, false, key);
    assert.ok(
      validation.errors.some((error) => error.code === "confirmed-open-requires-all-permissions"),
      key
    );
    const result = resolveRights(ASSET, DATASET, evidenceSet(record));
    assertDenied(result, "invalid-evidence-set");
  }

  for (const licenceId of [
    "CC-BY-NC-4.0",
    "cc-by-nd-4.0",
    "GADM non-commercial license",
    "gadm-non-commercial",
    "https://creativecommons.org/licenses/by-nc/4.0/",
    "https://creativecommons.org/licenses/by-nd/4.0/",
    "all rights reserved",
  ]) {
    const record = evidence({ licenceId });
    const validation = validateEvidenceRecord(record);
    assert.equal(validation.valid, false, licenceId);
    assert.ok(
      validation.errors.some((error) => error.code === "restricted-licence-not-open"),
      licenceId
    );
    const result = resolveRights(ASSET, DATASET, evidenceSet(record));
    assertDenied(result, "invalid-evidence-set");
  }

  // Explicit denial records for restricted licences are valid and stay denied.
  for (const licenceId of ["CC-BY-NC-4.0", "CC-BY-ND-4.0"]) {
    const deniedRecord = evidence({
      status: "denied",
      licenceId,
      permissions: {
        commercialUse: false,
        redistribution: false,
        modification: false,
      },
    });
    assert.equal(validateEvidenceRecord(deniedRecord).valid, true);
    assertDenied(resolveRights(ASSET, DATASET, evidenceSet(deniedRecord)), "evidence-denied");
  }

  // Share-alike is allowed only with the condition recorded in the evidence.
  const shareAlike = evidence({
    licenceId: "CC-BY-SA-4.0",
    permissions: {
      commercialUse: true,
      redistribution: true,
      modification: true,
      attribution: true,
      shareAlike: true,
    },
  });
  const allowed = resolveRights(ASSET, DATASET, evidenceSet(shareAlike));
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.evidence.permissions.shareAlike, true);
});

test("malformed records and inputs are rejected fail-closed", async t => {
  const badRecords = [
    {
      label: "non-object",
      record: null,
      code: "evidence-expected-object",
    },
    {
      label: "http evidence URL",
      record: evidence({ evidenceUrl: "http://data.example.org/terms" }),
      code: "invalid-evidence-url",
    },
    {
      label: "credentialed evidence URL",
      record: evidence({ evidenceUrl: "https://user:pass@data.example.org/terms" }),
      code: "invalid-evidence-url",
    },
    {
      label: "missing quote and hash",
      record: evidence({ evidenceQuote: undefined, evidenceHash: undefined }),
      code: "evidence-quote-or-hash-required",
    },
    {
      label: "bad hash",
      record: evidence({ evidenceHash: "sha256:abc" }),
      code: "invalid-evidence-hash",
    },
    {
      label: "missing retrievedAt timezone",
      record: evidence({ retrievedAt: "2026-12-29T12:00:00" }),
      code: "invalid-retrieved-at",
    },
    {
      label: "missing modification permission",
      record: evidence({
        permissions: { commercialUse: true, redistribution: true },
      }),
      code: "invalid-permission",
    },
    {
      label: "non-boolean permission",
      record: evidence({
        permissions: {
          commercialUse: "true",
          redistribution: true,
          modification: true,
        },
      }),
      code: "invalid-permission",
    },
    {
      label: "empty reviewer",
      record: evidence({ reviewer: " " }),
      code: "missing-reviewer",
    },
    {
      label: "empty ruleId",
      record: evidence({ ruleId: "" }),
      code: "missing-rule-id",
    },
    {
      label: "unknown status",
      record: evidence({ status: "unknown" }),
      code: "invalid-status",
    },
    {
      label: "empty licenceId",
      record: evidence({ licenceId: "" }),
      code: "missing-licence-id",
    },
    {
      label: "asset scope missing key",
      record: evidence({ scope: { type: "asset" } }),
      code: "missing-asset-key",
    },
    {
      label: "publisher scope missing publisher",
      record: evidence({ scope: { type: "publisher" } }),
      code: "missing-publisher",
    },
    {
      label: "unknown scope type",
      record: evidence({ scope: { type: "dataset", datasetKey: DATASET.key } }),
      code: "invalid-scope-type",
    },
    {
      label: "host scope has scheme",
      record: evidence({ scope: { type: "host", host: "https://data.example.org" } }),
      code: "invalid-host",
    },
    {
      label: "unexpected evidence field",
      record: evidence({ assertedOpen: true }),
      code: "unexpected-field",
    },
    {
      label: "unexpected scope field",
      record: evidence({
        scope: { type: "host", host: "data.example.org", assetKey: ASSET.key },
      }),
      code: "unexpected-scope-field",
    },
  ];

  for (const { label, record, code } of badRecords) {
    const validation = validateEvidenceRecord(record);
    assert.equal(validation.valid, false, label);
    assert.ok(
      validation.errors.some((error) => error.code === code),
      `${label}: expected ${code}, got ${JSON.stringify(validation.errors)}`
    );
  }

  // A malformed record anywhere taints the whole ledger.
  const tainted = evidenceSet(
    evidence(),
    evidence({ evidenceUrl: "http://data.example.org/terms" })
  );
  assert.equal(validateEvidenceSet(tainted).valid, false);
  assertDenied(resolveRights(ASSET, DATASET, tainted), "invalid-evidence-set");

  const badSets = [
    null,
    [],
    { version: 2, evidence: [] },
    { version: 1 },
    { version: 1, evidence: {} },
    { version: 1, evidence: [], extra: true },
    { version: 1, updatedAt: "yesterday", evidence: [] },
  ];
  for (const badSet of badSets) {
    assert.equal(validateEvidenceSet(badSet).valid, false, JSON.stringify(badSet));
    const result = resolveRights(ASSET, DATASET, badSet);
    assert.equal(result.allowed, false, JSON.stringify(badSet));
  }

  // Malformed asset/dataset input never allows and never throws.
  const validSet = evidenceSet(evidence());
  assertDenied(resolveRights(null, DATASET, validSet), "invalid-asset");
  assertDenied(resolveRights({}, DATASET, validSet), "invalid-asset");
  assertDenied(resolveRights({ ...ASSET, key: "" }, DATASET, validSet), "invalid-asset");
  assertDenied(resolveRights(ASSET, "not-a-dataset", validSet), "invalid-dataset");

  for (const [asset, dataset] of [
    [undefined, undefined],
    [42, null],
    [[], []],
    [{ key: 7 }, { publisher: 9 }],
  ]) {
    const result = resolveRights(asset, dataset, validSet);
    assert.equal(result.allowed, false);
  }
});

test("harvested index claims are recognized but yield zero false allows", () => {
  const shardFiles = fs
    .readdirSync(SHARD_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort();
  assert.ok(shardFiles.length > 0, "expected harvested shards");

  let datasetCount = 0;
  let distributionCount = 0;
  let confirmedOpenClaims = 0;
  let unknownClaims = 0;
  const results = [];

  for (const name of shardFiles) {
    const shard = JSON.parse(fs.readFileSync(path.join(SHARD_DIR, name), "utf8"));
    for (const record of shard.records) {
      datasetCount += 1;
      for (const distribution of record.distributions ?? []) {
        distributionCount += 1;
        const result = resolveRights(distribution, record, evidenceSet());
        results.push(result);
        assert.equal(result.allowed, false, distribution.key);
        if (result.claimStatus === "confirmed-open") confirmedOpenClaims += 1;
        if (result.claimStatus === "unknown") unknownClaims += 1;
      }
    }
  }

  assert.equal(datasetCount, 813);
  assert.equal(distributionCount, 2120);
  assert.equal(results.length, 2120);
  assert.equal(confirmedOpenClaims, 182);
  assert.equal(unknownClaims, 1938);

  const summary = summarizeRights(results);
  assert.equal(summary.total, 2120);
  assert.equal(summary.allowed, 0);
  assert.equal(summary.denied, 0);
  assert.equal(summary.unknown, 2120);
  assert.deepEqual(summary.byStatus, { allowed: 0, denied: 0, unknown: 2120 });
  assert.equal(summary.byReason["no-evidence"], 2120);
  assert.equal(summary.byClaimStatus["confirmed-open"], 182);
  assert.equal(summary.byClaimStatus["unknown"], 1938);
});

test("summarizeRights reports counts and cannot inflate allowed", () => {
  const allowed = resolveRights(ASSET, DATASET, evidenceSet(evidence()));
  const deniedRecord = evidence({
    status: "denied",
    licenceId: "CC-BY-NC-4.0",
    permissions: { commercialUse: false, redistribution: false, modification: false },
  });
  const denied = resolveRights(ASSET, DATASET, evidenceSet(deniedRecord));
  const unknown = resolveRights(ASSET, DATASET, evidenceSet());
  const invalid = resolveRights(ASSET, DATASET, evidenceSet(evidence({ evidenceUrl: "http://x.test" })));

  const summary = summarizeRights([
    allowed,
    denied,
    unknown,
    invalid,
    { allowed: true, status: "unknown", reason: "spoofed", claimStatus: "unknown" },
  ]);
  assert.equal(summary.total, 5);
  assert.equal(summary.allowed, 1);
  assert.equal(summary.denied, 2);
  assert.equal(summary.unknown, 2);
  assert.deepEqual(summary.byStatus, { allowed: 1, denied: 2, unknown: 2 });
  assert.equal(summary.byReason["evidence-confirmed-open"], 1);
  assert.equal(summary.byReason["evidence-denied"], 1);
  assert.equal(summary.byReason["no-evidence"], 1);
  assert.equal(summary.byReason["invalid-evidence-set"], 1);
  assert.equal(summary.byReason.spoofed, 1);
  assert.equal(summary.byClaimStatus.unknown, 5);

  const empty = summarizeRights(null);
  assert.equal(empty.total, 0);
  assert.equal(empty.allowed, 0);
  assert.deepEqual(empty.byStatus, { allowed: 0, denied: 0, unknown: 0 });
});
