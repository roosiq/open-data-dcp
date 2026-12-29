// Deterministic English compositional planner.
// Pure, synchronous, and IO-free: tokenizes text, applies phrase/grammar rules
// over a small English vocabulary, and diffs follow-ups against supplied context.
// No retrieval, no question lookup table, no network or filesystem access.

import { ontology as defaultOntology } from './ontology.js';
import places from '../../data/places.json' with { type: 'json' };

export const PARSE_VERSION = 'en-1';

const OPERATIONS = new Set(['lookup', 'rank', 'total', 'discover']);

const MONTHS = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

const DAY_WORDS = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
  seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
  thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16,
  seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
  twentyfirst: 21, twentysecond: 22, twentythird: 23, twentyfourth: 24,
  twentyfifth: 25, twentysixth: 26, twentyseventh: 27, twentyeighth: 28,
  twentyninth: 29, thirtieth: 30, thirtyfirst: 31,
};

const UNITS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
};
const TENS = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const DEFAULT_MEASURES = [
  {
    id: 'measure:name-count',
    kind: 'names',
    label: 'names',
    phrases: [
      'baby names', 'baby name', 'given names', 'given name',
      'first names', 'first name', 'forenames', 'forename',
      'name count', 'name counts', 'names', 'name',
    ],
    unit: ['unit:count'],
    rowMeaning: ['rowMeaning:name-rank'],
  },
  {
    id: 'measure:population',
    kind: 'population',
    label: 'population',
    phrases: ['population', 'populations', 'inhabitants', 'inhabitant', 'residents', 'resident'],
  },
  {
    id: 'measure:population',
    kind: 'population',
    label: 'population',
    weak: true,
    phrases: ['people'],
  },
  {
    id: 'measure:unemployment-rate',
    kind: 'rate',
    label: 'unemployment rate',
    phrases: [
      'unemployment rate', 'unemployment rates',
      'jobless rate', 'jobless rates',
      'unemployment',
    ],
  },
  {
    id: 'measure:unemployment-count',
    kind: 'count',
    label: 'unemployment count',
    phrases: [
      'unemployment count', 'unemployment level',
      'number unemployed', 'unemployed persons', 'unemployed count', 'unemployed',
    ],
  },
  {
    id: 'measure:quasi-jobless-households',
    kind: 'count',
    label: 'quasi-jobless households',
    phrases: ['quasi jobless households', 'quasi jobless household', 'quasi jobless'],
  },
];

const DEFAULT_DIMENSIONS = [
  {
    id: 'dimension:sex-girls',
    label: 'female',
    sex: 'female',
    phrases: ['girls', 'girl', 'females', 'female', 'women', 'woman'],
  },
  {
    id: 'dimension:sex-boys',
    label: 'male',
    sex: 'male',
    phrases: ['boys', 'boy', 'males', 'male', 'men', 'man'],
  },
];

// Codes identify places; they are not unconditional text aliases (e.g. CA).
const DEFAULT_GEOGRAPHIES = places.map(({ code, labels, phrases }) => ({
  id: `geography:${code.toLowerCase()}`, label: labels.en, phrases,
}));

// Places whose short name alone is materially ambiguous. Disambiguators are
// resolved locally; otherwise the planner returns one focused clarification.
const AMBIGUOUS_PLACES = {
  ontario: {
    question: 'Which Ontario do you mean: Ontario, Canada (province) or Ontario, California (city)?',
    options: [
      { id: 'geography:ca-on', value: 'geography:ca-on', label: 'Ontario, Canada (province)' },
      { id: 'geography:us-ca-ontario', value: 'geography:us-ca-ontario', label: 'Ontario, California (city)' },
    ],
  },
  georgia: {
    question: 'Which Georgia do you mean: the country of Georgia or the US state of Georgia?',
    options: [
      { id: 'geography:ge', value: 'geography:ge', label: 'Georgia (country)' },
      { id: 'geography:us-ga', value: 'geography:us-ga', label: 'Georgia, United States (state)' },
    ],
  },
  london: {
    question: 'Which London do you mean: London, United Kingdom or London, Ontario, Canada?',
    options: [
      { id: 'geography:gb-lnd', value: 'geography:gb-lnd', label: 'London, United Kingdom' },
      { id: 'geography:ca-on-london', value: 'geography:ca-on-london', label: 'London, Ontario, Canada' },
    ],
  },
  washington: {
    question: 'Which Washington do you mean: Washington state or Washington, D.C.?',
    options: [
      { id: 'geography:us-wa', value: 'geography:us-wa', label: 'Washington (state)' },
      { id: 'geography:us-dc', value: 'geography:us-dc', label: 'Washington, D.C.' },
    ],
  },
};

// ---------------------------------------------------------------------------
// Text preparation and tokenization
// ---------------------------------------------------------------------------

function prepareRaw(input) {
  let raw = String(input ?? '').normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u2013\u2014]/g, '-');
  // Only all-caps U.S./US tokens are rewritten; lowercase "us" may be a pronoun.
  raw = raw.replace(/(^|[^A-Za-z])U\.?S\.?A?\.?(?![A-Za-z])/g, '$1 USA ');
  raw = raw.replace(/(^|[^A-Za-z])D\.\s*C\.?(?![A-Za-z])/gi, '$1 DC ');
  return raw;
}

export function tokenize(input) {
  const raw = prepareRaw(input);
  const s = raw.toLowerCase()
    .replace(/'s(?![a-z])/g, '')
    .replace(/'/g, '');
  const tokens = s.match(/[a-z0-9]+/g);
  return tokens ?? [];
}

function hasSequence(tokens, seq, start = 0) {
  if (start < 0 || start + seq.length > tokens.length) return false;
  for (let i = 0; i < seq.length; i += 1) {
    if (tokens[start + i] !== seq[i]) return false;
  }
  return true;
}

function hasPhrase(tokens, phrase) {
  const seq = tokenize(phrase);
  if (seq.length === 0) return false;
  for (let i = 0; i <= tokens.length - seq.length; i += 1) {
    if (hasSequence(tokens, seq, i)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Vocabulary construction (defaults + optional injected scheme/places/lexicon)
// ---------------------------------------------------------------------------

function collectEnglish(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectEnglish(item, out);
  } else if (typeof value === 'object') {
    if (typeof value.en === 'string') out.push(value.en);
    else if (Array.isArray(value.en)) collectEnglish(value.en, out);
    if (value.language === 'en' || value.language == null) {
      if (typeof value.value === 'string') out.push(value.value);
    }
  }
  return out;
}

function addLexiconEntries(target, entries) {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string') continue;
    const phrases = Array.isArray(entry.phrases)
      ? entry.phrases
      : (entry.phrases ? [entry.phrases] : []);
    target.push({
      ...entry,
      id: entry.id,
      phrases: phrases.filter((p) => typeof p === 'string' && p.trim()),
    });
  }
}

function normalizeGeoId(code) {
  const raw = String(code ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('geography:')) return raw;
  return `geography:${raw.toLowerCase().replace(/_/g, '-')}`;
}

function buildVocab(options = {}) {
  const measures = DEFAULT_MEASURES.map((e) => ({ ...e, phrases: [...e.phrases] }));
  const geographies = DEFAULT_GEOGRAPHIES.map((e) => ({ ...e, phrases: [...e.phrases] }));
  const dimensions = DEFAULT_DIMENSIONS.map((e) => ({ ...e, phrases: [...e.phrases] }));

  const lex = options && typeof options === 'object' ? options : {};
  if (lex.lexicon && typeof lex.lexicon === 'object') {
    addLexiconEntries(measures, lex.lexicon.measures);
    addLexiconEntries(geographies, lex.lexicon.geographies);
    addLexiconEntries(dimensions, lex.lexicon.dimensions);
  }

  const scheme = lex.scheme === null ? null : (lex.scheme || defaultOntology);
  if (scheme && Array.isArray(scheme.concepts)) {
    for (const concept of scheme.concepts) {
      if (!concept || typeof concept.id !== 'string') continue;
      const pref = collectEnglish(concept.prefLabel ?? concept.prefLabels);
      const alt = collectEnglish(concept.altLabel ?? concept.altLabels);
      const type = concept.type || concept.id.split(':')[0];
      const phrases = [...pref, ...alt]
        .filter((v) => typeof v === 'string' && v.trim())
        .filter((phrase) => {
          if (type !== 'geography') return true;
          // Skip bare two-letter and all-caps place codes from the scheme;
          // those are lookup tokens, not unambiguous English question phrases.
          const trimmed = phrase.trim();
          if (/^[A-Za-z]{2}$/.test(trimmed)) return false;
          if (/^[A-Z]{2,3}(?:-[A-Z0-9]{1,3})?$/.test(trimmed)) return false;
          return true;
        });
      if (phrases.length === 0) continue;
      const label = pref[0] || concept.id;
      if (type === 'measure') {
        measures.push({ id: concept.id, phrases, label });
      } else if (type === 'geography') {
        geographies.push({ id: concept.id, phrases, label });
      } else if (type === 'dimension') {
        dimensions.push({ id: concept.id, phrases, label });
      }
    }
  }

  if (Array.isArray(lex.places)) {
    for (const place of lex.places) {
      if (!place || typeof place !== 'object') continue;
      const id = normalizeGeoId(place.code ?? place.iso ?? place.id);
      if (!id) continue;
      const phrases = [
        place.name, place.label,
        ...(Array.isArray(place.names) ? place.names : []),
        ...(Array.isArray(place.altLabels) ? place.altLabels : []),
      ].filter((p) => typeof p === 'string' && p.trim());
      if (phrases.length === 0) continue;
      geographies.push({ id, phrases, label: place.name || place.label || id });
    }
  }

  const measureById = {};
  for (const entry of measures) {
    if (!measureById[entry.id]) measureById[entry.id] = entry;
    else if (!measureById[entry.id].label && entry.label) measureById[entry.id].label = entry.label;
  }
  const geoById = {};
  for (const entry of geographies) {
    if (!geoById[entry.id]) geoById[entry.id] = entry;
    else if (!geoById[entry.id].label && entry.label) geoById[entry.id].label = entry.label;
  }
  for (const spec of Object.values(AMBIGUOUS_PLACES)) {
    for (const opt of spec.options) {
      if (!geoById[opt.value]) geoById[opt.value] = { id: opt.value, label: opt.label };
    }
  }
  const dimById = {};
  for (const entry of dimensions) {
    if (!dimById[entry.id]) dimById[entry.id] = entry;
  }
  return { measures, geographies, dimensions, measureById, geoById, dimById };
}

// ---------------------------------------------------------------------------
// Phrase matching
// ---------------------------------------------------------------------------

function findMatches(tokens, entries, used = new Set()) {
  const compiled = [];
  for (const entry of entries) {
    for (const phrase of entry.phrases || []) {
      const seq = tokenize(phrase);
      if (seq.length === 0) continue;
      compiled.push({ entry, seq, key: seq.join(' ') });
    }
  }
  compiled.sort((a, b) => {
    if (b.seq.length !== a.seq.length) return b.seq.length - a.seq.length;
    return b.key.length - a.key.length;
  });

  const seenPhrase = new Set();
  const matches = [];
  for (const item of compiled) {
    if (seenPhrase.has(`${item.entry.id}|${item.key}`)) continue;
    seenPhrase.add(`${item.entry.id}|${item.key}`);
    for (let i = 0; i <= tokens.length - item.seq.length; i += 1) {
      if (!hasSequence(tokens, item.seq, i)) continue;
      let free = true;
      for (let j = 0; j < item.seq.length; j += 1) {
        if (used.has(i + j)) { free = false; break; }
      }
      if (!free) continue;
      for (let j = 0; j < item.seq.length; j += 1) used.add(i + j);
      matches.push({ entry: item.entry, start: i, end: i + item.seq.length });
      break;
    }
  }
  matches.sort((a, b) => a.start - b.start);
  return { matches, used };
}

function dedupeByStart(matches) {
  const seen = new Set();
  const out = [];
  for (const match of matches) {
    if (seen.has(match.entry.id)) continue;
    seen.add(match.entry.id);
    out.push(match);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Slot parsers
// ---------------------------------------------------------------------------

function parseMeasures(tokens, vocab) {
  const { matches } = findMatches(tokens, vocab.measures, new Set());
  const ordered = dedupeByStart(matches);
  const strong = ordered.filter((m) => !m.entry.weak);
  const chosen = strong.length > 0 ? strong : ordered;
  const ids = [];
  const seen = new Set();
  for (const match of chosen) {
    if (seen.has(match.entry.id)) continue;
    seen.add(match.entry.id);
    ids.push(match.entry.id);
  }
  return { ids, entries: chosen };
}

function parseDimensions(tokens, vocab) {
  const { matches } = findMatches(tokens, vocab.dimensions, new Set());
  const ordered = dedupeByStart(matches);
  const ids = [];
  const seen = new Set();
  for (const match of ordered) {
    if (seen.has(match.entry.id)) continue;
    seen.add(match.entry.id);
    ids.push(match.entry.id);
  }
  // "girls and boys" / "both girls and boys" asks for all sexes rather than an
  // impossible AND filter.
  if (ids.length > 1 && (hasSequence(tokens, ['girls', 'and', 'boys']) ||
      hasSequence(tokens, ['boys', 'and', 'girls']) ||
      hasPhrase(tokens, 'both sexes') || hasPhrase(tokens, 'all genders'))) {
    return { ids: [], entries: [], suppress: true };
  }
  // A specific sex value subsumes the generic sex axis when both match.
  const filtered = ids.filter((id) => {
    if (id !== 'dimension:sex') return true;
    return !ids.some((other) => other.startsWith('dimension:sex-'));
  });
  return { ids: filtered, entries: ordered, suppress: false };
}

function disambiguatePlace(word, tokens, i) {
  const prev = tokens[i - 1];
  const prev2 = tokens[i - 2];
  const next = tokens[i + 1];
  const next2 = tokens[i + 2];
  const spec = AMBIGUOUS_PLACES[word];
  if (!spec) return null;

  if (word === 'ontario') {
    if (next === 'california' || next === 'calif') return { option: spec.options[1], consume: [i + 1] };
    if (next === 'city') return { option: spec.options[1], consume: [i + 1] };
    if (next === 'canada' || next === 'province') return { option: spec.options[0], consume: [i + 1] };
    if (prev === 'province' || (prev === 'of' && prev2 === 'province')) return { option: spec.options[0], consume: [] };
    if (next === 'in' && next2 === 'canada') return { option: spec.options[0], consume: [i + 1, i + 2] };
    return null;
  }
  if (word === 'georgia') {
    if (next === 'country' || next === 'nation') return { option: spec.options[0], consume: [i + 1] };
    if (next === 'state' || next === 'usa' || next === 'us') return { option: spec.options[1], consume: [i + 1] };
    if (prev === 'country') return { option: spec.options[0], consume: [] };
    if (prev === 'state' || (prev === 'of' && prev2 === 'state')) return { option: spec.options[1], consume: [] };
    return null;
  }
  if (word === 'london') {
    if (next === 'ontario' || next === 'canada') return { option: spec.options[1], consume: [i + 1] };
    if (next === 'uk' || next === 'england' || next === 'britain') return { option: spec.options[0], consume: [i + 1] };
    return null;
  }
  if (word === 'washington') {
    if (next === 'dc' || next === 'district') return { option: spec.options[1], consume: [i + 1] };
    if (next === 'state') return { option: spec.options[0], consume: [i + 1] };
    if (prev === 'state' || (prev === 'of' && prev2 === 'state')) return { option: spec.options[0], consume: [] };
    return null;
  }
  return null;
}

function parsePlaces(tokens, vocab) {
  const used = new Set();
  const found = [];
  let ambiguous = null;

  for (let i = 0; i < tokens.length; i += 1) {
    if (used.has(i)) continue;
    const word = tokens[i];
    if (!AMBIGUOUS_PLACES[word]) continue;
    const decision = disambiguatePlace(word, tokens, i);
    if (decision) {
      found.push({ id: decision.option.value, label: decision.option.label, start: i });
      used.add(i);
      for (const idx of decision.consume || []) used.add(idx);
    } else {
      if (!ambiguous) ambiguous = { word, spec: AMBIGUOUS_PLACES[word] };
      used.add(i);
    }
  }

  const { matches } = findMatches(tokens, vocab.geographies, used);
  for (const match of matches) {
    found.push({
      id: match.entry.id,
      label: match.entry.label || vocab.geoById[match.entry.id]?.label || match.entry.id,
      start: match.start,
    });
  }

  found.sort((a, b) => a.start - b.start);
  const ids = [];
  const labels = {};
  const seen = new Set();
  for (const item of found) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    ids.push(item.id);
    labels[item.id] = item.label;
  }
  return { ids, labels, ambiguous };
}

function isYearToken(token) {
  return typeof token === 'string' && /^(18|19|20|21)\d{2}$/.test(token);
}

function parseMonth(token) {
  if (!token) return null;
  return MONTHS[token] ?? null;
}

function parseDay(token) {
  if (!token) return null;
  if (DAY_WORDS[token] != null) return DAY_WORDS[token];
  const m = /^(\d{1,2})(?:st|nd|rd|th)?$/.exec(token);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 31) return n;
  }
  return null;
}

function validDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1800 || year > 2200) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (day != null && (!Number.isInteger(day) || day < 1 || day > 31)) return false;
  return true;
}

function parsePeriod(tokens) {
  const used = new Set();
  let period = null;

  // Date: numeric year-month-day, day month year, or month day year.
  for (let i = 0; i < tokens.length && !period; i += 1) {
    const tok = tokens[i];

    if (isYearToken(tok) && /^\d{1,2}$/.test(tokens[i + 1] || '') && /^\d{1,2}$/.test(tokens[i + 2] || '')) {
      const year = Number(tok);
      const month = Number(tokens[i + 1]);
      const day = Number(tokens[i + 2]);
      if (validDate(year, month, day)) {
        period = { kind: 'date', year, month, day };
        used.add(i); used.add(i + 1); used.add(i + 2);
        break;
      }
    }

    let start = i;
    let j = i;
    if (tok === 'the' && parseDay(tokens[i + 1]) != null) {
      j = i + 1;
    }
    const dayFirst = parseDay(tokens[j]);
    if (dayFirst != null) {
      let k = j + 1;
      if (tokens[k] === 'of') k += 1;
      const month = parseMonth(tokens[k]);
      if (month != null && isYearToken(tokens[k + 1])) {
        const year = Number(tokens[k + 1]);
        if (validDate(year, month, dayFirst)) {
          period = { kind: 'date', year, month, day: dayFirst };
          for (let u = start; u <= k + 1; u += 1) used.add(u);
          break;
        }
      }
    }

    const monthFirst = parseMonth(tok);
    if (monthFirst != null) {
      let dayIdx = i + 1;
      if (tokens[dayIdx] === 'the') dayIdx += 1;
      const day = parseDay(tokens[dayIdx]);
      if (day != null && isYearToken(tokens[dayIdx + 1])) {
        const year = Number(tokens[dayIdx + 1]);
        if (validDate(year, monthFirst, day)) {
          period = { kind: 'date', year, month: monthFirst, day };
          for (let u = start; u <= dayIdx + 1; u += 1) used.add(u);
          break;
        }
      }
      if (isYearToken(tokens[i + 1])) {
        const year = Number(tokens[i + 1]);
        if (validDate(year, monthFirst, null)) {
          period = { kind: 'date', year, month: monthFirst };
          used.add(i); used.add(i + 1);
          break;
        }
      }
    }
  }

  if (!period) {
    // Range: between Y1 and Y2 / from Y1 to Y2 / Y1 to Y2 / adjacent year-year.
    for (let i = 0; i < tokens.length && !period; i += 1) {
      if (!isYearToken(tokens[i])) continue;
      const y1 = Number(tokens[i]);
      for (let j = i + 1; j <= Math.min(tokens.length - 1, i + 3); j += 1) {
        if (!isYearToken(tokens[j])) continue;
        const y2 = Number(tokens[j]);
        const mid = tokens.slice(i + 1, j);
        let isRange = false;
        if (mid.length === 0) isRange = true;
        else if (mid.length === 1 && ['to', 'through', 'thru', 'until'].includes(mid[0])) isRange = true;
        else if (mid.length === 1 && mid[0] === 'and' && tokens[i - 1] === 'between') isRange = true;
        if (isRange) {
          period = { kind: 'range', from: Math.min(y1, y2), to: Math.max(y1, y2) };
          for (let u = i; u <= j; u += 1) used.add(u);
          break;
        }
      }
    }
  }

  if (!period) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (!used.has(i) && isYearToken(tokens[i])) {
        period = { kind: 'year', year: Number(tokens[i]) };
        used.add(i);
        break;
      }
    }
  }

  return period;
}

function parseNumberAt(tokens, i) {
  const t = tokens[i];
  if (!t) return null;
  if (/^\d{1,3}$/.test(t)) {
    return { n: Number(t), len: 1 };
  }
  if (t === 'hundred') return { n: 100, len: 1 };
  if (TENS[t] != null) {
    let n = TENS[t];
    let len = 1;
    const u = tokens[i + 1];
    if (u && UNITS[u] != null && UNITS[u] > 0 && UNITS[u] < 10) {
      n += UNITS[u];
      len = 2;
    }
    return { n, len };
  }
  if (UNITS[t] != null) return { n: UNITS[t], len: 1 };
  return null;
}

const RANK_WORDS = new Set(['top', 'most', 'highest', 'largest', 'leading', 'biggest', 'greatest', 'rank', 'ranked', 'ranking', 'popular']);

function parseRank(tokens) {
  let cue = false;
  let n = null;
  let outOfRange = false;

  const setN = (value) => {
    if (n != null) return;
    if (!Number.isInteger(value)) return;
    if (value < 1 || value > 100) outOfRange = true;
    n = Math.max(1, Math.min(100, value));
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!RANK_WORDS.has(tok)) continue;
    if (tok === 'top') {
      cue = true;
      let j = i + 1;
      if (tokens[j] === 'the') j += 1;
      const num = parseNumberAt(tokens, j);
      if (num) setN(num.n);
      continue;
    }
    if (tok === 'rank' || tok === 'ranked' || tok === 'ranking') {
      cue = true;
      let j = i + 1;
      if (tokens[j] === 'the') j += 1;
      if (tokens[j] === 'top') j += 1;
      const num = parseNumberAt(tokens, j);
      if (num) setN(num.n);
      continue;
    }
    // most / popular / highest / largest / leading / biggest / greatest
    cue = true;
    const before = parseNumberAt(tokens, i - 1);
    if (before && (i - 1 >= 0)) setN(before.n);
  }

  // Number followed by a ranking word, e.g. "five most popular".
  for (let i = 0; i < tokens.length; i += 1) {
    const num = parseNumberAt(tokens, i);
    if (!num) continue;
    const next = tokens[i + num.len];
    if (next && (RANK_WORDS.has(next) || next === 'top')) {
      cue = true;
      setN(num.n);
    }
  }

  if (cue && n == null) n = 5;
  return { cue, n, outOfRange };
}

function parseOperationCues(tokens) {
  const discoverCue = [
    ['find', 'data'], ['find', 'datasets'], ['find', 'dataset'],
    ['show', 'data'], ['show', 'datasets'], ['show', 'me', 'datasets'],
    ['list', 'datasets'], ['list', 'data'],
    ['what', 'data'], ['which', 'datasets'], ['which', 'data'], ['what', 'datasets'],
    ['datasets', 'about'], ['datasets', 'on'], ['data', 'about'], ['data', 'on'],
    ['available', 'data'], ['search', 'for', 'data'], ['what', 'sources'], ['catalog'],
  ].some((seq) => hasSequence(tokens, seq));

  const totalCue = ['total', 'sum', 'combined', 'altogether', 'overall'].some((w) => tokens.includes(w));
  const howMany = hasSequence(tokens, ['how', 'many']);
  return { discoverCue, totalCue, howMany };
}

// ---------------------------------------------------------------------------
// Source-switch cues
// ---------------------------------------------------------------------------

function parseSourceCue(tokens, rawText = '') {
  const has = (phrase) => hasPhrase(tokens, phrase);
  const changeWords = ['change', 'switch', 'different', 'another', 'other'];
  const mentionsSource = tokens.includes('source');
  const sourceCue =
    (mentionsSource && changeWords.some((w) => tokens.includes(w))) ||
    has('use source') || has('source id') || has('switch source') ||
    has('change the source') || has('different source') ||
    (tokens.includes('candidate') && (tokens.includes('use') || tokens.includes('switch') || tokens.includes('change'))) ||
    /\bcandidate\b/i.test(rawText);

  let target = null;
  // Candidate IDs are opaque and may contain hyphens/dots/colons; read them
  // from the prepared raw text rather than the split token stream.
  const prepared = prepareRaw(rawText);
  const idMatch = /\b(?:candidate|source\s+id|source\s+to)\s+([A-Za-z0-9][A-Za-z0-9._:-]*)/i.exec(prepared);
  if (idMatch) target = idMatch[1].replace(/[.,;:]+$/, '');
  return { cue: sourceCue, target };
}

// ---------------------------------------------------------------------------
// Context validation and slot helpers
// ---------------------------------------------------------------------------

function emptySlots() {
  return {
    measure: [],
    geography: [],
    period: null,
    dimensions: [],
    population: [],
    unit: [],
    rowMeaning: [],
    rank: null,
    filters: {},
  };
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v);
    return out;
  }
  return value;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (!deepEqual(ka, kb)) return false;
    for (const key of ka) if (!deepEqual(a[key], b[key])) return false;
    return true;
  }
  return false;
}

function cleanIdArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 200) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function cleanPeriod(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.kind === 'year') {
    const year = Number(value.year);
    if (!Number.isInteger(year) || year < 1800 || year > 2200) return null;
    const out = { kind: 'year', year };
    if (typeof value.referenceDate === 'string') out.referenceDate = value.referenceDate;
    return out;
  }
  if (value.kind === 'date') {
    const year = Number(value.year);
    const month = Number(value.month);
    const day = value.day == null ? null : Number(value.day);
    if (!validDate(year, month, day)) return null;
    const out = { kind: 'date', year, month };
    if (day != null) out.day = day;
    return out;
  }
  if (value.kind === 'range') {
    const from = Number(value.from);
    const to = Number(value.to);
    if (!isFinite(from) || !isFinite(to)) return null;
    return { kind: 'range', from, to };
  }
  return null;
}

function cleanRank(value) {
  if (!value || typeof value !== 'object') return null;
  const n = Number(value.n);
  if (!Number.isInteger(n) || n < 1 || n > 100) return null;
  return { n, ensureTies: true };
}

function cleanFilters(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof k !== 'string' || k.length > 80) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    } else if (Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number')) {
      out[k] = cloneValue(v);
    }
  }
  return out;
}

function normalizeContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
  if (context.version !== 1) return null;
  const rawSlots = context.slots && typeof context.slots === 'object' && !Array.isArray(context.slots)
    ? context.slots
    : {};
  const slots = emptySlots();
  slots.measure = cleanIdArray(rawSlots.measure);
  slots.geography = cleanIdArray(rawSlots.geography);
  slots.period = cleanPeriod(rawSlots.period);
  slots.dimensions = cleanIdArray(rawSlots.dimensions);
  slots.population = cleanIdArray(rawSlots.population);
  slots.unit = cleanIdArray(rawSlots.unit);
  slots.rowMeaning = cleanIdArray(rawSlots.rowMeaning);
  slots.rank = cleanRank(rawSlots.rank);
  slots.filters = cleanFilters(rawSlots.filters);

  let operation = null;
  if (OPERATIONS.has(rawSlots.operation)) operation = rawSlots.operation;
  else if (OPERATIONS.has(context.operation)) operation = context.operation;
  else if (slots.rank) operation = 'rank';

  let selectedCandidateId = null;
  if (typeof context.selectedCandidateId === 'string' && context.selectedCandidateId.trim()) {
    selectedCandidateId = context.selectedCandidateId.trim();
  } else if (context.source && typeof context.source === 'object' &&
             typeof context.source.candidateId === 'string' && context.source.candidateId.trim()) {
    selectedCandidateId = context.source.candidateId.trim();
  }

  return { slots, operation, selectedCandidateId };
}

function isFollowupCue(tokens) {
  const starts = [
    ['and'], ['also'], ['now'], ['but'], ['so'], ['only'], ['just'],
    ['instead'], ['same'], ['what', 'about'], ['how', 'about'],
    ['what', 'if'], ['use'], ['switch'], ['change'],
  ];
  if (starts.some((seq) => hasSequence(tokens, seq, 0))) return true;
  if (hasPhrase(tokens, 'same question') || hasPhrase(tokens, 'same for')) return true;
  if (tokens.includes('there') || tokens.includes('here')) return true;
  return false;
}

function hasResetCue(tokens) {
  return hasPhrase(tokens, 'start over') ||
    hasPhrase(tokens, 'new question') ||
    hasPhrase(tokens, 'forget the context') ||
    hasPhrase(tokens, 'reset') ||
    tokens.includes('reset');
}

// ---------------------------------------------------------------------------
// Operation / interpretation
// ---------------------------------------------------------------------------

function measureKind(ids, vocab) {
  if (ids.includes('measure:name-count')) return 'names';
  if (ids.includes('measure:quasi-jobless-households')) return 'count';
  if (ids.includes('measure:population')) return 'population';
  if (ids.includes('measure:unemployment-rate')) return 'rate';
  for (const id of ids) {
    const kind = vocab.measureById[id]?.kind;
    if (kind) return kind;
  }
  return 'other';
}

function measureSubject(slots, vocab) {
  if (slots.measure.length === 0) return null;
  const parts = [];
  for (const id of slots.measure) {
    if (id === 'measure:name-count') {
      if (slots.dimensions.includes('dimension:sex-girls') && !slots.dimensions.includes('dimension:sex-boys')) {
        parts.push("girls' names");
      } else if (slots.dimensions.includes('dimension:sex-boys') && !slots.dimensions.includes('dimension:sex-girls')) {
        parts.push("boys' names");
      } else {
        parts.push('names');
      }
    } else if (id === 'measure:population') {
      parts.push('population');
    } else if (id === 'measure:unemployment-rate') {
      parts.push('unemployment rate');
    } else if (id === 'measure:quasi-jobless-households') {
      parts.push('quasi-jobless households');
    } else if (id === 'measure:birth-count') {
      parts.push('births');
    } else {
      const label = vocab.measureById[id]?.label;
      parts.push(label || id.replace(/^measure:/, '').replace(/-/g, ' '));
    }
  }
  return parts.join(' and ');
}

function geoLabel(id, vocab, parsedLabels) {
  if (parsedLabels && parsedLabels[id]) return parsedLabels[id];
  if (vocab.geoById[id]?.label) return vocab.geoById[id].label;
  const raw = id.replace(/^geography:/, '');
  if (raw === 'us') return 'United States';
  return raw.replace(/-/g, ' ');
}

function periodPhrase(period, kind) {
  if (!period) return '';
  if (period.kind === 'year') {
    if (period.referenceDate === 'annual-average') return ` annual average for ${period.year}`;
    return ` in ${period.year}`;
  }
  if (period.kind === 'date') {
    const monthName = Object.keys(MONTHS).find((k) => MONTHS[k] === period.month && k.length > 3);
    const monthLabel = monthName ? monthName[0].toUpperCase() + monthName.slice(1) : String(period.month);
    if (period.day != null) {
      return kind === 'population'
        ? ` on ${period.day} ${monthLabel} ${period.year}`
        : ` on ${period.day} ${monthLabel} ${period.year}`;
    }
    return ` in ${monthLabel} ${period.year}`;
  }
  if (period.kind === 'range') return ` from ${period.from} to ${period.to}`;
  return '';
}

function buildInterpretation(operation, slots, vocab, parsedLabels, opts = {}) {
  const subject = measureSubject(slots, vocab);
  const geos = slots.geography.map((id) => geoLabel(id, vocab, parsedLabels));
  const geoPhrase = geos.length ? ` in ${geos.join(' and ')}` : '';
  const pKind = slots.measure.includes('measure:population') ? 'population' : 'default';
  const pPhrase = periodPhrase(slots.period, pKind);

  let text;
  if (operation === 'rank' && slots.rank) {
    const subjectText = subject || 'unresolved measure';
    text = `Top ${slots.rank.n} ${subjectText}${geoPhrase}${pPhrase}, ties included`;
  } else if (operation === 'total') {
    const subjectText = subject || 'unresolved measure';
    text = `Total ${subjectText}${geoPhrase}${pPhrase}`;
  } else if (operation === 'discover') {
    if (subject) text = `Find data about ${subject}${geoPhrase}${pPhrase}`;
    else if (opts.explicitDiscover) text = `Find data${geoPhrase}${pPhrase}`;
    else text = `Unrecognised measure${geoPhrase}${pPhrase}; no answer can be planned`;
  } else if (subject === 'population') {
    if (geos.length) text = `Population of ${geos.join(' and ')}${pPhrase}`;
    else text = `Population${pPhrase}`;
  } else if (subject) {
    text = `${subject[0].toUpperCase()}${subject.slice(1)}${geoPhrase}${pPhrase}`;
  } else {
    text = `Unrecognised question${geoPhrase}${pPhrase}; no answer can be planned`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Main planner
// ---------------------------------------------------------------------------

export function planQuestion(question, context = null, options = {}) {
  const text = typeof question === 'string' ? question : '';
  const tokens = tokenize(text);
  const vocab = buildVocab(options && typeof options === 'object' ? options : {});
  const prior = normalizeContext(context);
  const resetCue = hasResetCue(tokens);
  const hasContext = !!prior && !resetCue;

  const measureInfo = parseMeasures(tokens, vocab);
  const dimInfo = parseDimensions(tokens, vocab);
  const placeInfo = parsePlaces(tokens, vocab);
  const periodInfo = parsePeriod(tokens);
  const rankInfo = parseRank(tokens);
  const opCues = parseOperationCues(tokens);
  const sourceInfo = parseSourceCue(tokens, text);
  const explicitDiscover = opCues.discoverCue;
  const parsedSomething = measureInfo.ids.length > 0 ||
    dimInfo.ids.length > 0 || dimInfo.suppress ||
    placeInfo.ids.length > 0 || !!placeInfo.ambiguous ||
    !!periodInfo || rankInfo.cue ||
    opCues.discoverCue || opCues.totalCue || opCues.howMany ||
    sourceInfo.cue;

  const followup = hasContext && (isFollowupCue(tokens) || (measureInfo.ids.length === 0 && parsedSomething));
  const fromContext = hasContext && followup ? prior : null;

  const prevSlots = fromContext ? cloneValue(fromContext.slots) : emptySlots();
  const prevOperation = fromContext ? fromContext.operation : null;
  const slots = fromContext ? cloneValue(fromContext.slots) : emptySlots();
  let operation = fromContext && OPERATIONS.has(prevOperation) ? prevOperation : null;
  let rankOutOfRange = rankInfo.outOfRange;

  // --- measure ---
  const prevMeasures = fromContext ? [...fromContext.slots.measure] : [];
  const questionHasMeasure = measureInfo.ids.length > 0;
  const measureChanged = questionHasMeasure && !!fromContext && !deepEqual(prevMeasures, measureInfo.ids);
  if (questionHasMeasure) {
    slots.measure = [...measureInfo.ids];
    const nameNow = slots.measure.includes('measure:name-count');
    if (nameNow) {
      slots.unit = ['unit:count'];
      slots.rowMeaning = ['rowMeaning:name-rank'];
    } else if (measureChanged || !fromContext) {
      slots.unit = [];
      slots.rowMeaning = [];
    } else {
      // Carry prior derived slots for an unchanged measure only.
    }
    if (measureChanged) {
      // Name-specific dimensions/ranking do not carry across a measure change.
      const dimsFromQuestion = dimInfo.ids.length > 0;
      if (!dimsFromQuestion || !nameNow) slots.dimensions = [];
      if (!nameNow) {
        slots.unit = [];
        slots.rowMeaning = [];
      }
    }
  }

  // --- dimensions / filters ---
  if (dimInfo.ids.length > 0 || dimInfo.suppress) {
    if (dimInfo.suppress) {
      if (slots.dimensions.length) slots.dimensions = [];
      else slots.dimensions = [];
    } else {
      slots.dimensions = [...dimInfo.ids];
    }
  } else if (fromContext && measureChanged && !slots.measure.includes('measure:name-count')) {
    slots.dimensions = [];
  }

  // --- geography ---
  if (placeInfo.ids.length > 0 || placeInfo.ambiguous) {
    slots.geography = [...placeInfo.ids];
  }

  // --- period ---
  const explicitPeriod = !!periodInfo;
  if (periodInfo) slots.period = cloneValue(periodInfo);

  // --- operation and rank ---
  const kind = measureKind(slots.measure, vocab);
  const totalCue = opCues.totalCue;
  const howMany = opCues.howMany;
  const namesDefaultRank = slots.measure.includes('measure:name-count');
  const totalRequested = (totalCue && kind !== 'population') ||
    (howMany && (kind === 'count' || kind === 'names' || kind === 'other'));

  if (rankInfo.cue) {
    operation = 'rank';
    slots.rank = { n: rankInfo.n ?? 5, ensureTies: true };
  } else if (explicitDiscover) {
    operation = 'discover';
    slots.rank = null;
  } else if (totalRequested) {
    operation = 'total';
    slots.rank = null;
  } else if (fromContext && measureChanged) {
    if (namesDefaultRank) {
      operation = 'rank';
      slots.rank = { n: 5, ensureTies: true };
    } else {
      operation = 'lookup';
      slots.rank = null;
    }
  } else if (!fromContext) {
    if (slots.measure.length === 0) {
      operation = 'discover';
      slots.rank = null;
    } else if (namesDefaultRank) {
      operation = 'rank';
      slots.rank = { n: 5, ensureTies: true };
    } else {
      operation = 'lookup';
      slots.rank = null;
    }
  } else {
    // Follow-up with no explicit operation/rank/measure change: carry scope.
    if (!operation) {
      if (slots.rank) operation = 'rank';
      else if (slots.measure.length === 0) operation = 'discover';
      else operation = 'lookup';
    }
  }

  // Empty measures are only valid for discovery; ranking is invalid otherwise.
  if (slots.measure.length === 0) {
    operation = 'discover';
    slots.rank = null;
  } else if (operation !== 'rank') {
    slots.rank = null;
  } else if (!slots.rank) {
    slots.rank = { n: 5, ensureTies: true };
  }

  // --- clarification candidates (one focused question) ---
  let clarification = null;
  let deicticAmbiguity = null;

  if (placeInfo.ambiguous) {
    const spec = placeInfo.ambiguous.spec;
    clarification = {
      question: spec.question,
      field: 'geography',
      reason: 'ambiguous-place',
      options: spec.options.map((option) => ({ ...option })),
    };
  }

  // "what about there?" with more than one prior geography is a material
  // ambiguity; with a single prior geography it simply keeps that scope.
  if (!clarification && fromContext && !parsedSomething && (tokens.includes('there') || tokens.includes('here'))) {
    if (fromContext.slots.geography.length > 1) {
      deicticAmbiguity = fromContext.slots.geography.map((id) => ({
        id,
        value: id,
        label: geoLabel(id, vocab, placeInfo.labels),
      }));
      clarification = {
        question: 'Which earlier place do you mean?',
        field: 'geography',
        reason: 'ambiguous-reference',
        options: deicticAmbiguity,
      };
    }
  }

  // Population for a bare calendar year has materially different reference-date
  // definitions (1 January, 1 July, annual average); ask one focused question.
  const populationBareYear = slots.measure.length === 1 &&
    slots.measure[0] === 'measure:population' &&
    operation !== 'discover' &&
    slots.period && slots.period.kind === 'year' &&
    !slots.period.referenceDate;

  if (!clarification && populationBareYear) {
    const hasAverage = tokens.includes('average') || hasPhrase(tokens, 'annual average');
    const hasMidyear = tokens.includes('midyear') || hasSequence(tokens, ['mid', 'year']);
    if (hasAverage) {
      slots.period = { ...slots.period, referenceDate: 'annual-average' };
    } else if (hasMidyear) {
      slots.period = { kind: 'date', year: slots.period.year, month: 7, day: 1 };
    } else if (slots.geography.length > 0) {
      const year = slots.period.year;
      const geoText = slots.geography.map((id) => geoLabel(id, vocab, placeInfo.labels)).join(' and ');
      clarification = {
        question: `Which reference date should be used for the population of ${geoText} in ${year}: 1 January, 1 July, or the annual average?`,
        field: 'period',
        reason: 'population-reference-date',
        options: [
          {
            id: 'reference-date:jan-1',
            value: { kind: 'date', year, month: 1, day: 1 },
            label: `1 January ${year}`,
          },
          {
            id: 'reference-date:jul-1',
            value: { kind: 'date', year, month: 7, day: 1 },
            label: `1 July ${year}`,
          },
          {
            id: 'reference-date:annual-average',
            value: { kind: 'year', year, referenceDate: 'annual-average' },
            label: `Annual average for ${year}`,
          },
        ],
      };
    }
  }

  // --- unresolved slots ---
  const unresolved = [];
  const addUnresolved = (name) => {
    if (!unresolved.includes(name)) unresolved.push(name);
  };
  if (slots.measure.length === 0 && !explicitDiscover) addUnresolved('measure');
  if (operation !== 'discover' || !explicitDiscover) {
    if (slots.geography.length === 0) addUnresolved('geography');
    if (operation !== 'discover' && slots.measure.length > 0 && !slots.period) addUnresolved('period');
  }
  if (placeInfo.ambiguous) addUnresolved('geography');
  if (clarification && clarification.reason === 'population-reference-date') addUnresolved('period.referenceDate');
  if (clarification && clarification.reason === 'ambiguous-reference') addUnresolved('geography');
  if (rankOutOfRange) addUnresolved('rank');

  // --- typed follow-up diff ---
  const changes = [];
  if (fromContext) {
    const addChange = (type, before, after) => {
      if (deepEqual(before, after)) return;
      changes.push({ type, from: cloneValue(before), to: cloneValue(after) });
    };
    addChange('operation', prevOperation ?? null, operation);
    addChange('measure', prevSlots.measure, slots.measure);
    addChange('geography', prevSlots.geography, slots.geography);
    addChange('period', prevSlots.period, slots.period);
    addChange('ranking', prevSlots.rank, slots.rank);
    addChange('filter', prevSlots.dimensions, slots.dimensions);
    addChange('filter', prevSlots.filters, slots.filters);
    addChange('population', prevSlots.population, slots.population);
    addChange('unit', prevSlots.unit, slots.unit);
    addChange('rowMeaning', prevSlots.rowMeaning, slots.rowMeaning);

    if (sourceInfo.cue) {
      const fromId = fromContext.selectedCandidateId ?? null;
      const toId = sourceInfo.target ?? null;
      if (!(fromId !== null && fromId === toId)) {
        changes.push({ type: 'source', from: fromId, to: toId });
      }
    }
  } else if (sourceInfo.cue && sourceInfo.target) {
    changes.push({ type: 'source', from: null, to: sourceInfo.target });
  }

  const interpretation = buildInterpretation(
    operation, slots, vocab, placeInfo.labels,
    { explicitDiscover }
  );

  return {
    operation,
    slots,
    interpretation,
    unresolved,
    parseVersion: PARSE_VERSION,
    changes,
    clarification,
  };
}

export default planQuestion;
