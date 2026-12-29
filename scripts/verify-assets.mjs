#!/usr/bin/env node
// Resumable asset verification CLI.
//
// Subcommands:
//   inventory   Print the canonical inventory summary (no network, no writes).
//   probe       HEAD-probe unique wire URLs (fragment-stripped, deduped).
//   verify      Bounded content GET + schema profile for eligible assets only.
//   report      Print coverage summary; exit nonzero when totals mismatch.
//   publish     Write public/assets/v1/manifest.json + profile shards, only
//               when --write is passed explicitly.
//
// Shared options:
//   --ledger PATH          Ledger NDJSON (default data/asset-verification/ledger.jsonl)
//   --evidence PATH        Reviewed licence evidence (default data/licence-evidence/v1.json)
//   --origins PATH         Reviewed publisher origins (default data/publisher-origins.json)
//   --index-dir PATH       Index directory (default public/index/v1)
//   --out-dir PATH         Publish output directory (default public/assets/v1)
//   --limit N              Process at most N selected entries (after resume skip)
//   --host HOST            Filter entries by exact host
//   --source SOURCE        Filter entries by exact source
//   --concurrency N        Global in-flight cap (default 8, capped at 32)
//   --per-host-interval-ms N  Min start spacing per host (default 1000)
//   --per-host-concurrency N  In-flight cap per host (default 2, max 2)
//   --refresh              Re-run already-completed entries instead of resuming
//   --dry-run              Compute plan only; no network and no writes
//   --write                Required for publish to write files
//   --format json|table    Report output format (default table)
//   --expected-datasets N  Expected dataset-record count (default 813)
//   --expected-distributions N  Expected distribution count (default 2120)
//   --checkpoint-every N   Flush ledger every N targets (default 0 = end of run)
//   -h, --help             Show help

import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildInventory } from "../src/assets/inventory.js";
import {
  DEFAULT_PATHS,
  EXPECTED_TOTALS,
  probeAssets,
  verifyAssets,
  reportLedger,
  publishAssets,
} from "../src/assets/pipeline.js";

const USAGE = `Usage: node scripts/verify-assets.mjs <inventory|probe|verify|report|publish> [options]

Subcommands:
  inventory   Print canonical inventory summary (counts, dedupe, hosts)
  probe       HEAD reachability probes for unique wire URLs
  verify      Bounded content GET + schema profile for eligible assets
  report      Coverage summary and reconciliation exit code
  publish     Write metadata-only public manifest and profile shards (needs --write)

Options:
  --ledger PATH                 Ledger NDJSON path
  --evidence PATH               Reviewed licence evidence JSON
  --origins PATH                Reviewed publisher origins JSON
  --index-dir PATH              Index directory (default public/index/v1)
  --out-dir PATH                Publish output directory (default public/assets/v1)
  --limit N                     Limit selected entries per run (resumable batches)
  --host HOST                   Filter by exact host
  --source SOURCE               Filter by exact source
  --concurrency N               Global concurrency (default 8, max 32)
  --per-host-interval-ms N      Per-host start spacing (default 1000)
  --per-host-concurrency N      Per-host in-flight cap (default 2, max 2)
  --refresh                     Re-check already-completed entries
  --dry-run                     Plan only: no network, no file writes
  --write                       Explicitly allow publish to write files
  --format json|table           Report output format (default table)
  --expected-datasets N         Expected dataset records (default 813)
  --expected-distributions N    Expected distributions (default 2120)
  --checkpoint-every N          Checkpoint ledger every N targets
  --timeout-ms N                Per-request timeout override
  --ttl-days N                  Published profile TTL days (default 30)
  --shard-size N                Profiles per shard (default 500)
  -h, --help                    Show this help
`;

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

function parseNonNegativeInt(value, flag) {
  if (!/^\d+$/.test(String(value ?? ""))) {
    throw new CliError(`${flag} requires a non-negative integer`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new CliError(`${flag} is too large`);
  return n;
}

function parsePositiveInt(value, flag) {
  const n = parseNonNegativeInt(value, flag);
  if (n < 1) throw new CliError(`${flag} requires a positive integer`);
  return n;
}

export function parseArgs(argv) {
  const opts = {
    subcommand: null,
    help: false,
    ledgerPath: null,
    evidencePath: null,
    originsPath: null,
    indexDir: null,
    outDir: null,
    limit: null,
    host: null,
    source: null,
    concurrency: null,
    perHostIntervalMs: null,
    perHostConcurrency: null,
    refresh: false,
    dryRun: false,
    write: false,
    format: "table",
    expectedDatasets: null,
    expectedDistributions: null,
    checkpointEvery: null,
    timeoutMs: null,
    ttlDays: null,
    shardSize: null,
  };
  const args = [...argv];
  if (args.length && !args[0].startsWith("-")) {
    opts.subcommand = args.shift();
  }
  const takeValue = (arg, i, flag) => {
    const eq = arg.indexOf("=");
    if (eq !== -1) return { value: arg.slice(eq + 1), next: i };
    if (i + 1 >= args.length) throw new CliError(`${flag} requires a value`);
    return { value: args[i + 1], next: i + 1 };
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const name = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    switch (name) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--ledger": {
        const { value, next } = takeValue(arg, i, "--ledger");
        opts.ledgerPath = value;
        i = next;
        break;
      }
      case "--evidence": {
        const { value, next } = takeValue(arg, i, "--evidence");
        opts.evidencePath = value;
        i = next;
        break;
      }
      case "--origins": {
        const { value, next } = takeValue(arg, i, "--origins");
        opts.originsPath = value;
        i = next;
        break;
      }
      case "--index-dir": {
        const { value, next } = takeValue(arg, i, "--index-dir");
        opts.indexDir = value;
        i = next;
        break;
      }
      case "--out-dir": {
        const { value, next } = takeValue(arg, i, "--out-dir");
        opts.outDir = value;
        i = next;
        break;
      }
      case "--limit": {
        const { value, next } = takeValue(arg, i, "--limit");
        opts.limit = parseNonNegativeInt(value, "--limit");
        i = next;
        break;
      }
      case "--host": {
        const { value, next } = takeValue(arg, i, "--host");
        opts.host = value;
        i = next;
        break;
      }
      case "--source": {
        const { value, next } = takeValue(arg, i, "--source");
        opts.source = value;
        i = next;
        break;
      }
      case "--concurrency": {
        const { value, next } = takeValue(arg, i, "--concurrency");
        opts.concurrency = parsePositiveInt(value, "--concurrency");
        i = next;
        break;
      }
      case "--per-host-interval-ms": {
        const { value, next } = takeValue(arg, i, "--per-host-interval-ms");
        opts.perHostIntervalMs = parseNonNegativeInt(value, "--per-host-interval-ms");
        i = next;
        break;
      }
      case "--per-host-concurrency": {
        const { value, next } = takeValue(arg, i, "--per-host-concurrency");
        opts.perHostConcurrency = parsePositiveInt(value, "--per-host-concurrency");
        i = next;
        break;
      }
      case "--refresh":
        opts.refresh = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--write":
        opts.write = true;
        break;
      case "--format": {
        const { value, next } = takeValue(arg, i, "--format");
        if (value !== "json" && value !== "table") {
          throw new CliError('--format must be "json" or "table"');
        }
        opts.format = value;
        i = next;
        break;
      }
      case "--expected-datasets": {
        const { value, next } = takeValue(arg, i, "--expected-datasets");
        opts.expectedDatasets = parseNonNegativeInt(value, "--expected-datasets");
        i = next;
        break;
      }
      case "--expected-distributions": {
        const { value, next } = takeValue(arg, i, "--expected-distributions");
        opts.expectedDistributions = parseNonNegativeInt(value, "--expected-distributions");
        i = next;
        break;
      }
      case "--checkpoint-every": {
        const { value, next } = takeValue(arg, i, "--checkpoint-every");
        opts.checkpointEvery = parsePositiveInt(value, "--checkpoint-every");
        i = next;
        break;
      }
      case "--timeout-ms": {
        const { value, next } = takeValue(arg, i, "--timeout-ms");
        opts.timeoutMs = parseNonNegativeInt(value, "--timeout-ms");
        i = next;
        break;
      }
      case "--ttl-days": {
        const { value, next } = takeValue(arg, i, "--ttl-days");
        opts.ttlDays = parsePositiveInt(value, "--ttl-days");
        i = next;
        break;
      }
      case "--shard-size": {
        const { value, next } = takeValue(arg, i, "--shard-size");
        opts.shardSize = parsePositiveInt(value, "--shard-size");
        i = next;
        break;
      }
      default:
        throw new CliError(`Unknown option: ${arg}`);
    }
  }
  if (!opts.subcommand && !opts.help) {
    throw new CliError("Missing subcommand");
  }
  if (
    opts.subcommand &&
    !["inventory", "probe", "verify", "report", "publish"].includes(opts.subcommand)
  ) {
    throw new CliError(`Unknown subcommand: ${opts.subcommand}`);
  }
  return opts;
}

function expectedFromOpts(opts) {
  if (opts.expectedDatasets === null && opts.expectedDistributions === null) {
    return {
      datasetRecords: EXPECTED_TOTALS.datasetRecords,
      distributions: EXPECTED_TOTALS.distributions,
    };
  }
  return {
    datasetRecords: opts.expectedDatasets ?? EXPECTED_TOTALS.datasetRecords,
    distributions: opts.expectedDistributions ?? EXPECTED_TOTALS.distributions,
  };
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text));
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  const opts = parseArgs(argv);
  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  if (opts.subcommand === "inventory") {
    const inventory = buildInventory({
      indexDir: opts.indexDir || DEFAULT_PATHS.indexDir,
    });
    stdout(`${JSON.stringify(inventory.summary, null, 2)}\n`);
    return 0;
  }

  if (opts.subcommand === "probe") {
    const summary = await probeAssets({
      ledgerPath: opts.ledgerPath || DEFAULT_PATHS.ledgerPath,
      evidencePath: opts.evidencePath || DEFAULT_PATHS.evidencePath,
      originsPath: opts.originsPath || DEFAULT_PATHS.originsPath,
      indexDir: opts.indexDir || DEFAULT_PATHS.indexDir,
      limit: opts.limit,
      host: opts.host,
      source: opts.source,
      concurrency: opts.concurrency,
      perHostIntervalMs: opts.perHostIntervalMs,
      perHostConcurrency: opts.perHostConcurrency,
      refresh: opts.refresh,
      dryRun: opts.dryRun,
      checkpointEvery: opts.checkpointEvery,
      timeoutMs: opts.timeoutMs,
      clock: io.clock,
      sleep: io.sleep,
      fetchImpl: io.fetchImpl,
      resolve: io.resolve,
    });
    stdout(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  if (opts.subcommand === "verify") {
    const summary = await verifyAssets({
      ledgerPath: opts.ledgerPath || DEFAULT_PATHS.ledgerPath,
      evidencePath: opts.evidencePath || DEFAULT_PATHS.evidencePath,
      originsPath: opts.originsPath || DEFAULT_PATHS.originsPath,
      indexDir: opts.indexDir || DEFAULT_PATHS.indexDir,
      limit: opts.limit,
      host: opts.host,
      source: opts.source,
      concurrency: opts.concurrency,
      perHostIntervalMs: opts.perHostIntervalMs,
      perHostConcurrency: opts.perHostConcurrency,
      refresh: opts.refresh,
      dryRun: opts.dryRun,
      checkpointEvery: opts.checkpointEvery,
      timeoutMs: opts.timeoutMs,
      clock: io.clock,
      sleep: io.sleep,
      fetchImpl: io.fetchImpl,
      resolve: io.resolve,
    });
    stdout(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  if (opts.subcommand === "report") {
    const result = await reportLedger({
      ledgerPath: opts.ledgerPath || DEFAULT_PATHS.ledgerPath,
      indexDir: opts.indexDir || DEFAULT_PATHS.indexDir,
      expected: expectedFromOpts(opts),
      format: opts.format || "table",
    });
    stdout(result.output);
    return result.exitCode;
  }

  if (opts.subcommand === "publish") {
    const result = await publishAssets({
      ledgerPath: opts.ledgerPath || DEFAULT_PATHS.ledgerPath,
      outDir: opts.outDir || DEFAULT_PATHS.publishDir,
      indexDir: opts.indexDir || DEFAULT_PATHS.indexDir,
      expected: expectedFromOpts(opts),
      write: opts.write,
      dryRun: opts.dryRun,
      ttlDays: opts.ttlDays ?? undefined,
      shardSize: opts.shardSize ?? undefined,
      clock: io.clock,
    });
    if (!result.ok) {
      stderr(
        `Publish reconciliation failed: expected ${result.summary.reconciliation.expected.datasetRecords} dataset records / ${result.summary.reconciliation.expected.distributions} distributions, ledger has ${result.totals.datasetRecords} / ${result.totals.distributions}.\n`,
      );
      for (const mismatch of result.mismatches) {
        stderr(`  mismatch ${mismatch.metric}: expected ${mismatch.expected}, actual ${mismatch.actual}\n`);
      }
      stdout(`${JSON.stringify({
        ok: false,
        written: false,
        totals: result.totals,
        mismatches: result.mismatches,
      }, null, 2)}\n`);
      return 1;
    }
    if (!opts.write) {
      stderr("Publish requires the explicit --write flag; no files were written.\n");
      stdout(`${JSON.stringify({
        ok: true,
        written: false,
        requiresWriteFlag: true,
        manifestPath: result.manifestPath,
        shardCount: result.shardCount,
        totals: result.totals,
      }, null, 2)}\n`);
      return 2;
    }
    if (opts.dryRun) {
      stdout(`${JSON.stringify({
        ok: true,
        written: false,
        dryRun: true,
        manifestPath: result.manifestPath,
        shardCount: result.shardCount,
        totals: result.totals,
      }, null, 2)}\n`);
      return 0;
    }
    stdout(`${JSON.stringify({
      ok: true,
      written: true,
      manifestPath: result.manifestPath,
      outDir: result.outDir,
      shardCount: result.shardCount,
      totals: result.totals,
      datasetRollup: result.summary.datasetRollup,
      counts: result.summary.counts,
    }, null, 2)}\n`);
    return 0;
  }

  throw new CliError(`Unsupported subcommand: ${opts.subcommand}`);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  try {
    const code = await runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`Error: ${error.message}\n\n${USAGE}`);
      process.exitCode = error.exitCode;
    } else {
      process.stderr.write(`Error: ${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
