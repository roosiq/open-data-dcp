#!/usr/bin/env node
// Offline, deterministic ontology remap of an existing harvested metadata index.
//
// Reads the existing shards/records from --in (manifest + referenced shards),
// recomputes only conceptMappings from each record/distribution's own metadata
// with --ontology, preserves all source metadata (identities, licences, counts,
// harvestedAt/generatedAt), and regenerates compatible shards, lookup files,
// hashes, and manifest in --out. Never touches the network and never writes
// into public/.
//
// Usage:
//   node scripts/remap-index.mjs --in public/index/v1 --out <stage>/index/v1 \
//     [--ontology data/ontology.json] [--ontology-out <stage>/ontology/v1/scheme.jsonld]
//
// Then build the matching node snapshot with the existing builder:
//   node scripts/build-nodes.mjs --out <stage>/index/v1 --ontology data/ontology.json

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { mapMetadata } from "../src/questions/ontology.js";
import { serializeSkos } from "../src/questions/catalogs.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_INDEX = path.resolve(REPO_ROOT, "public/index/v1");
const PUBLIC_ROOT = path.resolve(REPO_ROOT, "public");
const TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];
const LIMITS = { shardRecords: 500, shardBytes: 1048576, lookupBytes: 524288, maxPostingsPerKey: 200 };

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

function stableStringify(value, pretty = false) {
  return JSON.stringify(sortKeysDeep(value), null, pretty ? 2 : 0) + (pretty ? "\n" : "");
}

function jsonBytes(value, pretty = false) {
  const text = stableStringify(value, pretty);
  return { text, bytes: Buffer.byteLength(text, "utf8") };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function cmpStr(a, b) {
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseArgs(argv) {
  const opts = {
    inDir: null,
    outDir: null,
    ontologyPath: path.join(REPO_ROOT, "data/ontology.json"),
    ontologyOut: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--in") opts.inDir = path.resolve(argv[++i]);
    else if (arg === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (arg === "--ontology") opts.ontologyPath = path.resolve(argv[++i]);
    else if (arg === "--ontology-out") opts.ontologyOut = path.resolve(argv[++i]);
    else if (arg.startsWith("--in=")) opts.inDir = path.resolve(arg.slice(5));
    else if (arg.startsWith("--out=")) opts.outDir = path.resolve(arg.slice(6));
    else if (arg.startsWith("--ontology=")) opts.ontologyPath = path.resolve(arg.slice(11));
    else if (arg.startsWith("--ontology-out=")) opts.ontologyOut = path.resolve(arg.slice(17));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function usage() {
  return `Usage:
  node scripts/remap-index.mjs --in <existing-index-v1> --out <staged-index-v1>
    [--ontology data/ontology.json] [--ontology-out <staged-scheme.jsonld>]
`;
}

function isInside(parent, child) {
  return child === parent || child.startsWith(parent + path.sep);
}

function resolveManifestPath(outDir, relPath) {
  if (typeof relPath !== "string" || !relPath) return null;
  let p = relPath;
  if (p.startsWith("/index/v1/")) p = p.slice("/index/v1/".length);
  else if (p.startsWith("/")) p = p.replace(/^\/+/, "");
  return path.resolve(outDir, p);
}

function shardBody(shardId, source, records) {
  return { schemaVersion: 1, shardId, source, recordCount: records.length, records };
}

function packShards(source, records, limits = LIMITS) {
  const slug = source.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const maxRecords = Math.min(limits.shardRecords, LIMITS.shardRecords);
  const maxBytes = Math.min(limits.shardBytes, LIMITS.shardBytes);
  const groups = [];
  let current = [];
  let estimatedBytes = 256;
  const flush = () => {
    if (!current.length) return;
    groups.push(current);
    current = [];
    estimatedBytes = 256;
  };
  for (const record of records) {
    const recordBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
    if (current.length && (current.length >= maxRecords || estimatedBytes + recordBytes + 2 > maxBytes)) flush();
    current.push(record);
    estimatedBytes += recordBytes + 2;
  }
  flush();
  const checked = [];
  for (const group of groups) {
    if (jsonBytes(shardBody("tmp", source, group)).bytes <= maxBytes) {
      checked.push(group);
      continue;
    }
    if (group.length <= 1) throw new Error(`A single record from ${source} exceeds the shard byte cap`);
    const half = Math.max(1, Math.floor(group.length / 2));
    const left = packShards(source, group.slice(0, half), limits).map((entry) => entry.records);
    const right = packShards(source, group.slice(half), limits).map((entry) => entry.records);
    checked.push(...left, ...right);
  }
  return checked.map((group, index) => ({
    shardId: `${slug}-${String(index + 1).padStart(4, "0")}`,
    source,
    records: group,
  }));
}

function tokenizeText(text) {
  if (typeof text !== "string" || !text) return [];
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length >= 2);
}

function collectTokens(record) {
  const tokens = new Set();
  const add = (text) => {
    for (const token of tokenizeText(text)) tokens.add(token);
  };
  add(record.title);
  add(record.description);
  for (const keyword of record.keywords || []) add(keyword);
  for (const theme of record.themes || []) add(theme);
  for (const entry of record.localizedMetadata || []) {
    add(entry.title);
    add(entry.description);
    for (const keyword of entry.keywords || []) add(keyword);
  }
  return tokens;
}

function collectDistributionTokens(dist) {
  const tokens = new Set();
  const add = (text) => {
    for (const token of tokenizeText(text)) tokens.add(token);
  };
  add(dist.title);
  add(dist.description);
  for (const entry of dist.localizedMetadata || []) {
    add(entry.title);
    add(entry.description);
    for (const keyword of entry.keywords || []) add(keyword);
  }
  for (const column of dist.columns || []) {
    if (typeof column === "string") {
      add(column);
    } else if (column && typeof column === "object") {
      add(column.name);
      add(column.description);
      add(column.title);
    }
  }
  return tokens;
}

function refSort(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function buildLookup(source, shardsWithIndex, maxPostings) {
  const conceptMap = new Map();
  const tokenMap = new Map();
  const addRef = (map, key, ref) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(ref.join(","), ref);
  };
  for (const shard of shardsWithIndex) {
    shard.records.forEach((record, recordOrdinal) => {
      const recordRef = [shard.shardIndex, recordOrdinal, -1];
      for (const type of TYPES) {
        for (const mapping of record.conceptMappings?.[type] || []) {
          if ((mapping.relation === "same" || mapping.relation === "related") && mapping.conceptId) {
            addRef(conceptMap, mapping.conceptId, recordRef);
          }
        }
      }
      for (const token of collectTokens(record)) addRef(tokenMap, token, recordRef);
      (record.distributions || []).forEach((dist, distOrdinal) => {
        const distRef = [shard.shardIndex, recordOrdinal, distOrdinal];
        for (const type of TYPES) {
          for (const mapping of dist.conceptMappings?.[type] || []) {
            if ((mapping.relation === "same" || mapping.relation === "related") && mapping.conceptId) {
              addRef(conceptMap, mapping.conceptId, distRef);
            }
          }
        }
        for (const token of collectDistributionTokens(dist)) addRef(tokenMap, token, distRef);
      });
    });
  }
  const cappedKeys = [];
  const finalizeMap = (map, kind) => {
    const out = {};
    let postings = 0;
    for (const key of [...map.keys()].sort()) {
      const refs = [...map.get(key).values()].sort(refSort);
      const total = refs.length;
      const keptRefs = refs.slice(0, maxPostings);
      if (total > maxPostings) cappedKeys.push({ kind, key, kept: keptRefs.length, total });
      out[key] = keptRefs;
      postings += keptRefs.length;
    }
    return { out, postings };
  };
  const concepts = finalizeMap(conceptMap, "concept");
  const tokens = finalizeMap(tokenMap, "token");
  cappedKeys.sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
  return {
    schemaVersion: 1,
    indexVersion: "v1",
    lookupVersion: "1",
    source,
    concepts: concepts.out,
    tokens: tokens.out,
    cappedKeys,
    counts: {
      concepts: Object.keys(concepts.out).length,
      tokens: Object.keys(tokens.out).length,
      postings: concepts.postings + tokens.postings,
    },
  };
}

function countMappingCoverage(records) {
  const stats = {
    records: records.length,
    distributions: 0,
    fullSevenTypeRecords: 0,
    fullSevenTypeDistributions: 0,
    byType: Object.fromEntries(TYPES.map((type) => [type, { recordsWithEntry: 0, distributionsWithEntry: 0, sameOrRelated: 0 }])),
  };
  const full = (mappings) => {
    if (!mappings || typeof mappings !== "object") return false;
    for (const type of TYPES) if (!Array.isArray(mappings[type]) || !mappings[type].length) return false;
    return true;
  };
  for (const record of records) {
    if (full(record.conceptMappings)) stats.fullSevenTypeRecords += 1;
    for (const type of TYPES) {
      if (Array.isArray(record.conceptMappings?.[type]) && record.conceptMappings[type].length) stats.byType[type].recordsWithEntry += 1;
      for (const mapping of record.conceptMappings?.[type] || []) {
        if (mapping.relation === "same" || mapping.relation === "related") stats.byType[type].sameOrRelated += 1;
      }
    }
    for (const dist of record.distributions || []) {
      stats.distributions += 1;
      if (full(dist.conceptMappings)) stats.fullSevenTypeDistributions += 1;
      for (const type of TYPES) {
        if (Array.isArray(dist.conceptMappings?.[type]) && dist.conceptMappings[type].length) stats.byType[type].distributionsWithEntry += 1;
        for (const mapping of dist.conceptMappings?.[type] || []) {
          if (mapping.relation === "same" || mapping.relation === "related") stats.byType[type].sameOrRelated += 1;
        }
      }
    }
  }
  return stats;
}

export async function remapIndex(options = {}) {
  if (!options.inDir || !options.outDir) throw new Error("Both --in and --out are required");
  const inDir = path.resolve(options.inDir);
  const outDir = path.resolve(options.outDir);
  const ontologyPath = path.resolve(options.ontologyPath || path.join(REPO_ROOT, "data/ontology.json"));
  const ontologyOut = options.ontologyOut ? path.resolve(options.ontologyOut) : null;
  if (inDir === outDir) throw new Error("--out must differ from --in; remap writes a fresh staged index");
  if (isInside(PUBLIC_ROOT, outDir)) throw new Error(`Refusing to write into public/: ${outDir}`);
  if (ontologyOut && isInside(PUBLIC_ROOT, ontologyOut)) throw new Error(`Refusing to write into public/: ${ontologyOut}`);

  const manifestBytes = await fs.readFile(path.join(inDir, "manifest.json"));
  const inputManifest = JSON.parse(manifestBytes.toString("utf8"));
  if (inputManifest.schemaVersion !== undefined && inputManifest.schemaVersion !== 1) {
    throw new Error(`Unsupported manifest schemaVersion: ${inputManifest.schemaVersion}`);
  }
  const scheme = JSON.parse(await fs.readFile(ontologyPath, "utf8"));
  const skosBase = scheme.id || "https://open-data-dcp.r-k-cook.workers.dev/dcp/ontology/v1";
  const skosFile = jsonBytes(serializeSkos(scheme, skosBase), true);
  const ontologyMeta = {
    version: String(scheme.version || "1.0.0"),
    sha256: sha256Hex(Buffer.from(skosFile.text, "utf8")),
  };

  const recordsBySource = new Map();
  const allRecords = [];
  for (const shardEntry of inputManifest.shards || []) {
    const full = resolveManifestPath(inDir, shardEntry.path);
    if (!full) throw new Error(`Invalid shard path: ${shardEntry.path}`);
    const shard = JSON.parse(await fs.readFile(full, "utf8"));
    if (!Array.isArray(shard.records)) throw new Error(`Shard ${shardEntry.path} has no records array`);
    for (const record of shard.records) {
      const remapped = clone(record);
      const retrievedAt = remapped.harvestedAt;
      remapped.conceptMappings = mapMetadata(remapped, scheme, { retrievedAt });
      for (const dist of remapped.distributions || []) {
        dist.conceptMappings = mapMetadata(dist, scheme, { retrievedAt });
      }
      if (!recordsBySource.has(remapped.source)) recordsBySource.set(remapped.source, []);
      recordsBySource.get(remapped.source).push(remapped);
      allRecords.push(remapped);
    }
  }

  const sourceOrder = (inputManifest.sources || []).map((source) => source.source);
  for (const source of recordsBySource.keys()) {
    if (!sourceOrder.includes(source)) sourceOrder.push(source);
  }

  const shardFiles = [];
  const manifestShards = [];
  for (const source of sourceOrder) {
    const records = (recordsBySource.get(source) || []).slice().sort((a, b) => cmpStr(a.key, b.key));
    if (!records.length) continue;
    const groups = packShards(source, records, LIMITS);
    for (const group of groups) {
      const body = shardBody(group.shardId, source, group.records);
      const file = jsonBytes(body, false);
      if (file.bytes > LIMITS.shardBytes) throw new Error(`Shard ${group.shardId} exceeds byte cap`);
      if (group.records.length < 1 || group.records.length > LIMITS.shardRecords) {
        throw new Error(`Shard ${group.shardId} has invalid record count`);
      }
      const relPath = `shards/${group.shardId}.json`;
      shardFiles.push({ path: relPath, text: file.text, body });
      manifestShards.push({
        shardId: group.shardId,
        source,
        recordCount: group.records.length,
        records: group.records.length,
        bytes: file.bytes,
        sha256: sha256Hex(Buffer.from(file.text, "utf8")),
        path: relPath,
      });
    }
  }

  const shardsWithIndex = manifestShards.map((entry, index) => ({
    shardIndex: index,
    shardId: entry.shardId,
    source: entry.source,
    records: shardFiles.find((file) => file.path === entry.path).body.records,
  }));
  const maxPostings = Math.min(inputManifest.lookup?.maxPostingsPerKey ?? LIMITS.maxPostingsPerKey, LIMITS.maxPostingsPerKey);
  const lookupFiles = [];
  const manifestLookupFiles = [];
  for (const source of sourceOrder) {
    const sourceShards = shardsWithIndex.filter((shard) => shard.source === source);
    if (!sourceShards.length) continue;
    const lookup = buildLookup(source, sourceShards, maxPostings);
    const file = jsonBytes(lookup, false);
    if (file.bytes > LIMITS.lookupBytes) {
      throw new Error(`Lookup for ${source} is ${file.bytes} bytes; cap is ${LIMITS.lookupBytes}`);
    }
    const slug = source.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
    const relPath = `lookup/${slug}.json`;
    lookupFiles.push({ path: relPath, text: file.text });
    manifestLookupFiles.push({
      source,
      path: relPath,
      bytes: file.bytes,
      sha256: sha256Hex(Buffer.from(file.text, "utf8")),
      conceptKeys: lookup.counts.concepts,
      tokenKeys: lookup.counts.tokens,
      cappedKeys: lookup.cappedKeys,
    });
  }

  const manifest = clone(inputManifest);
  delete manifest.nodeSnapshot;
  manifest.ontology = ontologyMeta;
  manifest.totalRecords = manifestShards.reduce((sum, shard) => sum + shard.recordCount, 0);
  manifest.sources = inputManifest.sources;
  manifest.shards = manifestShards;
  manifest.lookup = {
    schemaVersion: 1,
    maxPostingsPerKey: maxPostings,
    maxShardsPerQuery: Math.min(inputManifest.lookup?.maxShardsPerQuery ?? 8, 8),
    files: manifestLookupFiles,
  };
  manifest.coverage = countMappingCoverage(allRecords);

  await fs.mkdir(path.join(outDir, "shards"), { recursive: true });
  await fs.mkdir(path.join(outDir, "lookup"), { recursive: true });
  for (const dir of ["shards", "lookup"]) {
    const dirPath = path.join(outDir, dir);
    for (const name of await fs.readdir(dirPath)) {
      if (name.endsWith(".json")) await fs.rm(path.join(dirPath, name), { force: true });
    }
  }
  for (const file of shardFiles) await fs.writeFile(path.join(outDir, file.path), file.text, "utf8");
  for (const file of lookupFiles) await fs.writeFile(path.join(outDir, file.path), file.text, "utf8");
  if (ontologyOut) {
    await fs.mkdir(path.dirname(ontologyOut), { recursive: true });
    await fs.writeFile(ontologyOut, skosFile.text, "utf8");
  }
  const manifestText = jsonBytes(manifest, true).text;
  await fs.writeFile(path.join(outDir, "manifest.json"), manifestText, "utf8");

  return {
    records: manifest.totalRecords,
    shards: manifestShards.length,
    lookupFiles: manifestLookupFiles.length,
    ontology: ontologyMeta,
    outDir,
    ontologyOut,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usage());
    return;
  }
  if (!opts.inDir || !opts.outDir) {
    process.stderr.write(usage());
    process.exitCode = 2;
    return;
  }
  const result = await remapIndex(opts);
  process.stdout.write(
    `Remapped ${result.records} metadata records into ${result.outDir}; shards=${result.shards}; lookups=${result.lookupFiles}; ontology=${result.ontology.version}/${result.ontology.sha256}\n`,
  );
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  main().catch((error) => {
    process.stderr.write(`remap-index error: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
