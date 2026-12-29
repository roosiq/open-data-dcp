import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createLimiter,
  probeAssets,
  verifyAssets,
  publishAssets,
  reportLedger,
  entryToRegistryProfile,
  loadLedger,
} from "../src/assets/pipeline.js";
import { verifyContent } from "../src/assets/probe.js";
import { validateProfile, createRegistry } from "../src/assets/registry.js";
import { runCli } from "../scripts/verify-assets.mjs";

const ALLOWED_ORIGINS = ["https://data.example.gov", "https://data2.example.gov"];
const PUBLIC_IP = "93.184.216.34";
const SECRET_CELL = "SECRET_CELL_VALUE_DO_NOT_PERSIST";

function makeLookup(hosts = {}) {
  const calls = [];
  const lookup = async (hostname) => {
    calls.push(hostname);
    if (Object.prototype.hasOwnProperty.call(hosts, hostname)) return hosts[hostname];
    return [PUBLIC_IP];
  };
  lookup.calls = calls;
  return lookup;
}

function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = { url, method: init.method, headers: init.headers || {}, redirect: init.redirect };
    calls.push(call);
    return handler(url, init, calls.length - 1, call);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function headOk(headers = {}) {
  return {
    status: 200,
    ok: true,
    headers: new Headers(headers),
    body: null,
  };
}

function makeEntry({
  key,
  datasetKey,
  source = "src-a",
  publisher = "Example Publisher",
  publisherId = "pub-1",
  url = null,
  canonicalUrl = undefined,
  columns = [],
} = {}) {
  const rawUrl = url;
  const canonical = canonicalUrl === undefined ? rawUrl : canonicalUrl;
  let host = null;
  if (canonical) {
    try {
      host = new URL(canonical).hostname.toLowerCase();
    } catch {
      host = null;
    }
  }
  return {
    key,
    datasetKey: datasetKey || key.split("#")[0],
    source,
    publisher,
    publisherId,
    title: `Title ${key}`,
    landing: null,
    url: rawUrl,
    accessUrl: null,
    rawUrl,
    canonicalUrl: canonical,
    host,
    resourceState: canonical ? "has-resource-url" : rawUrl ? "invalid-resource-url" : "no-resource-url",
    format: null,
    mediaType: null,
    columns,
    licenceClaim: {
      status: "unknown",
      commercial: null,
      shareAlike: null,
      level: "distribution",
      rawId: "",
      rawLabel: "",
      source,
    },
  };
}

function evidenceRecord(key, status = "confirmed-open", overrides = {}) {
  return {
    evidenceId: `ev-${key}`,
    licenceId: "CC-BY-4.0",
    status,
    scope: { type: "asset", assetKey: key },
    evidenceUrl: "https://data.novascotia.ca/terms",
    evidenceQuote: "You may copy, redistribute, and adapt the data for commercial use.",
    evidenceHash: `sha256:${"a".repeat(64)}`,
    retrievedAt: "2026-12-29T10:00:00.000Z",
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
  return { version: 1, updatedAt: "2026-12-29", evidence: records };
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asset-pipeline-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

const EMPTY_EVIDENCE = { version: 1, updatedAt: "2026-12-29", evidence: [] };

// ---------------------------------------------------------------------------
// probe
// ---------------------------------------------------------------------------

test("probe sends HEAD only to deduped fragment-stripped wire URLs using inventory origins", async (t) => {
  const dir = await tempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const entries = [
    makeEntry({
      key: "src:d1#a",
      url: "https://data.example.gov/a.csv#frag-one",
    }),
    makeEntry({
      key: "src:d1#b",
      url: "https://data.example.gov/a.csv#frag-two",
    }),
    makeEntry({
      key: "src:d2#a",
      url: "https://data2.example.gov/b.csv",
    }),
    makeEntry({
      key: "src:d3#a",
      url: "https://data.example.gov/c.csv",
    }),
  ];
  const lookup = makeLookup();
  const fetchImpl = makeFetch(() =>
    headOk({
      "content-type": "text/csv",
      "set-cookie": "session=should-not-be-persisted",
    }),
  );

  const summary = await probeAssets({
    entries,
    ledgerPath,
    evidenceSet: EMPTY_EVIDENCE,
    approvedOrigins: [], // no approved content origins; HEAD still uses inventory origins
    fetchImpl,
    resolve: lookup,
    sleep: async () => {},
    clock: () => Date.parse("2026-12-29T12:00:00.000Z"),
  });

  assert.equal(summary.dryRun, false);
  assert.equal(summary.targets, 3);
  assert.equal(summary.processed, 4);
  assert.equal(summary.byStatus.reachable, 3);
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(fetchImpl.calls.every((c) => c.method === "HEAD"), true);
  assert.equal(fetchImpl.calls.every((c) => !c.url.includes("#")), true);
  assert.deepEqual(
    fetchImpl.calls.map((c) => c.url).sort(),
    [
      "https://data.example.gov/a.csv",
      "https://data.example.gov/c.csv",
      "https://data2.example.gov/b.csv",
    ],
  );
  assert.equal(summary.candidateOriginCount, 2);

  const ledger = await loadLedger(ledgerPath);
  assert.equal(ledger.size, 4);
  for (const entry of ledger.values()) {
    assert.equal(entry.probe.checkedAt, "2026-12-29T12:00:00.000Z");
    assert.equal(entry.probe.method, "HEAD");
    assert.equal(entry.rights.status, "pending");
    assert.equal(entry.disposition, "metadata-only");
  }
  // Two distributions sharing the fragment-stripped wire URL share one probe.
  assert.deepEqual(ledger.get("src:d1#a").probe, ledger.get("src:d1#b").probe);
  const ledgerText = await fs.readFile(ledgerPath, "utf8");
  assert.equal(ledgerText.includes("should-not-be-persisted"), false);
  assert.equal(ledgerText.includes("rawBytes"), false);
});

test("probe resumes, preserves existing entries/timestamps, and supports dry-run and filters", async (t) => {
  const dir = await tempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const entries = [
    makeEntry({ key: "src:a#1", source: "src-a", url: "https://data.example.gov/a.csv" }),
    makeEntry({ key: "src:b#1", source: "src-b", url: "https://data2.example.gov/b.csv" }),
    makeEntry({ key: "src:c#1", source: "src-a", url: "https://data3.example.gov/c.csv" }),
  ];
  let currentTime = Date.parse("2026-12-29T10:00:00.000Z");
  const clock = () => currentTime;
  const fetchImpl = makeFetch(() => headOk({ "content-type": "text/csv" }));
  const lookup = makeLookup();
  const baseOptions = {
    entries,
    ledgerPath,
    evidenceSet: EMPTY_EVIDENCE,
    approvedOrigins: [],
    fetchImpl,
    resolve: lookup,
    sleep: async () => {},
    clock,
  };

  // Dry run: no network, no ledger write.
  const dry = await probeAssets({ ...baseOptions, dryRun: true, limit: 1 });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.selected, 1);
  assert.equal(dry.processed, 0);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(await exists(ledgerPath), false);

  // First batch: limit 1 processes the first key deterministically.
  const first = await probeAssets({ ...baseOptions, limit: 1 });
  assert.equal(first.processed, 1);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, "https://data.example.gov/a.csv");
  let ledger = await loadLedger(ledgerPath);
  assert.equal(ledger.size, 1);
  assert.equal(ledger.get("src:a#1").probe.checkedAt, "2026-12-29T10:00:00.000Z");

  // Resume: remaining entries processed; first entry preserved untouched.
  currentTime = Date.parse("2026-12-29T11:00:00.000Z");
  const second = await probeAssets(baseOptions);
  assert.equal(second.skippedExisting, 1);
  assert.equal(second.processed, 2);
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(
    fetchImpl.calls.filter((c) => c.url === "https://data.example.gov/a.csv").length,
    1,
  );
  ledger = await loadLedger(ledgerPath);
  assert.equal(ledger.size, 3);
  assert.equal(ledger.get("src:a#1").probe.checkedAt, "2026-12-29T10:00:00.000Z");
  assert.equal(ledger.get("src:b#1").probe.checkedAt, "2026-12-29T11:00:00.000Z");

  // Filters: source and host restrict the selection deterministically.
  const hostLedger = path.join(dir, "host.jsonl");
  const hostFetch = makeFetch(() => headOk({ "content-type": "text/csv" }));
  const hostRun = await probeAssets({
    ...baseOptions,
    ledgerPath: hostLedger,
    fetchImpl: hostFetch,
    host: "data2.example.gov",
  });
  assert.equal(hostRun.selected, 1);
  assert.equal(hostFetch.calls.length, 1);
  assert.equal(hostFetch.calls[0].url, "https://data2.example.gov/b.csv");
  assert.equal((await loadLedger(hostLedger)).size, 1);

  const sourceLedger = path.join(dir, "source.jsonl");
  const sourceFetch = makeFetch(() => headOk({ "content-type": "text/csv" }));
  const sourceRun = await probeAssets({
    ...baseOptions,
    ledgerPath: sourceLedger,
    fetchImpl: sourceFetch,
    source: "src-a",
    limit: 1,
  });
  assert.equal(sourceRun.selected, 1);
  assert.equal(sourceFetch.calls.length, 1);
  assert.equal(sourceFetch.calls[0].url, "https://data.example.gov/a.csv");
  assert.equal((await loadLedger(sourceLedger)).size, 1);
});

// ---------------------------------------------------------------------------
// limiter
// ---------------------------------------------------------------------------

test("limiter caps global concurrency, per-host in-flight, and per-host start spacing", async () => {
  assert.equal(createLimiter({ concurrency: 100 }).concurrency, 32);
  assert.equal(createLimiter({ concurrency: 2 }).concurrency, 2);
  assert.equal(createLimiter({ perHostConcurrency: 9 }).perHostConcurrency, 2);
  assert.equal(createLimiter().minHostIntervalMs, 1000);

  let now = 0;
  let sleepCalls = 0;
  const sleep = async (ms) => {
    sleepCalls += 1;
    now += Math.max(0, ms);
    await Promise.resolve();
  };
  const limiter = createLimiter({
    concurrency: 2,
    perHostConcurrency: 2,
    minHostIntervalMs: 1000,
    now: () => now,
    sleep,
  });
  const flush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  let activeGlobal = 0;
  let maxGlobal = 0;
  const activeHost = new Map();
  const maxHost = new Map();
  const starts = [];
  const releases = [];
  let done = 0;

  const task = (host, id) => () => {
    activeGlobal += 1;
    maxGlobal = Math.max(maxGlobal, activeGlobal);
    activeHost.set(host, (activeHost.get(host) || 0) + 1);
    maxHost.set(host, Math.max(maxHost.get(host) || 0, activeHost.get(host)));
    starts.push({ host, id, at: now });
    return new Promise((resolve) => {
      releases.push(() => {
        activeGlobal -= 1;
        activeHost.set(host, activeHost.get(host) - 1);
        done += 1;
        resolve(id);
      });
    });
  };

  const promises = [
    limiter.run("a.example.gov", task("a.example.gov", "a1")),
    limiter.run("a.example.gov", task("a.example.gov", "a2")),
    limiter.run("a.example.gov", task("a.example.gov", "a3")),
    limiter.run("b.example.gov", task("b.example.gov", "b1")),
    limiter.run("b.example.gov", task("b.example.gov", "b2")),
  ];

  await flush();
  assert.equal(starts.length, 2);
  assert.deepEqual(starts.map((s) => s.id).sort(), ["a1", "b1"]);
  assert.ok(maxGlobal <= 2);

  for (let step = 0; step < 20 && done < 5; step += 1) {
    await flush();
    const release = releases.shift();
    if (release) release();
    await flush();
  }
  while (releases.length) releases.shift()();
  await flush();
  await Promise.all(promises);

  assert.equal(starts.length, 5);
  assert.equal(done, 5);
  assert.ok(maxGlobal <= 2);
  assert.ok(sleepCalls > 0);
  for (const host of ["a.example.gov", "b.example.gov"]) {
    const times = starts
      .filter((s) => s.host === host)
      .map((s) => s.at)
      .sort((a, b) => a - b);
    const expectedCount = host === "a.example.gov" ? 3 : 2;
    assert.equal(times.length, expectedCount);
    for (let i = 1; i < times.length; i += 1) {
      assert.ok(times[i] - times[i - 1] >= 1000, `spacing for ${host} was ${times}`);
    }
    assert.ok((maxHost.get(host) || 0) <= 2);
  }
});

test("limiter enforces at most two in-flight per host even with no pacing interval", async () => {
  const limiter = createLimiter({
    concurrency: 10,
    perHostConcurrency: 5,
    minHostIntervalMs: 0,
    now: () => 0,
    sleep: async () => {},
  });
  assert.equal(limiter.perHostConcurrency, 2);
  const flush = async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  };
  let active = 0;
  let maxActive = 0;
  const releases = [];
  let started = 0;
  const tasks = [];
  for (let i = 0; i < 4; i += 1) {
    tasks.push(
      limiter.run("same.example.gov", () => {
        started += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
      }),
    );
  }
  await flush();
  assert.equal(started, 2);
  releases.shift()();
  await flush();
  assert.equal(started, 3);
  releases.shift()();
  await flush();
  assert.equal(started, 4);
  while (releases.length) releases.shift()();
  await flush();
  await Promise.all(tasks);
  assert.equal(maxActive, 2);
});

// ---------------------------------------------------------------------------
// verify gating, profiling, and registry conversion
// ---------------------------------------------------------------------------

test("verify makes zero content GETs without rights or reviewed origin, and profiles eligible CSV", async (t) => {
  const dir = await tempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const entries = [
    makeEntry({
      key: "src:d1#pending",
      url: "https://data.novascotia.ca/pending.csv",
    }),
    makeEntry({
      key: "src:d1#denied",
      url: "https://data.novascotia.ca/denied.csv",
    }),
    makeEntry({
      key: "src:d1#origin-blocked",
      url: "https://unapproved.example.gov/origin-blocked.csv",
    }),
    makeEntry({
      key: "src:d1#eligible",
      url: "https://data.novascotia.ca/eligible.csv",
    }),
  ];
  const set = evidenceSet(
    evidenceRecord("src:d1#denied", "denied"),
    evidenceRecord("src:d1#origin-blocked", "confirmed-open"),
    evidenceRecord("src:d1#eligible", "confirmed-open"),
  );
  const csv = `year,value,note\n2020,10,${SECRET_CELL}\n2021,20,ok\n`;
  const lookup = makeLookup();
  const fetchImpl = makeFetch(
    () =>
      new Response(csv, {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      }),
  );
  const fixedNow = Date.parse("2026-12-29T12:00:00.000Z");

  const summary = await verifyAssets({
    entries,
    ledgerPath,
    evidenceSet: set,
    approvedOrigins: ["https://data.novascotia.ca"],
    fetchImpl,
    resolve: lookup,
    sleep: async () => {},
    clock: () => fixedNow,
  });

  assert.equal(summary.contentRequests, 1);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].method, "GET");
  assert.equal(fetchImpl.calls[0].url, "https://data.novascotia.ca/eligible.csv");

  const ledger = await loadLedger(ledgerPath);
  assert.equal(ledger.size, 4);
  const pending = ledger.get("src:d1#pending");
  const denied = ledger.get("src:d1#denied");
  const originBlocked = ledger.get("src:d1#origin-blocked");
  const eligible = ledger.get("src:d1#eligible");

  assert.equal(pending.rights.status, "pending");
  assert.equal(pending.disposition, "metadata-only");
  assert.equal(pending.verify.status, "skipped");
  assert.equal(denied.rights.status, "denied");
  assert.equal(denied.disposition, "rights-blocked");
  assert.equal(originBlocked.rights.allowed, true);
  assert.equal(originBlocked.origin.approved, false);
  assert.equal(originBlocked.disposition, "metadata-only");
  assert.equal(originBlocked.verify.status, "skipped");

  assert.equal(eligible.rights.allowed, true);
  assert.equal(eligible.origin.approved, true);
  assert.equal(eligible.verify.status, "verified");
  assert.equal(eligible.disposition, "active-connector");
  assert.equal(eligible.schema.columnCount, 3);
  assert.equal(eligible.schema.checksum.length, 64);
  assert.deepEqual(eligible.schema.columns.map((c) => c.name), ["year", "value", "note"]);
  assert.equal(eligible.schema.columns.find((c) => c.name === "year").type, "integer");

  // Registry-shaped profile is valid and eligible at verification time.
  const profile = validateProfile(eligible.profile);
  assert.equal(profile.status, "active");
  assert.equal(profile.adapter, "generic-csv");
  assert.equal(profile.schemaComplete, true);
  assert.equal(profile.checksum, eligible.schema.checksum);
  assert.deepEqual(profile.observedFields.map((f) => f.name), ["year", "value", "note"]);
  assert.equal(profile.licenceEvidence.status, "confirmed-open");
  assert.equal(profile.origin.reviewed, true);
  const registry = createRegistry([profile], { now: fixedNow });
  assert.equal(registry.isEligible(profile.assetKey), true);
  assert.equal(registry.activeProfiles().length, 1);

  // A blocked entry converts to a non-active, non-eligible registry profile.
  const blockedProfile = entryToRegistryProfile(denied, { now: fixedNow });
  validateProfile(blockedProfile);
  assert.notEqual(blockedProfile.status, "active");
  assert.equal(createRegistry([blockedProfile], { now: fixedNow }).isEligible(blockedProfile.assetKey), false);

  // Raw row values and raw response bytes are never serialized.
  const ledgerText = await fs.readFile(ledgerPath, "utf8");
  assert.equal(ledgerText.includes(SECRET_CELL), false);
  assert.equal(ledgerText.includes("rawBytes"), false);
  assert.equal(ledgerText.includes("\"rows\""), false);
  assert.equal(JSON.stringify(eligible).includes(SECRET_CELL), false);
});

test("verify dispatches TSV, JSON, NDJSON, and GeoJSON readers without persisting rows", async (t) => {
  const dir = await tempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const base = "https://data.novascotia.ca";
  const urls = {
    tsv: `${base}/table.tsv`,
    json: `${base}/table.json`,
    ndjson: `${base}/table.ndjson`,
    geojson: `${base}/table.geojson`,
  };
  const keys = {
    tsv: "src:d1#tsv",
    json: "src:d1#json",
    ndjson: "src:d1#ndjson",
    geojson: "src:d1#geojson",
  };
  const entries = [
    makeEntry({ key: keys.tsv, datasetKey: "src:d1", url: urls.tsv }),
    makeEntry({ key: keys.json, datasetKey: "src:d1", url: urls.json }),
    makeEntry({ key: keys.ndjson, datasetKey: "src:d1", url: urls.ndjson }),
    makeEntry({ key: keys.geojson, datasetKey: "src:d1", url: urls.geojson }),
  ];
  const bodies = {
    [urls.tsv]: `region\tcount\nSECRET_TSV_CELL\t3\nOther\t4\n`,
    [urls.json]: JSON.stringify([{ region: "SECRET_JSON_CELL", count: 3 }, { region: "Other", count: 4 }]),
    [urls.ndjson]: `${JSON.stringify({ region: "SECRET_NDJSON_CELL", count: 3 })}\n${JSON.stringify({ region: "Other", count: 4 })}\n`,
    [urls.geojson]: JSON.stringify({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { region: "SECRET_GEO_CELL", count: 3 },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    }),
  };
  const contentTypes = {
    [urls.tsv]: "text/tab-separated-values",
    [urls.json]: "application/json",
    [urls.ndjson]: "application/x-ndjson",
    [urls.geojson]: "application/geo+json",
  };
  const fetchImpl = makeFetch(
    (url) => new Response(bodies[url], { status: 200, headers: { "content-type": contentTypes[url] } }),
  );
  const lookup = makeLookup();
  await verifyAssets({
    entries,
    ledgerPath,
    evidenceSet: evidenceSet(
      evidenceRecord(keys.tsv),
      evidenceRecord(keys.json),
      evidenceRecord(keys.ndjson),
      evidenceRecord(keys.geojson),
    ),
    approvedOrigins: [base],
    fetchImpl,
    resolve: lookup,
    sleep: async () => {},
    clock: () => Date.parse("2026-12-29T12:00:00.000Z"),
  });
  const ledger = await loadLedger(ledgerPath);
  const expectedFormats = {
    [keys.tsv]: ["tsv", "generic-tsv"],
    [keys.json]: ["json", "generic-json"],
    [keys.ndjson]: ["ndjson", "generic-ndjson"],
    [keys.geojson]: ["geojson", "generic-geojson"],
  };
  for (const [key, [format, adapter]] of Object.entries(expectedFormats)) {
    const entry = ledger.get(key);
    assert.equal(entry.disposition, "active-connector", key);
    assert.equal(entry.verify.format, format, key);
    assert.equal(entry.profile.adapter, adapter, key);
    assert.equal(entry.schema.columnCount, 2, key);
  }
  // GeoJSON geometry stays out of tabular columns.
  assert.deepEqual(
    ledger.get(keys.geojson).schema.columns.map((c) => c.name),
    ["region", "count"],
  );
  const ledgerText = await fs.readFile(ledgerPath, "utf8");
  for (const secret of ["SECRET_TSV_CELL", "SECRET_JSON_CELL", "SECRET_NDJSON_CELL", "SECRET_GEO_CELL"]) {
    assert.equal(ledgerText.includes(secret), false, secret);
  }
  assert.equal(ledgerText.includes("rawBytes"), false);
});

test("verify skips content GET for non-tabular probe classifications and marks verified-non-tabular", async (t) => {
  const dir = await tempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const entries = [
    makeEntry({ key: "src:d1#html", url: "https://data.novascotia.ca/page" }),
  ];
  // Pre-seed probe result so verify respects the probed classification.
  const now = "2026-12-29T11:00:00.000Z";
  await fs.writeFile(
    ledgerPath,
    `${JSON.stringify({
      ...entries[0],
      wireUrl: "https://data.novascotia.ca/page",
      rights: { status: "confirmed-open", allowed: true, evidenceUrl: "https://data.novascotia.ca/terms" },
      origin: { url: "https://data.novascotia.ca", approved: true },
      probe: {
        checkedAt: now,
        status: "reachable",
        method: "HEAD",
        classification: { detectedKind: "html", kind: "html", category: "document" },
      },
      verify: null,
    })}\n`,
    "utf8",
  );
  const fetchImpl = makeFetch(() => {
    throw new Error("non-tabular asset must not receive a content GET");
  });
  const lookup = makeLookup();
  const summary = await verifyAssets({
    entries,
    ledgerPath,
    evidenceSet: evidenceSet(evidenceRecord("src:d1#html")),
    approvedOrigins: ["https://data.novascotia.ca"],
    fetchImpl,
    resolve: lookup,
    sleep: async () => {},
    clock: () => Date.parse("2026-12-29T12:00:00.000Z"),
  });
  assert.equal(summary.contentRequests, 0);
  assert.equal(fetchImpl.calls.length, 0);
  const ledger = await loadLedger(ledgerPath);
  const entry = ledger.get("src:d1#html");
  assert.equal(entry.verify.reason, "non-tabular");
  assert.equal(entry.disposition, "verified-non-tabular");
  assert.equal(entry.probe.checkedAt, now);
});

test("probe.js returns rawBytes only on explicit opt-in and never for denied gates", async () => {
  const lookup = makeLookup();
  const body = "a,b\n1,2\n";
  const fetchImpl = makeFetch(
    () => new Response(body, { status: 200, headers: { "content-type": "text/csv" } }),
  );
  const baseTarget = {
    url: "https://data.example.gov/table.csv",
    rightsAllowed: true,
    originApproved: true,
  };
  const withBytes = await verifyContent(baseTarget, {
    origins: ALLOWED_ORIGINS,
    fetchImpl,
    lookup,
    returnBytes: true,
    sleep: async () => {},
  });
  assert.equal(withBytes.status, "verified");
  assert.ok(withBytes.rawBytes instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(withBytes.rawBytes), body);
  assert.equal(Object.prototype.hasOwnProperty.call(withBytes.evidence, "rawBytes"), false);

  const withoutBytes = await verifyContent(baseTarget, {
    origins: ALLOWED_ORIGINS,
    fetchImpl,
    lookup,
    sleep: async () => {},
  });
  assert.equal(Object.prototype.hasOwnProperty.call(withoutBytes, "rawBytes"), false);

  const deniedFetch = makeFetch(() => {
    throw new Error("denied target must not fetch");
  });
  const denied = await verifyContent(
    { url: "https://data.example.gov/table.csv", rightsAllowed: false, originApproved: true },
    { origins: ALLOWED_ORIGINS, fetchImpl: deniedFetch, lookup, returnBytes: true },
  );
  assert.equal(denied.status, "denied");
  assert.equal(deniedFetch.calls.length, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(denied, "rawBytes"), false);
});

// ---------------------------------------------------------------------------
// publish, report, and CLI
// ---------------------------------------------------------------------------

async function buildLedgerFixture(t) {
  const dir = await tempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const entries = [
    makeEntry({
      key: "src:d1#active",
      datasetKey: "src:d1",
      url: "https://data.novascotia.ca/eligible.csv",
    }),
    makeEntry({
      key: "src:d2#no-url",
      datasetKey: "src:d2",
      url: null,
    }),
    makeEntry({
      key: "src:d2#denied",
      datasetKey: "src:d2",
      url: "https://data.novascotia.ca/denied.csv",
    }),
  ];
  const set = evidenceSet(
    evidenceRecord("src:d1#active", "confirmed-open"),
    evidenceRecord("src:d2#denied", "denied"),
  );
  const csv = `year,value,note\n2020,10,${SECRET_CELL}\n`;
  const fetchImpl = makeFetch(
    () => new Response(csv, { status: 200, headers: { "content-type": "text/csv" } }),
  );
  const lookup = makeLookup();
  await verifyAssets({
    entries,
    ledgerPath,
    evidenceSet: set,
    approvedOrigins: ["https://data.novascotia.ca"],
    fetchImpl,
    resolve: lookup,
    sleep: async () => {},
    clock: () => Date.parse("2026-12-29T12:00:00.000Z"),
  });
  return { dir, ledgerPath, entries };
}

test("publish writes deterministic metadata-only manifest and shards only with explicit write", async (t) => {
  const { dir, ledgerPath } = await buildLedgerFixture(t);
  const outA = path.join(dir, "pub-a");
  const outB = path.join(dir, "pub-b");
  const outNoWrite = path.join(dir, "pub-nowrite");
  const expected = { datasetRecords: 2, distributions: 3 };
  const fixedClock = Date.parse("2026-12-29T12:00:00.000Z");

  const noWrite = await publishAssets({
    ledgerPath,
    outDir: outNoWrite,
    expected,
    clock: () => fixedClock,
  });
  assert.equal(noWrite.ok, true);
  assert.equal(noWrite.written, false);
  assert.equal(noWrite.requiresWriteFlag, true);
  assert.equal(await exists(path.join(outNoWrite, "manifest.json")), false);

  const first = await publishAssets({
    ledgerPath,
    outDir: outA,
    expected,
    write: true,
    clock: () => fixedClock,
    shardSize: 1,
  });
  const second = await publishAssets({
    ledgerPath,
    outDir: outB,
    expected,
    write: true,
    clock: () => fixedClock,
    shardSize: 1,
  });
  assert.equal(first.ok, true);
  assert.equal(first.written, true);
  assert.equal(second.written, true);
  assert.equal(first.shardCount, 3);
  assert.deepEqual(first.manifest.totals, {
    datasetRecords: 2,
    distributions: 3,
    assets: 3,
    shards: 3,
  });

  const manifestA = await fs.readFile(path.join(outA, "manifest.json"), "utf8");
  const manifestB = await fs.readFile(path.join(outB, "manifest.json"), "utf8");
  assert.equal(manifestA, manifestB);
  const manifest = JSON.parse(manifestA);
  assert.equal(manifest.shards.length, 3);
  const allProfiles = [];
  for (const shard of manifest.shards) {
    const contentA = await fs.readFile(path.join(outA, shard.path), "utf8");
    const contentB = await fs.readFile(path.join(outB, shard.path), "utf8");
    assert.equal(contentA, contentB);
    assert.equal(contentA.includes(SECRET_CELL), false);
    assert.equal(contentA.includes("rawBytes"), false);
    const shardJson = JSON.parse(contentA);
    assert.equal(shardJson.count, shard.count);
    assert.equal(shardJson.profiles.length, shard.count);
    for (const profile of shardJson.profiles) {
      validateProfile(profile);
      allProfiles.push(profile);
    }
  }
  assert.equal(allProfiles.length, 3);
  const registry = createRegistry(allProfiles, { now: fixedClock });
  assert.equal(registry.activeProfiles().length, 1);
  const active = allProfiles.find((p) => p.status === "active");
  assert.equal(active.assetKey, "src:d1#active");
  assert.equal(registry.isEligible(active.assetKey), true);
  assert.equal(registry.isEligible("src:d2#denied"), false);
  assert.equal(manifestA.includes(SECRET_CELL), false);

  // Default expected totals (813/2120) reject an incomplete ledger and write nothing.
  const outMismatch = path.join(dir, "pub-mismatch");
  const mismatch = await publishAssets({
    ledgerPath,
    outDir: outMismatch,
    write: true,
    clock: () => fixedClock,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.written, false);
  assert.equal(mismatch.mismatches.length, 2);
  assert.equal(await exists(path.join(outMismatch, "manifest.json")), false);

  // CLI gates: without --write exit 2 and no files; with --write exit 0.
  const outCli = path.join(dir, "pub-cli");
  const cliBuffers = () => {
    let stdout = "";
    let stderr = "";
    return {
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
      read: () => ({ stdout, stderr }),
    };
  };
  const bufferedNoWrite = cliBuffers();
  const codeNoWrite = await runCli(
    [
      "publish",
      "--ledger", ledgerPath,
      "--out-dir", outCli,
      "--expected-datasets", "2",
      "--expected-distributions", "3",
      "--format", "json",
    ],
    { ...bufferedNoWrite, clock: () => fixedClock },
  );
  assert.equal(codeNoWrite, 2);
  assert.equal(await exists(path.join(outCli, "manifest.json")), false);
  assert.match(bufferedNoWrite.read().stderr, /--write/);

  const bufferedWrite = cliBuffers();
  const codeWrite = await runCli(
    [
      "publish",
      "--ledger", ledgerPath,
      "--out-dir", outCli,
      "--expected-datasets", "2",
      "--expected-distributions", "3",
      "--shard-size", "1",
      "--write",
    ],
    { ...bufferedWrite, clock: () => fixedClock },
  );
  assert.equal(codeWrite, 0);
  const cliManifest = await fs.readFile(path.join(outCli, "manifest.json"), "utf8");
  assert.equal(cliManifest, manifestA);
});

test("report and inventory CLI commands report reconciliation and summary", async (t) => {
  const { dir, ledgerPath } = await buildLedgerFixture(t);
  const io = () => {
    let stdout = "";
    let stderr = "";
    return {
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
      read: () => ({ stdout, stderr }),
    };
  };
  const okIo = io();
  const okCode = await runCli(
    [
      "report",
      "--ledger", ledgerPath,
      "--format", "json",
      "--expected-datasets", "2",
      "--expected-distributions", "3",
    ],
    okIo,
  );
  assert.equal(okCode, 0);
  const summary = JSON.parse(okIo.read().stdout);
  assert.equal(summary.totals.datasetRecords, 2);
  assert.equal(summary.totals.distributions, 3);
  assert.equal(summary.reconciliation.ok, true);

  const badIo = io();
  const badCode = await runCli(
    [
      "report",
      "--ledger", ledgerPath,
      "--format", "json",
    ],
    badIo,
  );
  assert.equal(badCode, 1);
  assert.equal(JSON.parse(badIo.read().stdout).reconciliation.ok, false);

  const reportResult = await reportLedger({
    ledgerPath,
    expected: { datasetRecords: 2, distributions: 3 },
    format: "table",
  });
  assert.equal(reportResult.ok, true);
  assert.match(reportResult.output, /Asset coverage report/);

  const invIo = io();
  const invCode = await runCli(["inventory"], invIo);
  assert.equal(invCode, 0);
  const inventorySummary = JSON.parse(invIo.read().stdout);
  assert.equal(inventorySummary.datasetRecords, 813);
  assert.equal(inventorySummary.distributions, 2120);
  assert.equal(inventorySummary.uniqueUrls, 1911);
  assert.equal(inventorySummary.noResourceUrl, 72);
  assert.equal(dir.length > 0, true);
});
