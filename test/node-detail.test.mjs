import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Problem } from "../src/lib.js";
import { createSnapshotStore, clearSnapshotCache } from "../src/nodes/snapshot.js";
import { getNode } from "../src/nodes/detail.js";
import { createIndexStore, clearIndexCache } from "../src/questions/index-store.js";
import { validateGetNodeResponse } from "../src/nodes/schema.js";
import { LIMITS } from "../src/questions/limits.js";

const SEVEN_TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];
const ORIGIN = "https://worker.open-data.test";
const T0 = "2026-12-29T00:00:00Z";
const T0_MS = Date.parse(T0);

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function jsonText(value) {
  return JSON.stringify(value);
}

function unresolved(type, reason = "no-sufficient-evidence") {
  return {
    conceptType: type,
    relation: "unresolved",
    conceptId: null,
    evidence: null,
    confidenceRule: "no-lexicon-evidence-v1",
    reason,
  };
}

function mappingSet(overrides = {}) {
  const out = {};
  for (const type of SEVEN_TYPES) {
    out[type] = overrides[type] || [unresolved(type)];
  }
  return out;
}

function fakeAssets(origin, files) {
  const requests = [];
  return {
    requests,
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        requests.push(request.url);
        if (!request.url.startsWith(`${origin}/`)) {
          throw new Error(`non-absolute or wrong-origin asset request: ${request.url}`);
        }
        const text = files.get(url.pathname);
        if (text === undefined) return new Response("not found", { status: 404 });
        return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  };
}

function fakeCache(failPut = false) {
  const entries = new Map();
  return {
    entries,
    async match(request) {
      const key = typeof request === "string" ? request : request.url;
      const hit = entries.get(key);
      if (!hit) return undefined;
      return new Response(hit.text, { status: 200, headers: { "content-type": "application/json" } });
    },
    async put(request, response) {
      if (failPut) throw new Error("cache write failed");
      const key = typeof request === "string" ? request : request.url;
      entries.set(key, { text: await response.text() });
    },
    async delete(request) {
      const key = typeof request === "string" ? request : request.url;
      entries.delete(key);
    },
  };
}

function edgeIdFor(parts) {
  return `e_${sha256Hex(JSON.stringify(parts)).slice(0, 16)}`;
}

function makeEdge(parts, overrides = {}) {
  const { edgeId: _ignored, ...rest } = parts;
  return {
    edgeId: edgeIdFor(parts),
    ...rest,
    provenance: parts.provenance || {
      basis: "declared",
      source: "open.canada.ca",
      sourcePath: parts.sourcePath || "description",
    },
    ...overrides,
  };
}

function buildSnapshotFixture(options = {}) {
  const origin = options.origin || ORIGIN;
  const snapshotOrigin = options.mutateManifest ? { generatedAt: "2026-12-30T00:00:00Z" } : {};
  const conceptId = "concept:measure:name-count";
  const conceptStub = { nodeId: conceptId, kind: "concept", label: "name count" };
  const datasetId = "dataset:open.canada.ca:rec1";
  const datasetStub = { nodeId: datasetId, kind: "dataset", label: "Nova Scotia baby names" };
  const distKey = "socrata:emf1";
  const distId = `distribution:${distKey}`;
  const distStub = { nodeId: distId, kind: "distribution", label: "Nova Scotia baby names CSV" };

  const datasetRecord = {
    key: "open.canada.ca:rec1",
    source: "open.canada.ca",
    publisherId: "rec1",
    language: "en",
    title: "Nova Scotia baby names",
    description: "Baby names by year and sex",
    publisher: "Nova Scotia",
    landing: "https://open.canada.ca/data/en/dataset/rec1",
    keywords: ["baby", "names"],
    themes: ["society"],
    modified: "2025-01-01",
    harvestedAt: T0,
    licenceClaim: { status: "confirmed-open", normalizedId: "ns-oglns", commercial: true, shareAlike: false },
    provenance: [{ source: "open.canada.ca", rawSourcePath: "rec1", harvestedAt: T0 }],
  };
  const columns = [
    { name: "year", type: "integer" },
    { name: "sex", type: "string" },
    { name: "first_name", type: "string" },
    { name: "count", type: "integer" },
  ];
  const distributionRecord = {
    key: distKey,
    recordKey: "open.canada.ca:rec1",
    language: "en",
    title: "Nova Scotia baby names CSV",
    description: "Baby names by year and sex",
    format: "CSV",
    mediaType: "text/csv",
    url: "https://data.novascotia.ca/api/views/emf1/rows.csv",
    accessUrl: null,
    modified: "2025-06-30",
    licenceClaim: {
      status: "confirmed-open",
      normalizedId: "ns-oglns",
      url: "https://support.novascotia.ca/services/open-data-portal-licence",
      commercial: true,
      shareAlike: false,
      evidenceUrl: "https://support.novascotia.ca/services/open-data-portal-licence",
    },
    columns,
    tabularHint: "tabular",
  };

  const distMappingEntry = {
    conceptType: "measure",
    relation: "same",
    concept: { nodeId: conceptId, conceptId: "measure:name-count", label: "name count" },
    evidence: {
      quote: "given name",
      quoteLanguage: "en",
      sourcePath: "description",
      retrievedAt: T0,
    },
    confidenceRule: "lexicon-exact-v1",
    provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "description" },
    mappingId: "m_dist_name_count",
    binding: {
      source: "open.canada.ca",
      datasetNodeId: datasetId,
      distributionNodeId: distId,
      fieldNodeId: null,
      fieldPath: null,
      unit: null,
      scope: null,
      transformation: null,
      validationStatus: null,
    },
  };

  const nodes = [];
  const docs = [];
  const edges = [];
  const directory = {};

  const addNode = (node, edgePaths = ["edges/000.json"], doc = null) => {
    nodes.push(node);
    docs.push(
      doc || {
        nodeId: node.nodeId,
        kind: node.kind,
        label: node.label,
        labelLang: node.labelLang ?? null,
        text: `${node.label} ${(node.attributes && node.attributes.description) || ""}`.trim(),
        conceptIds: [],
        source: node.source ?? null,
        origin: "index",
        indexed: true,
        searchedLive: false,
        neighbors: [],
        neighborCount: 0,
      }
    );
    directory[node.nodeId] = { node: "nodes/000.json", edges: edgePaths };
  };

  addNode(
    {
      nodeId: conceptId,
      kind: "concept",
      label: "name count",
      labelLang: "en",
      origin: "index",
      source: "ontology",
      indexed: true,
      searchedLive: false,
      attributes: {
        conceptId: "measure:name-count",
        conceptType: "measure",
        prefLabels: [{ language: "en", value: "name count" }],
        altLabels: [],
        externalMatches: [],
        ontologyVersion: "1.0.0",
      },
      provenance: { basis: "declared", source: "ontology", sourcePath: "concepts[0]" },
      mappings: null,
    },
    ["edges/000.json", "edges/001.json"],
    {
      nodeId: conceptId,
      kind: "concept",
      label: "name count",
      labelLang: "en",
      text: "name count baby names",
      conceptIds: ["measure:name-count"],
      source: "ontology",
      origin: "index",
      indexed: true,
      searchedLive: false,
      neighbors: [],
      neighborCount: 0,
    }
  );

  const conceptBId = "concept:measure:unemployment-rate";
  const conceptCId = "concept:measure:quasi-jobless-households";
  for (const [id, label] of [
    [conceptBId, "unemployment rate"],
    [conceptCId, "quasi jobless households"],
  ]) {
    addNode(
      {
        nodeId: id,
        kind: "concept",
        label,
        labelLang: "en",
        origin: "index",
        source: "ontology",
        indexed: true,
        searchedLive: false,
        attributes: { conceptId: id.slice("concept:".length), conceptType: "measure", prefLabels: [{ language: "en", value: label }], altLabels: [], externalMatches: [], ontologyVersion: "1.0.0" },
        provenance: { basis: "declared", source: "ontology", sourcePath: "concepts[1]" },
        mappings: null,
      },
      ["edges/000.json"]
    );
  }

  const conceptBStub = { nodeId: conceptBId, kind: "concept", label: "unemployment rate" };
  const conceptCStub = { nodeId: conceptCId, kind: "concept", label: "quasi jobless households" };
  edges.push(
    makeEdge(
      { type: "broader", from: conceptBStub, to: conceptCStub, provenance: { basis: "declared", source: "ontology", sourcePath: "concepts.related" } }
    ),
    makeEdge(
      { type: "broader", from: conceptCStub, to: conceptBStub, provenance: { basis: "declared", source: "ontology", sourcePath: "concepts.related" } }
    ),
    makeEdge(
      { type: "related", from: conceptBStub, to: conceptCStub, relation: "related", provenance: { basis: "declared", source: "ontology", sourcePath: "concepts.related" } }
    )
  );

  addNode({
    nodeId: datasetId,
    kind: "dataset",
    label: "Nova Scotia baby names",
    labelLang: "en",
    origin: "index",
    source: "open.canada.ca",
    indexed: true,
    searchedLive: false,
    attributes: { recordKey: "open.canada.ca:rec1", record: datasetRecord },
    provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "records[0]", harvestedAt: T0 },
    mappings: (() => {
      const set = mappingSet();
      const measure = {
        conceptType: "measure",
        relation: "same",
        concept: { nodeId: conceptId, conceptId: "measure:name-count", label: "name count" },
        evidence: { quote: "Baby names", quoteLanguage: "en", sourcePath: "title", retrievedAt: T0 },
        confidenceRule: "lexicon-exact-v1",
        provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "title" },
      };
      set.measure = [measure];
      return { byType: set, counts: { same: 1, related: 0, unresolved: 6, notApplicable: 0 } };
    })(),
  });

  addNode({
    nodeId: distId,
    kind: "distribution",
    label: "Nova Scotia baby names CSV",
    labelLang: "en",
    origin: "index",
    source: "open.canada.ca",
    indexed: true,
    searchedLive: false,
    attributes: {
      distributionKey: distKey,
      recordKey: "open.canada.ca:rec1",
      distribution: distributionRecord,
    },
    provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "records[0].distributions[0]", harvestedAt: T0 },
    mappings: (() => {
      const set = mappingSet();
      set.measure = [distMappingEntry];
      return { byType: set, counts: { same: 1, related: 0, unresolved: 6, notApplicable: 0 } };
    })(),
  });

  // Structural edges: both directions materialized, plus a dangling edge and a cycle/self loop on dataset.
  edges.push(
    makeEdge({
      type: "maps_to",
      from: datasetStub,
      to: conceptStub,
      relation: "same",
      conceptType: "measure",
      evidence: { quote: "Baby names", quoteLanguage: "en", sourcePath: "title", retrievedAt: T0 },
      provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "title" },
    }),
    makeEdge({
      type: "maps_to",
      from: distStub,
      to: conceptStub,
      relation: "same",
      conceptType: "measure",
      mappingId: "m_dist_name_count",
      binding: distMappingEntry.binding,
      evidence: distMappingEntry.evidence,
      provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "description" },
    }),
    makeEdge({ type: "has_distribution", from: datasetStub, to: distStub }),
    makeEdge({ type: "in_dataset", from: distStub, to: datasetStub }),
    makeEdge({
      type: "duplicate_of",
      from: datasetStub,
      to: datasetStub,
      provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "duplicateGroup" },
    }),
    makeEdge({
      type: "has_distribution",
      from: datasetStub,
      to: { nodeId: "distribution:missing:one", kind: "distribution", label: "Missing distribution" },
      provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "records[0].distributions[9]" },
    })
  );

  const fieldIds = [];
  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index];
    const fieldKey = `f${sha256Hex(`${distKey}\u0000${index}\u0000${column.name}`).slice(0, 24)}`;
    const fieldId = `field:${distKey}#${fieldKey}`;
    fieldIds.push(fieldId);
    const fieldMappings = mappingSet({ measure: [unresolved("measure", "no-field-level-evidence")] });
    if (column.name === "first_name") {
      fieldMappings.measure = [
        {
          conceptType: "measure",
          relation: "same",
          concept: { nodeId: conceptId, conceptId: "measure:name-count", label: "name count" },
          evidence: {
            quote: "first_name",
            quoteLanguage: "en",
            sourcePath: "columns[2].name",
            retrievedAt: T0,
          },
          confidenceRule: "lexicon-exact-v1",
          provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "columns[2].name" },
        },
      ];
      // Leave the other six types absent so detail must emit explicit no-field-level-evidence entries.
      delete fieldMappings.dimension;
      delete fieldMappings.unit;
      delete fieldMappings.geography;
      delete fieldMappings.period;
      delete fieldMappings.population;
      delete fieldMappings.rowMeaning;
    }
    addNode({
      nodeId: fieldId,
      kind: "field",
      label: column.name,
      labelLang: "en",
      origin: "index",
      source: "open.canada.ca",
      indexed: true,
      searchedLive: false,
      attributes: {
        fieldKey,
        distributionKey: distKey,
        columnOrdinal: index,
        name: column.name,
        declared: true,
        columnMetadata: column,
      },
      provenance: { basis: "declared", source: "open.canada.ca", sourcePath: `records[0].distributions[0].columns[${index}]`, harvestedAt: T0 },
      mappings: { byType: fieldMappings, counts: { same: column.name === "first_name" ? 1 : 0, related: 0, unresolved: 7, notApplicable: 0 } },
    });
    const fieldStub = { nodeId: fieldId, kind: "field", label: column.name };
    edges.push(
      makeEdge({ type: "has_field", from: distStub, to: fieldStub }),
      makeEdge({ type: "in_distribution", from: fieldStub, to: distStub })
    );
  }

  // High-degree concept: 230 inbound maps_to edges from existing distribution nodes.
  const highCount = 230;
  const highEdgeIds = [];
  for (let index = 0; index < highCount; index += 1) {
    const nodeId = `distribution:high:${String(index).padStart(3, "0")}`;
    const label = `High distribution ${index}`;
    const subject = {
      nodeId,
      kind: "distribution",
      label,
      labelLang: "en",
      origin: "index",
      source: "open.canada.ca",
      indexed: true,
      searchedLive: false,
      attributes: { distributionKey: `high:${index}`, recordKey: `open.canada.ca:high-${index}` },
      provenance: { basis: "declared", source: "open.canada.ca", sourcePath: `high[${index}]`, harvestedAt: T0 },
      mappings: null,
    };
    addNode(subject);
    const edge = makeEdge(
      {
        type: "maps_to",
        from: { nodeId, kind: "distribution", label },
        to: conceptStub,
        provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "description" },
      },
      {
        relation: "same",
        conceptType: "measure",
        evidence: { quote: "name count", quoteLanguage: "en", sourcePath: "description", retrievedAt: T0 },
      }
    );
    highEdgeIds.push(edge.edgeId);
    edges.push(edge);
  }

  const manifest = {
    schemaVersion: 1,
    indexVersion: "v1",
    fixture: true,
    generatedAt: "2026-12-28T00:00:00Z",
    ontology: { version: "1.0.0", sha256: "a".repeat(64) },
    sample: { targetPerPortal: 200, maxPerSource: 3000, seed: "fixture", strata: ["theme"] },
    totalRecords: 1,
    sources: [
      {
        source: "open.canada.ca",
        status: "partial",
        harvestedAt: "2026-12-27T00:00:00Z",
        stalenessDays: 7,
        target: 10,
        catalogTotal: 100,
        records: 1,
        sampled: 1,
        exhaustive: false,
        gaps: [{ code: "sample-shortfall", message: "fixture partial" }],
        failures: [],
        drops: [],
        duplicates: { groups: 0, recordsMerged: 0 },
        liveSearch: { available: true, bounded: true },
      },
    ],
    shards: [
      {
        shardId: "open-canada-0001",
        source: "open.canada.ca",
        recordCount: 1,
        records: 1,
        bytes: 100,
        sha256: "b".repeat(64),
        path: "shards/open-canada-0001.json",
      },
    ],
    lookup: {
      schemaVersion: 1,
      maxPostingsPerKey: 200,
      maxShardsPerQuery: 8,
      files: [],
    },
    nodeSnapshot: { schemaVersion: 1, nodeCount: nodes.length, edgeCount: edges.length, mappingCount: 10 },
    ...snapshotOrigin,
  };
  const manifestText = jsonText(manifest);
  const snapshotId = `idx-v1-${sha256Hex(manifestText).slice(0, 16)}`;

  const assetFiles = new Map();
  const fileMeta = {};
  const addSnapshotFile = (relPath, value) => {
    const text = jsonText(value);
    const bytes = Buffer.byteLength(text, "utf8");
    assetFiles.set(`/index/v1/snapshots/${snapshotId}/${relPath}`, text);
    fileMeta[relPath] = { sha256: sha256Hex(Buffer.from(text, "utf8")), bytes };
  };
  addSnapshotFile("docs/000.json", { docs });
  addSnapshotFile("nodes/000.json", { nodes });
  addSnapshotFile("edges/000.json", { edges });
  // Duplicate one edge in a second file to exercise incidence dedupe by edgeId.
  addSnapshotFile("edges/001.json", { edges: [edges.find((edge) => edge.edgeId === highEdgeIds[0])] });
  for (const node of nodes) {
    if (node.nodeId === conceptId) directory[node.nodeId].edges = ["edges/000.json", "edges/001.json"];
  }
  const nodeManifest = {
    snapshotId,
    schemaVersion: 1,
    indexVersion: "v1",
    generatedAt: manifest.generatedAt,
    ontologySha256: manifest.ontology.sha256,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    mappingCount: 10,
    coverage: { universalCoverage: false, snapshotEdgesComplete: true, metadataCaps: [], gaps: [], drops: [] },
    files: fileMeta,
    directory,
    docs: ["docs/000.json"],
  };
  assetFiles.set(
    `/index/v1/snapshots/${snapshotId}/node-manifest.json`,
    jsonText(nodeManifest)
  );
  assetFiles.set("/index/v1/manifest.json", manifestText);

  const assets = fakeAssets(origin, assetFiles);
  return {
    origin,
    snapshotId,
    baseHandle: `s1.${snapshotId}`,
    manifest,
    manifestText,
    assetFiles,
    nodeManifest,
    nodes,
    docs,
    edges,
    directory,
    env: { ASSETS: assets.ASSETS },
    requests: assets.requests,
    ids: { conceptId, datasetId, distId, fieldIds, highCount, datasetRecord, distributionRecord },
  };
}

function contextFor(fixture, cache, clockRef) {
  return {
    origin: fixture.origin,
    cache,
    now: () => clockRef.ms,
  };
}

function assertSnapshotExpired(error) {
  assert.ok(error instanceof Problem, "expected Problem");
  assert.equal(error.status, 409);
  assert.equal(error.code, "snapshot-expired");
  assert.deepEqual(error.extra.retrySearch, { tool: "search_nodes", reason: "snapshot-expired" });
  return true;
}

async function collectAllEdges(store, args) {
  const first = await getNode(args, store);
  const edges = [...first.relationships.edges];
  let cursor = first.relationships.page.nextCursor;
  let last = first;
  while (cursor) {
    last = await getNode({ ...args, cursor }, store);
    edges.push(...last.relationships.edges);
    cursor = last.relationships.page.nextCursor;
  }
  return { first, last, edges };
}

test("snapshot store loads through absolute ASSETS origin, strips doc, and preserves canonical attributes", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const cache = fakeCache();
  const clock = { ms: T0_MS };
  const store = createSnapshotStore(fixture.env, contextFor(fixture, cache, clock));
  const snapshot = await store.current();
  assert.equal(snapshot.handle, fixture.baseHandle);
  assert.equal(snapshot.snapshotId, fixture.snapshotId);
  assert.equal(snapshot.immutableIndexed, true);
  assert.equal(snapshot.overlay, null);
  assert.ok(fixture.requests.every((url) => url.startsWith(`${fixture.origin}/`)));
  assert.ok(fixture.requests.includes(`${fixture.origin}/index/v1/manifest.json`));

  const allDocs = await store.docs(snapshot);
  const docIds = new Set(allDocs.map((doc) => doc.nodeId));
  assert.ok(docIds.has(fixture.ids.conceptId));
  assert.equal(docIds.size, allDocs.length, "docs must be deduped by nodeId");

  const detail = await store.detail(snapshot, fixture.ids.distId);
  assert.ok(detail && detail.node);
  assert.equal(detail.node.doc, undefined);
  assert.equal(detail.node.attributes.distribution.key, "socrata:emf1");
  assert.equal(detail.node.attributes.recordKey, "open.canada.ca:rec1");
  assert.ok(detail.edges.length >= 10);
  assert.equal(new Set(detail.edges.map((edge) => edge.edgeId)).size, detail.edges.length);
});

test("get_node returns complete direct relationships, mappings, column bindings, and both directions", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const cache = fakeCache();
  const clock = { ms: T0_MS };
  const store = createSnapshotStore(fixture.env, contextFor(fixture, cache, clock));

  const distribution = await getNode(
    { nodeId: fixture.ids.distId, snapshot: fixture.baseHandle },
    store
  );
  validateGetNodeResponse(distribution, { nodeId: fixture.ids.distId, snapshot: fixture.baseHandle });

  assert.equal(distribution.node.kind, "distribution");
  assert.equal(distribution.node.origin, "index");
  assert.equal(distribution.node.indexed, true);
  assert.equal(distribution.node.searchedLive, false);
  assert.equal(distribution.node.attributes.distribution.columns.length, 4);
  assert.equal(distribution.node.attributes.distributionKey, "socrata:emf1");
  assert.equal(distribution.node.attributes.recordKey, "open.canada.ca:rec1");
  assert.equal(distribution.node.attributes.title, "Nova Scotia baby names CSV");
  assert.equal(distribution.node.attributes.format, "CSV");
  assert.equal(distribution.node.attributes.mediaType, "text/csv");
  assert.equal(distribution.node.attributes.columns.length, 4);
  assert.equal(distribution.node.attributes.licenceClaim.status, "confirmed-open");
  assert.equal(distribution.node.attributes.source, "open.canada.ca");
  assert.equal(Object.keys(distribution.node.mappings.byType).length, 7);
  const measureMapping = distribution.node.mappings.byType.measure[0];
  assert.equal(measureMapping.mappingId, "m_dist_name_count");
  assert.equal(measureMapping.concept.nodeId, fixture.ids.conceptId);
  for (const key of [
    "source",
    "datasetNodeId",
    "distributionNodeId",
    "fieldNodeId",
    "fieldPath",
    "unit",
    "scope",
    "transformation",
    "validationStatus",
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(measureMapping.binding, key), `binding missing ${key}`);
  }
  assert.equal(measureMapping.binding.datasetNodeId, fixture.ids.datasetId);
  assert.equal(measureMapping.binding.distributionNodeId, fixture.ids.distId);

  const edges = distribution.relationships.edges;
  const mapsTo = edges.find((edge) => edge.type === "maps_to");
  assert.ok(mapsTo);
  assert.equal(mapsTo.direction, "outbound");
  assert.equal(mapsTo.mappingId, measureMapping.mappingId);
  assert.deepEqual(mapsTo.binding, measureMapping.binding);
  assert.equal(mapsTo.from.nodeId, fixture.ids.distId);
  assert.equal(mapsTo.to.nodeId, fixture.ids.conceptId);

  assert.ok(edges.some((edge) => edge.type === "in_dataset" && edge.direction === "outbound"));
  assert.ok(edges.some((edge) => edge.type === "has_distribution" && edge.direction === "inbound"));
  assert.equal(edges.filter((edge) => edge.type === "has_field" && edge.direction === "outbound").length, 4);
  assert.equal(edges.filter((edge) => edge.type === "in_distribution" && edge.direction === "inbound").length, 4);
  assert.equal(distribution.relationships.counts.outbound + distribution.relationships.counts.inbound, distribution.relationships.counts.total);
  assert.equal(distribution.relationships.counts.total, edges.length);
  assert.equal(distribution.relationships.depth, 1);
  assert.equal(distribution.relationships.recursive, false);
  assert.equal(distribution.relationships.ordering, "direction(outbound,inbound),typeRank,otherNodeId,edgeId");
  assert.equal(distribution.relationships.page.pageLimit, LIMITS.pageSize);
  assert.equal(distribution.relationships.unresolved.length, 0);
  assert.equal(distribution.completeness.relationshipsComplete, true);
  assert.equal(distribution.completeness.scope, "published-snapshot");
  assert.ok(distribution.completeness.coverage.some((source) => source.source === "open.canada.ca"));
  assert.ok(distribution.completeness.coverage[0].gaps.includes("sample-shortfall"));

  const fieldId = fixture.ids.fieldIds[2];
  const field = await getNode({ nodeId: fieldId, snapshot: fixture.baseHandle }, store);
  validateGetNodeResponse(field, { nodeId: fieldId, snapshot: fixture.baseHandle });
  assert.equal(field.node.attributes.name, "first_name");
  assert.equal(field.node.attributes.columnMetadata.name, "first_name");
  const fieldMeasure = field.node.mappings.byType.measure[0];
  assert.equal(fieldMeasure.concept.nodeId, fixture.ids.conceptId);
  assert.deepEqual(fieldMeasure.evidence.sourcePath, "columns[2].name");
  assert.equal(fieldMeasure.binding.fieldNodeId, fieldId);
  assert.equal(fieldMeasure.binding.fieldPath, "columns[2].name");
  assert.equal(fieldMeasure.binding.distributionNodeId, fixture.ids.distId);
  const fieldUnresolvedTypes = SEVEN_TYPES.filter(
    (type) => field.node.mappings.byType[type].some((entry) => entry.relation === "unresolved" && entry.reason === "no-field-level-evidence")
  );
  assert.ok(fieldUnresolvedTypes.length >= 6);
  assert.equal(field.relationships.unresolved.length, 0);
  assert.ok(field.relationships.edges.some((edge) => edge.type === "in_distribution" && edge.direction === "outbound"));
  assert.ok(field.relationships.edges.some((edge) => edge.type === "has_field" && edge.direction === "inbound"));
});

test("get_node details concept inbound data bindings and preserves mappingId/binding", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const store = createSnapshotStore(fixture.env, contextFor(fixture, fakeCache(), { ms: T0_MS }));
  const concept = await getNode(
    { nodeId: fixture.ids.conceptId, snapshot: fixture.baseHandle },
    store
  );
  validateGetNodeResponse(concept, { nodeId: fixture.ids.conceptId, snapshot: fixture.baseHandle });
  assert.equal(concept.node.mappings, null);
  const { edges: conceptEdges } = await collectAllEdges(store, {
    nodeId: fixture.ids.conceptId,
    snapshot: fixture.baseHandle,
  });
  const inboundFromDist = conceptEdges.find(
    (edge) => edge.type === "maps_to" && edge.from.nodeId === fixture.ids.distId
  );
  assert.ok(inboundFromDist, "inbound distribution mapping edge must be present");
  assert.equal(inboundFromDist.direction, "inbound");
  assert.equal(inboundFromDist.mappingId, "m_dist_name_count");
  assert.equal(inboundFromDist.binding.distributionNodeId, fixture.ids.distId);
  assert.equal(inboundFromDist.binding.datasetNodeId, fixture.ids.datasetId);
  assert.equal(inboundFromDist.evidence.quote, "given name");
  assert.equal(concept.relationships.depth, 1);
  assert.equal(concept.relationships.recursive, false);
  // Cycles and duplicates are handled deterministically without recursion.
  assert.equal(
    new Set(conceptEdges.map((edge) => edge.edgeId)).size,
    conceptEdges.length
  );
  const hierarchy = await getNode(
    { nodeId: "concept:measure:unemployment-rate", snapshot: fixture.baseHandle },
    store
  );
  validateGetNodeResponse(hierarchy, {
    nodeId: "concept:measure:unemployment-rate",
    snapshot: fixture.baseHandle,
  });
  assert.ok(hierarchy.relationships.edges.some((edge) => edge.type === "broader" && edge.direction === "outbound"));
  assert.ok(hierarchy.relationships.edges.some((edge) => edge.type === "broader" && edge.direction === "inbound"));
  assert.ok(hierarchy.relationships.edges.some((edge) => edge.type === "related" && edge.direction === "outbound"));
  assert.equal(hierarchy.relationships.depth, 1);
  assert.equal(hierarchy.relationships.recursive, false);
  assert.equal(hierarchy.relationships.counts.total, 3);
});

test("high-degree get_node paginates losslessly across all pages and validates cursors", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const store = createSnapshotStore(fixture.env, contextFor(fixture, fakeCache(), { ms: T0_MS }));
  const args = { nodeId: fixture.ids.conceptId, snapshot: fixture.baseHandle };
  const first = await getNode(args, store);
  validateGetNodeResponse(first, args);
  assert.ok(first.relationships.counts.total > 200);
  assert.ok(first.relationships.counts.total >= fixture.ids.highCount);
  assert.equal(first.relationships.counts.inbound >= fixture.ids.highCount, true);
  assert.equal(first.relationships.edges.length, LIMITS.pageSize);
  assert.equal(first.relationships.page.pageTruncated, true);
  assert.ok(first.relationships.page.nextCursor);
  assert.equal(first.completeness.relationshipsComplete, true);
  assert.equal(first.completeness.pageTruncated, true);

  const collected = [...first.relationships.edges];
  let cursor = first.relationships.page.nextCursor;
  let pageCount = 1;
  while (cursor) {
    const page = await getNode({ ...args, cursor }, store);
    validateGetNodeResponse(page, args);
    pageCount += 1;
    assert.equal(page.relationships.counts.total, first.relationships.counts.total);
    assert.deepEqual(page.relationships.counts, first.relationships.counts);
    collected.push(...page.relationships.edges);
    if (!page.relationships.page.nextCursor) {
      assert.equal(page.relationships.page.pageTruncated, false);
    }
    cursor = page.relationships.page.nextCursor;
  }
  assert.ok(pageCount >= 3);
  assert.equal(collected.length, first.relationships.counts.total);
  const ids = collected.map((edge) => edge.edgeId);
  assert.equal(new Set(ids).size, ids.length, "pages must not duplicate edges");
  const edgeTypeOrder = [
    "maps_to",
    "has_distribution",
    "in_dataset",
    "has_field",
    "in_distribution",
    "broader",
    "narrower",
    "related",
    "duplicate_of",
  ];
  const sortKey = (edge) => {
    const dir = edge.direction === "outbound" ? 0 : 1;
    const typeRank = edgeTypeOrder.indexOf(edge.type);
    const other = edge.direction === "outbound" ? edge.to.nodeId : edge.from.nodeId;
    return [dir, typeRank < 0 ? 999 : typeRank, other || "", edge.edgeId];
  };
  for (let index = 1; index < collected.length; index += 1) {
    const prev = sortKey(collected[index - 1]);
    const next = sortKey(collected[index]);
    let cmp = 0;
    for (let part = 0; part < prev.length; part += 1) {
      if (prev[part] < next[part]) {
        cmp = -1;
        break;
      }
      if (prev[part] > next[part]) {
        cmp = 1;
        break;
      }
    }
    assert.ok(cmp <= 0, `edges out of order at ${index}: ${JSON.stringify(prev)} > ${JSON.stringify(next)}`);
  }
  assert.ok(collected.some((edge) => edge.from.nodeId === fixture.ids.distId));
  assert.ok(collected.some((edge) => edge.from.nodeId === `distribution:high:${String(0).padStart(3, "0")}`));

  // Deterministic repeated call.
  const repeat = await getNode(args, store);
  assert.deepEqual(repeat.relationships.edges, first.relationships.edges);

  // Tampered cursor, wrong node cursor, and malformed cursor are invalid-handle.
  const tampered = `${first.relationships.page.nextCursor.slice(0, -1)}${
    first.relationships.page.nextCursor.endsWith("A") ? "B" : "A"
  }`;
  await assert.rejects(
    () => getNode({ ...args, cursor: tampered }, store),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );
  await assert.rejects(
    () =>
      getNode(
        { nodeId: fixture.ids.distId, snapshot: fixture.baseHandle, cursor: first.relationships.page.nextCursor },
        store
      ),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );
  await assert.rejects(
    () => getNode({ ...args, cursor: "+bad" }, store),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );
});

test("dangling edges are explicit markers, counted once, and make completeness false", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const store = createSnapshotStore(fixture.env, contextFor(fixture, fakeCache(), { ms: T0_MS }));
  const args = { nodeId: fixture.ids.datasetId, snapshot: fixture.baseHandle };
  const detail = await getNode(args, store);
  validateGetNodeResponse(detail, args);
  const dangling = detail.relationships.edges.find((edge) => edge.to.nodeId === "distribution:missing:one");
  assert.ok(dangling, "dangling edge must not be dropped");
  assert.equal(dangling.status, "dangling");
  assert.equal(dangling.dangling, true);
  assert.equal(dangling.danglingNodeId, "distribution:missing:one");
  assert.equal(detail.completeness.relationshipsComplete, false);
  assert.ok(detail.completeness.integrity.problems.some((problem) => problem.code === "dangling-edge"));
  assert.equal(detail.relationships.counts.unresolvedRelations, 1);
  assert.equal(detail.relationships.unresolved[0].reason, "dangling-target");
  assert.equal(detail.relationships.unresolved[0].toExpected.nodeId, "distribution:missing:one");

  // Self-loop counted once, assigned to outbound.
  const selfLoop = detail.relationships.edges.find((edge) => edge.type === "duplicate_of");
  assert.ok(selfLoop);
  assert.equal(selfLoop.direction, "outbound");
  assert.equal(detail.relationships.counts.outbound, 4);
  assert.equal(detail.relationships.counts.inbound, 1);
  assert.equal(detail.relationships.counts.total, 5);
});

test("one worker request shares verified manifests; the next detects supersession", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const clock = { ms: T0_MS };
  const ctx = contextFor(fixture, fakeCache(), clock);
  const newRequest = () => createSnapshotStore(fixture.env, ctx, { requestScoped: true });
  const store = newRequest();
  const args = { snapshot: fixture.baseHandle, nodeId: fixture.ids.distId };
  const details = await Promise.all([getNode(args, store), getNode(args, store)]);
  assert.deepEqual(details[0], details[1]);
  await store.docs(await store.current());
  const overlay = await store.publish(await store.current(), { nodes: [], edges: [], sourceOutcomes: [] });
  assert.ok(overlay?.overlay);
  await getNode({ ...args, snapshot: overlay.handle }, store);
  assert.equal(fixture.requests.filter(url => url.endsWith('/node-manifest.json')).length, 1);
  // Publishing rechecks the current root once before writing the overlay.
  assert.equal(fixture.requests.filter(url => url.endsWith('/manifest.json')).length, 2);
  clock.ms = Date.parse(overlay.overlay.expiresAt);
  await assert.rejects(() => store.current(overlay.handle), assertSnapshotExpired);
  fixture.assetFiles.set('/index/v1/manifest.json', buildSnapshotFixture({ mutateManifest: true }).manifestText);
  await assert.rejects(() => getNode(args, newRequest()), assertSnapshotExpired);
});

test("missing node is 404 and stale snapshot handles are 409 snapshot-expired", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const store = createSnapshotStore(fixture.env, contextFor(fixture, fakeCache(), { ms: T0_MS }));
  await assert.rejects(
    () =>
      getNode(
        { nodeId: "dataset:open.canada.ca:absent", snapshot: fixture.baseHandle },
        store
      ),
    (error) => error instanceof Problem && error.status === 404 && error.code === "node-not-found"
  );

  // Supersede the snapshot by changing exact manifest bytes.
  const superseded = buildSnapshotFixture({ mutateManifest: true });
  assert.notEqual(superseded.snapshotId, fixture.snapshotId);
  fixture.assetFiles.set("/index/v1/manifest.json", superseded.manifestText);
  await assert.rejects(() => store.current(fixture.baseHandle), assertSnapshotExpired);
  await assert.rejects(
    () =>
      getNode(
        { nodeId: fixture.ids.distId, snapshot: fixture.baseHandle },
        store
      ),
    assertSnapshotExpired
  );

  // Corrupt snapshot file content is detected by integrity validation, not served stale.
  clearSnapshotCache();
  const corrupt = buildSnapshotFixture({ origin: "https://corrupt.open-data.test" });
  const nodePath = "/index/v1/snapshots/" + corrupt.snapshotId + "/nodes/000.json";
  corrupt.assetFiles.set(nodePath, "{\"nodes\":[]}");
  const corruptStore = createSnapshotStore(
    corrupt.env,
    contextFor(corrupt, fakeCache(), { ms: T0_MS })
  );
  await assert.rejects(
    () => getNode({ nodeId: corrupt.ids.distId, snapshot: corrupt.baseHandle }, corruptStore),
    (error) => error instanceof Problem && error.code === "internal-error"
  );
});

test("bounded overlay publishes live-only nodes/edges, validates expiry/checksum, and sanitizes cache content", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const cache = fakeCache();
  const clock = { ms: T0_MS };
  const store = createSnapshotStore(fixture.env, contextFor(fixture, cache, clock));
  const base = await store.current();

  const liveDatasetId = "dataset:data.gov:live-one";
  const liveDistId = "distribution:data.gov:live-one-csv";
  const liveDataset = {
    nodeId: liveDatasetId,
    kind: "dataset",
    label: "Live dataset",
    labelLang: "en",
    origin: "index", // must be normalized to live by overlay
    source: "data.gov",
    attributes: {
      recordKey: "data.gov:live-one",
      record: {
        key: "data.gov:live-one",
        source: "data.gov",
        title: "Live dataset",
        description: "Live metadata only",
        language: "en",
      },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live[0]" },
    mappings: { byType: mappingSet(), counts: { same: 0, related: 0, unresolved: 7, notApplicable: 0 } },
  };
  const liveDist = {
    nodeId: liveDistId,
    kind: "distribution",
    label: "Live dataset CSV",
    labelLang: "en",
    origin: "index",
    source: "data.gov",
    attributes: {
      distributionKey: "data.gov:live-one-csv",
      recordKey: "data.gov:live-one",
      distribution: {
        key: "data.gov:live-one-csv",
        recordKey: "data.gov:live-one",
        title: "Live dataset CSV",
        format: "CSV",
        columns: [],
      },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live[0].distributions[0]" },
    mappings: {
      byType: mappingSet({
        measure: [
          {
            conceptType: "measure",
            relation: "same",
            conceptId: "measure:name-count",
            evidence: { quote: "live names", quoteLanguage: "en", sourcePath: "description", retrievedAt: T0 },
            confidenceRule: "lexicon-exact-v1",
          },
        ],
      }),
      counts: { same: 1, related: 0, unresolved: 6, notApplicable: 0 },
    },
  };
  const liveEdges = [
    makeEdge({ type: "has_distribution", from: { nodeId: liveDatasetId, kind: "dataset", label: "Live dataset" }, to: { nodeId: liveDistId, kind: "distribution", label: "Live dataset CSV" }, provenance: { basis: "declared", source: "data.gov", sourcePath: "live" } }),
    makeEdge({ type: "in_dataset", from: { nodeId: liveDistId, kind: "distribution", label: "Live dataset CSV" }, to: { nodeId: liveDatasetId, kind: "dataset", label: "Live dataset" }, provenance: { basis: "declared", source: "data.gov", sourcePath: "live" } }),
    makeEdge(
      { type: "maps_to", from: { nodeId: liveDistId, kind: "distribution", label: "Live dataset CSV" }, to: { nodeId: fixture.ids.conceptId, kind: "concept", label: "name count" }, provenance: { basis: "declared", source: "data.gov", sourcePath: "description" } },
      { relation: "same", conceptType: "measure", evidence: { quote: "live names", quoteLanguage: "en", sourcePath: "description", retrievedAt: T0 } }
    ),
  ];
  const published = await store.publish(base, {
    nodes: [liveDataset, liveDist],
    edges: liveEdges,
    sourceOutcomes: [{ source: "data.gov", query: "secret question text", status: "ok", hits: 1 }],
    caps: { maxPortals: 3 },
  });
  assert.ok(published);
  assert.match(published.handle, new RegExp(`^s1\\.${fixture.snapshotId}\\.[A-Za-z0-9_-]{22,64}$`));
  assert.equal(published.overlay.id, published.handle.split(".")[2]);
  assert.equal(published.overlay.nodeCount, 2);
  assert.equal(published.overlay.edgeCount, 3);
  const expiresMs = Date.parse(published.overlay.expiresAt);
  assert.ok(expiresMs - clock.ms <= LIMITS.overlaySeconds * 1000);
  assert.equal(cache.entries.size, 1);
  const [key, stored] = [...cache.entries.entries()][0];
  assert.equal(key, `https://dcp.invalid/__dcp/overlay/v1/${fixture.snapshotId}/${published.overlay.id}`);
  assert.ok(!key.includes("secret"));
  const overlay = JSON.parse(stored.text);
  assert.equal(overlay.v, 1);
  assert.equal(overlay.snapshotId, fixture.snapshotId);
  assert.equal(overlay.overlayId, published.overlay.id);
  assert.equal(overlay.nodes.every((node) => node.origin === "live" && node.indexed === false && node.searchedLive === true), true);
  assert.equal(overlay.nodes[0].provenance.overlayId, published.overlay.id);
  assert.ok(!stored.text.includes("secret question text"));
  assert.ok(!stored.text.includes("\"query\""));
  assert.ok(!/"rows"\s*:/.test(stored.text));

  const liveDetail = await getNode({ nodeId: liveDistId, snapshot: published.handle }, store);
  validateGetNodeResponse(liveDetail, { nodeId: liveDistId, snapshot: published.handle });
  assert.equal(liveDetail.node.origin, "live");
  assert.equal(liveDetail.node.indexed, false);
  assert.equal(liveDetail.node.searchedLive, true);
  assert.equal(liveDetail.completeness.scope, "published-snapshot+session-overlay");
  assert.ok(liveDetail.node.provenance.overlayId);
  assert.equal(liveDetail.node.mappings.byType.measure[0].concept.nodeId, fixture.ids.conceptId);
  assert.ok(liveDetail.relationships.edges.some((edge) => edge.type === "maps_to" && edge.origin === "live" && edge.conceptType === "measure"));

  // Overlay edges appear on indexed node detail too, preserving incidence both ways.
  const conceptWithOverlay = await getNode(
    { nodeId: fixture.ids.conceptId, snapshot: published.handle },
    store
  );
  validateGetNodeResponse(conceptWithOverlay, { nodeId: fixture.ids.conceptId, snapshot: published.handle });
  assert.ok(
    conceptWithOverlay.relationships.edges.some(
      (edge) => edge.type === "maps_to" && edge.from.nodeId === liveDistId && edge.direction === "inbound" && edge.origin === "live"
    )
  );
  const docsWithOverlay = await store.docs(published);
  const liveDoc = docsWithOverlay.find((doc) => doc.nodeId === liveDistId);
  assert.ok(liveDoc);
  assert.equal(liveDoc.origin, "live");
  assert.equal(liveDoc.indexed, false);
  assert.equal(liveDoc.searchedLive, true);
  assert.ok(liveDoc.conceptIds.includes("measure:name-count"));
  assert.equal(docsWithOverlay.filter((doc) => doc.nodeId === liveDistId).length, 1);

  // Expired overlay returns explicit 409 snapshot-expired with retry hint.
  clock.ms = expiresMs + 1000;
  await assert.rejects(() => store.current(published.handle), assertSnapshotExpired);
  await assert.rejects(
    () => getNode({ nodeId: liveDistId, snapshot: published.handle }, store),
    assertSnapshotExpired
  );
  // Missing cache entry (deleted) is also expired, never node-not-found.
  clock.ms = T0_MS;
  cache.entries.delete(key);
  await assert.rejects(
    () => getNode({ nodeId: liveDistId, snapshot: published.handle }, store),
    assertSnapshotExpired
  );
  // Corrupt checksum is expired too.
  const republished = await store.publish(base, { nodes: [liveDataset], edges: [], sourceOutcomes: [], caps: {} });
  assert.ok(republished);
  const republishedKey = [...cache.entries.keys()].find((entry) => entry.includes(republished.overlay.id));
  const corruptOverlay = JSON.parse(cache.entries.get(republishedKey).text);
  corruptOverlay.checksum = "0".repeat(32);
  cache.entries.set(republishedKey, { text: JSON.stringify(corruptOverlay) });
  await assert.rejects(() => store.current(republished.handle), assertSnapshotExpired);

  // Caps and cache failure return null (overlay-unavailable), never unbacked live hits.
  const tooManyNodes = Array.from({ length: LIMITS.overlayNodes + 1 }, (_, index) => ({
    nodeId: `dataset:cap:${index}`,
    kind: "dataset",
    label: `Cap ${index}`,
  }));
  assert.equal(await store.publish(base, { nodes: tooManyNodes, edges: [], sourceOutcomes: [], caps: {} }), null);
  const tooManyEdges = Array.from({ length: LIMITS.overlayEdges + 1 }, (_, index) =>
    makeEdge({
      type: "related",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "Live dataset" },
      to: { nodeId: `dataset:edge:${index}`, kind: "dataset", label: `Edge ${index}` },
    })
  );
  assert.equal(await store.publish(base, { nodes: [liveDataset], edges: tooManyEdges, sourceOutcomes: [], caps: {} }), null);
  const hugeNode = {
    nodeId: "dataset:huge:1",
    kind: "dataset",
    label: "Huge",
    attributes: { description: "x".repeat(LIMITS.overlayBytes + 100) },
  };
  assert.equal(await store.publish(base, { nodes: [hugeNode], edges: [], sourceOutcomes: [], caps: {} }), null);
  const rowsNode = {
    nodeId: "dataset:rows:1",
    kind: "dataset",
    label: "Rows",
    attributes: { rows: [{ a: 1 }] },
  };
  assert.equal(await store.publish(base, { nodes: [rowsNode], edges: [], sourceOutcomes: [], caps: {} }), null);
  const failingStore = createSnapshotStore(
    fixture.env,
    contextFor(fixture, fakeCache(true), { ms: T0_MS })
  );
  assert.equal(await failingStore.publish(base, { nodes: [liveDataset], edges: [], sourceOutcomes: [], caps: {} }), null);
});

test("overlay expiry between get_node pages returns snapshot-expired", async () => {
  clearSnapshotCache();
  const fixture = buildSnapshotFixture();
  const cache = fakeCache();
  const clock = { ms: T0_MS };
  const store = createSnapshotStore(fixture.env, contextFor(fixture, cache, clock));
  const base = await store.current();
  const liveNode = {
    nodeId: "dataset:data.gov:live-page",
    kind: "dataset",
    label: "Live page",
    labelLang: "en",
    source: "data.gov",
    attributes: { recordKey: "data.gov:live-page", record: { key: "data.gov:live-page", title: "Live page" } },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live" },
  };
  const published = await store.publish(base, { nodes: [liveNode], edges: [], sourceOutcomes: [], caps: {} });
  assert.ok(published);
  const first = await getNode(
    { nodeId: fixture.ids.conceptId, snapshot: published.handle },
    store
  );
  assert.ok(first.relationships.page.nextCursor);
  const cursor = first.relationships.page.nextCursor;
  clock.ms = Date.parse(published.overlay.expiresAt) + 1000;
  await assert.rejects(
    () => getNode({ nodeId: fixture.ids.conceptId, snapshot: published.handle, cursor }, store),
    assertSnapshotExpired
  );
});

function buildIndexFixture(options = {}) {
  const origin = options.origin || "https://index.worker.test";
  const now = options.now || T0_MS;
  const records = options.records || [
    {
      key: "open.canada.ca:rec-1",
      source: "open.canada.ca",
      title: "Baby names",
      distributions: [
        { key: "socrata:one", recordKey: "open.canada.ca:rec-1", title: "One", format: "CSV" },
        { key: "socrata:two", recordKey: "open.canada.ca:rec-1", title: "Two", format: "JSON" },
      ],
    },
    {
      key: "open.canada.ca:rec-2",
      source: "open.canada.ca",
      title: "Population",
      distributions: [{ key: "socrata:three", recordKey: "open.canada.ca:rec-2", title: "Three", format: "CSV" }],
    },
  ];
  const shard0 = {
    schemaVersion: 1,
    shardId: "open-canada-0001",
    source: "open.canada.ca",
    records: [records[0]],
  };
  const shard1 = {
    schemaVersion: 1,
    shardId: "open-canada-0002",
    source: "open.canada.ca",
    records: records.slice(1),
  };
  const shardText0 = jsonText(shard0);
  const shardText1 = jsonText(shard1);
  const lookup = {
    schemaVersion: 1,
    indexVersion: "v1",
    lookupVersion: "1",
    source: "open.canada.ca",
    concepts: {
      "measure:name-count": [[0, 0, 0]],
      "geography:ca": [[0, 0, -1], [1, 0, 0]],
    },
    tokens: {
      baby: [[0, 0, 1]],
      population: [[1, 0, 0]],
    },
    cappedKeys: [{ kind: "token", key: "capped", kept: 200, total: 250 }],
  };
  const lookupText = jsonText(lookup);
  const manifest = {
    schemaVersion: 1,
    indexVersion: "v1",
    fixture: true,
    generatedAt: "2026-12-28T00:00:00Z",
    ontology: { version: "1.0.0", sha256: "c".repeat(64) },
    sample: { targetPerPortal: 200, maxPerSource: 3000, seed: "fixture", strata: ["theme"] },
    totalRecords: 2,
    sources: [
      {
        source: "open.canada.ca",
        status: "partial",
        harvestedAt: "2026-12-01T00:00:00Z",
        stalenessDays: 7,
        target: 10,
        catalogTotal: 100,
        records: 2,
        sampled: 2,
        exhaustive: false,
        gaps: [{ code: "sample-shortfall" }],
        failures: [],
        drops: [],
        duplicates: { groups: 0, recordsMerged: 0 },
        liveSearch: { available: true, bounded: true },
      },
    ],
    shards: [
      {
        shardId: "open-canada-0001",
        source: "open.canada.ca",
        recordCount: 1,
        records: 1,
        bytes: Buffer.byteLength(shardText0, "utf8"),
        sha256: sha256Hex(Buffer.from(shardText0, "utf8")),
        path: "shards/open-canada-0001.json",
      },
      {
        shardId: "open-canada-0002",
        source: "open.canada.ca",
        recordCount: 1,
        records: 1,
        bytes: Buffer.byteLength(shardText1, "utf8"),
        sha256: sha256Hex(Buffer.from(shardText1, "utf8")),
        path: "shards/open-canada-0002.json",
      },
    ],
    lookup: {
      schemaVersion: 1,
      maxPostingsPerKey: 200,
      maxShardsPerQuery: options.maxShardsPerQuery ?? 8,
      files: [
        {
          source: "open.canada.ca",
          path: "lookup/open-canada-ca.json",
          bytes: Buffer.byteLength(lookupText, "utf8"),
          sha256: sha256Hex(Buffer.from(lookupText, "utf8")),
          conceptKeys: 2,
          tokenKeys: 2,
          cappedKeys: lookup.cappedKeys,
        },
      ],
    },
  };
  const manifestText = jsonText(manifest);
  const files = new Map([
    ["/index/v1/manifest.json", manifestText],
    ["/index/v1/shards/open-canada-0001.json", shardText0],
    ["/index/v1/shards/open-canada-0002.json", shardText1],
    ["/index/v1/lookup/open-canada-ca.json", lookupText],
  ]);
  const assets = fakeAssets(origin, files);
  return {
    origin,
    manifest,
    manifestText,
    files,
    env: { ASSETS: assets.ASSETS },
    requests: assets.requests,
    now,
  };
}

test("index store loads bounded lookups, exposes records/distributions, gaps for stale/corrupt/missing data", async () => {
  clearIndexCache();
  const fixture = buildIndexFixture();
  const store = createIndexStore(fixture.env, { origin: fixture.origin, now: () => fixture.now });
  const report = await store.load();
  assert.equal(report.ok, true);
  assert.equal(report.snapshotId, `idx-v1-${sha256Hex(fixture.manifestText).slice(0, 16)}`);
  assert.equal(report.stale, true);
  assert.ok(report.coverage.some((entry) => entry.source === "open.canada.ca" && entry.stale === true));
  assert.ok(report.coverageFailures.length >= 1);

  const result = await store.lookup({
    conceptIds: ["measure:name-count", "geography:ca"],
    tokens: ["baby"],
    sources: ["open.canada.ca"],
  });
  assert.ok(fixture.requests.every((url) => url.startsWith(`${fixture.origin}/`)));
  assert.equal(result.records.length, 2);
  assert.ok(result.distributions.some((distribution) => distribution.key === "socrata:one"));
  assert.ok(result.candidates.some((candidate) => candidate.distributionKey === "socrata:one" && candidate.discoveryOnly === false));
  assert.equal(result.results[0].distribution.key, "socrata:one"); // concept refs prioritize before token refs
  assert.ok(result.refs.some((ref) => ref[2] === -1), "record-level refs remain explicit");
  assert.ok(result.gaps.includes("stale"));
  assert.ok(result.gaps.includes("sample-partial"));
  assert.equal(result.cappedKeys.length, 1);
  assert.equal(result.lookupFilesRead, 1);
  assert.ok(result.shardReads <= 2);

  const capped = await store.lookup({ tokens: ["capped"] });
  assert.ok(capped.gaps.includes("lookup-capped"));
  assert.ok(capped.gaps.includes("lookup-missing"));
  assert.equal(capped.records.length, 0);

  const missingKey = await store.lookup({ conceptIds: ["measure:none"] });
  assert.ok(missingKey.gaps.includes("lookup-missing"));

  // Missing lookup file becomes an explicit gap, not a throw.
  clearIndexCache();
  const missingLookup = buildIndexFixture({ origin: "https://missing-lookup.test" });
  missingLookup.files.delete("/index/v1/lookup/open-canada-ca.json");
  const missingStore = createIndexStore(missingLookup.env, {
    origin: missingLookup.origin,
    now: () => T0_MS,
  });
  const missingResult = await missingStore.lookup({ conceptIds: ["measure:name-count"] });
  assert.ok(missingResult.gaps.includes("lookup-missing"));
  assert.equal(missingResult.records.length, 0);

  // Corrupt lookup hash and corrupt/missing shard are explicit gaps.
  clearIndexCache();
  const corruptLookup = buildIndexFixture({ origin: "https://corrupt-lookup.test" });
  corruptLookup.files.set("/index/v1/lookup/open-canada-ca.json", "{\"schemaVersion\":1}");
  const corruptLookupStore = createIndexStore(corruptLookup.env, {
    origin: corruptLookup.origin,
    now: () => T0_MS,
  });
  const corruptLookupResult = await corruptLookupStore.lookup({ conceptIds: ["measure:name-count"] });
  assert.ok(corruptLookupResult.gaps.includes("lookup-corrupt"));
  assert.equal(corruptLookupResult.records.length, 0);

  clearIndexCache();
  const missingShard = buildIndexFixture({ origin: "https://missing-shard.test" });
  missingShard.files.delete("/index/v1/shards/open-canada-0001.json");
  const missingShardStore = createIndexStore(missingShard.env, {
    origin: missingShard.origin,
    now: () => T0_MS,
  });
  const missingShardResult = await missingShardStore.lookup({ conceptIds: ["measure:name-count"] });
  assert.ok(missingShardResult.gaps.includes("shard-missing"));
  assert.equal(missingShardResult.records.length, 0);
});

test("index store enforces candidate and shard-read budgets deterministically", async () => {
  clearIndexCache();
  const fixture = buildIndexFixture({ maxShardsPerQuery: 1, origin: "https://budget.test" });
  const store = createIndexStore(fixture.env, { origin: fixture.origin, now: () => T0_MS });
  const result = await store.lookup({
    conceptIds: ["geography:ca", "measure:name-count"],
    tokens: ["baby"],
  });
  assert.ok(result.gaps.includes("shard-fetch-cap"));
  assert.equal(result.shardReads, 1);
  assert.ok(result.results.every((entry) => entry.shardIndex === 0));
  assert.equal(result.truncated, true);

  clearIndexCache();
  const candidateFixture = buildIndexFixture({ origin: "https://candidate-cap.test" });
  const candidateStore = createIndexStore(candidateFixture.env, {
    origin: candidateFixture.origin,
    now: () => T0_MS,
  });
  const cappedResult = await candidateStore.lookup({
    conceptIds: ["geography:ca"],
    tokens: ["baby", "population"],
    maxCandidates: 1,
  });
  assert.ok(cappedResult.gaps.includes("candidate-cap"));
  assert.equal(cappedResult.refs.length, 1);
  assert.equal(cappedResult.refs[0][2], -1);
});

test("index store reports missing/corrupt manifest explicitly", async () => {
  clearIndexCache();
  const missing = buildIndexFixture({ origin: "https://missing-manifest.test" });
  missing.files.delete("/index/v1/manifest.json");
  const missingStore = createIndexStore(missing.env, { origin: missing.origin, now: () => T0_MS });
  const missingReport = await missingStore.load();
  assert.equal(missingReport.ok, false);
  assert.ok(missingReport.gaps.includes("index-gap"));
  assert.ok(missingReport.gaps.includes("lookup-missing"));

  clearIndexCache();
  const corrupt = buildIndexFixture({ origin: "https://corrupt-manifest.test" });
  corrupt.files.set("/index/v1/manifest.json", "{\"schemaVersion\":2}");
  const corruptStore = createIndexStore(corrupt.env, { origin: corrupt.origin, now: () => T0_MS });
  const corruptReport = await corruptStore.load();
  assert.equal(corruptReport.ok, false);
  assert.ok(corruptReport.gaps.includes("lookup-corrupt"));
  const lookupResult = await corruptStore.lookup({ conceptIds: ["measure:name-count"] });
  assert.ok(lookupResult.gaps.includes("lookup-corrupt"));
  assert.equal(lookupResult.records.length, 0);
});

test("get_node flattens published fields for real indexed dataset/distribution while preserving nested metadata", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const publicRoot = path.join(repoRoot, "public");
  const origin = "https://real-index.worker.test";
  const env = {
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        const filePath = path.join(publicRoot, url.pathname);
        try {
          const body = fs.readFileSync(filePath);
          return new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        } catch {
          return new Response("not found", { status: 404 });
        }
      },
    },
  };
  clearSnapshotCache();
  const store = createSnapshotStore(env, { origin, now: () => T0_MS });
  const snapshot = await store.current();
  const docs = await store.docs(snapshot);

  const datasetDoc = docs.find((doc) => doc.kind === "dataset");
  const distributionDoc = docs.find((doc) => doc.kind === "distribution");
  const fieldDoc = docs.find((doc) => doc.kind === "field");
  const conceptDoc = docs.find((doc) => doc.kind === "concept");
  assert.ok(datasetDoc && distributionDoc && fieldDoc && conceptDoc);

  const dataset = await getNode(
    { nodeId: datasetDoc.nodeId, snapshot: snapshot.handle },
    store
  );
  validateGetNodeResponse(dataset, { nodeId: datasetDoc.nodeId, snapshot: snapshot.handle });
  const da = dataset.node.attributes;
  assert.equal(da.recordKey, da.record.key);
  assert.equal(da.title, da.record.title);
  assert.equal(da.description, da.record.description);
  assert.equal(da.publisher, da.record.publisher);
  assert.equal(da.publisherId, da.record.publisherId);
  assert.equal(da.language, da.record.language);
  assert.equal(da.landing, da.record.landing);
  assert.deepEqual(da.keywords, da.record.keywords);
  assert.deepEqual(da.themes, da.record.themes);
  assert.equal(da.modified, da.record.modified);
  assert.equal(da.harvestedAt, da.record.harvestedAt);
  assert.deepEqual(da.licenceClaim, da.record.licenceClaim);
  assert.deepEqual(da.provenance, da.record.provenance);
  assert.deepEqual(da.localizedMetadata, da.record.localizedMetadata);
  assert.equal(da.source, dataset.node.source);
  assert.ok(da.record && typeof da.record === "object", "nested record preserved");

  const distribution = await getNode(
    { nodeId: distributionDoc.nodeId, snapshot: snapshot.handle },
    store
  );
  validateGetNodeResponse(distribution, {
    nodeId: distributionDoc.nodeId,
    snapshot: snapshot.handle,
  });
  const dist = distribution.node.attributes;
  assert.equal(dist.distributionKey, dist.distribution.key);
  assert.equal(dist.recordKey, dist.distribution.recordKey);
  assert.equal(dist.title, dist.distribution.title);
  assert.equal(dist.description, dist.distribution.description);
  assert.equal(dist.format, dist.distribution.format);
  assert.equal(dist.mediaType, dist.distribution.mediaType);
  assert.equal(dist.url, dist.distribution.url);
  assert.equal(dist.accessUrl, dist.distribution.accessUrl);
  assert.equal(dist.language, dist.distribution.language);
  assert.equal(dist.modified, dist.distribution.modified);
  assert.deepEqual(dist.licenceClaim, dist.distribution.licenceClaim);
  assert.deepEqual(dist.columns, dist.distribution.columns);
  assert.equal(dist.tabularHint, dist.distribution.tabularHint);
  assert.equal(dist.source, distribution.node.source);
  assert.ok(dist.distribution && typeof dist.distribution === "object", "nested distribution preserved");

  const field = await getNode({ nodeId: fieldDoc.nodeId, snapshot: snapshot.handle }, store);
  validateGetNodeResponse(field, { nodeId: fieldDoc.nodeId, snapshot: snapshot.handle });
  assert.equal(field.node.attributes.fieldKey, fieldDoc.nodeId.split("#")[1]);
  assert.equal(field.node.attributes.distributionKey, fieldDoc.distributionKey);
  assert.equal(Number.isInteger(field.node.attributes.columnOrdinal), true);
  assert.equal(typeof field.node.attributes.name, "string");
  assert.equal(field.node.attributes.declared, true);
  assert.ok(field.node.attributes.columnMetadata !== undefined);

  const concept = await getNode({ nodeId: conceptDoc.nodeId, snapshot: snapshot.handle }, store);
  validateGetNodeResponse(concept, { nodeId: conceptDoc.nodeId, snapshot: snapshot.handle });
  assert.equal(typeof concept.node.attributes.conceptId, "string");
  assert.equal(typeof concept.node.attributes.conceptType, "string");
  assert.ok(Array.isArray(concept.node.attributes.prefLabels));
  assert.ok(Array.isArray(concept.node.attributes.altLabels));
  assert.equal(concept.node.mappings, null);
});
