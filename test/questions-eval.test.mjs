import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  REPO_ROOT,
  evaluateOffline,
  loadHarvestedCorpus,
  loadHeldout,
  buildDocs,
  resolveLiveContext,
} from "../scripts/evaluate-questions.mjs";
import {
  AUDIT_SUITE_SIZE,
  buildAuditPlan,
  computeNsNameRank,
  parseEurostatJsonStatValue,
  parseNsCsv,
  runAudit,
} from "../scripts/audit-answers.mjs";
import { resolveConcepts, ontology } from "../src/questions/ontology.js";
import { lexical } from "../src/nodes/lexical.js";
import { semantic } from "../src/nodes/semantic.js";

function once(fn) {
  let cached;
  return () => {
    if (!cached) cached = fn();
    return cached;
  };
}

const heldout = once(() => loadHeldout());
const corpus = once(() => loadHarvestedCorpus());
const offline = once(() => evaluateOffline({ heldout: heldout(), corpus: corpus() }));

test("held-out corpus has broad generalization coverage across measures, publishers, and scenarios", () => {
  const data = heldout();
  assert.equal(data.version, 1);
  assert.ok(Array.isArray(data.cases));
  assert.ok(data.cases.length >= 12, `expected >= 12 held-out cases, got ${data.cases.length}`);

  const ids = new Set();
  const questions = new Set();
  const measures = new Set();
  const geographies = new Set();
  const categories = new Set();

  for (const caseDef of data.cases) {
    assert.ok(caseDef.id, "case id required");
    assert.ok(!ids.has(caseDef.id), `duplicate case id ${caseDef.id}`);
    ids.add(caseDef.id);

    assert.equal(typeof caseDef.question, "string");
    assert.ok(caseDef.question.trim().length > 0);
    assert.ok(!questions.has(caseDef.question), `duplicate question ${caseDef.question}`);
    questions.add(caseDef.question);

    categories.add(caseDef.category);
    const planner = caseDef.expect && caseDef.expect.planner;
    assert.ok(planner, `${caseDef.id} needs planner expectation`);
    for (const measure of planner.slots.measure || []) measures.add(measure);
    for (const geo of planner.slots.geography || []) geographies.add(geo);
  }

  for (const required of [
    "measure:name-count",
    "measure:population",
    "measure:unemployment-rate",
    "measure:quasi-jobless-households",
  ]) {
    assert.ok(measures.has(required), `missing measure coverage ${required}`);
  }
  for (const required of [
    "geography:ca-ns",
    "geography:us-ca",
    "geography:de",
    "geography:ca",
    "geography:fr",
  ]) {
    assert.ok(geographies.has(required), `missing geography coverage ${required}`);
  }
  for (const required of [
    "acceptance",
    "followup",
    "ambiguity",
    "semantic",
    "multilingual",
    "negative",
    "synthetic",
  ]) {
    assert.ok(categories.has(required), `missing category ${required}`);
  }

  // Follow-up cases and ambiguity cases must be present as real adversarial cases.
  const followups = data.cases.filter((c) => c.category === "followup");
  assert.ok(followups.length >= 3);
  for (const followup of followups) {
    assert.ok(followup.contextRef || followup.context, `${followup.id} needs context`);
    assert.ok(
      followup.expect.planner.changes && followup.expect.planner.changes.length > 0,
      `${followup.id} must assert typed changes`,
    );
  }
  const ambiguities = data.cases.filter((c) => c.category === "ambiguity");
  assert.ok(ambiguities.length >= 3);
  for (const ambiguous of ambiguities) {
    assert.ok(ambiguous.expect.planner.clarification, `${ambiguous.id} must require clarification`);
    assert.equal(ambiguous.expect.planner.clarification.minOptions >= 2, true);
  }
  assert.ok(Array.isArray(data.recordIds) && data.recordIds.length >= 5);
});

test("standalone offline evaluation passes every held-out check with precise coverage", () => {
  const report = offline();
  assert.equal(report.mode, "offline");
  assert.equal(report.ok, true);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.summary.passed, report.summary.cases);
  assert.ok(report.summary.cases >= 12);
  assert.equal(report.summary.plannerChecks, report.summary.cases);
  assert.ok(report.summary.conceptChecks >= 4);
  assert.ok(report.summary.searchChecks >= 8);
  assert.ok(report.summary.fixtureChecks >= 5);
  assert.ok(report.summary.positiveFixtureChecks >= 1);
  assert.ok(report.summary.nonAnswerFixtureChecks >= 5);
  assert.ok(
    report.summary.deferredLiveOutcomeChecks > 0,
    "live outcome checks must be reported as deferred, not claimed as passed offline",
  );
  assert.equal(report.coverage.deferred.length, report.summary.deferredLiveOutcomeChecks);
  assert.equal(report.live, undefined, "offline evaluation must not include live results");
  const pending = report.coverage.pendingComponents || [];
  assert.ok(pending.some((p) => p.component === "node-graph" && p.status === "not-evaluated"));
  assert.ok(pending.some((p) => p.component === "question-api" && p.status === "deferred-to-live-cli"));
  assert.ok(pending.some((p) => p.component === "publisher-row-validation"));

  const harvested = report.coverage.harvested;
  assert.equal(harvested.index, "public/index/v1");
  assert.equal(harvested.recordsMatchManifest, true);
  assert.equal(harvested.records, harvested.manifestTotalRecords);
  assert.ok(harvested.records >= 800);
  assert.ok(harvested.datasetDocs === harvested.records);
  assert.ok(harvested.distributionDocs >= 1000);
  assert.ok(harvested.conceptDocs >= 20);
  // Corrected ontology language matches removed false geography/measure
  // mappings; keep a broad floor without pinning a stale exact count.
  assert.ok(harvested.docsWithOwnMappings >= 950);
  assert.ok(harvested.multilingualEvidence >= 1);

  for (const result of report.results) {
    assert.equal(result.passed, true, `${result.id}: ${result.errors.join("; ")}`);
  }
});

test("semantic synonym jobless rate finds unemployment rate and never equates quasi-jobless households", () => {
  assert.deepEqual(resolveConcepts("jobless rate", ontology), ["measure:unemployment-rate"]);
  assert.deepEqual(resolveConcepts("unemployment rate", ontology), ["measure:unemployment-rate"]);
  assert.deepEqual(
    resolveConcepts("quasi-jobless households", ontology),
    ["measure:quasi-jobless-households"],
  );
  assert.ok(
    !resolveConcepts("jobless rate", ontology).includes("measure:quasi-jobless-households"),
  );

  const data = heldout();
  const jobless = data.cases.find((c) => c.id === "france-jobless-rate-synonym");
  const quasi = data.cases.find((c) => c.id === "quasi-jobless-distinct-measure");
  assert.ok(jobless && jobless.searchFixture);
  assert.ok(quasi && quasi.searchFixture);

  const fixtureDocs = jobless.searchFixture.docs;
  const lexHits = lexical(jobless.searchFixture.query, fixtureDocs);
  const semHits = semantic(jobless.searchFixture.concepts, fixtureDocs);
  assert.ok(semHits.some((h) => h.nodeId === "distribution:fixture-unemployment"));
  assert.ok(!semHits.some((h) => h.nodeId === "distribution:fixture-quasi"));
  assert.ok(lexHits.some((h) => h.nodeId === "distribution:fixture-quasi"));

  const quasiSem = semantic(quasi.searchFixture.concepts, quasi.searchFixture.docs);
  assert.ok(quasiSem.some((h) => h.nodeId === "distribution:fixture-quasi"));
  assert.ok(!quasiSem.some((h) => h.nodeId === "distribution:fixture-unemployment"));

  const result = offline();
  for (const id of ["france-jobless-rate-synonym", "quasi-jobless-distinct-measure"]) {
    const entry = result.results.find((r) => r.id === id);
    assert.equal(entry.passed, true, `${id}: ${entry.errors.join("; ")}`);
  }
});

test("semantic versus literal matching and multilingual evidence labels are both retained", () => {
  const c = corpus();
  const data = heldout();
  const caseDef = data.cases.find((x) => x.id === "france-inhabitants-multilingual");
  assert.ok(caseDef && caseDef.searchFixture);
  const fixtureDocs = caseDef.searchFixture.docs;
  const lexHits = lexical("inhabitants", fixtureDocs);
  const semHits = semantic(["measure:population"], fixtureDocs);
  assert.ok(semHits.some((h) => h.nodeId === "distribution:fixture-pop-fr"));
  assert.ok(!semHits.some((h) => h.nodeId === "dataset:fixture-inhabitants"));
  assert.ok(lexHits.some((h) => h.nodeId === "dataset:fixture-inhabitants"));
  assert.ok(!lexHits.some((h) => h.nodeId === "distribution:fixture-pop-fr"));

  // Harvested metadata keeps original-language evidence quotes and localized labels.
  const nonEnglish = c.multilingualEvidence.filter(
    (e) => e.quoteLanguage && !/^(en|en-|eng$)/i.test(e.quoteLanguage),
  );
  assert.ok(nonEnglish.length > 0);
  assert.ok(
    nonEnglish.some((e) => e.quoteLanguage === "fr" && e.quote === "Population"),
    "expected preserved French evidence quote from harvested metadata",
  );
  assert.ok(
    nonEnglish.every((e) => typeof e.quote === "string" && e.quote.length > 0),
  );

  const frenchHits = lexical("Population résidante", c.docs);
  assert.ok(
    frenchHits.some((h) => h.source === "data.europa.eu"),
    "French lexical query should match harvested data.europa.eu metadata",
  );
  const germanHits = lexical("Bevölkerung", c.docs);
  assert.ok(germanHits.length > 0, "German lexical query should match retained localized metadata");
  assert.equal(lexical("inhabitants", c.docs).length > 0, true);
});

test("positive-answer coverage guard and zero wrong figures on a novel synthetic fixture", () => {
  const report = offline();
  const guard = report.coverage.positiveAnswerGuard;
  assert.equal(guard.passed, true);
  assert.ok(guard.offlineValidatedAnswerFixtures >= 1);
  assert.equal(guard.wrongFigures, 0);
  assert.ok(guard.livePositiveAnswersDeferred >= 1);

  const figureCheck = report.coverage.figureChecks.find(
    (f) => f.id === "synthetic-portugal-answered",
  );
  assert.ok(figureCheck);
  assert.equal(figureCheck.passed, true);
  assert.deepEqual(figureCheck.actualRows, [["PT", 2023, "persons", 10500000]]);
  assert.ok(!JSON.stringify(figureCheck.actualRows).includes("10400000"));
  assert.ok(!JSON.stringify(figureCheck.actualRows).includes("68000000"));

  // Novel synthetic identifiers must not exist in the harvested index, proving
  // the answer path is generic rather than a known-record branch.
  const caseDef = heldout().cases.find((c) => c.id === "synthetic-portugal-answered");
  const fixture = caseDef.fixture;
  const sourceBase = heldout().fixtures[fixture.sourceRef];
  const distributionKey = sourceBase.distribution.key;
  const datasetKey = sourceBase.dataset.key;
  const harvested = corpus().records;
  assert.ok(!harvested.some((r) => r.key === datasetKey));
  assert.ok(
    !harvested.some((r) => (r.distributions || []).some((d) => d.key === distributionKey)),
  );
});

test("specific non-answers are distinct and never produce figures", () => {
  const report = offline();
  const fixtureCases = heldout().cases.filter((c) => c.fixture);
  const expectedOutcomes = new Set();
  for (const caseDef of fixtureCases) {
    const outcome = caseDef.fixture.expectOutcome || "answered";
    expectedOutcomes.add(outcome);
    const result = report.results.find((r) => r.id === caseDef.id);
    assert.ok(result, `missing result for ${caseDef.id}`);
    assert.equal(result.passed, true, `${caseDef.id}: ${result.errors.join("; ")}`);
  }
  for (const required of [
    "ineligible-licence",
    "unsupported-by-available-data",
    "empty",
    "no-qualifying-rows",
    "source-unavailable",
  ]) {
    assert.ok(expectedOutcomes.has(required), `missing non-answer outcome ${required}`);
  }
  assert.ok(expectedOutcomes.has("answered"), "positive answer fixture must exist");
});

test("coverage paths: data.europa.eu European population, German Eurostat registry evidence, Open Canada discovery, StatCan offline snapshot", () => {
  const c = corpus();
  const data = heldout();

  // data.europa.eu harvested metadata verifies European population coverage by
  // measure. After correcting misleading language matches (e.g. French "de"),
  // this snapshot has no verified geography:de population distribution there;
  // that is a genuine German-coverage gap on the EU portal.
  const dataEuropaPopulation = c.docs.filter(
    (d) =>
      d.kind === "distribution" &&
      d.source === "data.europa.eu" &&
      d.conceptIds.includes("measure:population"),
  );
  assert.ok(dataEuropaPopulation.length >= 100);
  const dataEuropaGermany = dataEuropaPopulation.filter((d) =>
    d.conceptIds.includes("geography:de"),
  );
  assert.equal(
    dataEuropaGermany.length,
    0,
    "data.europa.eu must not infer geography:de from language text such as French 'de'",
  );

  // Registry Eurostat distribution separately verifies German population
  // evidence: confirmed-open licence plus measure/geography/period/unit concepts.
  const eurostat = c.records.find((r) => r.key === "registry:eurostat:demo_gind");
  assert.ok(eurostat, "registry Eurostat record missing from harvested index");
  const eurostatPopulation = (eurostat.distributions || []).find(
    (d) => d.key === "registry:eurostat:demo_gind:population",
  );
  assert.ok(eurostatPopulation, "registry Eurostat population distribution missing");
  assert.equal(eurostatPopulation.licenceClaim?.status, "confirmed-open");
  const eurostatConcepts = new Set();
  for (const entries of Object.values(eurostatPopulation.conceptMappings || {})) {
    for (const entry of entries || []) {
      if (
        entry.relation === "same" &&
        typeof entry.conceptId === "string" &&
        entry.evidence &&
        typeof entry.evidence.quote === "string" &&
        entry.evidence.quote
      ) {
        eurostatConcepts.add(entry.conceptId);
      }
    }
  }
  for (const conceptId of [
    "measure:population",
    "geography:de",
    "period:january-1",
    "unit:persons",
  ]) {
    assert.ok(eurostatConcepts.has(conceptId), `Eurostat distribution missing ${conceptId}`);
  }
  const germanRegistryDocs = c.docs.filter(
    (d) =>
      d.kind === "distribution" &&
      d.source === "registry" &&
      d.conceptIds.includes("measure:population") &&
      d.conceptIds.includes("geography:de"),
  );
  assert.ok(
    germanRegistryDocs.some(
      (d) => d.nodeId === "distribution:registry:eurostat:demo_gind:population",
    ),
  );

  assert.ok(
    data.cases.some(
      (x) =>
        x.id === "germany-population-jan1-2023" &&
        x.expect.search.harvestedCandidates.source === "data.europa.eu" &&
        x.expect.search.harvestedCandidates.concepts.includes("measure:population") &&
        !x.expect.search.harvestedCandidates.concepts.includes("geography:de") &&
        x.expect.search.harvestedRegistryEvidence?.distributionKey ===
          "registry:eurostat:demo_gind:population" &&
        x.expect.search.harvestedRegistryEvidence.concepts.includes("geography:de"),
    ),
  );

  // Open Canada discovery candidates exist in harvested metadata.
  const openCanadaNs = c.docs.filter(
    (d) =>
      d.kind === "distribution" &&
      d.source === "open.canada.ca" &&
      d.conceptIds.includes("measure:name-count") &&
      d.conceptIds.includes("geography:ca-ns"),
  );
  assert.ok(openCanadaNs.length >= 1);
  const nsRecord = c.records.find(
    (r) => r.key === "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
  );
  assert.ok(nsRecord, "Nova Scotia record missing from harvested index");
  assert.ok(
    (nsRecord.distributions || []).some(
      (d) =>
        d.key === "socrata:emf8-vmuy" &&
        d.licenceClaim &&
        d.licenceClaim.status === "confirmed-open",
    ),
  );

  // StatCan is an offline-only harvested snapshot: dataset docs exist, no distributions.
  const statcanRecords = c.records.filter((r) => r.source === "statcan");
  assert.ok(statcanRecords.length >= 100);
  assert.equal(
    statcanRecords.reduce((sum, r) => sum + (r.distributions || []).length, 0),
    0,
  );
  const statcanSource = (c.manifest.sources || []).find((s) => s.source === "statcan");
  assert.ok(statcanSource);
  assert.ok(
    (statcanSource.gaps || []).some((g) => g.code === "no-bounded-live-endpoint"),
    "StatCan manifest must disclose no bounded live endpoint",
  );
  const statcanHits = lexical("commodity price index", c.docs);
  assert.ok(statcanHits.some((h) => h.nodeId === "dataset:statcan:10100073"));

  // Source-unavailable is distinct from other non-answers in the mock fixture suite.
  const report = offline();
  for (const id of [
    "germany-population-jan1-2023",
    "coverage-open-canada-discovery",
    "coverage-statcan-offline-discovery",
    "fixture-source-unavailable",
  ]) {
    const result = report.results.find((r) => r.id === id);
    assert.ok(result, `missing coverage result ${id}`);
    assert.equal(result.passed, true, `${id}: ${result.errors.join("; ")}`);
  }
});

test("source scan rejects held-out question strings and record-specific IDs in runtime modules", () => {
  const runtimeDir = path.join(REPO_ROOT, "src/questions");
  const files = fs
    .readdirSync(runtimeDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => path.join(runtimeDir, name));
  assert.ok(files.length > 0);

  const sources = files.map((file) => ({
    file: path.relative(REPO_ROOT, file),
    raw: fs.readFileSync(file, "utf8"),
    normalized: fs
      .readFileSync(file, "utf8")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/\s+/g, " "),
  }));

  const data = heldout();
  const forbiddenTexts = [];
  for (const caseDef of data.cases) {
    forbiddenTexts.push({
      kind: "question",
      value: caseDef.question,
      normalized: caseDef.question
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\s+/g, " "),
    });
  }
  for (const recordId of data.recordIds) {
    forbiddenTexts.push({
      kind: "record-id",
      value: recordId,
      normalized: recordId.toLowerCase(),
    });
  }
  for (const fixture of Object.values(data.fixtures || {})) {
    if (fixture && fixture.distribution && fixture.distribution.key) {
      forbiddenTexts.push({
        kind: "fixture-id",
        value: fixture.distribution.key,
        normalized: fixture.distribution.key.toLowerCase(),
      });
    }
    if (fixture && fixture.dataset && fixture.dataset.key) {
      forbiddenTexts.push({
        kind: "fixture-id",
        value: fixture.dataset.key,
        normalized: fixture.dataset.key.toLowerCase(),
      });
    }
  }
  for (const caseDef of data.cases) {
    for (const doc of (caseDef.searchFixture && caseDef.searchFixture.docs) || []) {
      forbiddenTexts.push({
        kind: "fixture-node",
        value: doc.nodeId,
        normalized: doc.nodeId.toLowerCase(),
      });
    }
  }

  for (const source of sources) {
    for (const forbidden of forbiddenTexts) {
      const needle =
        forbidden.kind === "question" ? forbidden.normalized : forbidden.normalized;
      const haystack =
        forbidden.kind === "question" ? source.normalized : source.normalized;
      assert.equal(
        haystack.includes(needle),
        false,
        `${source.file} must not contain held-out ${forbidden.kind}: ${forbidden.value}`,
      );
    }
  }
});

test("evaluation CLI runs offline deterministically and keeps live checks opt-in", () => {
  const script = path.join(REPO_ROOT, "scripts/evaluate-questions.mjs");
  const output = execFileSync(
    process.execPath,
    [script, "--json", "--filter", "synthetic-portugal-answered"],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 30000 },
  );
  const report = JSON.parse(output);
  assert.equal(report.mode, "offline");
  assert.equal(report.ok, true);
  assert.equal(report.summary.cases, 1);
  assert.equal(report.live, undefined);
  assert.equal(report.results[0].id, "synthetic-portugal-answered");

  const help = execFileSync(process.execPath, [script, "--help"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.match(help, /--live <baseUrl>/);
  assert.match(help, /Offline evaluation \(default, no network\)/);

  const scriptText = fs.readFileSync(script, "utf8");
  assert.match(scriptText, /if \(args\.live\)/);
  assert.match(scriptText, /process\.exitCode/);
});

test("harvested corpus builder preserves own evidence-backed mappings only", () => {
  const records = [
    {
      key: "test:r1",
      source: "test-source",
      title: "Title one",
      conceptMappings: {
        measure: [
          {
            relation: "same",
            conceptId: "measure:population",
            evidence: { quote: "population", sourcePath: "title" },
          },
        ],
      },
      distributions: [
        {
          key: "test:d1",
          title: "Distribution one",
          conceptMappings: {
            measure: [
              {
                relation: "same",
                conceptId: "measure:population",
                evidence: { quote: "Population", quoteLanguage: "fr", sourcePath: "description" },
              },
            ],
            geography: [
              {
                relation: "related",
                conceptId: "geography:de",
                evidence: { quote: "de", sourcePath: "description" },
              },
            ],
          },
          columns: [{ name: "value" }],
        },
        {
          key: "test:d2",
          title: "Distribution without evidence",
          conceptMappings: {
            measure: [{ relation: "same", conceptId: "measure:population" }],
          },
        },
        {
          key: "test:d3",
          title: "Unresolved distribution",
          conceptMappings: {
            measure: [{ relation: "unresolved", conceptId: null, evidence: null }],
          },
        },
      ],
    },
  ];
  const built = buildDocs(records);
  const byId = new Map(built.docs.map((d) => [d.nodeId, d]));
  assert.deepEqual(byId.get("distribution:test:d1").conceptIds, ["measure:population"]);
  assert.deepEqual(byId.get("distribution:test:d2").conceptIds, []);
  assert.deepEqual(byId.get("distribution:test:d3").conceptIds, []);
  assert.deepEqual(byId.get("dataset:test:r1").conceptIds, ["measure:population"]);
  assert.ok(
    built.multilingualEvidence.some(
      (e) => e.quoteLanguage === "fr" && e.quote === "Population",
    ),
  );
  assert.equal(built.multilingualEvidence.length, 1);
});

test("live expectations preserve publisher uppercase and Nova Scotia 2025 cutoff ties", () => {
  const data = heldout();
  const ns2024 = data.cases.find((c) => c.id === "ns-names-2024-paraphrase");
  const ns2025 = data.cases.find((c) => c.id === "ns-names-2025-followup");
  assert.ok(ns2024 && ns2025);
  assert.deepEqual(ns2024.expect.outcome.rows, [
    [1, "CHARLOTTE", 35],
    [2, "AMELIA", 31],
    [3, "ISLA", 29],
    [3, "OLIVIA", 29],
    [5, "IVY", 27],
  ]);
  assert.deepEqual(ns2025.expect.outcome.rows, [
    [1, "CHARLOTTE", 43],
    [2, "VIOLET", 32],
    [3, "LAINEY", 26],
    [4, "AVA", 25],
    [5, "AMELIA", 24],
    [5, "IVY", 24],
    [5, "LILY", 24],
    [5, "NORA", 24],
  ]);
  assert.equal(ns2025.expect.outcome.minRowCount, 8);
});

test("live follow-up contexts are contract-shaped and never send synthetic candidate IDs", () => {
  const data = heldout();
  const allowedContextKeys = new Set([
    "version",
    "threadId",
    "slots",
    "selectedCandidateId",
    "operation",
    "source",
  ]);
  const allowedSlotKeys = new Set([
    "operation",
    "measure",
    "geography",
    "period",
    "dimensions",
    "population",
    "unit",
    "rowMeaning",
    "rank",
    "filters",
  ]);

  for (const caseDef of data.cases.filter((c) => c.expect && c.expect.outcome)) {
    const context = resolveLiveContext(data, caseDef);
    if (!context) continue;
    assert.equal(context.version, 1, `${caseDef.id} context version`);
    for (const key of Object.keys(context)) {
      assert.ok(allowedContextKeys.has(key), `${caseDef.id} unknown context key ${key}`);
    }
    if (context.slots) {
      for (const key of Object.keys(context.slots)) {
        assert.ok(allowedSlotKeys.has(key), `${caseDef.id} unknown slot key ${key}`);
      }
    }
  }

  const nationwide = data.cases.find((c) => c.id === "nationwide-followup-no-state-relabel");
  assert.ok(nationwide);
  assert.equal(nationwide.contextRef, "contextCa2023");
  assert.equal(nationwide.liveContextRef, "contextCa2023Live");
  assert.equal(data.fixtures.contextCa2023.selectedCandidateId, "cand-ca-review");
  const liveContext = resolveLiveContext(data, nationwide);
  assert.deepEqual(liveContext.slots, data.fixtures.contextCa2023.slots);
  assert.equal("selectedCandidateId" in liveContext, false);

  const followup = data.cases.find((c) => c.id === "ns-names-2025-followup");
  const thread = {
    version: 1,
    threadId: "t-contract-thread",
    slots: { ...data.fixtures.contextNs2024.slots, period: { kind: "year", year: 2024 } },
    selectedCandidateId: "cand:open.canada.ca:example#socrata:emf8-vmuy",
  };
  const previousThreads = new Map([["ns-names-2024-paraphrase", thread]]);
  assert.deepEqual(resolveLiveContext(data, followup, previousThreads), thread);
  assert.equal("selectedCandidateId" in resolveLiveContext(data, followup), false);
});

test("audit parser reads Eurostat JSON-stat and Nova Scotia cutoff ties independently", () => {
  const jsonstat = {
    id: ["freq", "indic_de", "geo", "time"],
    size: [1, 2, 1, 1],
    dimension: {
      freq: { category: { index: { A: 0 }, label: { A: "Annual" } } },
      indic_de: {
        category: {
          index: { AVG: 0, JAN: 1 },
          label: { AVG: "Average population - total", JAN: "Population on 1 January - total" },
        },
      },
      geo: { category: { index: { DE: 0 }, label: { DE: "Germany" } } },
      time: { category: { index: { 2020: 0 }, label: { 2020: "2020" } } },
    },
    value: { "0": 1, "1": 83166711 },
  };
  assert.deepEqual(
    parseEurostatJsonStatValue(jsonstat, { geo: "DE", year: 2020 }),
    { geo: "DE", year: 2020, geoName: "Germany", value: 83166711 },
  );

  const csv = [
    '"YEAR","SEX","FIRST NAME","COUNT"',
    '"2025","F","CHARLOTTE","43"',
    '"2025","F","VIOLET","32"',
    '"2025","F","LAINEY","26"',
    '"2025","F","AVA","25"',
    '"2025","F","AMELIA","24"',
    '"2025","F","IVY","24"',
    '"2025","F","LILY","24"',
    '"2025","F","NORA","24"',
    '"2025","F","ELLA","23"',
    '"2025","M","OLIVER","99"',
  ].join("\n");
  const records = parseNsCsv(csv);
  const ranked = computeNsNameRank(records, { year: 2025, sex: "F", n: 5 });
  assert.deepEqual(ranked.rows, [
    [1, "CHARLOTTE", 43],
    [2, "VIOLET", 32],
    [3, "LAINEY", 26],
    [4, "AVA", 25],
    [5, "AMELIA", 24],
    [5, "IVY", 24],
    [5, "LILY", 24],
    [5, "NORA", 24],
  ]);
  assert.equal(ranked.cutoff, 24);
  assert.equal(ranked.rowsAtCutoff, 4);
  assert.equal(ranked.qualifyingRows, 9);
  assert.equal(ranked.exceedsRequestedN, true);
});

test("audit CLI plans exactly 20 answers and stores no hardcoded publisher figures", () => {
  const eurostat = buildAuditPlan();
  assert.equal(eurostat.length, AUDIT_SUITE_SIZE);
  assert.equal(eurostat.filter((item) => item.geo === "DE").length, 10);
  assert.equal(eurostat.filter((item) => item.geo === "FR").length, 10);
  assert.deepEqual(
    [...new Set(eurostat.map((item) => item.year))],
    [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
  );
  for (const item of eurostat) {
    assert.match(item.question, /on 1 January \d{4}\?$/);
  }
  const mixed = buildAuditPlan({ suite: "mixed" });
  assert.equal(mixed.length, AUDIT_SUITE_SIZE);
  assert.equal(mixed.filter((item) => item.kind === "eurostat").length, 18);
  assert.deepEqual(
    mixed.filter((item) => item.kind === "ns-names").map((item) => item.year),
    [2024, 2025],
  );

  const scriptText = fs.readFileSync(path.join(REPO_ROOT, "scripts/audit-answers.mjs"), "utf8");
  assert.doesNotMatch(scriptText, /\b\d{8}\b/, "publisher population figures must not be hardcoded");
  assert.doesNotMatch(scriptText, /CHARLOTTE|AMELIA|ISLA|OLIVIA|VIOLET|LAINEY/);
});

test("audit CLI help/dry-run stay offline and missing BASE_URL fails without network", () => {
  const script = path.join(REPO_ROOT, "scripts/audit-answers.mjs");
  const help = execFileSync(process.execPath, [script, "--help"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.match(help, /--base-url <url>/);
  assert.match(help, /BASE_URL/);
  assert.match(help, /20 answered questions/);

  const dry = execFileSync(process.execPath, [script, "--dry-run"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
  const report = JSON.parse(dry);
  assert.equal(report.ok, true);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.planned, AUDIT_SUITE_SIZE);
  assert.equal(report.selected, AUDIT_SUITE_SIZE);
  assert.equal(report.items.length, AUDIT_SUITE_SIZE);
  assert.equal(report.items[0].id, "eurostat-de-2015");
  assert.equal(report.items[19].id, "eurostat-fr-2024");

  let failed = null;
  try {
    execFileSync(process.execPath, [script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, BASE_URL: "", AUDIT_BASE_URL: "" },
    });
  } catch (error) {
    failed = error;
  }
  assert.ok(failed, "audit CLI must fail without a base URL");
  assert.notEqual(failed.status, 0);
  assert.match(String(failed.stderr), /no base URL/);
});

test("audit live logic compares publisher rows, evidence, filters, and replay using injected fetch", async () => {
  const expectedValues = {
    "DE:2015": 12345678,
    "DE:2016": 12345679,
  };
  function jsonstatForUrl(url) {
    const geos = [...new Set(url.searchParams.getAll("geo"))];
    const years = [...new Set(url.searchParams.getAll("time"))];
    const geoIndex = {};
    const timeIndex = {};
    geos.forEach((geo, i) => {
      geoIndex[geo] = i;
    });
    years.forEach((year, i) => {
      timeIndex[year] = i;
    });
    const sizes = [1, 2, geos.length, years.length];
    const value = {};
    for (const geo of geos) {
      for (const year of years) {
        const flat =
          (((0 * 2 + 1) * geos.length + geoIndex[geo]) * years.length) + timeIndex[year];
        value[String(flat)] = expectedValues[`${geo}:${year}`];
      }
    }
    return {
      id: ["freq", "indic_de", "geo", "time"],
      size: sizes,
      dimension: {
        freq: { category: { index: { A: 0 }, label: { A: "Annual" } } },
        indic_de: {
          category: {
            index: { AVG: 0, JAN: 1 },
            label: { AVG: "Average population - total", JAN: "Population on 1 January - total" },
          },
        },
        geo: {
          category: {
            index: geoIndex,
            label: { DE: "Germany", FR: "France" },
          },
        },
        time: { category: { index: timeIndex, label: Object.fromEntries(years.map((y) => [y, y])) } },
      },
      value,
    };
  }

  function answeredEnvelope(question) {
    const match = /(Germany|France) on 1 January (\d{4})/.exec(question);
    const geo = match[1] === "Germany" ? "DE" : "FR";
    const year = Number(match[2]);
    const geoName = match[1];
    const value = expectedValues[`${geo}:${year}`];
    const resourceUrl =
      `https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/demo_gind` +
      `?format=JSON&lang=EN&geo=${geo}&time=${year}`;
    const requested = {
      measure: ["measure:population"],
      geography: [`geography:${geo.toLowerCase()}`],
      period: { kind: "date", year, month: 1, day: 1 },
      dimensions: [],
      filters: {},
    };
    const reproducibleQuery = {
      resource: { url: resourceUrl },
      filters: { requested },
      scope: {
        geography: [`geography:${geo.toLowerCase()}`],
        period: { kind: "date", year, month: 1, day: 1 },
      },
    };
    const evidence = {
      publisher: "Eurostat",
      dataset: "Population on 1 January (demo_gind)",
      resourceUrl,
      period: `1 January ${year}`,
      filters: {},
      calculation: {
        operation: "lookup",
        partial: false,
        params: {},
        inputs: {
          filters: {
            geography: [`geography:${geo.toLowerCase()}`],
            period: { kind: "date", year, month: 1, day: 1 },
            dimensions: [],
            filters: {},
          },
        },
      },
      retrievedAt: "2026-01-02T03:04:05.000Z",
      licence: {
        id: "CC-BY-4.0",
        url: "https://creativecommons.org/licenses/by/4.0/",
        commercial: true,
        shareAlike: false,
        credit: "Eurostat, CC BY 4.0",
      },
      credit: "Eurostat, CC BY 4.0",
      limitations: [],
      changes: [],
      freshOrTemporary: "fresh",
      sourceStatus: { reachable: true, queryable: true },
      reproducibleQuery,
    };
    const answer = {
      columns: [
        { name: "geo", type: "string" },
        { name: "year", type: "integer" },
        { name: "geo_name", type: "string" },
        { name: "value", type: "integer" },
      ],
      rows: [[geo, year, geoName, value]],
      rowCount: 1,
      chart: null,
    };
    const token = `tok-${geo}-${year}`;
    return {
      outcome: "answered",
      answer,
      scope: { filters: [] },
      evidence: [evidence],
      replay: { token, query: reproducibleQuery },
    };
  }

  const calls = [];
  async function fetchImpl(url, init = {}) {
    calls.push(`${init.method || "GET"} ${url}`);
    if (url.includes("/eurostat/api/dissemination/statistics/1.0/data/demo_gind")) {
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify(jsonstatForUrl(new URL(url))),
      };
    }
    if (url.endsWith("/dcp/questions") && init.method === "POST") {
      const body = JSON.parse(init.body);
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify(answeredEnvelope(body.question)),
      };
    }
    const replayMatch = /\/dcp\/questions\/replay\/(.+)$/.exec(url);
    if (replayMatch && (init.method || "GET") === "GET") {
      const token = decodeURIComponent(replayMatch[1]);
      const [, geo, year] = /^tok-([A-Z]{2})-(\d{4})$/.exec(token);
      const env = answeredEnvelope(`What was the resident population of ${geo === "DE" ? "Germany" : "France"} on 1 January ${year}?`);
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            replayStatus: "unchanged",
            originalRetrievedAt: env.evidence[0].retrievedAt,
            replayedAt: "2026-01-02T03:05:05.000Z",
            differences: [],
            answer: env.answer,
            evidence: [env.evidence[0]],
            outcome: "answered",
            cacheStatus: "miss",
          }),
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  }

  const report = await runAudit({
    baseUrl: "http://audit.test",
    suite: "eurostat",
    limit: 2,
    timeoutMs: 1000,
    concurrency: 1,
    fetchImpl,
  });
  assert.equal(report.ok, false, "partial audit is not the complete 20-answer audit");
  assert.equal(report.summary.planned, 20);
  assert.equal(report.summary.selected, 2);
  assert.equal(report.summary.complete, false);
  assert.equal(report.summary.requested, 2);
  assert.equal(report.summary.answered, 2);
  assert.equal(report.summary.publisherParityPassed, 2);
  assert.equal(report.summary.evidencePassed, 2);
  assert.equal(report.summary.filtersPassed, 2);
  assert.equal(report.summary.replayPassed, 2);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.failures.length, 0);
  assert.ok(calls.some((call) => call.includes("social")) === false);
  assert.ok(calls.filter((call) => call.startsWith("POST")).length === 2);
  assert.ok(calls.filter((call) => call.includes("/replay/")).length === 2);
});
