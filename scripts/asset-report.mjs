#!/usr/bin/env node
// Read-only coverage report for the asset verification ledger.
//
// Usage:
//   node scripts/asset-report.mjs <ledger.json|ledger.ndjson>
//     [--format json|table]
//     [--expected-datasets N] [--expected-distributions N]
//
// Reads one ledger file and prints a deterministic JSON summary (default) or
// a human-readable table. No network calls and no file writes. Exits nonzero
// when validation fails or reconciliation mismatches the expected totals.

import fs from "node:fs/promises";
import path from "node:path";
import {
  summarizeLedger,
  parseLedgerText,
  formatJson,
  formatTable,
  LedgerValidationError,
} from "../src/assets/report.js";

const USAGE = `Usage: node scripts/asset-report.mjs <ledger.json|ledger.ndjson> [options]

Options:
  --format json|table          Output format (default: json)
  --expected-datasets N        Expected dataset-record count
  --expected-distributions N   Expected distribution/asset count
  -h, --help                   Show this help

The ledger may be a JSON array of entries, a single entry object, an object
{ "entries": [...], "expected": {...} }, or NDJSON with one entry per line.
`;

function parseCount(value, flag) {
  if (!/^\d+$/.test(String(value ?? ""))) {
    throw new LedgerValidationError(
      "invalid-argument",
      `${flag} requires a non-negative integer`,
      { flag, value },
    );
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new LedgerValidationError(
      "invalid-argument",
      `${flag} is too large`,
      { flag, value },
    );
  }
  return number;
}

export function parseArgs(argv) {
  const opts = {
    ledgerPath: null,
    format: "json",
    expectedDatasets: null,
    expectedDistributions: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--format") {
      opts.format = argv[++i];
    } else if (arg.startsWith("--format=")) {
      opts.format = arg.slice("--format=".length);
    } else if (arg === "--expected-datasets") {
      opts.expectedDatasets = parseCount(argv[++i], "--expected-datasets");
    } else if (arg.startsWith("--expected-datasets=")) {
      opts.expectedDatasets = parseCount(
        arg.slice("--expected-datasets=".length),
        "--expected-datasets",
      );
    } else if (arg === "--expected-distributions") {
      opts.expectedDistributions = parseCount(
        argv[++i],
        "--expected-distributions",
      );
    } else if (arg.startsWith("--expected-distributions=")) {
      opts.expectedDistributions = parseCount(
        arg.slice("--expected-distributions=".length),
        "--expected-distributions",
      );
    } else if (arg === "--") {
      for (let j = i + 1; j < argv.length; j += 1) {
        if (opts.ledgerPath !== null) {
          throw new LedgerValidationError(
            "invalid-argument",
            `Unexpected extra argument: ${argv[j]}`,
          );
        }
        opts.ledgerPath = argv[j];
      }
      break;
    } else if (arg.startsWith("-")) {
      throw new LedgerValidationError(
        "invalid-argument",
        `Unknown option: ${arg}`,
      );
    } else if (opts.ledgerPath === null) {
      opts.ledgerPath = arg;
    } else {
      throw new LedgerValidationError(
        "invalid-argument",
        `Unexpected extra argument: ${arg}`,
      );
    }
  }
  if (opts.format !== "json" && opts.format !== "table") {
    throw new LedgerValidationError(
      "invalid-argument",
      `--format must be "json" or "table"`,
      { format: opts.format },
    );
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!opts.ledgerPath) {
    process.stderr.write(`Missing ledger path.\n\n${USAGE}`);
    return 2;
  }

  const ledgerPath = path.resolve(opts.ledgerPath);
  const text = await fs.readFile(ledgerPath, "utf8");
  const parsed = parseLedgerText(text, { source: ledgerPath });

  const expected = {
    ...(parsed.expected || {}),
  };
  if (opts.expectedDatasets !== null) {
    expected.datasetRecords = opts.expectedDatasets;
  }
  if (opts.expectedDistributions !== null) {
    expected.distributions = opts.expectedDistributions;
  }

  const hasExpected =
    opts.expectedDatasets !== null ||
    opts.expectedDistributions !== null ||
    parsed.expected !== null;
  const summary = summarizeLedger(
    parsed.entries,
    hasExpected ? { expected } : {},
  );

  if (opts.format === "table") {
    process.stdout.write(formatTable(summary));
  } else {
    process.stdout.write(formatJson(summary));
  }
  return summary.reconciliation.ok ? 0 : 1;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  try {
    const code = await runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (error) {
    if (error instanceof LedgerValidationError) {
      process.stderr.write(`Error [${error.code}]: ${error.message}\n`);
    } else {
      process.stderr.write(`Error: ${error?.message ?? String(error)}\n`);
    }
    process.exitCode = error?.code === "invalid-argument" ? 2 : 1;
  }
}
