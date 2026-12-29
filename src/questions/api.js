// Question orchestration API: POST /dcp/questions, GET /dcp/questions/manifest,
// and GET /dcp/questions/replay/{token}.
//
// Raw question text is accepted only in a POST JSON body and is never logged,
// cached, placed in URLs, echoed in responses, or embedded in tokens/progress.
// Question responses are never stored in the shared edge cache.

import { Problem, jsonResponse, problemResponse, withSecurity } from '../lib.js';
import { LIMITS } from './limits.js';
import { planQuestion } from './planner.js';
import { validate } from './validate.js';
import { calculate } from './calculate.js';
import { requireOpen } from './licence.js';
import {
  addSearchReason,
  buildEvidence,
  buildPlan,
  buildScope,
  buildThread,
  candidateClaim,
  candidateLicenceStatus,
  CANDIDATE_ID_RE,
  CANDIDATE_ID_MAX_CHARS,
  clone,
  isObj,
  newThreadId,
  normalizeCandidate,
  normalizeSearch,
  summarizeManifest,
  uniqueStrings,
} from './conversation.js';
import {
  createReplayToken,
  decodeReplayToken,
  replayAnswer,
} from './replay.js';

const QUESTION_KEYS = new Set(['question', 'context', 'source', 'stream']);
const CONTEXT_KEYS = new Set(['version', 'threadId', 'slots', 'selectedCandidateId', 'operation', 'source']);
const SLOT_KEYS = new Set([
  'operation', 'measure', 'geography', 'period', 'dimensions', 'population',
  'unit', 'rowMeaning', 'rank', 'filters',
]);
const OPERATIONS = new Set(['lookup', 'rank', 'total', 'discover']);
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const OUTCOME_VALUES = new Set([
  'answered', 'clarification', 'empty', 'partial', 'no-qualifying-rows',
  'source-unavailable', 'unsupported-by-available-data', 'ineligible-licence',
  'not-found-in-searchable-sources',
]);

function invalidQuery(detail, status = 400, code = 'invalid-query') {
  return new Problem(status, code, status === 413 ? 'Request too large' : 'Invalid query', detail);
}

function unknownField() {
  return new Problem(400, 'field-unknown', 'Unknown field', 'The request contains an unknown property.');
}

function codePointLength(value) {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function byteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function validateCandidateId(value, field) {
  if (typeof value !== 'string' || value.length > CANDIDATE_ID_MAX_CHARS || !CANDIDATE_ID_RE.test(value)) {
    throw invalidQuery(`The ${field} value is invalid.`);
  }
  if (value.includes('://')) throw invalidQuery(`The ${field} value must not be a URL.`);
  return value;
}

function validateSlotsShape(slots) {
  if (!isObj(slots)) throw invalidQuery('The context.slots value must be an object.');
  for (const key of Object.keys(slots)) {
    if (!SLOT_KEYS.has(key)) throw unknownField();
  }
  for (const key of ['measure', 'geography', 'dimensions', 'population', 'unit', 'rowMeaning']) {
    const value = slots[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 20 || !value.every((item) => typeof item === 'string' && item.length <= 200)) {
      throw invalidQuery(`The context.slots.${key} value is invalid.`);
    }
  }
  if (slots.operation !== undefined && !OPERATIONS.has(slots.operation)) {
    throw invalidQuery('The context.slots.operation value is invalid.');
  }
  if (slots.period !== undefined && slots.period !== null) {
    if (!isObj(slots.period)) throw invalidQuery('The context.slots.period value is invalid.');
    for (const key of Object.keys(slots.period)) {
      if (!['kind', 'year', 'month', 'day', 'referenceDate', 'from', 'to', 'startYear', 'endYear'].includes(key)) {
        throw unknownField();
      }
    }
  }
  if (slots.rank !== undefined && slots.rank !== null) {
    if (!isObj(slots.rank) || !Number.isInteger(Number(slots.rank.n))) {
      throw invalidQuery('The context.slots.rank value is invalid.');
    }
    for (const key of Object.keys(slots.rank)) {
      if (!['n', 'ensureTies'].includes(key)) throw unknownField();
    }
  }
  if (slots.filters !== undefined && !isObj(slots.filters)) {
    throw invalidQuery('The context.slots.filters value is invalid.');
  }
  return clone(slots);
}

function validateContext(raw) {
  if (raw == null) return null;
  if (!isObj(raw)) throw invalidQuery('The context value must be an object.');
  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw invalidQuery('The context value is not serializable.');
  }
  if (byteLength(serialized) > LIMITS.contextBytes) {
    throw invalidQuery(`The context exceeds ${LIMITS.contextBytes} bytes.`, 413, 'too-large');
  }
  for (const key of Object.keys(raw)) {
    if (!CONTEXT_KEYS.has(key)) throw unknownField();
  }
  if (raw.version !== undefined && raw.version !== 1) throw invalidQuery('The context.version value must be 1.');
  if (raw.threadId !== undefined) {
    if (typeof raw.threadId !== 'string' || raw.threadId.length > 128 || CONTROL_RE.test(raw.threadId)) {
      throw invalidQuery('The context.threadId value is invalid.');
    }
  }
  if (raw.selectedCandidateId !== undefined) validateCandidateId(raw.selectedCandidateId, 'context.selectedCandidateId');
  if (raw.operation !== undefined && !OPERATIONS.has(raw.operation)) {
    throw invalidQuery('The context.operation value is invalid.');
  }
  if (raw.source !== undefined) {
    if (!isObj(raw.source)) throw invalidQuery('The context.source value must be an object.');
    for (const key of Object.keys(raw.source)) {
      if (key !== 'candidateId') throw unknownField();
    }
    if (raw.source.candidateId !== undefined) {
      validateCandidateId(raw.source.candidateId, 'context.source.candidateId');
    }
  }
  const out = {
    version: 1,
    ...clone(raw),
  };
  if (raw.slots !== undefined) out.slots = validateSlotsShape(raw.slots);
  return out;
}

function validateSource(raw) {
  if (raw == null) return null;
  if (!isObj(raw)) throw invalidQuery('The source value must be an object.');
  for (const key of Object.keys(raw)) {
    if (key !== 'candidateId') throw unknownField();
  }
  if (raw.candidateId === undefined) return null;
  return { candidateId: validateCandidateId(raw.candidateId, 'source.candidateId') };
}

function parseQuestionBody(body) {
  for (const key of Object.keys(body)) {
    if (!QUESTION_KEYS.has(key)) throw unknownField();
  }
  if (typeof body.question !== 'string') {
    throw invalidQuery('The question value is required and must be a string.');
  }
  if (CONTROL_RE.test(body.question)) {
    throw invalidQuery('The question contains control characters.');
  }
  const length = codePointLength(body.question.trim());
  if (length < 1) throw invalidQuery('The question value must not be blank.');
  if (length > LIMITS.questionChars) {
    throw invalidQuery(`The question exceeds ${LIMITS.questionChars} characters.`, 413, 'too-large');
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw invalidQuery('The stream value must be a boolean.');
  }
  const context = validateContext(body.context);
  const source = validateSource(body.source);
  return {
    question: body.question,
    context,
    source,
    stream: body.stream === true,
  };
}

async function readJsonBody(request) {
  let buffer;
  try {
    buffer = request.body == null ? new ArrayBuffer(0) : await request.arrayBuffer();
  } catch {
    throw invalidQuery('The request body could not be read.');
  }
  if (buffer.byteLength > LIMITS.bodyBytes) {
    throw invalidQuery(`The request body exceeds ${LIMITS.bodyBytes} bytes.`, 413, 'too-large');
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw invalidQuery('The request body must be UTF-8.');
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalidQuery('The request body is not valid JSON.');
  }
  if (!isObj(body)) throw invalidQuery('The request body must be a JSON object.');
  return body;
}

async function loadRetrieve(options) {
  if (typeof options.retrieve === 'function') return options.retrieve;
  const mod = await import('./retrieve.js');
  if (typeof mod.retrieve !== 'function') {
    throw new Problem(500, 'internal-error', 'Internal error', 'The retrieval module is unavailable.');
  }
  return mod.retrieve;
}

async function loadResolveSource(options) {
  if (typeof options.resolveSource === 'function') return options.resolveSource;
  const mod = await import('./sources.js');
  if (typeof mod.resolveSource !== 'function') {
    throw new Problem(500, 'internal-error', 'Internal error', 'The source resolver module is unavailable.');
  }
  return mod.resolveSource;
}

function upstreamTimeoutMs(options) {
  for (const value of [options?.upstreamTimeoutMs, options?.upstreamMs]) {
    const n = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return LIMITS.upstreamMs;
}

function createUpstreamBudget(options, requestContext) {
  const timeoutMs = upstreamTimeoutMs(options);
  const controller = new AbortController();
  const parents = [];
  const seen = new Set();
  const addParent = (signal) => {
    if (!signal || typeof signal !== 'object' || seen.has(signal)) return;
    if (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function') return;
    seen.add(signal);
    parents.push(signal);
  };
  addParent(options?.signal);
  addParent(requestContext?.signal);
  addParent(requestContext?.requestSignal);
  let timedOut = false;
  const onParentAbort = () => {
    try { controller.abort(); } catch { /* ignore */ }
  };
  for (const signal of parents) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch { /* ignore */ }
  }, timeoutMs);
  const problem = () => timedOut
    ? new Problem(
        502,
        'upstream-unavailable',
        'Upstream unavailable',
        `The upstream retrieval exceeded the ${timeoutMs} ms total budget.`,
        { outcome: 'source-unavailable', reason: 'timeout' }
      )
    : new Problem(
        502,
        'upstream-unavailable',
        'Upstream unavailable',
        'The upstream retrieval was cancelled.',
        { outcome: 'source-unavailable', reason: 'aborted' }
      );
  return {
    timeoutMs,
    signal: controller.signal,
    get timedOut() { return timedOut; },
    problem,
    dispose() {
      clearTimeout(timer);
      for (const signal of parents) {
        signal.removeEventListener?.('abort', onParentAbort);
      }
    },
  };
}

function raceWithBudget(promise, budget) {
  if (!budget) return Promise.resolve(promise);
  if (budget.signal.aborted) return Promise.reject(budget.problem());
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(budget.problem());
    };
    budget.signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        budget.signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        budget.signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function isBudgetAbortError(error, budget) {
  return error instanceof Problem &&
    error.extra?.outcome === 'source-unavailable' &&
    (error.extra?.reason === 'timeout' || error.extra?.reason === 'aborted') &&
    budget?.signal?.aborted === true;
}

function requestedCandidateId(input, plan) {
  if (input.source && input.source.candidateId) return input.source.candidateId;
  if (isObj(input.context)) {
    if (typeof input.context.selectedCandidateId === 'string') return input.context.selectedCandidateId;
    if (isObj(input.context.source) && typeof input.context.source.candidateId === 'string') {
      return input.context.source.candidateId;
    }
  }
  const sourceChange = Array.isArray(plan?.changes)
    ? plan.changes.find((change) => change && change.type === 'source' && typeof change.to === 'string')
    : null;
  if (sourceChange && CANDIDATE_ID_RE.test(sourceChange.to) && !sourceChange.to.includes('://')) {
    return sourceChange.to;
  }
  return null;
}

function preflightLicence(candidate) {
  const status = candidateLicenceStatus(candidate);
  const claim = candidateClaim(candidate);
  if (isObj(claim) && typeof claim.status === 'string') {
    if (claim.status !== 'confirmed-open') {
      return {
        ok: false,
        status: claim.status,
        reason: claim.status === 'ineligible' ? 'licence-ineligible' : 'licence-unresolved',
      };
    }
    try {
      requireOpen(claim);
      return { ok: true, status: claim.status };
    } catch (error) {
      return {
        ok: false,
        status: claim.status,
        reason: claim.status === 'ineligible' ? 'licence-ineligible' : 'licence-unresolved',
        detail: error instanceof Problem ? error.detail : 'The distribution licence is not confirmed open.',
      };
    }
  }
  if (status !== 'confirmed-open') {
    return {
      ok: false,
      status,
      reason: status === 'ineligible' ? 'licence-ineligible' : 'licence-unresolved',
    };
  }
  return { ok: true, status };
}

function problemOutcome(error) {
  if (!(error instanceof Problem)) {
    return { outcome: 'source-unavailable', code: 'upstream-unavailable', detail: 'The source retrieval failed.' };
  }
  const extraOutcome = error.extra && OUTCOME_VALUES.has(error.extra.outcome) ? error.extra.outcome : null;
  if (extraOutcome) return { outcome: extraOutcome, code: error.code, detail: error.detail };
  if (error.code === 'ineligible-licence' || error.code === 'licence-denied') {
    return { outcome: 'ineligible-licence', code: error.code, detail: error.detail };
  }
  if (error.code === 'unsupported-resource' || error.code === 'identity-mismatch') {
    return { outcome: 'unsupported-by-available-data', code: error.code, detail: error.detail };
  }
  return { outcome: 'source-unavailable', code: error.code, detail: error.detail };
}

function sourceMeta(resolved, candidate) {
  if (isObj(resolved?.source)) {
    return {
      publisher: resolved.source.dataset?.publisher || resolved.source.publisher,
      dataset: resolved.source.dataset,
      distribution: resolved.source.distribution || candidate.distribution,
      record: candidate.record,
    };
  }
  if (candidate) {
    return {
      publisher: candidate.publisher,
      record: candidate.record,
      distribution: candidate.distribution,
      dataset: candidate.record,
    };
  }
  return {};
}

function searchSourcesSummary(retrieved) {
  const gaps = [];
  if (Array.isArray(retrieved?.sources)) {
    for (const source of retrieved.sources) {
      if (!isObj(source)) continue;
      gaps.push(`${source.source || source.name || 'source'}: ${source.status || (source.searchedLive ? 'live' : 'indexed')}`);
    }
  }
  return gaps;
}

function nonAnswerLimitations(outcome, { candidate, params, reasons, attemptLimitations }) {
  const title = candidate?.title || candidate?.label || 'the candidate resource';
  const codes = uniqueStrings(reasons || []);
  const base = [];
  if (outcome === 'ineligible-licence') {
    base.push('Publisher metadata has general terms and no confirmed open licence; rows were not fetched; no substitute region was used.');
    if (candidate?.licenceStatus) base.push(`Licence status: ${candidate.licenceStatus}.`);
  } else if (outcome === 'source-unavailable') {
    base.push(`The source could not be read fresh (${codes.join(', ') || params?.code || 'upstream-unavailable'}); no figures were produced.`);
    base.push(`Resource tried: ${title}.`);
  } else if (outcome === 'unsupported-by-available-data') {
    base.push('Available metadata or table structure cannot support the requested complete operation; no figures were produced.');
    if (codes.length) base.push(`Reasons: ${codes.join(', ')}.`);
    base.push(`Resource tried: ${title}.`);
  } else if (outcome === 'partial') {
    base.push('Known incomplete coverage or parser data loss prevented a complete ranking or total; no figure is shown.');
    if (codes.length) base.push(`Reasons: ${codes.join(', ')}.`);
  } else if (outcome === 'empty') {
    base.push(`The reachable table has no data rows; resource tried: ${title}.`);
  } else if (outcome === 'no-qualifying-rows') {
    base.push(`The readable table has rows but the stated filters excluded all of them; resource searched: ${title}.`);
  } else if (outcome === 'not-found-in-searchable-sources') {
    const searched = params?.searched || [];
    base.push(`No candidate was found in the indexed or live searchable sources; sources searched: ${searched.join(', ') || 'indexed sources'}.`);
  }
  return uniqueStrings([...base, ...(attemptLimitations || [])]);
}

async function runQuestionPipeline({ input, requestContext, options, stage, requestId }) {
  const { env, ctx, origin, tools } = requestContext;
  const emitStage = typeof stage === 'function' ? stage : () => {};
  const plan = planQuestion(input.question, input.context);
  const basePlan = buildPlan(plan);
  const threadId = input.context?.threadId || newThreadId();

  if (plan.clarification) {
    const thread = buildThread({
      context: input.context,
      plan,
      outcome: 'clarification',
      selectedCandidateId: null,
      fallbackThreadId: threadId,
    });
    return {
      outcome: 'clarification',
      plan: basePlan,
      scope: buildScope(plan, null),
      answer: null,
      evidence: [],
      search: { indexed: false, searchedLive: false, liveOutcome: null, candidates: [] },
      limitations: ['A clarification is required before retrieval; no rows were fetched.'],
      thread,
      replay: null,
    };
  }

  const budget = createUpstreamBudget(options, requestContext);
  try {
  let selectedId = requestedCandidateId(input, plan);
  const explicitSourceSelection = Boolean(
    (input.source && input.source.candidateId) ||
    (Array.isArray(plan?.changes) && plan.changes.some((change) => change && change.type === 'source' && typeof change.to === 'string'))
  );
  const retrieve = await loadRetrieve(options);
  const retrievalOptions = {
    ...(selectedId ? { candidateId: selectedId } : {}),
    ...(plan.operation === 'discover' ? { question: input.question } : {}),
    env,
    ctx,
    origin,
    signal: budget.signal,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.resolve ? { resolve: options.resolve } : {}),
  };

  emitStage('search');
  let retrieved;
  try {
    retrieved = await raceWithBudget(retrieve(plan, tools, retrievalOptions), budget);
  } catch (error) {
    if (isBudgetAbortError(error, budget)) {
      const thread = buildThread({
        context: input.context,
        plan,
        outcome: 'source-unavailable',
        selectedCandidateId: selectedId,
        fallbackThreadId: threadId,
      });
      return {
        outcome: 'source-unavailable',
        plan: basePlan,
        scope: buildScope(plan, null),
        answer: null,
        evidence: [],
        search: normalizeSearch({}, []),
        limitations: nonAnswerLimitations('source-unavailable', {
          params: { code: error.extra?.reason || 'timeout' },
          attemptLimitations: [error.detail],
        }),
        thread,
        replay: null,
      };
    }
    throw error;
  }
  const retrievedObj = isObj(retrieved) ? retrieved : {};
  const rawCandidates = Array.isArray(retrievedObj.candidates) ? retrievedObj.candidates : [];
  let candidates = rawCandidates.map((candidate, index) => normalizeCandidate(candidate, index));

  if (selectedId) {
    const matchIndex = candidates.findIndex((candidate) => candidate.candidateId === selectedId);
    if (matchIndex < 0) {
      if (explicitSourceSelection) {
        throw invalidQuery('The selected source candidate is not available for this question.');
      }
      // A thread carries the previously selected source. When a follow-up
      // changes scope so that source no longer applies, re-rank the retrieved
      // candidates instead of rejecting the follow-up.
      selectedId = null;
    } else {
      const selected = candidates[matchIndex];
      candidates = [selected, ...candidates.filter((candidate, index) => index !== matchIndex)];
    }
  }

  if (!candidates.length) {
    const thread = buildThread({
      context: input.context,
      plan,
      outcome: 'not-found-in-searchable-sources',
      selectedCandidateId: selectedId,
      fallbackThreadId: threadId,
    });
    const search = normalizeSearch(retrievedObj, candidates);
    const searched = searchSourcesSummary(retrievedObj);
    return {
      outcome: 'not-found-in-searchable-sources',
      plan: basePlan,
      scope: buildScope(plan, null),
      answer: null,
      evidence: [],
      search,
      limitations: nonAnswerLimitations('not-found-in-searchable-sources', {
        params: { searched },
      }),
      thread,
      replay: null,
    };
  }

  if (plan.operation === 'discover') {
    const thread = buildThread({
      context: input.context,
      plan,
      outcome: 'unsupported-by-available-data',
      selectedCandidateId: selectedId,
      fallbackThreadId: threadId,
    });
    return {
      outcome: 'unsupported-by-available-data',
      plan: basePlan,
      scope: buildScope(plan, null),
      answer: null,
      evidence: [],
      search: normalizeSearch(retrievedObj, candidates),
      limitations: ['Discovery-only metadata matches do not produce figures; inspect the candidate sources for coverage.'],
      thread,
      replay: null,
    };
  }

  const resolveSource = await loadResolveSource(options);
  const attempts = [];
  const maxAttempts = Math.max(1, Number(LIMITS.attempts) || 1);
  let eligibleAttempts = 0;
  let nextCandidateIndex = 0;
  let attemptCapReached = false;
  let budgetStopped = false;

  for (; nextCandidateIndex < candidates.length; nextCandidateIndex += 1) {
    if (eligibleAttempts >= maxAttempts) {
      attemptCapReached = true;
      break;
    }
    if (budget.signal.aborted) {
      budgetStopped = true;
      break;
    }
    const candidate = candidates[nextCandidateIndex];
    const preflight = preflightLicence(candidate);
    if (!preflight.ok) {
      if (!candidate.searchStatus) candidate.searchStatus = {};
      candidate.searchStatus.queryable = false;
      if (typeof candidate.searchStatus.reachable !== 'boolean') candidate.searchStatus.reachable = null;
      addSearchReason(candidate, preflight.reason);
      attempts.push({
        outcome: 'ineligible-licence',
        candidate,
        reasons: [preflight.reason],
        limitations: preflight.detail ? [preflight.detail] : [],
      });
      continue;
    }

    eligibleAttempts += 1;
    emitStage('retrieve');
    let resolved;
    try {
      resolved = await raceWithBudget(resolveSource(plan, candidate, {
        env,
        ctx,
        origin,
        signal: budget.signal,
        replay: false,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.resolve ? { resolve: options.resolve } : {}),
      }), budget);
    } catch (error) {
      const mapped = problemOutcome(error);
      const isLicence = mapped.outcome === 'ineligible-licence';
      if (!candidate.searchStatus) candidate.searchStatus = {};
      candidate.searchStatus.queryable = false;
      candidate.searchStatus.reachable = isLicence ? null : false;
      addSearchReason(
        candidate,
        isLicence
          ? (candidateLicenceStatus(candidate) === 'ineligible' ? 'licence-ineligible' : 'licence-unresolved')
          : (isBudgetAbortError(error, budget) ? (error.extra?.reason || 'timeout') : mapped.code)
      );
      attempts.push({
        outcome: mapped.outcome,
        candidate,
        reasons: [isBudgetAbortError(error, budget) ? (error.extra?.reason || 'timeout') : mapped.code],
        limitations: mapped.detail ? [mapped.detail] : [],
      });
      if (isBudgetAbortError(error, budget)) budgetStopped = true;
      continue;
    }

    if (!isObj(resolved) || !isObj(resolved.table) || !isObj(resolved.source)) {
      if (!candidate.searchStatus) candidate.searchStatus = {};
      candidate.searchStatus.queryable = false;
      candidate.searchStatus.reachable = false;
      addSearchReason(candidate, 'upstream-unavailable');
      attempts.push({
        outcome: 'source-unavailable',
        candidate,
        reasons: ['upstream-unavailable'],
        limitations: ['The resolver returned no readable table.'],
      });
      continue;
    }

    const { table, source } = resolved;
    emitStage('validate');
    const validation = validate(plan, table, source);
    candidate.searchStatus.reachable = true;
    candidate.searchStatus.queryable = validation && validation.queryable === true;
    for (const reason of validation?.reasons || []) addSearchReason(candidate, reason);
    if (!validation || validation.ok !== true) {
      const outcome = validation?.outcome || 'unsupported-by-available-data';
      attempts.push({
        outcome,
        candidate,
        resolved,
        validation,
        reasons: validation?.reasons || [],
        limitations: [],
      });
      continue;
    }

    emitStage('calculate');
    const calculation = calculate(plan, validation);
    if (calculation && calculation.ok === true && calculation.outcome === 'answered' && calculation.answer) {
      const evidenceItem = buildEvidence({
        plan,
        candidate,
        table,
        source,
        validation,
        calculation,
        searchStatus: candidate.searchStatus,
      });
      let token;
      try {
        token = createReplayToken({
          plan,
          candidate,
          source,
          validation,
          calculation,
          answer: calculation.answer,
          retrievedAt: evidenceItem.retrievedAt,
        });
      } catch (error) {
        if (error instanceof Problem) throw error;
        throw new Problem(500, 'internal-error', 'Internal error', 'The replay token could not be created.');
      }
      const reproducibleQuery =
        calculation.reproducibleQuery ||
        calculation.calculation?.reproducibleQuery ||
        evidenceItem.reproducibleQuery ||
        null;
      const thread = buildThread({
        context: input.context,
        plan,
        outcome: 'answered',
        selectedCandidateId: candidate.candidateId,
        fallbackThreadId: threadId,
      });
      const limitations = uniqueStrings([
        ...(Array.isArray(calculation.limitations) ? calculation.limitations : []),
        ...(Array.isArray(validation.validated?.limitations) ? validation.validated.limitations : []),
        ...(Array.isArray(evidenceItem.limitations) ? evidenceItem.limitations : []),
      ]);
      return {
        outcome: 'answered',
        plan: basePlan,
        scope: buildScope(plan, sourceMeta(resolved, candidate)),
        answer: calculation.answer,
        evidence: [evidenceItem],
        search: normalizeSearch(retrievedObj, candidates),
        limitations,
        thread,
        replay: {
          token,
          query: reproducibleQuery,
        },
      };
    }

    const outcome = calculation?.outcome || 'unsupported-by-available-data';
    attempts.push({
      outcome,
      candidate,
      resolved,
      validation,
      calculation,
      reasons: calculation?.reasons || [],
      limitations: calculation?.limitations || [],
    });
  }

  const unattemptedEligible = candidates.slice(nextCandidateIndex).filter((candidate) => {
    try {
      return preflightLicence(candidate).ok;
    } catch {
      return false;
    }
  }).length;
  const chosen =
    attempts.find((attempt) => attempt.outcome !== 'ineligible-licence') ||
    attempts[0] ||
    { outcome: 'not-found-in-searchable-sources', candidate: candidates[0], reasons: [], limitations: [] };
  const outcome = OUTCOME_VALUES.has(chosen.outcome) ? chosen.outcome : 'unsupported-by-available-data';
  const thread = buildThread({
    context: input.context,
    plan,
    outcome,
    selectedCandidateId: chosen.candidate?.candidateId || selectedId,
    fallbackThreadId: threadId,
  });
  const attemptLimitations = [...(Array.isArray(chosen.limitations) ? chosen.limitations : [])];
  if (attemptCapReached && unattemptedEligible > 0) {
    attemptLimitations.push(
      `At most ${maxAttempts} eligible row-read attempts are allowed; ${unattemptedEligible} additional eligible candidate(s) were not attempted.`
    );
  }
  if (budgetStopped && unattemptedEligible > 0) {
    attemptLimitations.push(
      `The ${budget.timeoutMs} ms upstream budget ended before ${unattemptedEligible} additional eligible candidate(s) could be attempted.`
    );
  }
  return {
    outcome,
    plan: basePlan,
    scope: buildScope(plan, sourceMeta(chosen.resolved, chosen.candidate)),
    answer: null,
    evidence: [],
    search: normalizeSearch(retrievedObj, candidates),
    limitations: nonAnswerLimitations(outcome, {
      candidate: chosen.candidate,
      reasons: chosen.reasons,
      attemptLimitations,
    }),
    thread,
    replay: null,
  };
  } finally {
    budget.dispose();
  }
}

function problemFor(origin, error, allow = null) {
  const problem = error instanceof Problem
    ? error
    : new Problem(500, 'internal-error', 'Internal error', 'The question request failed.');
  const response = problemResponse(origin, problem);
  if (problem.status === 405 && allow) response.headers.set('allow', allow);
  return withSecurity(response);
}

function streamHeaders() {
  return {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
  };
}

function streamQuestionResponse({ input, requestContext, options, origin }) {
  const encoder = new TextEncoder();
  const heartbeatMs = Number.isFinite(Number(options.heartbeatMs)) && Number(options.heartbeatMs) > 0
    ? Number(options.heartbeatMs)
    : 2000;
  const pollMs = Math.max(10, Math.min(250, Math.floor(heartbeatMs / 4)));
  const requestStarted = Date.now();

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let currentStage = null;
      let lastEmit = requestStarted;
      let timer = null;
      const send = (event) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };
      const stopTimer = () => {
        if (timer != null) {
          clearInterval(timer);
          timer = null;
        }
      };
      timer = setInterval(() => {
        if (closed || !currentStage) return;
        const now = Date.now();
        if (now - requestStarted >= heartbeatMs && now - lastEmit >= heartbeatMs) {
          lastEmit = now;
          send({ event: 'stage', stage: currentStage, elapsedMs: now - requestStarted });
        }
      }, pollMs);
      const stage = (name) => {
        const now = Date.now();
        currentStage = name;
        lastEmit = now;
        send({ event: 'stage', stage: name, elapsedMs: now - requestStarted });
      };
      (async () => {
        try {
          const envelope = await runQuestionPipeline({
            input,
            requestContext,
            options,
            stage,
            requestId: null,
          });
          stopTimer();
          currentStage = null;
          send({ event: 'result', body: envelope });
        } catch (error) {
          stopTimer();
          currentStage = null;
          const problem = error instanceof Problem
            ? error
            : new Problem(500, 'internal-error', 'Internal error', 'The question request failed.');
          send({
            event: 'problem',
            status: problem.status,
            title: problem.title,
            detail: problem.detail,
            code: problem.code,
            type: `${origin}/errors/${problem.code}`,
          });
        } finally {
          stopTimer();
          closed = true;
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      })();
    },
    cancel() {
      /* the underlying work completes and discards results */
    },
  });

  return withSecurity(new Response(stream, { status: 200, headers: streamHeaders() }));
}

async function loadManifest(requestContext, options) {
  if (isObj(options.indexManifest)) return options.indexManifest;
  if (isObj(options.manifest)) return options.manifest;
  const { env, origin } = requestContext;
  if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
    let response;
    try {
      response = await env.ASSETS.fetch(new Request(`${origin}/index/v1/manifest.json`, { method: 'GET' }));
    } catch {
      throw new Problem(503, 'upstream-unavailable', 'Manifest unavailable', 'The public index manifest could not be read.');
    }
    if (!response || !response.ok) {
      throw new Problem(503, 'upstream-unavailable', 'Manifest unavailable', 'The public index manifest is unavailable.');
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new Problem(503, 'upstream-unavailable', 'Manifest unavailable', 'The public index manifest is not valid JSON.');
    }
    if (!isObj(body)) {
      throw new Problem(503, 'upstream-unavailable', 'Manifest unavailable', 'The public index manifest is malformed.');
    }
    return body;
  }
  throw new Problem(503, 'upstream-unavailable', 'Manifest unavailable', 'The public index manifest is not configured.');
}

/**
 * Handle /dcp/questions, /dcp/questions/manifest, and
 * /dcp/questions/replay/{token}. Returns null for any other path so the
 * caller's router can continue.
 */
export async function handleQuestions(request, context = {}) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return problemFor('https://dcp.invalid', new Problem(400, 'invalid-query', 'Invalid query', 'The request URL is invalid.'));
  }
  const origin = context.origin || url.origin;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const requestContext = {
    env: context.env,
    ctx: context.ctx,
    origin,
    tools: context.tools,
    signal: request.signal,
  };
  const options = {
    ...context,
    env: context.env,
    ctx: context.ctx,
    origin,
    tools: context.tools,
    signal: context.signal || request.signal,
  };

  try {
    if (path === '/dcp/questions') {
      if (request.method !== 'POST') {
        throw new Problem(405, 'invalid-query', 'Use POST', 'POST a JSON body to /dcp/questions.');
      }
      if (url.search.length > 0) {
        throw new Problem(400, 'invalid-query', 'Query string not allowed', 'Send question text only in the JSON body.');
      }
      const contentType = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        throw new Problem(400, 'invalid-query', 'Invalid content type', 'Send application/json.');
      }
      const body = await readJsonBody(request);
      const input = parseQuestionBody(body);
      const accept = (request.headers.get('accept') || '').toLowerCase();
      const wantsStream = input.stream || accept.includes('application/x-ndjson');
      if (wantsStream) {
        return streamQuestionResponse({ input, requestContext, options, origin });
      }
      const envelope = await runQuestionPipeline({
        input,
        requestContext,
        options,
        stage: () => {},
        requestId: null,
      });
      return withSecurity(jsonResponse(envelope, { origin }));
    }

    if (path === '/dcp/questions/manifest') {
      if (request.method !== 'GET') {
        throw new Problem(405, 'invalid-query', 'Use GET', 'GET /dcp/questions/manifest.');
      }
      if (url.search.length > 0) {
        throw new Problem(400, 'invalid-query', 'Query string not allowed', 'The manifest route accepts no query parameters.');
      }
      const manifest = await loadManifest(requestContext, options);
      const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
      const summary = summarizeManifest(manifest, nowMs);
      return withSecurity(jsonResponse(summary, { origin }));
    }

    if (path.startsWith('/dcp/questions/replay/')) {
      if (request.method !== 'GET') {
        throw new Problem(405, 'invalid-query', 'Use GET', 'GET /dcp/questions/replay/{token}.');
      }
      if (url.search.length > 0) {
        throw new Problem(400, 'invalid-query', 'Query string not allowed', 'The replay route accepts no query parameters.');
      }
      const rawToken = path.slice('/dcp/questions/replay/'.length);
      if (!rawToken || rawToken.includes('/')) {
        throw new Problem(400, 'invalid-query', 'Invalid replay token', 'The replay token is missing or malformed.');
      }
      let token;
      try {
        token = decodeURIComponent(rawToken);
      } catch {
        throw new Problem(400, 'invalid-query', 'Invalid replay token', 'The replay token is not valid encoding.');
      }
      const decoded = decodeReplayToken(token, { origins: options.origins });
      const resolveSource = await loadResolveSource(options);
      const replayFn = typeof options.replayAnswer === 'function' ? options.replayAnswer : replayAnswer;
      const budget = createUpstreamBudget(options, requestContext);
      try {
        let result;
        try {
          result = await raceWithBudget(replayFn(token, {
            resolveSource,
            validate,
            calculate,
            env: requestContext.env,
            ctx: requestContext.ctx,
            origin: requestContext.origin,
            signal: budget.signal,
            fetchImpl: options.fetchImpl,
            resolve: options.resolve,
            origins: options.origins,
            now: options.now,
          }), budget);
        } catch (error) {
          if (!isBudgetAbortError(error, budget)) throw error;
          const nowIso = typeof options.now === 'function' ? options.now() : new Date().toISOString();
          result = {
            replayStatus: 'unavailable',
            originalRetrievedAt: decoded?.originalRetrievedAt ?? null,
            replayedAt: nowIso,
            differences: [{
              type: 'unavailable',
              code: 'upstream-unavailable',
              detail: error.detail,
            }],
            answer: null,
            evidence: [],
            outcome: 'source-unavailable',
            cacheStatus: 'miss',
            limitations: [
              `Fresh replay retrieval did not complete within the ${budget.timeoutMs} ms upstream budget; original retrieval time is preserved.`,
            ],
          };
        }
        return withSecurity(jsonResponse(result, { origin }));
      } finally {
        budget.dispose();
      }
    }
  } catch (error) {
    if (error instanceof Problem && error.status === 405) {
      const allow = path === '/dcp/questions' ? 'POST' : 'GET';
      return problemFor(origin, error, allow);
    }
    return problemFor(origin, error);
  }
  return null;
}

export default { handleQuestions };
