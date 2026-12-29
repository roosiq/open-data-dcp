import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { buildGraph, canonicalEdgeId, sha256Hex } from "../src/nodes/build.js";
import { ontology, mapMetadata, mapFieldMetadata, validateFieldMappingSet } from "../src/questions/ontology.js";
import {
  buildNodeSnapshot,
  checkNodeSnapshot,
  computeSnapshotId,
} from "../scripts/build-nodes.mjs";

const TYPES = [
  "measure",
  "dimension",
  "unit",
  "geography",
  "period",
  "population",
  "rowMeaning",
];

function emptyMappings(overrides = {}) {
  const out = {};
  for (const type of TYPES) {
    out[type] = overrides[type] ?? [
      {
        conceptType: type,
        relation: "unresolved",
        conceptId: null,
        evidence: null,
        confidenceRule: "no-lexicon-evidence-v1",
      },
    ];
  }
  return out;
}

function fixtureScheme() {
  return {
    id: "https://example.invalid/dcp/ontology/v1",
    version: "1.0.0",
    generatedAt: "2026-12-28T00:00:00Z",
    title: "Fixture ontology",
    concepts: [
      {
        id: "measure:unemployment-rate",
        type: "measure",
        prefLabels: [{ language: "en", value: "unemployment rate" }],
        altLabels: [{ language: "en", value: "jobless rate" }],
        broader: [],
        narrower: [],
        related: ["measure:quasi-jobless-households"],
        externalMatches: [],
      },
      {
        id: "measure:quasi-jobless-households",
        type: "measure",
        prefLabels: [{ language: "en", value: "quasi-jobless households" }],
        altLabels: [],
        broader: [],
        narrower: [],
        related: ["measure:unemployment-rate"],
        externalMatches: [],
      },
      {
        id: "geography:ca",
        type: "geography",
        prefLabels: [{ language: "en", value: "Canada" }, { language: "fr", value: "Canada" }],
        altLabels: [],
        broader: [],
        narrower: [],
        related: [],
        externalMatches: [],
      },
    ],
  };
}

function fixtureRecord() {
  const recordKey = "open.canada.ca:fixture-record-1";
  return {
    key: recordKey,
    source: "open.canada.ca",
    publisherId: "fixture-record-1",
    language: "en",
    title: "Fixture unemployment data",
    description: "Unemployment observations for Canada.",
    publisher: "Fixture Publisher",
    landing: "https://example.invalid/dataset/fixture-record-1",
    keywords: ["unemployment", "canada"],
    themes: ["society"],
    modified: "2025-06-30",
    harvestedAt: "2026-12-28T00:00:00Z",
    rawSourcePath: "https://example.invalid/api/record/fixture-record-1",
    localizedMetadata: [
      { language: "fr", title: "Données chômage", description: "Observations.", keywords: ["chômage"] },
    ],
    provenance: [
      {
        source: "open.canada.ca",
        rawSourcePath: "https://example.invalid/api/record/fixture-record-1",
        publisherId: "fixture-record-1",
        licenceClaim: { status: "confirmed-open" },
      },
    ],
    licenceClaim: {
      rawId: "ca-ogl-lgo",
      rawLabel: "Open Government Licence",
      rawLanguage: "en",
      normalizedId: "ca-ogl-lgo",
      url: "https://example.invalid/licence",
      commercial: true,
      shareAlike: false,
      status: "confirmed-open",
      evidenceUrl: "https://example.invalid/licence",
      checkedAt: "2026-12-28T00:00:00Z",
    },
    conceptMappings: emptyMappings({
      measure: [
        {
          conceptType: "measure",
          relation: "same",
          conceptId: "measure:unemployment-rate",
          evidence: {
            quote: "Unemployment",
            quoteLanguage: "en",
            sourcePath: "description",
            retrievedAt: "2026-12-28T00:00:00Z",
          },
          confidenceRule: "lexicon-exact-v1",
        },
      ],
      geography: [
        {
          conceptType: "geography",
          relation: "same",
          conceptId: "geography:ca",
          evidence: {
            quote: "Canada",
            quoteLanguage: "en",
            sourcePath: "description",
            retrievedAt: "2026-12-28T00:00:00Z",
          },
          confidenceRule: "lexicon-exact-v1",
        },
      ],
    }),
    distributions: [
      {
        key: "socrata:fixture-1",
        recordKey,
        language: "en",
        title: "Fixture unemployment CSV",
        description: "",
        format: "CSV",
        mediaType: "text/csv",
        url: "https://example.invalid/api/views/fixture-1/rows.csv",
        accessUrl: null,
        modified: "2025-06-30",
        licenceClaim: {
          rawId: "ca-ogl-lgo",
          rawLabel: "Open Government Licence",
          rawLanguage: "en",
          normalizedId: "ca-ogl-lgo",
          url: "https://example.invalid/licence",
          commercial: true,
          shareAlike: false,
          status: "confirmed-open",
          evidenceUrl: "https://example.invalid/licence",
          checkedAt: "2026-12-28T00:00:00Z",
          level: "distribution",
        },
        columns: [
          { name: "year", title: "YEAR", description: "", dataType: "number" },
          { name: "first_name", title: "FIRST NAME", description: "", dataType: "text" },
        ],
        conceptMappings: emptyMappings({
          measure: [
            {
              conceptType: "measure",
              relation: "same",
              conceptId: "measure:unemployment-rate",
              evidence: {
                quote: "first_name",
                quoteLanguage: "en",
                sourcePath: "columns[1].name",
                retrievedAt: "2026-12-28T00:00:00Z",
              },
              confidenceRule: "lexicon-exact-v1",
            },
          ],
        }),
        localizedMetadata: [],
        tabularHint: "tabular",
      },
    ],
  };
}

test("buildGraph emits canonical nodes, all mapping edges, structural inverses, and field-level attribution", () => {
  const scheme = { ...fixtureScheme(), snapshotId: "idx-v1-0123456789abcdef" };
  const { nodes, edges } = buildGraph([fixtureRecord()], scheme);
  assert.equal(nodes.length, 7);
  assert.deepEqual(
    nodes.map((node) => node.kind).sort(),
    ["concept", "concept", "concept", "dataset", "distribution", "field", "field"],
  );

  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const dataset = byId.get("dataset:open.canada.ca:fixture-record-1");
  assert.ok(dataset);
  assert.equal(Object.prototype.hasOwnProperty.call(dataset.attributes.record, "distributions"), false);
  assert.equal(dataset.attributes.recordKey, dataset.attributes.record.key);
  assert.equal(dataset.source, "open.canada.ca");
  assert.equal(dataset.origin, "index");
  assert.equal(dataset.doc.conceptIds.includes("measure:unemployment-rate"), true);
  assert.equal(dataset.doc.conceptIds.includes("geography:ca"), true);
  assert.equal(dataset.mappings.byType.measure[0].binding.datasetNodeId, dataset.nodeId);
  assert.equal(dataset.mappings.byType.measure[0].binding.distributionNodeId, null);

  const distribution = byId.get("distribution:socrata:fixture-1");
  assert.ok(distribution);
  assert.equal(distribution.attributes.distribution.recordKey, fixtureRecord().key);
  assert.equal(distribution.attributes.recordKey, fixtureRecord().key);
  assert.equal(distribution.doc.format, "CSV");
  assert.equal(distribution.mappings.byType.measure[0].binding.fieldNodeId, null);

  const fields = nodes.filter((node) => node.kind === "field");
  assert.equal(fields.length, 2);
  const yearField = fields.find((node) => node.attributes.name === "year");
  const nameField = fields.find((node) => node.attributes.name === "first_name");
  assert.ok(yearField && nameField);
  assert.match(nameField.nodeId, /^field:socrata:fixture-1#f[0-9a-f]{23}$/);
  assert.equal(nameField.attributes.declared, true);
  assert.equal(nameField.attributes.columnOrdinal, 1);
  assert.equal(nameField.attributes.columnMetadata.name, "first_name");
  assert.equal(nameField.mappings.byType.measure[0].relation, "same");
  assert.equal(nameField.mappings.byType.measure[0].binding.fieldPath, "columns[1]");
  for (const type of TYPES) {
    if (type === "measure") continue;
    assert.equal(nameField.mappings.byType[type][0].relation, "unresolved");
    assert.equal(nameField.mappings.byType[type][0].reason, "no-field-level-evidence");
  }
  assert.equal(yearField.mappings.byType.measure[0].relation, "unresolved");
  assert.equal(yearField.mappings.byType.measure[0].reason, "no-field-level-evidence");

  // Every resolved mapping has exactly one maps_to edge with matching ID/binding.
  const mapsTo = edges.filter((edge) => edge.type === "maps_to");
  const resolvedMappings = [];
  for (const node of nodes) {
    if (!node.mappings) continue;
    for (const type of TYPES) {
      for (const entry of node.mappings.byType[type]) {
        if (entry.relation === "same" || entry.relation === "related") {
          resolvedMappings.push({ nodeId: node.nodeId, entry });
        }
      }
    }
  }
  assert.equal(mapsTo.length, resolvedMappings.length);
  assert.equal(mapsTo.length, 4); // dataset measure+geography, distribution measure, one field measure
  const edgeKeys = new Set(mapsTo.map((edge) => `${edge.from.nodeId}\u0000${edge.mappingId}`));
  for (const { nodeId, entry } of resolvedMappings) {
    assert.equal(edgeKeys.has(`${nodeId}\u0000${entry.mappingId}`), true);
    const edge = mapsTo.find((candidate) => candidate.from.nodeId === nodeId && candidate.mappingId === entry.mappingId);
    assert.deepEqual(edge.evidence, entry.evidence);
    assert.deepEqual(edge.binding, entry.binding);
    assert.equal(edge.to.nodeId, entry.concept.nodeId);
  }
  for (const edge of mapsTo) {
    const original = byId.get(edge.from.nodeId);
    const entries = TYPES.flatMap((type) => original.mappings.byType[type]);
    assert.ok(entries.some((entry) => entry.mappingId === edge.mappingId));
  }

  // Structural edges are both directions.
  const typesByEndpoints = new Map(edges.map((edge) => [`${edge.from.nodeId}->${edge.to.nodeId}:${edge.type}`, edge]));
  assert.ok(typesByEndpoints.has(`${dataset.nodeId}->${distribution.nodeId}:has_distribution`));
  assert.ok(typesByEndpoints.has(`${distribution.nodeId}->${dataset.nodeId}:in_dataset`));
  for (const field of fields) {
    assert.ok(typesByEndpoints.has(`${distribution.nodeId}->${field.nodeId}:has_field`));
    assert.ok(typesByEndpoints.has(`${field.nodeId}->${distribution.nodeId}:in_distribution`));
  }
  // Concept related links are materialized in both published directions.
  assert.ok(typesByEndpoints.has("concept:measure:unemployment-rate->concept:measure:quasi-jobless-households:related"));
  assert.ok(typesByEndpoints.has("concept:measure:quasi-jobless-households->concept:measure:unemployment-rate:related"));

  // Edge IDs recompute deterministically from the canonical preimage.
  for (const edge of edges) {
    const recomputed = canonicalEdgeId(
      scheme.snapshotId,
      edge.from.nodeId,
      edge.to.nodeId,
      edge.type,
      edge.relation ?? null,
      edge.conceptType ?? null,
      edge.provenance.basis,
      edge.provenance.source ?? null,
      edge.provenance.sourcePath ?? null,
      edge.evidence?.quote ?? null,
    );
    assert.equal(edge.edgeId, recomputed);
  }

  // Every direct adjacency list and neighbor summary matches edges in both directions.
  for (const node of nodes) {
    const incident = edges.filter((edge) => edge.from.nodeId === node.nodeId || edge.to.nodeId === node.nodeId);
    assert.equal(node.doc.neighborCount, incident.length);
    assert.equal(node.doc.neighbors.length, Math.min(25, incident.length));
    for (const neighbor of node.doc.neighbors) {
      const edge = edges.find((candidate) => candidate.edgeId === neighbor.edgeId);
      assert.ok(edge);
      assert.equal(neighbor.type, edge.type);
      if (edge.type === "maps_to") assert.equal(neighbor.evidence.quote, edge.evidence.quote);
      else assert.equal(Object.prototype.hasOwnProperty.call(neighbor.evidence, "quote"), false);
    }
  }
});

test("buildGraph is deterministic across record order and snapshotId changes edge IDs", () => {
  const record = fixtureRecord();
  const schemeA = { ...fixtureScheme(), snapshotId: "idx-v1-0123456789abcdef" };
  const schemeB = { ...fixtureScheme(), snapshotId: "idx-v1-fedcba9876543210" };
  const a = buildGraph([record], schemeA);
  const b = buildGraph([record, fixtureRecord()].slice(0, 1), schemeA);
  assert.deepEqual(a, b);
  const c = buildGraph([record], schemeB);
  assert.notEqual(a.edges[0].edgeId, c.edges[0].edgeId);
  assert.equal(a.edges.length, c.edges.length);
});

test("buildNodeSnapshot writes exact manifest wire shape, is idempotent, and --check validates lossless graph", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dcp-build-nodes-"));
  try {
    const outDir = path.join(tmp, "index");
    await fs.mkdir(path.join(outDir, "shards"), { recursive: true });
    const record = fixtureRecord();
    const shard = {
      schemaVersion: 1,
      shardId: "fixture-0001",
      source: "open.canada.ca",
      records: [record],
    };
    const shardText = JSON.stringify(shard);
    const shardBuf = Buffer.from(shardText, "utf8");
    await fs.writeFile(path.join(outDir, "shards", "fixture-0001.json"), shardText);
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
          records: 1,
          gaps: [{ code: "sample-shortfall", message: "fixture", requested: 200, sampled: 1 }],
          drops: [],
        },
      ],
      lookup: { schemaVersion: 1, maxPostingsPerKey: 200, maxShardsPerQuery: 8, files: [] },
      shards: [
        {
          shardId: "fixture-0001",
          source: "open.canada.ca",
          recordCount: 1,
          records: 1,
          bytes: shardBuf.length,
          sha256: crypto.createHash("sha256").update(shardBuf).digest("hex"),
          path: "shards/fixture-0001.json",
        },
      ],
    };
    const manifestText = JSON.stringify(manifest);
    await fs.writeFile(path.join(outDir, "manifest.json"), manifestText);
    const ontologyPath = path.join(tmp, "ontology.json");
    await fs.writeFile(ontologyPath, JSON.stringify(fixtureScheme()));

    const first = await buildNodeSnapshot({ outDir, ontologyPath });
    assert.equal(first.status, "written");
    assert.equal(first.snapshotId, computeSnapshotId(Buffer.from(manifestText), manifest));
    assert.equal(first.nodeCount, 7);
    assert.equal(first.docsLimits.textCap, 1200);
    assert.ok(first.docsBytes <= 6 * 1048576);
    assert.ok(first.nodeManifestBytes <= 1048576);

    const snapshotDir = path.join(outDir, "snapshots", first.snapshotId);
    const nodeManifest = JSON.parse(await fs.readFile(path.join(snapshotDir, "node-manifest.json"), "utf8"));
    assert.equal(nodeManifest.snapshotId, first.snapshotId);
    assert.ok(nodeManifest.files);
    assert.ok(nodeManifest.directory);
    assert.ok(Array.isArray(nodeManifest.docs));
    assert.equal(Object.keys(nodeManifest.directory).length, 7);
    const docsBytes = nodeManifest.docs.reduce((sum, rel) => sum + nodeManifest.files[rel].bytes, 0);
    assert.ok(docsBytes <= 6 * 1048576);
    for (const [relPath, meta] of Object.entries(nodeManifest.files)) {
      const bytes = await fs.readFile(path.join(snapshotDir, relPath));
      assert.equal(bytes.length, meta.bytes);
      assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), meta.sha256);
    }
    let datasetNode = null;
    for (const [relPath, meta] of Object.entries(nodeManifest.files)) {
      if (!relPath.startsWith("nodes/")) continue;
      const shardNodes = JSON.parse(await fs.readFile(path.join(snapshotDir, relPath), "utf8")).nodes;
      datasetNode = shardNodes.find((candidate) => candidate.kind === "dataset") ?? datasetNode;
      assert.ok(meta.bytes <= 1048576);
    }
    assert.ok(datasetNode);
    assert.ok(datasetNode.doc);
    assert.equal(datasetNode.attributes.recordKey, datasetNode.identity.recordKey);

    const second = await buildNodeSnapshot({ outDir, ontologyPath });
    assert.equal(second.status, "unchanged");

    const checked = await checkNodeSnapshot({ outDir });
    assert.equal(checked.ok, true);
    assert.equal(checked.nodeCount, 7);
    assert.equal(checked.edgeCount, first.edgeCount);
    assert.equal(checked.mappingCount, first.mappingCount);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("checkNodeSnapshot rejects tampering and build refuses to edit an existing snapshot", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dcp-build-nodes-tamper-"));
  try {
    const outDir = path.join(tmp, "index");
    await fs.mkdir(path.join(outDir, "shards"), { recursive: true });
    const record = fixtureRecord();
    const shardText = JSON.stringify({
      schemaVersion: 1,
      shardId: "fixture-0001",
      source: "open.canada.ca",
      records: [record],
    });
    const shardBuf = Buffer.from(shardText, "utf8");
    await fs.writeFile(path.join(outDir, "shards", "fixture-0001.json"), shardText);
    const manifest = {
      schemaVersion: 1,
      indexVersion: "v1",
      fixture: true,
      generatedAt: "2026-12-28T00:00:00Z",
      ontology: { version: "1.0.0", sha256: "b".repeat(64) },
      sample: { targetPerPortal: 200, maxPerSource: 3000, seed: "fixture", strata: ["theme"] },
      totalRecords: 1,
      sources: [{ source: "open.canada.ca", records: 1, gaps: [], drops: [] }],
      lookup: { schemaVersion: 1, maxPostingsPerKey: 200, maxShardsPerQuery: 8, files: [] },
      shards: [
        {
          shardId: "fixture-0001",
          source: "open.canada.ca",
          recordCount: 1,
          records: 1,
          bytes: shardBuf.length,
          sha256: crypto.createHash("sha256").update(shardBuf).digest("hex"),
          path: "shards/fixture-0001.json",
        },
      ],
    };
    await fs.writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest));
    const ontologyPath = path.join(tmp, "ontology.json");
    await fs.writeFile(ontologyPath, JSON.stringify(fixtureScheme()));
    const built = await buildNodeSnapshot({ outDir, ontologyPath });
    const snapshotDir = path.join(outDir, "snapshots", built.snapshotId);
    const nodeFile = path.join(snapshotDir, "nodes", "000.json");
    const original = await fs.readFile(nodeFile, "utf8");

    await fs.writeFile(nodeFile, original.replace('"kind":"concept"', '"kind":"dataset"'));
    await assert.rejects(() => checkNodeSnapshot({ outDir }), /check failed/);
    await assert.rejects(() => buildNodeSnapshot({ outDir, ontologyPath }), /refusing to edit/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("real-schema field mappings are column-scoped, retain declared units, and keep mapping/edge bijection", () => {
  const recordKey = "registry:fixture:population";
  const distribution = {
    key: "registry:fixture:population:population",
    recordKey,
    language: "en",
    title: "Population on 1 January by country",
    description: "Population on 1 January by country and year.",
    columns: [
      { name: "geo_name", type: "string", description: "Country or area name" },
      { name: "country_name", type: "string", description: "Country name" },
      { name: "creator", type: "string", description: "First creator name" },
      { name: "year", type: "integer", role: "time", description: "Calendar year" },
      { name: "value", type: "number", role: "measure", unit: "persons", description: "Population on 1 January" },
    ],
    format: "CSV",
    mediaType: "text/csv",
    url: "https://example.invalid/population.csv",
    tabularHint: "tabular",
  };
  distribution.conceptMappings = mapMetadata(distribution, undefined, { retrievedAt: "2026-12-28T00:00:00Z" });
  const record = {
    key: recordKey,
    source: "registry",
    language: "en",
    title: "Population table",
    description: "Population by country and year.",
    harvestedAt: "2026-12-28T00:00:00Z",
    licenceClaim: { status: "confirmed-open", evidenceUrl: "https://example.invalid/licence" },
    provenance: [{ source: "registry" }],
    localizedMetadata: [],
    distributions: [distribution],
  };
  record.conceptMappings = mapMetadata(record, undefined, { retrievedAt: record.harvestedAt });

  assert.equal(validateFieldMappingSet(mapFieldMetadata(distribution, 4), distribution, 4), true);

  const scheme = { ...ontology, snapshotId: "idx-v1-0123456789abcdef" };
  const { nodes, edges } = buildGraph([record], scheme);
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const fields = nodes.filter((node) => node.kind === "field");
  assert.equal(fields.length, 5);
  const fieldByName = new Map(fields.map((node) => [node.attributes.name, node]));

  for (const name of ["geo_name", "country_name", "creator"]) {
    const field = fieldByName.get(name);
    assert.ok(field, `missing field ${name}`);
    assert.equal(field.mappings.byType.measure[0].relation, "unresolved");
    assert.equal(field.mappings.byType.measure[0].concept, null);
    assert.ok(!field.mappings.byType.measure.some((entry) => entry.concept?.conceptId === "measure:name-count"));
  }

  const valueField = fieldByName.get("value");
  const measure = valueField.mappings.byType.measure.find((entry) => entry.concept?.conceptId === "measure:population");
  assert.ok(measure);
  assert.equal(measure.evidence.quote, "Population on 1 January");
  assert.equal(measure.evidence.sourcePath, "columns[4].description");
  const unit = valueField.mappings.byType.unit.find((entry) => entry.concept?.conceptId === "unit:persons");
  assert.ok(unit);
  assert.equal(unit.evidence.quote, "persons");
  assert.equal(unit.evidence.sourcePath, "columns[4].unit");
  assert.ok(valueField.mappings.byType.period.some((entry) => entry.concept?.conceptId === "period:january-1"));

  for (const field of fields) {
    const ordinal = field.attributes.columnOrdinal;
    const column = distribution.columns[ordinal];
    for (const type of TYPES) {
      for (const entry of field.mappings.byType[type]) {
        assert.ok(Object.prototype.hasOwnProperty.call(entry.binding, "unit"));
        assert.ok(Object.prototype.hasOwnProperty.call(entry.binding, "scope"));
        assert.equal(entry.binding.fieldPath, `columns[${ordinal}]`);
        assert.equal(entry.binding.fieldNodeId, field.nodeId);
        if (entry.relation !== "same" && entry.relation !== "related") continue;
        const match = /^columns\[(\d+)\]\.([A-Za-z][A-Za-z0-9]*)$/.exec(entry.evidence.sourcePath);
        assert.ok(match, entry.evidence.sourcePath);
        assert.equal(Number(match[1]), ordinal);
        assert.ok(column[match[2]].includes(entry.evidence.quote), `${entry.evidence.quote} not in ${entry.evidence.sourcePath}`);
      }
    }
  }

  const mapsTo = edges.filter((edge) => edge.type === "maps_to");
  let resolved = 0;
  for (const node of nodes) {
    if (!node.mappings) continue;
    for (const type of TYPES) {
      for (const entry of node.mappings.byType[type]) {
        if (entry.relation !== "same" && entry.relation !== "related") continue;
        resolved += 1;
        const edge = mapsTo.find((candidate) => candidate.from.nodeId === node.nodeId && candidate.mappingId === entry.mappingId);
        assert.ok(edge, `missing maps_to edge for ${entry.mappingId}`);
        assert.equal(edge.to.nodeId, entry.concept.nodeId);
        assert.deepEqual(edge.binding, entry.binding);
        assert.deepEqual(edge.evidence, entry.evidence);
      }
    }
  }
  assert.equal(mapsTo.length, resolved);
  assert.ok(byId.has(valueField.nodeId));
});

test("real public metadata snapshot exists and passes full graph/detail validation", async () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const outDir = path.join(root, "public/index/v1");
  const manifestPath = path.join(outDir, "manifest.json");
  const manifestBytes = await fs.readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const snapshotId = computeSnapshotId(manifestBytes, manifest);
  const snapshotDir = path.join(outDir, "snapshots", snapshotId);
  const stat = await fs.stat(path.join(snapshotDir, "node-manifest.json"));
  assert.ok(stat.isFile());
  const nodeManifest = JSON.parse(await fs.readFile(path.join(snapshotDir, "node-manifest.json"), "utf8"));
  assert.equal(nodeManifest.snapshotId, snapshotId);
  assert.ok(Object.keys(nodeManifest.directory).length > 3000);

  // Independently derive expected node counts from source metadata (published
  // manifest shards + ontology) instead of pinning a stale graph fixture count.
  const records = [];
  for (const shard of manifest.shards || []) {
    const shardData = JSON.parse(await fs.readFile(path.join(outDir, shard.path), "utf8"));
    assert.ok(Array.isArray(shardData.records), `shard ${shard.path} must have records`);
    records.push(...shardData.records);
  }
  assert.equal(records.length, manifest.totalRecords);

  const ontologyScheme = JSON.parse(
    await fs.readFile(path.join(root, "data/ontology.json"), "utf8"),
  );
  const columnName = (column) => {
    if (typeof column === "string") return column;
    if (column && typeof column === "object") {
      if (typeof column.name === "string") return column.name;
      if (typeof column.fieldName === "string") return column.fieldName;
      if (typeof column.title === "string") return column.title;
    }
    return "";
  };
  const expectedCounts = { concept: 0, dataset: 0, distribution: 0, field: 0 };
  for (const concept of ontologyScheme.concepts || []) {
    if (concept && typeof concept.id === "string") expectedCounts.concept += 1;
  }
  for (const record of records) {
    if (!record || typeof record.key !== "string" || !record.key) continue;
    expectedCounts.dataset += 1;
    for (const distribution of record.distributions || []) {
      if (!distribution || typeof distribution.key !== "string" || !distribution.key) continue;
      expectedCounts.distribution += 1;
      for (const column of distribution.columns || []) {
        if (columnName(column)) expectedCounts.field += 1;
      }
    }
  }
  const expectedNodeCount = Object.values(expectedCounts).reduce((sum, value) => sum + value, 0);

  // Independently recount the published snapshot shards and compare them with
  // both source metadata and the node manifest.
  const observedCounts = { concept: 0, dataset: 0, distribution: 0, field: 0 };
  let observedMappingCount = 0;
  for (const relPath of Object.keys(nodeManifest.files || {})) {
    if (!relPath.startsWith("nodes/")) continue;
    const body = JSON.parse(await fs.readFile(path.join(snapshotDir, relPath), "utf8"));
    for (const node of body.nodes || []) {
      observedCounts[node.kind] = (observedCounts[node.kind] || 0) + 1;
      if (node.mappings && node.mappings.byType) {
        for (const entries of Object.values(node.mappings.byType)) {
          observedMappingCount += Array.isArray(entries) ? entries.length : 0;
        }
      }
    }
  }
  const observedEdgeIds = new Set();
  for (const relPath of Object.keys(nodeManifest.files || {})) {
    if (!relPath.startsWith("edges/")) continue;
    const body = JSON.parse(await fs.readFile(path.join(snapshotDir, relPath), "utf8"));
    for (const edge of body.edges || []) observedEdgeIds.add(edge.edgeId);
  }
  const observedNodeCount = Object.values(observedCounts).reduce((sum, value) => sum + value, 0);

  assert.deepEqual(expectedCounts, nodeManifest.counts);
  assert.deepEqual(observedCounts, expectedCounts);
  assert.equal(nodeManifest.nodeCount, expectedNodeCount);
  assert.equal(nodeManifest.docCount, expectedNodeCount);
  assert.equal(observedNodeCount, expectedNodeCount);
  assert.equal(nodeManifest.edgeCount, observedEdgeIds.size);
  assert.equal(nodeManifest.mappingCount, observedMappingCount);

  // Explicit coverage thresholds guard against a hollowed-out snapshot while
  // allowing legitimate ontology and graph-size changes.
  assert.ok(expectedCounts.concept >= 20, `concepts ${expectedCounts.concept} below coverage floor`);
  assert.ok(expectedCounts.dataset >= 800, `datasets ${expectedCounts.dataset} below coverage floor`);
  assert.ok(
    expectedCounts.distribution >= 2000,
    `distributions ${expectedCounts.distribution} below coverage floor`,
  );
  assert.ok(expectedCounts.field >= 100, `fields ${expectedCounts.field} below coverage floor`);

  const result = await checkNodeSnapshot({ outDir });
  assert.equal(result.ok, true);
  assert.equal(result.nodeCount, nodeManifest.nodeCount);
  assert.equal(result.edgeCount, nodeManifest.edgeCount);
  assert.equal(result.mappingCount, nodeManifest.mappingCount);
  assert.ok(result.nodeCount >= 3000);
  assert.ok(result.edgeCount >= 6000);
  assert.ok(result.mappingCount >= 20000);
  assert.equal(result.docsShards <= 6, true);
  assert.ok(result.docsBytes <= 6 * 1048576);
  assert.ok(result.nodeManifestBytes <= 1048576);
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
