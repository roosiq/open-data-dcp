import test from "node:test";
import assert from "node:assert/strict";

import defaultOntology, {
  ontology,
  CONCEPT_TYPES,
  isValidConceptId,
  validateScheme,
  schemeErrors,
  validateMapping,
  validateMappingSet,
  mappingSetErrors,
  resolveConcepts,
  synonymsFor,
  relatedConcepts,
  isRelatedNotEquivalent,
  mapMetadata,
  mapFieldMetadata,
  fieldMappingErrors,
  validateFieldMappingSet,
  toSkos,
} from "../src/questions/ontology.js";
import { canonicalUrl, recordKey, distributionKey, dedupeRecords } from "../src/questions/identity.js";

const RETRIEVED_AT = "2026-12-28T00:00:00Z";

// Proven wording from the live Open Canada metadata for
// d4935570-ff39-d216-3500-c8d1de513dc2 and the Nova Scotia Socrata view
// metadata for emf8-vmuy, captured 2026-12-29T02:02:41Z.
const NS_DESCRIPTION =
  "Twenty most popular baby names, by year, for both male and female babies, for Nova Scotia";
const NS_TITLE = "NS Top Twenty Baby Names - 1920-Current";

const nsRecord = {
  key: "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
  source: "open.canada.ca",
  publisherId: "d4935570-ff39-d216-3500-c8d1de513dc2",
  language: "en",
  title: NS_TITLE,
  description: NS_DESCRIPTION,
  publisher: "Government of Nova Scotia | Gouvernment de la Nouvelle-Écosse",
  keywords: ["names"],
  landing: "https://open.canada.ca/data/en/dataset/d4935570-ff39-d216-3500-c8d1de513dc2",
  localizedMetadata: [
    {
      language: "fr-t-en",
      title: "Translation of NS Top Twenty Baby Names - 1920-Current",
      keywords: ["Translation of names"],
    },
  ],
  harvestedAt: RETRIEVED_AT,
};

const nsDistribution = {
  key: "socrata:emf8-vmuy",
  recordKey: nsRecord.key,
  language: "en",
  title: "NS Top Twenty Baby Names - 1920-Current (CSV)",
  description: NS_DESCRIPTION,
  format: "CSV",
  mediaType: "text/csv",
  url: "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD",
  accessUrl: "https://data.novascotia.ca/datasets/emf8-vmuy",
  columns: [
    { name: "YEAR", fieldName: "year", dataTypeName: "number", description: "" },
    { name: "SEX", fieldName: "sex", dataTypeName: "text" },
    { name: "FIRST NAME", fieldName: "first_name", dataTypeName: "text" },
    { name: "COUNT", fieldName: "count", dataTypeName: "number" },
  ],
  tabularHint: "tabular",
  harvestedAt: RETRIEVED_AT,
};

function mappingFor(mappings, type, conceptId) {
  return mappings[type].find((m) => m.conceptId === conceptId) ?? null;
}

test("default and named ontology are the same frozen-shape runtime scheme", () => {
  assert.equal(defaultOntology, ontology);
  assert.equal(typeof ontology.version, "string");
  assert.ok(ontology.concepts.length >= 20);
  assert.deepEqual(
    [...new Set(ontology.concepts.map((c) => c.type))].sort(),
    [...CONCEPT_TYPES].sort()
  );
  for (const concept of ontology.concepts) {
    assert.equal(isValidConceptId(concept.id), true, concept.id);
    assert.ok(concept.id.startsWith(`${concept.type}:`));
    assert.equal(typeof concept.prefLabel.en, "string");
    assert.ok(concept.prefLabel.en.length > 0);
    assert.ok(Array.isArray(concept.altLabel.en));
    assert.ok(Array.isArray(concept.related));
    assert.ok(Array.isArray(concept.broader));
    assert.ok(Array.isArray(concept.narrower));
  }
  assert.equal(validateScheme(), true, schemeErrors().join("; "));
  assert.deepEqual(schemeErrors(), []);
});

test("required stable concept IDs and hierarchy links are present", () => {
  const required = [
    "measure:name-count",
    "measure:population",
    "measure:unemployment-rate",
    "geography:ca-ns",
    "geography:us-ca",
    "geography:us",
    "geography:ca",
    "geography:de",
    "geography:fr",
    "dimension:sex-girls",
    "dimension:sex-boys",
  ];
  const ids = new Set(ontology.concepts.map((c) => c.id));
  for (const id of required) assert.ok(ids.has(id), `missing ${id}`);
  assert.deepEqual(relatedConcepts("dimension:sex-girls"), ["dimension:sex-boys"]);
  assert.deepEqual(relatedConcepts("geography:ca-ns").length, 0);
  const ns = ontology.concepts.find((c) => c.id === "geography:ca-ns");
  assert.deepEqual(ns.broader, ["geography:ca"]);
  const california = ontology.concepts.find((c) => c.id === "geography:us-ca");
  assert.deepEqual(california.broader, ["geography:us"]);
  const girls = ontology.concepts.find((c) => c.id === "dimension:sex-girls");
  assert.deepEqual(girls.broader, ["dimension:sex"]);
});

test("jobless rate is a synonym of unemployment rate and related-but-distinct from quasi-jobless households", () => {
  assert.deepEqual(resolveConcepts("jobless rate"), ["measure:unemployment-rate"]);
  assert.deepEqual(resolveConcepts("unemployment rate"), ["measure:unemployment-rate"]);
  assert.deepEqual(resolveConcepts("quasi-jobless households"), ["measure:quasi-jobless-households"]);
  assert.ok(synonymsFor("measure:unemployment-rate").includes("jobless rate"));
  assert.ok(!synonymsFor("measure:quasi-jobless-households").includes("jobless rate"));
  assert.ok(relatedConcepts("measure:unemployment-rate").includes("measure:quasi-jobless-households"));
  assert.ok(relatedConcepts("measure:quasi-jobless-households").includes("measure:unemployment-rate"));
  assert.equal(isRelatedNotEquivalent("measure:unemployment-rate", "measure:quasi-jobless-households"), true);
  const rate = ontology.concepts.find((c) => c.id === "measure:unemployment-rate");
  assert.ok(rate.altLabel.en.includes("jobless rate"));
  assert.ok(!rate.altLabel.en.some((label) => /quasi/i.test(label)));
});

test("multilingual queries resolve across French and German labels", () => {
  const fr = resolveConcepts("taux de chômage en Nouvelle-Écosse");
  assert.ok(fr.includes("measure:unemployment-rate"));
  assert.ok(fr.includes("geography:ca-ns"));
  assert.ok(!fr.includes("measure:quasi-jobless-households"));

  const de = resolveConcepts("Bevölkerung Deutschlands am 1. Januar 2023");
  assert.ok(de.includes("measure:population"));
  assert.ok(de.includes("geography:de"));
  assert.ok(de.includes("period:january-1"));
  assert.ok(de.includes("period:annual") === false);
});

test("annual population and 1 January population are distinguished by period, not silently equated", () => {
  const annual = resolveConcepts("annual population of Canada");
  assert.ok(annual.includes("measure:population"));
  assert.ok(annual.includes("geography:ca"));
  assert.ok(annual.includes("period:annual"));
  assert.ok(!annual.includes("period:january-1"));

  const jan1 = resolveConcepts("population on 1 January 2023 in Germany");
  assert.ok(jan1.includes("measure:population"));
  assert.ok(jan1.includes("geography:de"));
  assert.ok(jan1.includes("period:january-1"));
  assert.ok(!jan1.includes("period:annual"));
  assert.equal(isRelatedNotEquivalent("period:annual", "period:january-1"), true);

  const nsQuestion = resolveConcepts("five most popular girls’ names in Nova Scotia in 2024");
  assert.ok(nsQuestion.includes("measure:name-count"));
  assert.ok(nsQuestion.includes("dimension:sex-girls"));
  assert.ok(nsQuestion.includes("geography:ca-ns"));
  assert.ok(!nsQuestion.includes("dimension:sex-boys"));
});

test("geography resolutions cover continents/countries and keep California distinct from the whole US", () => {
  assert.deepEqual(resolveConcepts("inhabitants of France"), ["measure:population", "geography:fr"]);
  const us = resolveConcepts("population of the United States");
  assert.ok(us.includes("geography:us"));
  assert.ok(!us.includes("geography:us-ca"));
  const ca = resolveConcepts("California baby names");
  assert.ok(ca.includes("geography:us-ca"));
  assert.ok(!ca.includes("geography:us"));
  assert.ok(resolveConcepts("Canada population in 2023").includes("geography:ca"));
});

test("mapMetadata emits all seven mapping types with evidence for the proven Nova Scotia record", () => {
  const mappings = mapMetadata(nsRecord);
  assert.deepEqual(Object.keys(mappings).sort(), [...CONCEPT_TYPES].sort());
  assert.equal(validateMappingSet(mappings), true, mappingSetErrors(mappings).join("; "));

  const measure = mappingFor(mappings, "measure", "measure:name-count");
  assert.ok(measure);
  assert.equal(measure.relation, "same");
  assert.equal(measure.evidence.quote, NS_TITLE);
  assert.equal(measure.evidence.quoteLanguage, "en");
  assert.equal(measure.evidence.sourcePath, "title");
  assert.equal(measure.evidence.retrievedAt, RETRIEVED_AT);
  assert.equal(measure.confidenceRule, "lexicon-exact-v1");

  const girls = mappingFor(mappings, "dimension", "dimension:sex-girls");
  const boys = mappingFor(mappings, "dimension", "dimension:sex-boys");
  assert.ok(girls && boys);
  assert.equal(girls.evidence.quote, "female babies");
  assert.equal(boys.evidence.quote, "male");
  assert.equal(mappings.dimension.every((m) => m.relation === "same"), true);

  const geography = mappingFor(mappings, "geography", "geography:ca-ns");
  assert.ok(geography);
  assert.equal(geography.evidence.quote, "Nova Scotia");

  const rowMeaning = mappingFor(mappings, "rowMeaning", "rowMeaning:name-rank");
  assert.ok(rowMeaning);
  assert.match(rowMeaning.evidence.quote, /baby names, by year/);

  for (const type of ["unit", "population"]) {
    assert.equal(mappings[type][0].relation, "unresolved");
    assert.equal(mappings[type][0].conceptId, null);
    assert.equal(mappings[type][0].evidence, null);
  }
});

test("distribution mappings use only that distribution's own metadata and columns", () => {
  const mappings = mapMetadata(nsDistribution);
  assert.equal(validateMappingSet(mappings), true, mappingSetErrors(mappings).join("; "));
  assert.ok(mappingFor(mappings, "dimension", "dimension:sex"));
  assert.equal(mappingFor(mappings, "dimension", "dimension:sex").evidence.quote, "SEX");
  assert.equal(mappingFor(mappings, "dimension", "dimension:sex").evidence.sourcePath, "columns[1].name");
  assert.equal(mappingFor(mappings, "unit", "unit:count").evidence.quote, "COUNT");
  assert.equal(mappingFor(mappings, "unit", "unit:count").evidence.sourcePath, "columns[3].name");
  assert.equal(mappingFor(mappings, "period", "period:year").evidence.quote, "YEAR");
  assert.equal(mappingFor(mappings, "period", "period:year").evidence.sourcePath, "columns[0].name");
  assert.equal(mappingFor(mappings, "measure", "measure:name-count").evidence.sourcePath, "title");
  assert.ok(mappingFor(mappings, "geography", "geography:ca-ns"));
  assert.ok(mappingFor(mappings, "rowMeaning", "rowMeaning:name-rank"));

  const blank = mapMetadata({
    title: "Download",
    description: "",
    format: "CSV",
    columns: [],
    harvestedAt: RETRIEVED_AT,
  });
  assert.equal(validateMappingSet(blank), true);
  for (const type of CONCEPT_TYPES) {
    assert.equal(blank[type].length, 1);
    assert.equal(blank[type][0].relation, "unresolved");
    assert.equal(blank[type][0].conceptId, null);
  }

  const pdf = mapMetadata({ title: "Map", format: "PDF", mediaType: "application/pdf", harvestedAt: RETRIEVED_AT });
  assert.equal(pdf.rowMeaning[0].relation, "not-applicable");
  assert.equal(pdf.rowMeaning[0].conceptId, null);
  assert.equal(pdf.rowMeaning[0].evidence, null);
});

test("jobless rate and quasi-jobless households never map as the same measure", () => {
  const jobless = mapMetadata({ title: "Jobless rate by province", language: "en", harvestedAt: RETRIEVED_AT });
  assert.deepEqual(jobless.measure.map((m) => m.conceptId), ["measure:unemployment-rate"]);
  assert.equal(jobless.measure[0].relation, "same");
  assert.match(jobless.measure[0].evidence.quote, /Jobless rate/i);
  assert.ok(!jobless.measure.some((m) => m.conceptId === "measure:quasi-jobless-households"));

  const quasi = mapMetadata({
    title: "Quasi-jobless households by region",
    language: "en",
    harvestedAt: RETRIEVED_AT,
  });
  assert.deepEqual(quasi.measure.map((m) => m.conceptId), ["measure:quasi-jobless-households"]);
  assert.equal(quasi.measure[0].relation, "same");
  assert.ok(!quasi.measure.some((m) => m.conceptId === "measure:unemployment-rate"));

  const rate = mapMetadata({ description: "The unemployment rate rose.", language: "en", harvestedAt: RETRIEVED_AT });
  assert.ok(rate.measure.some((m) => m.conceptId === "measure:unemployment-rate" && m.relation === "same"));
  assert.ok(!rate.measure.some((m) => m.conceptId === "measure:quasi-jobless-households"));
});

test("multilingual publisher literals keep original wording, source path, and language tag in evidence", () => {
  const french = mapMetadata({
    title: "Taux de chômage en Nouvelle-Écosse",
    language: "fr",
    harvestedAt: RETRIEVED_AT,
  });
  const frRate = french.measure.find((m) => m.conceptId === "measure:unemployment-rate");
  assert.ok(frRate);
  assert.equal(frRate.evidence.quote, "Taux de chômage");
  assert.equal(frRate.evidence.quoteLanguage, "fr");
  assert.equal(frRate.evidence.sourcePath, "title");
  const frPlace = french.geography.find((m) => m.conceptId === "geography:ca-ns");
  assert.equal(frPlace.evidence.quote, "Nouvelle-Écosse");
  assert.equal(frPlace.evidence.quoteLanguage, "fr");

  const german = mapMetadata({
    title: "Bevölkerung Deutschlands am 1. Januar 2023",
    language: "de",
    harvestedAt: RETRIEVED_AT,
  });
  assert.equal(german.measure.find((m) => m.conceptId === "measure:population").evidence.quote, "Bevölkerung");
  assert.equal(german.measure[0].evidence.quoteLanguage, "de");
  assert.equal(german.geography.find((m) => m.conceptId === "geography:de").evidence.quote, "Deutschlands");
  assert.equal(german.period.find((m) => m.conceptId === "period:january-1").evidence.quote, "1. Januar");

  const localized = mapMetadata({
    title: "Population table",
    language: "en",
    localizedMetadata: [{ language: "fr", title: "Taux de chômage en France" }],
    harvestedAt: RETRIEVED_AT,
  });
  const localizedRate = localized.measure.find((m) => m.conceptId === "measure:unemployment-rate");
  assert.ok(localizedRate);
  assert.equal(localizedRate.evidence.quoteLanguage, "fr");
  assert.equal(localizedRate.evidence.sourcePath, "localizedMetadata[0].title");
  assert.ok(localized.measure.some((m) => m.conceptId === "measure:population"));
});

test("Eurostat and Statistics Canada publisher metadata ground annual/1 January population and row meaning", () => {
  const eurostat = mapMetadata({
    title: "Population on 1 January (demo_gind)",
    description:
      "Annual population on 1 January by country, from Eurostat's demographic balance dataset (indic_de = JAN). One row per country and year.",
    publisher: "Eurostat",
    language: "en",
    harvestedAt: RETRIEVED_AT,
  });
  assert.ok(eurostat.measure.some((m) => m.conceptId === "measure:population" && m.relation === "same"));
  const periods = eurostat.period.map((m) => m.conceptId);
  assert.ok(periods.includes("period:annual"));
  assert.ok(periods.includes("period:january-1"));
  assert.ok(eurostat.rowMeaning.some((m) => m.conceptId === "rowMeaning:population-by-country-year"));
  assert.equal(eurostat.measure[0].evidence.quote, "Population on 1 January");

  const statcan = mapMetadata({
    title: "Population estimates, quarterly",
    description: "Quarterly population estimates by province. One row per province and quarter.",
    publisher: "Statistics Canada",
    language: "en",
    harvestedAt: RETRIEVED_AT,
  });
  assert.ok(statcan.measure.some((m) => m.conceptId === "measure:population"));
});

test("publisher names are preserved metadata, not used as geography/measure mapping evidence", () => {
  const record = {
    title: "Quarterly table",
    description: "Tabular release",
    publisher: "Nova Scotia Open Data",
    language: "en",
    harvestedAt: RETRIEVED_AT,
  };
  const mappings = mapMetadata(record);
  assert.equal(mappings.geography[0].relation, "unresolved");
  assert.equal(mappings.geography[0].conceptId, null);
  assert.equal(mappings.measure[0].relation, "unresolved");
  assert.equal(record.publisher, "Nova Scotia Open Data");
});

test("overbroad name/URL/code tokens do not create false mappings while NS and California stay grounded", () => {
  const fieldsOnly = mapMetadata({
    title: "Union catalogue table",
    description: "Dataset names and creator names across a catalogue.",
    language: "en",
    harvestedAt: RETRIEVED_AT,
    columns: [
      { name: "geo_name", description: "Country or area name" },
      { name: "country_name", description: "Country name" },
      { name: "creator", description: "First creator name" },
      { name: "publisher", description: "Publisher name" },
    ],
  });
  assert.deepEqual(fieldsOnly.measure.map((m) => m.conceptId), [null]);
  assert.equal(fieldsOnly.measure[0].relation, "unresolved");

  const nsDistribution = mapMetadata({
    title: "NS Top Twenty Baby Names 2015 (CSV)",
    description: "",
    language: "en",
    harvestedAt: RETRIEVED_AT,
  });
  assert.ok(mappingFor(nsDistribution, "measure", "measure:name-count"));
  const nsPlace = mappingFor(nsDistribution, "geography", "geography:ca-ns");
  assert.ok(nsPlace);
  assert.equal(nsPlace.evidence.quote, "NS");
  assert.equal(mappingFor(nsDistribution, "geography", "geography:ca"), null);

  const california = mapMetadata({
    title: "Most Popular Baby Names",
    description: "Ranks and counts for baby names in California.",
    language: "en",
    harvestedAt: RETRIEVED_AT,
  });
  assert.ok(mappingFor(california, "measure", "measure:name-count"));
  assert.ok(mappingFor(california, "geography", "geography:us-ca"));
  assert.equal(mappingFor(california, "geography", "geography:us"), null);

  const noisy = mapMetadata({
    title: "View ECCC Data Mart (French)",
    description:
      "Original metadata (https://open.alberta.ca/opendata). GDP per capita, current US dollars.",
    language: "en",
    harvestedAt: RETRIEVED_AT,
    localizedMetadata: [
      { language: "fr", description: "Surveillance par TYPE DE LIEU et données de la province" },
    ],
  });
  assert.equal(mappingFor(noisy, "geography", "geography:fr"), null);
  assert.equal(mappingFor(noisy, "geography", "geography:de"), null);
  assert.equal(mappingFor(noisy, "geography", "geography:ca"), null);
  assert.equal(mappingFor(noisy, "geography", "geography:us"), null);
  assert.ok(!resolveConcepts("geo_name country name").includes("measure:name-count"));
});

test("field metadata mappings are column-scoped, grounded, and carry declared units/scope", () => {
  const distribution = {
    title: "Population on 1 January (demo_gind) — population",
    description: "table view of Population on 1 January (demo_gind)",
    language: "en",
    harvestedAt: RETRIEVED_AT,
    columns: [
      { name: "geo", role: "entity", type: "string", unit: "", description: "Eurostat geo code (e.g. DE, FR, EU27_2020)" },
      { name: "geo_name", role: "", type: "string", unit: "", description: "Country or area name" },
      { name: "year", role: "time", type: "integer", unit: "", description: "Calendar year" },
      { name: "value", role: "measure", type: "number", unit: "persons", description: "Population on 1 January" },
    ],
  };
  const distMappings = mapMetadata(distribution);
  assert.equal(mappingFor(distMappings, "unit", "unit:persons").evidence.quote, "persons");
  assert.equal(mappingFor(distMappings, "unit", "unit:persons").evidence.sourcePath, "columns[3].unit");

  const valueField = mapFieldMetadata(distribution, 3, undefined, { retrievedAt: RETRIEVED_AT });
  assert.equal(validateFieldMappingSet(valueField, distribution, 3), true, fieldMappingErrors(valueField, distribution, 3).join("; "));
  assert.equal(mappingFor(valueField, "measure", "measure:population").evidence.quote, "Population on 1 January");
  assert.equal(mappingFor(valueField, "measure", "measure:population").evidence.sourcePath, "columns[3].description");
  assert.equal(mappingFor(valueField, "unit", "unit:persons").evidence.quote, "persons");
  assert.equal(mappingFor(valueField, "unit", "unit:persons").evidence.sourcePath, "columns[3].unit");
  assert.equal(mappingFor(valueField, "period", "period:january-1").evidence.quote, "1 January");

  const geoField = mapFieldMetadata(distribution, 0, undefined, { retrievedAt: RETRIEVED_AT });
  assert.ok(mappingFor(geoField, "geography", "geography:de"));
  assert.ok(mappingFor(geoField, "geography", "geography:fr"));
  assert.equal(validateFieldMappingSet(geoField, distribution, 0), true);

  const nameField = mapFieldMetadata(distribution, 1, undefined, { retrievedAt: RETRIEVED_AT });
  assert.equal(mappingFor(nameField, "measure", "measure:name-count"), null);
  assert.equal(nameField.measure[0].relation, "unresolved");
  assert.equal(validateFieldMappingSet(nameField, distribution, 1), true);

  const tampered = JSON.parse(JSON.stringify(valueField));
  tampered.unit[0].evidence.quote = "people";
  assert.equal(validateFieldMappingSet(tampered, distribution, 3), false);
  const wrongColumn = JSON.parse(JSON.stringify(valueField));
  wrongColumn.unit[0].evidence.sourcePath = "columns[0].unit";
  assert.equal(validateFieldMappingSet(wrongColumn, distribution, 3), false);
});

test("SKOS serialization is deterministic, language-tagged, and keeps related distinct from altLabel", () => {
  const skos = toSkos();
  assert.equal(skos["@context"].skos, "http://www.w3.org/2004/02/skos/core#");
  assert.equal(skos["@context"].dct, "http://purl.org/dc/terms/");
  assert.equal(skos["@type"], "skos:ConceptScheme");
  assert.equal(skos["dct:hasVersion"], ontology.version);
  assert.ok(Array.isArray(skos["skos:hasTopConcept"]));
  assert.equal(skos["skos:Concept"].length, ontology.concepts.length);

  const rate = skos["skos:Concept"].find((c) => c["@id"].endsWith("#measure:unemployment-rate"));
  assert.ok(rate);
  assert.ok(rate["skos:prefLabel"].some((l) => l["@language"] === "en" && l["@value"] === "unemployment rate"));
  assert.ok(rate["skos:prefLabel"].some((l) => l["@language"] === "fr" && l["@value"] === "taux de chômage"));
  assert.ok(rate["skos:altLabel"].some((l) => l["@language"] === "en" && l["@value"] === "jobless rate"));
  assert.ok(!rate["skos:altLabel"].some((l) => /quasi/i.test(l["@value"])));
  assert.ok(rate["skos:related"].some((uri) => uri.endsWith("#measure:quasi-jobless-households")));

  const quasi = skos["skos:Concept"].find((c) => c["@id"].endsWith("#measure:quasi-jobless-households"));
  assert.ok(quasi["skos:related"].some((uri) => uri.endsWith("#measure:unemployment-rate")));
  assert.ok(!quasi["skos:altLabel"].some((l) => l["@value"] === "jobless rate"));

  const place = skos["skos:Concept"].find((c) => c["@id"].endsWith("#geography:ca-ns"));
  assert.ok(place["skos:prefLabel"].some((l) => l["@language"] === "fr" && l["@value"] === "Nouvelle-Écosse"));
  assert.deepEqual(toSkos(), toSkos());
  assert.equal(JSON.stringify(toSkos()), JSON.stringify(toSkos()));
});

test("concept ID and mapping schema validation rejects unsupported relations and missing evidence", () => {
  assert.equal(isValidConceptId("measure:name-count"), true);
  assert.equal(isValidConceptId("measure:Name-Count"), false);
  assert.equal(isValidConceptId("measure:missing"), false);
  assert.equal(isValidConceptId("publisher:epa"), false);

  const good = {
    conceptType: "measure",
    relation: "same",
    conceptId: "measure:unemployment-rate",
    evidence: {
      quote: "unemployment rate",
      quoteLanguage: "en",
      sourcePath: "title",
      retrievedAt: RETRIEVED_AT,
    },
    confidenceRule: "lexicon-exact-v1",
  };
  assert.equal(validateMapping(good), true);

  const missingEvidence = { ...good, evidence: null };
  assert.equal(validateMapping(missingEvidence), false);
  const relatedNoEvidence = { ...good, relation: "related", evidence: null };
  assert.equal(validateMapping(relatedNoEvidence), false);
  const typeMismatch = { ...good, conceptId: "geography:ca" };
  assert.equal(validateMapping(typeMismatch), false);
  const badRelation = { ...good, relation: "equivalent" };
  assert.equal(validateMapping(badRelation), false);
  const unresolved = {
    conceptType: "unit",
    relation: "unresolved",
    conceptId: null,
    evidence: null,
    confidenceRule: "no-lexicon-evidence-v1",
  };
  assert.equal(validateMapping(unresolved), true);
  const notApplicable = {
    conceptType: "rowMeaning",
    relation: "not-applicable",
    conceptId: null,
    evidence: null,
    confidenceRule: "no-lexicon-evidence-v1",
  };
  assert.equal(validateMapping(notApplicable), true);

  const mappings = mapMetadata(nsRecord);
  assert.equal(validateMappingSet(mappings), true);
  const missingType = { ...mappings };
  delete missingType.unit;
  assert.equal(validateMappingSet(missingType), false);
  assert.equal(validateMappingSet({ ...mappings, extra: mappings.unit }), false);
  assert.equal(validateMappingSet({ ...mappings, unit: [] }), false);
  const wrongKey = { ...mappings, unit: mappings.measure };
  assert.equal(validateMappingSet(wrongKey), false);
});

test("canonicalUrl normalizes scheme/host/ports, tracking parameters, query order, and fragments", () => {
  assert.equal(
    canonicalUrl("HTTPS://Example.COM:443/dataset/1/?b=2&utm_source=news&a=1#section"),
    "https://example.com/dataset/1?a=1&b=2"
  );
  assert.equal(
    canonicalUrl("http://Example.com:80/path?utm_campaign=x&fbclid=abc&keep=yes"),
    "http://example.com/path?keep=yes"
  );
  assert.equal(canonicalUrl("https://example.com"), "https://example.com/");
  assert.equal(canonicalUrl("not a url"), null);
  assert.equal(canonicalUrl(null), null);
  assert.equal(
    canonicalUrl("https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD&utm_medium=email"),
    "https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD"
  );
  const a = canonicalUrl("https://example.com/data?utm_source=x&b=2&a=1");
  const b = canonicalUrl("https://EXAMPLE.com:443/data/?a=1&b=2#top");
  assert.equal(a, b);
});

test("recordKey and distributionKey produce stable keys from authoritative identifiers and URLs", () => {
  assert.equal(
    recordKey("open.canada.ca", "d4935570-ff39-d216-3500-c8d1de513dc2"),
    "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2"
  );
  assert.equal(recordKey("data.gov", null), null);
  assert.equal(recordKey("", "id"), null);
  const fromUrl = recordKey("data.gov", "https://example.com/data?utm_source=x");
  assert.match(fromUrl, /^data\.gov:[0-9a-f]{16}$/);
  assert.equal(fromUrl, recordKey("data.gov", "https://EXAMPLE.com:443/data/#frag"));

  const record = "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2";
  assert.equal(
    distributionKey(record, "https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD"),
    "socrata:emf8-vmuy"
  );
  assert.equal(
    distributionKey(record, "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD"),
    "socrata:emf8-vmuy"
  );
  assert.equal(distributionKey(record, { viewId: "emf8-vmuy" }), "socrata:emf8-vmuy");
  assert.equal(
    distributionKey(record, { url: "https://data.novascotia.ca/datasets/emf8-vmuy" }),
    "socrata:emf8-vmuy"
  );
  const a = distributionKey("open.canada.ca:r", "https://example.com/file.csv?utm_source=x");
  const b = distributionKey("open.canada.ca:r", "https://example.com/file.csv");
  assert.equal(a, b);
  assert.match(a, /^url:[0-9a-f]{16}$/);
  assert.notEqual(a, distributionKey("open.canada.ca:r", "https://example.com/other.csv"));
});

test("dedupeRecords merges on authoritative keys, identifiers, and canonical URLs but never titles", () => {
  const first = {
    key: "open.canada.ca:d4935570-ff39-d216-3500-c8d1de513dc2",
    source: "open.canada.ca",
    publisherId: "d4935570-ff39-d216-3500-c8d1de513dc2",
    title: "NS Top Twenty Baby Names - 1920-Current",
    keywords: ["names", "baby"],
    landing: "https://open.canada.ca/data/en/dataset/d4935570-ff39-d216-3500-c8d1de513dc2?utm_source=a",
    licenceClaim: { rawId: "ca-ogl", rawLabel: "Open Government Licence - Canada" },
    provenance: [{ source: "open.canada.ca", licenceClaim: { rawId: "ca-ogl" } }],
    distributions: [
      {
        key: "socrata:emf8-vmuy",
        url: "https://data.novascotia.ca/api/views/emf8-vmuy/rows.csv?accessType=DOWNLOAD&utm_medium=x",
        licenceClaim: { rawId: "ns-oglns" },
      },
    ],
    localizedMetadata: [{ language: "fr-t-en", title: "Translation of NS Top Twenty Baby Names - 1920-Current" }],
    harvestedAt: RETRIEVED_AT,
  };
  const mirror = {
    key: "mirror.example:ns-baby-names",
    source: "mirror.example",
    publisherId: "d4935570-ff39-d216-3500-c8d1de513dc2",
    title: "NS Top Twenty Baby Names - 1920-Current",
    keywords: ["names", "given"],
    landing: "https://mirror.example/ns-baby-names",
    licenceClaim: { rawId: "ns-oglns", rawLabel: "Open Government Licence – Nova Scotia" },
    provenance: [{ source: "mirror.example", licenceClaim: { rawId: "ns-oglns" } }],
    distributions: [
      {
        key: "socrata:emf8-vmuy",
        url: "https://data.novascotia.ca/api/v3/views/emf8-vmuy/export.csv?accessType=DOWNLOAD",
        licenceClaim: { rawId: "ns-oglns" },
      },
    ],
    localizedMetadata: [{ language: "en", title: "NS Top Twenty Baby Names - 1920-Current" }],
    harvestedAt: RETRIEVED_AT,
  };
  const merged = dedupeRecords([first, mirror]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].key, first.key);
  assert.equal(merged[0].title, first.title);
  assert.deepEqual(merged[0].keywords, ["baby", "given", "names"]);
  assert.equal(merged[0].provenance.length, 2);
  assert.equal(merged[0].provenance[0].licenceClaim.rawId, "ca-ogl");
  assert.equal(merged[0].provenance[1].licenceClaim.rawId, "ns-oglns");
  assert.equal(merged[0].duplicates.length, 1);
  assert.equal(merged[0].duplicates[0].source, "mirror.example");
  assert.equal(merged[0].localizedMetadata.length, 2);
  assert.ok(merged[0].localizedMetadata.some((m) => m.language === "fr-t-en"));
  // Inputs are not mutated.
  assert.deepEqual(first.keywords, ["names", "baby"]);
  assert.equal(first.provenance.length, 1);

  const byUrl = dedupeRecords([
    { key: "a:1", source: "a", title: "One", landing: "https://example.com/data?utm_source=x" },
    { key: "b:1", source: "b", title: "Totally different title", landing: "https://EXAMPLE.com:443/data/" },
  ]);
  assert.equal(byUrl.length, 1);
  assert.equal(byUrl[0].duplicates[0].key, "b:1");

  const byDoi = dedupeRecords([
    { key: "a:doi", source: "a", doi: "https://doi.org/10.1234/ABC", title: "A" },
    { key: "b:doi", source: "b", publisherId: "doi:10.1234/abc", title: "B" },
  ]);
  assert.equal(byDoi.length, 1);

  const sameTitleOnly = dedupeRecords([
    { key: "a:pop", source: "a", title: "Population", landing: "https://example.com/pop" },
    { key: "b:pop", source: "b", title: "Population", landing: "https://example.org/pop" },
  ]);
  assert.equal(sameTitleOnly.length, 2);
  assert.deepEqual(sameTitleOnly.map((r) => r.key), ["a:pop", "b:pop"]);
});
