#!/usr/bin/env node
// Build and validate the immutable content-addressed node snapshot under
// public/index/v1/snapshots/<snapshotId>/.
//
// Usage:
//   node scripts/build-nodes.mjs [--out public/index/v1] [--ontology data/ontology.json]
//   node scripts/build-nodes.mjs --check [--out public/index/v1] [--ontology data/ontology.json]
//
// The snapshot files are deterministic, metadata-only, and never edit an
// existing snapshot directory.

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { normalizeScheme, CONCEPT_TYPES } from "../src/questions/ontology.js";
import { buildGraph, canonicalEdgeId, compareCodePoints } from "../src/nodes/build.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_BYTES = 1048576;
const MAX_DOC_SHARDS = 6;
const MAX_NODE_MANIFEST_BYTES = 1048576;
const TYPES = CONCEPT_TYPES;
const EDGE_TYPES = new Set([
  "maps_to",
  "has_distribution",
  "in_dataset",
  "has_field",
  "in_distribution",
  "broader",
  "narrower",
  "related",
  "duplicate_of",
]);
const FORBIDDEN_KEYS = new Set([
  "rows", "row", "data", "dataRows", "data_rows", "rowValues", "sourceRows", "rawRows",
  "observations", "values", "question", "questions", "rawQuery", "rawQuestion", "userQuery",
  "queryLog", "query", "headers", "cookie", "cookies", "authorization", "apiKey", "secret",
  "secrets", "password", "token", "accessToken", "body",
]);
const NODE_ID_RE = /^(concept|dataset|distribution|field):\S+$/;
const EDGE_ID_RE = /^e_[0-9a-f]{16}$/;
const SNAPSHOT_ID_RE = /^idx-[a-z0-9-]{1,48}-[0-9a-f]{16}$/;
const TYPE_RANK = {
  maps_to: 0,
  has_distribution: 1,
  in_dataset: 1,
  has_field: 2,
  in_distribution: 2,
  broader: 3,
  narrower: 3,
  related: 4,
  duplicate_of: 5,
};

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

function compareStrings(a, b) {
  return compareCodePoints(String(a), String(b));
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort(compareStrings);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function pad3(index) {
  return String(index).padStart(3, "0");
}

function parseArgs(argv) {
  const opts = {
    outDir: path.join(REPO_ROOT, "public/index/v1"),
    ontologyPath: path.join(REPO_ROOT, "data/ontology.json"),
    manifestPath: null,
    check: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--out" || arg === "--out-dir") opts.outDir = path.resolve(argv[++i]);
    else if (arg === "--ontology") opts.ontologyPath = path.resolve(argv[++i]);
    else if (arg === "--manifest") opts.manifestPath = path.resolve(argv[++i]);
    else if (arg.startsWith("--out=")) opts.outDir = path.resolve(arg.slice(6));
    else if (arg.startsWith("--ontology=")) opts.ontologyPath = path.resolve(arg.slice(11));
    else if (arg.startsWith("--manifest=")) opts.manifestPath = path.resolve(arg.slice(11));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.manifestPath) opts.manifestPath = path.join(opts.outDir, "manifest.json");
  return opts;
}

function resolveManifestPath(outDir, relPath) {
  if (typeof relPath !== "string" || !relPath) return null;
  let p = relPath;
  if (p.startsWith("/index/v1/")) p = p.slice("/index/v1/".length);
  else if (p.startsWith("/")) p = p.replace(/^\/+/, "");
  return path.resolve(outDir, p);
}

export function computeSnapshotId(manifestBytes, manifest) {
  const indexVersion = typeof manifest?.indexVersion === "string" && manifest.indexVersion
    ? manifest.indexVersion
    : "v1";
  return `idx-${indexVersion}-${sha256Hex(manifestBytes).slice(0, 16)}`;
}

async function loadRecords(outDir, manifest) {
  const records = [];
  const shards = Array.isArray(manifest.shards) ? manifest.shards : [];
  for (const shardEntry of shards) {
    const full = resolveManifestPath(outDir, shardEntry.path);
    if (!full) throw new Error(`Invalid shard path: ${shardEntry.path}`);
    const raw = await fs.readFile(full, "utf8");
    const shard = JSON.parse(raw);
    if (!Array.isArray(shard.records)) throw new Error(`Shard ${shardEntry.path} has no records array`);
    records.push(...shard.records);
  }
  return records;
}

function packArrayShards(items, key) {
  const baseBytes = byteLength(JSON.stringify({ [key]: [] }));
  const shards = [];
  let current = [];
  let currentBytes = baseBytes;
  for (const item of items) {
    const itemBytes = byteLength(JSON.stringify(item));
    const added = itemBytes + (current.length ? 1 : 0);
    if (current.length && currentBytes + added > MAX_BYTES) {
      shards.push(current);
      current = [item];
      currentBytes = baseBytes + itemBytes;
    } else {
      current.push(item);
      currentBytes += added;
    }
    if (currentBytes > MAX_BYTES) {
      throw new Error(`A single ${key} item exceeds the ${MAX_BYTES}-byte shard cap`);
    }
  }
  if (current.length) shards.push(current);
  return shards.map((array) => {
    const text = JSON.stringify({ [key]: array });
    const bytes = byteLength(text);
    if (bytes > MAX_BYTES) throw new Error(`${key} shard exceeds ${MAX_BYTES} bytes`);
    return { text, bytes, items: array };
  });
}

function prepareDocCompaction(nodes) {
  return nodes.map((node) => ({
    node,
    text: typeof node.doc.text === "string" ? node.doc.text : "",
    neighbors: Array.isArray(node.doc.neighbors)
      ? node.doc.neighbors.map((neighbor) => ({
          type: neighbor.type,
          relation: neighbor.relation ?? null,
          from: { nodeId: neighbor.from.nodeId },
          to: { nodeId: neighbor.to.nodeId },
          quote:
            neighbor.evidence && typeof neighbor.evidence.quote === "string"
              ? neighbor.evidence.quote
              : null,
          edgeId: neighbor.edgeId,
        }))
      : [],
  }));
}

function applyDocLimits(states, textCap, quoteCap, neighborCap) {
  for (const state of states) {
    const doc = state.node.doc;
    doc.text = state.text.slice(0, textCap);
    doc.neighbors = state.neighbors.slice(0, neighborCap).map((neighbor) => ({
      type: neighbor.type,
      relation: neighbor.relation,
      from: { nodeId: neighbor.from.nodeId },
      to: { nodeId: neighbor.to.nodeId },
      evidence: neighbor.quote === null ? {} : { quote: neighbor.quote.slice(0, quoteCap) },
      edgeId: neighbor.edgeId,
    }));
  }
}

function packDocsWithinBudget(nodes) {
  const states = prepareDocCompaction(nodes);
  const textCaps = [1200, 800, 500, 300, 180, 100, 60];
  const quoteCaps = [200, 120, 60, 24];
  const neighborCaps = [25, 20, 15, 10, 5];
  for (const neighborCap of neighborCaps) {
    for (const textCap of textCaps) {
      for (const quoteCap of quoteCaps) {
        applyDocLimits(states, textCap, quoteCap, neighborCap);
        const docs = nodes.map((node) => node.doc);
        const shards = packArrayShards(docs, "docs");
        const totalBytes = shards.reduce((sum, shard) => sum + shard.bytes, 0);
        if (shards.length <= MAX_DOC_SHARDS && totalBytes <= MAX_DOC_SHARDS * MAX_BYTES) {
          return { shards, totalBytes, limits: { textCap, quoteCap, neighborCap } };
        }
      }
    }
  }
  throw new Error("Compact docs cannot fit within 6 x 1 MiB even after compaction");
}

function mappingCountOf(nodes) {
  let count = 0;
  for (const node of nodes) {
    if (!node.mappings) continue;
    for (const type of TYPES) count += node.mappings.byType[type]?.length ?? 0;
  }
  return count;
}

function buildManifestCoverage(manifest) {
  const gaps = [];
  const drops = [];
  for (const source of manifest.sources ?? []) {
    for (const gap of source.gaps ?? []) gaps.push({ source: source.source, ...gap });
    for (const drop of source.drops ?? []) drops.push({ source: source.source, ...drop });
  }
  const metadataCaps = [
    "sample-target-200-500-per-external-portal",
    "max-3000-records-per-source",
    "max-20-distributions-per-record",
    "declared-columns-only",
    "publisher-metadata-only-no-rows",
  ];
  return {
    universalCoverage: false,
    snapshotEdgesComplete: true,
    metadataCaps,
    gaps,
    drops,
  };
}

async function writeSnapshotFiles(outDir, snapshotId, artifacts) {
  const snapshotsDir = path.join(outDir, "snapshots");
  const targetDir = path.join(snapshotsDir, snapshotId);
  await fs.mkdir(snapshotsDir, { recursive: true });

  let existing = false;
  try {
    const stat = await fs.stat(targetDir);
    existing = stat.isDirectory();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    const expected = new Map(artifacts.files.map((file) => [file.path, file.text]));
    expected.set("node-manifest.json", artifacts.nodeManifestText);
    for (const [relPath, text] of expected) {
      let existingBuf;
      try {
        existingBuf = await fs.readFile(path.join(targetDir, relPath));
      } catch {
        throw new Error(`Immutable snapshot ${snapshotId} already exists but is missing ${relPath}`);
      }
      const existingText = existingBuf.toString("utf8");
      if (existingText !== text) {
        throw new Error(
          `Immutable snapshot ${snapshotId} already exists with different bytes at ${relPath}; refusing to edit it`,
        );
      }
    }
    return { targetDir, status: "unchanged" };
  }

  await fs.mkdir(path.join(targetDir, "docs"), { recursive: true });
  await fs.mkdir(path.join(targetDir, "nodes"), { recursive: true });
  await fs.mkdir(path.join(targetDir, "edges"), { recursive: true });
  for (const file of artifacts.files) {
    await fs.writeFile(path.join(targetDir, file.path), file.text, "utf8");
  }
  await fs.writeFile(path.join(targetDir, "node-manifest.json"), artifacts.nodeManifestText, "utf8");
  return { targetDir, status: "written" };
}

export async function buildNodeSnapshot(options = {}) {
  const outDir = path.resolve(options.outDir || path.join(REPO_ROOT, "public/index/v1"));
  const manifestPath = path.resolve(options.manifestPath || path.join(outDir, "manifest.json"));
  const ontologyPath = path.resolve(options.ontologyPath || path.join(REPO_ROOT, "data/ontology.json"));
  const write = options.write !== false;

  const manifestBytes = await fs.readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported manifest schemaVersion: ${manifest.schemaVersion}`);
  }
  const snapshotId = computeSnapshotId(manifestBytes, manifest);

  const ontologyRaw = JSON.parse(await fs.readFile(ontologyPath, "utf8"));
  const scheme = normalizeScheme(ontologyRaw);
  const records = await loadRecords(outDir, manifest);
  const graph = buildGraph(records, { ...scheme, snapshotId });
  const { nodes, edges } = graph;

  // Compact docs and pack into <= 6 x 1 MiB files.
  const docsResult = packDocsWithinBudget(nodes);
  const docsShards = docsResult.shards;
  const nodeShards = packArrayShards(nodes, "nodes");
  if (nodeShards.length * MAX_BYTES < 0) throw new Error("unreachable");

  // Partition nodes round-robin into small buckets; each bucket gets an edge
  // file containing all edges incident to any node in that bucket. Edges may
  // be duplicated across endpoint buckets but remain byte-identical by edgeId.
  const edgeByNode = new Map();
  for (const edge of edges) {
    for (const nodeId of [edge.from.nodeId, edge.to.nodeId]) {
      let set = edgeByNode.get(nodeId);
      if (!set) {
        set = new Set();
        edgeByNode.set(nodeId, set);
      }
      set.add(edge.edgeId);
    }
  }
  const edgeById = new Map(edges.map((edge) => [edge.edgeId, edge]));
  const bucketCount = Math.max(1, Math.ceil(nodes.length / 64));
  const buckets = Array.from({ length: bucketCount }, () => []);
  nodes.forEach((node, index) => {
    buckets[index % bucketCount].push(node.nodeId);
  });

  const files = [];
  const docsPaths = [];
  const nodePathByNodeId = new Map();
  for (let i = 0; i < docsShards.length; i += 1) {
    const relPath = `docs/${pad3(i)}.json`;
    docsPaths.push(relPath);
    files.push({ path: relPath, text: docsShards[i].text, bytes: docsShards[i].bytes, kind: "docs", count: docsShards[i].items.length });
  }
  for (let i = 0; i < nodeShards.length; i += 1) {
    const relPath = `nodes/${pad3(i)}.json`;
    for (const node of nodeShards[i].items) nodePathByNodeId.set(node.nodeId, relPath);
    files.push({ path: relPath, text: nodeShards[i].text, bytes: nodeShards[i].bytes, kind: "nodes", count: nodeShards[i].items.length });
  }

  const directory = {};
  let edgeFileIndex = 0;
  for (const bucketNodeIds of buckets) {
    const edgeIds = new Set();
    for (const nodeId of bucketNodeIds) {
      for (const edgeId of edgeByNode.get(nodeId) ?? []) edgeIds.add(edgeId);
    }
    const bucketEdges = [...edgeIds]
      .map((edgeId) => edgeById.get(edgeId))
      .sort((a, b) => compareStrings(a.edgeId, b.edgeId));
    const chunks = bucketEdges.length ? packArrayShards(bucketEdges, "edges") : [];
    const chunkPaths = [];
    for (const chunk of chunks) {
      const relPath = `edges/${pad3(edgeFileIndex)}.json`;
      edgeFileIndex += 1;
      chunkPaths.push(relPath);
      files.push({ path: relPath, text: chunk.text, bytes: chunk.bytes, kind: "edges", count: chunk.items.length });
    }
    for (const nodeId of bucketNodeIds) {
      directory[nodeId] = {
        node: nodePathByNodeId.get(nodeId),
        edges: chunkPaths.slice(),
      };
    }
  }

  files.sort((a, b) => compareStrings(a.path, b.path));
  const sortedDirectory = {};
  for (const nodeId of Object.keys(directory).sort(compareStrings)) {
    sortedDirectory[nodeId] = {
      node: directory[nodeId].node,
      edges: directory[nodeId].edges.slice().sort(compareStrings),
    };
  }

  const fileInventory = {};
  for (const file of files) {
    fileInventory[file.path] = {
      sha256: sha256Hex(Buffer.from(file.text, "utf8")),
      bytes: file.bytes,
    };
  }

  const counts = { concept: 0, dataset: 0, distribution: 0, field: 0 };
  for (const node of nodes) counts[node.kind] += 1;
  const mappingCount = mappingCountOf(nodes);
  const nodeManifest = {
    schemaVersion: 1,
    snapshotId,
    indexVersion: manifest.indexVersion ?? "v1",
    generatedAt: manifest.generatedAt,
    ontologyVersion: scheme.version,
    ontologySha256: manifest.ontology?.sha256 ?? null,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    mappingCount,
    docCount: nodes.length,
    counts,
    coverage: buildManifestCoverage(manifest),
    docs: docsPaths,
    files: fileInventory,
    directory: sortedDirectory,
  };
  const nodeManifestText = JSON.stringify(nodeManifest);
  const nodeManifestBytes = byteLength(nodeManifestText);
  if (nodeManifestBytes > MAX_NODE_MANIFEST_BYTES) {
    throw new Error(
      `node-manifest.json is ${nodeManifestBytes} bytes, above ${MAX_NODE_MANIFEST_BYTES}`,
    );
  }

  let writeResult = { targetDir: path.join(outDir, "snapshots", snapshotId), status: "not-written" };
  if (write) {
    writeResult = await writeSnapshotFiles(outDir, snapshotId, { files, nodeManifestText });
  }

  return {
    snapshotId,
    snapshotDir: writeResult.targetDir,
    status: writeResult.status,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    mappingCount,
    counts,
    docsShards: docsShards.length,
    nodesShards: nodeShards.length,
    edgeShards: edgeFileIndex,
    docsBytes: docsResult.totalBytes,
    nodeManifestBytes,
    docsLimits: docsResult.limits,
    fileCount: files.length,
    manifest,
  };
}

export async function checkNodeSnapshot(options = {}) {
  const outDir = path.resolve(options.outDir || path.join(REPO_ROOT, "public/index/v1"));
  const manifestPath = path.resolve(options.manifestPath || path.join(outDir, "manifest.json"));
  const errors = [];
  const warnings = [];

  const manifestBytes = await fs.readFile(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error(`manifest.json is not valid JSON: ${manifestPath}`);
  }
  const snapshotId = computeSnapshotId(manifestBytes, manifest);
  const outIsPublic = outDir === path.resolve(REPO_ROOT, "public/index/v1") ||
    outDir.startsWith(path.resolve(REPO_ROOT, "public/index/v1") + path.sep);
  if (outIsPublic && manifest.fixture === true) {
    errors.push("public index must not have fixture: true");
  }

  const snapshotDir = path.join(outDir, "snapshots", snapshotId);
  const manifestFile = path.join(snapshotDir, "node-manifest.json");
  let nodeManifestBuf;
  try {
    nodeManifestBuf = await fs.readFile(manifestFile);
  } catch {
    throw new Error(`Snapshot manifest missing for ${snapshotId}: ${manifestFile}`);
  }
  if (nodeManifestBuf.length > MAX_NODE_MANIFEST_BYTES) {
    errors.push(`node-manifest.json exceeds ${MAX_NODE_MANIFEST_BYTES} bytes`);
  }
  let nodeManifest;
  try {
    nodeManifest = JSON.parse(nodeManifestBuf.toString("utf8"));
  } catch {
    throw new Error("node-manifest.json is not valid JSON");
  }
  scanForbidden(nodeManifest, "node-manifest", errors);
  if (nodeManifest.schemaVersion !== 1) errors.push("node-manifest.schemaVersion must be 1");
  if (nodeManifest.snapshotId !== snapshotId) {
    errors.push(`node-manifest.snapshotId ${nodeManifest.snapshotId} does not match computed ${snapshotId}`);
  }
  if (!SNAPSHOT_ID_RE.test(snapshotId)) errors.push(`computed snapshotId malformed: ${snapshotId}`);
  if (nodeManifest.indexVersion !== (manifest.indexVersion ?? "v1")) {
    errors.push("node-manifest.indexVersion mismatch with manifest");
  }
  if (nodeManifest.generatedAt !== manifest.generatedAt) {
    errors.push("node-manifest.generatedAt mismatch with manifest");
  }
  if (nodeManifest.ontologyVersion !== manifest.ontology?.version) {
    errors.push("node-manifest.ontologyVersion mismatch with manifest");
  }
  if (manifest.nodeSnapshot) {
    const ns = manifest.nodeSnapshot;
    if (ns.schemaVersion !== 1) errors.push("manifest.nodeSnapshot.schemaVersion must be 1");
    if (ns.nodeCount !== nodeManifest.nodeCount) errors.push("manifest.nodeSnapshot.nodeCount mismatch");
    if (ns.edgeCount !== nodeManifest.edgeCount) errors.push("manifest.nodeSnapshot.edgeCount mismatch");
    if (ns.mappingCount !== nodeManifest.mappingCount) errors.push("manifest.nodeSnapshot.mappingCount mismatch");
  } else {
    warnings.push("manifest.nodeSnapshot is absent (harvester-owned additive metadata)");
  }

  const fileRecords = nodeManifest.files;
  if (!fileRecords || typeof fileRecords !== "object" || Array.isArray(fileRecords)) {
    throw new Error("node-manifest.files must be an object keyed by relative path");
  }
  const fileTexts = new Map();
  const fileBytesByPath = new Map();
  for (const [relPath, meta] of Object.entries(fileRecords)) {
    if (relPath.includes("..") || relPath.startsWith("/") || relPath.includes("\\")) {
      errors.push(`unsafe relative file path: ${relPath}`);
      continue;
    }
    if (!meta || typeof meta !== "object") {
      errors.push(`invalid file record for ${relPath}`);
      continue;
    }
    if (!/^[a-f0-9]{64}$/.test(meta.sha256 || "")) errors.push(`file ${relPath}: sha256 malformed`);
    const full = path.join(snapshotDir, relPath);
    let buf;
    try {
      buf = await fs.readFile(full);
    } catch {
      errors.push(`file listed in node-manifest missing on disk: ${relPath}`);
      continue;
    }
    if (buf.length !== meta.bytes) errors.push(`file ${relPath}: byte size mismatch`);
    if (sha256Hex(buf) !== meta.sha256) errors.push(`file ${relPath}: sha256 mismatch`);
    if (buf.length > MAX_BYTES) errors.push(`file ${relPath}: exceeds ${MAX_BYTES} bytes`);
    fileTexts.set(relPath, buf.toString("utf8"));
    fileBytesByPath.set(relPath, buf.length);
    const expectedKind = relPath.split("/")[0];
    if (!["docs", "nodes", "edges"].includes(expectedKind)) {
      errors.push(`file ${relPath}: unexpected directory`);
    }
    scanForbiddenRawText(buf.toString("utf8"), relPath, errors);
  }

  const docsList = Array.isArray(nodeManifest.docs) ? nodeManifest.docs : [];
  if (!Array.isArray(nodeManifest.docs)) errors.push("node-manifest.docs must be an array");
  const listedDocPaths = Object.keys(fileRecords).filter((p) => p.startsWith("docs/")).sort(compareStrings);
  if (stableStringify(docsList) !== stableStringify(listedDocPaths)) {
    errors.push("node-manifest.docs does not match listed docs files");
  }
  if (docsList.length > MAX_DOC_SHARDS) errors.push(`too many docs shards: ${docsList.length}`);

  // Load and validate docs.
  const docsById = new Map();
  let docsTotalBytes = 0;
  for (const relPath of docsList) {
    if (!fileTexts.has(relPath)) continue;
    docsTotalBytes += fileBytesByPath.get(relPath) ?? 0;
    let body;
    try {
      body = JSON.parse(fileTexts.get(relPath));
    } catch {
      errors.push(`${relPath}: invalid JSON`);
      continue;
    }
    if (!body || !Array.isArray(body.docs)) {
      errors.push(`${relPath}: missing docs array`);
      continue;
    }
    scanForbidden(body, relPath, errors);
    let previous = null;
    for (const doc of body.docs) {
      if (!doc || typeof doc !== "object") {
        errors.push(`${relPath}: doc is not an object`);
        continue;
      }
      if (typeof doc.nodeId !== "string" || !NODE_ID_RE.test(doc.nodeId) || doc.nodeId.length > 640 || doc.nodeId.includes("://")) {
        errors.push(`${relPath}: invalid doc nodeId`);
        continue;
      }
      if (previous !== null && compareStrings(previous, doc.nodeId) >= 0) {
        errors.push(`${relPath}: docs not sorted by nodeId or duplicate ${doc.nodeId}`);
      }
      previous = doc.nodeId;
      if (docsById.has(doc.nodeId)) errors.push(`duplicate doc ${doc.nodeId}`);
      docsById.set(doc.nodeId, doc);
      if (!Array.isArray(doc.conceptIds) || doc.conceptIds.some((id) => typeof id !== "string")) {
        errors.push(`doc ${doc.nodeId}: conceptIds invalid`);
      }
      if (!Array.isArray(doc.neighbors) || doc.neighbors.length > 25) {
        errors.push(`doc ${doc.nodeId}: neighbors invalid or above 25`);
      }
      if (!Number.isInteger(doc.neighborCount) || doc.neighborCount < 0) {
        errors.push(`doc ${doc.nodeId}: neighborCount invalid`);
      }
      if (Array.isArray(doc.neighbors) && doc.neighborCount < doc.neighbors.length) {
        errors.push(`doc ${doc.nodeId}: neighborCount below returned neighbors`);
      }
      if (doc.origin !== "index" || doc.indexed !== true || doc.searchedLive !== false) {
        errors.push(`doc ${doc.nodeId}: origin/indexed flags invalid`);
      }
    }
  }
  if (docsTotalBytes > MAX_DOC_SHARDS * MAX_BYTES) {
    errors.push(`total docs bytes ${docsTotalBytes} exceed ${MAX_DOC_SHARDS * MAX_BYTES}`);
  }

  // Load and validate nodes.
  const nodesById = new Map();
  const nodeFileByNodeId = new Map();
  const listedNodePaths = Object.keys(fileRecords).filter((p) => p.startsWith("nodes/")).sort(compareStrings);
  for (const relPath of listedNodePaths) {
    if (!fileTexts.has(relPath)) continue;
    let body;
    try {
      body = JSON.parse(fileTexts.get(relPath));
    } catch {
      errors.push(`${relPath}: invalid JSON`);
      continue;
    }
    if (!body || !Array.isArray(body.nodes)) {
      errors.push(`${relPath}: missing nodes array`);
      continue;
    }
    scanForbidden(body, relPath, errors);
    let previous = null;
    for (const node of body.nodes) {
      if (!node || typeof node !== "object") {
        errors.push(`${relPath}: node is not an object`);
        continue;
      }
      if (typeof node.nodeId !== "string" || !NODE_ID_RE.test(node.nodeId) || node.nodeId.length > 640 || node.nodeId.includes("://")) {
        errors.push(`${relPath}: invalid nodeId`);
        continue;
      }
      if (previous !== null && compareStrings(previous, node.nodeId) >= 0) {
        errors.push(`${relPath}: nodes not sorted by nodeId or duplicate ${node.nodeId}`);
      }
      previous = node.nodeId;
      if (nodesById.has(node.nodeId)) errors.push(`duplicate node ${node.nodeId}`);
      nodesById.set(node.nodeId, node);
      nodeFileByNodeId.set(node.nodeId, relPath);
      validateNode(node, relPath, errors);
    }
  }

  if (nodesById.size !== nodeManifest.nodeCount) {
    errors.push(`nodeCount ${nodeManifest.nodeCount} does not match ${nodesById.size} nodes`);
  }
  if (docsById.size !== nodesById.size) {
    errors.push(`doc count ${docsById.size} does not match node count ${nodesById.size}`);
  }
  for (const [nodeId, node] of nodesById) {
    if (!docsById.has(nodeId)) {
      errors.push(`missing docs entry for node ${nodeId}`);
      continue;
    }
    if (stableStringify(node.doc) !== stableStringify(docsById.get(nodeId))) {
      errors.push(`node.doc does not match docs shard entry for ${nodeId}`);
    }
  }

  // Load and validate edges; identical duplicates across edge shards are OK.
  const edgesById = new Map();
  const edgeTextById = new Map();
  const listedEdgePaths = Object.keys(fileRecords).filter((p) => p.startsWith("edges/")).sort(compareStrings);
  for (const relPath of listedEdgePaths) {
    if (!fileTexts.has(relPath)) continue;
    let body;
    try {
      body = JSON.parse(fileTexts.get(relPath));
    } catch {
      errors.push(`${relPath}: invalid JSON`);
      continue;
    }
    if (!body || !Array.isArray(body.edges)) {
      errors.push(`${relPath}: missing edges array`);
      continue;
    }
    scanForbidden(body, relPath, errors);
    let previous = null;
    for (const edge of body.edges) {
      if (!edge || typeof edge !== "object") {
        errors.push(`${relPath}: edge is not an object`);
        continue;
      }
      if (typeof edge.edgeId !== "string" || !EDGE_ID_RE.test(edge.edgeId)) {
        errors.push(`${relPath}: invalid edgeId`);
        continue;
      }
      if (previous !== null && compareStrings(previous, edge.edgeId) >= 0) {
        errors.push(`${relPath}: edges not sorted by edgeId or duplicate ${edge.edgeId}`);
      }
      previous = edge.edgeId;
      const existingText = edgeTextById.get(edge.edgeId);
      const text = stableStringify(edge);
      if (existingText !== undefined) {
        if (existingText !== text) errors.push(`edge ${edge.edgeId}: divergent duplicate copies`);
        continue;
      }
      edgeTextById.set(edge.edgeId, text);
      edgesById.set(edge.edgeId, edge);
      validateEdge(edge, snapshotId, nodesById, errors);
    }
  }
  if (edgesById.size !== nodeManifest.edgeCount) {
    errors.push(`edgeCount ${nodeManifest.edgeCount} does not match ${edgesById.size} edges`);
  }

  // Mapping <-> edge bijection and counts.
  let mappingCount = 0;
  const mapEdgesByMappingId = new Map();
  for (const edge of edgesById.values()) {
    if (edge.type !== "maps_to" || typeof edge.mappingId !== "string") continue;
    if (mapEdgesByMappingId.has(edge.mappingId)) {
      errors.push(`duplicate maps_to edge for mappingId ${edge.mappingId}`);
    }
    mapEdgesByMappingId.set(edge.mappingId, edge);
  }
  for (const node of nodesById.values()) {
    if (node.kind === "concept") {
      if (node.mappings !== null) errors.push(`concept ${node.nodeId}: mappings must be null`);
      continue;
    }
    if (!node.mappings || typeof node.mappings !== "object") continue;
    const seenMappingIds = new Set();
    for (const type of TYPES) {
      const entries = node.mappings.byType?.[type];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        mappingCount += 1;
        if (typeof entry.mappingId !== "string") {
          errors.push(`node ${node.nodeId}: mapping missing mappingId`);
          continue;
        }
        if (seenMappingIds.has(entry.mappingId)) {
          errors.push(`node ${node.nodeId}: duplicate mappingId ${entry.mappingId}`);
        }
        seenMappingIds.add(entry.mappingId);
        const resolved = entry.relation === "same" || entry.relation === "related";
        if (resolved) {
          const edge = mapEdgesByMappingId.get(entry.mappingId);
          if (!edge) {
            errors.push(`node ${node.nodeId}: resolved mapping ${entry.mappingId} has no maps_to edge`);
          } else {
            if (edge.from.nodeId !== node.nodeId) errors.push(`mapping ${entry.mappingId}: edge from mismatch`);
            if (!entry.concept || edge.to.nodeId !== entry.concept.nodeId) errors.push(`mapping ${entry.mappingId}: concept target mismatch`);
            if (edge.to.nodeId && !nodesById.has(edge.to.nodeId)) errors.push(`mapping ${entry.mappingId}: concept node missing`);
            if (edge.relation !== entry.relation || edge.conceptType !== entry.conceptType) errors.push(`mapping ${entry.mappingId}: relation/type mismatch`);
            if (stableStringify(edge.evidence) !== stableStringify(entry.evidence)) errors.push(`mapping ${entry.mappingId}: evidence mismatch`);
            if (stableStringify(edge.binding) !== stableStringify(entry.binding)) errors.push(`mapping ${entry.mappingId}: binding mismatch`);
          }
        } else if (entry.concept !== null || entry.evidence !== null) {
          errors.push(`mapping ${entry.mappingId}: unresolved/not-applicable must have null concept/evidence`);
        }
      }
    }
  }
  if (mappingCount !== nodeManifest.mappingCount) {
    errors.push(`mappingCount ${nodeManifest.mappingCount} does not match ${mappingCount} mapping entries`);
  }
  for (const [mappingId, edge] of mapEdgesByMappingId) {
    const node = nodesById.get(edge.from?.nodeId);
    if (!node || node.kind === "concept" || !node.mappings) {
      errors.push(`maps_to edge ${edge.edgeId} has invalid source node`);
      continue;
    }
    let found = null;
    for (const type of TYPES) {
      for (const entry of node.mappings.byType?.[type] ?? []) {
        if (entry.mappingId === mappingId) found = entry;
      }
    }
    if (!found) errors.push(`maps_to edge ${edge.edgeId} has no matching mapping entry`);
  }

  // Directory and exact graph adjacency both ways.
  const directory = nodeManifest.directory;
  if (!directory || typeof directory !== "object" || Array.isArray(directory)) {
    errors.push("node-manifest.directory must be an object");
  } else {
    if (Object.keys(directory).length !== nodesById.size) {
      errors.push(`directory entries ${Object.keys(directory).length} do not match node count ${nodesById.size}`);
    }
    const incidentEdges = new Map();
    for (const edge of edgesById.values()) {
      for (const nodeId of [edge.from.nodeId, edge.to.nodeId]) {
        let set = incidentEdges.get(nodeId);
        if (!set) {
          set = new Set();
          incidentEdges.set(nodeId, set);
        }
        set.add(edge.edgeId);
      }
    }
    for (const nodeId of nodesById.keys()) {
      const entry = directory[nodeId];
      if (!entry || typeof entry !== "object") {
        errors.push(`directory missing node ${nodeId}`);
        continue;
      }
      if (entry.node !== nodeFileByNodeId.get(nodeId)) {
        errors.push(`directory ${nodeId}: node file mismatch`);
      }
      if (!Array.isArray(entry.edges)) {
        errors.push(`directory ${nodeId}: edges must be an array`);
        continue;
      }
      if (stableStringify(entry.edges) !== stableStringify([...new Set(entry.edges)].sort(compareStrings))) {
        errors.push(`directory ${nodeId}: edges list not sorted unique`);
      }
      const observed = new Set();
      for (const edgePath of entry.edges) {
        const text = fileTexts.get(edgePath);
        if (text === undefined) {
          errors.push(`directory ${nodeId}: missing edge file ${edgePath}`);
          continue;
        }
        const body = JSON.parse(text);
        for (const edge of body.edges ?? []) {
          if (edge.from?.nodeId === nodeId || edge.to?.nodeId === nodeId) observed.add(edge.edgeId);
        }
      }
      const expected = incidentEdges.get(nodeId) ?? new Set();
      if (observed.size !== expected.size) {
        errors.push(`directory ${nodeId}: incident edge count ${observed.size} != expected ${expected.size}`);
      }
      for (const edgeId of expected) {
        if (!observed.has(edgeId)) errors.push(`directory ${nodeId}: missing incident edge ${edgeId}`);
      }
      for (const edgeId of observed) {
        if (!expected.has(edgeId)) errors.push(`directory ${nodeId}: unexpected incident edge ${edgeId}`);
      }

      // Docs neighbors and neighborCount match graph incidence.
      const doc = docsById.get(nodeId);
      if (doc) {
        if (doc.neighborCount !== expected.size) {
          errors.push(`doc ${nodeId}: neighborCount ${doc.neighborCount} != incident ${expected.size}`);
        }
        const sortedExpected = [...expected]
          .map((edgeId) => edgesById.get(edgeId))
          .filter(Boolean)
          .sort(
            (a, b) =>
              (TYPE_RANK[a.type] ?? 9) - (TYPE_RANK[b.type] ?? 9) ||
              compareStrings(otherNode(a, nodeId), otherNode(b, nodeId)) ||
              compareStrings(a.edgeId, b.edgeId),
          )
          .slice(0, doc.neighbors?.length ?? 0);
        if (doc.neighbors?.length > 25) errors.push(`doc ${nodeId}: too many neighbors`);
        const seenNeighborIds = new Set();
        for (let i = 0; i < (doc.neighbors?.length ?? 0); i += 1) {
          const neighbor = doc.neighbors[i];
          const edge = edgesById.get(neighbor?.edgeId);
          if (!edge) {
            errors.push(`doc ${nodeId}: neighbor references missing edge ${neighbor?.edgeId}`);
            continue;
          }
          if (seenNeighborIds.has(neighbor.edgeId)) errors.push(`doc ${nodeId}: duplicate neighbor ${neighbor.edgeId}`);
          seenNeighborIds.add(neighbor.edgeId);
          if (edge.from.nodeId !== nodeId && edge.to.nodeId !== nodeId) {
            errors.push(`doc ${nodeId}: neighbor edge ${neighbor.edgeId} not incident`);
          }
          if (neighbor.type !== edge.type || neighbor.relation !== (edge.relation ?? null)) {
            errors.push(`doc ${nodeId}: neighbor type/relation mismatch ${neighbor.edgeId}`);
          }
          if (neighbor.from?.nodeId !== edge.from.nodeId || neighbor.to?.nodeId !== edge.to.nodeId) {
            errors.push(`doc ${nodeId}: neighbor endpoints mismatch ${neighbor.edgeId}`);
          }
          if (edge.type === "maps_to") {
            const expectedQuote = edge.evidence?.quote ?? "";
            const actualQuote = neighbor.evidence?.quote ?? "";
            if (typeof actualQuote !== "string" || !expectedQuote.startsWith(actualQuote)) {
              errors.push(`doc ${nodeId}: neighbor quote mismatch ${neighbor.edgeId}`);
            }
          } else if (neighbor.evidence && Object.prototype.hasOwnProperty.call(neighbor.evidence, "quote")) {
            errors.push(`doc ${nodeId}: non-maps neighbor must omit quote ${neighbor.edgeId}`);
          }
          if (sortedExpected[i] && sortedExpected[i].edgeId !== neighbor.edgeId) {
            errors.push(`doc ${nodeId}: neighbor ordering mismatch at ${i}`);
          }
        }
      }
    }
    for (const nodeId of Object.keys(directory)) {
      if (!nodesById.has(nodeId)) errors.push(`directory contains unknown node ${nodeId}`);
    }
  }

  if (errors.length) {
    const error = new Error(`Node snapshot check failed with ${errors.length} error(s): ${errors.slice(0, 20).join("; ")}`);
    error.errors = errors;
    throw error;
  }

  return {
    ok: true,
    snapshotId,
    snapshotDir,
    nodeCount: nodesById.size,
    edgeCount: edgesById.size,
    mappingCount,
    docsShards: docsList.length,
    docsBytes: docsTotalBytes,
    nodeManifestBytes: nodeManifestBuf.length,
    files: Object.keys(fileRecords).length,
    warnings,
  };
}

function otherNode(edge, nodeId) {
  if (edge.from.nodeId === edge.to.nodeId) return nodeId;
  return edge.from.nodeId === nodeId ? edge.to.nodeId : edge.from.nodeId;
}

function validateNode(node, where, errors) {
  const prefix = node.nodeId.split(":")[0];
  if (prefix !== node.kind) errors.push(`${where}: ${node.nodeId} kind/prefix mismatch`);
  if (typeof node.label !== "string") errors.push(`${where}: ${node.nodeId} label must be string`);
  if (!(node.labelLang === null || typeof node.labelLang === "string")) errors.push(`${where}: ${node.nodeId} labelLang invalid`);
  if (node.origin !== "index" || node.indexed !== true || node.searchedLive !== false) {
    errors.push(`${where}: ${node.nodeId} origin/indexed flags invalid`);
  }
  if (!(node.source === null || typeof node.source === "string")) errors.push(`${where}: ${node.nodeId} source invalid`);
  if (!node.attributes || typeof node.attributes !== "object" || Array.isArray(node.attributes)) {
    errors.push(`${where}: ${node.nodeId} attributes missing`);
  }
  if (!node.provenance || typeof node.provenance !== "object") errors.push(`${where}: ${node.nodeId} provenance missing`);
  else if (node.provenance.basis !== "declared") errors.push(`${where}: ${node.nodeId} provenance.basis must be declared`);
  if (node.kind === "dataset") {
    if (!node.attributes?.record || typeof node.attributes.record !== "object") errors.push(`${where}: ${node.nodeId} attrs.record missing`);
    else if (Object.prototype.hasOwnProperty.call(node.attributes.record, "distributions")) errors.push(`${where}: ${node.nodeId} attrs.record must omit distributions`);
    if (node.attributes?.recordKey !== node.attributes?.record?.key) errors.push(`${where}: ${node.nodeId} recordKey mismatch`);
  } else if (node.kind === "distribution") {
    if (!node.attributes?.distribution || typeof node.attributes.distribution !== "object") errors.push(`${where}: ${node.nodeId} attrs.distribution missing`);
    else if (typeof node.attributes.distribution.recordKey !== "string") errors.push(`${where}: ${node.nodeId} distribution missing recordKey`);
    if (node.attributes?.recordKey !== node.attributes?.distribution?.recordKey) errors.push(`${where}: ${node.nodeId} recordKey mismatch`);
  } else if (node.kind === "field") {
    if (node.attributes?.declared !== true || typeof node.attributes.name !== "string" || !Number.isInteger(node.attributes.columnOrdinal)) {
      errors.push(`${where}: ${node.nodeId} field attributes invalid`);
    }
  } else if (node.kind === "concept") {
    if (typeof node.attributes?.conceptId !== "string" || !Array.isArray(node.attributes.prefLabels)) {
      errors.push(`${where}: ${node.nodeId} concept attributes invalid`);
    }
  }
  if (node.kind === "concept") return;
  if (!node.mappings || typeof node.mappings !== "object") {
    errors.push(`${where}: ${node.nodeId} mappings missing`);
    return;
  }
  const byType = node.mappings.byType;
  if (!byType || typeof byType !== "object") {
    errors.push(`${where}: ${node.nodeId} mappings.byType missing`);
    return;
  }
  const counts = { same: 0, related: 0, unresolved: 0, notApplicable: 0 };
  for (const type of TYPES) {
    const entries = byType[type];
    if (!Array.isArray(entries) || !entries.length) {
      errors.push(`${where}: ${node.nodeId} mappings.${type} missing/empty`);
      continue;
    }
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") {
        errors.push(`${where}: ${node.nodeId} mapping entry invalid`);
        continue;
      }
      if (entry.conceptType !== type) errors.push(`${where}: ${node.nodeId} mapping conceptType mismatch`);
      if (!["same", "related", "unresolved", "not-applicable"].includes(entry.relation)) {
        errors.push(`${where}: ${node.nodeId} mapping relation invalid`);
      }
      if (entry.relation === "same") counts.same += 1;
      else if (entry.relation === "related") counts.related += 1;
      else if (entry.relation === "not-applicable") counts.notApplicable += 1;
      else counts.unresolved += 1;
      if (!entry.confidenceRule || typeof entry.confidenceRule !== "string") {
        errors.push(`${where}: ${node.nodeId} mapping confidenceRule missing`);
      }
      if (!entry.provenance || entry.provenance.basis !== "declared") {
        errors.push(`${where}: ${node.nodeId} mapping provenance invalid`);
      }
      if (!entry.binding || typeof entry.binding !== "object") {
        errors.push(`${where}: ${node.nodeId} mapping binding missing`);
      } else {
        for (const key of [
          "source", "datasetNodeId", "distributionNodeId", "fieldNodeId", "fieldPath",
          "unit", "scope", "transformation", "validationStatus",
        ]) {
          if (!Object.prototype.hasOwnProperty.call(entry.binding, key)) {
            errors.push(`${where}: ${node.nodeId} mapping binding missing ${key}`);
          }
        }
      }
      if (entry.relation === "same" || entry.relation === "related") {
        if (!entry.concept || typeof entry.concept.conceptId !== "string" || entry.concept.nodeId !== `concept:${entry.concept.conceptId}`) {
          errors.push(`${where}: ${node.nodeId} resolved mapping concept invalid`);
        }
        if (!entry.evidence || typeof entry.evidence.quote !== "string" || !entry.evidence.quote ||
            typeof entry.evidence.sourcePath !== "string" || !entry.evidence.sourcePath) {
          errors.push(`${where}: ${node.nodeId} resolved mapping evidence invalid`);
        }
      } else if (entry.concept !== null || entry.evidence !== null) {
        errors.push(`${where}: ${node.nodeId} unresolved mapping concept/evidence must be null`);
      }
    }
  }
  if (node.mappings.counts) {
    for (const [key, value] of Object.entries(counts)) {
      if (node.mappings.counts[key] !== value) {
        errors.push(`${where}: ${node.nodeId} mapping counts.${key} mismatch`);
      }
    }
  } else {
    errors.push(`${where}: ${node.nodeId} mapping counts missing`);
  }
}

function validateEdge(edge, snapshotId, nodesById, errors) {
  const where = edge.edgeId;
  if (!EDGE_TYPES.has(edge.type)) errors.push(`edge ${where}: type invalid`);
  const fromNode = edge.from?.nodeId ? nodesById.get(edge.from.nodeId) : null;
  const toNode = edge.to?.nodeId ? nodesById.get(edge.to.nodeId) : null;
  if (!fromNode) errors.push(`edge ${where}: dangling from ${edge.from?.nodeId}`);
  if (!toNode) errors.push(`edge ${where}: dangling to ${edge.to?.nodeId}`);
  if (fromNode && (edge.from.kind !== fromNode.kind || edge.from.label !== fromNode.label)) {
    errors.push(`edge ${where}: from stub mismatch`);
  }
  if (toNode && (edge.to.kind !== toNode.kind || edge.to.label !== toNode.label)) {
    errors.push(`edge ${where}: to stub mismatch`);
  }
  if (edge.status !== "resolved") errors.push(`edge ${where}: status must be resolved`);
  if (edge.origin !== "index") errors.push(`edge ${where}: origin must be index`);
  const prov = edge.provenance;
  if (!prov || typeof prov !== "object" || !["declared", "observed"].includes(prov.basis)) {
    errors.push(`edge ${where}: provenance invalid`);
    return;
  }
  if (edge.type === "maps_to") {
    if (edge.relation !== "same" && edge.relation !== "related") errors.push(`edge ${where}: maps_to relation invalid`);
    if (!TYPES.includes(edge.conceptType)) errors.push(`edge ${where}: maps_to conceptType invalid`);
    if (typeof edge.mappingId !== "string" || !edge.mappingId) errors.push(`edge ${where}: maps_to mappingId missing`);
    if (!edge.binding || typeof edge.binding !== "object") errors.push(`edge ${where}: maps_to binding missing`);
    if (!edge.evidence || typeof edge.evidence.quote !== "string" || !edge.evidence.quote) {
      errors.push(`edge ${where}: maps_to evidence quote missing`);
    }
  }
  const recomputed = canonicalEdgeId(
    snapshotId,
    edge.from?.nodeId,
    edge.to?.nodeId,
    edge.type,
    edge.relation ?? null,
    edge.conceptType ?? null,
    prov.basis,
    prov.source ?? null,
    prov.sourcePath ?? null,
    edge.evidence?.quote ?? null,
  );
  if (recomputed !== edge.edgeId) errors.push(`edge ${where}: deterministic edgeId mismatch (${recomputed})`);
}

function scanForbidden(value, trail, errors, seen = new WeakSet()) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForbidden(item, `${trail}[${index}]`, errors, seen));
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) errors.push(`forbidden field "${key}" at ${trail}.${key}`);
    scanForbidden(child, `${trail}.${key}`, errors, seen);
  }
}

function scanForbiddenRawText(text, where, errors) {
  for (const key of FORBIDDEN_KEYS) {
    if (key === "data") continue; // avoid false positives inside words like metadata
    if (text.includes(`"${key}"`)) errors.push(`${where}: forbidden key literal "${key}"`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "Usage: node scripts/build-nodes.mjs [--out public/index/v1] [--ontology data/ontology.json]\n" +
      "       node scripts/build-nodes.mjs --check [--out public/index/v1] [--ontology data/ontology.json]\n",
    );
    return;
  }
  if (opts.check) {
    const result = await checkNodeSnapshot({
      outDir: opts.outDir,
      manifestPath: opts.manifestPath,
      ontologyPath: opts.ontologyPath,
    });
    process.stdout.write(
      `OK: snapshot ${result.snapshotId}: ${result.nodeCount} nodes, ${result.edgeCount} edges, ` +
      `${result.mappingCount} mappings, ${result.docsShards} docs shard(s) ${result.docsBytes} bytes, ` +
      `node-manifest ${result.nodeManifestBytes} bytes, ${result.files} file(s)\n`,
    );
    for (const warning of result.warnings) process.stdout.write(`warning: ${warning}\n`);
    return;
  }
  const result = await buildNodeSnapshot({
    outDir: opts.outDir,
    manifestPath: opts.manifestPath,
    ontologyPath: opts.ontologyPath,
  });
  process.stdout.write(
    `${result.status}: snapshot ${result.snapshotId} at ${result.snapshotDir}\n` +
    `nodes=${result.nodeCount} (concept=${result.counts.concept} dataset=${result.counts.dataset} ` +
    `distribution=${result.counts.distribution} field=${result.counts.field}) edges=${result.edgeCount} ` +
    `mappings=${result.mappingCount}\n` +
    `docs=${result.docsShards} shard(s)/${result.docsBytes} bytes limits=${JSON.stringify(result.docsLimits)} ` +
    `nodesShards=${result.nodesShards} edgeShards=${result.edgeShards} nodeManifest=${result.nodeManifestBytes} bytes\n`,
  );
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  main().catch((error) => {
    process.stderr.write(`build-nodes error: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
