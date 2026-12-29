import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  summarizeLedger,
  parseLedgerText,
  formatTable,
  formatJson,
  LedgerValidationError,
} from "../src/assets/report.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "scripts/asset-report.mjs");

function fixtureEntries() {
  return [
    {
      key: "src-a:d1#1",
      datasetKey: "src-a:d1",
      source: "src-a",
      classification: "tabular-file",
      rights: { status: "confirmed-open" },
      reachability: { status: "reachable" },
      verification: { status: "verified" },
      disposition: "active-connector",
    },
    {
      distributionKey: "src-a:d1#2",
      recordKey: "src-a:d1",
      sourceId: "src-a",
      classification: "document",
      rightsStatus: "confirmed-open",
      reachabilityStatus: "reachable",
      verificationStatus: "verified",
      disposition: "verified-non-tabular",
    },
    {
      assetKey: "src-b:d2#1",
      dataset: "src-b:d2",
      portal: "src-b",
      classification: { kind: "tabular-file" },
      licence: { status: "pending" },
      reach: { status: "not-probed" },
      verify: { status: "pending" },
      disposition: { status: "metadata-only" },
    },
    {
      id: "src-b:d2#2",
      datasetId: "src-b:d2",
      source: "src-b",
      classification: "unknown",
      rights: "denied",
      reachability: "unavailable",
      verification: "failed",
      disposition: "rights-blocked",
    },
  ];
}

test("summarizeLedger reports exact mixed-outcome totals", () => {
  const summary = summarizeLedger(fixtureEntries(), {
    expected: { datasetRecords: 2, distributions: 4 },
  });

  assert.equal(summary.schemaVersion, 1);
  assert.deepEqual(summary.totals, {
    assets: 4,
    distributions: 4,
    datasetRecords: 2,
  });
  assert.deepEqual(summary.counts, {
    bySource: { "src-a": 2, "src-b": 2 },
    byClassification: { document: 1, "tabular-file": 2, unknown: 1 },
    byRights: { "confirmed-open": 2, denied: 1, pending: 1 },
    byReachability: { "not-probed": 1, reachable: 2, unavailable: 1 },
    byVerification: { failed: 1, pending: 1, verified: 2 },
    byDisposition: {
      "active-connector": 1,
      "metadata-only": 1,
      "rights-blocked": 1,
      "verified-non-tabular": 1,
    },
  });
  assert.deepEqual(summary.reconciliation, {
    ok: true,
    expected: { datasetRecords: 2, distributions: 4 },
    actual: { datasetRecords: 2, distributions: 4 },
    mismatches: [],
  });
  assert.deepEqual(summary.warnings, []);
});

test("summarizeLedger accepts expected aliases and reports mismatches", () => {
  const ok = summarizeLedger(fixtureEntries(), {
    expected: { datasets: 2, assets: 4 },
  });
  assert.equal(ok.reconciliation.ok, true);
  assert.deepEqual(ok.reconciliation.expected, {
    datasetRecords: 2,
    distributions: 4,
  });

  const mismatch = summarizeLedger(fixtureEntries(), {
    expected: { datasetRecords: 3, distributions: 5 },
  });
  assert.equal(mismatch.reconciliation.ok, false);
  assert.deepEqual(mismatch.reconciliation.mismatches, [
    { metric: "datasetRecords", expected: 3, actual: 2 },
    { metric: "distributions", expected: 5, actual: 4 },
  ]);
});

test("summarizeLedger rejects duplicate asset keys", () => {
  const entries = fixtureEntries();
  entries.push({ ...entries[0] });
  assert.throws(
    () => summarizeLedger(entries),
    (error) => {
      assert.ok(error instanceof LedgerValidationError);
      assert.equal(error.code, "duplicate-key");
      assert.equal(error.details.key, "src-a:d1#1");
      assert.equal(error.details.firstIndex, 0);
      assert.equal(error.details.duplicateIndex, 4);
      assert.match(error.message, /Duplicate asset key/);
      return true;
    },
  );
});

test("summarizeLedger rejects missing keys and missing dataset keys", () => {
  assert.throws(
    () => summarizeLedger([{ datasetKey: "d", source: "s" }]),
    (error) => error instanceof LedgerValidationError && error.code === "missing-key",
  );
  assert.throws(
    () => summarizeLedger(fixtureEntries().map(({ datasetKey, recordKey, dataset, datasetId, ...rest }) => rest)),
    (error) =>
      error instanceof LedgerValidationError &&
      error.code === "missing-dataset-key",
  );
  assert.throws(
    () => summarizeLedger("not an array"),
    (error) => error instanceof LedgerValidationError && error.code === "invalid-entries",
  );
  assert.throws(
    () => summarizeLedger(fixtureEntries(), { expected: { distributions: -1 } }),
    (error) => error instanceof LedgerValidationError && error.code === "invalid-expected",
  );
});

test("summarizeLedger returns structured sorted warnings for unknown statuses", () => {
  const entries = [
    {
      key: "z-2",
      datasetKey: "d1",
      source: "src-a",
      classification: "mystery-format",
      rights: "confirmed-open",
      reachability: "reachable",
      verification: "verified",
      disposition: "active-connector",
    },
    {
      key: "a-1",
      datasetKey: "d1",
      source: "src-a",
      classification: "mystery-format",
      rights: "weird-rights",
      reachability: "reachable",
      verification: "verified",
      disposition: "mystery-disposition",
    },
    {
      key: "m-3",
      datasetKey: "d2",
      source: "src-b",
      classification: "tabular-file",
      rights: "confirmed-open",
      reachability: "reachable",
      verification: "verified",
      disposition: "metadata-only",
    },
  ];
  const summary = summarizeLedger(entries);

  assert.deepEqual(summary.counts.byClassification, {
    "mystery-format": 2,
    "tabular-file": 1,
  });
  assert.deepEqual(summary.warnings, [
    {
      code: "unknown-status",
      field: "byClassification",
      value: "mystery-format",
      count: 2,
      entryKeys: ["a-1", "z-2"],
    },
    {
      code: "unknown-status",
      field: "byDisposition",
      value: "mystery-disposition",
      count: 1,
      entryKeys: ["a-1"],
    },
    {
      code: "unknown-status",
      field: "byRights",
      value: "weird-rights",
      count: 1,
      entryKeys: ["a-1"],
    },
  ]);
});

test("summarizeLedger warns on missing statuses without dropping entries", () => {
  const summary = summarizeLedger([
    {
      key: "k1",
      datasetKey: "d1",
      classification: "document",
      rights: "confirmed-open",
      reachability: "reachable",
      verification: "verified",
      disposition: "metadata-only",
    },
  ]);
  assert.deepEqual(summary.counts.bySource, { unknown: 1 });
  assert.ok(summary.warnings.some((w) => w.code === "missing-value" && w.field === "source"));
});

test("summarizeLedger is deterministic across entry order and key ordering", () => {
  const forward = summarizeLedger(fixtureEntries(), {
    expected: { datasetRecords: 2, distributions: 4 },
  });
  const reversed = summarizeLedger([...fixtureEntries()].reverse(), {
    expected: { datasetRecords: 2, distributions: 4 },
  });
  assert.deepEqual(reversed, forward);
  assert.equal(formatJson(reversed), formatJson(forward));

  for (const section of Object.values(forward.counts)) {
    const keys = Object.keys(section);
    assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  }
});

test("parseLedgerText handles JSON arrays, wrapper objects, single entries, and NDJSON", () => {
  const entries = fixtureEntries();
  assert.equal(parseLedgerText(JSON.stringify(entries)).entries.length, 4);

  const wrapped = parseLedgerText(
    JSON.stringify({ entries, expected: { datasets: 2, assets: 4 } }),
  );
  assert.equal(wrapped.entries.length, 4);
  assert.deepEqual(wrapped.expected, { datasets: 2, assets: 4 });

  const single = parseLedgerText(JSON.stringify(entries[0]));
  assert.equal(single.entries.length, 1);

  const ndjson = parseLedgerText(entries.map((entry) => JSON.stringify(entry)).join("\n"));
  assert.equal(ndjson.entries.length, 4);
  assert.deepEqual(ndjson.entries, entries);

  assert.throws(
    () => parseLedgerText('{"key":"a"}\nnot json'),
    (error) => error instanceof LedgerValidationError && error.code === "invalid-ledger",
  );
});

test("formatTable renders deterministic sections and totals", () => {
  const summary = summarizeLedger(fixtureEntries());
  const once = formatTable(summary);
  const twice = formatTable(summarizeLedger([...fixtureEntries()].reverse()));
  assert.equal(once, twice);
  assert.match(once, /^Asset coverage report\n/);
  assert.match(once, /distributions\s+4/);
  assert.match(once, /dataset records 2/);
  assert.match(once, /Reconciliation: OK/);
  assert.match(once, /Sources\n/);
  assert.match(once, /Disposition\n/);
  assert.match(once, /Warnings\n--------\n  \(none\)/);
});

test("CLI prints JSON and exits zero on reconciled JSON ledger", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-report-"));
  try {
    const ledgerPath = path.join(dir, "ledger.json");
    await fs.writeFile(ledgerPath, JSON.stringify(fixtureEntries()), "utf8");
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_PATH, ledgerPath, "--format", "json", "--expected-datasets", "2", "--expected-distributions", "4"],
      { cwd: REPO_ROOT },
    );
    assert.equal(stderr, "");
    const summary = JSON.parse(stdout);
    assert.deepEqual(summary.totals, {
      assets: 4,
      distributions: 4,
      datasetRecords: 2,
    });
    assert.equal(summary.reconciliation.ok, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("CLI reads NDJSON, prints a table, and makes no extra files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-report-"));
  try {
    const ledgerPath = path.join(dir, "ledger.ndjson");
    await fs.writeFile(
      ledgerPath,
      fixtureEntries().map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf8",
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_PATH, ledgerPath, "--format", "table"],
      { cwd: REPO_ROOT },
    );
    assert.match(stdout, /Asset coverage report/);
    assert.match(stdout, /distributions\s+4/);
    assert.match(stdout, /active-connector\s+1/);
    assert.deepEqual(await fs.readdir(dir), ["ledger.ndjson"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("CLI exits nonzero on reconciliation mismatch while printing the summary", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-report-"));
  try {
    const ledgerPath = path.join(dir, "ledger.json");
    await fs.writeFile(
      ledgerPath,
      JSON.stringify({ entries: fixtureEntries(), expected: { datasetRecords: 2, distributions: 4 } }),
      "utf8",
    );
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [CLI_PATH, ledgerPath, "--format", "json", "--expected-distributions", "5"],
        { cwd: REPO_ROOT },
      ),
      (error) => {
        assert.equal(error.code, 1);
        const summary = JSON.parse(error.stdout);
        assert.equal(summary.reconciliation.ok, false);
        assert.deepEqual(summary.reconciliation.mismatches, [
          { metric: "distributions", expected: 5, actual: 4 },
        ]);
        return true;
      },
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("CLI exits nonzero on duplicate keys and invalid arguments", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-report-"));
  try {
    const ledgerPath = path.join(dir, "dupe.json");
    const entries = fixtureEntries();
    entries.push({ ...entries[0] });
    await fs.writeFile(ledgerPath, JSON.stringify(entries), "utf8");

    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, ledgerPath], { cwd: REPO_ROOT }),
      (error) => {
        assert.notEqual(error.code, 0);
        assert.match(error.stderr, /duplicate-key/);
        return true;
      },
    );

    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, ledgerPath, "--format", "xml"], {
        cwd: REPO_ROOT,
      }),
      (error) => {
        assert.notEqual(error.code, 0);
        assert.match(error.stderr, /--format must be/);
        return true;
      },
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
