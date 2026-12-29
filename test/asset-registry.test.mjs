import test from "node:test";
import assert from "node:assert/strict";
import {
  validateProfile,
  createRegistry,
  isEligible,
  STATUS_ORDER,
} from "../src/assets/registry.js";

const NOW = "2026-12-29T12:00:00.000Z";
const CHECKED = "2026-12-29T09:00:00.000Z";
const EXPIRES = "2027-01-29T09:00:00.000Z";
const CHECKSUM = "a".repeat(64);

function profile(overrides = {}) {
  return {
    assetKey: "distribution:ns:test",
    datasetKey: "dataset:ns:test",
    status: "active",
    adapter: "generic-csv",
    canonicalUrl: "https://data.novascotia.ca/resource/test.csv",
    origin: { url: "https://data.novascotia.ca", reviewed: true },
    columns: [{ name: "year", type: "integer" }, { name: "value", type: "number" }],
    observedFields: [{ name: "year", type: "integer" }, { name: "value", type: "number" }],
    licenceEvidence: {
      status: "confirmed-open",
      evidenceUrl: "https://support.novascotia.ca/services/open-data-portal-licence",
      commercial: true,
      shareAlike: false,
    },
    checkedAt: CHECKED,
    expiresAt: EXPIRES,
    schemaComplete: true,
    checksum: CHECKSUM,
    ...overrides,
  };
}

test("eligible active profile passes all gates and is offered", () => {
  const record = profile();
  const validated = validateProfile(record);
  assert.equal(isEligible(validated, NOW), true);

  const registry = createRegistry([record], { now: NOW });
  assert.equal(registry.isEligible(record.assetKey), true);
  assert.deepEqual(registry.activeProfiles().map((p) => p.assetKey), [record.assetKey]);
  assert.equal(registry.stats().eligible, 1);
});

test("expired profiles are rejected at and after expiresAt", () => {
  const record = profile();
  assert.equal(isEligible(record, "2027-01-29T09:00:00.000Z"), false);
  assert.equal(isEligible(record, "2027-01-29T09:00:00.001Z"), false);
  assert.equal(isEligible(record, "2027-01-29T08:59:59.999Z"), true);

  const registry = createRegistry([record], { now: EXPIRES });
  assert.equal(registry.isEligible(record.assetKey), false);
  assert.deepEqual(registry.activeProfiles(), []);
  const stats = registry.stats();
  assert.equal(stats.eligible, 0);
  assert.equal(stats.expired, 1);
  assert.equal(stats.byStatus.active, 1);
});

test("quarantine withdraws a connector, records reason/time, and leaves input untouched", () => {
  const input = profile();
  const registry = createRegistry([input], { now: NOW });
  assert.equal(registry.activeProfiles().length, 1);

  const quarantined = registry.quarantine(
    input.assetKey,
    "schema drift on fresh probe",
    "2026-12-29T13:00:00.000Z"
  );
  assert.equal(quarantined.status, "quarantined");
  assert.equal(quarantined.quarantineReason, "schema drift on fresh probe");
  assert.equal(quarantined.quarantinedAt, "2026-12-29T13:00:00.000Z");
  assert.equal(quarantined.previousStatus, "active");
  assert.equal(input.status, "active");
  assert.equal(input.quarantineReason, undefined);

  assert.equal(registry.isEligible(input.assetKey), false);
  assert.deepEqual(registry.activeProfiles(), []);
  assert.equal(registry.lookup(input.assetKey).status, "quarantined");
  assert.equal(registry.stats().byStatus.quarantined, 1);
  assert.equal(registry.stats().byStatus.active, 0);
  assert.equal(registry.stats().eligible, 0);

  assert.throws(() => registry.quarantine("missing-key", "drift", NOW), /unknown assetKey/);
  assert.throws(() => registry.quarantine(input.assetKey, "  ", NOW), /reason/);
});

test("rights-pending and rights-blocked profiles are never eligible", () => {
  const pendingStatus = profile({ status: "pending" });
  const pendingRights = profile({
    assetKey: "distribution:ns:pending-rights",
    datasetKey: "dataset:ns:pending-rights",
    licenceEvidence: {
      status: "pending",
      evidenceUrl: "https://data.novascotia.ca/licence",
    },
  });
  const unknownRights = profile({
    assetKey: "distribution:ns:unknown-rights",
    datasetKey: "dataset:ns:unknown-rights",
    licenceEvidence: { status: "unknown", evidenceUrl: null },
  });
  const rightsBlocked = profile({
    assetKey: "distribution:ns:blocked",
    datasetKey: "dataset:ns:blocked",
    status: "rights-blocked",
    licenceEvidence: { status: "ineligible", evidenceUrl: null },
  });

  for (const record of [pendingStatus, pendingRights, unknownRights, rightsBlocked]) {
    assert.equal(isEligible(validateProfile(record), NOW), false);
  }

  const registry = createRegistry(
    [pendingStatus, pendingRights, unknownRights, rightsBlocked],
    { now: NOW }
  );
  assert.deepEqual(registry.activeProfiles(), []);
  assert.equal(registry.stats().byStatus.pending, 1);
  assert.equal(registry.stats().byStatus["rights-blocked"], 1);
  assert.equal(registry.stats().eligible, 0);
});

test("confirmed-open rights without HTTPS evidence is rejected at validation time", () => {
  assert.throws(
    () =>
      validateProfile(
        profile({
          licenceEvidence: { status: "confirmed-open", evidenceUrl: null },
        })
      ),
    /confirmed-open requires an HTTPS evidenceUrl/
  );
  assert.throws(
    () =>
      validateProfile(
        profile({
          licenceEvidence: {
            status: "confirmed-open",
            evidenceUrl: "http://example.org/licence",
          },
        })
      ),
    /evidenceUrl must be an HTTPS URL/
  );
});

test("unreviewed or mismatched origins block eligibility without inference", () => {
  const unreviewed = profile({ origin: { url: "https://data.novascotia.ca", reviewed: false } });
  assert.equal(isEligible(validateProfile(unreviewed), NOW), false);

  const mismatched = profile({
    canonicalUrl: "https://data.novascotia.ca/resource/test.csv",
    origin: { url: "https://open.canada.ca", reviewed: true },
  });
  assert.throws(() => validateProfile(mismatched), /match the canonicalUrl origin/);
  assert.equal(isEligible(mismatched, NOW), false);
});

test("missing or incomplete schema and bad checksum block eligibility", () => {
  const incomplete = profile({ schemaComplete: false });
  const noObserved = profile({
    assetKey: "distribution:no-observed",
    datasetKey: "dataset:no-observed",
    observedFields: [],
  });
  const noChecksum = profile({
    assetKey: "distribution:no-checksum",
    datasetKey: "dataset:no-checksum",
    checksum: null,
  });
  const badChecksum = profile({
    assetKey: "distribution:bad-checksum",
    datasetKey: "dataset:bad-checksum",
    checksum: "not-a-sha256",
  });

  assert.equal(isEligible(validateProfile(incomplete), NOW), false);
  assert.equal(isEligible(validateProfile(noObserved), NOW), false);
  assert.equal(isEligible(validateProfile(noChecksum), NOW), false);
  assert.throws(() => validateProfile(badChecksum), /checksum/);
  assert.equal(isEligible({ ...profile(), checksum: "1234" }, NOW), false);
  assert.equal(isEligible({ ...profile(), schemaComplete: undefined }, NOW), false);
  assert.equal(isEligible({ ...profile(), observedFields: [] }, NOW), false);
});

test("lookup works by assetKey and datasetKey and rejects duplicate asset keys", () => {
  const a1 = profile({ assetKey: "asset-b", datasetKey: "dataset-shared" });
  const a2 = profile({ assetKey: "asset-a", datasetKey: "dataset-shared" });
  const other = profile({ assetKey: "asset-c", datasetKey: "dataset-other" });
  const registry = createRegistry([a1, a2, other], { now: NOW });

  assert.equal(registry.lookup("asset-b").assetKey, "asset-b");
  assert.equal(registry.lookupByAssetKey("asset-a").datasetKey, "dataset-shared");
  assert.equal(registry.lookup("missing"), null);
  assert.equal(registry.lookupByAssetKey(42), null);

  assert.deepEqual(
    registry.lookupByDatasetKey("dataset-shared").map((p) => p.assetKey),
    ["asset-a", "asset-b"]
  );
  assert.deepEqual(
    registry.lookupDataset("dataset-other").map((p) => p.assetKey),
    ["asset-c"]
  );
  assert.deepEqual(registry.lookupByDatasetKey("unknown"), []);

  assert.throws(
    () =>
      createRegistry(
        [profile({ assetKey: "dup" }), profile({ assetKey: "dup", datasetKey: "other" })],
        { now: NOW }
      ),
    /duplicate assetKey: dup/
  );
});

test("activeProfiles and stats are deterministic with stable ordering", () => {
  const records = [
    profile({ assetKey: "z-active", datasetKey: "d3" }),
    profile({ assetKey: "a-active", datasetKey: "d1" }),
    profile({
      assetKey: "m-expired",
      datasetKey: "d2",
      expiresAt: "2026-12-01T00:00:00.000Z",
      checkedAt: "2026-11-01T00:00:00.000Z",
    }),
    profile({ assetKey: "p-pending", datasetKey: "d4", status: "pending" }),
    profile({ assetKey: "q-quarantine", datasetKey: "d5", status: "quarantined" }),
    profile({ assetKey: "r-rights", datasetKey: "d6", status: "rights-blocked" }),
    profile({ assetKey: "u-unavailable", datasetKey: "d7", status: "unavailable" }),
    profile({ assetKey: "s-unsupported", datasetKey: "d8", status: "unsupported" }),
  ];

  const forward = createRegistry(records, { now: NOW });
  const reverse = createRegistry([...records].reverse(), { now: NOW });

  assert.deepEqual(
    forward.activeProfiles().map((p) => p.assetKey),
    ["a-active", "z-active"]
  );
  assert.deepEqual(
    forward.activeProfiles().map((p) => p.assetKey),
    reverse.activeProfiles().map((p) => p.assetKey)
  );
  assert.deepEqual(
    forward.profiles().map((p) => p.assetKey),
    [
      "a-active",
      "m-expired",
      "p-pending",
      "q-quarantine",
      "r-rights",
      "s-unsupported",
      "u-unavailable",
      "z-active",
    ]
  );

  const stats = forward.stats();
  assert.deepEqual(Object.keys(stats), ["total", "eligible", "expired", "byStatus"]);
  assert.deepEqual(Object.keys(stats.byStatus), [...STATUS_ORDER]);
  assert.deepEqual(stats.byStatus, {
    active: 3,
    pending: 1,
    quarantined: 1,
    "rights-blocked": 1,
    unavailable: 1,
    unsupported: 1,
  });
  assert.equal(stats.total, 8);
  assert.equal(stats.eligible, 2);
  assert.equal(stats.expired, 1);
  assert.deepEqual(reverse.stats(), stats);
});

test("validateProfile enforces required fields, URL rules and timestamps", () => {
  assert.throws(() => validateProfile({}), /missing required field: assetKey/);
  assert.throws(() => validateProfile({ ...profile(), status: "verified" }), /status must be one of/);
  assert.throws(
    () => validateProfile({ ...profile(), canonicalUrl: "http://data.novascotia.ca/a.csv" }),
    /canonicalUrl must be an HTTPS URL/
  );
  assert.throws(
    () => validateProfile({ ...profile(), origin: { url: "https://data.novascotia.ca/path", reviewed: true } }),
    /origin.url must be an HTTPS origin/
  );
  assert.throws(
    () => validateProfile({ ...profile(), origin: { url: "https://data.novascotia.ca", reviewed: "yes" } }),
    /origin.reviewed must be an explicit boolean/
  );
  assert.throws(
    () => validateProfile({ ...profile(), checkedAt: "not-a-date" }),
    /checkedAt must be an ISO timestamp/
  );
  assert.throws(
    () =>
      validateProfile({
        ...profile(),
        checkedAt: "2027-01-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    /expiresAt must be later than checkedAt/
  );
  assert.throws(
    () => validateProfile({ ...profile(), columns: [{ type: "integer" }] }),
    /columns\[0\]\.name/
  );
  assert.throws(
    () => validateProfile({ ...profile(), schemaComplete: "true" }),
    /schemaComplete must be a boolean/
  );
});
