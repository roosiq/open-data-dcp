import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { retrieve } from "../src/questions/retrieve.js";
import { planQuestion } from "../src/questions/planner.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARD_DIR = path.join(ROOT, "public", "index", "v1", "shards");

const SNAPSHOT = Object.freeze({
  handle: "s1.idx-v1-3f9a2c1b7d4e5f60",
  snapshotId: "idx-v1-3f9a2c1b7d4e5f60",
  indexVersion: "v1",
  generatedAt: "2026-12-29T02:18:07.136Z",
  ontologyVersion: "1.0.0",
  immutableIndexed: true,
  overlay: null,
});

let recordCacheAll = null;

function allRecords() {
  if (recordCacheAll) return recordCacheAll;
  const records = [];
  for (const file of readdirSync(SHARD_DIR).filter((f) => f.endsWith(".json")).sort()) {
    const shard = JSON.parse(readFileSync(path.join(SHARD_DIR, file), "utf8"));
    assert.ok(Array.isArray(shard.records), `${file} has records`);
    records.push(...shard.records);
  }
  recordCacheAll = records;
  return records;
}

function rec(key) {
  const found = allRecords().find((r) => r.key === key);
  assert.ok(found, `real harvested record missing: ${key}`);
  return found;
}

function hasSameConcept(mappings, type, conceptId) {
  return (mappings?.[type] ?? []).some(
    (m) => m.relation === "same" && m.conceptId === conceptId &&
      typeof m.evidence?.quote === "string" && m.evidence.quote.trim()
  );
}

function pickDist(record, predicate, desc) {
  const dist = record.distributions.find(predicate);
  assert.ok(dist, `missing distribution on ${record.key}: ${desc}`);
  return dist;
}

function makeHit(record, distribution = null, overrides = {}) {
  const nodeId = distribution
    ? `distribution:${distribution.key}`
    : `dataset:${record.key}`;
  return {
    nodeId,
    kind: distribution ? "distribution" : "dataset",
    label: distribution?.title || record.title,
    labelLang: record.language ?? "en",
    rank: 1,
    why: { branches: { lexical: null, semantic: null, graph: null }, rrf: { k: 60, score: 0.01 } },
    source: record.source,
    origin: "index",
    indexed: true,
    searchedLive: false,
    ...overrides,
  };
}

function defaultSources(records) {
  const map = new Map();
  for (const record of records) {
    if (!map.has(record.source)) {
      map.set(record.source, {
        source: record.source,
        indexed: true,
        searchedLive: false,
        indexStatus: "complete",
        exhaustive: true,
        sampled: 0,
        catalogTotal: 0,
        harvestedAt: record.harvestedAt ?? null,
        hits: 0,
        gaps: [],
        live: { status: "not-attempted", hits: 0, added: 0, reason: null },
      });
    }
    const entry = map.get(record.source);
    entry.sampled += 1;
    entry.catalogTotal += 1;
    entry.hits += 1;
    if (!entry.harvestedAt && record.harvestedAt) entry.harvestedAt = record.harvestedAt;
  }
  return [...map.values()];
}

function datasetDetail(record) {
  const nodeId = `dataset:${record.key}`;
  return {
    version: 1,
    tool: "get_node",
    snapshot: SNAPSHOT,
    node: {
      nodeId,
      kind: "dataset",
      label: record.title,
      labelLang: record.language ?? null,
      origin: "index",
      source: record.source,
      indexed: true,
      searchedLive: false,
      attributes: { record, recordKey: record.key },
      provenance: {
        basis: "declared",
        source: record.source,
        sourcePath: record.rawSourcePath ?? null,
        harvestedAt: record.harvestedAt ?? null,
      },
      mappings: null,
    },
    relationships: {
      edges: [],
      counts: { outbound: 0, inbound: 0, total: 0, byType: {}, unresolvedMappings: 0, unresolvedRelations: 0 },
      unresolved: [],
      page: { pageLimit: 100, returned: 0, nextCursor: null, pageTruncated: false },
      ordering: "direction(outbound,inbound),typeRank,otherNodeId,edgeId",
      depth: 1,
      recursive: false,
    },
    completeness: {
      scope: "published-snapshot",
      relationshipsComplete: true,
      pageTruncated: false,
      coverage: [],
      caveat: "Test fixture detail for a real harvested record.",
    },
  };
}

function distributionDetail(record, distribution) {
  const nodeId = `distribution:${distribution.key}`;
  const datasetNodeId = `dataset:${record.key}`;
  return {
    version: 1,
    tool: "get_node",
    snapshot: SNAPSHOT,
    node: {
      nodeId,
      kind: "distribution",
      label: distribution.title || record.title,
      labelLang: distribution.language ?? record.language ?? null,
      origin: "index",
      source: record.source,
      indexed: true,
      searchedLive: false,
      attributes: {
        distribution,
        distributionKey: distribution.key,
        recordKey: record.key,
      },
      provenance: {
        basis: "declared",
        source: record.source,
        sourcePath: record.rawSourcePath ?? null,
        harvestedAt: record.harvestedAt ?? null,
      },
      mappings: null,
    },
    relationships: {
      edges: [
        {
          edgeId: `e_test_${distribution.key}`,
          direction: "outbound",
          type: "in_dataset",
          from: { nodeId, kind: "distribution", label: distribution.title || record.title },
          to: { nodeId: datasetNodeId, kind: "dataset", label: record.title },
          status: "resolved",
          origin: "index",
          provenance: { basis: "declared", source: record.source, sourcePath: record.rawSourcePath ?? null },
        },
      ],
      counts: { outbound: 1, inbound: 0, total: 1, byType: { in_dataset: 1 }, unresolvedMappings: 0, unresolvedRelations: 0 },
      unresolved: [],
      page: { pageLimit: 100, returned: 1, nextCursor: null, pageTruncated: false },
      ordering: "direction(outbound,inbound),typeRank,otherNodeId,edgeId",
      depth: 1,
      recursive: false,
    },
    completeness: {
      scope: "published-snapshot",
      relationshipsComplete: true,
      pageTruncated: false,
      coverage: [],
      caveat: "Test fixture detail for a real harvested record.",
    },
  };
}

function makeTools({
  records,
  hits = [],
  sources = null,
  gaps = [],
  searchOverride = null,
  getNodeOverride = null,
} = {}) {
  const calls = { search: [], get: [] };
  const details = new Map();
  for (const record of records) {
    details.set(`dataset:${record.key}`, datasetDetail(record));
    for (const distribution of record.distributions ?? []) {
      details.set(`distribution:${distribution.key}`, distributionDetail(record, distribution));
    }
  }
  const orderedHits = hits.map((hit, index) => ({ ...hit, rank: index + 1 }));
  const responseSources = sources ?? defaultSources(records);

  async function search_nodes(args) {
    calls.search.push(args);
    if (typeof searchOverride === "function") return searchOverride(args);
    if (searchOverride && typeof searchOverride === "object") return searchOverride;
    return {
      version: 1,
      tool: "search_nodes",
      snapshot: SNAPSHOT,
      queryHash: "sha256:test-query-hash",
      results: orderedHits,
      page: {
        limit: args?.limit ?? 10,
        returned: orderedHits.length,
        totalMatched: orderedHits.length,
        totalMatchedIsLowerBound: false,
        nextCursor: null,
        truncated: false,
        capReasons: [],
      },
      sources: responseSources,
      gaps,
    };
  }

  async function get_node(args) {
    calls.get.push(args);
    if (typeof getNodeOverride === "function") {
      const override = await getNodeOverride(args);
      if (override !== undefined) return override;
    }
    const detail = details.get(args?.nodeId);
    if (!detail) {
      const error = new Error("node not found");
      error.code = "node-not-found";
      error.status = 404;
      throw error;
    }
    return detail;
  }

  return { search_nodes, get_node, calls };
}

function assertStatusShape(candidate) {
  assert.deepEqual(Object.keys(candidate.status).sort(), [
    "indexed",
    "queryable",
    "reachable",
    "reasons",
    "searchedLive",
  ]);
  assert.deepEqual(candidate.searchStatus, candidate.status);
  assert.equal(candidate.status.reachable, null);
  assert.notEqual(candidate.status.queryable, true, "metadata retrieval can never be queryable=true");
  assert.ok(Array.isArray(candidate.status.reasons));
}

function freshNow(record) {
  return Date.parse(record.harvestedAt) + 1000;
}

function cloneRecord(record, {
  key,
  distKey,
  source = null,
  licenceStatus = null,
} = {}) {
  const copy = structuredClone(record);
  copy.key = key ?? `${record.key}:clone`;
  if (source) copy.source = source;
  copy.distributions = (copy.distributions ?? []).slice(0, 1);
  const dist = copy.distributions[0];
  dist.key = distKey ?? `${copy.key}:dist0`;
  dist.recordKey = copy.key;
  if (source) dist.licenceClaim = { ...(dist.licenceClaim ?? {}), source };
  if (licenceStatus) {
    dist.licenceClaim = {
      ...(dist.licenceClaim ?? {}),
      status: licenceStatus,
      commercial: licenceStatus === "confirmed-open" ? true : dist.licenceClaim?.commercial ?? null,
      evidenceUrl:
        licenceStatus === "confirmed-open"
          ? "https://example.gov/open-licence"
          : dist.licenceClaim?.evidenceUrl ?? null,
    };
    copy.licenceClaim = { ...(copy.licenceClaim ?? {}), status: licenceStatus };
  }
  return { record: copy, distribution: dist };
}

function setMeasureMapping(target, relation, conceptId, quote) {
  target.conceptMappings = target.conceptMappings ?? {};
  target.conceptMappings.measure = [
    {
      conceptType: "measure",
      relation,
      conceptId,
      evidence: {
        quote,
        quoteLanguage: "en",
        sourcePath: "title",
        retrievedAt: "2026-12-29T02:18:07.136Z",
      },
      confidenceRule: "lexicon-exact-v1",
    },
  ];
}

// ---------------------------------------------------------------------------
// T021 / T025 / T069: real harvested positive paths and exact scoring
// ---------------------------------------------------------------------------

test("T025: Eurostat Germany/France population gets exact weights, raw detail objects, multilingual evidence, and deterministic order", async () => {
  const euro = rec("registry:eurostat:demo_gind");
  const euroDist = euro.distributions[0];
  const french = rec("data.europa.eu:01_02_pop_residante_1900_2000-ssd");
  const frenchDist = french.distributions[0];
  const plan = planQuestion("Compare the population of Germany and France on 1 January 2023");

  assert.equal(plan.operation, "lookup");
  assert.deepEqual(plan.slots.measure, ["measure:population"]);
  assert.deepEqual(plan.slots.geography, ["geography:de", "geography:fr"]);
  assert.deepEqual(plan.slots.period, { kind: "date", year: 2023, month: 1, day: 1 });

  const make = () => makeTools({
    records: [euro, french],
    hits: [makeHit(euro, euroDist), makeHit(french, frenchDist)],
  });
  const tools = make();
  const res = await retrieve(plan, tools, {
    now: freshNow(euro),
    liveSearch: null,
  });

  const top = res.candidates[0];
  assert.equal(top.distribution.key, euroDist.key);
  assert.equal(top.record, euro);
  assert.equal(top.distribution, euroDist);
  assert.equal(top.recordKey, euro.key);
  assert.equal(top.distributionKey, euroDist.key);
  assert.equal(top.nodeId, `distribution:${euroDist.key}`);
  assert.equal(top.datasetNodeId, `dataset:${euro.key}`);
  assert.equal(top.snapshot, SNAPSHOT.handle);
  assert.equal(top.answerScore, 11.5, "measure 6 + geography 3 + period 2.5");
  assert.equal(top.discoveryScore, 11.5, "no record/credit boost when distribution satisfies every slot");
  assert.equal(top.licenceStatus, "confirmed-open");
  assert.equal(top.groupRank, 1);
  assertStatusShape(top);
  assert.deepEqual(top.status, {
    indexed: true,
    searchedLive: false,
    reachable: null,
    queryable: null,
    reasons: ["not-yet-validated"],
  });
  assert.ok(top.conceptEvidence.some(
    (e) => e.conceptType === "measure" && e.conceptId === "measure:population" && e.relation === "same"
  ));
  assert.ok(top.conceptEvidence.some(
    (e) => e.conceptType === "geography" && e.conceptId === "geography:fr" && e.quote === "FR"
  ));
  assert.ok(top.conceptEvidence.some(
    (e) => e.conceptType === "geography" && e.conceptId === "geography:de" && e.quote === "DE"
  ));

  // The Swiss canton dataset has evidence for population but no fixed
  // Germany/France geography mapping in the corrected graph; its record-level
  // "de"/"fr" matches were spurious. It must not enter a geography-scoped answer.
  assert.equal(
    res.candidates.some((c) => c.record.key === french.key),
    false,
    "unscoped dataset is filtered from a geography-scoped question"
  );

  // The same real record still proves multilingual evidence preservation when
  // geography is not part of the requested scope.
  const multilingualPlan = {
    operation: "lookup",
    slots: {
      measure: ["measure:population"],
      geography: [],
      period: null,
      dimensions: [],
      population: [],
      unit: [],
      rowMeaning: [],
      rank: null,
      filters: {},
    },
  };
  const multilingualResult = await retrieve(
    multilingualPlan,
    makeTools({ records: [french], hits: [makeHit(french, frenchDist)] }),
    { now: freshNow(french), liveSearch: null }
  );
  const frenchCandidate = multilingualResult.candidates.find(
    (c) => c.record.key === french.key
  );
  assert.ok(frenchCandidate);
  assert.equal(frenchCandidate.answerScore, 6, "measure population 6; no geography requested");
  const multilingual = frenchCandidate.conceptEvidence.find(
    (e) => e.conceptType === "measure" && e.conceptId === "measure:population"
  );
  assert.equal(multilingual.quote, "Population");
  assert.equal(multilingual.quoteLanguage, "fr", "original-language evidence quote preserved");

  assert.equal(tools.calls.search.length, 1, "one bounded shared search call");
  assert.equal(tools.calls.search[0].filters.kinds[0], "distribution");
  assert.ok(tools.calls.search[0].query.length <= 500);
  assert.ok(!tools.calls.search[0].query.includes("compare"), "no raw question text in search query");
  assert.ok(tools.calls.search[0].query.includes("population"));
  assert.ok(tools.calls.search[0].query.includes("germany"));
  assert.ok(tools.calls.get.some((c) => c.nodeId === `distribution:${euroDist.key}`));
  assert.ok(tools.calls.get.some((c) => c.nodeId === `dataset:${euro.key}`));
  assert.ok(tools.calls.get.every((c) => c.snapshot === SNAPSHOT.handle));
  assert.deepEqual(res.triggers, []);

  // Deterministic re-execution over the same snapshot/tools.
  const second = await retrieve(plan, make(), {
    now: freshNow(euro),
    liveSearch: null,
  });
  assert.deepEqual(second.candidates, res.candidates);

  // Multilingual canonical labels resolve through the ontology.
  const germanPlan = {
    operation: "lookup",
    slots: {
      measure: ["Bevölkerung"],
      geography: ["Deutschland"],
      period: null,
      dimensions: [],
      population: [],
      unit: [],
      rowMeaning: [],
      rank: null,
      filters: {},
    },
  };
  const multilingualLabelResult = await retrieve(
    germanPlan,
    makeTools({ records: [euro], hits: [makeHit(euro, euroDist)] }),
    { now: freshNow(euro), liveSearch: null }
  );
  assert.equal(multilingualLabelResult.candidates[0].answerScore, 9, "Bevölkerung/Deutschland canonicalise to population/Germany");
});

test("T025/T037: corrected graph excludes unrelated measures and treats variable-geography registry rows as scoped per row", async () => {
  const euro = rec("registry:eurostat:demo_gind");
  const euroDist = euro.distributions[0];

  // Eurostat's registry distribution has a per-row geo dimension; a country
  // not present in the limited example mappings (Spain) is still covered and
  // scoped by the actual geo column during validation.
  const spainPlan = planQuestion("What was the population of Spain on 1 January 2023?");
  assert.deepEqual(spainPlan.slots.geography, ["geography:es"]);
  const spainRes = await retrieve(
    spainPlan,
    makeTools({ records: [euro], hits: [makeHit(euro, euroDist)] }),
    { now: freshNow(euro), liveSearch: null }
  );
  assert.equal(spainRes.candidates[0].recordKey, euro.key);
  assert.equal(spainRes.candidates[0].answerScore, 11.5, "measure 6 + geography 3 + period 2.5");
  assert.equal(spainRes.triggers.includes("uncovered-geography"), false);

  // With a supported subject candidate present, a distribution whose only
  // measure mapping is a different measure is excluded rather than ranked by
  // its geography/period matches.
  const ns = rec("open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2");
  const nsDist = pickDist(ns, (d) => d.key === "socrata:emf8-vmuy", "socrata CSV");
  const unrelated = cloneRecord(ns, {
    key: "open.canada.ca:test-unrelated-measure",
    distKey: "test:dist-unrelated-measure",
  });
  setMeasureMapping(unrelated.distribution, "same", "measure:population", "population");
  setMeasureMapping(unrelated.record, "same", "measure:population", "population");
  const plan = planQuestion("What were the five most popular girls\u2019 names in Nova Scotia in 2024?");
  const res = await retrieve(plan, makeTools({
    records: [unrelated.record, ns],
    hits: [makeHit(unrelated.record, unrelated.distribution), makeHit(ns, nsDist)],
  }), { question: plan.interpretation, now: freshNow(ns), liveSearch: null });
  assert.equal(res.candidates[0].recordKey, ns.key);
  assert.equal(res.candidates[0].answerScore, 15.5);
  assert.equal(
    res.candidates.some((c) => c.recordKey === unrelated.record.key),
    false,
    "unrelated subject measure excluded when a supported publisher candidate exists"
  );
});

test("T025: Nova Scotia names keeps exact 15.5/16.0 scores, prioritises distribution hits, and fetches dataset detail once", async () => {
  const ns = rec("open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2");
  const socrata = pickDist(ns, (d) => d.key === "socrata:emf8-vmuy", "socrata CSV");
  const html = pickDist(ns, (d) => d.format === "HTML", "HTML metadata distribution");
  const plan = planQuestion("What were the five most popular girls\u2019 names in Nova Scotia in 2024?");
  assert.equal(plan.operation, "rank");
  assert.deepEqual(plan.slots.geography, ["geography:ca-ns"]);

  const tools = makeTools({
    records: [ns],
    // Dataset hit deliberately first: retrieve must prioritise distribution hits.
    hits: [makeHit(ns, null), makeHit(ns, socrata), makeHit(ns, html)],
  });
  const res = await retrieve(plan, tools, {
    question: "What were the five most popular girls\u2019 names in Nova Scotia in 2024?",
    now: freshNow(ns),
    liveSearch: null,
  });

  const top = res.candidates[0];
  assert.equal(top.distribution.key, "socrata:emf8-vmuy");
  assert.equal(top.record, ns);
  assert.equal(top.distribution, socrata);
  assert.equal(top.answerScore, 15.5, "measure 6 + geography 3 + period 2.5 + unit 1.5 + rowMeaning 1.5 + dimension 1");
  assert.equal(top.discoveryScore, 16.0, "literal content token 'popular' contributes 0.5");
  assert.equal(top.licenceStatus, "confirmed-open");
  assertStatusShape(top);
  assert.deepEqual(top.status.reasons, ["not-yet-validated"]);
  assert.equal(top.status.queryable, null);

  const htmlCandidate = res.candidates.find((c) => c.distribution?.key === html.key);
  assert.ok(htmlCandidate);
  assert.ok(htmlCandidate.answerScore < top.answerScore);
  assert.ok(htmlCandidate.status.reasons.includes("unresolved"));

  assert.equal(tools.calls.search.length, 1);
  assert.ok(!tools.calls.search[0].query.includes("what"));
  assert.ok(!tools.calls.search[0].query.includes("were"));
  assert.ok(tools.calls.search[0].query.includes("nova"));
  assert.ok(tools.calls.search[0].query.includes("scotia"));
  const datasetGets = tools.calls.get.filter(
    (c) => c.nodeId === `dataset:${ns.key}`
  );
  assert.equal(datasetGets.length, 1, "dataset detail fetched once for all distributions of a record");
  assert.ok(tools.calls.get.filter((c) => c.nodeId.startsWith("distribution:")).length === 2);
  assert.equal(new Set(res.candidates.map((c) => c.candidateId)).size, res.candidates.length);
});

test("T025/T037: California unknown licence and SSA national records are handled without false queryability", async () => {
  const california = rec("data.gov:most-popular-baby-names");
  const calDist = pickDist(
    california,
    (d) => hasSameConcept(d.conceptMappings, "measure", "measure:name-count") &&
      hasSameConcept(d.conceptMappings, "geography", "geography:us-ca"),
    "California CSV distribution"
  );
  const ssa = rec("data.gov:baby-names-from-social-security-card-applications-national-data");
  const ssaDist = ssa.distributions[0];
  assert.equal(ssa.distributions.length > 0, true);
  assert.ok(ssaDist.key);
  const plan = planQuestion("What were the five most popular girls\u2019 names in California in 2023?");

  const tools = makeTools({
    records: [california, ssa],
    hits: [makeHit(california, calDist), makeHit(ssa, ssaDist), makeHit(ssa, null)],
  });
  const res = await retrieve(plan, tools, {
    now: freshNow(california),
    liveSearch: null,
  });

  const calCandidate = res.candidates.find((c) => c.record.key === california.key && c.distribution?.key === calDist.key);
  assert.ok(calCandidate);
  assert.equal(res.candidates[0].record.key, california.key, "California answer candidate beats SSA discovery-only");
  assert.equal(calCandidate.answerScore, 11.5, "measure 6 + geography 3 + period 2.5; sex-girls dimension not mapped on distribution");
  assert.equal(calCandidate.licenceStatus, "unknown");
  assert.equal(calCandidate.groupRank, 1);
  assertStatusShape(calCandidate);
  assert.equal(calCandidate.status.queryable, null);
  assert.ok(calCandidate.status.reasons.includes("licence-unresolved"));
  assert.ok(calCandidate.status.reasons.includes("unresolved"));
  assert.ok(calCandidate.status.reasons.includes("not-yet-validated"));

  const ssaCandidate = res.candidates.find((c) => c.record.key === ssa.key && c.distribution?.key === ssaDist.key);
  assert.ok(ssaCandidate);
  assert.equal(ssaCandidate.answerScore, 0, "SSA national metadata never satisfies the California/measure slots");
  assert.ok(ssaCandidate.discoveryScore > 0, "record-level discovery credit stays discovery-only");
  assert.equal(ssaCandidate.groupRank, 2);
  assertStatusShape(ssaCandidate);
  assert.ok(ssaCandidate.status.reasons.includes("unresolved"));
  assert.ok(ssaCandidate.status.reasons.includes("licence-unresolved"));
  assert.notEqual(ssaCandidate.status.queryable, true);
});

test("T025/T037: hard geography/scope selection filters incompatible and unscoped candidates before fetch", async () => {
  const california = rec("data.gov:most-popular-baby-names");
  const calDist = pickDist(
    california,
    (d) => hasSameConcept(d.conceptMappings, "measure", "measure:name-count") &&
      hasSameConcept(d.conceptMappings, "geography", "geography:us-ca"),
    "California CSV distribution"
  );
  const ns = rec("open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2");
  const nsDist = pickDist(ns, (d) => d.key === "socrata:emf8-vmuy", "Nova Scotia CSV");
  const datacite = rec("registry:datacite:dois");
  const dataciteDist = datacite.distributions[0];
  const plan = planQuestion("What were the five most popular girls\u2019 names in California in 2023?");
  assert.deepEqual(plan.slots.geography, ["geography:us-ca"]);

  const tools = makeTools({
    records: [california, ns, datacite],
    // NS is deliberately first and has a confirmed-open licence with a higher
    // raw slot score than the unknown-licence California distribution.
    hits: [makeHit(ns, nsDist), makeHit(datacite, dataciteDist), makeHit(california, calDist)],
  });
  const res = await retrieve(plan, tools, {
    question: "What were the five most popular girls\u2019 names in California in 2023?",
    now: freshNow(california),
    liveSearch: null,
  });

  assert.equal(res.candidates[0].record.key, california.key);
  assert.equal(res.candidates[0].distribution.key, calDist.key);
  assert.equal(res.candidates[0].licenceStatus, "unknown");
  assert.equal(res.candidates[0].answerScore, 11.5);
  assert.equal(
    res.candidates.some((c) => c.record.key === ns.key),
    false,
    "hard-incompatible geography is filtered even with better licence"
  );
  assert.equal(
    res.candidates.some((c) => c.record.key === datacite.key),
    false,
    "unscoped answer candidate is not selected for a geography-scoped question"
  );

  // A national US question cannot reuse provincial or state rows.
  const usPlan = planQuestion("What were the five most popular girls\u2019 names in the United States in 2023?");
  assert.deepEqual(usPlan.slots.geography, ["geography:us"]);
  const usRes = await retrieve(usPlan, makeTools({
    records: [california, ns],
    hits: [makeHit(ns, nsDist), makeHit(california, calDist)],
  }), {
    question: "What were the five most popular girls\u2019 names in the United States in 2023?",
    now: freshNow(california),
    liveSearch: null,
  });
  assert.equal(usRes.candidates.some((c) => c.record.key === ns.key), false);
  assert.equal(usRes.candidates.some((c) => c.record.key === california.key), false);
  assert.ok(usRes.triggers.includes("uncovered-geography"));

  // Legitimate scoped analytics targets are preserved when unrelated hits exist.
  const euro = rec("registry:eurostat:demo_gind");
  const euroDist = euro.distributions[0];
  const germanyPlan = planQuestion("What was the population of Germany on 1 January 2023?");
  const germanyRes = await retrieve(germanyPlan, makeTools({
    records: [euro, ns],
    hits: [makeHit(ns, nsDist), makeHit(euro, euroDist)],
  }), {
    now: freshNow(euro),
    liveSearch: null,
  });
  assert.equal(germanyRes.candidates[0].record.key, euro.key);
  assert.equal(germanyRes.candidates[0].answerScore, 11.5);
  assert.equal(germanyRes.candidates.some((c) => c.record.key === ns.key), false);
});

test("T037: real StatCan record with no distributions is discovery-only with queryable=false", async () => {
  const statcan = rec("statcan:14100123");
  assert.deepEqual(statcan.distributions, []);
  const plan = planQuestion("Find datasets");
  const tools = makeTools({
    records: [statcan],
    hits: [makeHit(statcan, null)],
  });
  const res = await retrieve(plan, tools, {
    now: freshNow(statcan),
    liveSearch: null,
  });

  assert.equal(res.candidates.length, 1);
  const candidate = res.candidates[0];
  assert.equal(candidate.distribution, null);
  assert.equal(candidate.kind, "dataset");
  assert.equal(candidate.record, statcan);
  assert.equal(candidate.answerScore, 0);
  assert.equal(candidate.groupRank, 2);
  assertStatusShape(candidate);
  assert.equal(candidate.status.queryable, false);
  assert.ok(candidate.status.reasons.includes("metadata-only"));
  assert.ok(!candidate.status.reasons.includes("not-yet-validated"));
  assert.ok(tools.calls.get.some((c) => c.nodeId === `dataset:${statcan.key}`));
});

// ---------------------------------------------------------------------------
// T021 / T037: related concepts, synonyms, literal fallback, global search
// ---------------------------------------------------------------------------

test("T021/T037: related concepts stay distinct; synonym evidence satisfies via concept ID; quasi-jobless is not equivalent", async () => {
  const base = rec("data.gov:civilian-unemployment-rate-for-us-and-california");
  const baseDist = base.distributions[0];
  const A = cloneRecord(base, { key: "data.gov:test-unemployment", distKey: "test:dist-unemployment" });
  const B = cloneRecord(base, { key: "data.gov:test-quasi-jobless", distKey: "test:dist-quasi-jobless" });
  setMeasureMapping(A.distribution, "same", "measure:unemployment-rate", "jobless rate");
  setMeasureMapping(A.record, "same", "measure:unemployment-rate", "jobless rate");
  setMeasureMapping(B.distribution, "related", "measure:quasi-jobless-households", "jobless");
  setMeasureMapping(B.record, "related", "measure:quasi-jobless-households", "jobless");
  assert.ok(baseDist); // base is a real harvested record

  const plan = planQuestion("What is the jobless rate?");
  assert.deepEqual(plan.slots.measure, ["measure:unemployment-rate"]);
  const tools = makeTools({
    records: [A.record, B.record],
    hits: [
      makeHit(A.record, A.distribution),
      makeHit(B.record, B.distribution),
    ],
  });
  const res = await retrieve(plan, tools, {
    now: freshNow(A.record),
    liveSearch: null,
  });

  const a = res.candidates.find((c) => c.record.key === A.record.key);
  const b = res.candidates.find((c) => c.record.key === B.record.key);
  assert.ok(a && b);
  assert.equal(a.answerScore, 6, "synonym 'jobless rate' canonicalises to measure:unemployment-rate and satisfies the measure slot via concept ID");
  assert.ok(a.conceptEvidence.some(
    (e) => e.conceptId === "measure:unemployment-rate" && e.quote === "jobless rate"
  ));
  assert.equal(b.answerScore, 0, "related quasi-jobless mapping contributes zero to slot satisfaction");
  assert.equal(b.groupRank, 2);
  assert.ok(b.relatedEvidence);
  assert.ok(b.status.reasons.includes("unresolved"));
  assert.notEqual(b.status.queryable, true);
  assert.equal(res.candidates[0].record.key, A.record.key);
  assert.ok(res.candidates.indexOf(a) < res.candidates.indexOf(b));
});

test("T021/T037: literal token overlap is discovery-only and never makes a candidate queryable", async () => {
  const labor = rec("data.gov:labor-force-participation-rate-us-and-california");
  const dist = labor.distributions[0];
  const plan = planQuestion("Find datasets");
  assert.equal(plan.operation, "discover");
  assert.deepEqual(plan.slots.measure, []);

  const tools = makeTools({
    records: [labor],
    hits: [makeHit(labor, dist)],
  });
  const res = await retrieve(plan, tools, {
    question: "jobless people",
    now: freshNow(labor),
    liveSearch: null,
  });

  const candidate = res.candidates.find((c) => c.record.key === labor.key);
  assert.ok(candidate);
  assert.equal(candidate.answerScore, 0, "literal tokens never satisfy measure/geography slots");
  assert.equal(candidate.discoveryScore, 1.0, "two distinct literal tokens 'jobless' and 'people' → 0.5 each, capped at 2");
  assert.equal(candidate.groupRank, 2);
  assertStatusShape(candidate);
  assert.ok(candidate.status.reasons.includes("not-yet-validated"));
  assert.notEqual(candidate.status.queryable, true);
});

test("T021: ordering honours group, score, licence rank, source order, then record/distribution key deterministically", async () => {
  const base = rec("data.gov:most-popular-baby-names");
  const baseDist = pickDist(
    base,
    (d) => hasSameConcept(d.conceptMappings, "measure", "measure:name-count"),
    "base California distribution"
  );
  const template = structuredClone(base);
  template.distributions = [template.distributions.find((d) => d.key === baseDist.key)];

  const open = cloneRecord(template, {
    key: "data.gov:zzz-open",
    distKey: "test:dist-zzz-open",
    licenceStatus: "confirmed-open",
  });
  const unknown = cloneRecord(template, {
    key: "data.gov:aaa-unknown",
    distKey: "test:dist-aaa-unknown",
    licenceStatus: "unknown",
  });
  const plan = planQuestion("California girls names 2023");
  const tools = makeTools({
    records: [unknown.record, open.record],
    hits: [makeHit(unknown.record, unknown.distribution), makeHit(open.record, open.distribution)],
  });
  const res = await retrieve(plan, tools, {
    now: freshNow(base),
    liveSearch: null,
  });
  assert.equal(res.candidates.length, 2);
  assert.equal(res.candidates[0].answerScore, res.candidates[1].answerScore);
  assert.equal(res.candidates[0].discoveryScore, res.candidates[1].discoveryScore);
  assert.equal(res.candidates[0].licenceStatus, "confirmed-open", "licence rank beats recordKey ordering");
  assert.equal(res.candidates[1].licenceStatus, "unknown");

  // Equal licence rank: recordKey then distributionKey ascending.
  const unknownB = cloneRecord(template, {
    key: "data.gov:zzz-unknown",
    distKey: "test:dist-zzz",
    licenceStatus: "unknown",
  });
  const unknownA = cloneRecord(template, {
    key: "data.gov:aaa-unknown2",
    distKey: "test:dist-aaa",
    licenceStatus: "unknown",
  });
  const tieTools = makeTools({
    records: [unknownB.record, unknownA.record],
    hits: [makeHit(unknownB.record, unknownB.distribution), makeHit(unknownA.record, unknownA.distribution)],
  });
  const tieRes = await retrieve(plan, tieTools, {
    now: freshNow(base),
    liveSearch: null,
  });
  assert.deepEqual(
    tieRes.candidates.map((c) => c.recordKey),
    ["data.gov:aaa-unknown2", "data.gov:zzz-unknown"]
  );
  // Repeatability.
  const repeat = await retrieve(plan, makeTools({
    records: [unknownB.record, unknownA.record],
    hits: [makeHit(unknownA.record, unknownA.distribution), makeHit(unknownB.record, unknownB.distribution)],
  }), { now: freshNow(base), liveSearch: null });
  assert.deepEqual(repeat.candidates.map((c) => c.candidateId), tieRes.candidates.map((c) => c.candidateId));
});

test("T021: bounded compact lookup caps query tokens and makes one top-level tool call (no full scan / direct fetch)", async () => {
  const longQuestion = Array.from({ length: 40 }, (_, i) => `term${i}`).join(" ");
  const plan = planQuestion("Find datasets");
  const tools = makeTools({
    records: [],
    hits: [],
    sources: [{
      source: "statcan",
      indexed: true,
      searchedLive: false,
      indexStatus: "complete",
      exhaustive: true,
      sampled: 1,
      catalogTotal: 1,
      harvestedAt: "2026-12-29T02:18:07.136Z",
      hits: 0,
      gaps: [],
      live: { status: "not-attempted", hits: 0, added: 0, reason: null },
    }],
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("retrieve must not call fetch");
  };
  try {
    const res = await retrieve(plan, tools, {
      question: longQuestion,
      now: Date.parse("2026-12-29T02:18:07.136Z"),
      liveSearch: null,
    });
    assert.equal(tools.calls.search.length, 1);
    assert.equal(fetchCalls, 0);
    const args = tools.calls.search[0];
    assert.equal(args.limit, 50);
    assert.deepEqual(args.filters.kinds, ["distribution", "dataset"]);
    assert.ok(args.query.length <= 500);
    assert.ok(args.query.split(" ").length <= 32, "bounded to <=32 distinct query tokens");
    assert.ok(res.gaps.includes("query-token-cap"));
    assert.equal(res.candidates.length, 0);
    assert.equal(res.indexed, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// T021/T037/T041: statuses, live triggers, bounded live reconciliation
// ---------------------------------------------------------------------------

test("T037/T041: live fallback trigger matrix calls bounded live search once per request and merges statuses", async () => {
  const euro = rec("registry:eurostat:demo_gind");
  const euroDist = euro.distributions[0];
  const french = rec("data.europa.eu:01_02_pop_residante_1900_2000-ssd");
  const frenchDist = french.distributions[0];
  const germanyPlan = planQuestion("What was the population of Germany on 1 January 2023?");
  const now = Date.parse("2026-12-29T02:18:07.136Z") + 1000;

  async function runCase({ name, expectTriggers, sources = null, gaps = [], records, hits, plan = germanyPlan, options = {} }) {
    const tools = makeTools({ records, hits, sources, gaps });
    const liveCalls = [];
    const liveSearch = async (args) => {
      liveCalls.push(args);
      return { records: [], sources: [], gaps: [] };
    };
    const res = await retrieve(plan, tools, {
      now,
      liveSearch,
      ...options,
    });
    for (const trigger of expectTriggers) {
      assert.ok(
        res.triggers.includes(trigger),
        `${name}: expected trigger ${trigger}, got ${JSON.stringify(res.triggers)}`
      );
    }
    assert.equal(liveCalls.length, 1, `${name}: bounded live search invoked once`);
    assert.equal(tools.calls.search.length, 1, `${name}: shared search invoked once`);
    assert.equal(liveCalls[0].query.trim().length > 0, true);
    assert.ok(!liveCalls[0].query.includes("what"), `${name}: live query excludes raw question words`);
    assert.ok(!liveCalls[0].query.includes("?"), `${name}: live query excludes raw punctuation`);
    assert.ok(liveCalls[0].query.length <= 500);
    assert.ok(liveCalls[0].conceptIds.length <= 16);
    assert.deepEqual(liveCalls[0].filters.kinds, ["distribution", "dataset"]);
    assert.ok(res.liveOutcome);
    assert.ok(res.liveOutcome.searchedSources.some(
      (e) => e.source === "statcan" && e.status === "skipped" && e.gap === "no-bounded-live-endpoint"
    ));
    return { res, tools, liveCalls };
  }

  // 1. missing / corrupt lookup or shard gaps
  await runCase({
    name: "missing lookup",
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    gaps: ["lookup-missing"],
    expectTriggers: ["lookup-missing", "index-gap"],
  });
  await runCase({
    name: "corrupt lookup",
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    gaps: ["lookup-corrupt"],
    expectTriggers: ["lookup-corrupt", "index-gap"],
  });

  // 2. incomplete shard / sampled-partial source
  const baseSources = defaultSources([euro]);
  await runCase({
    name: "incomplete shard",
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    sources: [{
      ...baseSources[0],
      indexStatus: "partial",
      exhaustive: false,
      sampled: 1,
      catalogTotal: 200,
      gaps: ["sample-shortfall"],
    }],
    expectTriggers: ["sample-partial", "index-gap", "harvest-incomplete"],
  });

  // 3. no answer candidate for the required measure
  const unsatisfiedPlan = planQuestion("What was the unemployment rate in France in 2024?");
  const noAnswer = await runCase({
    name: "no answer candidate",
    records: [french],
    hits: [makeHit(french, frenchDist)],
    plan: unsatisfiedPlan,
    expectTriggers: ["no-answer-candidate", "unresolved-slot"],
  });
  assert.equal(noAnswer.res.candidates[0].answerScore, 0);

  // 4. stale source harvest
  const stale = await runCase({
    name: "stale source",
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    sources: [{
      ...baseSources[0],
      harvestedAt: "2020-01-01T00:00:00Z",
      stalenessDays: 7,
    }],
    expectTriggers: ["stale"],
  });
  const staleCandidate = stale.res.candidates.find((c) => c.distribution?.key === euroDist.key);
  assert.equal(staleCandidate.answerScore, 10, "11.5 minus stale penalty 1.5");
  assert.ok(staleCandidate.status.reasons.includes("stale"));

  // 5. requested period after declared coverage end
  const temporalEuro = structuredClone(euro);
  temporalEuro.distributions[0].temporalCoverage = { start: 2010, end: 2020 };
  const uncoveredPeriod = await runCase({
    name: "uncovered period",
    records: [temporalEuro],
    hits: [makeHit(temporalEuro, temporalEuro.distributions[0])],
    expectTriggers: ["stale", "uncovered-period"],
  });
  const temporalCandidate = uncoveredPeriod.res.candidates[0];
  assert.equal(temporalCandidate.answerScore, 10);
  assert.ok(temporalCandidate.status.reasons.includes("stale"));

  // 6. requested geography outside every candidate mapping
  const francePlan = planQuestion("What was the population of France on 1 January 2023?");
  const deOnly = structuredClone(euro);
  // Model a fixed-geography candidate (no per-row country dimension) so the
  // missing France mapping is genuinely uncovered.
  deOnly.description = "Annual population on 1 January for Germany.";
  deOnly.conceptMappings.rowMeaning = deOnly.conceptMappings.rowMeaning.map((m) =>
    m.relation === "same" ? { ...m, relation: "unresolved", conceptId: null, evidence: null } : m
  );
  deOnly.distributions[0].description = "Population on 1 January for Germany.";
  deOnly.distributions[0].columns = (deOnly.distributions[0].columns ?? []).filter(
    (column) => !["geo", "geo_name"].includes(column.name)
  );
  deOnly.conceptMappings.geography = deOnly.conceptMappings.geography.filter(
    (m) => m.conceptId !== "geography:fr"
  );
  deOnly.distributions[0].conceptMappings.geography =
    deOnly.distributions[0].conceptMappings.geography.filter(
      (m) => m.conceptId !== "geography:fr"
    );
  await runCase({
    name: "uncovered geography",
    records: [deOnly],
    hits: [makeHit(deOnly, deOnly.distributions[0])],
    plan: francePlan,
    expectTriggers: ["uncovered-geography"],
  });

  // 7. validation/attempt exhaustion trigger
  await runCase({
    name: "validation failed",
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    options: { validationFailed: true },
    expectTriggers: ["validation-failed"],
  });

  // 8. already-live search response must not repeat live portal calls.
  const toolsAlreadyLive = makeTools({
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    sources: [{
      source: "data.gov",
      indexed: true,
      searchedLive: true,
      indexStatus: "partial",
      exhaustive: false,
      sampled: 1,
      catalogTotal: 200,
      harvestedAt: euro.harvestedAt,
      hits: 1,
      gaps: ["sample-shortfall"],
      live: { status: "ok", hits: 1, added: 1, reason: null },
    }],
  });
  let repeatedLiveCalls = 0;
  const already = await retrieve(germanyPlan, toolsAlreadyLive, {
    now,
    liveSearch: async () => {
      repeatedLiveCalls += 1;
      return { records: [], sources: [], gaps: [] };
    },
  });
  assert.equal(repeatedLiveCalls, 0, "no repeated live fetch when search already ran live fallback");
  assert.ok(already.triggers.includes("sample-partial"));
  assert.ok(already.liveOutcome);
  assert.ok(already.liveOutcome.searchedSources.some((e) => e.source === "data.gov" && e.status === "ok"));
  assert.ok(already.liveOutcome.searchedSources.some((e) => e.source === "statcan" && e.gap === "no-bounded-live-endpoint"));
});

test("T037/T041: live additions, duplicate merge, failures, portal bounds and StatCan/registry exclusion", async () => {
  const euro = rec("registry:eurostat:demo_gind");
  const euroDist = euro.distributions[0];
  const french = rec("data.europa.eu:01_02_pop_residante_1900_2000-ssd");
  const plan = planQuestion("What was the population of Germany on 1 January 2023?");
  const now = freshNow(euro);

  const duplicateEuro = structuredClone(euro);
  duplicateEuro.source = "data.gov";
  // Ground the new live record in the real Eurostat Germany/France population
  // metadata under a distinct catalog identity (no false geography mapping).
  const liveNew = structuredClone(euro);
  liveNew.key = "data.europa.eu:test-live-germany-population";
  liveNew.source = "data.europa.eu";
  liveNew.publisherId = "test-live-germany-population";
  liveNew.landing = "https://data.europa.eu/data/datasets/test-live-germany-population";
  liveNew.rawSourcePath = liveNew.landing;
  liveNew.provenance = [{
    source: "data.europa.eu",
    rawSourcePath: liveNew.landing,
    publisherId: liveNew.publisherId,
    licenceClaim: liveNew.licenceClaim,
    harvestedAt: liveNew.harvestedAt,
  }];
  liveNew.distributions = [structuredClone(euro.distributions[0])];
  liveNew.distributions[0].key = "data.europa.eu:test-live-germany-population:population";
  liveNew.distributions[0].recordKey = liveNew.key;
  liveNew.distributions[0].url = null;
  liveNew.distributions[0].accessUrl = liveNew.landing;
  const fetchImpl = async () => {
    throw new Error("rows must not be fetched by retrieve");
  };
  let liveArgs = null;
  const liveSearch = async (args) => {
    liveArgs = args;
    return {
      records: [liveNew, duplicateEuro],
      sources: [
        { source: "data.europa.eu", query: "population germany", status: "ok", added: 1, duplicates: 0 },
        { source: "data.gov", query: "population germany", status: "ok", added: 0, duplicates: 1 },
        { source: "open.canada.ca", query: "population germany", status: "failed", added: 0, duplicates: 0, error: "upstream-unavailable" },
        { source: "statcan", query: "population germany", status: "ok", added: 0, duplicates: 0 },
        { source: "registry", query: "population germany", status: "ok", added: 0, duplicates: 0 },
        { source: "unknown.portal", query: "population germany", status: "ok", added: 0, duplicates: 0 },
      ],
      gaps: [],
    };
  };

  const tools = makeTools({
    records: [euro],
    hits: [makeHit(euro, euroDist)],
  });
  const res = await retrieve(plan, tools, {
    now,
    validationFailed: true,
    fetchImpl,
    liveSearch,
  });

  assert.ok(liveArgs);
  assert.equal(liveArgs.fetchImpl, fetchImpl);
  assert.ok(liveArgs.query.includes("population"));
  assert.ok(liveArgs.query.includes("germany"));
  assert.ok(!liveArgs.query.includes("what"));
  assert.ok(liveArgs.conceptIds.includes("measure:population"));
  assert.ok(liveArgs.conceptIds.includes("geography:de"));
  assert.ok(liveArgs.conceptIds.length <= 16);
  assert.equal(tools.calls.get.length > 0, true);

  // Live-only candidate is traversable metadata, never indexed.
  const liveCandidate = res.candidates.find(
    (c) => c.record.key === liveNew.key && c.distribution?.key === liveNew.distributions[0].key
  );
  assert.ok(liveCandidate, "new live record added as candidate");
  assert.equal(liveCandidate.status.indexed, false);
  assert.equal(liveCandidate.status.searchedLive, true);
  assertStatusShape(liveCandidate);
  assert.equal(res.searchedLive, true);

  // Duplicate live record merges into the indexed candidate (no duplicate row).
  const euroCandidates = res.candidates.filter((c) => c.record.key === euro.key);
  assert.equal(euroCandidates.length, 1, "duplicate live record does not create a second candidate");
  assert.equal(euroCandidates[0].status.indexed, true);
  assert.equal(euroCandidates[0].status.searchedLive, true);
  assert.ok(Array.isArray(euroCandidates[0].record.duplicates));
  assert.ok(euroCandidates[0].record.duplicates.length >= 1);

  // Outcome accounting and portal bounds.
  assert.ok(res.liveOutcome);
  const searched = res.liveOutcome.searchedSources;
  const portalAttempts = searched.filter(
    (e) => e.source !== "statcan" && e.status !== "skipped" && e.status !== "not-attempted"
  );
  assert.ok(portalAttempts.length <= 3, "at most 3 live portal attempts");
  assert.equal(searched.some((e) => e.source === "registry"), false, "registry is never live-searched");
  assert.equal(searched.some((e) => e.source === "unknown.portal"), false);
  const statcan = searched.find((e) => e.source === "statcan");
  assert.equal(statcan.status, "skipped");
  assert.equal(statcan.gap, "no-bounded-live-endpoint");
  assert.ok(res.liveOutcome.failed.some(
    (f) => f.source === "open.canada.ca" && f.error === "upstream-unavailable"
  ));
  assert.ok(res.gaps.includes("registry-not-live"));
  assert.ok(res.gaps.includes("unregistered-live-source"));
  assert.ok(res.liveOutcome.duplicates.some((d) => d.recordKey === euro.key));

  // Top-level sources merge live statuses and remain visible per source.
  const euSource = res.sources.find((s) => s.source === "data.europa.eu");
  assert.ok(euSource);
  assert.equal(euSource.live.status, "ok");
  assert.ok(euSource.live.added >= 1);
  const caSource = res.sources.find((s) => s.source === "open.canada.ca");
  assert.ok(caSource);
  assert.equal(caSource.live.status, "failed");
  assert.equal(caSource.live.reason, "upstream-unavailable");
  const registrySource = res.sources.find((s) => s.source === "registry");
  assert.ok(registrySource);
  assert.equal(registrySource.live.status, "not-attempted");
});

test("T037: coverage/strata failures are preserved in sources and reasons and trigger fallback", async () => {
  const euro = rec("registry:eurostat:demo_gind");
  const euroDist = euro.distributions[0];
  const plan = planQuestion("What was the population of Germany on 1 January 2023?");
  const sources = [{
    source: "registry",
    indexed: true,
    searchedLive: false,
    indexStatus: "partial",
    exhaustive: false,
    sampled: 120,
    catalogTotal: 200,
    harvestedAt: euro.harvestedAt,
    hits: 1,
    gaps: ["sample-shortfall", "lookup-capped"],
    failures: ["shard-timeout"],
    drops: ["records"],
    strata: [{ facet: "geography", value: "de", available: false, sampled: 0 }],
    live: { status: "not-attempted", hits: 0, added: 0, reason: null },
  }];
  const tools = makeTools({
    records: [euro],
    hits: [makeHit(euro, euroDist)],
    sources,
  });
  let liveCalls = 0;
  const res = await retrieve(plan, tools, {
    now: freshNow(euro),
    liveSearch: async () => {
      liveCalls += 1;
      return { records: [], sources: [], gaps: [] };
    },
  });

  assert.equal(liveCalls, 1);
  for (const trigger of ["sample-partial", "lookup-capped", "index-gap", "harvest-incomplete", "harvest-failed"]) {
    assert.ok(res.triggers.includes(trigger), `expected trigger ${trigger}`);
  }
  const source = res.sources.find((s) => s.source === "registry");
  assert.equal(source.sampled, 120);
  assert.equal(source.catalogTotal, 200);
  assert.equal(source.exhaustive, false);
  assert.deepEqual(source.gaps, ["sample-shortfall", "lookup-capped"]);
  assert.deepEqual(source.failures, ["shard-timeout"]);
  assert.deepEqual(source.drops, ["records"]);
  assert.deepEqual(source.strata, [{ facet: "geography", value: "de", available: false, sampled: 0 }]);
  const candidate = res.candidates[0];
  assert.ok(candidate.status.reasons.includes("sample-partial"));
  assert.ok(candidate.status.reasons.includes("lookup-capped"));
  assert.ok(res.gaps.includes("sample-partial"));
  assert.ok(res.gaps.includes("lookup-capped"));
});

test("T037/T041: candidateId selection resolves prior candidate and never treats a URL as a fetch target", async () => {
  const ns = rec("open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2");
  const dist = pickDist(ns, (d) => d.key === "socrata:emf8-vmuy", "socrata CSV");
  const plan = planQuestion("What were the five most popular girls\u2019 names in Nova Scotia in 2024?");
  const make = () => makeTools({ records: [ns], hits: [makeHit(ns, dist)] });

  const first = await retrieve(plan, make(), { now: freshNow(ns), liveSearch: null });
  const id = first.candidates[0].candidateId;
  const selected = await retrieve(plan, make(), {
    now: freshNow(ns),
    liveSearch: null,
    candidateId: id,
  });
  assert.equal(selected.selectedCandidateId, id);
  assert.equal(selected.candidates[0].selected, true);
  assert.equal(selected.candidates[0].candidateId, id);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("candidateId must never be fetched");
  };
  try {
    const urlChoice = await retrieve(plan, make(), {
      now: freshNow(ns),
      liveSearch: null,
      candidateId: "https://evil.example/rows.csv",
    });
    assert.equal(fetchCalls, 0);
    assert.equal(urlChoice.selectedCandidateId, null);
    assert.ok(urlChoice.candidates.every((c) => c.selected === false));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
