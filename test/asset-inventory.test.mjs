import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildInventory,
  canonicalizeUrl,
  InventoryError,
  RESOURCE_STATES,
  TRACKING_PARAMETERS,
} from "../src/assets/inventory.js";

const inventory = buildInventory();

test("baseline inventory counts match the approved snapshot exactly", () => {
  const { summary } = inventory;
  assert.equal(summary.datasetRecords, 813);
  assert.equal(summary.distributions, 2120);
  assert.equal(summary.distributionsWithUrl, 2048);
  assert.equal(summary.noResourceUrl, 72);
  assert.equal(summary.httpsUrls, 2048);
  assert.equal(summary.httpUrls, 0);
  assert.equal(summary.invalidResourceUrls, 0);
  assert.equal(summary.uniqueUrls, 1911);
  assert.equal(summary.hosts, 209);
  assert.equal(summary.redundantUrlReferences, 137);
  assert.equal(summary.multiReferenceTargets, 75);
  assert.equal(summary.maxReferencesPerTarget, 38);

  assert.equal(inventory.entries.length, 2120);
  assert.equal(inventory.entriesByKey.size, 2120);
  assert.equal(inventory.dedupe.size, 1911);
  assert.equal(inventory.canonicalUrls.size, 1911);
  assert.equal(inventory.targets.length, 1911);

  assert.deepEqual(summary.byResourceState, {
    "has-resource-url": 2048,
    "no-resource-url": 72,
    "invalid-resource-url": 0,
  });
  assert.equal(
    Object.values(summary.hostCounts).reduce((sum, count) => sum + count, 0),
    2048
  );
  // 1,911 unique URLs must also mean 1,911 unique hosts buckets, with 209 distinct hosts.
  assert.equal(Object.keys(summary.hostCounts).length, 209);
});

test("stable IDs reproduce across runs and match the harvested distribution keys", () => {
  const second = buildInventory();
  assert.deepEqual(
    second.entries.map((entry) => entry.id),
    inventory.entries.map((entry) => entry.id)
  );
  assert.deepEqual(second.entries, inventory.entries);
  assert.deepEqual(second.summary, inventory.summary);

  const ids = inventory.entries.map((entry) => entry.id);
  assert.equal(new Set(ids).size, 2120);
  for (const entry of inventory.entries) {
    assert.equal(entry.id, entry.key);
    assert.equal(typeof entry.key, "string");
    assert.ok(entry.key.length > 0);
    assert.equal(typeof entry.datasetKey, "string");
    assert.equal(inventory.entriesByKey.get(entry.id), entry);
  }
  // Sorted output is deterministic regardless of shard order.
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(ids, sorted);

  assert.equal(
    inventory.entriesByKey.get(
      "data.gov:estimated-u-s-population-1776-to-2026-f0c34:8fbdb80326cdd58f"
    ).key,
    "data.gov:estimated-u-s-population-1776-to-2026-f0c34:8fbdb80326cdd58f"
  );
});

test("72 distributions without a URL carry the explicit no-resource-url state", () => {
  const missing = inventory.entries.filter(
    (entry) => entry.resourceState === RESOURCE_STATES.NO_RESOURCE_URL
  );
  assert.equal(missing.length, 72);
  for (const entry of missing) {
    assert.equal(entry.url, null);
    assert.equal(entry.accessUrl, null);
    assert.equal(entry.rawUrl, null);
    assert.equal(entry.urlField, null);
    assert.equal(entry.canonicalUrl, null);
    assert.equal(entry.host, null);
    assert.equal(entry.urlError, null);
  }
  const missingKeys = new Set(missing.map((entry) => entry.key));
  for (const keys of inventory.dedupe.values()) {
    for (const key of keys) {
      assert.ok(!missingKeys.has(key), `${key} has no URL and must not be a fetch target`);
    }
  }
  const sample = inventory.entriesByKey.get(
    "data.europa.eu:c_l219-1cc8edb6-9a2a-4c0d-b116-8004f288d227:8cdc406f-7c0b-4308-bb02-0c2a858f3cc9"
  );
  assert.equal(sample.resourceState, "no-resource-url");
  assert.equal(sample.canonicalUrl, null);
});

test("dedupe preserves every distribution reference exactly once", () => {
  const references = [];
  for (const [canonicalUrl, keys] of inventory.dedupe) {
    assert.equal(new Set(keys).size, keys.length, `duplicate reference in ${canonicalUrl}`);
    assert.deepEqual(
      keys,
      [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      `keys for ${canonicalUrl} must be sorted`
    );
    for (const key of keys) {
      const entry = inventory.entriesByKey.get(key);
      assert.ok(entry, `missing entry for dedupe key ${key}`);
      assert.equal(entry.canonicalUrl, canonicalUrl);
      assert.equal(entry.resourceState, RESOURCE_STATES.HAS_RESOURCE_URL);
      references.push(key);
    }
  }
  assert.equal(references.length, 2048);
  assert.equal(new Set(references).size, 2048);

  const urlBearing = inventory.entries.filter(
    (entry) => entry.resourceState === RESOURCE_STATES.HAS_RESOURCE_URL
  );
  assert.equal(urlBearing.length, 2048);
  assert.deepEqual(new Set(references), new Set(urlBearing.map((entry) => entry.key)));

  for (const [rawUrl, canonicalUrl] of inventory.canonicalUrls) {
    assert.equal(typeof rawUrl, "string");
    assert.equal(canonicalUrl, canonicalizeUrl(rawUrl));
  }
  assert.equal(inventory.canonicalUrls.size, 1911);

  // A heavily mirrored publisher URL keeps all 38 original distribution keys.
  const mirrored = "https://www.statcan.gc.ca/en/public/beyond20-20";
  const mirroredKeys = inventory.dedupe.get(mirrored);
  assert.equal(mirroredKeys.length, 38);
  assert.equal(mirroredKeys[0], "open.canada.ca:023a58c2-5e78-44ed-9ba4-bc31ffc6cc6a");
  assert.equal(mirroredKeys.at(-1), "open.canada.ca:fadf48d0-c32d-4c3c-a31c-40b6905ca352");
  for (const key of mirroredKeys) {
    assert.equal(inventory.entriesByKey.get(key).rawUrl, mirrored);
  }
  for (const target of inventory.targets) {
    assert.deepEqual(target.distributionKeys, inventory.dedupe.get(target.canonicalUrl));
    assert.equal(target.host, new URL(target.canonicalUrl).hostname);
  }
});

test("raw URLs, keys, declared columns, licence and provenance are preserved", () => {
  const entry = inventory.entriesByKey.get(
    "data.gov:estimated-u-s-population-1776-to-2026-f0c34:8fbdb80326cdd58f"
  );
  assert.equal(entry.datasetKey, "data.gov:estimated-u-s-population-1776-to-2026-f0c34");
  assert.equal(entry.urlField, "url");
  assert.equal(
    entry.url,
    "https://www.data.va.gov/api/v3/views/s2qu-tnuj/query.json?accessType=DOWNLOAD"
  );
  assert.equal(entry.accessUrl, "https://www.data.va.gov/d/s2qu-tnuj");
  assert.equal(entry.rawUrl, entry.url);
  assert.equal(
    entry.canonicalUrl,
    "https://www.data.va.gov/api/v3/views/s2qu-tnuj/query.json?accessType=DOWNLOAD"
  );
  assert.equal(entry.host, "www.data.va.gov");
  assert.equal(entry.source, "data.gov");
  assert.equal(entry.licenceClaim.status, "unknown");
  assert.ok(Array.isArray(entry.provenance) && entry.provenance.length === 1);
  assert.equal(entry.provenance[0].source, "data.gov");
  assert.equal(
    entry.provenance[0].rawSourcePath,
    "https://catalog.data.gov/dataset/estimated-u-s-population-1776-to-2026-f0c34"
  );

  for (const item of inventory.entries) {
    assert.ok(Array.isArray(item.columns));
    assert.ok(Array.isArray(item.provenance));
    assert.ok(item.licenceClaim && typeof item.licenceClaim === "object");
    assert.equal(item.nodeIds.dataset, `dataset:${item.datasetKey}`);
    assert.equal(item.nodeIds.distribution, `distribution:${item.key}`);
    assert.equal(item.nodeLinked.dataset, true);
    assert.equal(item.nodeLinked.distribution, true);
  }

  // Fragment-bearing publisher URLs stay distinct canonical targets.
  const fragmentEntry = inventory.entriesByKey.get(
    "data.gov:comparison-of-state-unemployment-insurance-ui-laws:46598604a21b5ed0"
  );
  assert.equal(
    fragmentEntry.canonicalUrl,
    "https://oui.doleta.gov/unemploy/statelaws.asp#RecentStatelaw"
  );
  assert.equal(
    inventory.dedupe.get("https://oui.doleta.gov/unemploy/statelaws.asp#RecentStatelaw").length,
    1
  );
});

test("node snapshot linkage covers all 2,120 distributions and 813 datasets", () => {
  assert.ok(inventory.nodeLinkage);
  assert.equal(inventory.nodeLinkage.nodeCounts.dataset, 813);
  assert.equal(inventory.nodeLinkage.nodeCounts.distribution, 2120);
  assert.equal(inventory.nodeLinkage.linked.datasetEntries, 2120);
  assert.equal(inventory.nodeLinkage.linked.distributionEntries, 2120);
  assert.deepEqual(inventory.summary.nodeLinkage, inventory.nodeLinkage);
});

test("conservative URL canonicalization is deterministic and preserves resource identity", () => {
  assert.equal(canonicalizeUrl(null), null);
  assert.equal(canonicalizeUrl("   "), null);
  assert.equal(
    canonicalizeUrl("HTTPS://EXAMPLE.COM:443/path?utm_source=newsletter&b=2&a=1#Section"),
    "https://example.com/path?a=1&b=2#Section"
  );
  assert.equal(
    canonicalizeUrl("https://example.com/path?a=1&b=2#Section"),
    "https://example.com/path?a=1&b=2#Section"
  );
  assert.equal(
    canonicalizeUrl("https://example.com?b=2&a=1&fbclid=abc&gclid=def"),
    "https://example.com/?a=1&b=2"
  );
  assert.equal(
    canonicalizeUrl("https://example.com/Path/?a=1"),
    "https://example.com/Path/?a=1"
  );
  assert.equal(
    canonicalizeUrl("https://example.com/resource?accessType=DOWNLOAD"),
    "https://example.com/resource?accessType=DOWNLOAD"
  );
  assert.ok(TRACKING_PARAMETERS.has("gclid"));
  assert.throws(() => canonicalizeUrl("not a url"), InventoryError);
  assert.throws(() => canonicalizeUrl("ftp://example.com/file"), /Unsupported URL scheme/);
  assert.throws(() => canonicalizeUrl(42), /URL must be a string/);
});

test("inventory building performs no network calls", () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("network access is forbidden during inventory building");
  };
  try {
    const offline = buildInventory();
    assert.equal(fetchCalls, 0);
    assert.equal(offline.entries.length, 2120);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function writeFixture(t, { manifest, shard, shardFile = "shards/source-0001.json" }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-inventory-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, "shards"), { recursive: true });
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  if (shard !== undefined) {
    await fs.writeFile(path.join(dir, shardFile), JSON.stringify(shard));
  }
  return dir;
}

const baseRecord = {
  key: "source:dataset-1",
  source: "source",
  title: "Dataset",
  distributions: [
    { key: "source:dataset-1:dist-1", url: "https://example.com/a.csv" },
  ],
};
const baseShard = {
  shardId: "source-0001",
  source: "source",
  recordCount: 1,
  records: [baseRecord],
};
const baseManifest = {
  indexVersion: "v1",
  totalRecords: 1,
  coverage: { records: 1, distributions: 1 },
  shards: [
    { path: "shards/source-0001.json", shardId: "source-0001", source: "source", recordCount: 1, records: 1 },
  ],
};

test("inconsistent source counts fail with a clear InventoryError", async (t) => {
  const badTotal = await writeFixture(t, {
    manifest: { ...baseManifest, totalRecords: 2 },
    shard: baseShard,
  });
  assert.throws(
    () => buildInventory({ indexDir: badTotal, nodeManifestPath: false }),
    (error) => error instanceof InventoryError && /totalRecords is 2 but shards contain 1/.test(error.message)
  );

  const badShardCount = await writeFixture(t, {
    manifest: {
      ...baseManifest,
      shards: [{ ...baseManifest.shards[0], recordCount: 2 }],
    },
    shard: baseShard,
  });
  assert.throws(
    () => buildInventory({ indexDir: badShardCount, nodeManifestPath: false }),
    (error) => error instanceof InventoryError && /contained 1 records, manifest recordCount says 2/.test(error.message)
  );

  const badCoverage = await writeFixture(t, {
    manifest: { ...baseManifest, coverage: { records: 1, distributions: 2 } },
    shard: baseShard,
  });
  assert.throws(
    () => buildInventory({ indexDir: badCoverage, nodeManifestPath: false }),
    (error) => error instanceof InventoryError && /coverage\.distributions is 2 but shards contain 1/.test(error.message)
  );

  const duplicateDistribution = await writeFixture(t, {
    manifest: baseManifest,
    shard: {
      ...baseShard,
      records: [
        {
          ...baseRecord,
          distributions: [
            baseRecord.distributions[0],
            { ...baseRecord.distributions[0], key: baseRecord.distributions[0].key },
          ],
        },
      ],
    },
  });
  assert.throws(
    () => buildInventory({ indexDir: duplicateDistribution, nodeManifestPath: false }),
    (error) =>
      error instanceof InventoryError &&
      /Duplicate distribution key in index: source:dataset-1:dist-1/.test(error.message)
  );

  const duplicateDataset = await writeFixture(t, {
    manifest: {
      ...baseManifest,
      totalRecords: 2,
      coverage: { records: 2, distributions: 1 },
      shards: [{ ...baseManifest.shards[0], recordCount: 2, records: 2 }],
    },
    shard: {
      ...baseShard,
      recordCount: 2,
      records: [baseRecord, { ...baseRecord, distributions: [] }],
    },
  });
  assert.throws(
    () => buildInventory({ indexDir: duplicateDataset, nodeManifestPath: false }),
    (error) =>
      error instanceof InventoryError &&
      /Duplicate dataset key in index: source:dataset-1/.test(error.message)
  );

  const missingShard = await writeFixture(t, {
    manifest: baseManifest,
  });
  assert.throws(
    () => buildInventory({ indexDir: missingShard, nodeManifestPath: false }),
    (error) => error instanceof InventoryError && /Cannot read shard/.test(error.message)
  );
});

test("minimal fixture builds one asset and marks missing URLs without a node snapshot", async (t) => {
  const dir = await writeFixture(t, {
    manifest: {
      indexVersion: "v1",
      totalRecords: 2,
      coverage: { records: 2, distributions: 2 },
      shards: [
        { path: "shards/source-0001.json", shardId: "source-0001", source: "source", recordCount: 2, records: 2 },
      ],
    },
    shard: {
      shardId: "source-0001",
      source: "source",
      recordCount: 2,
      records: [
        {
          ...baseRecord,
          distributions: [
            { key: "source:dataset-1:dist-1", url: "https://EXAMPLE.com:443/a.csv?utm_medium=x&z=2&a=1#frag", accessUrl: "https://example.com/landing" },
            { key: "source:dataset-1:dist-2", url: null, accessUrl: null },
          ],
        },
        { ...baseRecord, key: "source:dataset-2", title: "Dataset 2", distributions: [] },
      ],
    },
  });
  const fixture = buildInventory({ indexDir: dir, nodeManifestPath: false });
  assert.equal(fixture.summary.datasetRecords, 2);
  assert.equal(fixture.summary.distributions, 2);
  assert.equal(fixture.summary.distributionsWithUrl, 1);
  assert.equal(fixture.summary.noResourceUrl, 1);
  assert.equal(fixture.summary.uniqueUrls, 1);
  assert.equal(fixture.summary.hosts, 1);
  assert.equal(fixture.summary.httpsUrls, 1);
  assert.equal(fixture.summary.invalidResourceUrls, 0);
  assert.equal(fixture.nodeLinkage, null);

  const withUrl = fixture.entriesByKey.get("source:dataset-1:dist-1");
  assert.equal(withUrl.url, "https://EXAMPLE.com:443/a.csv?utm_medium=x&z=2&a=1#frag");
  assert.equal(withUrl.accessUrl, "https://example.com/landing");
  assert.equal(withUrl.canonicalUrl, "https://example.com/a.csv?a=1&z=2#frag");
  assert.equal(withUrl.resourceState, "has-resource-url");
  assert.equal(withUrl.nodeIds, undefined);

  const missing = fixture.entriesByKey.get("source:dataset-1:dist-2");
  assert.equal(missing.resourceState, "no-resource-url");
  assert.equal(missing.canonicalUrl, null);
});
