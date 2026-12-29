import test from "node:test";
import assert from "node:assert/strict";

import {
  lexical,
  tokenize,
  tokenizeQuery,
  extractDocFields,
  BM25_K1,
  BM25_B,
  MAX_QUERY_TOKENS,
} from "../src/nodes/lexical.js";
import { semantic, toConceptSet } from "../src/nodes/semantic.js";
import {
  graph,
  RELATION_PRIORITY,
  MAX_SEED_NEIGHBORS,
  MAX_EXPANDED_NODES,
} from "../src/nodes/graph.js";
import { fuse, rrfFromRanks, round6, RRF_K } from "../src/nodes/fuse.js";
import {
  rankHybridSearch,
  filterSearchDocs,
  ownMappings,
} from "../src/nodes/search.js";
import { ontology, resolveConcepts } from "../src/questions/ontology.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function close(actual, expected, epsilon = 1e-12) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${expected}, got ${actual}`,
  );
}

function assertSync(result) {
  assert.ok(result && typeof result.then !== "function", "module must be synchronous");
}

// ---------------------------------------------------------------------------
// Lexical BM25
// ---------------------------------------------------------------------------

test("lexical: tokenization is NFKC, case-folded, non-alphanumeric split, capped at 32 distinct tokens", () => {
  assert.deepEqual(tokenize("Café—ＦＯＯ  bar_baz"), [
    "café",
    "foo",
    "bar",
    "baz",
  ]);
  assert.deepEqual(tokenize("Straße"), ["straße"]);
  assert.deepEqual(tokenize(""), []);
  assert.deepEqual(tokenize(null), []);

  assert.deepEqual(tokenizeQuery("alpha ALPHA beta").tokens, ["alpha", "beta"]);
  assert.equal(tokenizeQuery("alpha ALPHA beta").truncated, false);

  const query = Array.from({ length: 40 }, (_, i) => `token${i}`).join(" ");
  const capped = tokenizeQuery(query);
  assert.equal(capped.tokens.length, MAX_QUERY_TOKENS);
  assert.equal(capped.tokens.length, 32);
  assert.equal(capped.truncated, true);

  const hits = lexical(query, [
    {
      nodeId: "dataset:one",
      kind: "dataset",
      label: "Dataset one",
      fields: { title: "token0 token31 token39" },
    },
  ]);
  assertSync(hits);
  assert.equal(hits.length, 1);
  // token39 is beyond the 32-token cap and must not be evaluated.
  assert.equal(hits[0].matchedTermCount, 2);
  assert.deepEqual(hits[0].matchedFields, ["title"]);
  assert.ok(hits.gaps.includes("query-token-cap"));
  assert.equal(Object.keys(hits).includes("gaps"), false);
  assert.equal(JSON.stringify(hits).includes("query-token-cap"), false);
});

test("lexical: exact BM25 score, matched fields/counts, and deterministic code-point tie-break", () => {
  const docs = [
    {
      nodeId: "distribution:b",
      kind: "distribution",
      label: "Beta",
      labelLang: "en",
      fields: { title: "alpha gamma" },
    },
    {
      nodeId: "distribution:a",
      kind: "distribution",
      label: "Alpha",
      labelLang: "en",
      fields: { title: "alpha alpha beta" },
    },
  ];

  const hits = lexical("alpha beta", docs);
  assertSync(hits);
  assert.equal(hits.length, 2);

  // Independent BM25 arithmetic for the two-document fixture.
  const N = 2;
  const avgdl = 2.5;
  const idfAlpha = Math.log(1 + (N - 2 + 0.5) / (2 + 0.5));
  const idfBeta = Math.log(1 + (N - 1 + 0.5) / (1 + 0.5));
  const norm = (dl) => BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl));
  const term = (tf, dl) =>
    (BM25_K1 + 1) / (tf + norm(dl)); // multiplied below by idf * tf
  const expectedA =
    idfAlpha * (2 * (BM25_K1 + 1)) / (2 + norm(3)) +
    idfBeta * (1 * (BM25_K1 + 1)) / (1 + norm(3));
  const expectedB = idfAlpha * (1 * (BM25_K1 + 1)) / (1 + norm(2));

  // Avoid unused helper lint by asserting the equivalent form explicitly.
  close(term(2, 3), (BM25_K1 + 1) / (2 + norm(3)));

  assert.equal(hits[0].nodeId, "distribution:a");
  close(hits[0].score, expectedA);
  assert.equal(hits[0].rank, 1);
  assert.deepEqual(hits[0].matchedFields, ["title"]);
  assert.equal(hits[0].matchedTermCount, 2);
  assert.equal(hits[0].kind, "distribution");
  assert.equal(hits[0].label, "Alpha");

  assert.equal(hits[1].nodeId, "distribution:b");
  close(hits[1].score, expectedB);
  assert.equal(hits[1].matchedTermCount, 1);
  assert.equal(hits[1].rank, 2);

  // Repeating a query term does not add another BM25 signal (distinct tokens).
  const repeated = lexical("alpha alpha beta beta", docs);
  close(repeated[0].score, hits[0].score);
  close(repeated[1].score, hits[1].score);

  // Equal scores break by nodeId code-point ascending.
  const tied = lexical("alpha", [
    { nodeId: "dataset:z", fields: { title: "alpha" } },
    { nodeId: "dataset:Z", fields: { title: "alpha" } },
    { nodeId: "dataset:a", fields: { title: "alpha" } },
  ]);
  assert.deepEqual(
    tied.map((hit) => hit.nodeId),
    ["dataset:Z", "dataset:a", "dataset:z"],
  );
});

test("lexical: metadata fields, declared columns, multilingual literals, absent tokens, and no raw query echo", () => {
  const doc = {
    nodeId: "distribution:socrata:emf8-vmuy",
    kind: "distribution",
    label: "Nova Scotia baby names",
    labelLang: "en",
    source: "open.canada.ca",
    origin: "index",
    indexed: true,
    searchedLive: false,
    fields: {
      title: "Nova Scotia baby names",
      description: "Births by given name and sex",
      columns: [
        { name: "Given Name", type: "text" },
        { name: "Sex", type: "text" },
      ],
      localizedMetadata: [
        { language: "fr", title: "Noms de bébés", description: "Naissances" },
      ],
    },
  };

  const columnHit = lexical("given sex", [doc]);
  assert.equal(columnHit.length, 1);
  assert.deepEqual(columnHit[0].matchedFields, ["description", "columns"]);
  assert.equal(columnHit[0].matchedTermCount, 2);
  assert.equal(columnHit[0].source, "open.canada.ca");
  assert.equal(columnHit[0].origin, "index");
  assert.equal(columnHit[0].indexed, true);
  assert.equal(columnHit[0].searchedLive, false);

  const frenchHit = lexical("noms bébés", [doc]);
  assert.equal(frenchHit.length, 1);
  assert.deepEqual(frenchHit[0].matchedFields, ["localizedMetadata"]);

  // Absent query token yields no hit at all (no zero-score filler).
  assert.equal(lexical("population", [doc]).length, 0);
  assert.equal(lexical("", [doc]).length, 0);
  assert.equal(lexical("anything", []).length, 0);

  // Query tokens are not copied into output evidence; only field names/counts.
  const secretDoc = {
    nodeId: "dataset:secret",
    kind: "dataset",
    label: "Anonymous metadata",
    fields: { title: "zqxjk unique query token", description: "unrelated" },
  };
  const secretHits = lexical("zqxjk", [secretDoc]);
  assert.equal(secretHits.length, 1);
  assert.equal(JSON.stringify(secretHits).includes("zqxjk"), false);
  assert.deepEqual(secretHits[0].matchedFields, ["title"]);

  // Fallback label/text extraction when named fields are not supplied.
  assert.deepEqual(
    extractDocFields({ label: "Label text", text: "Body text" }).map(
      ([name]) => name,
    ),
    ["label", "text"],
  );
});

// ---------------------------------------------------------------------------
// Sparse semantic cosine
// ---------------------------------------------------------------------------

test("semantic: sparse cosine is exact and ignores title/text term frequency", () => {
  const docs = [
    {
      nodeId: "distribution:full",
      kind: "distribution",
      label: "Unemployment",
      conceptIds: ["measure:unemployment-rate"],
    },
    {
      nodeId: "distribution:partial",
      kind: "distribution",
      label: "Unemployment and geography",
      conceptIds: ["measure:unemployment-rate", "geography:ca"],
    },
    {
      nodeId: "distribution:quasi",
      kind: "distribution",
      label: "Quasi jobless households",
      text: "unemployment rate jobless rate quasi jobless households",
      conceptIds: ["measure:quasi-jobless-households"],
    },
    {
      nodeId: "dataset:text-only",
      kind: "dataset",
      label: "unemployment rate unemployment rate",
      text: "unemployment unemployment unemployment",
      conceptIds: [],
    },
  ];

  const hits = semantic(["measure:unemployment-rate"], docs);
  assertSync(hits);
  assert.deepEqual(
    hits.map((hit) => hit.nodeId),
    ["distribution:full", "distribution:partial"],
  );
  assert.equal(hits[0].score, 1);
  close(hits[1].score, 1 / Math.sqrt(2));
  assert.deepEqual(hits[0].matchedConceptIds, ["measure:unemployment-rate"]);
  assert.equal(hits[0].kind, "distribution");
  assert.equal(hits[0].label, "Unemployment");

  // Related-but-distinct concept scores zero for this query; repeated title text is irrelevant.
  const ids = new Set(hits.map((hit) => hit.nodeId));
  assert.equal(ids.has("distribution:quasi"), false);
  assert.equal(ids.has("dataset:text-only"), false);

  const two = semantic(
    ["measure:unemployment-rate", "geography:ca"],
    docs,
  );
  assert.equal(two[0].nodeId, "distribution:partial");
  assert.equal(two[0].score, 1);
  close(two[1].score, 1 / Math.sqrt(2));
  assert.deepEqual(two[0].matchedConceptIds, [
    "geography:ca",
    "measure:unemployment-rate",
  ]);

  // Duplicate/repeated query concepts and title tokens never change cosine.
  const repeated = semantic(
    [
      "measure:unemployment-rate",
      "measure:unemployment-rate",
      "measure:unemployment-rate",
    ],
    [
      {
        nodeId: "distribution:repeat-title",
        label: "unemployment rate unemployment rate unemployment",
        text: "unemployment rate unemployment rate",
        conceptIds: ["measure:unemployment-rate"],
      },
    ],
  );
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].score, 1);
  assert.equal(repeated.truncated, false);

  // Empty V(q) or V(x) yields no score; missing concepts yield empty lane.
  assert.equal(semantic([], docs).length, 0);
  assert.equal(semantic(["measure:population"], docs).length, 0);
  assert.equal(toConceptSet("measure:population").size, 1);
});

test("semantic: dataset mappings never fill distributions or fields; tie-break by nodeId", () => {
  const docs = [
    {
      nodeId: "dataset:parent",
      kind: "dataset",
      label: "Parent dataset",
      conceptIds: ["measure:population"],
    },
    {
      nodeId: "distribution:child",
      kind: "distribution",
      label: "Child distribution",
      // Snapshot loader must leave this empty; dataset mappings are not inherited.
      conceptIds: [],
    },
    {
      nodeId: "field:child#f1",
      kind: "field",
      label: "Column",
      conceptIds: ["measure:population"],
    },
  ];
  const hits = semantic(["measure:population"], docs);
  assert.deepEqual(
    hits.map((hit) => hit.nodeId),
    ["dataset:parent", "field:child#f1"],
  );
  assert.equal(hits[0].score, 1);
  assert.equal(hits[1].score, 1);

  const tied = semantic(["measure:population"], [
    { nodeId: "distribution:z", conceptIds: ["measure:population"] },
    { nodeId: "distribution:a", conceptIds: ["measure:population"] },
  ]);
  assert.deepEqual(
    tied.map((hit) => hit.nodeId),
    ["distribution:a", "distribution:z"],
  );
  assert.equal(tied[0].rank, 1);
  assert.equal(tied[1].rank, 2);
});

// ---------------------------------------------------------------------------
// Typed graph expansion
// ---------------------------------------------------------------------------

test("graph: direct typed edges in priority order, depth 1, evidence-gated maps_to, dangling and eligible handling", () => {
  const seed = "dataset:d1";
  const eligible = new Set([
    seed,
    "concept:measure:employment",
    "distribution:d2",
    "field:f1",
    "dataset:dup",
    "concept:measure:related",
    "concept:measure:no-evidence",
    "concept:measure:inbound",
  ]);
  const edges = [
    {
      type: "has_distribution",
      from: { nodeId: seed, kind: "dataset", label: "D1" },
      to: { nodeId: "distribution:d2", kind: "distribution", label: "D2" },
    },
    {
      type: "has_field",
      from: { nodeId: "distribution:d2" },
      to: { nodeId: "field:f1", kind: "field", label: "F1" },
    },
    {
      type: "maps_to",
      from: { nodeId: seed },
      to: { nodeId: "concept:measure:employment", kind: "concept", label: "employment" },
      relation: "same",
      evidence: { quote: "employment", sourcePath: "title", retrievedAt: "2026-12-28T00:00:00Z" },
    },
    {
      type: "maps_to",
      from: { nodeId: seed },
      to: { nodeId: "concept:measure:related" },
      relation: "related",
      evidence: { quote: "employment related" },
    },
    {
      type: "maps_to",
      from: { nodeId: seed },
      to: { nodeId: "concept:measure:no-evidence" },
      relation: "same",
    },
    {
      type: "duplicate_of",
      from: { nodeId: seed },
      to: { nodeId: "dataset:dup", kind: "dataset", label: "Duplicate" },
    },
    {
      type: "related",
      from: { nodeId: seed },
      to: { nodeId: "dataset:filtered-out" },
    },
    {
      // Maps_to with nested provenance.evidence counts as evidence-backed.
      type: "maps_to",
      from: { nodeId: seed },
      to: { nodeId: "concept:measure:inbound" },
      relation: "same",
      provenance: { evidence: { quote: "inbound" } },
    },
    {
      // Self loop/cycle back to seed is ignored as a neighbor.
      type: "duplicate_of",
      from: { nodeId: seed },
      to: { nodeId: seed },
    },
    {
      // Malformed/dangling endpoint is skipped and counted, never traversed.
      type: "related",
      from: { nodeId: seed },
      to: {},
    },
  ];

  const hits = graph([seed], edges, eligible);
  assertSync(hits);
  // employment (maps_to, priority 0) -> d2 (has_distribution, priority 1)
  // -> inbound (maps_to, priority 0) actually sorts before has_distribution by priority;
  // priority is primary within the seed, so both maps_to hits come first by nodeId.
  assert.deepEqual(
    hits.map((hit) => hit.nodeId),
    [
      "concept:measure:employment",
      "concept:measure:inbound",
      "distribution:d2",
      "dataset:dup",
    ],
  );

  const byId = new Map(hits.map((hit) => [hit.nodeId, hit]));
  assert.equal(byId.get("concept:measure:employment").relation, "maps_to");
  assert.equal(byId.get("concept:measure:inbound").relation, "maps_to");
  assert.equal(byId.get("distribution:d2").relation, "has_distribution");
  assert.equal(byId.get("dataset:dup").relation, "duplicate_of");

  for (const hit of hits) {
    assert.equal(hit.seedNodeId, seed);
    assert.equal(hit.viaNodeId, seed);
    assert.equal(byId.get(hit.nodeId).seedNodeId, seed);
  }
  assert.equal(byId.get("concept:measure:employment").kind, "concept");
  assert.equal(byId.get("concept:measure:employment").label, "employment");
  assert.equal(byId.get("distribution:d2").kind, "distribution");
  assert.equal(byId.get("distribution:d2").label, "D2");

  // Depth-1 only: field f1 hangs off distribution d2, not the seed.
  assert.equal(byId.has("field:f1"), false);
  // Unrelated/evidence-less/maps_to filters and ineligible neighbors are excluded.
  assert.equal(byId.has("concept:measure:related"), false);
  assert.equal(byId.has("concept:measure:no-evidence"), false);
  assert.equal(byId.has("dataset:filtered-out"), false);
  // Self-loop not emitted as a neighbor.
  assert.equal(byId.has(seed), false);
  assert.equal(hits.danglingEdges, 1);
  assert.equal(hits.expandedNodesIsLowerBound, false);
  assert.deepEqual(hits.gaps, []);

  // Cycle-safe, direct edges only: distribution:d2 expands its direct dataset
  // and declared-field edges without recursing from field:f1.
  const fromDist = graph(["distribution:d2"], edges, eligible);
  assert.deepEqual(
    fromDist.map((hit) => hit.nodeId).sort(),
    [seed, "field:f1"],
  );

  // Concept seed expands inbound maps_to back to the mapped node.
  const fromConcept = graph(["concept:measure:employment"], edges, eligible);
  assert.deepEqual(
    fromConcept.map((hit) => hit.nodeId),
    [seed],
  );

  // Seed priority order is preserved in graph rank.
  const multiSeed = graph(["distribution:d2", seed], edges, eligible);
  assert.equal(multiSeed[0].nodeId, seed);
  assert.equal(multiSeed[0].relation, "has_distribution");
  assert.equal(multiSeed[0].seedNodeId, "distribution:d2");
});

test("graph: per-seed degree cap, total node cap, deterministic order, and cap-gap disclosure", () => {
  const seed = "dataset:roots";
  const edges = [];
  const eligible = new Set([seed]);
  for (let i = 0; i < 30; i += 1) {
    const id = `distribution:n${String(i).padStart(2, "0")}`;
    eligible.add(id);
    edges.push({
      type: "has_distribution",
      from: { nodeId: seed },
      to: { nodeId: id },
    });
  }
  const capped = graph([seed], edges, eligible);
  assert.equal(capped.length, MAX_SEED_NEIGHBORS);
  assert.equal(capped.length, 25);
  assert.deepEqual(
    capped.slice(0, 3).map((hit) => hit.nodeId),
    [
      "distribution:n00",
      "distribution:n01",
      "distribution:n02",
    ],
  );
  assert.ok(capped.gaps.includes("graph-expansion-cap"));
  assert.equal(capped.expandedNodesIsLowerBound, true);
  assert.equal(capped.truncated, false);

  // Five seeds * 25 allowed neighbors = 125 > 100 expanded-node cap.
  const rootEdges = [];
  const rootEligible = new Set();
  for (let s = 0; s < 5; s += 1) {
    const root = `dataset:r${s}`;
    rootEligible.add(root);
    for (let i = 0; i < 26; i += 1) {
      const id = `distribution:r${s}-n${String(i).padStart(2, "0")}`;
      rootEligible.add(id);
      rootEdges.push({
        type: "has_distribution",
        from: { nodeId: root },
        to: { nodeId: id },
      });
    }
  }
  const roots = [0, 1, 2, 3, 4].map((s) => `dataset:r${s}`);
  const totalCapped = graph(roots, rootEdges, rootEligible);
  assert.equal(totalCapped.length, MAX_EXPANDED_NODES);
  assert.equal(totalCapped.length, 100);
  assert.equal(totalCapped[0].seedNodeId, "dataset:r0");
  assert.equal(totalCapped[24].seedNodeId, "dataset:r0");
  assert.equal(totalCapped[25].seedNodeId, "dataset:r1");
  assert.equal(totalCapped[99].seedNodeId, "dataset:r3");
  assert.ok(totalCapped.gaps.includes("graph-expansion-cap"));
  assert.equal(totalCapped.expandedNodesIsLowerBound, true);

  // Multiple edges to the same neighbor pick the highest-priority relation.
  const dedupEdges = [
    {
      type: "duplicate_of",
      from: { nodeId: "dataset:s" },
      to: { nodeId: "dataset:n" },
    },
    {
      type: "maps_to",
      from: { nodeId: "dataset:s" },
      to: { nodeId: "dataset:n" },
      relation: "same",
      evidence: { quote: "match" },
    },
  ];
  const deduped = graph(
    ["dataset:s"],
    dedupEdges,
    new Set(["dataset:s", "dataset:n"]),
  );
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].relation, "maps_to");
  assert.equal(deduped[0].relationPriority, RELATION_PRIORITY.maps_to);
});

// ---------------------------------------------------------------------------
// RRF fusion
// ---------------------------------------------------------------------------

test("fuse: RRF k=60 exact, per-lane ranks, why shaping, tie-break and duplicate-lane handling", () => {
  const lex = [
    {
      nodeId: "node:b",
      score: 10,
      matchedFields: ["title"],
      matchedTermCount: 2,
    },
    {
      nodeId: "node:a",
      score: 5,
      matchedFields: ["label"],
      matchedTermCount: 1,
    },
  ];
  const sem = [
    {
      nodeId: "node:a",
      score: 0.5,
      matchedConceptIds: ["measure:x"],
    },
  ];
  const graphHits = [
    {
      nodeId: "node:c",
      score: 42,
      seedNodeId: "node:a",
      viaNodeId: "node:a",
      relation: "has_distribution",
    },
  ];

  const results = fuse(lex, sem, graphHits);
  assertSync(results);
  assert.equal(RRF_K, 60);
  assert.deepEqual(
    results.map((hit) => hit.nodeId),
    ["node:a", "node:b", "node:c"],
  );

  const a = results[0];
  const expectedA = 1 / (60 + 2) + 1 / (60 + 1);
  close(a.score, expectedA);
  assert.equal(a.rank, 1);
  assert.equal(a.why.rrf.k, 60);
  assert.equal(a.why.rrf.score, round6(expectedA));
  assert.deepEqual(a.why.branches.lexical, {
    rank: 2,
    bm25: 5,
    matchedFields: ["label"],
    matchedTermCount: 1,
  });
  assert.deepEqual(a.why.branches.semantic, {
    rank: 1,
    cosine: 0.5,
    matchedConceptIds: ["measure:x"],
  });
  assert.equal(a.why.branches.graph, null);

  const b = results[1];
  assert.equal(b.rank, 2);
  assert.equal(b.why.branches.lexical.rank, 1);
  assert.equal(b.why.branches.semantic, null);
  assert.equal(b.why.branches.graph, null);
  close(b.score, 1 / 61);

  const c = results[2];
  assert.equal(c.rank, 3);
  assert.deepEqual(c.why.branches.graph, {
    rank: 1,
    viaNodeId: "node:a",
    relation: "has_distribution",
    seedNodeId: "node:a",
  });
  assert.equal(c.why.branches.lexical, null);
  assert.equal(c.why.branches.semantic, null);
  close(c.score, 1 / 61);

  // Equal RRF ties break by nodeId code-point ascending (not locale order).
  const tied = fuse(
    [{ nodeId: "dataset:a", score: 1 }],
    [{ nodeId: "dataset:Z", score: 1 }],
    [],
  );
  assert.deepEqual(
    tied.map((hit) => hit.nodeId),
    ["dataset:Z", "dataset:a"],
  );

  // One occurrence per lane at the node's best rank; later duplicate ignored.
  const duplicated = fuse(
    [
      { nodeId: "node:x", score: 9, matchedFields: ["title"], matchedTermCount: 1 },
      { nodeId: "node:x", score: 1, matchedFields: ["text"], matchedTermCount: 1 },
      { nodeId: "node:y", score: 1, matchedFields: ["title"], matchedTermCount: 1 },
    ],
    [],
    [],
  );
  assert.equal(duplicated[0].nodeId, "node:x");
  assert.equal(duplicated[0].why.branches.lexical.rank, 1);
  assert.equal(duplicated[1].nodeId, "node:y");
  assert.equal(duplicated[1].why.branches.lexical.rank, 2);

  // Display scores are rounded to 6 decimals only; full RRF is retained.
  const thirds = fuse(
    [{ nodeId: "node:r", score: 1 / 3, matchedFields: [], matchedTermCount: 1 }],
    [{ nodeId: "node:r", score: 1 / 3, matchedConceptIds: [] }],
    [],
  );
  const exact = 1 / 61 + 1 / 61;
  close(thirds[0].score, exact);
  assert.equal(thirds[0].why.branches.lexical.bm25, 0.333333);
  assert.equal(thirds[0].why.branches.semantic.cosine, 0.333333);
  assert.equal(thirds[0].why.rrf.score, round6(exact));
  assert.equal(rrfFromRanks([1, 2]), 1 / 61 + 1 / 62);
  assert.equal(rrfFromRanks([null, 0, 1]), 1 / 61);
});

test("fuse: full miniature hybrid pipeline preserves match reasons, metadata, and determinism", () => {
  const docs = [
    {
      nodeId: "concept:measure:unemployment-rate",
      kind: "concept",
      label: "unemployment rate",
      labelLang: "en",
      source: "ontology",
      origin: "index",
      indexed: true,
      searchedLive: false,
      fields: { label: "unemployment rate", aliases: ["jobless rate"] },
      conceptIds: ["measure:unemployment-rate"],
    },
    {
      nodeId: "distribution:emp",
      kind: "distribution",
      label: "Employment by province",
      labelLang: "en",
      source: "open.canada.ca",
      origin: "index",
      indexed: true,
      searchedLive: false,
      fields: {
        title: "Employment by province",
        description: "Annual unemployment rate",
      },
      conceptIds: ["measure:unemployment-rate"],
    },
    {
      nodeId: "dataset:quasi",
      kind: "dataset",
      label: "Quasi-jobless households",
      labelLang: "en",
      source: "data.gov",
      origin: "index",
      indexed: true,
      searchedLive: false,
      fields: {
        title: "Quasi-jobless households",
        description: "Households with jobless members",
      },
      conceptIds: ["measure:quasi-jobless-households"],
    },
    {
      nodeId: "concept:measure:quasi-jobless-households",
      kind: "concept",
      label: "quasi-jobless households",
      labelLang: "en",
      source: "ontology",
      origin: "index",
      indexed: true,
      searchedLive: false,
      fields: { label: "quasi-jobless households" },
      conceptIds: ["measure:quasi-jobless-households"],
    },
  ];
  const edges = [
    {
      type: "maps_to",
      from: { nodeId: "distribution:emp" },
      to: { nodeId: "concept:measure:unemployment-rate" },
      relation: "same",
      evidence: { quote: "unemployment rate" },
    },
    {
      type: "related",
      from: { nodeId: "concept:measure:unemployment-rate" },
      to: {
        nodeId: "concept:measure:quasi-jobless-households",
        kind: "concept",
        label: "quasi-jobless households",
      },
    },
  ];
  const eligible = new Set(docs.map((doc) => doc.nodeId));

  const lex = lexical("jobless rate", docs);
  const sem = semantic(["measure:unemployment-rate"], docs);
  const seeds = [
    ...new Set([...lex.slice(0, 2), ...sem.slice(0, 2)].map((hit) => hit.nodeId)),
  ];
  const graphHits = graph(seeds, edges, eligible);
  const fused = fuse(lex, sem, graphHits);

  // The quasi-jobless distribution gets zero semantic cosine; only literal/graph evidence.
  assert.equal(
    sem.some((hit) => hit.nodeId === "dataset:quasi"),
    false,
  );
  const byId = new Map(fused.map((hit) => [hit.nodeId, hit]));
  assert.equal(
    byId.get("dataset:quasi").why.branches.semantic,
    null,
  );
  assert.ok(byId.get("dataset:quasi").why.branches.lexical);
  assert.ok(
    byId.get("distribution:emp").why.branches.semantic.matchedConceptIds.includes(
      "measure:unemployment-rate",
    ),
  );

  // Graph-expanded related concept is labelled with its relation and seed.
  const quasiConcept = byId.get("concept:measure:quasi-jobless-households");
  assert.ok(quasiConcept);
  assert.equal(quasiConcept.kind, "concept");
  assert.equal(quasiConcept.label, "quasi-jobless households");
  assert.equal(quasiConcept.why.branches.graph.relation, "related");
  assert.equal(
    quasiConcept.why.branches.graph.seedNodeId,
    "concept:measure:unemployment-rate",
  );

  // Compact metadata and continuous ranks.
  assert.deepEqual(
    fused.map((hit) => hit.rank),
    fused.map((_, index) => index + 1),
  );
  assert.equal(byId.get("distribution:emp").source, "open.canada.ca");
  assert.equal(byId.get("distribution:emp").origin, "index");
  assert.equal(byId.get("distribution:emp").indexed, true);
  assert.equal(byId.get("distribution:emp").searchedLive, false);

  // Why evidence never echoes raw query terms or metadata text.
  const whyText = JSON.stringify(fused.map((hit) => hit.why));
  assert.equal(whyText.includes("jobless rate"), false);
  assert.equal(whyText.includes('"jobless"'), false);
  assert.equal(whyText.includes("Households with jobless members"), false);

  // Deterministic repeatability.
  const snapshot = JSON.stringify(fused);
  for (let i = 0; i < 5; i += 1) {
    const repeat = fuse(
      lexical("jobless rate", docs),
      semantic(["measure:unemployment-rate"], docs),
      graph(seeds, edges, eligible),
    );
    assert.equal(JSON.stringify(repeat), snapshot);
  }
});

test("fuse: merges lane cap gaps, caps ranked set at 200, and keeps gap props non-enumerable", () => {
  const lex = Array.from({ length: 200 }, (_, i) => ({
    nodeId: `dataset:l${String(i).padStart(3, "0")}`,
    score: 200 - i,
    matchedFields: ["title"],
    matchedTermCount: 1,
  }));
  const sem = Array.from({ length: 200 }, (_, i) => ({
    nodeId: `distribution:s${String(i).padStart(3, "0")}`,
    score: 1,
    matchedConceptIds: ["measure:x"],
  }));
  const fused = fuse(lex, sem, []);
  assert.equal(fused.length, 200);
  assert.equal(fused.truncated, true);
  assert.equal(fused.totalMatchedIsLowerBound, true);
  assert.ok(fused.gaps.includes("candidate-cap"));
  assert.deepEqual(fused.capReasons, fused.gaps);
  assert.equal(Object.keys(fused).includes("gaps"), false);
  assert.equal(JSON.stringify(fused).includes("candidate-cap"), false);

  // Graph lane gaps are surfaced through fusion without requiring re-derivation.
  const seed = "dataset:g";
  const eligible = new Set([seed]);
  const edges = [];
  for (let i = 0; i < 26; i += 1) {
    const id = `distribution:g${i}`;
    eligible.add(id);
    edges.push({
      type: "has_distribution",
      from: { nodeId: seed },
      to: { nodeId: id },
    });
  }
  const graphHits = graph([seed], edges, eligible);
  const fusedWithGap = fuse([], [], graphHits);
  assert.ok(fusedWithGap.gaps.includes("graph-expansion-cap"));
  assert.equal(fusedWithGap.totalMatchedIsLowerBound, true);
  assert.equal(fusedWithGap.truncated, false);
});

// ---------------------------------------------------------------------------
// Node contract: query resolution and own-mapping filters
// ---------------------------------------------------------------------------

test("search: node query resolution uses longest non-overlapping spans and keeps ontology resolver unchanged", () => {
  const resolved = (query, scheme = ontology) =>
    rankHybridSearch({ query, docs: [], edges: [], ontology: scheme }).resolvedConceptIds;

  // The shorter contained 'count' is rejected across concept types for node
  // resolution, while planner/metadata ontology resolution is out of scope.
  assert.deepEqual(resolved("unemployment count"), ["measure:unemployment-count"]);
  assert.ok(resolveConcepts("unemployment count", ontology).includes("unit:count"));
  assert.deepEqual(resolved("given name count"), ["measure:name-count"]);

  // Independent disjoint matches are both retained.
  assert.deepEqual(resolved("unemployment count canada"), [
    "measure:unemployment-count",
    "geography:ca",
  ]);

  // Equal-span ambiguity keeps every matching concept ID; disjoint matches stay.
  const synthetic = {
    version: "1.0.0",
    concepts: [
      {
        id: "measure:alpha-beta",
        type: "measure",
        prefLabels: [{ value: "alpha beta", language: "en" }],
        altLabels: [],
      },
      {
        id: "unit:beta",
        type: "unit",
        prefLabels: [{ value: "beta", language: "en" }],
        altLabels: [],
      },
      {
        id: "dimension:gamma",
        type: "dimension",
        prefLabels: [{ value: "gamma", language: "en" }],
        altLabels: [],
      },
      {
        id: "unit:gamma",
        type: "unit",
        prefLabels: [{ value: "gamma", language: "en" }],
        altLabels: [],
      },
    ],
  };
  assert.deepEqual(resolved("alpha beta gamma", synthetic), [
    "measure:alpha-beta",
    "dimension:gamma",
    "unit:gamma",
  ]);
});

test("search: related-only compact mappings never supply equivalence", () => {
  const doc = { kind: "distribution", nodeId: "distribution:related", conceptIds: [],
    mappedConceptIds: ["measure:unemployment-rate"], mappingRelations: ["related"], conceptTypes: ["measure"] };
  assert.deepEqual(filterSearchDocs([doc], { mappingRelations: ["same"] }), []);
  assert.deepEqual(filterSearchDocs([doc], { mappingRelations: ["related"], conceptIds: doc.mappedConceptIds }), [doc]);
  assert.deepEqual(filterSearchDocs([{ ...doc, mappingRelations: [] }], { mappingRelations: ["same"] }), []);
});

test("search: mapping filters use actual own mappings and never match concept nodes", () => {
  const conceptDoc = {
    nodeId: "concept:measure:name-count",
    kind: "concept",
    label: "name count",
    conceptIds: ["measure:name-count"],
    conceptTypes: ["measure"],
    mappingRelations: ["same"],
    mappedConceptIds: ["measure:name-count"],
  };
  assert.deepEqual(ownMappings(conceptDoc), []);
  assert.equal(filterSearchDocs([conceptDoc], { conceptTypes: ["measure"] }).length, 0);
  assert.equal(
    filterSearchDocs([conceptDoc], { conceptIds: ["measure:name-count"] }).length,
    0
  );
  assert.equal(filterSearchDocs([conceptDoc], { mappingRelations: ["same"] }).length, 0);

  // Stale compact fields must not override an explicit own mapping inventory.
  const staleDoc = {
    nodeId: "dataset:stale-compact",
    kind: "dataset",
    conceptTypes: ["measure"],
    mappingRelations: ["same"],
    mappedConceptIds: ["measure:name-count"],
    conceptMappings: {
      dimension: [
        { conceptType: "dimension", relation: "unresolved", conceptId: null, evidence: null },
      ],
    },
  };
  assert.equal(filterSearchDocs([staleDoc], { conceptTypes: ["measure"] }).length, 0);
  assert.equal(filterSearchDocs([staleDoc], { conceptTypes: ["dimension"] }).length, 1);
  assert.equal(filterSearchDocs([staleDoc], { mappingRelations: ["same"] }).length, 0);
  assert.equal(filterSearchDocs([staleDoc], { mappingRelations: ["unresolved"] }).length, 1);
  assert.equal(
    filterSearchDocs([staleDoc], { conceptIds: ["measure:name-count"] }).length,
    0
  );

  // Compact snapshot docs expose their own all-seven-type inventory.
  const compactDoc = {
    nodeId: "distribution:compact:one",
    kind: "distribution",
    conceptTypes: [],
    mappingRelations: ["unresolved"],
    mappedConceptIds: [],
  };
  assert.equal(filterSearchDocs([compactDoc], { conceptTypes: ["measure"] }).length, 1);
  assert.equal(filterSearchDocs([compactDoc], { mappingRelations: ["same"] }).length, 0);
});

test("search: real indexed metadata filters respect own mappings and exclude concept nodes", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const snapshotsRoot = path.join(repoRoot, "public", "index", "v1", "snapshots");
  const snapshotDir = fs
    .readdirSync(snapshotsRoot)
    .map((name) => path.join(snapshotsRoot, name))
    .find((candidate) => fs.statSync(candidate).isDirectory());
  assert.ok(snapshotDir, "real indexed snapshot must exist");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(snapshotDir, "node-manifest.json"), "utf8")
  );
  const docs = [];
  for (const relPath of manifest.docs) {
    docs.push(...JSON.parse(fs.readFileSync(path.join(snapshotDir, relPath), "utf8")).docs);
  }
  assert.ok(docs.length > 0);

  const conceptDocs = docs.filter((doc) => doc.kind === "concept");
  assert.ok(conceptDocs.length > 0);
  const byTypes = filterSearchDocs(docs, { conceptTypes: ["measure"] });
  assert.ok(byTypes.length > 0);
  assert.equal(byTypes.some((doc) => doc.kind === "concept"), false);

  const unresolved = filterSearchDocs(docs, {
    mappingRelations: ["unresolved"],
    conceptTypes: ["measure"],
  });
  assert.ok(unresolved.some((doc) => doc.kind === "field"));
  assert.ok(unresolved.some((doc) => doc.kind === "distribution" && doc.conceptTypes.length === 0));

  const sampleWithConcept = docs.find(
    (doc) => doc.kind !== "concept" && doc.mappedConceptIds && doc.mappedConceptIds.length > 0
  );
  assert.ok(sampleWithConcept);
  const conceptId = sampleWithConcept.mappedConceptIds[0];
  const byConcept = filterSearchDocs(docs, { conceptIds: [conceptId] });
  assert.ok(byConcept.some((doc) => doc.nodeId === sampleWithConcept.nodeId));
  assert.equal(byConcept.some((doc) => doc.kind === "concept"), false);
});
