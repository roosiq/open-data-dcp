import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import candidates from "../data/licence-evidence/candidates/v1.candidates.json" with { type: "json" };
import evidenceV1 from "../data/licence-evidence/v1.json" with { type: "json" };
import { buildInventory } from "../src/assets/inventory.js";
import {
  resolveRights,
  summarizeRights,
  validateEvidenceSet,
} from "../src/assets/rights.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const V1_PATH = path.join(REPO, "data/licence-evidence/v1.json");
const V1_SHA256 =
  "669a048ed7e0612531228872452c54325948f9259348446e964f642e27d1aa54";

const EXPECTED_COUNT = 175;
const EXPECTED_BY_LICENCE = {
  "CC-BY-4.0": 123,
  "CC0-1.0": 41,
  "OGL-Canada-2.0": 2,
  "LicenseRef-NovaScotia-OGL": 7,
  "LicenseRef-Statistics-Canada-Open-Licence": 1,
  "LicenseRef-Eurostat-Reuse-Policy": 1,
};
const ALLOWED_LICENCE_IDS = new Set(Object.keys(EXPECTED_BY_LICENCE));

const EXCLUDED_KEYS = [
  "data.gov:local-area-unemployment-statistics:a429ff6c2935fda8",
  "registry:datacite:dois:datasets",
  "registry:europa:catalog:datasets",
  "registry:europa:catalog:distributions",
  "registry:usgov:catalog:datasets",
  "registry:usgov:catalog:resources",
  "registry:usgov:federal-register:documents",
];

const inventory = buildInventory();

function datasetFor(entry) {
  return {
    key: entry.datasetKey,
    publisher: entry.publisher,
    publisherId: entry.publisherId,
  };
}

test("candidate ledger validates against rights.js schema with expected counts", () => {
  const validation = validateEvidenceSet(candidates);
  assert.equal(
    validation.valid,
    true,
    `validation errors: ${JSON.stringify(validation.errors.slice(0, 5))}`
  );
  assert.equal(validation.count, EXPECTED_COUNT);
  assert.equal(candidates.version, 1);
  assert.match(
    candidates.updatedAt,
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))$/
  );

  const ids = new Set();
  const assetKeys = new Set();
  const byLicence = {};
  let latestRetrievedAt = 0;

  for (const record of candidates.evidence) {
    assert.equal(record.status, "confirmed-open");
    assert.equal(record.scope.type, "asset");
    assert.deepEqual(Object.keys(record.scope).sort(), ["assetKey", "type"]);
    assert.ok(record.scope.assetKey.length > 0);
    assert.ok(ALLOWED_LICENCE_IDS.has(record.licenceId), record.licenceId);
    assert.ok(record.evidenceUrl.startsWith("https://"));
    assert.ok(record.evidenceQuote.trim().length > 0);
    assert.match(record.reviewer, /automated/i);
    assert.ok(!/\b(human|person)\b/i.test(record.reviewer));
    assert.ok(record.ruleId.length > 0);
    assert.equal(record.permissions.commercialUse, true);
    assert.equal(record.permissions.redistribution, true);
    assert.equal(record.permissions.modification, true);
    assert.equal(typeof record.permissions.attribution, "boolean");
    assert.equal(typeof record.permissions.shareAlike, "boolean");

    assert.ok(!ids.has(record.evidenceId), `duplicate evidenceId ${record.evidenceId}`);
    ids.add(record.evidenceId);
    assert.ok(!assetKeys.has(record.scope.assetKey), `duplicate assetKey ${record.scope.assetKey}`);
    assetKeys.add(record.scope.assetKey);

    const retrieved = Date.parse(record.retrievedAt);
    assert.ok(Number.isFinite(retrieved));
    if (retrieved > latestRetrievedAt) latestRetrievedAt = retrieved;
    byLicence[record.licenceId] = (byLicence[record.licenceId] ?? 0) + 1;
  }

  assert.deepEqual(byLicence, EXPECTED_BY_LICENCE);
  assert.equal(assetKeys.size, EXPECTED_COUNT);
  assert.ok(Date.parse(candidates.updatedAt) >= latestRetrievedAt);
});

test("every candidate is an exact existing asset key and resolves allowed; all others do not", () => {
  const candidateByKey = new Map(
    candidates.evidence.map((record) => [record.scope.assetKey, record])
  );
  const results = [];

  for (const entry of inventory.entries) {
    const result = resolveRights(entry, datasetFor(entry), candidates);
    results.push(result);
    const record = candidateByKey.get(entry.key);
    if (record) {
      assert.equal(result.allowed, true, `${entry.key}: ${JSON.stringify(result)}`);
      assert.equal(result.status, "allowed");
      assert.equal(result.reason, "evidence-confirmed-open");
      assert.equal(result.matchedScopeType, "asset");
      assert.equal(result.matchedEvidenceId, record.evidenceId);
      assert.equal(result.licenceId, record.licenceId);
    } else {
      assert.equal(result.allowed, false, `unexpected allowed asset ${entry.key}`);
    }
  }

  for (const key of candidateByKey.keys()) {
    assert.ok(inventory.entriesByKey.has(key), `candidate key missing from index: ${key}`);
  }

  const summary = summarizeRights(results);
  assert.equal(summary.total, 2120);
  assert.equal(summary.allowed, EXPECTED_COUNT);
  assert.equal(summary.denied, 0);
  assert.equal(summary.unknown, 2120 - EXPECTED_COUNT);
});

test("explicitly excluded claims remain disallowed and are absent from the candidate ledger", () => {
  const candidateKeys = new Set(candidates.evidence.map((record) => record.scope.assetKey));
  for (const key of EXCLUDED_KEYS) {
    const entry = inventory.entriesByKey.get(key);
    assert.ok(entry, `excluded key missing from index: ${key}`);
    assert.ok(!candidateKeys.has(key), `excluded key present in candidates: ${key}`);

    const result = resolveRights(entry, datasetFor(entry), candidates);
    assert.equal(result.allowed, false, `${key} must remain disallowed`);
    assert.notEqual(result.status, "allowed");
    assert.equal(result.reason, "scope-mismatch");
    assert.equal(result.evidence, null);
  }
});

test("active v1.json matches the reviewed candidate set and grants only its assets", () => {
  assert.deepEqual(evidenceV1.evidence, candidates.evidence);
  const validation = validateEvidenceSet(evidenceV1);
  assert.equal(validation.valid, true);
  assert.equal(validation.count, EXPECTED_COUNT);

  const results = inventory.entries.map((entry) =>
    resolveRights(entry, datasetFor(entry), evidenceV1)
  );
  const summary = summarizeRights(results);
  assert.equal(summary.allowed, EXPECTED_COUNT);
  assert.equal(summary.total, 2120);
});
