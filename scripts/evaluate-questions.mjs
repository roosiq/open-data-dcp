// Standalone held-out evaluation harness for the open-data question flow.
//
// Offline (default, no network):
//   - planner checks for every held-out case
//   - ontology synonym / related-distinct checks
//   - lexical + semantic + RRF fusion checks over harvested metadata and
//     controlled lane fixtures
//   - validate/calculate outcome checks against synthetic metadata/distribution
//     fixtures (including exact rows and no-figure non-answers)
//
// Optional later live evaluation (explicit flag only, never used by npm test):
//   node scripts/evaluate-questions.mjs --live http://127.0.0.1:8787
//
// The offline report distinguishes deferred live outcome checks from checks that
// actually ran, so synthetic fixtures are never reported as live verification.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { planQuestion } from "../src/questions/planner.js";
import { resolveConcepts, ontology } from "../src/questions/ontology.js";
import { validate } from "../src/questions/validate.js";
import { calculate } from "../src/questions/calculate.js";
import { lexical } from "../src/nodes/lexical.js";
import { semantic } from "../src/nodes/semantic.js";
import { fuse } from "../src/nodes/fuse.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..");

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameValue(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function shallowMerge(base, overrides) {
  return { ...clone(base), ...clone(overrides || {}) };
}

export function loadHeldout(root = REPO_ROOT) {
  const file = path.join(root, "test/fixtures/questions/heldout.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function ownSameConceptIds(mappings) {
  const ids = new Set();
  if (!mappings || typeof mappings !== "object") return [];
  for (const entries of Object.values(mappings)) {
    if (!Array.isArray(entries)) continue;
    for (const mapping of entries) {
      if (!mapping || mapping.relation !== "same") continue;
      if (typeof mapping.conceptId !== "string" || !mapping.conceptId) continue;
      const quote = mapping.evidence && mapping.evidence.quote;
      if (typeof quote !== "string" || quote.length === 0) continue;
      ids.add(mapping.conceptId);
    }
  }
  return [...ids].sort();
}

function conceptLabel(concept) {
  const pref = concept.prefLabel;
  if (pref && typeof pref.en === "string") return pref.en;
  if (Array.isArray(concept.prefLabels)) {
    const en = concept.prefLabels.find((l) => l && l.language === "en");
    if (en && typeof en.value === "string") return en.value;
  }
  return concept.id;
}

function conceptAliases(concept) {
  const alt = concept.altLabel;
  if (alt && Array.isArray(alt.en)) return [...alt.en];
  if (Array.isArray(concept.altLabels)) {
    return concept.altLabels
      .filter((l) => l && typeof l.value === "string")
      .map((l) => l.value);
  }
  return [];
}

export function buildDocs(records) {
  const docs = [];
  const multilingualEvidence = [];

  for (const concept of ontology.concepts || []) {
    const label = conceptLabel(concept);
    docs.push({
      nodeId: `concept:${concept.id}`,
      kind: "concept",
      label,
      labelLang: "en",
      source: null,
      origin: "index",
      indexed: true,
      searchedLive: false,
      conceptIds: [concept.id],
      fields: {
        label,
        aliases: conceptAliases(concept),
      },
    });
  }

  for (const record of records) {
    const recordConceptIds = ownSameConceptIds(record.conceptMappings);
    docs.push({
      nodeId: `dataset:${record.key}`,
      kind: "dataset",
      label: record.title || record.key,
      labelLang: record.language || null,
      source: record.source,
      origin: "index",
      indexed: true,
      searchedLive: false,
      conceptIds: recordConceptIds,
      fields: {
        title: record.title || "",
        description: record.description || "",
        keywords: record.keywords || [],
        themes: record.themes || [],
        localizedMetadata: record.localizedMetadata || [],
        columns: [],
      },
    });

    for (const distribution of record.distributions || []) {
      const conceptIds = ownSameConceptIds(distribution.conceptMappings);
      for (const entries of Object.values(distribution.conceptMappings || {})) {
        for (const mapping of entries || []) {
          if (!mapping || mapping.relation !== "same") continue;
          if (!mapping.conceptId || !mapping.evidence || !mapping.evidence.quote) continue;
          const lang = mapping.evidence.quoteLanguage;
          if (!lang || /^(en|en-|eng$)/i.test(lang)) continue;
          multilingualEvidence.push({
            nodeId: `distribution:${distribution.key}`,
            source: record.source,
            conceptId: mapping.conceptId,
            quote: mapping.evidence.quote,
            quoteLanguage: lang,
            sourcePath: mapping.evidence.sourcePath || null,
          });
        }
      }
      docs.push({
        nodeId: `distribution:${distribution.key}`,
        kind: "distribution",
        label: distribution.title || record.title || distribution.key,
        labelLang: distribution.language || record.language || null,
        source: record.source,
        origin: "index",
        indexed: true,
        searchedLive: false,
        conceptIds,
        fields: {
          title: distribution.title || record.title || "",
          description: distribution.description || record.description || "",
          keywords: distribution.keywords || record.keywords || [],
          themes: distribution.themes || record.themes || [],
          localizedMetadata:
            distribution.localizedMetadata || record.localizedMetadata || [],
          columns: distribution.columns || [],
        },
      });
    }
  }

  return {
    docs,
    multilingualEvidence,
    stats: {
      records: records.length,
      datasetDocs: records.length,
      distributionDocs: docs.filter((d) => d.kind === "distribution").length,
      conceptDocs: docs.filter((d) => d.kind === "concept").length,
      totalDocs: docs.length,
      docsWithOwnMappings: docs.filter((d) => d.conceptIds && d.conceptIds.length > 0).length,
      multilingualEvidence: multilingualEvidence.length,
    },
  };
}

export function loadHarvestedCorpus(root = REPO_ROOT) {
  const indexPath = path.join(root, "public/index/v1");
  const manifestPath = path.join(indexPath, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const records = [];
  for (const shard of manifest.shards || []) {
    const shardPath = path.join(indexPath, shard.path);
    const data = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    for (const record of data.records || []) records.push(record);
  }
  const built = buildDocs(records);
  return {
    manifest,
    records,
    ...built,
    integrity: {
      manifestTotalRecords: manifest.totalRecords,
      loadedRecords: records.length,
      matches:
        manifest.totalRecords === undefined || manifest.totalRecords === records.length,
    },
  };
}

function resolveContext(heldout, caseDef) {
  if (caseDef.contextRef) {
    const fixture = heldout.fixtures && heldout.fixtures[caseDef.contextRef];
    if (!fixture) throw new Error(`unknown contextRef: ${caseDef.contextRef}`);
    return clone(fixture);
  }
  return caseDef.context ? clone(caseDef.context) : null;
}

// Live follow-ups may need a contract-shaped ConversationContext without a
// synthetic planner-only selectedCandidateId. A real previous response thread
// always takes precedence because it is the contract context from that answer.
export function resolveLiveContext(heldout, caseDef, previousThreads = new Map()) {
  if (caseDef.followupOf && previousThreads.has(caseDef.followupOf)) {
    return clone(previousThreads.get(caseDef.followupOf));
  }
  if (caseDef.liveContextRef) {
    const fixture = heldout.fixtures && heldout.fixtures[caseDef.liveContextRef];
    if (!fixture) throw new Error(`unknown liveContextRef: ${caseDef.liveContextRef}`);
    return clone(fixture);
  }
  return resolveContext(heldout, caseDef);
}

function resolveFixture(heldout, fixture) {
  const sourceBase = heldout.fixtures && heldout.fixtures[fixture.sourceRef];
  const tableBase = heldout.fixtures && heldout.fixtures[fixture.tableRef];
  if (!sourceBase) throw new Error(`unknown sourceRef: ${fixture.sourceRef}`);
  if (!tableBase) throw new Error(`unknown tableRef: ${fixture.tableRef}`);
  return {
    source: shallowMerge(sourceBase, fixture.sourceOverrides),
    table: shallowMerge(tableBase, fixture.tableOverrides),
  };
}

function canonicalChanges(changes) {
  return [...(changes || [])].sort((a, b) =>
    canonicalJson(a).localeCompare(canonicalJson(b)),
  );
}

function checkPlanner(plan, expected) {
  const errors = [];
  if (!expected) return errors;
  if ("operation" in expected && plan.operation !== expected.operation) {
    errors.push(`operation: expected ${expected.operation}, got ${plan.operation}`);
  }
  if (expected.slots) {
    for (const [key, want] of Object.entries(expected.slots)) {
      if (!sameValue(plan.slots[key], want)) {
        errors.push(
          `slots.${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(plan.slots[key])}`,
        );
      }
    }
    if ("candidateId" in plan.slots) {
      errors.push("slots.candidateId must not exist");
    }
  }
  if (expected.clarification === null) {
    if (plan.clarification !== null) {
      errors.push(`clarification: expected null, got ${JSON.stringify(plan.clarification)}`);
    }
  } else if (expected.clarification) {
    const want = expected.clarification;
    if (!plan.clarification) {
      errors.push(`clarification: expected ${want.reason}, got null`);
    } else {
      if (want.reason && plan.clarification.reason !== want.reason) {
        errors.push(
          `clarification.reason: expected ${want.reason}, got ${plan.clarification.reason}`,
        );
      }
      if (want.field && plan.clarification.field !== want.field) {
        errors.push(
          `clarification.field: expected ${want.field}, got ${plan.clarification.field}`,
        );
      }
      if (want.minOptions != null) {
        const count = Array.isArray(plan.clarification.options)
          ? plan.clarification.options.length
          : 0;
        if (count < want.minOptions) {
          errors.push(
            `clarification.options: expected at least ${want.minOptions}, got ${count}`,
          );
        }
      }
    }
  }
  if (expected.unresolved) {
    if (!sameValue([...plan.unresolved].sort(), [...expected.unresolved].sort())) {
      errors.push(
        `unresolved: expected ${JSON.stringify(expected.unresolved)}, got ${JSON.stringify(plan.unresolved)}`,
      );
    }
  }
  if (expected.changes) {
    if (!sameValue(canonicalChanges(plan.changes), canonicalChanges(expected.changes))) {
      errors.push(
        `changes: expected ${JSON.stringify(expected.changes)}, got ${JSON.stringify(plan.changes)}`,
      );
    }
  }
  return errors;
}

function checkConcepts(caseDef) {
  const errors = [];
  const expected = caseDef.expect && caseDef.expect.concepts;
  if (!expected) return errors;
  const resolved = resolveConcepts(expected.query, ontology);
  if (!sameValue([...resolved].sort(), [...expected.resolved].sort())) {
    errors.push(
      `concepts: expected ${JSON.stringify(expected.resolved)}, got ${JSON.stringify(resolved)}`,
    );
  }
  for (const forbidden of expected.mustNotInclude || []) {
    if (resolved.includes(forbidden)) {
      errors.push(`concepts: must not include ${forbidden}`);
    }
  }
  return errors;
}

function checkSearchFixture(fixture) {
  const errors = [];
  if (!fixture) return errors;
  const docs = fixture.docs || [];
  const lexHits = lexical(fixture.query, docs);
  const semHits = semantic(fixture.concepts || [], docs);
  const fusedHits = fuse(lexHits, semHits, []);
  const lexIds = lexHits.map((h) => h.nodeId);
  const semIds = semHits.map((h) => h.nodeId);
  const fusedIds = fusedHits.map((h) => h.nodeId);
  const want = fixture.expect || {};

  for (const id of want.semanticInclude || []) {
    if (!semIds.includes(id)) errors.push(`searchFixture semantic: missing ${id}`);
  }
  for (const id of want.semanticExclude || []) {
    if (semIds.includes(id)) errors.push(`searchFixture semantic: must exclude ${id}`);
  }
  for (const id of want.lexicalInclude || []) {
    if (!lexIds.includes(id)) errors.push(`searchFixture lexical: missing ${id}`);
  }
  for (const id of want.lexicalExclude || []) {
    if (lexIds.includes(id)) errors.push(`searchFixture lexical: must exclude ${id}`);
  }
  if (want.fusedOrder) {
    const got = fusedIds.slice(0, want.fusedOrder.length);
    if (!sameValue(got, want.fusedOrder)) {
      errors.push(
        `searchFixture fused order: expected ${JSON.stringify(want.fusedOrder)}, got ${JSON.stringify(got)}`,
      );
    }
  }
  return errors;
}

function checkSearchCase(caseDef, corpus) {
  const errors = [];
  const search = caseDef.expect && caseDef.expect.search;
  if (search) {
    if (search.harvestedCandidates) {
      const want = search.harvestedCandidates;
      const count = corpus.docs.filter(
        (doc) =>
          doc.kind === want.kind &&
          doc.source === want.source &&
          Array.isArray(doc.conceptIds) &&
          (want.concepts || []).every((c) => doc.conceptIds.includes(c)),
      ).length;
      if (count < (want.min || 1)) {
        errors.push(
          `harvestedCandidates: expected >= ${want.min || 1} ${want.kind} docs for ${want.source} with ${JSON.stringify(want.concepts)}, got ${count}`,
        );
      }
    }

    if (search.harvestedSourcePresent) {
      const key = search.harvestedSourcePresent.source;
      if (!corpus.records.some((r) => r.key === key)) {
        errors.push(`harvestedSourcePresent: missing record ${key}`);
      }
    }

    if (search.harvestedRegistryEvidence) {
      const want = search.harvestedRegistryEvidence;
      const matches = [];
      for (const record of corpus.records) {
        if (want.recordKey && record.key !== want.recordKey) continue;
        if (want.source && record.source !== want.source) continue;
        for (const distribution of record.distributions || []) {
          if (want.distributionKey && distribution.key !== want.distributionKey) continue;
          if (want.licenceStatus && distribution.licenceClaim?.status !== want.licenceStatus) {
            continue;
          }
          const ownConcepts = ownSameConceptIds(distribution.conceptMappings);
          if ((want.concepts || []).every((conceptId) => ownConcepts.includes(conceptId))) {
            matches.push(distribution);
          }
        }
      }
      if (matches.length < (want.min || 1)) {
        errors.push(
          `harvestedRegistryEvidence: expected >= ${want.min || 1} ${want.source || "registry"} distributions` +
            `${want.distributionKey ? ` (${want.distributionKey})` : ""} with ${JSON.stringify(want.concepts || [])}` +
            ` and licence ${want.licenceStatus || "*"}, got ${matches.length}`,
        );
      }
    }

    if (search.semantic) {
      const want = search.semantic;
      const hits = semantic(want.concepts || [], corpus.docs);
      if (hits.length < (want.minHits || 0)) {
        errors.push(
          `semantic: expected >= ${want.minHits || 0} hits for ${JSON.stringify(want.concepts)}, got ${hits.length}`,
        );
      }
      for (const hit of hits) {
        if (
          want.requireMatchedConcept &&
          !hit.matchedConceptIds.includes(want.requireMatchedConcept)
        ) {
          errors.push(
            `semantic: hit ${hit.nodeId} did not match required ${want.requireMatchedConcept}`,
          );
          break;
        }
        if (
          want.mustNotMatchConcept &&
          hit.matchedConceptIds.includes(want.mustNotMatchConcept)
        ) {
          errors.push(
            `semantic: hit ${hit.nodeId} matched forbidden ${want.mustNotMatchConcept}`,
          );
          break;
        }
      }
    }

    if (search.lexical) {
      const want = search.lexical;
      const hits = lexical(want.query, corpus.docs);
      if (hits.length < (want.minHits || 0)) {
        errors.push(
          `lexical: expected >= ${want.minHits || 0} hits for ${JSON.stringify(want.query)}, got ${hits.length}`,
        );
      }
      for (const id of want.mustInclude || []) {
        if (!hits.some((h) => h.nodeId === id)) {
          errors.push(`lexical: missing ${id} for query ${JSON.stringify(want.query)}`);
        }
      }
    }

    if (search.multilingual) {
      const want = search.multilingual;
      const hits = lexical(want.lexicalQuery, corpus.docs);
      const matching = hits.filter(
        (h) => !want.source || h.source === want.source,
      );
      if (matching.length < (want.minHits || 1)) {
        errors.push(
          `multilingual: expected >= ${want.minHits || 1} hits for ${JSON.stringify(want.lexicalQuery)} from ${want.source}, got ${matching.length}`,
        );
      }
      if (want.requireNonEnglishEvidence && corpus.multilingualEvidence.length === 0) {
        errors.push("multilingual: no non-English evidence labels retained in harvested docs");
      }
      const docById = new Map(corpus.docs.map((d) => [d.nodeId, d]));
      if (matching.length > 0) {
        const first = docById.get(matching[0].nodeId);
        const localized = first && first.fields && first.fields.localizedMetadata;
        if (Array.isArray(localized) && localized.length > 0) {
          // preserved verbatim; nothing else to assert
        }
      }
      if (corpus.multilingualEvidence.length > 0) {
        const evidenceNode = corpus.multilingualEvidence[0].nodeId;
        if (!docById.has(evidenceNode)) {
          errors.push(`multilingual: evidence node ${evidenceNode} absent from docs`);
        }
      }
    }

    if (search.offlineOnlySource) {
      const want = search.offlineOnlySource;
      const sourceRecords = corpus.records.filter((r) => r.source === want.source);
      const distributions = sourceRecords.reduce(
        (sum, r) => sum + (r.distributions || []).length,
        0,
      );
      if (sourceRecords.length < (want.minDatasets || 1)) {
        errors.push(
          `offlineOnlySource: expected >= ${want.minDatasets || 1} ${want.source} records, got ${sourceRecords.length}`,
        );
      }
      if (want.maxDistributions != null && distributions > want.maxDistributions) {
        errors.push(
          `offlineOnlySource: expected <= ${want.maxDistributions} ${want.source} distributions, got ${distributions}`,
        );
      }
    }
  }

  if (caseDef.searchFixture) {
    errors.push(...checkSearchFixture(caseDef.searchFixture));
  }
  return errors;
}

function checkFixtureCase(caseDef, heldout, plan) {
  const fixture = caseDef.fixture;
  const errors = [];
  const figures = { checked: false, passed: null, expectedRows: null, actualRows: null };
  if (!fixture) return { errors, figures };

  const { source, table } = resolveFixture(heldout, fixture);
  const validation = validate(plan, table, source);
  const expectedOutcome = fixture.expectOutcome || "answered";
  const observed = validation.ok ? "answered" : validation.outcome;

  if (observed !== expectedOutcome) {
    errors.push(
      `fixture outcome: expected ${expectedOutcome}, got ${observed}${validation.reasons && validation.reasons.length ? ` (${validation.reasons.join(",")})` : ""}`,
    );
  }

  if (expectedOutcome === "answered") {
    if (!validation.ok) {
      errors.push("fixture: expected validated answer but validation failed");
    } else if (fixture.expectedRows) {
      const calculation = calculate(plan, validation.validated);
      figures.checked = true;
      if (!calculation.ok) {
        errors.push(
          `calculation: expected answered, got ${calculation.outcome} (${(calculation.reasons || []).join(",")})`,
        );
        figures.passed = false;
      } else {
        const rows = calculation.answer && calculation.answer.rows;
        figures.actualRows = rows;
        figures.expectedRows = fixture.expectedRows;
        if (!sameValue(rows, fixture.expectedRows)) {
          errors.push(
            `answer rows: expected ${JSON.stringify(fixture.expectedRows)}, got ${JSON.stringify(rows)}`,
          );
          figures.passed = false;
        } else {
          figures.passed = true;
        }
        const serialized = JSON.stringify(rows);
        for (const forbidden of fixture.forbiddenValues || []) {
          if (serialized.includes(String(forbidden))) {
            errors.push(`answer rows: contained forbidden value ${forbidden}`);
            figures.passed = false;
          }
        }
      }
    }
  } else {
    if (validation.ok) {
      errors.push(`fixture outcome: expected non-answer ${expectedOutcome}, but validation passed`);
    }
    if (validation.validated !== null) {
      errors.push("fixture non-answer must not produce a validated measure");
    }
    for (const reason of fixture.expectedReasons || []) {
      if (!(validation.reasons || []).includes(reason)) {
        errors.push(
          `fixture reasons: expected ${reason}, got ${JSON.stringify(validation.reasons)}`,
        );
      }
    }
    if (fixture.noFigures) {
      if ("answer" in validation || "rows" in validation) {
        errors.push("fixture non-answer must not include answer/rows");
      }
    }
  }
  return { errors, figures };
}

export function evaluateOffline(options = {}) {
  const root = options.root || REPO_ROOT;
  const heldout = options.heldout || loadHeldout(root);
  const corpus = options.corpus || loadHarvestedCorpus(root);
  const cases = heldout.cases || [];
  const results = [];
  const deferred = [];
  let conceptChecks = 0;
  let searchChecks = 0;
  let fixtureChecks = 0;
  let positiveFixtureChecks = 0;
  let nonAnswerFixtureChecks = 0;
  const figureChecks = [];

  for (const caseDef of cases) {
    const errors = [];
    const context = resolveContext(heldout, caseDef);
    const plan = planQuestion(caseDef.question, context);
    errors.push(...checkPlanner(plan, caseDef.expect && caseDef.expect.planner));

    if (caseDef.expect && caseDef.expect.concepts) {
      conceptChecks += 1;
      errors.push(...checkConcepts(caseDef));
    }
    if (caseDef.expect && caseDef.expect.search) {
      searchChecks += 1;
    }
    if (caseDef.searchFixture) searchChecks += 1;
    errors.push(...checkSearchCase(caseDef, corpus));

    if (caseDef.fixture) {
      fixtureChecks += 1;
      const fixtureResult = checkFixtureCase(caseDef, heldout, plan);
      errors.push(...fixtureResult.errors);
      if (fixtureResult.figures.checked) {
        figureChecks.push({
          id: caseDef.id,
          passed: fixtureResult.figures.passed,
          expectedRows: fixtureResult.figures.expectedRows,
          actualRows: fixtureResult.figures.actualRows,
        });
      }
      const fixtureOutcome = caseDef.fixture.expectOutcome || "answered";
      if (fixtureOutcome === "answered") positiveFixtureChecks += 1;
      else nonAnswerFixtureChecks += 1;
    }

    if (caseDef.expect && caseDef.expect.outcome) {
      deferred.push({
        id: caseDef.id,
        reason:
          "live API/source resolution outcome not evaluated offline; run scripts/evaluate-questions.mjs --live <baseUrl> when the API is ready",
        expectation: caseDef.expect.outcome,
      });
    }

    results.push({
      id: caseDef.id,
      category: caseDef.category || "uncategorized",
      passed: errors.length === 0,
      errors,
    });
  }

  const failed = results.filter((r) => !r.passed);
  const categories = {};
  for (const result of results) {
    if (!categories[result.category]) {
      categories[result.category] = { total: 0, passed: 0 };
    }
    categories[result.category].total += 1;
    if (result.passed) categories[result.category].passed += 1;
  }

  const figureFailures = figureChecks.filter((f) => !f.passed);
  const positiveGuard = {
    offlineValidatedAnswerFixtures: positiveFixtureChecks,
    figureChecks: figureChecks.length,
    wrongFigures: figureFailures.length,
    livePositiveAnswersDeferred: deferred.filter(
      (d) => d.expectation && (d.expectation.expected === "answered" || d.expectation.answer === "table"),
    ).length,
    passed: positiveFixtureChecks >= 1 && figureFailures.length === 0,
  };

  const ok =
    failed.length === 0 &&
    corpus.integrity.matches &&
    positiveGuard.passed;

  return {
    ok,
    mode: "offline",
    summary: {
      cases: cases.length,
      passed: results.length - failed.length,
      failed: failed.length,
      categories,
      plannerChecks: cases.length,
      conceptChecks,
      searchChecks,
      fixtureChecks,
      positiveFixtureChecks,
      nonAnswerFixtureChecks,
      deferredLiveOutcomeChecks: deferred.length,
    },
    coverage: {
      harvested: {
        index: "public/index/v1",
        manifestTotalRecords: corpus.integrity.manifestTotalRecords,
        loadedRecords: corpus.integrity.loadedRecords,
        recordsMatchManifest: corpus.integrity.matches,
        ...corpus.stats,
      },
      positiveAnswerGuard: positiveGuard,
      figureChecks,
      deferred,
      pendingComponents: [
        {
          component: "node-graph",
          status: "not-evaluated",
          reason:
            "No node snapshot/edges are loaded by this offline evaluator; RRF fusion checks run with an empty graph lane over lexical + semantic fixtures.",
        },
        {
          component: "question-api",
          status: "deferred-to-live-cli",
          reason:
            "Offline mode exercises planner, search lanes, and validate/calculate directly; end-to-end outcomes wait for the API and use --live <baseUrl>.",
        },
        {
          component: "publisher-row-validation",
          status: "not-evaluated-offline",
          reason:
            "Harvested metadata and synthetic fixtures are used offline; no publisher rows are fetched or claimed as verified answers.",
        },
      ],
    },
    results,
  };
}

async function runLiveCase(heldout, caseDef, baseUrl, options, previousThreads) {
  const body = { question: caseDef.question };
  const context = resolveLiveContext(heldout, caseDef, previousThreads);
  if (context) body.context = context;

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs || 30000,
  );
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/dcp/questions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        id: caseDef.id,
        passed: false,
        errors: [`invalid JSON response (HTTP ${response.status})`],
      };
    }
    if (!response.ok) {
      return {
        id: caseDef.id,
        passed: false,
        errors: [
          `HTTP ${response.status}: ${data && (data.title || data.detail || JSON.stringify(data))}`,
        ],
      };
    }
    if (data && data.thread) previousThreads.set(caseDef.id, data.thread);

    const errors = [];
    const expected = caseDef.expect && caseDef.expect.outcome;
    if (!expected) return { id: caseDef.id, passed: true, errors };

    if (expected.expected && data.outcome !== expected.expected) {
      errors.push(`outcome: expected ${expected.expected}, got ${data.outcome}`);
    }
    if (expected.allowed && !expected.allowed.includes(data.outcome)) {
      errors.push(
        `outcome: ${data.outcome} not in allowed ${JSON.stringify(expected.allowed)}`,
      );
    }
    if (expected.answer === null && data.answer !== null) {
      errors.push("answer: required null for non-answer");
    }
    if (expected.answer === "table") {
      if (!data.answer || !Array.isArray(data.answer.rows)) {
        errors.push("answer: required table with rows");
      }
    }
    if (expected.expected === "answered" && !(data.answer && Array.isArray(data.answer.rows))) {
      errors.push("answer: answered outcome must include table rows");
    }
    if (expected.rows && data.answer && Array.isArray(data.answer.rows)) {
      if (!sameValue(data.answer.rows, expected.rows)) {
        errors.push(
          `answer rows: expected ${JSON.stringify(expected.rows)}, got ${JSON.stringify(data.answer.rows)}`,
        );
      }
    }
    if (
      expected.minRowCount != null &&
      data.answer &&
      Array.isArray(data.answer.rows) &&
      data.answer.rows.length < expected.minRowCount
    ) {
      errors.push(
        `answer rows: expected at least ${expected.minRowCount}, got ${data.answer.rows.length}`,
      );
    }
    if (expected.mustNotContainScope) {
      const scopeText = JSON.stringify(data.scope || {});
      if (scopeText.includes(expected.mustNotContainScope)) {
        errors.push(`scope: must not contain ${expected.mustNotContainScope}`);
      }
    }
    if (JSON.stringify(data).includes(caseDef.question)) {
      errors.push("privacy: response echoed raw question text");
    }
    return { id: caseDef.id, passed: errors.length === 0, errors };
  } catch (error) {
    return {
      id: caseDef.id,
      passed: false,
      errors: [`live request failed: ${error && error.message ? error.message : String(error)}`],
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function evaluateLive(heldout, baseUrl, options = {}) {
  const results = [];
  const previousThreads = new Map();
  for (const caseDef of heldout.cases || []) {
    if (!caseDef.expect || !caseDef.expect.outcome) continue;
    const result = await runLiveCase(heldout, caseDef, baseUrl, options, previousThreads);
    results.push(result);
  }
  const failed = results.filter((r) => !r.passed);
  return {
    ok: failed.length === 0,
    baseUrl,
    summary: { checked: results.length, passed: results.length - failed.length, failed: failed.length },
    results,
  };
}

function usage() {
  return [
    "Usage: node scripts/evaluate-questions.mjs [options]",
    "",
    "Offline evaluation (default, no network): planner, ontology concepts, search lanes over",
    "public/index/v1, and synthetic validate/calculate fixtures.",
    "",
    "Options:",
    "  --json                 Print JSON report (default)",
    "  --filter <id>          Run only cases whose id contains <id> (offline)",
    "  --live <baseUrl>       Also evaluate outcome expectations against POST /dcp/questions",
    "  --timeout-ms <ms>      Per-request timeout for --live (default 30000)",
    "  --help                 Show this help",
  ].join("\n");
}

function parseArgs(argv) {
  const args = {
    live: null,
    filter: null,
    timeoutMs: 30000,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--json") continue;
    else if (arg === "--live") args.live = argv[++i];
    else if (arg === "--filter") args.filter = argv[++i];
    else if (arg === "--timeout-ms") args.timeoutMs = Number(argv[++i]) || 30000;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const heldout = loadHeldout();
  if (args.filter) {
    heldout.cases = (heldout.cases || []).filter((c) => c.id.includes(args.filter));
  }
  const offline = evaluateOffline({ heldout });
  let report = offline;
  if (args.live) {
    if (args.filter) {
      throw new Error("--live cannot be combined with --filter");
    }
    const live = await evaluateLive(heldout, args.live, { timeoutMs: args.timeoutMs });
    report = { ...offline, ok: offline.ok && live.ok, live };
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: error && error.message ? error.message : String(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
