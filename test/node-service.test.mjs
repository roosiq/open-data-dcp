import test from "node:test";
import assert from "node:assert/strict";

import { createNodeService } from "../src/nodes/service.js";
import { createNodeTools } from "../src/nodes/tools.js";
import { Problem } from "../src/lib.js";
import { LIMITS } from "../src/questions/limits.js";
import { recordKey as identityRecordKey } from "../src/questions/identity.js";

const SNAPSHOT_ID = "idx-v1-aaaaaaaaaaaaaaaa";
const SNAPSHOT_HANDLE = `s1.${SNAPSHOT_ID}`;
const OVERLAY_ID = "aQ7xK2m9Pz0Lr4TbU362Sw";
const NOW = "2026-12-28T00:00:00Z";

const SEVEN_TYPES = ["measure", "dimension", "unit", "geography", "period", "population", "rowMeaning"];

function mappingEntry(type, relation, conceptId = null, evidence = null) {
  return {
    conceptType: type,
    relation,
    conceptId,
    evidence,
    confidenceRule: relation === "same" ? "lexicon-exact-v1" : "no-lexicon-evidence-v1",
  };
}

function mappingSet(same = {}) {
  const out = {};
  for (const type of SEVEN_TYPES) {
    if (same[type]) {
      out[type] = same[type];
    } else {
      out[type] = [mappingEntry(type, "unresolved")];
    }
  }
  return out;
}

const EV_DESCRIPTION = {
  quote: "given name",
  quoteLanguage: "en",
  sourcePath: "description",
  retrievedAt: NOW,
};
const EV_UNEMPLOYMENT = {
  quote: "unemployment rate",
  quoteLanguage: "en",
  sourcePath: "description",
  retrievedAt: NOW,
};

const edgeRelated = {
  edgeId: "e_related_unemployment",
  type: "related",
  from: { nodeId: "concept:measure:unemployment-rate", kind: "concept", label: "unemployment rate" },
  to: { nodeId: "concept:measure:quasi-jobless-households", kind: "concept", label: "quasi-jobless households" },
  provenance: { basis: "declared", source: "ontology", sourcePath: "ontology" },
};
const edgeNamesMaps = {
  edgeId: "e_names_maps",
  type: "maps_to",
  relation: "same",
  from: { nodeId: "distribution:open:names", kind: "distribution", label: "Nova Scotia baby names" },
  to: { nodeId: "concept:measure:name-count", kind: "concept", label: "name count" },
  evidence: EV_DESCRIPTION,
  provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "description" },
};
const edgeInDataset = {
  edgeId: "e_names_in_dataset",
  type: "in_dataset",
  from: { nodeId: "distribution:open:names", kind: "distribution", label: "Nova Scotia baby names" },
  to: { nodeId: "dataset:open.canada.ca:ns-names", kind: "dataset", label: "Nova Scotia baby names dataset" },
  provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "distributions[0]" },
};
const edgeHasDistribution = {
  edgeId: "e_names_has_dist",
  type: "has_distribution",
  from: { nodeId: "dataset:open.canada.ca:ns-names", kind: "dataset", label: "Nova Scotia baby names dataset" },
  to: { nodeId: "distribution:open:names", kind: "distribution", label: "Nova Scotia baby names" },
  provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "distributions[0]" },
};
const edgeHasField = {
  edgeId: "e_names_has_field",
  type: "has_field",
  from: { nodeId: "distribution:open:names", kind: "distribution", label: "Nova Scotia baby names" },
  to: { nodeId: "field:open:names#fabcdefabcdefabcdefabc", kind: "field", label: "name" },
  provenance: { basis: "declared", source: "open.canada.ca", sourcePath: "columns[0]" },
};
const edgeUnemploymentMaps = {
  edgeId: "e_unemp_maps",
  type: "maps_to",
  relation: "same",
  from: { nodeId: "distribution:data.gov:unemployment", kind: "distribution", label: "US unemployment rate" },
  to: { nodeId: "concept:measure:unemployment-rate", kind: "concept", label: "unemployment rate" },
  evidence: EV_UNEMPLOYMENT,
  provenance: { basis: "declared", source: "data.gov", sourcePath: "description" },
};

const BASE_DOCS = [
  {
    nodeId: "concept:measure:unemployment-rate",
    kind: "concept",
    label: "unemployment rate",
    labelLang: "en",
    text: "unemployment rate jobless rate labour force",
    conceptIds: ["measure:unemployment-rate"],
    source: null,
    origin: "index",
    indexed: true,
    searchedLive: false,
    prefLabels: [
      { language: "en", value: "unemployment rate" },
      { language: "fr", value: "taux de chômage" },
    ],
    neighbors: [edgeRelated, edgeUnemploymentMaps],
  },
  {
    nodeId: "concept:measure:quasi-jobless-households",
    kind: "concept",
    label: "quasi-jobless households",
    labelLang: "en",
    text: "quasi jobless households",
    conceptIds: ["measure:quasi-jobless-households"],
    source: null,
    origin: "index",
    indexed: true,
    searchedLive: false,
    prefLabels: [{ language: "en", value: "quasi-jobless households" }],
    neighbors: [edgeRelated],
  },
  {
    nodeId: "concept:measure:name-count",
    kind: "concept",
    label: "name count",
    labelLang: "en",
    text: "name count given name occurrences",
    conceptIds: ["measure:name-count"],
    source: null,
    origin: "index",
    indexed: true,
    searchedLive: false,
    prefLabels: [{ language: "en", value: "name count" }],
    neighbors: [edgeNamesMaps],
  },
  {
    nodeId: "distribution:open:names",
    kind: "distribution",
    label: "Nova Scotia baby names",
    labelLang: "en",
    text: "Nova Scotia baby names given name girls count",
    conceptIds: ["measure:name-count", "dimension:sex-girls"],
    source: "open.canada.ca",
    origin: "index",
    indexed: true,
    searchedLive: false,
    format: "CSV",
    language: "en",
    licenceClaim: { status: "confirmed-open" },
    conceptMappings: mappingSet({
      measure: [
        mappingEntry("measure", "same", "measure:name-count", EV_DESCRIPTION),
      ],
      dimension: [
        mappingEntry("dimension", "same", "dimension:sex-girls", {
          quote: "girls",
          quoteLanguage: "en",
          sourcePath: "description",
          retrievedAt: NOW,
        }),
      ],
    }),
    neighbors: [edgeNamesMaps, edgeInDataset, edgeHasDistribution, edgeHasField],
  },
  {
    nodeId: "dataset:open.canada.ca:ns-names",
    kind: "dataset",
    label: "Nova Scotia baby names dataset",
    labelLang: "en",
    text: "Nova Scotia baby names dataset given name girls",
    conceptIds: ["measure:name-count"],
    source: "open.canada.ca",
    origin: "index",
    indexed: true,
    searchedLive: false,
    language: "en",
    licenceClaim: { status: "confirmed-open" },
    conceptMappings: mappingSet({
      measure: [
        mappingEntry("measure", "same", "measure:name-count", EV_DESCRIPTION),
      ],
    }),
    neighbors: [edgeNamesMaps, edgeInDataset, edgeHasDistribution],
  },
  {
    nodeId: "distribution:data.gov:unemployment",
    kind: "distribution",
    label: "US unemployment rate",
    labelLang: "en",
    text: "US unemployment rate labour statistics",
    conceptIds: ["measure:unemployment-rate"],
    source: "data.gov",
    origin: "index",
    indexed: true,
    searchedLive: false,
    format: "JSON",
    language: "en",
    licenceClaim: { status: "unknown" },
    conceptMappings: mappingSet({
      measure: [
        mappingEntry("measure", "same", "measure:unemployment-rate", EV_UNEMPLOYMENT),
      ],
    }),
    neighbors: [edgeUnemploymentMaps],
  },
  {
    nodeId: "distribution:open:population-de",
    kind: "distribution",
    label: "Germany population",
    labelLang: "de",
    text: "Germany population annual",
    conceptIds: [],
    source: "open.canada.ca",
    origin: "index",
    indexed: true,
    searchedLive: false,
    format: "JSON",
    language: "de",
    licenceClaim: { status: "ineligible" },
    conceptMappings: mappingSet({}),
    neighbors: [],
  },
  {
    nodeId: "field:open:names#fabcdefabcdefabcdefabc",
    kind: "field",
    label: "name",
    labelLang: "en",
    text: "name given name",
    conceptIds: [],
    source: "open.canada.ca",
    origin: "index",
    indexed: true,
    searchedLive: false,
    language: "en",
    neighbors: [edgeHasField],
  },
];

function baseSnapshot(overrides = {}) {
  return {
    handle: SNAPSHOT_HANDLE,
    snapshotId: SNAPSHOT_ID,
    indexVersion: "v1",
    generatedAt: NOW,
    ontologyVersion: "1.0.0",
    immutableIndexed: true,
    overlay: null,
    sources: [
      {
        source: "data.gov",
        status: "partial",
        exhaustive: false,
        sampled: 200,
        catalogTotal: 1000,
        harvestedAt: NOW,
        gaps: [{ reason: "sample-shortfall" }],
      },
      {
        source: "data.europa.eu",
        status: "partial",
        exhaustive: false,
        sampled: 200,
        catalogTotal: 500,
        harvestedAt: NOW,
        gaps: ["sample-shortfall"],
      },
      {
        source: "open.canada.ca",
        status: "partial",
        exhaustive: false,
        sampled: 200,
        catalogTotal: 500,
        harvestedAt: NOW,
        gaps: ["sample-shortfall"],
      },
      {
        source: "statcan",
        status: "partial",
        exhaustive: false,
        sampled: 200,
        catalogTotal: 800,
        harvestedAt: NOW,
        gaps: ["sample-shortfall"],
        liveSearch: { available: false, reason: "no-bounded-live-endpoint" },
      },
      {
        source: "registry",
        status: "complete",
        exhaustive: true,
        sampled: 13,
        catalogTotal: 13,
        harvestedAt: NOW,
        gaps: [],
        liveSearch: { available: false, reason: "local-registry-not-live" },
      },
    ],
    ...overrides,
  };
}

function attachNeighbors(docs, edges) {
  const byId = new Map();
  for (const edge of edges) {
    const fromId = typeof edge.from === "string" ? edge.from : edge.from?.nodeId;
    const toId = typeof edge.to === "string" ? edge.to : edge.to?.nodeId;
    if (!fromId || !toId) continue;
    if (!byId.has(fromId)) byId.set(fromId, []);
    if (!byId.has(toId)) byId.set(toId, []);
    byId.get(fromId).push(edge);
    byId.get(toId).push(edge);
  }
  return docs.map((doc) => {
    const owned = byId.get(doc.nodeId) || [];
    const existing = Array.isArray(doc.neighbors) ? doc.neighbors : [];
    const seen = new Set(existing.map((edge) => edge.edgeId));
    const merged = [...existing];
    for (const edge of owned) {
      if (edge.edgeId && seen.has(edge.edgeId)) continue;
      merged.push(edge);
    }
    return { ...doc, neighbors: merged };
  });
}

function overlayDocFromNode(node) {
  if (node.doc && typeof node.doc === "object") {
    return {
      ...node.doc,
      nodeId: node.nodeId,
      kind: node.kind ?? node.doc.kind,
      label: node.label ?? node.doc.label,
      origin: "live",
      indexed: false,
      searchedLive: true,
    };
  }
  return {
    nodeId: node.nodeId,
    kind: node.kind,
    label: node.label,
    labelLang: node.labelLang ?? null,
    text: node.label,
    conceptIds: [],
    source: node.source ?? null,
    origin: "live",
    indexed: false,
    searchedLive: true,
  };
}

function makeStore({ snapshot = baseSnapshot(), docs = BASE_DOCS, publishImpl } = {}) {
  const state = {
    snapshot,
    docs: [...docs],
    overlays: new Map(),
    expiredHandles: new Set(),
    publishCalls: [],
    publishImpl,
  };
  let overlayCounter = 0;

  function overlaySnapshotFor(handle) {
    const entry = state.overlays.get(handle);
    if (!entry) return null;
    if (state.expiredHandles.has(handle)) throw new Problem(409, "snapshot-expired", "Snapshot expired", "Expired.");
    return entry.snapshot;
  }

  const store = {
    async current(handle) {
      if (!handle) return state.snapshot;
      if (handle === state.snapshot.handle) {
        return state.expiredHandles.has(handle) ? null : state.snapshot;
      }
      const overlaySnapshot = overlaySnapshotFor(handle);
      return overlaySnapshot;
    },
    async docs(snap) {
      const base = state.docs.map((doc) => ({ ...doc }));
      if (!snap?.overlay) return base;
      const entry = state.overlays.get(snap.handle);
      if (!entry) return base;
      const overlayDocs = entry.payload.nodes.map(overlayDocFromNode);
      const merged = new Map(base.map((doc) => [doc.nodeId, doc]));
      for (const doc of overlayDocs) merged.set(doc.nodeId, doc);
      return attachNeighbors([...merged.values()], entry.payload.edges);
    },
    async detail(snap, nodeId) {
      const docsNow = await store.docs(snap);
      const doc = docsNow.find((entry) => entry.nodeId === nodeId);
      return doc ? { node: doc, edges: doc.neighbors || [] } : null;
    },
    async publish(snap, payload) {
      state.publishCalls.push({ snap, payload });
      if (typeof state.publishImpl === "function") return state.publishImpl(snap, payload);
      if (state.publishImpl === null) return null;
      overlayCounter += 1;
      const id = overlayCounter === 1 ? OVERLAY_ID : `${OVERLAY_ID.slice(0, 20)}${String(overlayCounter).padStart(2, "0")}`;
      const newSnapshot = {
        ...state.snapshot,
        handle: `s1.${state.snapshot.snapshotId}.${id}`,
        overlay: {
          id,
          expiresAt: "2026-12-28T00:15:00Z",
          nodeCount: payload.nodes.length,
          edgeCount: payload.edges.length,
        },
      };
      state.overlays.set(newSnapshot.handle, { snapshot: newSnapshot, payload });
      return newSnapshot;
    },
  };

  return { store, state };
}

function makeService({ storeOptions = {}, options = {} } = {}) {
  const fixture = makeStore(storeOptions);
  const service = createNodeService({}, {}, {
    store: fixture.store,
    liveSearch: false,
    ...options,
  });
  return { ...fixture, service, tools: createNodeTools(service) };
}

test("service: a failed or skipped harvest is not an indexed source", async () => {
  const snapshot = baseSnapshot();
  snapshot.sources = snapshot.sources.map(s => {
    if (s.source === "statcan") return { source: s.source, status: "skipped", records: 0 };
    if (s.source === "open.canada.ca") return { source: s.source, indexStatus: "failed", sampled: 0 };
    return s;
  });
  const { tools } = makeService({ storeOptions: { snapshot } });
  const { sources } = await tools.search_nodes({ query: "jobless rate" });
  for (const name of ["statcan", "open.canada.ca"]) {
    assert.equal(sources.find(s => s.source === name).indexed, false);
  }
  assert.equal(sources.find(s => s.source === "data.gov").indexed, true);
});

test("service: hybrid indexed search returns compact fused hits and visible source provenance", async () => {
  const { tools } = makeService();
  const result = await tools.search_nodes({ query: "jobless rate", limit: 5 });

  assert.equal(result.version, 1);
  assert.equal(result.tool, "search_nodes");
  assert.equal(result.snapshot.handle, SNAPSHOT_HANDLE);
  assert.equal(result.snapshot.overlay, null);
  assert.equal(result.snapshot.immutableIndexed, true);
  assert.match(result.queryHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.page.limit, 5);
  assert.equal(result.page.returned, result.results.length);
  assert.equal(result.page.totalMatched, result.results.length);
  assert.ok(result.results.length >= 2);

  const byId = new Map(result.results.map((hit) => [hit.nodeId, hit]));
  const unempDist = byId.get("distribution:data.gov:unemployment");
  assert.ok(unempDist);
  assert.equal(unempDist.origin, "index");
  assert.equal(unempDist.indexed, true);
  assert.equal(unempDist.searchedLive, false);
  assert.equal(unempDist.source, "data.gov");
  assert.ok(unempDist.why.branches.semantic);
  assert.deepEqual(unempDist.why.branches.semantic.matchedConceptIds, ["measure:unemployment-rate"]);
  assert.equal(unempDist.why.branches.semantic.cosine, 1);
  assert.equal(unempDist.why.rrf.k, 60);

  const concept = byId.get("concept:measure:unemployment-rate");
  assert.ok(concept);
  assert.equal(concept.kind, "concept");
  assert.equal(concept.label, "unemployment rate");
  assert.equal(concept.why.branches.semantic.cosine, 1);

  // Compact hit boundary: no full attributes/mappings/relationships/provenance.
  for (const hit of result.results) {
    for (const forbidden of ["attributes", "mappings", "relationships", "edges", "provenance", "score"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(hit, forbidden), false, `${hit.nodeId} leaked ${forbidden}`);
    }
    assert.equal(typeof hit.label, "string");
    assert.equal(Number.isInteger(hit.rank), true);
    assert.ok(["index", "live"].includes(hit.origin));
  }
  assert.deepEqual(result.results.map((hit) => hit.rank), result.results.map((_, i) => i + 1));

  // Sources include all configured sources with visible coverage gaps.
  assert.equal(result.sources.length, 7);
  assert.ok(result.sources.some((source) => source.source === "huggingface"));
  assert.ok(result.sources.some((source) => source.source === "kaggle"));
  const openCanada = result.sources.find((source) => source.source === "open.canada.ca");
  assert.equal(openCanada.indexStatus, "partial");
  assert.equal(openCanada.exhaustive, false);
  assert.equal(openCanada.sampled, 200);
  assert.equal(openCanada.catalogTotal, 500);
  assert.deepEqual(openCanada.gaps, ["sample-shortfall"]);
  assert.equal(openCanada.live.status, "not-attempted");
  const statcan = result.sources.find((source) => source.source === "statcan");
  assert.equal(statcan.live.status, "skipped");
  assert.equal(statcan.live.reason, "no-bounded-live-endpoint");
  assert.ok(!JSON.stringify(result).includes("jobless rate"));
});

test("service: all flat filters apply before ranking with conjunctive mapping semantics", async () => {
  const { tools } = makeService();

  const kinds = await tools.search_nodes({ query: "baby names", filters: { kinds: ["concept"] }, limit: 50 });
  assert.ok(kinds.results.length > 0);
  assert.ok(kinds.results.every((hit) => hit.kind === "concept"));

  const sources = await tools.search_nodes({
    query: "baby names",
    filters: { sources: ["open.canada.ca"] },
    limit: 50,
  });
  assert.ok(sources.results.length > 0);
  assert.ok(sources.results.every((hit) => hit.kind !== "concept" && hit.source === "open.canada.ca"));

  const conceptIds = await tools.search_nodes({
    query: "baby names",
    filters: { conceptIds: ["measure:name-count"] },
    limit: 50,
  });
  assert.deepEqual(
    conceptIds.results.map((hit) => hit.nodeId).sort(),
    ["dataset:open.canada.ca:ns-names", "distribution:open:names"]
  );

  const conceptTypes = await tools.search_nodes({
    query: "baby names",
    filters: { conceptTypes: ["dimension"], mappingRelations: ["same"] },
    limit: 50,
  });
  assert.ok(conceptTypes.results.some((hit) => hit.nodeId === "distribution:open:names"));
  // Dataset has same measure mapping and unresolved dimension mapping, so both
  // independent existence predicates hold on that node.
  assert.ok(conceptTypes.results.some((hit) => hit.nodeId === "dataset:open.canada.ca:ns-names"));

  const conjunctive = await tools.search_nodes({
    query: "baby names",
    filters: { conceptIds: ["dimension:sex-girls"], conceptTypes: ["measure"] },
    limit: 50,
  });
  assert.deepEqual(conjunctive.results.map((hit) => hit.nodeId), ["distribution:open:names"]);

  const unresolved = await tools.search_nodes({
    query: "baby names",
    filters: { mappingRelations: ["unresolved"] },
    limit: 50,
  });
  assert.ok(unresolved.results.length > 0);
  assert.ok(unresolved.results.every((hit) => hit.kind !== "concept" && hit.kind !== "field"));
  assert.ok(!unresolved.results.some((hit) => hit.nodeId === "distribution:open:names" && false));

  const licences = await tools.search_nodes({
    query: "baby names",
    filters: { licenceStatuses: ["confirmed-open"] },
    limit: 50,
  });
  assert.ok(licences.results.length > 0);
  assert.ok(licences.results.every((hit) => hit.kind === "dataset" || hit.kind === "distribution"));
  assert.ok(licences.results.some((hit) => hit.nodeId === "distribution:open:names"));

  const formats = await tools.search_nodes({
    query: "baby names",
    filters: { formats: ["csv"] },
    limit: 50,
  });
  assert.deepEqual(formats.results.map((hit) => hit.nodeId), ["distribution:open:names"]);

  const english = await tools.search_nodes({
    query: "jobless",
    filters: { language: "en" },
    limit: 50,
  });
  assert.ok(english.results.length > 0);
  assert.ok(english.results.some((hit) => hit.nodeId === "concept:measure:unemployment-rate"));

  const frenchConcept = await tools.search_nodes({
    query: "jobless",
    filters: { language: "fr" },
    limit: 50,
  });
  assert.deepEqual(frenchConcept.results.map((hit) => hit.nodeId), ["concept:measure:unemployment-rate"]);
});

test("service: cursor pagination is gap-free, snapshot-bound, and rejects mismatch/corruption/expiry", async () => {
  const { tools, state } = makeService();
  const first = await tools.search_nodes({ query: "baby names", limit: 2 });
  assert.ok(first.page.nextCursor);
  assert.equal(first.page.truncated, true);

  const seenIds = new Set();
  const seenRanks = [];
  let response = first;
  let pages = 1;
  while (response.page.nextCursor) {
    for (const hit of response.results) {
      assert.equal(seenIds.has(hit.nodeId), false, "duplicate result across pages");
      seenIds.add(hit.nodeId);
      seenRanks.push(hit.rank);
    }
    response = await tools.search_nodes({
      query: "baby names",
      limit: 2,
      cursor: response.page.nextCursor,
    });
    pages += 1;
  }
  for (const hit of response.results) {
    assert.equal(seenIds.has(hit.nodeId), false);
    seenIds.add(hit.nodeId);
    seenRanks.push(hit.rank);
  }
  assert.ok(pages >= 2);
  assert.deepEqual(seenRanks, seenRanks.map((_, i) => i + 1));
  assert.equal(response.page.totalMatched, seenRanks.length);

  const { store, state: freshState } = makeStore();
  const freshService = createNodeService({}, {}, { store, liveSearch: false });
  const freshTools = createNodeTools(freshService);
  const page1 = await freshTools.search_nodes({ query: "baby names", limit: 2 });
  assert.ok(page1.page.nextCursor);
  // Cursor contains no raw query/filter text.
  const decoded = JSON.parse(Buffer.from(page1.page.nextCursor, "base64url").toString("utf8"));
  assert.equal(decoded.k, "s");
  assert.equal(typeof decoded.qh, "string");
  assert.equal(typeof decoded.ck, "string");
  assert.ok(!JSON.stringify(decoded).includes("names"));
  const page2 = await freshTools.search_nodes({ query: "baby names", limit: 2, cursor: page1.page.nextCursor });
  assert.equal(page2.results[0].rank, 3);

  await assert.rejects(
    () => freshTools.search_nodes({ query: "rates", limit: 2, cursor: page1.page.nextCursor }),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );
  await assert.rejects(
    () =>
      freshTools.search_nodes({
        query: "baby names",
        filters: { kinds: ["distribution"] },
        limit: 2,
        cursor: page1.page.nextCursor,
      }),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );
  await assert.rejects(
    () => freshTools.search_nodes({ query: "baby names", limit: 3, cursor: page1.page.nextCursor }),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );
  const corrupted = `${page1.page.nextCursor.slice(0, -2)}xx`;
  await assert.rejects(
    () => freshTools.search_nodes({ query: "baby names", limit: 2, cursor: corrupted }),
    (error) => error instanceof Problem && error.status === 400 && error.code === "invalid-handle"
  );

  freshState.expiredHandles.add(page1.snapshot.handle);
  await assert.rejects(
    () => freshTools.search_nodes({ query: "baby names", limit: 2, cursor: page1.page.nextCursor }),
    (error) =>
      error instanceof Problem &&
      error.status === 409 &&
      error.code === "snapshot-expired" &&
      error.extra?.retrySearch?.tool === "search_nodes"
  );

  // Sanity: the original fixture state was untouched.
  assert.equal(state.publishCalls.length, 0);
});

test("service: live fallback builds overlay, dedupes indexed nodes, reranks, and exposes live provenance", async () => {
  const liveDatasetId = "dataset:data.gov:live-unemployment";
  const liveDistributionId = "distribution:data.gov:live-unemployment";
  const liveDataset = {
    nodeId: liveDatasetId,
    kind: "dataset",
    label: "Live experimental unemployment",
    labelLang: "en",
    source: "data.gov",
    attributes: { record: { key: "data.gov:live-unemployment", title: "Live experimental unemployment" } },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId: liveDatasetId,
      kind: "dataset",
      label: "Live experimental unemployment",
      labelLang: "en",
      text: "live experimental unemployment rate dataset",
      conceptIds: ["measure:unemployment-rate"],
      source: "data.gov",
      format: null,
      language: "en",
      licenceClaim: { status: "confirmed-open" },
    },
  };
  const liveDistribution = {
    nodeId: liveDistributionId,
    kind: "distribution",
    label: "Live experimental unemployment CSV",
    labelLang: "en",
    source: "data.gov",
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId: liveDistributionId,
      kind: "distribution",
      label: "Live experimental unemployment CSV",
      labelLang: "en",
      text: "live experimental unemployment CSV resource",
      conceptIds: ["measure:unemployment-rate"],
      source: "data.gov",
      format: "CSV",
      language: "en",
      licenceClaim: { status: "confirmed-open" },
    },
  };
  const duplicateIndexedConcept = {
    nodeId: "concept:measure:unemployment-rate",
    kind: "concept",
    label: "unemployment rate",
    source: null,
    doc: {
      nodeId: "concept:measure:unemployment-rate",
      kind: "concept",
      label: "unemployment rate",
      conceptIds: ["measure:unemployment-rate"],
      source: null,
    },
  };
  const duplicateIndexedDataset = {
    nodeId: "dataset:open.canada.ca:ns-names",
    kind: "dataset",
    label: "Nova Scotia baby names dataset",
    source: "open.canada.ca",
    doc: {
      nodeId: "dataset:open.canada.ca:ns-names",
      kind: "dataset",
      label: "Nova Scotia baby names dataset",
      conceptIds: ["measure:name-count"],
      source: "open.canada.ca",
    },
  };
  const liveEdges = [
    {
      edgeId: "e_live_maps_indexed_concept",
      type: "maps_to",
      relation: "same",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "Live experimental unemployment" },
      to: { nodeId: "concept:measure:unemployment-rate", kind: "concept", label: "unemployment rate" },
      evidence: EV_UNEMPLOYMENT,
    },
    {
      edgeId: "e_live_has_distribution",
      type: "has_distribution",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "Live experimental unemployment" },
      to: { nodeId: liveDistributionId, kind: "distribution", label: "Live experimental unemployment CSV" },
    },
    {
      edgeId: "e_duplicate_both_indexed",
      type: "maps_to",
      relation: "same",
      from: { nodeId: "dataset:open.canada.ca:ns-names", kind: "dataset", label: "Nova Scotia baby names dataset" },
      to: { nodeId: "concept:measure:name-count", kind: "concept", label: "name count" },
    },
  ];

  const liveCalls = [];
  const buildCalls = [];
  const liveSearch = async (args) => {
    liveCalls.push(args);
    return {
      records: [{ key: "data.gov:live-unemployment" }],
      sources: [{ source: "data.gov", status: "ok", hits: 2, added: 2, reason: null }],
      gaps: [],
    };
  };
  const buildGraph = (records, scheme) => {
    buildCalls.push({ records, scheme });
    return {
      nodes: [liveDataset, liveDistribution, duplicateIndexedConcept, duplicateIndexedDataset],
      edges: liveEdges,
    };
  };
  const getNodeCalls = [];
  const getNode = (args, store) => {
    getNodeCalls.push({ args, store });
    return { version: 1, tool: "get_node", stub: true };
  };
  const { tools, state } = makeService({ options: { liveSearch, buildGraph, getNode, forceLive: true } });

  const result = await tools.search_nodes({ query: "experimental unemployment figures", limit: 50 });
  assert.equal(liveCalls.length, 1);
  assert.equal(liveCalls[0].query, "experimental unemployment figures");
  assert.deepEqual(liveCalls[0].conceptIds, ["measure:unemployment-rate"]);
  assert.deepEqual(liveCalls[0].filters, {});
  assert.ok("signal" in liveCalls[0] && "fetchImpl" in liveCalls[0]);
  assert.equal(buildCalls.length, 1);
  assert.ok(buildCalls[0].scheme.concepts.length > 0);
  assert.equal(buildCalls[0].scheme.snapshotId, SNAPSHOT_ID);

  assert.equal(state.publishCalls.length, 1);
  const publish = state.publishCalls[0].payload;
  assert.deepEqual(
    publish.nodes.map((node) => node.nodeId).sort(),
    [liveDatasetId, liveDistributionId].sort()
  );
  assert.ok(publish.nodes.every((node) => node.origin === "live" && node.indexed === false && node.searchedLive === true));
  assert.deepEqual(
    publish.edges.map((edge) => edge.edgeId).sort(),
    ["e_live_has_distribution", "e_live_maps_indexed_concept"]
  );
  assert.equal(publish.caps.ttlSeconds, 900);
  assert.equal(publish.sourceOutcomes[0].source, "data.gov");
  assert.equal(publish.sourceOutcomes[0].status, "ok");
  assert.ok(!JSON.stringify(publish).includes("experimental unemployment figures"));

  assert.equal(result.snapshot.overlay.id, OVERLAY_ID);
  assert.equal(result.snapshot.handle, `s1.${SNAPSHOT_ID}.${OVERLAY_ID}`);
  assert.equal(result.snapshot.overlay.nodeCount, 2);
  assert.equal(result.snapshot.overlay.edgeCount, 2);

  const liveHit = result.results.find((hit) => hit.nodeId === liveDatasetId);
  assert.ok(liveHit, "live node should be ranked into results");
  assert.equal(liveHit.origin, "live");
  assert.equal(liveHit.indexed, false);
  assert.equal(liveHit.searchedLive, true);
  assert.equal(liveHit.source, "data.gov");
  assert.ok(result.results.some((hit) => hit.nodeId === "distribution:data.gov:unemployment"));

  const dataGovSource = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGovSource.live.status, "ok");
  assert.equal(dataGovSource.live.hits, 2);
  assert.equal(dataGovSource.live.added, 2);
  assert.equal(dataGovSource.searchedLive, true);
  assert.ok(dataGovSource.hits >= 2);

  // get_node delegates to the injected detail handler with the shared store.
  const directService = createNodeService({}, {}, {
    store: {
      current: async () => result.snapshot,
      docs: async () => [],
      detail: async () => null,
      publish: async () => null,
    },
    getNode,
    liveSearch: false,
  });
  const detailResult = await directService.get_node({
    nodeId: liveDatasetId,
    snapshot: result.snapshot.handle,
  });
  assert.equal(detailResult.stub, true);
  assert.equal(getNodeCalls.length, 1);
  assert.equal(getNodeCalls[0].args.nodeId, liveDatasetId);
  assert.equal(getNodeCalls[0].args.snapshot, result.snapshot.handle);
  assert.equal(typeof getNodeCalls[0].store.detail, "function");
});

test("service: failed overlay publication omits live hits, keeps indexed hits, and discloses overlay-unavailable", async () => {
  const liveNode = {
    nodeId: "dataset:data.gov:overlay-fail",
    kind: "dataset",
    label: "Overlay failure live node",
    labelLang: "en",
    source: "data.gov",
    doc: {
      nodeId: "dataset:data.gov:overlay-fail",
      kind: "dataset",
      label: "Overlay failure live node",
      labelLang: "en",
      text: "unemployment experimental overlay failure",
      conceptIds: ["measure:unemployment-rate"],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
    },
  };
  const liveSearch = async () => ({
    records: [{ key: "data.gov:overlay-fail" }],
    sources: [{ source: "data.gov", status: "ok", hits: 1, added: 1, reason: null }],
    gaps: ["sample-partial"],
  });
  const buildGraph = () => ({
    nodes: [liveNode],
    edges: [],
  });
  const { tools } = makeService({
    storeOptions: { publishImpl: null },
    options: { liveSearch, buildGraph, forceLive: true },
  });
  const result = await tools.search_nodes({ query: "experimental unemployment rate", limit: 50 });
  assert.equal(result.snapshot.overlay, null);
  assert.equal(result.snapshot.handle, SNAPSHOT_HANDLE);
  assert.ok(!result.results.some((hit) => hit.nodeId === liveNode.nodeId));
  assert.ok(result.results.some((hit) => hit.nodeId === "distribution:data.gov:unemployment"));
  assert.ok(result.gaps.includes("overlay-unavailable"));
  assert.ok(result.gaps.includes("sample-partial"));
  assert.equal(result.page.capReasons.includes("overlay-unavailable"), true);
  const dataGov = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGov.live.added, 0);
  assert.equal(dataGov.live.reason, "overlay-unavailable");
});

test("service: ranking caps and concept-resolution caps surface as gaps and lower-bound totals", async () => {
  const tokens = Array.from({ length: 40 }, (_, i) => `token${i}`).join(" ");
  const docs = [
    {
      nodeId: "dataset:open.canada.ca:tokens",
      kind: "dataset",
      label: "Token dataset",
      labelLang: "en",
      text: "token0 token31",
      conceptIds: [],
      source: "open.canada.ca",
      origin: "index",
      indexed: true,
      searchedLive: false,
    },
  ];
  const { tools } = makeService({
    storeOptions: {
      snapshot: baseSnapshot({ sources: [] }),
      docs,
    },
    options: { resolveConcepts: () => Array.from({ length: 20 }, (_, i) => `measure:cap-${i}`) },
  });
  const result = await tools.search_nodes({ query: tokens, limit: 10 });
  assert.ok(result.gaps.includes("query-token-cap"));
  assert.ok(result.gaps.includes("concept-resolution-cap"));
  assert.equal(result.page.totalMatchedIsLowerBound, true);
  assert.equal(result.page.truncated, true);
  assert.equal(result.results[0].nodeId, "dataset:open.canada.ca:tokens");
  // Missing configured sources are visible with an index gap, never silently omitted.
  const missing = result.sources.find((source) => source.source === "statcan");
  assert.equal(missing.indexStatus, "missing");
  assert.equal(missing.indexed, false);
  assert.ok(missing.gaps.includes("index-gap"));
});

test("service: oversized live overlay is truncated by whole records with gap and no dangling edges", async () => {
  const records = [];
  for (let index = 0; index < 8; index += 1) {
    const id = `data.gov:trunc-${index}`;
    const distId = `data.gov:trunc-dist-${index}`;
    records.push({
      datasetId: `dataset:${id}`,
      distId: `distribution:${distId}`,
      nodes: [
        {
          nodeId: `dataset:${id}`,
          kind: "dataset",
          label: `Truncated live dataset ${index}`,
          labelLang: "en",
          source: "data.gov",
          identity: { recordKey: id },
          attributes: { recordKey: id, record: { key: id, title: `Truncated ${index}` } },
          doc: {
            nodeId: `dataset:${id}`,
            kind: "dataset",
            label: `Truncated live dataset ${index}`,
            labelLang: "en",
            text: `truncated experimental unemployment ${index}`,
            conceptIds: ["measure:unemployment-rate"],
            source: "data.gov",
            origin: "live",
            indexed: false,
            searchedLive: true,
          },
        },
        {
          nodeId: `distribution:${distId}`,
          kind: "distribution",
          label: `Truncated live distribution ${index}`,
          labelLang: "en",
          source: "data.gov",
          identity: { recordKey: id, distributionKey: distId },
          attributes: { recordKey: id, distribution: { key: distId, title: `Truncated ${index} CSV` } },
          doc: {
            nodeId: `distribution:${distId}`,
            kind: "distribution",
            label: `Truncated live distribution ${index}`,
            labelLang: "en",
            text: `truncated experimental unemployment ${index} csv`,
            conceptIds: ["measure:unemployment-rate"],
            source: "data.gov",
            origin: "live",
            indexed: false,
            searchedLive: true,
          },
        },
      ],
    });
  }
  const edges = [];
  for (const record of records) {
    edges.push({
      edgeId: `e_has_${record.distId}`,
      type: "has_distribution",
      from: { nodeId: record.datasetId, kind: "dataset", label: "d" },
      to: { nodeId: record.distId, kind: "distribution", label: "x" },
    });
    edges.push({
      edgeId: `e_in_${record.distId}`,
      type: "in_dataset",
      from: { nodeId: record.distId, kind: "distribution", label: "x" },
      to: { nodeId: record.datasetId, kind: "dataset", label: "d" },
    });
    edges.push({
      edgeId: `e_map_${record.datasetId}`,
      type: "maps_to",
      relation: "same",
      from: { nodeId: record.datasetId, kind: "dataset", label: "d" },
      to: { nodeId: "concept:measure:unemployment-rate", kind: "concept", label: "unemployment rate" },
      evidence: EV_UNEMPLOYMENT,
    });
  }
  // Cross-record edge to a record that will be omitted must not become dangling.
  edges.push({
    edgeId: "e_cross_omitted",
    type: "related",
    from: { nodeId: records[0].datasetId, kind: "dataset", label: "d" },
    to: { nodeId: records[7].distId, kind: "distribution", label: "x" },
  });
  const liveSearch = async () => ({
    records: records.map((record) => ({ key: record.datasetId.replace(/^dataset:/, "") })),
    sources: [{ source: "data.gov", status: "ok", hits: 8, added: 8, reason: null }],
    gaps: [],
  });
  const buildGraph = () => ({ nodes: records.flatMap((record) => record.nodes), edges });
  const { tools, state } = makeService({
    options: {
      liveSearch,
      buildGraph,
      forceLive: true,
      caps: { nodes: 4, edges: 4, bytes: LIMITS.overlayBytes, ttlSeconds: LIMITS.overlaySeconds },
    },
  });
  const result = await tools.search_nodes({ query: "truncated experimental unemployment", limit: 50 });
  assert.ok(result.snapshot.overlay);
  assert.ok(result.snapshot.overlay.nodeCount <= 4);
  assert.ok(result.snapshot.overlay.edgeCount <= 4);
  assert.ok(result.gaps.includes("overlay-truncated"));
  assert.equal(result.page.totalMatchedIsLowerBound, true);
  assert.equal(result.page.truncated, true);
  const payload = state.publishCalls[0].payload;
  const publishedIds = new Set(payload.nodes.map((node) => node.nodeId));
  const indexedIds = new Set(BASE_DOCS.map((doc) => doc.nodeId));
  for (const edge of payload.edges) {
    assert.ok(
      publishedIds.has(edge.from.nodeId) || indexedIds.has(edge.from.nodeId),
      `dangling from ${edge.from.nodeId}`
    );
    assert.ok(
      publishedIds.has(edge.to.nodeId) || indexedIds.has(edge.to.nodeId),
      `dangling to ${edge.to.nodeId}`
    );
  }
  assert.ok(!payload.edges.some((edge) => edge.edgeId === "e_cross_omitted"));
  for (const record of records) {
    const hasDataset = publishedIds.has(record.datasetId);
    const hasDist = publishedIds.has(record.distId);
    assert.equal(hasDataset, hasDist, "record nodes must stay together");
  }
  const dataGov = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGov.live.reason, "overlay-truncated");
  assert.ok(dataGov.live.added < 8);
});

test("service: declared sampled or stale portals get one live supplement even with a metadata match", async () => {
  for (const gap of ["sample-partial", "stale", "source-drops"]) {
    const snapshot = baseSnapshot();
    snapshot.sources[0].gaps = [gap];
    let calls = 0;
    const { tools } = makeService({ storeOptions: { snapshot }, options: {
      liveSearch: async () => { calls++; return { records: [], sources: [], gaps: [] }; },
    } });
    await tools.search_nodes({ query: "experimental unemployment figures", limit: 10 });
    assert.equal(calls, 1, gap);
  }
});

test("service: existing answer candidate suppresses constant live work unless a contract trigger fires", async () => {
  let calls = 0;
  const liveSearch = async () => {
    calls += 1;
    return { records: [], sources: [], gaps: [] };
  };
  const { tools } = makeService({ options: { liveSearch } });
  const answer = await tools.search_nodes({ query: "experimental unemployment figures", limit: 10 });
  assert.ok(answer.results.some((hit) => hit.nodeId === "distribution:data.gov:unemployment"));
  assert.equal(calls, 0);
  // No evidence-backed candidate for Germany in the fixture, so live still runs.
  const noAnswer = await tools.search_nodes({ query: "Germany", limit: 10 });
  assert.ok(noAnswer.results.length > 0);
  assert.equal(calls, 1);
});

test("service: cross-source live duplicates reconcile via shared identity keys before overlay", async () => {
  const extraIndexed = {
    nodeId: "distribution:socrata:emf8-vmuy",
    kind: "distribution",
    label: "Nova Scotia baby names",
    labelLang: "en",
    text: "Nova Scotia baby names given name girls count",
    conceptIds: ["measure:name-count"],
    source: "open.canada.ca",
    origin: "index",
    indexed: true,
    searchedLive: false,
    format: "CSV",
    language: "en",
    licenceClaim: { status: "confirmed-open" },
    distributionKey: "socrata:emf8-vmuy",
    recordKey: "open.canada.ca:ns-names",
  };
  const liveDatasetId = "dataset:data.gov:live-baby-names";
  const liveDistributionId = "distribution:data.gov:live-baby-names:csv";
  const liveDataset = {
    nodeId: liveDatasetId,
    kind: "dataset",
    label: "Nova Scotia baby names mirror",
    labelLang: "en",
    source: "data.gov",
    identity: { recordKey: "data.gov:live-baby-names" },
    attributes: {
      recordKey: "data.gov:live-baby-names",
      record: {
        key: "data.gov:live-baby-names",
        source: "data.gov",
        publisherId: "ns-names",
        landing: "https://catalog.data.gov/dataset/live-baby-names",
        licenceClaim: { status: "confirmed-open", rawId: "data-gov-license" },
        provenance: [
          {
            source: "data.gov",
            rawSourcePath: "https://catalog.data.gov/dataset/live-baby-names",
            publisherId: "ns-names",
            licenceClaim: { status: "confirmed-open", rawId: "data-gov-license" },
            harvestedAt: NOW,
          },
        ],
      },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId: liveDatasetId,
      kind: "dataset",
      label: "Nova Scotia baby names mirror",
      labelLang: "en",
      text: "Nova Scotia baby names mirror given name girls count",
      conceptIds: ["measure:name-count"],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
    },
  };
  const liveDistribution = {
    nodeId: liveDistributionId,
    kind: "distribution",
    label: "Nova Scotia baby names mirror CSV",
    labelLang: "en",
    source: "data.gov",
    identity: {
      recordKey: "data.gov:live-baby-names",
      distributionKey: "data.gov:live-baby-names:csv",
    },
    attributes: {
      recordKey: "data.gov:live-baby-names",
      distributionKey: "data.gov:live-baby-names:csv",
      distribution: {
        key: "data.gov:live-baby-names:csv",
        recordKey: "data.gov:live-baby-names",
        title: "Nova Scotia baby names mirror CSV",
        format: "CSV",
        url: "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv",
        accessUrl: null,
        licenceClaim: { status: "unknown", rawId: "mirror-unknown" },
      },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId: liveDistributionId,
      kind: "distribution",
      label: "Nova Scotia baby names mirror CSV",
      labelLang: "en",
      text: "Nova Scotia baby names mirror CSV given name girls",
      conceptIds: ["measure:name-count"],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
    },
  };
  const edges = [
    {
      edgeId: "e_live_dup_has_dist",
      type: "has_distribution",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "mirror" },
      to: { nodeId: liveDistributionId, kind: "distribution", label: "mirror CSV" },
    },
    {
      edgeId: "e_live_dup_in_dataset",
      type: "in_dataset",
      from: { nodeId: liveDistributionId, kind: "distribution", label: "mirror CSV" },
      to: { nodeId: liveDatasetId, kind: "dataset", label: "mirror" },
    },
    {
      edgeId: "e_live_dup_maps",
      type: "maps_to",
      relation: "same",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "mirror" },
      to: { nodeId: "concept:measure:name-count", kind: "concept", label: "name count" },
      evidence: EV_DESCRIPTION,
    },
  ];
  const liveSearch = async () => ({
    records: [{ key: "data.gov:live-baby-names" }],
    sources: [{ source: "data.gov", status: "ok", hits: 1, added: 1, duplicates: 0, reason: null }],
    gaps: [],
  });
  const buildGraph = () => ({ nodes: [liveDataset, liveDistribution], edges });
  const { tools, state } = makeService({
    storeOptions: { docs: [...BASE_DOCS, extraIndexed] },
    options: { liveSearch, buildGraph, forceLive: true },
  });

  const result = await tools.search_nodes({ query: "baby names", limit: 50 });
  assert.equal(state.publishCalls.length, 0, "fully duplicate live graph needs no overlay");
  assert.equal(result.snapshot.overlay, null);
  assert.equal(result.snapshot.handle, SNAPSHOT_HANDLE);
  const ids = result.results.map((hit) => hit.nodeId);
  assert.ok(ids.includes("dataset:open.canada.ca:ns-names"));
  assert.ok(ids.includes("distribution:socrata:emf8-vmuy"));
  assert.equal(ids.includes(liveDatasetId), false);
  assert.equal(ids.includes(liveDistributionId), false);
  assert.equal(ids.filter((id) => id === "dataset:open.canada.ca:ns-names").length, 1);
  const indexedIds = new Set([...BASE_DOCS, extraIndexed].map((doc) => doc.nodeId));
  assert.ok(ids.every((id) => indexedIds.has(id)));

  const dataGov = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGov.live.status, "ok");
  assert.equal(dataGov.live.hits, 1);
  assert.equal(dataGov.live.added, 0);
  assert.equal(dataGov.live.duplicates, 1);
  // Indexed metadata and claims are untouched by the live mirror.
  const indexedDataset = state.docs.find((doc) => doc.nodeId === "dataset:open.canada.ca:ns-names");
  assert.deepEqual(indexedDataset.licenceClaim, { status: "confirmed-open" });
});

test("service: landing URL hash and DOI identities reconcile across source-prefixed keys", async () => {
  const landing = "https://catalog.example.org/dataset/population-totals";
  const urlHashKey = identityRecordKey("open.canada.ca", landing);
  const doiKey = "data.europa.eu:10.1234/abc.123";
  const docs = [
    {
      nodeId: `dataset:${urlHashKey}`,
      kind: "dataset",
      label: "Population totals",
      labelLang: "en",
      text: "population totals census residents",
      conceptIds: [],
      source: "open.canada.ca",
      origin: "index",
      indexed: true,
      searchedLive: false,
      recordKey: urlHashKey,
    },
    {
      nodeId: `dataset:${doiKey}`,
      kind: "dataset",
      label: "Population totals DOI",
      labelLang: "en",
      text: "population totals census residents doi",
      conceptIds: [],
      source: "data.europa.eu",
      origin: "index",
      indexed: true,
      searchedLive: false,
      recordKey: doiKey,
    },
  ];
  const liveUrlId = "dataset:data.gov:mirror-population";
  const liveDoiId = "dataset:data.gov:mirror-population-doi";
  const makeLiveDataset = (nodeId, key, extraRecord, text) => ({
    nodeId,
    kind: "dataset",
    label: "Population totals mirror",
    labelLang: "en",
    source: "data.gov",
    identity: { recordKey: key },
    attributes: {
      recordKey: key,
      record: {
        key,
        source: "data.gov",
        publisherId: key,
        ...extraRecord,
      },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId,
      kind: "dataset",
      label: "Population totals mirror",
      labelLang: "en",
      text,
      conceptIds: [],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
    },
  });
  const liveNodes = [
    makeLiveDataset(
      liveUrlId,
      "data.gov:mirror-population",
      { landing: `${landing}?utm_source=mirror#section` },
      "population totals census residents mirror url"
    ),
    makeLiveDataset(
      liveDoiId,
      "data.gov:mirror-population-doi",
      { doi: "https://doi.org/10.1234/ABC.123" },
      "population totals census residents mirror doi"
    ),
  ];
  const liveSearch = async () => ({
    records: liveNodes.map((node) => ({ key: node.attributes.recordKey })),
    sources: [{ source: "data.gov", status: "ok", hits: 2, added: 2, duplicates: 0, reason: null }],
    gaps: [],
  });
  const buildGraph = () => ({ nodes: liveNodes, edges: [] });
  const { tools, state } = makeService({
    storeOptions: { docs },
    options: { liveSearch, buildGraph, forceLive: true },
  });

  const result = await tools.search_nodes({ query: "population totals", limit: 50 });
  assert.equal(state.publishCalls.length, 0);
  const ids = result.results.map((hit) => hit.nodeId);
  assert.ok(ids.includes(`dataset:${urlHashKey}`));
  assert.ok(ids.includes(`dataset:${doiKey}`));
  assert.equal(ids.includes(liveUrlId), false);
  assert.equal(ids.includes(liveDoiId), false);
  const dataGov = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGov.live.added, 0);
  assert.equal(dataGov.live.duplicates, 2);
});

test("service: reconciled live duplicate keeps new linked distribution attached to indexed dataset and paginates", async () => {
  const liveDatasetId = "dataset:data.gov:live-baby-json";
  const liveDistributionId = "distribution:data.gov:live-baby-json:json";
  const liveDataset = {
    nodeId: liveDatasetId,
    kind: "dataset",
    label: "Nova Scotia baby names JSON mirror",
    labelLang: "en",
    source: "data.gov",
    identity: { recordKey: "data.gov:live-baby-json" },
    attributes: {
      recordKey: "data.gov:live-baby-json",
      record: {
        key: "data.gov:live-baby-json",
        source: "data.gov",
        publisherId: "ns-names",
        landing: "https://catalog.data.gov/dataset/live-baby-json",
        licenceClaim: { status: "confirmed-open", rawId: "data-gov-license" },
      },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId: liveDatasetId,
      kind: "dataset",
      label: "Nova Scotia baby names JSON mirror",
      labelLang: "en",
      text: "Nova Scotia baby names JSON mirror given name girls",
      conceptIds: ["measure:name-count"],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
      licenceClaim: { status: "confirmed-open", rawId: "data-gov-license" },
    },
  };
  const liveDistribution = {
    nodeId: liveDistributionId,
    kind: "distribution",
    label: "Nova Scotia baby names new JSON",
    labelLang: "en",
    source: "data.gov",
    identity: {
      recordKey: "data.gov:live-baby-json",
      distributionKey: "data.gov:live-baby-json:json",
    },
    attributes: {
      recordKey: "data.gov:live-baby-json",
      distributionKey: "data.gov:live-baby-json:json",
      distribution: {
        key: "data.gov:live-baby-json:json",
        recordKey: "data.gov:live-baby-json",
        title: "Nova Scotia baby names new JSON",
        format: "JSON",
        language: "en",
        url: "https://data.gov/new-baby-file.json",
        accessUrl: null,
        licenceClaim: { status: "unknown", rawId: "gov-unknown", rawLabel: "Government terms" },
      },
    },
    provenance: {
      basis: "declared",
      source: "data.gov",
      sourcePath: "live-search",
      licenceClaim: { status: "unknown", rawId: "gov-unknown" },
    },
    doc: {
      nodeId: liveDistributionId,
      kind: "distribution",
      label: "Nova Scotia baby names new JSON",
      labelLang: "en",
      text: "Nova Scotia baby names JSON new resource given name girls",
      conceptIds: ["measure:name-count"],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
      format: "JSON",
      language: "en",
      licenceClaim: { status: "unknown", rawId: "gov-unknown", rawLabel: "Government terms" },
    },
  };
  const edges = [
    {
      edgeId: "e_live_new_has_dist",
      type: "has_distribution",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "mirror" },
      to: { nodeId: liveDistributionId, kind: "distribution", label: "new JSON" },
    },
    {
      edgeId: "e_live_new_in_dataset",
      type: "in_dataset",
      from: { nodeId: liveDistributionId, kind: "distribution", label: "new JSON" },
      to: { nodeId: liveDatasetId, kind: "dataset", label: "mirror" },
    },
    {
      edgeId: "e_live_new_maps",
      type: "maps_to",
      relation: "same",
      from: { nodeId: liveDatasetId, kind: "dataset", label: "mirror" },
      to: { nodeId: "concept:measure:name-count", kind: "concept", label: "name count" },
      evidence: EV_DESCRIPTION,
    },
  ];
  const liveSearch = async () => ({
    records: [{ key: "data.gov:live-baby-json" }],
    sources: [{ source: "data.gov", status: "ok", hits: 1, added: 1, duplicates: 0, reason: null }],
    gaps: [],
  });
  const buildGraph = () => ({ nodes: [liveDataset, liveDistribution], edges });
  const { tools, state, store } = makeService({
    options: { liveSearch, buildGraph, forceLive: true },
  });

  const result = await tools.search_nodes({ query: "baby names", limit: 2 });
  assert.equal(state.publishCalls.length, 1);
  const payload = state.publishCalls[0].payload;
  assert.deepEqual(
    payload.nodes.map((node) => node.nodeId),
    [liveDistributionId]
  );
  assert.equal(payload.nodes[0].attributes.distribution.licenceClaim.status, "unknown");
  assert.equal(payload.nodes[0].attributes.distribution.licenceClaim.rawId, "gov-unknown");
  assert.deepEqual(payload.sourceOutcomes[0].duplicates, 1);
  assert.equal(payload.sourceOutcomes[0].added, 0);
  assert.deepEqual(
    payload.edges.map((edge) => edge.edgeId).sort(),
    ["e_live_new_has_dist", "e_live_new_in_dataset"]
  );
  const hasDist = payload.edges.find((edge) => edge.edgeId === "e_live_new_has_dist");
  assert.equal(hasDist.from.nodeId, "dataset:open.canada.ca:ns-names");
  assert.equal(hasDist.to.nodeId, liveDistributionId);
  const inDataset = payload.edges.find((edge) => edge.edgeId === "e_live_new_in_dataset");
  assert.equal(inDataset.from.nodeId, liveDistributionId);
  assert.equal(inDataset.to.nodeId, "dataset:open.canada.ca:ns-names");
  assert.equal(result.snapshot.overlay.nodeCount, 1);
  assert.equal(result.snapshot.overlay.edgeCount, 2);

  const firstPageIds = result.results.map((hit) => hit.nodeId);
  assert.equal(firstPageIds.includes(liveDatasetId), false);
  assert.equal(firstPageIds.includes(liveDistributionId), true);

  // Linked detail on the immutable indexed dataset reaches the new live
  // distribution through the reconciled overlay edge.
  const mergedDocs = await store.docs(result.snapshot);
  const indexedDatasetDoc = mergedDocs.find((doc) => doc.nodeId === "dataset:open.canada.ca:ns-names");
  assert.ok(indexedDatasetDoc.neighbors.some((edge) => edge.edgeId === "e_live_new_has_dist"));

  // Gap-free cursor pagination over the reconciled overlay: no duplicate or
  // missing ranks across pages.
  const seenIds = new Set();
  const seenCounts = new Map();
  const seenRanks = [];
  let response = result;
  while (true) {
    for (const hit of response.results) {
      assert.equal(seenIds.has(hit.nodeId), false, `duplicate hit ${hit.nodeId}`);
      seenIds.add(hit.nodeId);
      seenCounts.set(hit.nodeId, (seenCounts.get(hit.nodeId) || 0) + 1);
      seenRanks.push(hit.rank);
    }
    if (!response.page.nextCursor) break;
    response = await tools.search_nodes({
      query: "baby names",
      limit: 2,
      cursor: response.page.nextCursor,
    });
  }
  assert.deepEqual(seenRanks, seenRanks.map((_, i) => i + 1));
  assert.equal(seenIds.has(liveDatasetId), false);
  assert.equal(seenIds.has(liveDistributionId), true);
  assert.equal(seenCounts.get("dataset:open.canada.ca:ns-names"), 1);
  assert.equal(response.page.totalMatched, seenRanks.length);
  const dataGov = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGov.live.added, 0);
  assert.equal(dataGov.live.duplicates, 1);
});

test("service: optional prebuilt identity lookup reconciles bounded keys without phantom targets", async () => {
  const indexedId = "dataset:open.canada.ca:opaque-123";
  const docs = [
    {
      nodeId: indexedId,
      kind: "dataset",
      label: "Mystery census population",
      labelLang: "en",
      text: "mystery census population residents",
      conceptIds: [],
      source: "open.canada.ca",
      origin: "index",
      indexed: true,
      searchedLive: false,
      recordKey: "open.canada.ca:opaque-123",
    },
  ];
  const liveMatchedId = "dataset:data.gov:mirror-opaque";
  const liveGhostId = "dataset:data.gov:mirror-ghost";
  const makeLive = (nodeId, key, publisherId, text) => ({
    nodeId,
    kind: "dataset",
    label: "Mystery census population mirror",
    labelLang: "en",
    source: "data.gov",
    identity: { recordKey: key },
    attributes: {
      recordKey: key,
      record: { key, source: "data.gov", publisherId, landing: `https://mirror.example/${key}` },
    },
    provenance: { basis: "declared", source: "data.gov", sourcePath: "live-search" },
    doc: {
      nodeId,
      kind: "dataset",
      label: "Mystery census population mirror",
      labelLang: "en",
      text,
      conceptIds: [],
      source: "data.gov",
      origin: "live",
      indexed: false,
      searchedLive: true,
    },
  });
  const liveNodes = [
    makeLive(liveMatchedId, "data.gov:mirror-opaque", "shared-key", "mystery census population mirror shared"),
    makeLive(liveGhostId, "data.gov:mirror-ghost", "ghost-key", "mystery census population mirror phantom"),
  ];
  const liveSearch = async () => ({
    records: liveNodes.map((node) => ({ key: node.attributes.recordKey })),
    sources: [{ source: "data.gov", status: "ok", hits: 2, added: 2, duplicates: 0, reason: null }],
    gaps: [],
  });
  const buildGraph = () => ({ nodes: liveNodes, edges: [] });
  const lookupCalls = [];
  const { tools, state } = makeService({
    storeOptions: { docs },
    options: {
      liveSearch,
      buildGraph,
      forceLive: true,
      identityLookup: async (snapshot) => {
        lookupCalls.push(snapshot.handle);
        return {
          dataset: {
            "identifier:shared-key": indexedId,
            "identifier:ghost-key": "dataset:open.canada.ca:does-not-exist",
          },
        };
      },
    },
  });

  const result = await tools.search_nodes({ query: "mystery census population", limit: 50 });
  assert.deepEqual(lookupCalls, [SNAPSHOT_HANDLE]);
  const ids = result.results.map((hit) => hit.nodeId);
  assert.ok(ids.includes(indexedId));
  assert.equal(ids.includes(liveMatchedId), false);
  assert.equal(ids.includes(liveGhostId), true);
  assert.equal(ids.includes("dataset:open.canada.ca:does-not-exist"), false);
  assert.ok(state.publishCalls[0].payload.nodes.some((node) => node.nodeId === liveGhostId));
  const dataGov = result.sources.find((source) => source.source === "data.gov");
  assert.equal(dataGov.live.added, 1);
  assert.equal(dataGov.live.duplicates, 1);
});
