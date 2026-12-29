import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildInventory } from "../src/assets/inventory.js";
import { summarizeLedger } from "../src/assets/report.js";
import { reportLedger, publishAssets } from "../src/assets/pipeline.js";

const inventory = buildInventory();

test("inventory exposes all 813 dataset records including 238 with zero distributions", () => {
  assert.equal(inventory.datasets.length, 813);
  assert.equal(inventory.summary.datasetRecords, 813);
  assert.equal(inventory.summary.datasetRecordsWithAssets, 575);
  assert.equal(inventory.summary.datasetRecordsWithoutDistributions, 238);

  const without = inventory.datasets.filter((record) => !record.hasDistributions);
  const withAssets = inventory.datasets.filter((record) => record.hasDistributions);
  assert.equal(withAssets.length, 575);
  assert.equal(without.length, 238);
  for (const record of without) {
    assert.equal(record.distributionCount, 0);
  }
  for (const record of withAssets) {
    assert.ok(record.distributionCount > 0);
  }
  assert.equal(
    inventory.datasets.reduce((sum, record) => sum + record.distributionCount, 0),
    2120,
  );

  // Zero-distribution dataset records never become invented distributions.
  assert.equal(inventory.entries.length, 2120);
  assert.equal(inventory.summary.distributions, 2120);
  const datasetKeysWithEntries = new Set(
    inventory.entries.map((entry) => entry.datasetKey),
  );
  assert.equal(datasetKeysWithEntries.size, 575);
  for (const record of without) {
    assert.equal(datasetKeysWithEntries.has(record.key), false);
  }

  const bySource = {};
  for (const record of without) {
    bySource[record.source] = (bySource[record.source] || 0) + 1;
  }
  assert.deepEqual(bySource, {
    "data.europa.eu": 8,
    "data.gov": 29,
    registry: 1,
    statcan: 200,
  });

  const keys = inventory.datasets.map((record) => record.key);
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(new Set(keys).size, 813);
});

test("summarizeLedger reconciles index dataset coverage with zero-distribution records", () => {
  const entries = [
    {
      key: "src:d1#1",
      datasetKey: "src:d1",
      source: "src",
      classification: "tabular-file",
      rights: "confirmed-open",
      reachability: "reachable",
      verification: "verified",
      disposition: "active-connector",
    },
    {
      key: "src:d2#1",
      datasetKey: "src:d2",
      source: "src",
      classification: "unknown",
      rights: "pending",
      reachability: "not-probed",
      verification: "skipped",
      disposition: "metadata-only",
    },
  ];
  const datasets = [
    { key: "src:d1", distributionCount: 1, hasDistributions: true },
    { key: "src:d2", distributionCount: 1, hasDistributions: true },
    { key: "src:d3", distributionCount: 0, hasDistributions: false },
  ];

  const summary = summarizeLedger(entries, {
    expected: { datasetRecords: 3, distributions: 2 },
    datasets,
  });
  assert.deepEqual(summary.totals, {
    assets: 2,
    distributions: 2,
    datasetRecords: 3,
    datasetRecordsWithAssets: 2,
    datasetRecordsWithoutDistributions: 1,
  });
  assert.deepEqual(summary.datasetRollup, {
    source: "index",
    datasetRecords: 3,
    datasetRecordsWithAssets: 2,
    datasetRecordsWithoutDistributions: 1,
    distributions: 2,
    dispositions: { "active-connector": 1, "metadata-only": 1 },
    unmatchedLedgerDatasetRecords: 0,
  });
  assert.equal(summary.reconciliation.ok, true);
  assert.deepEqual(summary.reconciliation.actual, {
    datasetRecords: 3,
    distributions: 2,
    datasetRecordsWithAssets: 2,
    datasetRecordsWithoutDistributions: 1,
  });

  const mismatch = summarizeLedger(entries, {
    expected: { datasetRecords: 2, distributions: 2 },
    datasets,
  });
  assert.equal(mismatch.reconciliation.ok, false);
  assert.deepEqual(mismatch.reconciliation.mismatches, [
    { metric: "datasetRecords", expected: 2, actual: 3 },
  ]);
});

test("reportLedger reconciles the full ledger to 813 records and 2120 distributions", async () => {
  const result = await reportLedger({ format: "json" });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.totals.datasetRecords, 813);
  assert.equal(result.summary.totals.datasetRecordsWithAssets, 575);
  assert.equal(result.summary.totals.datasetRecordsWithoutDistributions, 238);
  assert.equal(result.summary.totals.distributions, 2120);
  assert.equal(result.summary.datasetRollup.datasetRecords, 813);
  assert.equal(result.summary.datasetRollup.datasetRecordsWithAssets, 575);
  assert.equal(
    result.summary.datasetRollup.datasetRecordsWithoutDistributions,
    238,
  );
  assert.equal(result.summary.datasetRollup.distributions, 2120);
  const dispositions = result.summary.datasetRollup.dispositions;
  assert.equal(
    Object.values(dispositions).reduce((sum, count) => sum + count, 0),
    2120,
  );
  assert.equal(
    Object.values(result.summary.counts.byDisposition).reduce(
      (sum, count) => sum + count,
      0,
    ),
    2120,
  );
});

test("publish manifest includes dataset rollup and keeps only 2120 distribution profiles", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-rollup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const result = await publishAssets({
    outDir: dir,
    write: true,
    shardSize: 500,
    clock: () => Date.parse("2026-12-29T12:00:00.000Z"),
  });
  assert.equal(result.ok, true);
  assert.equal(result.written, true);
  const manifest = JSON.parse(
    await fs.readFile(path.join(dir, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.totals.datasetRecords, 813);
  assert.equal(manifest.totals.datasetRecordsWithAssets, 575);
  assert.equal(manifest.totals.datasetRecordsWithoutDistributions, 238);
  assert.equal(manifest.totals.distributions, 2120);
  assert.equal(manifest.totals.assets, 2120);
  assert.equal(manifest.datasetRollup.datasetRecords, 813);
  assert.equal(manifest.datasetRollup.datasetRecordsWithAssets, 575);
  assert.equal(manifest.datasetRollup.datasetRecordsWithoutDistributions, 238);
  assert.equal(manifest.datasetRollup.distributions, 2120);
  assert.equal(manifest.reconciliation.ok, true);

  let profileCount = 0;
  const zeroDistributionKeys = new Set(
    inventory.datasets
      .filter((record) => !record.hasDistributions)
      .map((record) => record.key),
  );
  for (const shard of manifest.shards) {
    const shardJson = JSON.parse(
      await fs.readFile(path.join(dir, shard.path), "utf8"),
    );
    profileCount += shardJson.profiles.length;
    for (const profile of shardJson.profiles) {
      assert.equal(zeroDistributionKeys.has(profile.datasetKey), false);
    }
  }
  assert.equal(profileCount, 2120);
});
