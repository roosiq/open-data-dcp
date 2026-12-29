import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  normalizeRecord,
  normalizeLicenceClaim,
  mapMetadata,
  normalizeScheme,
  serializeSkos,
} from "../src/questions/catalogs.js";
import { harvest, checkIndex, HarvestError } from "../scripts/harvest-index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_DIR = path.join(ROOT, "test/fixtures/harvest");
const FIXTURE_ONTOLOGY = path.join(FIXTURE_DIR, "ontology.json");
const CONFIG_PATH = path.join(ROOT, "data/harvest-sources.json");
const NOW = "2026-12-28T00:00:00Z";

async function loadJson(p) {
  return JSON.parse(await fs.readFile(p, "utf8"));
}

async function listFiles(dir) {
  const out = [];
  async function walk(d, rel = "") {
    for (const ent of await fs.readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(path.join(d, ent.name), r);
      else out.push(r);
    }
  }
  await walk(dir);
  return out.sort();
}

async function tmpDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("normalizeRecord maps seven concept types with exact evidence and preserves languages", async () => {
  const scheme = await loadJson(FIXTURE_ONTOLOGY);
  const openCanada = (await loadJson(path.join(FIXTURE_DIR, "open-canada.json"))).result.results;
  const nsRaw = openCanada.find((p) => p.id === "d4935570-ff39-d216-3500-c8d1de513dc2");
  const rec = normalizeRecord("open.canada.ca", nsRaw, NOW, { scheme });

  assert.equal(rec.key, "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2");
  assert.deepEqual(Object.keys(rec.conceptMappings).sort(), ["dimension", "geography", "measure", "period", "population", "rowMeaning", "unit"]);
  for (const [type, mappings] of Object.entries(rec.conceptMappings)) {
    assert.ok(mappings.length >= 1, `${type} must be non-empty`);
    for (const m of mappings) {
      assert.equal(m.conceptType, type);
      if (m.relation === "same" || m.relation === "related") {
        assert.ok(m.conceptId.startsWith(`${type}:`));
        assert.equal(typeof m.evidence.quote, "string");
        assert.ok(m.evidence.quote.length >= 1 && m.evidence.quote.length <= 200);
        assert.equal(typeof m.evidence.sourcePath, "string");
        assert.ok(m.evidence.retrievedAt);
      } else {
        assert.equal(m.conceptId, null);
        assert.equal(m.evidence, null);
      }
    }
  }
  const measureIds = rec.conceptMappings.measure.filter((m) => m.relation === "same").map((m) => m.conceptId);
  assert.deepEqual(measureIds, ["measure:name-count"]);
  const dimIds = rec.conceptMappings.dimension.filter((m) => m.relation === "same").map((m) => m.conceptId).sort();
  assert.ok(dimIds.includes("dimension:sex-boys"));
  assert.ok(dimIds.includes("dimension:sex-girls"));
  assert.ok(rec.conceptMappings.geography.some((m) => m.conceptId === "geography:ca-ns"));
  assert.ok(rec.localizedMetadata.length >= 1);
  assert.ok(rec.localizedMetadata.some((m) => m.title || m.description));
  assert.ok(rec.keywords.includes("names"));

  const socrata = rec.distributions.find((d) => d.key === "socrata:emf8-vmuy");
  assert.ok(socrata, "Socrata CSV distribution must have canonical socrata key");
  assert.deepEqual(socrata.columns.map((c) => c.name), ["year", "sex", "first_name", "count"]);
  assert.equal(socrata.url, "https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD");
  assert.equal(socrata.licenceClaim.status, "confirmed-open");
  assert.equal(socrata.licenceClaim.evidenceUrl, "https://novascotia.ca/opendata/licence.asp");
  assert.deepEqual(Object.keys(socrata.conceptMappings).sort(), ["dimension", "geography", "measure", "period", "population", "rowMeaning", "unit"]);
  assert.ok(socrata.conceptMappings.measure.some((m) => m.conceptId === "measure:name-count" && m.relation === "same"));
  assert.ok(socrata.conceptMappings.unit.some((m) => m.conceptId === "unit:count" && m.relation === "same"));
  assert.ok(socrata.conceptMappings.measure.every((m) => m.evidence == null || m.evidence.sourcePath.startsWith("columns[") || m.evidence.sourcePath === "title" || m.evidence.sourcePath === "description"));

  // A record-level licence is never inherited by a distribution with no own terms.
  const noLicence = normalizeRecord("data.gov", {
    slug: "record-licence-only",
    title: "Record licence only",
    description: "Dataset metadata without distribution terms.",
    dcat: {
      title: "Record licence only",
      description: "Dataset metadata without distribution terms.",
      license: "https://creativecommons.org/publicdomain/zero/1.0/",
      distribution: [{ title: "CSV", format: "CSV", mediaType: "text/csv", downloadURL: "https://data.example.gov/r.csv" }],
    },
  }, NOW, { scheme });
  assert.equal(noLicence.licenceClaim.status, "confirmed-open");
  assert.equal(noLicence.distributions[0].licenceClaim.status, "unknown");
  assert.equal(noLicence.distributions[0].licenceClaim.normalizedId, null);
});

test("jobless rate and quasi-jobless households remain related-but-distinct", async () => {
  const scheme = await loadJson(FIXTURE_ONTOLOGY);
  const s = normalizeScheme(scheme);
  const ur = s.concepts.find((c) => c.id === "measure:unemployment-rate");
  const qj = s.concepts.find((c) => c.id === "measure:quasi-jobless-households");
  assert.ok(ur && qj);
  assert.ok([...ur.prefLabels, ...ur.altLabels].some((l) => l.value.toLowerCase() === "jobless rate"));
  assert.ok(![...qj.prefLabels, ...qj.altLabels].some((l) => l.value.toLowerCase() === "jobless rate"));
  assert.ok(qj.related.includes("measure:unemployment-rate"));
  assert.ok(ur.related.includes("measure:quasi-jobless-households"));

  const urRec = normalizeRecord("data.gov", {
    slug: "jobless-rate", title: "Jobless rate by county", description: "Monthly jobless rate.",
    dcat: { title: "Jobless rate by county", description: "Monthly jobless rate.", distribution: [] },
  }, NOW, { scheme });
  assert.ok(urRec.conceptMappings.measure.some((m) => m.relation === "same" && m.conceptId === "measure:unemployment-rate"));
  assert.ok(!urRec.conceptMappings.measure.some((m) => m.conceptId === "measure:quasi-jobless-households"));

  const qjRec = normalizeRecord("data.gov", {
    slug: "quasi-jobless", title: "Quasi-jobless households", description: "Households with low work intensity.",
    dcat: { title: "Quasi-jobless households", description: "Households with low work intensity.", distribution: [] },
  }, NOW, { scheme });
  assert.ok(qjRec.conceptMappings.measure.some((m) => m.relation === "same" && m.conceptId === "measure:quasi-jobless-households"));
  assert.ok(!qjRec.conceptMappings.measure.some((m) => m.conceptId === "measure:unemployment-rate"));
});

test("data.europa.eu multilingual metadata is retained verbatim", async () => {
  const scheme = await loadJson(FIXTURE_ONTOLOGY);
  const raw = (await loadJson(path.join(FIXTURE_DIR, "data-europa.json"))).result.results[0];
  const rec = normalizeRecord("data.europa.eu", raw, NOW, { scheme });
  assert.equal(rec.title, "Population on 1 January");
  assert.equal(rec.description, "Population on 1 January by country.");
  const langs = rec.localizedMetadata.map((m) => m.language).sort();
  assert.deepEqual(langs, ["de", "fr"]);
  assert.equal(rec.localizedMetadata.find((m) => m.language === "fr").title, "Population au 1er janvier");
  assert.equal(rec.localizedMetadata.find((m) => m.language === "de").title, "Bevölkerung am 1. Januar");
  assert.ok(rec.distributions[0].licenceClaim.status === "confirmed-open");
});

test("licence claims distinguish open, ineligible, unknown, and missing evidence", () => {
  const cc0 = normalizeLicenceClaim("https://creativecommons.org/publicdomain/zero/1.0/", "https://creativecommons.org/publicdomain/zero/1.0/", { checkedAt: NOW });
  assert.equal(cc0.status, "confirmed-open");
  assert.equal(cc0.commercial, true);
  assert.equal(cc0.shareAlike, false);

  const ns = normalizeLicenceClaim({ rawId: "OGL_NOVA_SCOTIA", rawLabel: "Nova Scotia Open Government Licence", url: "https://novascotia.ca/opendata/licence.asp" }, "https://novascotia.ca/opendata/licence.asp", { checkedAt: NOW, level: "distribution" });
  assert.equal(ns.status, "confirmed-open");
  assert.equal(ns.normalizedId, "ns-oglns");

  const gadm = normalizeLicenceClaim({ rawId: "LicenseRef-NonCommercial", rawLabel: "GADM academic and other non-commercial use only", url: "https://gadm.org/license.html" }, "https://gadm.org/license.html", { checkedAt: NOW });
  assert.equal(gadm.status, "ineligible");
  assert.equal(gadm.commercial, false);

  const unknown = normalizeLicenceClaim("http://www.opendefinition.org/licenses/cc-by", null, { checkedAt: NOW });
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.commercial, null);
  assert.equal(unknown.rawId, "http://www.opendefinition.org/licenses/cc-by");

  const missingEvidence = normalizeLicenceClaim("CC-BY-4.0", null, { checkedAt: NOW });
  assert.equal(missingEvidence.normalizedId, "CC-BY-4.0");
  assert.equal(missingEvidence.status, "confirmed-open");
});

test("fixture harvest is deterministic and manifest/shard/lookup checks pass", async () => {
  const dirA = await tmpDir("dcp-harvest-a-");
  const dirB = await tmpDir("dcp-harvest-b-");
  try {
    const a = await harvest({ configPath: CONFIG_PATH, ontologyPath: FIXTURE_ONTOLOGY, outDir: dirA, fixtureDir: FIXTURE_DIR, now: NOW });
    const b = await harvest({ configPath: CONFIG_PATH, ontologyPath: FIXTURE_ONTOLOGY, outDir: dirB, fixtureDir: FIXTURE_DIR, now: NOW });
    const filesA = await listFiles(dirA);
    const filesB = await listFiles(dirB);
    assert.deepEqual(filesB, filesA);
    for (const f of filesA) {
      const [ba, bb] = await Promise.all([fs.readFile(path.join(dirA, f)), fs.readFile(path.join(dirB, f))]);
      assert.ok(ba.equals(bb), `byte-identical fixture output expected for ${f}`);
    }

    const manifest = a.manifest;
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.indexVersion, "v1");
    assert.equal(manifest.fixture, true);
    assert.equal(manifest.generatedAt, NOW);
    assert.equal(manifest.sample.targetPerPortal, 200);
    assert.equal(manifest.sample.maxPerSource, 3000);
    assert.deepEqual(manifest.sources.map((s) => s.source), ["data.gov", "data.europa.eu", "open.canada.ca", "statcan", "registry"]);
    const registry = manifest.sources.find((s) => s.source === "registry");
    assert.equal(registry.exhaustive, true);
    assert.equal(registry.records, 13);

    let shardTotal = 0;
    for (const s of manifest.shards) {
      assert.ok(s.recordCount >= 1 && s.recordCount <= 500);
      assert.ok(s.bytes >= 1 && s.bytes <= 1048576);
      assert.match(s.sha256, /^[a-f0-9]{64}$/);
      shardTotal += s.recordCount;
      const buf = await fs.readFile(path.join(dirA, s.path));
      assert.equal(buf.length, s.bytes);
      const shard = JSON.parse(buf.toString("utf8"));
      assert.equal(shard.records.length, s.recordCount);
      assert.ok(shard.records.every((r, i, arr) => i === 0 || String(arr[i - 1].key) < String(r.key)));
      assert.ok(!("rows" in shard) && shard.records.every((r) => !("rows" in r) && !("question" in r)));
    }
    assert.equal(manifest.totalRecords, shardTotal);
    assert.equal(manifest.totalRecords, manifest.sources.reduce((n, s) => n + s.records, 0));

    const lf = manifest.lookup.files;
    assert.equal(lf.length, 5);
    for (const f of lf) {
      assert.ok(f.bytes >= 1 && f.bytes <= 524288);
      assert.match(f.sha256, /^[a-f0-9]{64}$/);
      const body = JSON.parse((await fs.readFile(path.join(dirA, f.path))).toString("utf8"));
      assert.equal(body.schemaVersion, 1);
      assert.equal(body.lookupVersion, "1");
      for (const map of [body.concepts, body.tokens]) {
        for (const refs of Object.values(map)) {
          assert.ok(refs.length >= 1 && refs.length <= 200);
          assert.deepEqual(refs, [...refs].sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]));
        }
      }
    }

    for (const s of manifest.sources) {
      assert.equal(s.paging.rewound, false);
      assert.ok(Array.isArray(s.strata) && s.strata.length > 0);
      if (s.source !== "registry") {
        assert.ok(s.gaps.some((g) => g.code === "sample-shortfall"));
        assert.ok(s.records <= 3000);
      }
    }
    const dg = manifest.sources.find((s) => s.source === "data.gov");
    assert.equal(dg.paging.mode, "cursor-after");
    assert.ok(dg.drops.some((d) => d.reason === "non-https-url"));
    const allRecords = [];
    for (const s of manifest.shards) {
      const body = await loadJson(path.join(dirA, s.path));
      allRecords.push(...body.records);
    }
    assert.ok(allRecords.some((r) => r.source === "data.europa.eu" && r.localizedMetadata.length >= 2));
    const nsRecord = allRecords.find((r) => r.key === "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2");
    assert.ok(nsRecord);
    assert.ok(nsRecord.distributions.some((d) => d.key === "socrata:emf8-vmuy" && d.columns.length === 4));
    const legacy = allRecords.find((r) => r.key === "data.gov:legacy-insecure-url");
    assert.ok(legacy);
    assert.equal(legacy.distributions[0].url, null);

    const checked = await checkIndex({ outDir: dirA, ontologyPath: FIXTURE_ONTOLOGY });
    assert.equal(checked.ok, true);
    assert.equal(checked.coverage.fullSevenTypeRecords, checked.coverage.records);
    assert.equal(checked.coverage.fullSevenTypeDistributions, checked.coverage.distributions);
    assert.ok(checked.coverage.records === a.records.length);
  } finally {
    await fs.rm(dirA, { recursive: true, force: true });
    await fs.rm(dirB, { recursive: true, force: true });
  }
});

test("--check rejects hash, total, and manifest tampering", async () => {
  const dir = await tmpDir("dcp-harvest-tamper-");
  try {
    await harvest({ configPath: CONFIG_PATH, ontologyPath: FIXTURE_ONTOLOGY, outDir: dir, fixtureDir: FIXTURE_DIR, now: NOW });
    const manifestPath = path.join(dir, "manifest.json");
    const original = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(original);
    const shardPath = path.join(dir, manifest.shards[0].path);
    const shardOriginal = await fs.readFile(shardPath);

    // Corrupt shard bytes -> hash/size mismatch.
    await fs.writeFile(shardPath, Buffer.concat([shardOriginal, Buffer.from(" ")]));
    await assert.rejects(() => checkIndex({ outDir: dir, ontologyPath: FIXTURE_ONTOLOGY }), (e) => e instanceof HarvestError && e.code === "check-failed");
    await fs.writeFile(shardPath, shardOriginal);

    // Wrong totalRecords -> count mismatch.
    const badTotal = { ...manifest, totalRecords: manifest.totalRecords + 1 };
    await fs.writeFile(manifestPath, JSON.stringify(badTotal));
    await assert.rejects(() => checkIndex({ outDir: dir, ontologyPath: FIXTURE_ONTOLOGY }), (e) => e instanceof HarvestError && e.code === "check-failed");

    // Missing gap disclosure -> visible failure required.
    const noGap = JSON.parse(original);
    const dg = noGap.sources.find((s) => s.source === "data.gov");
    dg.gaps = [];
    await fs.writeFile(manifestPath, JSON.stringify(noGap));
    await assert.rejects(() => checkIndex({ outDir: dir, ontologyPath: FIXTURE_ONTOLOGY }), (e) => e instanceof HarvestError && e.code === "check-failed");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("config bounds and CLI-level constraints are enforced", async () => {
  const cfg = await loadJson(CONFIG_PATH);
  assert.equal(cfg.sample.targetPerPortal, 200);
  assert.equal(cfg.sample.maxPerSource, 3000);
  assert.ok(cfg.sample.targetPerPortal >= 200 && cfg.sample.targetPerPortal <= 500);
  for (const s of cfg.sources) {
    assert.ok(s.maxRecords <= 3000);
    if (s.source !== "registry") {
      assert.ok(s.target >= 200 && s.target <= 500);
      assert.ok(s.liveSearch && typeof s.liveSearch.available === "boolean");
    } else {
      assert.equal(s.exhaustive, true);
    }
    assert.notEqual(s.paging.rewound, true);
    assert.ok(s.metadataLicence && s.metadataLicence.rawId);
  }
  const modes = Object.fromEntries(cfg.sources.map((s) => [s.source, s.paging.mode]));
  assert.equal(modes["data.gov"], "cursor-after");
  assert.equal(modes["open.canada.ca"], "ckan-start-rows");
  assert.match(modes["data.europa.eu"], /page/);
  assert.equal(modes["statcan"], "offline-full-snapshot");
  assert.equal(modes["registry"], "registry-local");
  const licenceIds = cfg.sources.map((s) => s.metadataLicence.rawId);
  assert.equal(new Set(licenceIds).size, licenceIds.length);

  const dir = await tmpDir("dcp-harvest-bounds-");
  try {
    await assert.rejects(
      () => harvest({ configPath: CONFIG_PATH, ontologyPath: FIXTURE_ONTOLOGY, outDir: dir, fixtureDir: FIXTURE_DIR, now: NOW, sampleTarget: 100 }),
      (e) => e instanceof HarvestError && e.code === "invalid-config"
    );
    await assert.rejects(
      () => harvest({ configPath: CONFIG_PATH, ontologyPath: FIXTURE_ONTOLOGY, outDir: dir, fixtureDir: FIXTURE_DIR, now: NOW, maxRecords: 5000 }),
      (e) => e instanceof HarvestError && e.code === "invalid-config"
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("SKOS export carries language tags and the required synonym distinction", async () => {
  const scheme = await loadJson(FIXTURE_ONTOLOGY);
  const skos = serializeSkos(scheme);
  assert.equal(skos["@type"], "skos:ConceptScheme");
  assert.equal(skos["@context"].skos, "http://www.w3.org/2004/02/skos/core#");
  const ur = skos["skos:Concept"].find((c) => c["skos:notation"] === "measure:unemployment-rate");
  const qj = skos["skos:Concept"].find((c) => c["skos:notation"] === "measure:quasi-jobless-households");
  assert.ok(ur && qj);
  assert.ok(ur["skos:altLabel"].some((l) => l["@value"].toLowerCase() === "jobless rate" && l["@language"]));
  assert.ok(qj["skos:related"].some((x) => x.endsWith("#measure:unemployment-rate")));
  assert.ok(!qj["skos:altLabel"].some((l) => l["@value"].toLowerCase() === "jobless rate"));
  for (const c of skos["skos:Concept"]) {
    assert.ok(c["skos:prefLabel"].every((l) => typeof l["@language"] === "string" && l["@value"]));
  }
});
