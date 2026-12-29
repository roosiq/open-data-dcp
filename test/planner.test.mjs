import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planQuestion, PARSE_VERSION, tokenize } from '../src/questions/planner.js';

import places from '../data/places.json' with { type: 'json' };

test('the shared place vocabulary keeps countries distinct from subdivisions and preserves labels', () => {
  const byCode = new Map(places.map(place => [place.code, place]));
  assert.equal(byCode.size, places.length);
  for (const { code, labels, phrases } of places) {
    assert.match(code, /^[A-Z]{2}(?:-[A-Z]{2})?$/);
    assert.ok(labels.en && phrases.length);
  }
  assert.equal(byCode.get('CA-NS').labels.fr, 'Nouvelle-Écosse');
  assert.equal(byCode.get('DE').labels.de, 'Deutschland');
  for (const code of ['CA-NS', 'CA', 'US-CA', 'US', 'DE']) {
    const question = `What was the population of ${byCode.get(code).labels.en} on 1 January 2023?`;
    assert.deepEqual(planQuestion(question).slots.geography, [`geography:${code.toLowerCase()}`]);
  }
});

const NS_2024_SLOTS = {
  measure: ['measure:name-count'],
  geography: ['geography:ca-ns'],
  period: { kind: 'year', year: 2024 },
  dimensions: ['dimension:sex-girls'],
  population: [],
  unit: ['unit:count'],
  rowMeaning: ['rowMeaning:name-rank'],
  rank: { n: 5, ensureTies: true },
  filters: {},
};

function nsContext() {
  return {
    version: 1,
    threadId: 'thread-test',
    slots: { operation: 'rank', ...NS_2024_SLOTS },
  };
}

function caNames2023Context() {
  return {
    version: 1,
    slots: {
      operation: 'rank',
      measure: ['measure:name-count'],
      geography: ['geography:us-ca'],
      period: { kind: 'year', year: 2023 },
      dimensions: ['dimension:sex-girls'],
      population: [],
      unit: ['unit:count'],
      rowMeaning: ['rowMeaning:name-rank'],
      rank: { n: 5, ensureTies: true },
      filters: {},
    },
    selectedCandidateId: 'cand-ca-names',
  };
}

test('Nova Scotia 2024 full-slot ranking question', () => {
  const plan = planQuestion('What were the five most popular girls\u2019 names in Nova Scotia in 2024?');
  assert.equal(plan.parseVersion, PARSE_VERSION);
  assert.equal(plan.parseVersion, 'en-1');
  assert.equal(plan.operation, 'rank');
  assert.deepEqual(plan.slots, NS_2024_SLOTS);
  assert.equal(plan.interpretation, "Top 5 girls' names in Nova Scotia in 2024, ties included");
  assert.deepEqual(plan.unresolved, []);
  assert.deepEqual(plan.changes, []);
  assert.equal(plan.clarification, null);
});

test('English paraphrases compose to the same slots', () => {
  const a = planQuestion('top 5 names for girls in Nova Scotia in 2024');
  const b = planQuestion('What are the 5 most popular baby names for female babies in Nova Scotia, 2024?');
  assert.equal(a.operation, 'rank');
  assert.equal(b.operation, 'rank');
  assert.deepEqual(a.slots, NS_2024_SLOTS);
  assert.deepEqual(b.slots, NS_2024_SLOTS);
});

test('follow-up period replacement carries prior scope', () => {
  const ctx = nsContext();
  const before = JSON.stringify(ctx);
  const plan = planQuestion('And in 2025?', ctx);
  assert.equal(JSON.stringify(ctx), before, 'context must not be mutated');
  assert.equal(plan.operation, 'rank');
  assert.deepEqual(plan.slots, { ...NS_2024_SLOTS, period: { kind: 'year', year: 2025 } });
  assert.deepEqual(plan.changes, [
    { type: 'period', from: { kind: 'year', year: 2024 }, to: { kind: 'year', year: 2025 } },
  ]);
  assert.equal(plan.interpretation, "Top 5 girls' names in Nova Scotia in 2025, ties included");
});

test('whole-country follow-up replaces state scope and never keeps the state', () => {
  const ctx = caNames2023Context();
  const plan = planQuestion('What about the whole US?', ctx);
  assert.equal(plan.operation, 'rank');
  assert.deepEqual(plan.slots.measure, ['measure:name-count']);
  assert.deepEqual(plan.slots.geography, ['geography:us']);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2023 });
  assert.deepEqual(plan.slots.dimensions, ['dimension:sex-girls']);
  assert.equal(plan.slots.rank.n, 5);
  assert.ok(!plan.slots.geography.includes('geography:us-ca'));
  assert.deepEqual(plan.changes, [
    { type: 'geography', from: ['geography:us-ca'], to: ['geography:us'] },
  ]);
  assert.match(plan.interpretation, /^Top 5 girls' names in United States in 2023/);
});

test('California 2023 girls names question and shorthand', () => {
  const full = planQuestion('What were the five most popular girls\u2019 names in California in 2023?');
  assert.equal(full.operation, 'rank');
  assert.deepEqual(full.slots.geography, ['geography:us-ca']);
  assert.deepEqual(full.slots.dimensions, ['dimension:sex-girls']);
  assert.deepEqual(full.slots.period, { kind: 'year', year: 2023 });
  assert.deepEqual(full.slots.rank, { n: 5, ensureTies: true });
  assert.equal(full.clarification, null);

  const short = planQuestion('California girls names 2023');
  assert.equal(short.operation, 'rank');
  assert.deepEqual(short.slots, full.slots);
});

test('Germany population on 1 January 2023 is a point-in-time lookup', () => {
  const plan = planQuestion('What was the population of Germany on 1 January 2023?');
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:population']);
  assert.deepEqual(plan.slots.geography, ['geography:de']);
  assert.deepEqual(plan.slots.period, { kind: 'date', year: 2023, month: 1, day: 1 });
  assert.deepEqual(plan.slots.dimensions, []);
  assert.equal(plan.slots.rank, null);
  assert.equal(plan.clarification, null);
  assert.deepEqual(plan.unresolved, []);
  assert.equal(plan.interpretation, 'Population of Germany on 1 January 2023');
});

test('France population with abbreviated January date', () => {
  const plan = planQuestion('population of France on Jan 1, 2023');
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.geography, ['geography:fr']);
  assert.deepEqual(plan.slots.period, { kind: 'date', year: 2023, month: 1, day: 1 });
  assert.equal(plan.clarification, null);
});

test('Germany and France population comparison composes multiple geographies', () => {
  const plan = planQuestion('Compare the population of Germany and France on 1 January 2023');
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:population']);
  assert.deepEqual(plan.slots.geography, ['geography:de', 'geography:fr']);
  assert.deepEqual(plan.slots.period, { kind: 'date', year: 2023, month: 1, day: 1 });
  assert.equal(plan.clarification, null);
  assert.deepEqual(plan.unresolved, []);

  const slang = planQuestion('Germany/France population Jan 1 2023');
  assert.deepEqual(slang.slots.geography, ['geography:de', 'geography:fr']);
  assert.deepEqual(slang.slots.period, { kind: 'date', year: 2023, month: 1, day: 1 });
});

test('Canada population in a bare year asks one reference-date clarification', () => {
  const plan = planQuestion("What was Canada's population in 2023?");
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:population']);
  assert.deepEqual(plan.slots.geography, ['geography:ca']);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2023 });
  assert.ok(plan.clarification);
  assert.equal(plan.clarification.reason, 'population-reference-date');
  assert.equal(plan.clarification.field, 'period');
  assert.ok(plan.clarification.options.length >= 2);
  assert.ok(plan.clarification.options.some((o) => o.label === '1 January 2023'));
  assert.ok(plan.clarification.options.some((o) => /annual average/i.test(o.label)));
  assert.ok(plan.unresolved.includes('period.referenceDate'));
});

test('Canada population with an explicit reference date does not clarify', () => {
  const plan = planQuestion('What was the population of Canada on 1 January 2023?');
  assert.equal(plan.clarification, null);
  assert.deepEqual(plan.slots.period, { kind: 'date', year: 2023, month: 1, day: 1 });
  assert.deepEqual(plan.unresolved, []);
});

test('bare Ontario is ambiguous and yields one focused clarification', () => {
  const plan = planQuestion('What was the population of Ontario in 2023?');
  assert.ok(plan.clarification);
  assert.equal(plan.clarification.reason, 'ambiguous-place');
  assert.equal(plan.clarification.field, 'geography');
  assert.deepEqual(plan.slots.geography, []);
  assert.ok(plan.unresolved.includes('geography'));
  assert.ok(plan.clarification.options.some((o) => /Ontario, Canada/.test(o.label)));
  assert.ok(plan.clarification.options.some((o) => /Ontario, California/.test(o.label)));
  assert.equal(plan.clarification.options.length, 2);
});

test('Ontario is disambiguated by Canada or California context', () => {
  const canada = planQuestion('population of Ontario, Canada on 1 January 2023');
  assert.equal(canada.clarification, null);
  assert.deepEqual(canada.slots.geography, ['geography:ca-on']);

  const california = planQuestion('population of Ontario, California on 1 January 2023');
  assert.equal(california.clarification, null);
  assert.deepEqual(california.slots.geography, ['geography:us-ca-ontario']);

  const province = planQuestion('population of the province of Ontario on 1 January 2023');
  assert.equal(province.clarification, null);
  assert.deepEqual(province.slots.geography, ['geography:ca-on']);
});

test('other ambiguous places clarify rather than guessing', () => {
  for (const question of [
    'What was the population of Georgia in 2023?',
    'What was the population of London in 2023?',
    'What was the population of Washington in 2023?',
  ]) {
    const plan = planQuestion(question);
    assert.ok(plan.clarification, question);
    assert.equal(plan.clarification.reason, 'ambiguous-place', question);
    assert.equal(plan.clarification.options.length, 2, question);
  }
});

test('jobless rate is the unemployment-rate concept, not quasi-jobless households', () => {
  const jobless = planQuestion('What was the jobless rate in Canada in 2024?');
  assert.equal(jobless.operation, 'lookup');
  assert.deepEqual(jobless.slots.measure, ['measure:unemployment-rate']);
  assert.deepEqual(jobless.slots.geography, ['geography:ca']);
  assert.deepEqual(jobless.slots.period, { kind: 'year', year: 2024 });

  const unemployment = planQuestion('What was the unemployment rate in Canada in 2024?');
  assert.deepEqual(unemployment.slots.measure, ['measure:unemployment-rate']);

  const quasi = planQuestion('How many quasi-jobless households were there in Germany in 2024?');
  assert.deepEqual(quasi.slots.measure, ['measure:quasi-jobless-households']);
  assert.ok(!quasi.slots.measure.includes('measure:unemployment-rate'));
  assert.equal(quasi.slots.rank, null);
});

test('unemployment count and unemployment rate stay distinct', () => {
  const count = planQuestion('What was the unemployment count in Canada in 2024?');
  assert.deepEqual(count.slots.measure, ['measure:unemployment-count']);
  const rate = planQuestion('What was the unemployment rate in Canada in 2024?');
  assert.deepEqual(rate.slots.measure, ['measure:unemployment-rate']);
});

test('measure replacement follow-up clears name-specific slots', () => {
  const ctx = nsContext();
  const plan = planQuestion('What about the unemployment rate in 2024?', ctx);
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:unemployment-rate']);
  assert.deepEqual(plan.slots.geography, ['geography:ca-ns']);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2024 });
  assert.deepEqual(plan.slots.dimensions, []);
  assert.deepEqual(plan.slots.unit, []);
  assert.deepEqual(plan.slots.rowMeaning, []);
  assert.equal(plan.slots.rank, null);
  const types = plan.changes.map((c) => c.type);
  assert.ok(types.includes('measure'));
  assert.ok(types.includes('ranking'));
  assert.ok(types.includes('filter'));
});

test('filter-only follow-up changes sex without changing the rest', () => {
  const ctx = nsContext();
  const plan = planQuestion('Only boys', ctx);
  assert.equal(plan.operation, 'rank');
  assert.deepEqual(plan.slots.dimensions, ['dimension:sex-boys']);
  assert.deepEqual(plan.slots.geography, ['geography:ca-ns']);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2024 });
  assert.deepEqual(plan.slots.rank, { n: 5, ensureTies: true });
  assert.deepEqual(plan.changes, [
    { type: 'filter', from: ['dimension:sex-girls'], to: ['dimension:sex-boys'] },
  ]);
  assert.equal(plan.interpretation, "Top 5 boys' names in Nova Scotia in 2024, ties included");
});

test('combined follow-up changes period and filter together', () => {
  const ctx = nsContext();
  const plan = planQuestion('And in 2025, for boys?', ctx);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2025 });
  assert.deepEqual(plan.slots.dimensions, ['dimension:sex-boys']);
  assert.deepEqual(plan.slots.measure, ['measure:name-count']);
  assert.deepEqual(plan.slots.geography, ['geography:ca-ns']);
  assert.deepEqual(
    plan.changes.map((c) => c.type).sort(),
    ['filter', 'period'],
  );
});

test('ranking follow-up replaces only rank N', () => {
  const ctx = nsContext();
  const plan = planQuestion('And top 10?', ctx);
  assert.equal(plan.operation, 'rank');
  assert.deepEqual(plan.slots.rank, { n: 10, ensureTies: true });
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2024 });
  assert.deepEqual(plan.changes, [
    { type: 'ranking', from: { n: 5, ensureTies: true }, to: { n: 10, ensureTies: true } },
  ]);
});

test('total operation is explicit and clears ranking', () => {
  const plan = planQuestion("What was the total count of girls' names in Nova Scotia in 2024?");
  assert.equal(plan.operation, 'total');
  assert.equal(plan.slots.rank, null);
  assert.deepEqual(plan.slots.measure, ['measure:name-count']);
  assert.deepEqual(plan.slots.dimensions, ['dimension:sex-girls']);

  const ctx = nsContext();
  const follow = planQuestion('And in total?', ctx);
  assert.equal(follow.operation, 'total');
  assert.equal(follow.slots.rank, null);
  assert.deepEqual(follow.changes.map((c) => c.type).sort(), ['operation', 'ranking']);
});

test('discover operation allows an empty measure and records missing scope', () => {
  const plan = planQuestion('Find datasets about population in Germany in 2023');
  assert.equal(plan.operation, 'discover');
  assert.deepEqual(plan.slots.measure, ['measure:population']);
  assert.deepEqual(plan.slots.geography, ['geography:de']);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2023 });
  assert.equal(plan.clarification, null);

  const bare = planQuestion('Find datasets');
  assert.equal(bare.operation, 'discover');
  assert.deepEqual(bare.slots.measure, []);
  assert.deepEqual(bare.unresolved, []);
});

test('unknown measures and places stay unresolved and never invent concepts', () => {
  const weather = planQuestion('What is the weather in Paris?');
  assert.equal(weather.operation, 'discover');
  assert.deepEqual(weather.slots.measure, []);
  assert.deepEqual(weather.slots.geography, []);
  assert.ok(weather.unresolved.includes('measure'));
  assert.ok(weather.unresolved.includes('geography'));
  assert.equal(weather.clarification, null);

  const atlantis = planQuestion('What is the population of Atlantis in 2023?');
  assert.equal(atlantis.operation, 'lookup');
  assert.deepEqual(atlantis.slots.measure, ['measure:population']);
  assert.deepEqual(atlantis.slots.geography, []);
  assert.ok(atlantis.unresolved.includes('geography'));
  assert.equal(atlantis.clarification, null);
});

test('date ranges compose as range periods', () => {
  const plan = planQuestion('unemployment rate in Canada between 2019 and 2023');
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:unemployment-rate']);
  assert.deepEqual(plan.slots.geography, ['geography:ca']);
  assert.deepEqual(plan.slots.period, { kind: 'range', from: 2019, to: 2023 });

  const dashed = planQuestion('unemployment rate in Canada 2019-2023');
  assert.deepEqual(dashed.slots.period, { kind: 'range', from: 2019, to: 2023 });
});

test('source switch changes only source selection and keeps slots', () => {
  const ctx = caNames2023Context();
  const changed = planQuestion('Use candidate cand-us-names', ctx);
  assert.deepEqual(changed.slots.geography, ['geography:us-ca']);
  assert.deepEqual(changed.slots.period, { kind: 'year', year: 2023 });
  assert.deepEqual(changed.changes, [
    { type: 'source', from: 'cand-ca-names', to: 'cand-us-names' },
  ]);
  assert.ok(!('candidateId' in changed.slots));
});

test('context version 1 is honored and other versions are ignored as untrusted', () => {
  const ctx = nsContext();
  const good = planQuestion('And in 2025?', ctx);
  assert.deepEqual(good.slots.measure, ['measure:name-count']);
  assert.deepEqual(good.slots.period, { kind: 'year', year: 2025 });

  const bad = planQuestion('And in 2025?', { ...ctx, version: 2 });
  assert.equal(bad.operation, 'discover');
  assert.deepEqual(bad.slots.measure, []);
  assert.deepEqual(bad.slots.period, { kind: 'year', year: 2025 });
  assert.ok(bad.unresolved.includes('measure'));
});

test('reset cue starts over instead of carrying prior context', () => {
  const ctx = nsContext();
  const plan = planQuestion('Start over: population of France on 1 January 2023', ctx);
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.geography, ['geography:fr']);
  assert.deepEqual(plan.slots.dimensions, []);
  assert.deepEqual(plan.changes, []);
});

test('ambiguous deictic follow-up asks one focused question only with multiple prior places', () => {
  const multi = {
    version: 1,
    slots: {
      operation: 'lookup',
      measure: ['measure:population'],
      geography: ['geography:de', 'geography:fr'],
      period: { kind: 'date', year: 2023, month: 1, day: 1 },
      dimensions: [],
      population: [],
      unit: [],
      rowMeaning: [],
      rank: null,
      filters: {},
    },
  };
  const plan = planQuestion('What about there?', multi);
  assert.ok(plan.clarification);
  assert.equal(plan.clarification.reason, 'ambiguous-reference');
  assert.deepEqual(plan.clarification.options.map((o) => o.value), ['geography:de', 'geography:fr']);
});

test('injected lexicon and place vocabulary compose without ontology import', () => {
  const options = {
    lexicon: {
      measures: [{ id: 'measure:income-median', label: 'median income', phrases: ['median income'] }],
      geographies: [{ id: 'geography:ca-on', label: 'Ontario, Canada', phrases: ['ontario canada'] }],
    },
    places: [{ code: 'CA-NS', name: 'Nova Scotia' }],
  };
  const plan = planQuestion('median income in ontario canada in 2022', null, options);
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:income-median']);
  assert.deepEqual(plan.slots.geography, ['geography:ca-on']);
  assert.deepEqual(plan.slots.period, { kind: 'year', year: 2022 });
});

test('injected ontology scheme labels resolve concepts deterministically', () => {
  const scheme = {
    version: '1.0.0',
    concepts: [
      {
        id: 'measure:population',
        type: 'measure',
        prefLabel: { en: 'population' },
        altLabel: { en: ['inhabitants', 'residents'] },
      },
      {
        id: 'geography:de',
        type: 'geography',
        prefLabel: { en: 'Germany' },
        altLabel: { en: [] },
      },
    ],
  };
  const plan = planQuestion('What were the inhabitants of Germany on 1 January 2023?', null, { scheme });
  assert.equal(plan.operation, 'lookup');
  assert.deepEqual(plan.slots.measure, ['measure:population']);
  assert.deepEqual(plan.slots.geography, ['geography:de']);
  assert.deepEqual(plan.slots.period, { kind: 'date', year: 2023, month: 1, day: 1 });
});

test('tokenizer is normalization-only and deterministic', () => {
  assert.deepEqual(tokenize("Nova Scotia girls' names, 2024!"), ['nova', 'scotia', 'girls', 'names', '2024']);
  assert.deepEqual(tokenize('WHAT ABOUT THE WHOLE U.S.?'), ['what', 'about', 'the', 'whole', 'usa']);
});

test('no context mutates plan slots and no unexpected keys leak', () => {
  const plan = planQuestion('What is the population of Germany in 2023?');
  assert.deepEqual(Object.keys(plan).sort(), [
    'changes', 'clarification', 'interpretation', 'operation', 'parseVersion', 'slots', 'unresolved',
  ]);
  assert.deepEqual(Object.keys(plan.slots).sort(), [
    'dimensions', 'filters', 'geography', 'measure', 'period', 'population', 'rank', 'rowMeaning', 'unit',
  ]);
});
