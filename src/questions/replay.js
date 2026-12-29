// Verified semantic replay: compact versioned token encode/decode plus a
// strictly fresh revalidation path. Tokens carry structured slots, candidate
// identity keys, and digests only — never raw question text, URLs, licence
// claims, mappings, columns, or arbitrary code. The authoritative candidate
// metadata is resolved from the current server-owned immutable snapshot before
// any upstream request.

import { Problem, b64urlEncode, b64urlDecode, stableStringify } from '../lib.js';
import { LIMITS } from './limits.js';
import {
  buildEvidence,
  CANDIDATE_ID_MAX_CHARS,
  CANDIDATE_ID_RE,
  clone,
  isObj,
  uniqueStrings,
} from './conversation.js';
import { resolveReplayRegistration } from './replay-identity.js';

export const REPLAY_VERSION = 1;
export const REPLAY_TOKEN_MAX_BYTES = LIMITS.replayBytes;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/~-]{0,299}$/;
const OPERATIONS = new Set(['lookup', 'rank', 'total']);

// ---------------------------------------------------------------------------
// Synchronous SHA-256 (Workers + Node compatible, no Node built-ins)
// ---------------------------------------------------------------------------

function utf8Bytes(text) {
  return new TextEncoder().encode(String(text));
}

function rotr(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(input) {
  const bytes = utf8Bytes(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  view.setUint32(paddedLength - 8, high, false);
  view.setUint32(paddedLength - 4, low, false);

  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + k[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((value) => value.toString(16).padStart(8, '0'))
    .join('');
}

export function answerDigest(answer) {
  return `sha256:${sha256Hex(stableStringify(answer ?? null))}`;
}

function invalidToken(detail = 'The replay token is not valid.') {
  return new Problem(400, 'invalid-query', 'Invalid replay token', detail);
}

function tokenTooLarge() {
  return new Problem(413, 'too-large', 'Replay token too large', 'The replay token exceeds the maximum size.');
}

function assertExactKeys(value, allowed, label) {
  if (!isObj(value)) throw invalidToken(`The replay token ${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalidToken(`The replay token contains an unknown ${label} field.`);
  }
}

function assertString(value, label, { max = 500, optional = false, pattern = null, required = false } = {}) {
  if (value == null && optional) return;
  if (typeof value !== 'string') throw invalidToken(`The replay token ${label} must be a string.`);
  if (required && value.length === 0) throw invalidToken(`The replay token ${label} is missing.`);
  if (value.length > max) throw tokenTooLarge();
  if (pattern && value && !pattern.test(value)) throw invalidToken(`The replay token ${label} has an invalid format.`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
    throw invalidToken(`The replay token ${label} contains control characters.`);
  }
}

function validateSlots(slots) {
  assertExactKeys(slots, [
    'measure', 'geography', 'period', 'dimensions', 'population', 'unit',
    'rowMeaning', 'rank', 'filters',
  ], 'plan.slots');
  const arrayKeys = ['measure', 'geography', 'dimensions', 'population', 'unit', 'rowMeaning'];
  for (const key of arrayKeys) {
    const value = slots[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 20) throw invalidToken(`The replay token plan.slots.${key} is invalid.`);
    for (const item of value) {
      if (typeof item !== 'string' || !item || item.length > 200) {
        throw invalidToken(`The replay token plan.slots.${key} contains an invalid concept ID.`);
      }
      if (!/^(measure|dimension|unit|geography|period|population|rowMeaning):[a-z0-9-]+$/.test(item)) {
        throw invalidToken(`The replay token plan.slots.${key} contains an invalid concept ID.`);
      }
    }
  }
  if (slots.period != null) {
    assertExactKeys(slots.period, [
      'kind', 'year', 'month', 'day', 'referenceDate', 'from', 'to', 'startYear', 'endYear',
    ], 'plan.slots.period');
    if (!['year', 'date', 'range'].includes(slots.period.kind)) {
      throw invalidToken('The replay token plan.slots.period.kind is invalid.');
    }
  }
  if (slots.rank != null) {
    assertExactKeys(slots.rank, ['n', 'ensureTies'], 'plan.slots.rank');
    if (!Number.isInteger(slots.rank.n) || slots.rank.n < 1 || slots.rank.n > 100) {
      throw invalidToken('The replay token plan.slots.rank.n is invalid.');
    }
    if (slots.rank.ensureTies !== true) throw invalidToken('The replay token ranking must ensure ties.');
  }
  if (slots.filters != null) {
    if (!isObj(slots.filters)) throw invalidToken('The replay token plan.slots.filters must be an object.');
    if (Object.keys(slots.filters).length > 32) throw tokenTooLarge();
    for (const [key, value] of Object.entries(slots.filters)) {
      if (!key || key.length > 80) throw invalidToken('The replay token filter key is invalid.');
      if (value == null || ['string', 'number', 'boolean'].includes(typeof value)) continue;
      if (Array.isArray(value) && value.length <= 20 && value.every((v) => typeof v === 'string' || typeof v === 'number')) continue;
      throw invalidToken('The replay token filter value is invalid.');
    }
  }
}

function validatePlan(plan) {
  assertExactKeys(plan, ['parseVersion', 'operation', 'slots'], 'plan');
  assertString(plan.parseVersion, 'plan.parseVersion', { max: 32, required: true });
  if (!OPERATIONS.has(plan.operation)) throw invalidToken('The replay token plan.operation is invalid.');
  if (!isObj(plan.slots)) throw invalidToken('The replay token plan.slots must be an object.');
  validateSlots(plan.slots);
  if (plan.operation === 'rank' && (!isObj(plan.slots.rank) || !Number.isInteger(plan.slots.rank.n))) {
    throw invalidToken('The replay token ranking plan is missing rank parameters.');
  }
  const measures = Array.isArray(plan.slots.measure) ? plan.slots.measure : [];
  if (measures.length !== 1) throw invalidToken('The replay token must carry exactly one measure.');
}

function validateCandidateIdentity(candidate) {
  assertExactKeys(candidate, ['candidateId', 'recordKey', 'distributionKey'], 'candidate');
  assertString(candidate.candidateId, 'candidate.candidateId', {
    max: CANDIDATE_ID_MAX_CHARS,
    pattern: CANDIDATE_ID_RE,
    required: true,
  });
  if (candidate.candidateId.includes('://')) {
    throw invalidToken('The replay token candidate.candidateId must not be a URL.');
  }
  assertString(candidate.recordKey ?? '', 'candidate.recordKey', {
    max: 300,
    pattern: KEY_RE,
    required: true,
  });
  assertString(candidate.distributionKey ?? '', 'candidate.distributionKey', {
    max: 300,
    pattern: KEY_RE,
    required: true,
  });
  if (String(candidate.recordKey).includes('://') || String(candidate.distributionKey).includes('://')) {
    throw invalidToken('The replay token candidate identity must not be a URL.');
  }
}

function validateTokenPayload(payload) {
  assertExactKeys(payload, [
    'v', 'plan', 'candidate', 'digest', 'originalRetrievedAt', 'outcome',
  ], 'root');
  if (payload.v !== REPLAY_VERSION) throw invalidToken('The replay token version is not supported.');
  validatePlan(payload.plan);
  validateCandidateIdentity(payload.candidate);
  if (typeof payload.digest !== 'string' || !DIGEST_RE.test(payload.digest)) {
    throw invalidToken('The replay token digest is invalid.');
  }
  if (typeof payload.originalRetrievedAt !== 'string' || Number.isNaN(Date.parse(payload.originalRetrievedAt))) {
    throw invalidToken('The replay token original retrieval time is invalid.');
  }
  if (payload.outcome !== 'answered') throw invalidToken('The replay token outcome is invalid.');
}

function resolvedIdentityKey(candidate, key, source) {
  if (key === 'recordKey') {
    return candidate?.recordKey || candidate?.record?.key || source?.dataset?.key || '';
  }
  return candidate?.distributionKey || candidate?.distribution?.key || source?.distribution?.key || '';
}

function replayCandidateId(candidate, recordKey, distributionKey) {
  const raw = candidate?.candidateId;
  if (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= CANDIDATE_ID_MAX_CHARS &&
    !raw.includes('://') &&
    CANDIDATE_ID_RE.test(raw)
  ) {
    return raw;
  }
  const derived = `cand:${recordKey}#${distributionKey}`;
  if (derived.length <= CANDIDATE_ID_MAX_CHARS) return derived;
  return `cand-${distributionKey}`.slice(0, CANDIDATE_ID_MAX_CHARS);
}

export function buildReplayPayload({ plan, candidate, source, validation, calculation, answer, retrievedAt }) {
  const vm = validation?.validated || {};
  const recordKey = resolvedIdentityKey(candidate, 'recordKey', source);
  const distributionKey = resolvedIdentityKey(candidate, 'distributionKey', source);
  const payload = {
    v: REPLAY_VERSION,
    plan: {
      parseVersion: plan?.parseVersion || 'en-1',
      operation: plan?.operation,
      slots: clone(plan?.slots || {}),
    },
    candidate: {
      candidateId: replayCandidateId(candidate, recordKey, distributionKey),
      recordKey,
      distributionKey,
    },
    digest: answerDigest(answer ?? calculation?.answer),
    originalRetrievedAt:
      retrievedAt ||
      source?.retrievedAt ||
      source?.retrieval?.retrievedAt ||
      vm.retrievedAt ||
      new Date().toISOString(),
    outcome: 'answered',
  };
  validateTokenPayload(payload);
  return payload;
}

export function encodeReplayToken(payload) {
  const text = JSON.stringify(payload);
  const token = b64urlEncode(text);
  if (token.length > REPLAY_TOKEN_MAX_BYTES) throw tokenTooLarge();
  return token;
}

export function createReplayToken(input) {
  return encodeReplayToken(buildReplayPayload(input));
}

/** Strict token decode. Returns {plan, candidate identity, digest, ...} only. */
export function decodeReplayToken(token, _options = {}) {
  if (typeof token !== 'string' || !token) throw invalidToken();
  if (token.length > REPLAY_TOKEN_MAX_BYTES) throw tokenTooLarge();
  if (!BASE64URL_RE.test(token)) throw invalidToken();
  let text;
  try {
    text = b64urlDecode(token);
  } catch {
    throw invalidToken();
  }
  if (new TextEncoder().encode(text).byteLength > REPLAY_TOKEN_MAX_BYTES) throw tokenTooLarge();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw invalidToken();
  }
  if (!isObj(payload)) throw invalidToken();
  validateTokenPayload(payload);
  return {
    version: REPLAY_VERSION,
    plan: {
      parseVersion: payload.plan.parseVersion,
      operation: payload.plan.operation,
      slots: clone(payload.plan.slots),
      interpretation: '',
      unresolved: [],
      changes: [],
      clarification: null,
    },
    candidate: {
      candidateId: payload.candidate.candidateId,
      recordKey: payload.candidate.recordKey,
      distributionKey: payload.candidate.distributionKey,
    },
    digest: payload.digest,
    originalRetrievedAt: payload.originalRetrievedAt,
    outcome: payload.outcome,
  };
}

export function validateReplayToken(token, options = {}) {
  decodeReplayToken(token, options);
  return true;
}

function unavailableResult({ decoded, replayedAt, outcome = null, code = 'replay-unavailable', detail, reasons = [], limitations = [] }) {
  return {
    replayStatus: 'unavailable',
    originalRetrievedAt: decoded?.originalRetrievedAt ?? null,
    replayedAt,
    differences: [{
      type: 'unavailable',
      code,
      detail: detail || code,
      ...(reasons.length ? { reasons: uniqueStrings(reasons) } : {}),
    }],
    answer: null,
    evidence: [],
    outcome: outcome || null,
    cacheStatus: 'miss',
    limitations: uniqueStrings(limitations),
  };
}

/**
 * Fresh replay path: decode the compact token, resolve the authoritative
 * registered candidate from the current server-owned immutable snapshot
 * (never from token-supplied metadata), re-run licence preflight, fetch
 * fresh rows with cache bypass, re-validate every check, recompute the
 * calculation, and compare the recomputed answer digest with the token digest.
 */
export async function replayAnswer(token, deps = {}) {
  const nowIso = typeof deps.now === 'function' ? deps.now : () => new Date().toISOString();
  const decoded = decodeReplayToken(token);
  const replayedAt = nowIso();
  if (typeof deps.resolveSource !== 'function' || typeof deps.validate !== 'function' || typeof deps.calculate !== 'function') {
    return unavailableResult({
      decoded,
      replayedAt,
      code: 'replay-dependencies-unavailable',
      detail: 'The resolver, validator, or calculator is unavailable for replay.',
    });
  }

  let registration;
  try {
    registration = await resolveReplayRegistration(decoded.candidate, {
      env: deps.env,
      ctx: deps.ctx,
      origin: deps.origin,
      now: deps.now,
      signal: deps.signal,
      registration: deps.registration,
      trustedRegistration: deps.trustedRegistration,
    });
  } catch (error) {
    const code = error instanceof Problem ? error.code : 'registration-unavailable';
    const detail = error instanceof Problem ? error.detail : 'The trusted replay registration could not be resolved.';
    const extraOutcome =
      error instanceof Problem && typeof error.extra?.outcome === 'string'
        ? error.extra.outcome
        : null;
    const outcome =
      extraOutcome ||
      (code === 'ineligible-licence' || code === 'licence-denied'
        ? 'ineligible-licence'
        : code === 'registration-expired' || code === 'registration-unavailable'
          ? 'source-unavailable'
          : 'unsupported-by-available-data');
    const reasons =
      error instanceof Problem && typeof error.extra?.reason === 'string'
        ? [error.extra.reason]
        : [];
    return unavailableResult({
      decoded,
      replayedAt,
      outcome,
      code,
      detail,
      reasons,
      limitations: [
        `The replay identity was not re-resolved from the current server-owned snapshot (${code}); no upstream request was made and the original retrieval time is preserved.`,
      ],
    });
  }

  const candidate = registration.candidate;
  let resolved;
  try {
    resolved = await deps.resolveSource(decoded.plan, candidate, {
      env: deps.env,
      ctx: deps.ctx,
      origin: deps.origin,
      signal: deps.signal,
      replay: true,
      bypassCache: true,
      noCacheWrite: true,
      fetchImpl: deps.fetchImpl,
      resolve: deps.resolve,
    });
  } catch (error) {
    const code = error instanceof Problem ? error.code : 'upstream-unavailable';
    const detail = error instanceof Problem ? error.detail : 'The fresh replay retrieval failed.';
    const extraOutcome =
      error instanceof Problem && error.extra && typeof error.extra.outcome === 'string'
        ? error.extra.outcome
        : null;
    const outcome =
      extraOutcome ||
      (code === 'ineligible-licence' || code === 'licence-denied'
        ? 'ineligible-licence'
        : code === 'unsupported-resource' || code === 'identity-mismatch'
          ? 'unsupported-by-available-data'
          : 'source-unavailable');
    return unavailableResult({
      decoded,
      replayedAt,
      outcome,
      code,
      detail,
      limitations: [`Fresh replay retrieval did not complete (${code}); original retrieval time is preserved.`],
    });
  }

  if (!isObj(resolved) || !isObj(resolved.table) || !isObj(resolved.source)) {
    return unavailableResult({
      decoded,
      replayedAt,
      code: 'retrieval-incomplete',
      detail: 'The fresh replay retrieval returned no readable table.',
    });
  }
  const table = resolved.table;
  const source = resolved.source;
  const returnedCache = table.cacheStatus || table.cache || source.cacheStatus || source.retrieval?.cacheStatus || 'miss';
  if (returnedCache === 'hit') {
    return unavailableResult({
      decoded,
      replayedAt,
      code: 'cached-rows-refused',
      detail: 'Replay refused to reuse cached rows; a fresh retrieval is required.',
      limitations: ['Cached rows were not used; the original retrieval time is preserved.'],
    });
  }

  const validation = deps.validate(decoded.plan, table, source);
  if (!validation || validation.ok !== true) {
    const outcome = validation?.outcome || 'unsupported-by-available-data';
    return unavailableResult({
      decoded,
      replayedAt,
      outcome,
      code: outcome,
      detail: `Fresh revalidation did not pass (${outcome}); no recomputed figure is offered.`,
      reasons: validation?.reasons || [],
      limitations: uniqueStrings([
        ...(validation?.reasons || []).map((reason) => `Validation: ${reason}`),
        'Original retrieval time is preserved; no cached rows or original digest were used as evidence.',
      ]),
    });
  }

  const calculation = deps.calculate(decoded.plan, validation);
  if (!calculation || calculation.ok !== true || calculation.outcome !== 'answered' || !calculation.answer) {
    const outcome = calculation?.outcome || 'unsupported-by-available-data';
    return unavailableResult({
      decoded,
      replayedAt,
      outcome,
      code: outcome,
      detail: `Fresh calculation did not produce a complete answer (${outcome}).`,
      reasons: calculation?.reasons || [],
      limitations: uniqueStrings(calculation?.limitations || []),
    });
  }

  const digest = answerDigest(calculation.answer);
  const unchanged = digest === decoded.digest;
  const evidence = [buildEvidence({
    plan: decoded.plan,
    candidate,
    table,
    source,
    validation,
    calculation,
    searchStatus: { reachable: true, queryable: true },
    cacheStatus: 'miss',
    freshOrTemporary: 'fresh',
    retrievedAt: table.retrievedAt || source.retrievedAt || replayedAt,
  })];
  const differences = unchanged
    ? []
    : [{
        type: 'answer-digest',
        field: 'answer',
        original: decoded.digest,
        recomputed: digest,
        detail: 'The recomputed answer differs from the original answer digest.',
      }];
  const limitations = uniqueStrings([
    ...(Array.isArray(calculation.limitations) ? calculation.limitations : []),
    ...(Array.isArray(validation.validated?.limitations) ? validation.validated.limitations : []),
  ]);
  return {
    replayStatus: unchanged ? 'unchanged' : 'changed',
    originalRetrievedAt: decoded.originalRetrievedAt,
    replayedAt,
    differences,
    answer: calculation.answer,
    evidence,
    outcome: 'answered',
    cacheStatus: 'miss',
    limitations,
  };
}

export default { encodeReplayToken, decodeReplayToken, createReplayToken, validateReplayToken, replayAnswer };
