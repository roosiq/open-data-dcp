#!/usr/bin/env node
// Local real-browser acceptance checks for the Open Data DCP question flow,
// metadata node tools, and legacy catalog explorer.
//
// Invocation:
//   node scripts/browser-check.mjs --check
//   BASE_URL=http://127.0.0.1:8787 node scripts/browser-check.mjs
//
// Scope: browser UI/network acceptance only. Never starts a dev server, never
// installs packages, never probes production, and never mocks/fakes a response
// in the 22 live cases. Two clearly labeled deterministic UI fixture cases
// (fixture-ui-*) are reported separately from live cases; they use Playwright
// route fulfillment only inside dedicated fixture pages to exercise rendering
// and pagination with fixed data, and are not live acceptance evidence.
// Integration cases and timing are reported as blocked until actually run
// against a live local Worker. Outputs/screenshots go only to
// $TMPDIR/dcp-g2/.
//
// Exit codes (full mode): 0 all passed, 1 failures, 2 blocked/no failures,
// 3 fatal setup error. --check exits 0 when non-network discovery passes.

import { createRequire } from 'node:module';
import { promises as fs, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { validate } from '../src/questions/validate.js';
import { calculate } from '../src/questions/calculate.js';

const require = createRequire(import.meta.url);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const TMP_ROOT = process.env.TMPDIR || os.tmpdir();
const OUT_DIR = path.join(TMP_ROOT, 'dcp-g2');
const SHOT_DIR = path.join(OUT_DIR, 'screenshots');
const BASE_URL = normalizeBaseUrl(process.env.BASE_URL || 'http://127.0.0.1:8787');
const BASE_ORIGIN = new URL(BASE_URL).origin;
const QUESTION_TIMEOUT_MS = Number(process.env.QUESTION_TIMEOUT_MS || 75000);
const DEFAULT_TIMEOUT_MS = Number(process.env.DEFAULT_TIMEOUT_MS || 15000);
const OVERLAY_WAIT_MS = Number(process.env.DCP_OVERLAY_WAIT_MS || 0);
const PLAYWRIGHT_FALLBACK = process.env.PLAYWRIGHT_FALLBACK || '';
const CHROME_CANDIDATES = [process.env.CHROME_PATH, '/usr/sbin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
const ARGS = new Set(process.argv.slice(2));
const MODE_CHECK = ARGS.has('--check') || ARGS.has('--discover');
const HEADED = ARGS.has('--headed') || process.env.HEADED === '1';

const QUESTIONS = {
  ns2024: "What were the five most popular girls' names in Nova Scotia in 2024?",
  ns2025Follow: 'And in 2025?',
  ns2024Follow: 'And in 2024?',
  usFollow: 'What about the whole US?',
  germany: 'What was the population of Germany on 1 January 2023?',
  canada: "What was Canada's population in 2023?",
  california: "What were the five most popular girls' names in California in 2023?",
  nodeGermany: 'population Germany',
  nodeNs: 'Nova Scotia baby names',
};

const CASE_DEFS = [
  { id: 'bootstrap-ui-assets', title: 'Fresh desktop UI, initial assets/transfer, clean console/network' },
  { id: 'answer-ns-2024', title: 'Nova Scotia 2024 answer, ties, evidence, calculation, copyable query' },
  { id: 'followup-ns-2025', title: 'Follow-up "And in 2025?" includes tied cutoff names' },
  { id: 'followup-ns-2024', title: 'Follow-up "And in 2024?" changes period only; 2024 answer' },
  { id: 'followup-whole-us', title: 'Follow-up "What about the whole US?" national scope or explicit non-answer' },
  { id: 'germany-2023', title: 'Germany population 1 January 2023 sourced answer' },
  { id: 'canada-2023', title: 'Canada 2023 population answer or clarification' },
  { id: 'california-refusal', title: 'California unresolved-licence refusal with no figures' },
  { id: 'refusal-followup-2024', title: 'California follow-up carries geography forward' },
  { id: 'replay-answer', title: 'Replay answer fresh with original retrieval time visible' },
  { id: 'change-source', title: 'Change source re-evaluates same question/slots without restart' },
  { id: 'privacy-no-leak', title: 'Question/search text only in POST bodies; no URL/storage/progress leak' },
  { id: 'discovery-search', title: 'Node search: compact ranked hits, why, snapshot, POST only, no rows' },
  { id: 'discovery-detail-mappings', title: 'Node detail: seven mappings, bindings, claim status, provenance, no rows' },
  { id: 'discovery-cursor-pagination', title: 'Node detail lossless cursor pagination through all direct relationships' },
  { id: 'discovery-snapshot-expired', title: 'Expired snapshot/overlay shows snapshot-expired and rerun action' },
  { id: 'keyboard-desktop', title: 'Keyboard-only ask/answer/follow-up/evidence/change-source at 1280px' },
  { id: 'keyboard-mobile-320', title: 'Keyboard-only ask/answer/follow-up/evidence/change-source at 320px' },
  { id: 'overflow-mobile-390', title: '390px mobile overflow, table containment, contrast, discovery layout' },
  { id: 'legacy-explorer-reload', title: 'Legacy explorer search/query/SQL/JSON/open and hash deep-link reload' },
  { id: 'network-error-retry', title: 'Real offline network error recovery with Try again and aria-live' },
  { id: 'timing-budgets', title: 'Measured transfer, feedback, API p95, end-to-end, stage progress budgets' },
];

// Clearly labeled deterministic UI fixtures. These are NOT live acceptance
// cases: each uses Playwright route fulfillment in its own browser context so
// the real UI renders fixed data identically on every run. They are reported
// under report.fixtureCases and never share assertions or state with the
// 22 live cases above.
const FIXTURE_CASE_DEFS = [
  {
    id: 'fixture-ui-answer-320-rows',
    fixture: true,
    title: 'UI FIXTURE (deterministic, route-intercepted, not live data): 320 cutoff-tied rows across all next/prev pages with last row and no clipping',
  },
  {
    id: 'fixture-ui-source-facts-coverage',
    fixture: true,
    title: 'UI FIXTURE (deterministic, route-intercepted, not live data): separate Indexed/searched-live/reachable/queryable facts, duplicate notes, stale/failed coverage in #node-sources and #coverage-block',
  },
];

class CaseFailure extends Error {}
class BlockedError extends Error {}

function normalizeBaseUrl(raw) {
  return String(raw || '').replace(/\/+$/, '');
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function ensureOutDirs() {
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(SHOT_DIR, { recursive: true });
}

function nowIso() {
  return new Date().toISOString();
}

function safePathname(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_PATH, 'playwright', PLAYWRIGHT_FALLBACK].filter(Boolean);
  const errors = [];
  for (const candidate of candidates) {
    try {
      const mod = require(candidate);
      if (mod && mod.chromium) return { mod, source: candidate };
    } catch (e) {
      errors.push(`${candidate}: ${e.message}`);
    }
  }
  throw new Error(`Could not load Playwright via createRequire. Tried: ${errors.join(' | ')}`);
}

async function launchBrowser(pw) {
  const errors = [];
  const shared = { headless: !HEADED, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  for (const exe of CHROME_CANDIDATES) {
    if (!existsSync(exe)) continue;
    try {
      const browser = await pw.chromium.launch({ ...shared, executablePath: exe });
      return { browser, launchInfo: { executablePath: exe, mode: 'system-chrome' } };
    } catch (e) {
      errors.push(`${exe}: ${e.message}`);
    }
  }
  try {
    const browser = await pw.chromium.launch(shared);
    return { browser, launchInfo: { executablePath: null, mode: 'playwright-chromium' } };
  } catch (e) {
    errors.push(`playwright-chromium: ${e.message}`);
    throw new Error(`Could not launch Chromium. Tried: ${errors.join(' | ')}`);
  }
}

function makeCaseContext(id) {
  const checks = [];
  const notes = [];
  const measurements = {};
  const failures = [];
  return {
    id,
    checks,
    notes,
    measurements,
    screenshot: null,
    assert(cond, msg, detail) {
      const ok = Boolean(cond);
      checks.push({ ok, msg, ...(detail !== undefined ? { detail } : {}) });
      if (!ok) failures.push(`${msg}${detail !== undefined ? ` — ${detail}` : ''}`);
      return ok;
    },
    note(msg) {
      notes.push(msg);
    },
    blocked(reason) {
      const e = new BlockedError(reason);
      e.checks = checks;
      throw e;
    },
    done() {
      if (failures.length) {
        const e = new CaseFailure(failures.join('; '));
        e.checks = checks;
        throw e;
      }
      return { status: 'pass', checks, notes, measurements };
    },
  };
}

async function saveScreenshot(page, name) {
  await fs.mkdir(SHOT_DIR, { recursive: true });
  const file = path.join(SHOT_DIR, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}

async function shot(ctx, page, name) {
  try {
    ctx.screenshot = await saveScreenshot(page, name);
    return ctx.screenshot;
  } catch (e) {
    ctx.note(`Screenshot failed: ${e.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Network / console recorder (read-only observation of the real browser)
// ---------------------------------------------------------------------------

function attachRecorder(page, baseUrl) {
  const origin = new URL(baseUrl).origin;
  const rec = {
    consoleErrors: [],
    pageErrors: [],
    requestFailures: [],
    badResponses: [],
    thirdParty: [],
    requests: [],
    responses: [],
    durations: [],
    pendingBodies: [],
  };
  const starts = new WeakMap();

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      rec.consoleErrors.push({ text: msg.text(), location: msg.location() });
    }
  });
  page.on('pageerror', (err) => {
    rec.pageErrors.push(String((err && err.stack) || err));
  });
  page.on('request', (req) => {
    const url = req.url();
    let parsed = null;
    try {
      parsed = new URL(url);
    } catch {
      /* ignore */
    }
    if (parsed && /^https?:$/.test(parsed.protocol) && parsed.origin !== origin) {
      rec.thirdParty.push(url);
    }
    let postData = null;
    try {
      postData = req.postData();
    } catch {
      /* ignore */
    }
    starts.set(req, Date.now());
    rec.requests.push({
      method: req.method(),
      url,
      path: safePathname(url),
      resourceType: req.resourceType(),
      postData,
      parsedPostData: (() => {
        if (!postData) return null;
        try {
          return JSON.parse(postData);
        } catch {
          return null;
        }
      })(),
    });
  });
  page.on('response', (res) => {
    const req = res.request();
    const status = res.status();
    const url = res.url();
    const pathName = safePathname(url);
    const durationMs = starts.has(req) ? Date.now() - starts.get(req) : null;
    rec.responses.push({ method: req.method(), url, path: pathName, status, durationMs });
    if (status >= 400) {
      rec.badResponses.push({
        method: req.method(),
        url,
        path: pathName,
        status,
        contentType: res.headers()['content-type'] || '',
      });
    }
    if (durationMs != null) {
      rec.durations.push({ method: req.method(), url, path: pathName, status, durationMs });
    }
  });
  page.on('requestfailed', (req) => {
    rec.requestFailures.push({
      method: req.method(),
      url: req.url(),
      path: safePathname(req.url()),
      failure: (req.failure() && req.failure().errorText) || 'failed',
      resourceType: req.resourceType(),
    });
  });

  rec.mark = () => ({
    consoleErrors: rec.consoleErrors.length,
    pageErrors: rec.pageErrors.length,
    requestFailures: rec.requestFailures.length,
    badResponses: rec.badResponses.length,
    thirdParty: rec.thirdParty.length,
    requests: rec.requests.length,
    responses: rec.responses.length,
  });
  rec.since = (mark) => ({
    consoleErrors: rec.consoleErrors.slice(mark.consoleErrors),
    pageErrors: rec.pageErrors.slice(mark.pageErrors),
    requestFailures: rec.requestFailures.slice(mark.requestFailures),
    badResponses: rec.badResponses.slice(mark.badResponses),
    thirdParty: rec.thirdParty.slice(mark.thirdParty),
    requests: rec.requests.slice(mark.requests),
    responses: rec.responses.slice(mark.responses),
  });
  return rec;
}

function checkCleanNetwork(ctx, rec, mark, opts = {}) {
  const s = rec.since(mark);
  const allowOffline = opts.allowOffline === true;
  const allowStatuses = new Set(opts.allowStatuses || []);
  const allowPaths = new Set(opts.allowFailPaths || []);
  const isExpectedOffline = (x) => allowOffline && /ERR_INTERNET_DISCONNECTED/i.test(String(x || ''));
  const noisyConsole = s.consoleErrors.filter((e) => {
    if (allowOffline && (/ERR_INTERNET_DISCONNECTED|Failed to load resource/i.test(e.text) || /ERR_INTERNET_DISCONNECTED/.test(JSON.stringify(e.location || {})))) return false;
    if (/Failed to load resource/i.test(e.text) && [...allowStatuses].some((st) => e.text.includes(String(st)))) return false;
    return true;
  });
  const failures = s.requestFailures.filter((f) => !isExpectedOffline(f.failure) && !allowPaths.has(f.path));
  const bad = s.badResponses.filter((r) => !allowStatuses.has(r.status) && !(allowOffline && r.status === 0));
  ctx.assert(noisyConsole.length === 0, 'no console errors', noisyConsole.map((e) => e.text).join(' | '));
  ctx.assert(s.pageErrors.length === 0, 'no unhandled page errors', s.pageErrors.join(' | '));
  ctx.assert(failures.length === 0, 'no unexpected failed requests', failures.map((f) => `${f.method} ${f.path} ${f.failure}`).join(' | '));
  ctx.assert(bad.length === 0, 'no unexpected HTTP errors', bad.map((b) => `${b.status} ${b.method} ${b.path}`).join(' | '));
  ctx.assert(s.thirdParty.length === 0, 'no third-party requests', s.thirdParty.join(' | '));
  return s;
}

// ---------------------------------------------------------------------------
// DOM / interaction helpers
// ---------------------------------------------------------------------------

async function getTurnSnapshot(page, index = -1) {
  return page.evaluate((idx) => {
    const turns = Array.from(document.querySelectorAll('#thread .turn'));
    const el = idx < 0 ? turns[turns.length - 1] : turns[idx];
    if (!el) return null;
    const text = (node) => (node && node.textContent ? node.textContent.replace(/\s+/g, ' ').trim() : '');
    const scope = {};
    for (const div of el.querySelectorAll('.scope-grid > div')) {
      const dt = text(div.querySelector('dt'));
      const dd = text(div.querySelector('dd'));
      if (dt) scope[dt] = dd;
    }
    const headers = Array.from(el.querySelectorAll('.answer-section table thead th')).map((th) => text(th.childNodes[0] || th));
    const rows = Array.from(el.querySelectorAll('.answer-section table tbody tr')).map((tr) => Array.from(tr.cells).map((td) => text(td)));
    const answerMeta = text(el.querySelector('.answer-section .result-meta'));
    const evidenceItems = Array.from(el.querySelectorAll('.evidence-section .ev-item')).map((d) => {
      const kv = {};
      let retrievedIso = null;
      for (const div of d.querySelectorAll('.kv > div')) {
        const k = text(div.querySelector('dt'));
        const v = text(div.querySelector('dd'));
        if (!k) continue;
        kv[k] = v;
        if (k === 'Retrieved') {
          const span = div.querySelector('dd span[title]');
          if (span) retrievedIso = span.getAttribute('title');
        }
      }
      const calc = d.querySelector('details.calc');
      const rqDetails = Array.from(d.querySelectorAll('details.mini')).find((x) => /show query/i.test(text(x.querySelector('summary'))));
      return {
        open: d.open,
        summary: text(d.querySelector('summary')),
        text: text(d),
        kv,
        retrievedIso,
        hasCalc: Boolean(calc),
        calcOpen: calc ? calc.open : null,
        calcText: calc ? text(calc) : null,
        hasShowQuery: Boolean(rqDetails),
        showQueryOpen: rqDetails ? rqDetails.open : null,
        showQueryPre: rqDetails ? text(rqDetails.querySelector('pre')) : null,
        buttons: Array.from(d.querySelectorAll('button')).map((b) => text(b)),
      };
    });
    const candidates = Array.from(el.querySelectorAll('.sources-section .cand')).map((li) => ({
      title: text(li.querySelector('.cand-name strong')),
      publisher: text(li.querySelector('.cand-pub')),
      licenceWord: text(li.querySelector('.licence-word')),
      facts: text(li.querySelector('.facts')),
      status: text(li.querySelector('.in-use')),
      buttons: Array.from(li.querySelectorAll('button')).map((b) => text(b)),
      text: text(li),
    }));
    return {
      question: text(el.querySelector('.turn-q')),
      label: text(el.querySelector('.turn-label')),
      note: text(el.querySelector('.turn-note')),
      className: el.className,
      status: el.classList.contains('status-done') ? 'done' : el.classList.contains('status-error') ? 'error' : 'loading',
      busy: el.getAttribute('aria-busy'),
      interpretation: text(el.querySelector('.interpretation')),
      changeLine: text(el.querySelector('.change-line')),
      unresolvedLine: text(el.querySelector('.unresolved-line')),
      scope,
      outcomeLabel: text(el.querySelector('.outcome-card .outcome-label')),
      outcomeDetail: text(el.querySelector('.outcome-card .outcome-detail')),
      clarifyQ: text(el.querySelector('.clarify-q')),
      clarifyOptions: Array.from(el.querySelectorAll('.clarify-opt')).map((b) => text(b)),
      hasAnswerSection: Boolean(el.querySelector('.answer-section')),
      hasAnswerTable: Boolean(el.querySelector('.answer-section table')),
      answerHeaders: headers,
      answerRows: rows,
      answerMeta,
      limitationsNotes: text(el.querySelector('.turn-notes')),
      evidenceCount: evidenceItems.length,
      evidenceItems,
      candidates,
      problemTitle: text(el.querySelector('.problem strong')),
      problemText: text(el.querySelector('.problem')),
      replayText: text(el.querySelector('.replay-slot')),
      hasReplayCard: Boolean(el.querySelector('.replay-card')),
      actionButtons: Array.from(el.querySelectorAll('.turn-actions button')).map((b) => text(b)),
      allButtons: Array.from(el.querySelectorAll('button')).map((b) => text(b)),
      text: text(el),
      turnTextRaw: el.innerText,
    };
  }, index);
}

async function armFeedbackObserver(page) {
  await page.evaluate(() => {
    if (window.__qaFeedback && window.__qaFeedback.observer) {
      window.__qaFeedback.observer.disconnect();
    }
    if (window.__qaFeedback && window.__qaFeedback.timer) clearInterval(window.__qaFeedback.timer);
    const fb = {
      start: performance.now(),
      loadingAt: null,
      loadingSeen: false,
      stages: [],
      live: [],
      samples: [],
      observer: null,
      timer: null,
    };
    const read = () => {
      const loadingTurn = document.querySelector('#thread .turn.status-loading');
      if (loadingTurn) {
        fb.loadingSeen = true;
        if (fb.loadingAt == null) fb.loadingAt = performance.now();
      }
      const stageLive = document.querySelector('#thread .turn.status-loading .stage-live');
      if (stageLive) {
        const t = (stageLive.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && (!fb.stages.length || fb.stages[fb.stages.length - 1].text !== t)) {
          fb.stages.push({ t: performance.now(), text: t });
        }
      }
      const live = document.querySelector('#ask-live');
      if (live) {
        const t = (live.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && (!fb.live.length || fb.live[fb.live.length - 1].text !== t)) {
          fb.live.push({ t: performance.now(), text: t });
        }
      }
      const now = performance.now();
      if (loadingTurn && (!fb.samples.length || now - fb.samples[fb.samples.length - 1].t >= 240)) {
        fb.samples.push({
          t: now - fb.start,
          live: (document.querySelector('#thread .turn.status-loading .stage-live')?.textContent || '').replace(/\s+/g, ' ').trim(),
          loading: true,
        });
      }
    };
    const obs = new MutationObserver(read);
    const thread = document.querySelector('#thread');
    if (thread) obs.observe(thread, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    const live = document.querySelector('#ask-live');
    if (live) obs.observe(live, { childList: true, subtree: true, characterData: true });
    fb.observer = obs;
    fb.timer = setInterval(read, 250);
    window.__qaFeedback = fb;
    read();
  });
}

async function readFeedback(page) {
  return page.evaluate(() => {
    const fb = window.__qaFeedback;
    if (!fb) return null;
    if (fb.observer) fb.observer.disconnect();
    if (fb.timer) clearInterval(fb.timer);
    const start = fb.start;
    return {
      loadingAt: fb.loadingAt != null ? Math.max(0, Math.round(fb.loadingAt - start)) : null,
      loadingSeen: fb.loadingSeen,
      stages: fb.stages.map((x) => ({ t: Math.round(x.t - start), text: x.text })),
      live: fb.live.map((x) => ({ t: Math.round(x.t - start), text: x.text })),
      samples: fb.samples.map((x) => ({ t: Math.round(x.t), live: x.live, loading: x.loading })),
    };
  });
}

async function waitForLastTurn(page, count, timeout = QUESTION_TIMEOUT_MS) {
  await page.waitForFunction(
    (n) => {
      const turns = Array.from(document.querySelectorAll('#thread .turn'));
      if (turns.length < n) return false;
      const last = turns[n - 1];
      return !last.classList.contains('status-loading');
    },
    count,
    { timeout }
  );
}

async function askQuestionMouse(page, ctx, question, caseId, opts = {}) {
  const before = await page.locator('#thread .turn').count();
  await page.locator('#ask-input').fill(question);
  await armFeedbackObserver(page);
  const t0 = Date.now();
  await page.locator('#ask-submit').click();
  let feedbackMs = null;
  try {
    await page.waitForSelector('#thread .turn.status-loading', { state: 'attached', timeout: 2500 });
    feedbackMs = Date.now() - t0;
  } catch {
    /* recorded as missing feedback */
  }
  await waitForLastTurn(page, before + 1, opts.timeout || QUESTION_TIMEOUT_MS);
  const feedback = await readFeedback(page);
  if (feedbackMs == null && feedback && feedback.loadingAt != null) feedbackMs = feedback.loadingAt;
  const responseMs = Date.now() - t0;
  const snap = await getTurnSnapshot(page, before);
  ctx.measurements[`question_${caseId || opts.caseId || before}`] = { question, feedbackMs, responseMs };
  return { index: before, feedbackMs, feedback, responseMs, snap };
}

async function askQuestionKeyboard(page, ctx, question, caseId, opts = {}) {
  const before = await page.locator('#thread .turn').count();
  await armFeedbackObserver(page);
  const t0 = Date.now();
  await page.keyboard.type(question, { delay: 0 });
  await page.keyboard.press('Enter');
  let feedbackMs = null;
  try {
    await page.waitForSelector('#thread .turn.status-loading', { state: 'attached', timeout: 2500 });
    feedbackMs = Date.now() - t0;
  } catch {
    /* recorded as missing feedback */
  }
  await waitForLastTurn(page, before + 1, opts.timeout || QUESTION_TIMEOUT_MS);
  const feedback = await readFeedback(page);
  const responseMs = Date.now() - t0;
  const snap = await getTurnSnapshot(page, before);
  ctx.measurements[`keyboard_${caseId || before}`] = { question, feedbackMs, responseMs };
  return { index: before, feedbackMs, feedback, responseMs, snap };
}

function recordQuestionMetrics(globalMetrics, caseId, question, result) {
  globalMetrics.feedbackSamples.push({ caseId, question, feedbackMs: result.feedbackMs, responseMs: result.responseMs });
  globalMetrics.progressObservations.push({
    caseId,
    question,
    responseMs: result.responseMs,
    feedbackMs: result.feedbackMs,
    stages: result.feedback?.stages || [],
    live: result.feedback?.live || [],
    samples: result.feedback?.samples || [],
  });
  globalMetrics.questionDurations.push({ caseId, question, ms: result.responseMs, status: result.snap?.status || 'unknown', outcome: result.snap?.outcomeLabel || null });
  globalMetrics.feedbackLogs.push({
    caseId,
    question,
    texts: [...(result.feedback?.stages || []).map((x) => x.text), ...(result.feedback?.live || []).map((x) => x.text)],
  });
}

function headerIndex(snap, regex) {
  return snap.answerHeaders.findIndex((h) => regex.test(h));
}

function rowsAsObjects(snap) {
  const nameI = headerIndex(snap, /name/i);
  const countI = headerIndex(snap, /count|occurrence|number|value/i);
  const rankI = headerIndex(snap, /rank/i);
  return {
    nameI,
    countI,
    rankI,
    rows: snap.answerRows.map((r) => ({
      rank: rankI >= 0 ? Number(String(r[rankI] || '').replace(/,/g, '')) : null,
      name: nameI >= 0 ? String(r[nameI] || '').trim() : null,
      count: countI >= 0 ? Number(String(r[countI] || '').replace(/,/g, '')) : null,
      raw: r,
    })),
  };
}

function assertNs2024Answer(ctx, snap, label) {
  ctx.assert(snap && snap.status === 'done', `${label}: turn completed`, snap?.className);
  ctx.assert(snap?.hasAnswerTable, `${label}: answer table present`);
  if (!snap?.hasAnswerTable) return;
  const parsed = rowsAsObjects(snap);
  ctx.assert(parsed.nameI >= 0 && parsed.countI >= 0, `${label}: name/count columns present`, snap.answerHeaders.join(','));
  const expected = { charlotte: 35, amelia: 31, isla: 29, olivia: 29, ivy: 27 };
  const byName = new Map(parsed.rows.map((r) => [String(r.name || '').toLowerCase(), r]));
  for (const [name, count] of Object.entries(expected)) {
    const row = byName.get(name);
    ctx.assert(row && row.count === count, `${label}: expected ${name} = ${count}`, row ? `got ${row.count}` : 'missing');
  }
  ctx.assert(parsed.rows.length === 5, `${label}: five rows`, String(parsed.rows.length));
  const isla = byName.get('isla');
  const olivia = byName.get('olivia');
  ctx.assert(isla && olivia && isla.count === olivia.count && isla.rank === olivia.rank, `${label}: Isla/Olivia tied at cutoff with equal rank`, `${isla?.rank}/${olivia?.rank}`);
  ctx.assert(/Nova Scotia/i.test(snap.scope.Geography || '') || /Nova Scotia/i.test(snap.interpretation || ''), `${label}: scope geography is Nova Scotia`, snap.scope.Geography);
  ctx.assert(/2024/.test(snap.scope.Period || '') || /2024/.test(snap.interpretation || ''), `${label}: scope period is 2024`, snap.scope.Period);
}

async function openFirstEvidence(page, turnIndex) {
  const ev = page.locator('#thread .turn').nth(turnIndex).locator('.ev-item').first();
  const summary = ev.locator('summary').first();
  const isOpen = await ev.evaluate((d) => d.open);
  if (!isOpen) await summary.click();
  return ev;
}

async function assertEvidenceComplete(ctx, page, turnIndex, label, opts = {}) {
  const ev = await openFirstEvidence(page, turnIndex);
  const calcSummary = ev.locator('details.calc > summary');
  if ((await calcSummary.count()) > 0) {
    const open = await ev.locator('details.calc').evaluate((d) => d.open);
    if (!open) await calcSummary.first().click();
  }
  const showQuery = ev.locator('details.mini').filter({ hasText: 'Show query' }).first();
  if ((await showQuery.count()) > 0) {
    const open = await showQuery.evaluate((d) => d.open);
    if (!open) await showQuery.locator('summary').first().click();
  }
  const snap = await getTurnSnapshot(page, turnIndex);
  const item = snap.evidenceItems[0];
  ctx.assert(snap.evidenceCount >= 1 && item.open, `${label}: evidence details expandable`, `count=${snap.evidenceCount} open=${item?.open}`);
  const kv = item.kv || {};
  const requiredKeys = opts.requiredKeys || ['Publisher', 'Dataset', 'Resource', 'Retrieved', 'Period', 'Filters', 'Licence', 'Credit'];
  for (const key of requiredKeys) {
    ctx.assert(kv[key] && kv[key] !== '—', `${label}: evidence shows ${key}`, kv[key]);
  }
  ctx.assert(/^https?:\/\//.test(kv.Resource || ''), `${label}: exact resource URL present`, kv.Resource);
  if (opts.resourceIncludes) {
    for (const part of opts.resourceIncludes) {
      ctx.assert(String(kv.Resource || '').includes(part), `${label}: resource includes ${part}`, kv.Resource);
    }
  }
  ctx.assert(item.retrievedIso && Number.isFinite(Date.parse(item.retrievedIso)), `${label}: retrieval timestamp title present`, item.retrievedIso);
  ctx.assert(item.hasCalc && /Operation/i.test(item.calcText || ''), `${label}: calculation detail present`, item.calcText?.slice(0, 120));
  if (opts.requireTies) ctx.assert(/Ties/i.test(item.calcText || ''), `${label}: calculation reports ties`, item.calcText?.slice(0, 160));
  ctx.assert(/licen/i.test(kv.Licence || '') || (kv.Licence || '').length > 0, `${label}: licence present`, kv.Licence);
  ctx.assert(kv.Credit && kv.Credit !== '—', `${label}: credit present`, kv.Credit);
  ctx.assert(Boolean(item.hasShowQuery), `${label}: reproducible query expandable`);
  if (item.hasShowQuery) {
    ctx.assert((item.showQueryPre || '').length > 0, `${label}: reproducible query body non-empty`, String(item.showQueryPre || '').slice(0, 80));
    ctx.assert(item.buttons.some((b) => /copy query/i.test(b)), `${label}: copy query button present`, item.buttons.join(','));
  }
  const actions = snap.actionButtons || [];
  ctx.assert(actions.some((b) => /copy reproducible query/i.test(b)), `${label}: turn-level copy reproducible query action`, actions.join(','));
  if (opts.requireLimitations !== false) {
    ctx.assert(/limitations/i.test(item.text || '') || (snap.limitationsNotes || '').length > 0, `${label}: limitations shown`, snap.limitationsNotes);
  }
}

async function layoutAndContrastCheck(ctx, page, label, opts = {}) {
  const res = await page.evaluate(() => {
    const vw = window.innerWidth;
    const doc = document.documentElement;
    const body = document.body;
    const pageOverflow = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0) - vw;
    const ignored = (el) => {
      if (!(el instanceof Element)) return true;
      if (el.closest('[hidden]')) return true;
      if (el.closest('.sr-only')) return true;
      if (el.classList.contains('skip')) return true;
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return true;
      if (el.closest('.table-wrap')) return true;
      if (el.closest('pre')) return true;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return true;
      return false;
    };
    const bad = [];
    for (const el of document.querySelectorAll('body *')) {
      if (ignored(el)) continue;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (s.position === 'fixed') continue;
      if (r.right > vw + 1 || r.left < -1) {
        bad.push({
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          cls: typeof el.className === 'string' ? el.className.slice(0, 80) : null,
          left: Math.round(r.left),
          right: Math.round(r.right),
          width: Math.round(r.width),
          text: (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        });
      }
    }
    const tableWraps = Array.from(document.querySelectorAll('.table-wrap'))
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowX: getComputedStyle(el).overflowX,
        overflowY: getComputedStyle(el).overflowY,
      }));

    const parseColor = (raw) => {
      if (!raw) return null;
      const m = raw.match(/rgba?\(([^)]+)\)/i);
      if (m) {
        const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
        if (parts.length >= 3) return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      }
      const c = raw.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/i);
      if (c) return { r: Number(c[1]) * 255, g: Number(c[2]) * 255, b: Number(c[3]) * 255, a: c[4] != null ? Number(c[4]) : 1 };
      return null;
    };
    const composite = (fg, bg) => {
      const a = fg.a == null ? 1 : fg.a;
      return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
    };
    const lum = (c) => {
      const f = (v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const contrast = (fg, bg) => {
      const l1 = lum(fg);
      const l2 = lum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const bgFor = (el) => {
      let node = el;
      const layers = [];
      while (node && node instanceof Element) {
        const c = parseColor(getComputedStyle(node).backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 0.999) break;
        }
        node = node.parentElement;
      }
      let bg = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) bg = composite(layers[i], bg);
      return bg;
    };
    const selectors = ['.turn-q', '.answer-section table td', '.ev-item summary', '.btn.primary', '.badge', '.outcome-card .outcome-label', '.outcome-card .outcome-detail', '.hint', '.scope-grid dd', '.node-title', '.node-hit-meta'];
    const contrastRows = [];
    for (const sel of selectors) {
      for (const el of Array.from(document.querySelectorAll(sel)).slice(0, 12)) {
        if (!el.offsetParent) continue;
        const s = getComputedStyle(el);
        if (s.visibility === 'hidden' || Number(s.opacity) === 0) continue;
        const fgRaw = parseColor(s.color);
        if (!fgRaw) continue;
        const bg = bgFor(el);
        const fg = fgRaw.a < 1 ? composite(fgRaw, bg) : fgRaw;
        const ratio = contrast(fg, bg);
        const size = parseFloat(s.fontSize) || 15;
        const weight = Number(s.fontWeight) || 400;
        const large = size >= 24 || (size >= 18.66 && weight >= 700);
        contrastRows.push({ sel, ratio: Number(ratio.toFixed(2)), large, text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) });
      }
    }
    return { vw, pageOverflow, docScrollWidth: doc.scrollWidth, bodyScrollWidth: body ? body.scrollWidth : null, bad: bad.slice(0, 25), tableWraps, contrastRows };
  });

  ctx.assert(res.pageOverflow <= 1, `${label}: no page-level horizontal overflow`, `overflow=${res.pageOverflow}px (doc=${res.docScrollWidth}, vw=${res.vw})`);
  ctx.assert(res.bad.length === 0, `${label}: no clipped controls/results/evidence`, JSON.stringify(res.bad.slice(0, 6)));
  if (res.tableWraps.length) {
    ctx.assert(res.tableWraps.every((t) => ['auto', 'scroll'].includes(t.overflowX)), `${label}: wide tables scroll inside container`, JSON.stringify(res.tableWraps));
  }
  const failures = res.contrastRows.filter((r) => r.ratio < (r.large ? 3.0 : 4.5));
  ctx.assert(failures.length === 0, `${label}: text contrast passes`, failures.slice(0, 8).map((r) => `${r.ratio} ${r.sel}`).join(' | '));
  ctx.measurements[`layout_${label}`] = {
    viewport: res.vw,
    pageOverflow: res.pageOverflow,
    tableWraps: res.tableWraps.length,
    contrastSamples: res.contrastRows.length,
    minContrast: res.contrastRows.length ? Math.min(...res.contrastRows.map((r) => r.ratio)) : null,
  };
  return res;
}

async function assertNoQuestionLeak(ctx, page, question, label, rec, opts = {}) {
  const storage = await page.evaluate(() => {
    const dump = (s) => {
      const out = {};
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i);
        out[k] = s.getItem(k);
      }
      return out;
    };
    return {
      href: location.href,
      hash: location.hash,
      search: location.search,
      cookie: document.cookie,
      localStorage: dump(localStorage),
      sessionStorage: dump(sessionStorage),
      windowName: window.name,
      resourceUrls: performance.getEntriesByType('resource').map((e) => e.name),
    };
  });
  const serialized = JSON.stringify(storage);
  const needle = `${question}||${encodeURIComponent(question)}||${encodeURIComponent(question).replace(/%20/g, '+')}`.split('||');
  for (const n of needle) {
    if (!n || n.length < 4) continue;
    ctx.assert(!serialized.includes(n), `${label}: question text absent from URL/storage/resources`, `found ${n.slice(0, 30)}`);
    const badReq = (opts.requests || []).find((r) => String(r.url || '').includes(n));
    ctx.assert(!badReq, `${label}: question text absent from all request URLs`, badReq?.url);
  }
  if (rec) {
    const requests = rec.requests || [];
    for (const n of needle) {
      if (!n || n.length < 4) continue;
      const badReq = requests.find((r) => String(r.url).includes(n));
      ctx.assert(!badReq, `${label}: question text absent from recorded request URLs`, badReq?.url);
    }
  }
  if (opts.expectPostBody) {
    const allPosts = opts.posts || opts.requests || (rec ? rec.requests : []);
    const posts = allPosts.filter((r) => r.path === opts.expectPostBody);
    ctx.assert(posts.length > 0, `${label}: POST request recorded`, opts.expectPostBody);
    if (opts.queryText) {
      ctx.assert(posts.some((r) => r.postData && r.postData.includes(opts.queryText)), `${label}: text present only in POST body`, opts.expectPostBody);
    }
    ctx.assert(posts.every((r) => r.method === 'POST'), `${label}: endpoint used POST only`, posts.map((r) => r.method).join(','));
  }
}

async function collectPerf(page, globalMetrics) {
  try {
    const entries = await page.evaluate(() =>
      performance.getEntriesByType('resource').map((e) => ({
        name: e.name,
        initiatorType: e.initiatorType,
        startTime: e.startTime,
        duration: e.duration,
        transferSize: e.transferSize,
        encodedBodySize: e.encodedBodySize,
        decodedBodySize: e.decodedBodySize,
      }))
    );
    for (const e of entries) {
      const key = `${e.name}|${Math.round(e.startTime * 10)}`;
      if (!globalMetrics.perfEntries.has(key)) globalMetrics.perfEntries.set(key, e);
    }
  } catch {
    /* page may be closed */
  }
}

// ---------------------------------------------------------------------------
// Discovery helpers
// ---------------------------------------------------------------------------

async function ensureDiscoveryPage(shared, ctx) {
  if (shared.discovery) return shared.discovery;
  const { browser, BASE_URL: base } = shared;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  const rec = attachRecorder(page, base);
  shared.allPages.push({ name: 'discovery', page, rec });
  await page.goto(base, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
  shared.discovery = { context, page, rec, searchJson: null, searchResponse: null, searchQuery: null };
  return shared.discovery;
}

async function runDiscoverySearch(shared, ctx, query) {
  const d = await ensureDiscoveryPage(shared, ctx);
  const { page, rec } = d;
  const mark = rec.mark();
  await page.locator('.navmode[data-view="discover"]').click();
  await page.waitForSelector('#view-discover:not([hidden])');
  await page.locator('#node-query').fill(query);
  const [resp] = await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/search_nodes' && r.request().method() === 'POST', { timeout: DEFAULT_TIMEOUT_MS + 15000 }),
    page.locator('#node-search-btn').click(),
  ]);
  const data = await resp.json();
  const req = resp.request();
  let postData = null;
  try {
    postData = req.postDataJSON();
  } catch {
    /* ignore */
  }
  await page.waitForFunction(() => document.querySelector('#node-search-form')?.getAttribute('aria-busy') !== 'true', null, { timeout: DEFAULT_TIMEOUT_MS }).catch(() => {});
  d.searchJson = data;
  d.searchResponse = { resp, req, postData, mark };
  d.searchQuery = query;
  return { ...d, resp, req, postData, mark, data };
}

async function openNodeByHitIndex(page, hitIndex, expectedNodeId, timeout = 30000) {
  const btn = page.locator('#node-results .node-hit-btn').nth(hitIndex);
  const [resp] = await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/get_node' && r.request().method() === 'POST', { timeout }),
    btn.click(),
  ]);
  const body = await resp.json();
  let postData = null;
  try {
    postData = resp.request().postDataJSON();
  } catch {
    /* ignore */
  }
  await page.waitForFunction(
    (nodeId) => {
      const host = document.querySelector('#node-detail');
      if (!host) return false;
      const id = host.querySelector('.node-id')?.textContent.trim();
      if (id !== nodeId) return false;
      if (/Loading node/i.test(host.innerText || '')) return false;
      return Boolean(host.querySelector('.node-title'));
    },
    expectedNodeId || body.node?.nodeId,
    { timeout }
  );
  return { resp, body, postData };
}

// ---------------------------------------------------------------------------
// Keyboard helpers
// ---------------------------------------------------------------------------

async function activeElementInfo(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const s = getComputedStyle(el);
    return {
      tag: el.tagName,
      id: el.id || null,
      cls: typeof el.className === 'string' ? el.className : '',
      text: (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      role: el.getAttribute('role'),
      type: el.getAttribute('type'),
      closestEvItem: Boolean(el.closest('.ev-item')),
      closestTurn: Boolean(el.closest('.turn')),
      focusVisible: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 ? true : s.boxShadow && s.boxShadow !== 'none',
      outline: `${s.outlineStyle} ${s.outlineWidth}`,
      boxShadow: s.boxShadow,
    };
  });
}

async function tabTo(page, predicate, maxTabs = 700, opts = {}) {
  const key = opts.shift ? 'Shift+Tab' : 'Tab';
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press(key);
    const info = await activeElementInfo(page);
    if (info && predicate(info)) return { info, steps: i + 1 };
  }
  return null;
}

async function assertFocusVisible(ctx, info, label) {
  ctx.assert(Boolean(info), `${label}: reached by keyboard`);
  if (info) ctx.assert(Boolean(info.focusVisible), `${label}: visible focus indicator`, JSON.stringify({ outline: info.outline, boxShadow: info.boxShadow }));
}

async function runKeyboardFlow(shared, ctx, opts) {
  const { browser, BASE_URL: base, globalMetrics } = shared;
  const viewport = opts.viewport;
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  const rec = attachRecorder(page, base);
  shared.allPages.push({ name: opts.name, page, rec });
  const mark = rec.mark();
  await page.goto(base, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });

  const landed = await tabTo(page, (x) => x.id === 'ask-input', 60);
  await assertFocusVisible(ctx, landed?.info, `${opts.name} ask input`);
  ctx.assert(landed && landed.info.tag === 'INPUT', `${opts.name}: ask input reached by Tab`, JSON.stringify(landed?.info));
  const labelInfo = await page.evaluate(() => {
    const input = document.querySelector('#ask-input');
    const label = input && document.querySelector(`label[for="${input.id}"]`);
    const form = document.querySelector('#ask-form');
    return { labelText: label?.textContent.trim() || '', form: Boolean(form), ariaLabel: input?.getAttribute('aria-label') };
  });
  ctx.assert(Boolean(labelInfo.labelText || labelInfo.ariaLabel), `${opts.name}: ask input has accessible label`, JSON.stringify(labelInfo));

  await page.keyboard.type(QUESTIONS.ns2024, { delay: 0 });
  const r1 = await acceptKeyboardSubmit(page, ctx, QUESTIONS.ns2024, 'keyboard-2024', opts.name);
  recordQuestionMetrics(globalMetrics, opts.name, QUESTIONS.ns2024, r1);
  assertNs2024Answer(ctx, r1.snap, opts.name);
  await page.waitForFunction(() => /Answer ready/i.test(document.querySelector('#ask-live')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  const liveText = await page.locator('#ask-live').textContent();
  ctx.assert(/Answer ready/i.test(liveText || ''), `${opts.name}: aria-live announces answer ready`, liveText);

  const evReached = await tabTo(page, (x) => x.tag === 'SUMMARY' && x.closestEvItem, 350);
  await assertFocusVisible(ctx, evReached?.info, `${opts.name} evidence summary`);
  ctx.assert(Boolean(evReached), `${opts.name}: evidence summary reachable by Tab`, evReached?.info?.text);
  if (evReached) {
    await page.keyboard.press('Enter');
    const evOpen = await page.evaluate(() => Boolean(document.querySelector('#thread .turn .ev-item[open]')));
    ctx.assert(evOpen, `${opts.name}: Enter opens evidence details`);
  }

  const inputBack = await tabTo(page, (x) => x.id === 'ask-input', 700);
  ctx.assert(Boolean(inputBack), `${opts.name}: ask input reachable again by Tab`, `steps=${inputBack?.steps}`);
  if (!inputBack) {
    ctx.blocked(`${opts.name}: could not return keyboard focus to ask input; follow-up not verified`);
  }
  await page.keyboard.type(QUESTIONS.ns2025Follow, { delay: 0 });
  const r2 = await acceptKeyboardSubmit(page, ctx, QUESTIONS.ns2025Follow, 'keyboard-2025', opts.name);
  recordQuestionMetrics(globalMetrics, opts.name, QUESTIONS.ns2025Follow, r2);
  ctx.assert(/Follow-up/i.test(r2.snap.label || ''), `${opts.name}: keyboard follow-up labelled`, r2.snap.label);
  await assertNs2025Follow(ctx, r2.snap, opts.name);

  const sourceReached = await tabTo(page, (x) => /Use this source/i.test(x.text || ''), 800);
  if (!sourceReached) {
    const altCount = await page.locator('#thread .turn.status-done .cand button', { hasText: 'Use this source' }).count();
    const candCount = await page.locator('#thread .turn.status-done .cand').count();
    if (candCount > 0 && altCount === 0) {
      ctx.note('No alternate candidate source offered for the current questions; change-source keyboard step reported blocked.');
      await shot(ctx, page, opts.name);
      ctx.blocked(`${opts.name}: no alternate candidate source button available to test keyboard change-source`);
    }
    ctx.assert(false, `${opts.name}: Use this source button reachable by keyboard`);
  } else {
    await assertFocusVisible(ctx, sourceReached.info, `${opts.name} Use this source button`);
    const turnsBefore = await page.locator('#thread .turn').count();
    await page.keyboard.press('Enter');
    await waitForLastTurn(page, turnsBefore + 1, QUESTION_TIMEOUT_MS);
    const s3 = await getTurnSnapshot(page, turnsBefore);
    ctx.assert(/different source/i.test(s3.label || ''), `${opts.name}: keyboard change-source turn labelled`, s3.label);
    ctx.assert(s3.question === QUESTIONS.ns2024, `${opts.name}: keyboard change-source keeps same question`, s3.question);
    ctx.assert(s3.status === 'done', `${opts.name}: keyboard change-source completed without error`, s3.problemTitle);
  }

  await layoutAndContrastCheck(ctx, page, opts.name);
  await shot(ctx, page, opts.name);
  checkCleanNetwork(ctx, rec, mark);
  return { page, rec, context };
}

async function acceptKeyboardSubmit(page, ctx, question, caseId, label) {
  const before = await page.locator('#thread .turn').count();
  await armFeedbackObserver(page);
  const t0 = Date.now();
  await page.keyboard.press('Enter');
  let feedbackMs = null;
  try {
    await page.waitForSelector('#thread .turn.status-loading', { state: 'attached', timeout: 2500 });
    feedbackMs = Date.now() - t0;
  } catch {
    /* ignore */
  }
  await waitForLastTurn(page, before + 1, QUESTION_TIMEOUT_MS);
  const feedback = await readFeedback(page);
  if (feedbackMs == null && feedback && feedback.loadingAt != null) feedbackMs = feedback.loadingAt;
  const responseMs = Date.now() - t0;
  const snap = await getTurnSnapshot(page, before);
  ctx.measurements[`${label}_${caseId}`] = { question, feedbackMs, responseMs };
  return { index: before, feedbackMs, feedback, responseMs, snap };
}

async function assertNs2025Follow(ctx, snap, label) {
  ctx.assert(snap && snap.status === 'done', `${label}: 2025 follow-up completed`, snap?.className);
  if (snap?.outcomeLabel && !snap?.hasAnswerTable) {
    ctx.assert(false, `${label}: 2025 follow-up must answer with sourced data, not ${snap.outcomeLabel}`);
    return;
  }
  ctx.assert(snap?.hasAnswerTable, `${label}: 2025 answer table present`);
  if (!snap?.hasAnswerTable) return;
  ctx.assert(/2025/.test(snap.scope.Period || '') || /2025/.test(snap.interpretation || ''), `${label}: period is 2025`, snap.scope.Period);
  ctx.assert(/Nova Scotia/i.test(snap.scope.Geography || '') || /Nova Scotia/i.test(snap.interpretation || ''), `${label}: geography retained`, snap.scope.Geography);
  const parsed = rowsAsObjects(snap);
  ctx.assert(parsed.rows.length >= 5, `${label}: at least five ranked rows`, String(parsed.rows.length));
  const tieText = [snap.interpretation, snap.scope.Ranking, snap.changeLine, snap.text, ...(snap.evidenceItems || []).map((e) => e.text)].join(' ');
  ctx.assert(/\bties?\b|tied|ties included/i.test(tieText), `${label}: evidence/scope explains ties included`, tieText.slice(0, 300));
  if (parsed.rows.length > 5) {
    ctx.assert(/cutoff|exceed|more than five|five requested|\bties?\b|tied/i.test(tieText), `${label}: explains why rows exceed five`, tieText.slice(0, 400));
    const lastRank = Math.max(...parsed.rows.map((r) => r.rank || 0));
    const tied = parsed.rows.filter((r) => r.rank === lastRank);
    ctx.assert(tied.length >= 2 || parsed.rows.every((r) => r.count != null), `${label}: cutoff tie all included`, `lastRank=${lastRank} tied=${tied.length}`);
  }
  ctx.assert(/Follow-up/i.test(snap.label || ''), `${label}: follow-up labelled`, snap.label);
  ctx.assert(/Period/i.test(snap.changeLine || '') || /2024.*2025|2025.*2024/.test(snap.changeLine || '') || snap.changeLine === '', `${label}: period change reported`, snap.changeLine);
}

// ---------------------------------------------------------------------------
// Legacy explorer helpers
// ---------------------------------------------------------------------------

async function runLegacyFlow(shared, ctx) {
  const { browser, BASE_URL: base, globalMetrics } = shared;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  const rec = attachRecorder(page, base);
  shared.allPages.push({ name: 'legacy', page, rec });
  const mark = rec.mark();
  await page.goto(base, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
  await page.locator('.navmode[data-view="explore"]').click();
  await page.waitForSelector('#view-explore:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#dataset-list .ds-item').length > 0, null, { timeout: DEFAULT_TIMEOUT_MS });
  const listMeta = await page.locator('#list-meta').textContent();
  ctx.assert(/dataset/i.test(listMeta || ''), 'explorer lists datasets', listMeta);

  const [searchResp] = await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/search' && r.url().includes('q=population') && r.request().method() === 'GET', { timeout: DEFAULT_TIMEOUT_MS }),
    page.locator('#search').fill('population'),
  ]);
  ctx.assert(searchResp.status() === 200, 'legacy /dcp/search?q= returns 200', String(searchResp.status()));
  await page.waitForTimeout(250);
  const searchBody = await searchResp.json().catch(() => null);
  ctx.assert(searchBody && Array.isArray(searchBody.results), 'legacy /dcp/search?q= shape preserved');
  await page.locator('#search').fill('');
  await sleep(400);

  const withView = page.locator('#dataset-list .ds-item').filter({ has: page.locator('.badge.shape') }).filter({ hasNot: page.locator('.badge.bad') }).first();
  const viewCount = await withView.count();
  ctx.assert(viewCount > 0, 'dataset with a query view is available');
  if (!viewCount) ctx.blocked('No dataset with a query view in catalog list; legacy query/reload flow not runnable');
  const [previewResp] = await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/query' && r.request().method() === 'POST', { timeout: 30000 }),
    withView.click(),
  ]);
  ctx.assert(previewResp.status() === 200, 'legacy preview /dcp/query returns 200', String(previewResp.status()));
  await page.waitForSelector('#panel:not([hidden])');
  const dsTitle = (await page.locator('#ds-title').textContent())?.trim();
  ctx.assert(Boolean(dsTitle), 'dataset header renders', dsTitle);
  await page.waitForSelector('#preview-result .receipt, #preview-result .table-wrap, #preview-result .problem', { timeout: 30000 });
  const previewHasRowsOrReceipt = await page.locator('#preview-result .receipt, #preview-result .table-wrap').count();
  ctx.assert(previewHasRowsOrReceipt > 0, 'preview table/receipt rendered');

  await page.locator('#tab-btn-query').click();
  await page.waitForSelector('#tab-query:not([hidden])');
  ctx.assert((await page.locator('#columns .col').count()) > 0, 'query builder columns rendered');
  const [queryResp] = await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/query' && r.request().method() === 'POST', { timeout: 30000 }),
    page.locator('#run').click(),
  ]);
  ctx.assert(queryResp.status() === 200, 'query builder /dcp/query returns 200', String(queryResp.status()));
  await page.waitForSelector('#result-block:not([hidden]) #result .receipt, #result-block:not([hidden]) #result .table-wrap', { timeout: 30000 });
  ctx.assert((await page.locator('#result .receipt').count()) > 0, 'query receipt rendered');
  ctx.assert((await page.locator('#result .table-wrap').count()) > 0, 'query result table rendered');

  await page.locator('#tab-btn-sql').click();
  await page.waitForSelector('#tab-sql:not([hidden])');
  const sqlVal = (await page.locator('#sql-input').inputValue())?.trim();
  ctx.assert(sqlVal.length > 0, 'SQL example loaded');
  const [sqlResp] = await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/sql' && r.request().method() === 'POST', { timeout: 30000 }),
    page.locator('#run-sql').click(),
  ]);
  ctx.assert(sqlResp.status() === 200, 'legacy /dcp/sql returns 200', String(sqlResp.status()));
  await page.waitForSelector('#sql-result-block:not([hidden]) #sql-result > *', { timeout: 30000 });
  const sqlTranslated = (await page.locator('#sql-translated').textContent())?.trim();
  ctx.assert(sqlTranslated && sqlTranslated.length > 0, 'SQL translated query shown');
  ctx.assert((await page.locator('#sql-result .problem').count()) === 0, 'SQL example returns rows, not a problem');

  await page.locator('#tab-btn-json').click();
  await page.waitForSelector('#tab-json:not([hidden])');
  const jsonText = await page.locator('#jsonld').textContent();
  let ld = null;
  try {
    ld = JSON.parse(jsonText || '');
  } catch {
    /* asserted below */
  }
  ctx.assert(Boolean(ld && typeof ld === 'object'), 'DCAT JSON-LD tab shows parseable JSON');

  await page.locator('#tab-btn-open').click();
  await page.waitForSelector('#tab-open:not([hidden])');
  const dists = (ld && (Array.isArray(ld['dcat:distribution']) ? ld['dcat:distribution'] : ld['dcat:distribution'] ? [ld['dcat:distribution']] : [])) || [];
  const candidateUrls = [];
  for (const d of dists) {
    for (const key of ['dcat:downloadURL', 'dcat:accessURL', 'dcp:url']) {
      const v = d && d[key];
      if (typeof v === 'string' && /^https?:\/\//.test(v)) candidateUrls.push(v);
    }
  }
  let openStatus = null;
  if (candidateUrls.length) {
    await page.locator('#open-url').fill(candidateUrls[0]);
    const [openResp] = await Promise.all([
      page.waitForResponse((r) => safePathname(r.url()) === '/dcp/open' && r.request().method() === 'POST', { timeout: 30000 }),
      page.locator('#run-open').click(),
    ]);
    openStatus = openResp.status();
    ctx.assert(openResp.status() !== 500, 'legacy /dcp/open handled without 500', String(openResp.status()));
    await page.waitForSelector('#open-result-block:not([hidden]) #open-result .receipt, #open-result .table-wrap, #open-result .problem', { timeout: 30000 });
    ctx.assert((await page.locator('#open-result .receipt, #open-result .table-wrap, #open-result .problem').count()) > 0, 'open URL result/refusal rendered');
    ctx.measurements.openStatus = openResp.status();
  } else {
    ctx.note('No HTTP resource URL in selected dataset JSON-LD; /dcp/open UI not exercised');
  }

  await page.locator('#tab-btn-preview').click();
  await page.waitForSelector('#tab-preview:not([hidden])');
  const hashBefore = await page.evaluate(() => location.hash);
  ctx.assert(/#.*d=/.test(hashBefore), 'deep-link hash contains selected dataset', hashBefore);
  const titleBefore = (await page.locator('#ds-title').textContent())?.trim();
  await Promise.all([
    page.waitForResponse((r) => safePathname(r.url()) === '/dcp/datasets' && r.request().method() === 'GET', { timeout: DEFAULT_TIMEOUT_MS }).catch(() => null),
    page.reload({ waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS }),
  ]);
  await page.waitForSelector('#ask-input', { state: 'attached', timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForFunction(() => document.querySelector('body')?.dataset.view === 'explore', null, { timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForSelector('#view-explore:not([hidden]) #panel:not([hidden])', { timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForFunction(() => document.querySelector('#ds-title')?.textContent.trim().length > 0, null, { timeout: DEFAULT_TIMEOUT_MS });
  const titleAfter = (await page.locator('#ds-title').textContent())?.trim();
  ctx.assert(titleAfter === titleBefore, 'reload restores selected dataset panel', `${titleBefore} -> ${titleAfter}`);
  ctx.assert(/#.*d=/.test(await page.evaluate(() => location.hash)), 'reload preserves dataset hash');
  await page.waitForSelector('#preview-result .receipt, #preview-result .table-wrap, #preview-result .problem', { timeout: 30000 });
  const previewAfter = await page.locator('#preview-result .receipt, #preview-result .table-wrap').count();
  ctx.assert(previewAfter > 0, 'reload restores preview result');
  const activeCount = await page.locator('#dataset-list .ds-item.active, #dataset-list .ds-item[aria-current="true"]').count();
  ctx.assert(activeCount > 0, 'reload marks selected dataset active');

  await layoutAndContrastCheck(ctx, page, 'legacy-explorer');
  await shot(ctx, page, 'legacy-explorer-reload');
  checkCleanNetwork(ctx, rec, mark, { allowStatuses: openStatus != null && openStatus >= 400 ? [openStatus] : [] });
  await collectPerf(page, globalMetrics);
  return { page, rec, context };
}

// ---------------------------------------------------------------------------
// Deterministic UI fixtures (clearly labeled; NOT live acceptance data)
// ---------------------------------------------------------------------------

function fixtureNdjsonBody(envelope) {
  return `${JSON.stringify({ event: 'stage', stage: 'calculate', elapsedMs: 4 })}\n${JSON.stringify({ event: 'result', body: envelope })}\n`;
}

function fixtureNsPlan() {
  return {
    operation: 'rank',
    parseVersion: 'en-1',
    slots: {
      measure: ['measure:name-count'],
      dimensions: ['dimension:sex-girls'],
      geography: ['geography:ca-ns'],
      period: { kind: 'year', year: 2024 },
      population: [],
      unit: ['unit:count'],
      rowMeaning: ['rowMeaning:name-rank'],
      rank: { n: 100, ensureTies: true },
      filters: {},
    },
    interpretation: 'UI FIXTURE — deterministic 320-row rank fixture (not live data)',
    unresolved: [],
    changes: [],
  };
}

function fixtureNsTable(rows) {
  return {
    columns: [
      { name: 'YEAR', type: 'integer' },
      { name: 'SEX', type: 'string' },
      { name: 'FIRST NAME', type: 'string' },
      { name: 'COUNT', type: 'integer' },
    ],
    rows,
    truncated: false,
    complete: true,
    truncationReasons: [],
    lateJsonKeys: [],
    columnsDropped: 0,
    arrayCapHits: 0,
    coercion: { ruleVersion: 'coercion-1', appliedRows: 0, rejectedRows: 0, markers: {}, lossy: false },
    retrievedAt: '2026-12-28T19:00:00.000Z',
  };
}

function fixtureNsSource() {
  return {
    distribution: {
      key: 'test:socrata-names-view',
      url: 'https://data.novascotia.ca/api/v3/views/testview/export.csv?accessType=DOWNLOAD',
      title: 'Nova Scotia baby names',
      format: 'CSV',
      mediaType: 'text/csv',
    },
    dataset: {
      key: 'test:open-canada-record',
      title: 'Nova Scotia baby names',
      publisher: 'Nova Scotia Open Data',
    },
    licenceClaim: {
      status: 'confirmed-open',
      normalizedId: 'ns-oglns',
      url: 'https://support.novascotia.ca/services/open-data-portal-licence',
      commercial: true,
      shareAlike: false,
      evidenceUrl: 'https://support.novascotia.ca/services/open-data-portal-licence',
      credit: 'Contains information licensed under the Open Government Licence – Nova Scotia',
    },
    geography: 'geography:ca-ns',
    unit: 'unit:count',
    measure: 'measure:name-count',
    rowMeaning: 'rowMeaning:name-rank',
    period: { kind: 'year', year: 2024 },
    coverage: { complete: true, years: [2000, 2025], geographies: ['geography:ca-ns'] },
  };
}

// Uses the exact 320 tied-row fixture data and actual validator/calculator from
// test/calculation.test.mjs:388-402, so the rendered table reflects the real
// calculation contract rather than hand-written rows.
function buildFixtureAnswer320Envelope() {
  const rows = [];
  for (let i = 0; i < 320; i++) rows.push([2024, 'F', `Name${String(i).padStart(3, '0')}`, 5]);
  const plan = fixtureNsPlan();
  const table = fixtureNsTable(rows);
  const source = fixtureNsSource();
  const validation = validate(plan, table, source);
  if (!validation.ok) throw new Error(`fixture validation failed: ${JSON.stringify(validation.issues || validation)}`);
  const calculation = calculate(plan, validation);
  if (!calculation.ok || calculation.outcome !== 'answered' || !calculation.answer) {
    throw new Error(`fixture calculation failed: ${JSON.stringify({ outcome: calculation.outcome, reasons: calculation.reasons })}`);
  }
  if (calculation.answer.rowCount !== 320 || calculation.answer.rows.length !== 320) {
    throw new Error(`fixture expected 320 rows, got ${calculation.answer.rowCount}/${calculation.answer.rows.length}`);
  }
  const candidate = {
    candidateId: 'cand-fixture-ui-320',
    title: 'UI FIXTURE — 320 tied name rows',
    publisher: source.dataset.publisher,
    licenceStatus: 'confirmed-open',
    answerScore: 20,
    discoveryScore: 20,
    searchStatus: { indexed: true, searchedLive: false, reachable: true, queryable: true, reasons: [] },
    duplicates: [],
    conceptEvidence: [
      { conceptType: 'measure', conceptId: 'measure:name-count', relation: 'same', quote: 'fixture name count', sourcePath: 'ui-fixture' },
    ],
  };
  const evidence = {
    publisher: source.dataset.publisher,
    dataset: source.dataset.title,
    resourceUrl: source.distribution.url,
    retrievedAt: table.retrievedAt,
    period: '2024',
    filters: ['sex = female'],
    calculation: calculation.calculation,
    licence: {
      id: 'ns-oglns',
      url: source.licenceClaim.url,
      commercial: true,
      shareAlike: false,
      status: 'confirmed-open',
      credit: source.licenceClaim.credit,
    },
    credit: source.licenceClaim.credit,
    limitations: calculation.limitations,
    changes: [],
    freshOrTemporary: 'fresh',
    cacheStatus: 'miss',
    sourceStatus: { indexed: true, searchedLive: false, reachable: true, queryable: true },
    reproducibleQuery: calculation.reproducibleQuery,
  };
  return {
    outcome: 'answered',
    plan,
    scope: {
      measure: 'Name count',
      geography: 'Nova Scotia (CA-NS)',
      period: '2024 calendar year',
      filters: ['sex = female'],
      ranking: 'top 100 with every cutoff tie included',
    },
    answer: calculation.answer,
    evidence: [evidence],
    search: {
      indexed: true,
      searchedLive: false,
      liveOutcome: null,
      candidatesTotal: 1,
      candidatesTruncated: false,
      candidates: [candidate],
    },
    limitations: calculation.limitations,
    thread: { version: 1, slots: plan.slots, selectedCandidateId: candidate.candidateId },
    replay: null,
  };
}

function buildFixtureSourceFactsEnvelope() {
  const base = {
    answerScore: 10,
    discoveryScore: 10,
    duplicates: [],
    conceptEvidence: [],
    licenceStatus: 'confirmed-open',
  };
  const candidates = [
    {
      ...base,
      candidateId: 'cand-fixture-queryable',
      title: 'FIXTURE — queryable source',
      publisher: 'Fixture Publisher A',
      answerScore: 14,
      discoveryScore: 14,
      searchStatus: { indexed: true, searchedLive: false, reachable: true, queryable: true, reasons: [] },
      duplicates: ['data.gov:duplicate-record', 'open.canada.ca:mirror-record'],
    },
    {
      ...base,
      candidateId: 'cand-fixture-live',
      title: 'FIXTURE — live metadata source',
      publisher: 'Fixture Publisher B',
      licenceStatus: 'unknown',
      searchStatus: { indexed: false, searchedLive: true, reachable: true, queryable: false, reasons: ['metadata-only'] },
    },
    {
      ...base,
      candidateId: 'cand-fixture-unreachable',
      title: 'FIXTURE — unreachable source',
      publisher: 'Fixture Publisher C',
      searchStatus: { indexed: true, searchedLive: false, reachable: false, queryable: false, reasons: ['upstream-unavailable'] },
    },
    {
      ...base,
      candidateId: 'cand-fixture-unknown',
      title: 'FIXTURE — unknown status source',
      publisher: 'Fixture Publisher D',
      licenceStatus: 'unresolved',
      searchStatus: { indexed: true, searchedLive: false, reachable: null, queryable: null, reasons: [] },
    },
  ];
  return {
    outcome: 'not-found-in-searchable-sources',
    plan: {
      operation: 'discover',
      parseVersion: 'en-1',
      slots: {},
      interpretation: 'UI FIXTURE — deterministic source facts/duplicate fixture (not live data)',
      unresolved: [],
      changes: [],
    },
    scope: {},
    answer: null,
    evidence: [],
    search: {
      indexed: true,
      searchedLive: true,
      liveOutcome: {
        searchedSources: [
          { source: 'data.gov', status: 'ok', hits: 3, added: 2, duplicates: 1 },
          { source: 'data.europa.eu', status: 'failed', hits: 0, added: 0, reason: 'upstream-unavailable' },
        ],
        duplicates: [{ recordKey: 'data.gov:duplicate-record', source: 'data.gov' }],
        failed: [{ source: 'data.europa.eu', reason: 'upstream-unavailable' }],
      },
      candidatesTotal: candidates.length,
      candidatesTruncated: false,
      candidates,
    },
    limitations: ['Deterministic UI fixture — not a live answer.'],
    thread: { version: 1, slots: {}, selectedCandidateId: null },
    replay: null,
  };
}

function buildFixtureNodeSearchResponse() {
  const why = (score) => ({
    branches: {
      lexical: { rank: 1, bm25: 1.7, matchedFields: ['label', 'description'], matchedTermCount: 2 },
      semantic: { rank: 1, cosine: 0.92, matchedConceptIds: ['measure:population'] },
      graph: { rank: 1, relation: 'sameAs', seedNodeId: 'dataset:fixture-ui-stale', viaNodeId: 'concept:population' },
    },
    rrf: { k: 60, score },
  });
  return {
    version: 1,
    tool: 'search_nodes',
    snapshot: {
      handle: 's1.idx-fixture-ui',
      snapshotId: 'idx-fixture-ui',
      indexVersion: 'fixture-v1',
      generatedAt: '2026-12-28T19:00:00.000Z',
      immutableIndexed: true,
      overlay: null,
    },
    queryHash: 'fixture-query-hash',
    results: [
      {
        nodeId: 'dataset:fixture-ui-stale',
        label: 'FIXTURE — dataset indexed from stale source',
        kind: 'dataset',
        rank: 1,
        source: 'data.gov',
        origin: 'indexed',
        labelLang: 'en',
        why: why(0.0327),
      },
      {
        nodeId: 'dataset:fixture-ui-live',
        label: 'FIXTURE — dataset found live',
        kind: 'dataset',
        rank: 2,
        source: 'data.europa.eu',
        origin: 'live',
        labelLang: 'en',
        why: why(0.0163),
      },
    ],
    page: {
      limit: 10,
      returned: 2,
      totalMatched: 2,
      totalMatchedIsLowerBound: false,
      nextCursor: null,
      truncated: false,
      capReasons: ['source-stale', 'source-failed', 'duplicate-records'],
    },
    sources: [
      {
        source: 'data.gov',
        indexed: true,
        searchedLive: false,
        indexStatus: 'stale',
        exhaustive: false,
        sampled: 120,
        catalogTotal: 500,
        harvestedAt: '2020-01-01T00:00:00.000Z',
        hits: 1,
        gaps: [
          { code: 'sample-shortfall', detail: '120 of 500 sampled' },
          { code: 'duplicate-records', recordsMerged: 3 },
        ],
        live: { status: 'not-attempted', hits: 0, added: 0, reason: null },
      },
      {
        source: 'data.europa.eu',
        indexed: false,
        searchedLive: true,
        indexStatus: 'failed',
        exhaustive: false,
        sampled: 0,
        catalogTotal: null,
        harvestedAt: null,
        hits: 1,
        gaps: [],
        live: { status: 'failed', hits: 2, added: 1, reason: 'upstream-unavailable' },
      },
      {
        source: 'open.canada.ca',
        indexed: false,
        searchedLive: true,
        indexStatus: 'skipped',
        exhaustive: false,
        sampled: 40,
        catalogTotal: 100,
        harvestedAt: null,
        hits: 0,
        gaps: [{ code: 'duplicates-merged', recordsMerged: 2 }],
        live: { status: 'ok', hits: 4, added: 0, reason: 'duplicates merged' },
      },
    ],
    gaps: ['source-stale', 'source-failed', 'duplicate-records'],
  };
}

function buildFixtureCoverageManifest() {
  const byType = {};
  for (const type of ['dimension', 'geography', 'measure', 'period', 'population', 'rowMeaning', 'unit']) {
    byType[type] = { distributionsWithEntry: 10, recordsWithEntry: 120, sameOrRelated: 12 };
  }
  const coverage = {
    byType,
    distributions: 10,
    fullSevenTypeDistributions: 10,
    fullSevenTypeRecords: 120,
    records: 120,
  };
  const gapShortfall = { source: 'data.gov', code: 'sample-shortfall', detail: '120 of 500 sampled' };
  const gapDuplicates = { source: 'data.gov', code: 'duplicate-records', recordsMerged: 3 };
  const failureFailed = { source: 'data.europa.eu', code: 'upstream-unavailable', detail: 'portal returned HTTP 503' };
  return {
    version: 1,
    tool: 'questions_manifest',
    schemaVersion: 1,
    indexVersion: 'fixture-v1',
    generatedAt: '2026-12-28T19:00:00.000Z',
    fixture: true,
    totalRecords: 120,
    ontology: { version: '1.0.0' },
    sample: { maxPerSource: 3000, seed: 'ui-fixture', strata: ['format'], targetPerPortal: 200 },
    coverage,
    mappings: {
      byType,
      sevenTypeCoverage: {
        records: coverage.records,
        distributions: coverage.distributions,
        fullSevenTypeRecords: coverage.fullSevenTypeRecords,
        fullSevenTypeDistributions: coverage.fullSevenTypeDistributions,
      },
    },
    multilingual: { preservedFields: ['title'], languages: ['en'], languageStrata: [] },
    lookup: { schemaVersion: 1, maxPostingsPerKey: null, maxShardsPerQuery: null, files: [], counts: { files: 0, conceptKeys: 0, tokenKeys: 0, cappedKeys: 0 } },
    sources: [
      {
        id: 'data.gov',
        source: 'data.gov',
        catalogUrl: 'https://catalog.data.gov/',
        apiKind: 'fixture',
        target: 200,
        records: 120,
        sampled: 120,
        catalogTotal: 500,
        exhaustive: false,
        status: 'partial',
        harvestedAt: '2020-01-01T00:00:00.000Z',
        stalenessDays: 7,
        stale: true,
        strata: [{ facet: 'format', value: 'CSV', available: 50, sampled: 20 }],
        paging: null,
        failures: [],
        gaps: [
          { code: 'sample-shortfall', detail: '120 of 500 sampled' },
          { code: 'duplicate-records', recordsMerged: 3 },
        ],
        drops: [],
        duplicates: { groups: 2, recordsMerged: 3 },
        liveSearch: null,
        metadataLicence: null,
      },
      {
        id: 'data.europa.eu',
        source: 'data.europa.eu',
        catalogUrl: 'https://data.europa.eu/',
        apiKind: 'fixture',
        target: 200,
        records: 0,
        sampled: 0,
        catalogTotal: null,
        exhaustive: false,
        status: 'failed',
        harvestedAt: null,
        stalenessDays: 7,
        stale: false,
        strata: [],
        paging: null,
        failures: [{ code: 'upstream-unavailable', detail: 'portal returned HTTP 503' }],
        gaps: [],
        drops: [],
        duplicates: null,
        liveSearch: null,
        metadataLicence: null,
      },
      {
        id: 'open.canada.ca',
        source: 'open.canada.ca',
        catalogUrl: 'https://open.canada.ca/data/en/dataset',
        apiKind: 'fixture',
        target: 200,
        records: 40,
        sampled: 40,
        catalogTotal: 100,
        exhaustive: false,
        status: 'partial',
        harvestedAt: '2026-12-20T00:00:00.000Z',
        stalenessDays: 7,
        stale: false,
        strata: [],
        paging: null,
        failures: [],
        gaps: [{ code: 'duplicate-records', recordsMerged: 1 }],
        drops: [],
        duplicates: { groups: 1, recordsMerged: 1 },
        liveSearch: null,
        metadataLicence: null,
      },
    ],
    staleSources: ['data.gov'],
    strataGaps: [{ source: 'data.gov', facet: 'format', value: 'CSV', available: 50, sampled: 20 }],
    gaps: [gapShortfall, gapDuplicates],
    failures: [failureFailed],
    coverageGaps: [gapShortfall, gapDuplicates, failureFailed],
  };
}

async function readFixtureAnswerRows(page) {
  return page.evaluate(() => {
    const turn = document.querySelector('#thread .turn');
    if (!turn) return [];
    return Array.from(turn.querySelectorAll('.answer-section table tbody tr')).map((tr) =>
      Array.from(tr.cells).map((td) => (td.textContent || '').replace(/\s+/g, ' ').trim())
    );
  });
}

async function runFixtureAnswer320(shared, ctx) {
  const { browser, BASE_URL: base } = shared;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  const rec = attachRecorder(page, base);
  let intercepted = 0;
  let requestBody = null;
  const envelope = buildFixtureAnswer320Envelope();
  await page.route(/\/dcp\/questions$/, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    intercepted += 1;
    try {
      requestBody = req.postDataJSON();
    } catch {
      requestBody = null;
    }
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
      body: fixtureNdjsonBody(envelope),
    });
  });
  const mark = rec.mark();
  try {
    await page.goto(base, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    const fixtureQuestion = '[UI FIXTURE — deterministic 320 rows] Show every cutoff-tied row';
    await page.locator('#ask-input').fill(fixtureQuestion);
    await page.locator('#ask-submit').click();
    await waitForLastTurn(page, 1, DEFAULT_TIMEOUT_MS);
    ctx.assert(intercepted === 1, 'fixture 320: /dcp/questions intercepted once (fixture, not live)', String(intercepted));
    ctx.assert(requestBody?.question === fixtureQuestion && requestBody?.stream === true, 'fixture 320: UI POSTed question in body with stream=true', JSON.stringify(requestBody));
    ctx.note('DETERMINISTIC UI FIXTURE: /dcp/questions fulfilled via Playwright route with NDJSON computed by actual src/questions/validate.js + calculate.js over the 320 tied rows from test/calculation.test.mjs:388-402. Not live data.');

    const snap = await getTurnSnapshot(page, 0);
    ctx.assert(snap && snap.status === 'done', 'fixture 320: turn completed', snap?.className);
    ctx.assert(snap?.hasAnswerTable, 'fixture 320: answer table rendered');
    ctx.assert(/320\s+rows/i.test(snap?.answerMeta || ''), 'fixture 320: result meta reports 320 rows', snap?.answerMeta);
    ctx.assert(JSON.stringify(snap?.answerHeaders) === JSON.stringify(['rank', 'name', 'count']), 'fixture 320: rank/name/count columns rendered', JSON.stringify(snap?.answerHeaders));

    const turn = page.locator('#thread .turn').first();
    const prevBtn = turn.locator('.pager button[aria-label="Previous rows"]');
    const nextBtn = turn.locator('.pager button[aria-label="Next rows"]');
    const pagerInfo = turn.locator('.pager-info');
    ctx.assert((await prevBtn.count()) === 1 && (await nextBtn.count()) === 1, 'fixture 320: real UI previous/next controls present');

    const expectedStarts = [1, 101, 201, 301];
    const expectedEnds = [100, 200, 300, 320];
    const expectedCounts = [100, 100, 100, 20];
    const collected = [];
    for (let p = 0; p < 4; p++) {
      if (p > 0) {
        ctx.assert(!(await nextBtn.isDisabled()), `fixture 320: Next enabled before page ${p + 1}`);
        await nextBtn.click();
        await page.waitForFunction(
          ({ start, end }) => {
            const info = document.querySelector('#thread .turn .pager-info')?.textContent || '';
            return info.includes(`Rows ${start}–${end} of 320`) || info.includes(`Rows ${start}-${end} of 320`);
          },
          { start: expectedStarts[p], end: expectedEnds[p] },
          { timeout: DEFAULT_TIMEOUT_MS }
        );
      }
      const rows = await readFixtureAnswerRows(page);
      ctx.assert(rows.length === expectedCounts[p], `fixture 320: page ${p + 1} shows ${expectedCounts[p]} DOM rows`, String(rows.length));
      const info = (await pagerInfo.innerText()).replace(/\s+/g, ' ').trim();
      ctx.assert(
        info.includes(`Rows ${expectedStarts[p]}–${expectedEnds[p]} of 320`) || info.includes(`Rows ${expectedStarts[p]}-${expectedEnds[p]} of 320`),
        `fixture 320: page ${p + 1} pager info correct`,
        info
      );
      ctx.assert(rows[0]?.[1] === `Name${String(p * 100).padStart(3, '0')}`, `fixture 320: page ${p + 1} starts at expected row`, JSON.stringify(rows[0]));
      if (p === 3) {
        ctx.assert((await nextBtn.isDisabled()), 'fixture 320: Next disabled on final page');
        ctx.assert(rows[rows.length - 1]?.[1] === 'Name319', 'fixture 320: final page includes last row Name319', JSON.stringify(rows[rows.length - 1]));
        ctx.assert(rows[rows.length - 1]?.[0] === '1' && rows[rows.length - 1]?.[2] === '5', 'fixture 320: last row keeps rank 1 / count 5', JSON.stringify(rows[rows.length - 1]));
      }
      collected.push(...rows);
    }

    ctx.assert(collected.length === 320, 'fixture 320: all 320 rows reached through next controls', String(collected.length));
    const names = collected.map((r) => r[1]);
    ctx.assert(new Set(names).size === 320, 'fixture 320: no duplicate or dropped rows while paging', String(new Set(names).size));
    ctx.assert(names.every((n, i) => n === `Name${String(i).padStart(3, '0')}`), 'fixture 320: every expected row present in order', `${names[0]}..${names[names.length - 1]}`);
    ctx.assert(collected.every((r) => r[0] === '1' && r[2] === '5'), 'fixture 320: all rows retain tied rank/count from calculation', JSON.stringify(collected[319]));

    // Walk back with Previous to page 1 and verify controls/state reverse correctly.
    for (let p = 2; p >= 0; p--) {
      ctx.assert(!(await prevBtn.isDisabled()), `fixture 320: Previous enabled going back to page ${p + 1}`);
      await prevBtn.click();
      await page.waitForFunction(
        ({ start, end }) => {
          const info = document.querySelector('#thread .turn .pager-info')?.textContent || '';
          return info.includes(`Rows ${start}–${end} of 320`) || info.includes(`Rows ${start}-${end} of 320`);
        },
        { start: expectedStarts[p], end: expectedEnds[p] },
        { timeout: DEFAULT_TIMEOUT_MS }
      );
      const rows = await readFixtureAnswerRows(page);
      ctx.assert(rows.length === expectedCounts[p], `fixture 320: Previous returns page ${p + 1} rows`, String(rows.length));
      ctx.assert(rows[0]?.[1] === `Name${String(p * 100).padStart(3, '0')}`, `fixture 320: Previous page ${p + 1} starts correctly`, JSON.stringify(rows[0]));
      if (p === 0) ctx.assert(await prevBtn.isDisabled(), 'fixture 320: Previous disabled on first page');
    }

    const clip = await page.evaluate(() => {
      const wrap = document.querySelector('#thread .turn .answer-section .table-wrap');
      if (!wrap) return null;
      const s = getComputedStyle(wrap);
      const table = wrap.querySelector('table');
      return {
        overflowX: s.overflowX,
        overflowY: s.overflowY,
        clientWidth: wrap.clientWidth,
        scrollWidth: wrap.scrollWidth,
        clientHeight: wrap.clientHeight,
        scrollHeight: wrap.scrollHeight,
        tableRows: table ? table.querySelectorAll('tbody tr').length : 0,
      };
    });
    ctx.assert(Boolean(clip) && ['auto', 'scroll'].includes(clip.overflowX) && ['auto', 'scroll'].includes(clip.overflowY), 'fixture 320: table region scrolls inside container (no page clipping)', JSON.stringify(clip));
    ctx.assert(clip && clip.tableRows === 100, 'fixture 320: final page-1 table still has 100 rows after prev navigation', String(clip?.tableRows));
    await layoutAndContrastCheck(ctx, page, 'fixture-320-rows');
    await shot(ctx, page, 'fixture-ui-answer-320-rows');
    checkCleanNetwork(ctx, rec, mark);
    return ctx.done();
  } finally {
    await context.close().catch(() => {});
  }
}

async function runFixtureSourceFactsCoverage(shared, ctx) {
  const { browser, BASE_URL: base } = shared;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  const rec = attachRecorder(page, base);
  const seen = { questions: null, search: null, manifest: false };
  const sourceEnvelope = buildFixtureSourceFactsEnvelope();
  const nodeSearch = buildFixtureNodeSearchResponse();
  const manifest = buildFixtureCoverageManifest();
  await page.route(/\/dcp\/questions$/, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    try {
      seen.questions = req.postDataJSON();
    } catch {
      seen.questions = null;
    }
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
      body: fixtureNdjsonBody(sourceEnvelope),
    });
  });
  await page.route(/\/dcp\/search_nodes$/, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    try {
      seen.search = req.postDataJSON();
    } catch {
      seen.search = null;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(nodeSearch),
    });
  });
  await page.route(/\/dcp\/questions\/manifest$/, async (route) => {
    seen.manifest = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(manifest),
    });
  });
  const mark = rec.mark();
  try {
    await page.goto(base, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    ctx.note('DETERMINISTIC UI FIXTURE: /dcp/questions, /dcp/search_nodes and /dcp/questions/manifest fulfilled via Playwright route in dedicated context. Not live data; live cases unaffected.');

    // Ask view: source list with four separate facts + duplicate notes.
    const fixtureQuestion = '[UI FIXTURE — deterministic source facts] Which source matches?';
    await page.locator('#ask-input').fill(fixtureQuestion);
    await page.locator('#ask-submit').click();
    await waitForLastTurn(page, 1, DEFAULT_TIMEOUT_MS);
    ctx.assert(seen.questions?.question === fixtureQuestion, 'fixture facts: UI POSTed ask question in body', JSON.stringify(seen.questions));
    const snap = await getTurnSnapshot(page, 0);
    ctx.assert(snap?.status === 'done', 'fixture facts: ask fixture turn completed', snap?.className);
    ctx.assert(snap?.candidates.length === 4, 'fixture facts: four candidate source cards rendered', String(snap?.candidates.length));

    const candFacts = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#thread .turn .cand')).map((li) => {
        const order = Array.from(li.querySelectorAll('.facts .fact')).map((f) => ({
          label: (f.querySelector('.fact-k')?.textContent || '').trim(),
          value: (f.querySelector('.fact-v')?.textContent || '').trim(),
          cls: f.className,
        }));
        const facts = Object.fromEntries(order.map((x) => [x.label, x.value]));
        return {
          title: (li.querySelector('.cand-name strong')?.textContent || '').trim(),
          facts,
          order,
          duplicates: (li.querySelector('.cand-dup')?.textContent || '').replace(/\s+/g, ' ').trim(),
          text: (li.innerText || '').replace(/\s+/g, ' ').trim(),
        };
      })
    );
    const expectedFacts = [
      { key: 'queryable', title: 'queryable source', facts: { Indexed: 'yes', 'Searched live': 'no', Reachable: 'yes', Queryable: 'yes' } },
      { key: 'live', title: 'live metadata source', facts: { Indexed: 'no', 'Searched live': 'yes', Reachable: 'yes', Queryable: 'no' } },
      { key: 'unreachable', title: 'unreachable source', facts: { Indexed: 'yes', 'Searched live': 'no', Reachable: 'no', Queryable: 'no' } },
      { key: 'unknown', title: 'unknown status source', facts: { Indexed: 'yes', 'Searched live': 'no', Reachable: 'unknown', Queryable: 'unknown' } },
    ];
    const labels = ['Indexed', 'Searched live', 'Reachable', 'Queryable'];
    for (const exp of expectedFacts) {
      const card = candFacts.find((c) => c.title.includes(exp.title));
      ctx.assert(Boolean(card), `fixture facts: candidate card present for ${exp.key}`, candFacts.map((c) => c.title).join(' | '));
      if (!card) continue;
      ctx.assert(
        card.order.length === 4 && labels.every((l) => card.facts[l] !== undefined),
        `fixture facts: ${exp.key} renders four separate fact fields`,
        JSON.stringify(card.order)
      );
      ctx.assert(
        card.order.map((x) => x.label).join(',') === labels.join(','),
        `fixture facts: ${exp.key} fact labels are Indexed, Searched live, Reachable, Queryable (not conflated)`,
        card.order.map((x) => x.label).join(',')
      );
      for (const l of labels) {
        ctx.assert(card.facts[l] === exp.facts[l], `fixture facts: ${exp.key} ${l}=${exp.facts[l]}`, card.facts[l]);
      }
      const expectedCls = { yes: 'fact-yes', no: 'fact-no', unknown: 'fact-unknown' };
      ctx.assert(
        card.order.every((x) => String(x.cls).includes(expectedCls[x.value] || 'fact-unknown')),
        `fixture facts: ${exp.key} fact status classes distinguish yes/no/unknown`,
        card.order.map((x) => `${x.label}:${x.value}:${x.cls}`).join(' | ')
      );
    }
    const queryableCard = candFacts.find((c) => c.title.includes('queryable source'));
    ctx.assert(/Also listed as:/i.test(queryableCard?.duplicates || ''), 'fixture facts: duplicate note label rendered on candidate', queryableCard?.duplicates);
    ctx.assert(/data\.gov:duplicate-record/i.test(queryableCard?.duplicates || '') && /open\.canada\.ca:mirror-record/i.test(queryableCard?.duplicates || ''), 'fixture facts: duplicate notes list both duplicate identities', queryableCard?.duplicates);
    const liveBoxText = (await page.locator('#thread .turn .live-box').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    ctx.assert(/data\.gov:\s*ok/i.test(liveBoxText) && /data\.europa\.eu:\s*failed/i.test(liveBoxText), 'fixture facts: live search outcome shows ok and failed portals', liveBoxText);
    ctx.assert(/upstream-unavailable/i.test(liveBoxText), 'fixture facts: failed live portal reason visible', liveBoxText);

    // Discover view: source list (#node-sources) and manifest coverage (#coverage-block).
    await page.locator('.navmode[data-view="discover"]').click();
    await page.waitForSelector('#view-discover:not([hidden])');
    const discoverQuery = '[UI FIXTURE — deterministic coverage] metadata graph';
    await page.locator('#node-query').fill(discoverQuery);
    const [searchResp] = await Promise.all([
      page.waitForResponse((r) => safePathname(r.url()) === '/dcp/search_nodes' && r.request().method() === 'POST', { timeout: DEFAULT_TIMEOUT_MS }),
      page.locator('#node-search-btn').click(),
    ]);
    ctx.assert(searchResp.status() === 200, 'fixture coverage: fixture search_nodes returned 200', String(searchResp.status()));
    ctx.assert(seen.search?.query === discoverQuery, 'fixture coverage: UI POSTed node query in body', JSON.stringify(seen.search));
    await page.waitForSelector('#node-results .node-hit', { timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForFunction(() => /sources in this search/i.test(document.querySelector('#node-sources')?.innerText || ''), null, { timeout: DEFAULT_TIMEOUT_MS });

    const srcRows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#node-sources .src-row')).map((li) => ({
        name: (li.querySelector('strong')?.textContent || '').trim(),
        meta: (li.querySelector('.src-meta')?.textContent || '').replace(/\s+/g, ' ').trim(),
        gap: (li.querySelector('.src-gap')?.textContent || '').replace(/\s+/g, ' ').trim(),
        text: (li.innerText || '').replace(/\s+/g, ' ').trim(),
      }))
    );
    const srcHostText = (await page.locator('#node-sources').innerText()).replace(/\s+/g, ' ').trim();
    ctx.assert(srcRows.length === 3, 'fixture coverage: #node-sources renders all three fixture sources', String(srcRows.length));
    const dg = srcRows.find((r) => r.name === 'data.gov');
    const eu = srcRows.find((r) => r.name === 'data.europa.eu');
    const ca = srcRows.find((r) => r.name === 'open.canada.ca');
    ctx.assert(Boolean(dg) && /indexed:\s*yes/i.test(dg.meta) && /searched live:\s*no/i.test(dg.meta), 'fixture coverage: #node-sources data.gov keeps indexed=yes / searched live=no separate', dg?.meta);
    ctx.assert(Boolean(dg) && /index stale/i.test(dg.meta), 'fixture coverage: #node-sources data.gov shows stale index status', dg?.meta);
    ctx.assert(Boolean(dg) && /sample-shortfall/i.test(dg.gap) && /duplicate-records/i.test(dg.gap) && /records merged:\s*3/i.test(dg.gap), 'fixture coverage: #node-sources data.gov shows coverage shortfall and duplicate-merge note', dg?.gap);
    ctx.assert(Boolean(eu) && /indexed:\s*no/i.test(eu.meta) && /searched live:\s*yes/i.test(eu.meta), 'fixture coverage: #node-sources data.europa.eu keeps indexed=no / searched live=yes separate', eu?.meta);
    ctx.assert(Boolean(eu) && /live failed/i.test(eu.meta) && /upstream-unavailable/i.test(eu.meta), 'fixture coverage: #node-sources data.europa.eu shows failed live status/reason', eu?.meta);
    ctx.assert(Boolean(ca) && /indexed:\s*no/i.test(ca.meta) && /searched live:\s*yes/i.test(ca.meta), 'fixture coverage: #node-sources open.canada.ca keeps indexed=no / searched live=yes separate', ca?.meta);
    ctx.assert(Boolean(ca) && /duplicates-merged/i.test(ca.gap) && /records merged:\s*2/i.test(ca.gap), 'fixture coverage: #node-sources open.canada.ca shows duplicate note', ca?.gap);
    ctx.assert(/Search caps and gaps:/i.test(srcHostText) && /source-stale/i.test(srcHostText) && /source-failed/i.test(srcHostText), 'fixture coverage: #node-sources shows search caps/gaps including stale and failed', srcHostText.slice(0, 300));

    const covDetails = page.locator('#coverage-block');
    if (!(await covDetails.evaluate((d) => d.open))) await covDetails.locator('summary').first().click();
    await page.waitForSelector('#coverage-block[open]', { timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForFunction(
      () => {
        const txt = document.querySelector('#coverage-body')?.innerText || '';
        return /fixture-v1/i.test(txt) && !/Loading coverage/i.test(txt);
      },
      null,
      { timeout: DEFAULT_TIMEOUT_MS }
    );
    const cov = await page.evaluate(() => ({
      open: Boolean(document.querySelector('#coverage-block')?.open),
      text: (document.querySelector('#coverage-body')?.innerText || '').replace(/\s+/g, ' ').trim(),
      rows: Array.from(document.querySelectorAll('#coverage-body .cov-row')).map((li) => ({
        name: (li.querySelector('.cov-head strong')?.textContent || '').trim(),
        status: (li.querySelector('.status-word')?.textContent || '').trim(),
        meta: (li.querySelector('.cov-meta')?.textContent || '').replace(/\s+/g, ' ').trim(),
        gap: (li.querySelector('.src-gap')?.textContent || '').replace(/\s+/g, ' ').trim(),
        text: (li.innerText || '').replace(/\s+/g, ' ').trim(),
      })),
      gaps: (document.querySelector('#coverage-body .cov-gaps')?.innerText || '').replace(/\s+/g, ' ').trim(),
    }));
    ctx.assert(seen.manifest === true, 'fixture coverage: manifest GET intercepted (fixture, not live)');
    ctx.assert(cov.open, 'fixture coverage: #coverage-block expanded');
    ctx.assert(cov.rows.length === 3, 'fixture coverage: #coverage-block renders all three manifest sources', String(cov.rows.length));
    const covDg = cov.rows.find((r) => r.name === 'data.gov');
    const covEu = cov.rows.find((r) => r.name === 'data.europa.eu');
    const covCa = cov.rows.find((r) => r.name === 'open.canada.ca');
    ctx.assert(Boolean(covDg) && /partial/i.test(covDg.status), 'fixture coverage: #coverage-block data.gov status partial', covDg?.status);
    ctx.assert(Boolean(covDg) && /120 of 500 records/i.test(covDg.meta) && /freshness window 7 days/i.test(covDg.meta) && /\bstale\b/i.test(covDg.meta), 'fixture coverage: #coverage-block data.gov shows sampled/total, freshness window and stale', covDg?.meta);
    ctx.assert(Boolean(covDg) && /sample-shortfall/i.test(covDg.gap) && /duplicate-records/i.test(covDg.gap) && /records merged:\s*3/i.test(covDg.gap), 'fixture coverage: #coverage-block data.gov shows shortfall and duplicate note', covDg?.gap);
    ctx.assert(Boolean(covEu) && /failed/i.test(covEu.status), 'fixture coverage: #coverage-block data.europa.eu status failed', covEu?.status);
    ctx.assert(Boolean(covEu) && /upstream-unavailable/i.test(covEu.text) && /HTTP 503/i.test(covEu.text), 'fixture coverage: #coverage-block data.europa.eu shows failure reason', covEu?.text);
    ctx.assert(Boolean(covCa) && /partial/i.test(covCa.status) && /duplicate-records/i.test(covCa.gap), 'fixture coverage: #coverage-block open.canada.ca shows duplicate gap', covCa?.text);
    ctx.assert(/Gaps and failures/i.test(cov.gaps) && /sample-shortfall/i.test(cov.gaps) && /upstream-unavailable/i.test(cov.gaps), 'fixture coverage: #coverage-block lists Gaps and failures', cov.gaps);
    ctx.assert(/bounded, stratified sample/i.test(cov.text) && /stale/i.test(cov.text), 'fixture coverage: #coverage-block shows sample caveat and staleness', cov.text.slice(0, 260));
    ctx.assert(/3 duplicate records merged in 2 groups/i.test(covDg?.meta || ''), 'fixture coverage: manifest reports duplicate groups and records directly', covDg?.meta);
    ctx.assert(srcRows.every(row => /data reachable: not checked/i.test(row.meta) && /data queryable: not checked/i.test(row.meta)), 'fixture coverage: catalog contact does not imply reachable or queryable data', srcHostText.slice(0, 300));

    await layoutAndContrastCheck(ctx, page, 'fixture-source-coverage');
    await shot(ctx, page, 'fixture-ui-source-facts-coverage');
    checkCleanNetwork(ctx, rec, mark);
    return ctx.done();
  } finally {
    await context.close().catch(() => {});
  }
}

const FIXTURE_RUNNERS = {
  'fixture-ui-answer-320-rows': runFixtureAnswer320,
  'fixture-ui-source-facts-coverage': runFixtureSourceFactsCoverage,
};

// ---------------------------------------------------------------------------
// Full suite
// ---------------------------------------------------------------------------

async function runFullSuite() {
  if (!isLoopbackUrl(BASE_URL)) {
    throw new Error(`BASE_URL must be a local loopback URL (no production/API probes): ${BASE_URL}`);
  }
  ensureOutDirs();
  const startedAt = nowIso();
  const { mod: pw, source: playwrightSource } = loadPlaywright();
  const { browser, launchInfo } = await launchBrowser(pw);
  const shared = {
    browser,
    BASE_URL,
    globalMetrics: {
      initialTransfer: null,
      feedbackSamples: [],
      questionDurations: [],
      progressObservations: [],
      feedbackLogs: [],
      perfEntries: new Map(),
    },
    allPages: [],
    discovery: null,
    changeSource: null,
  };

  const results = [];
  const fixtureResults = [];
  const mainCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  await mainCtx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE_ORIGIN }).catch(() => {});
  const mainPage = await mainCtx.newPage();
  mainPage.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  const mainRec = attachRecorder(mainPage, BASE_URL);
  shared.allPages.push({ name: 'main', page: mainPage, rec: mainRec });
  shared.main = { context: mainCtx, page: mainPage, rec: mainRec };

  let preflightError = null;
  try {
    await mainPage.goto(BASE_URL, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await mainPage.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
  } catch (e) {
    preflightError = e;
  }

  if (preflightError) {
    for (const def of CASE_DEFS) {
      results.push({
        id: def.id,
        title: def.title,
        status: 'blocked',
        durationMs: 0,
        checks: [],
        notes: ['Not run: local Worker unreachable.'],
        measurements: {},
        screenshot: null,
        error: `BASE_URL unreachable (${BASE_URL}): ${preflightError.message}`,
      });
    }
    const report = {
      mode: 'full',
      startedAt,
      finishedAt: nowIso(),
      baseUrl: BASE_URL,
      preflight: 'blocked',
      preflightError: preflightError.message,
      playwrightSource,
      launchInfo,
      browserVersion: browser.version(),
      cases: results,
      fixtureCases: FIXTURE_CASE_DEFS.map((def) => ({
        id: def.id,
        title: def.title,
        fixture: true,
        status: 'blocked',
        durationMs: 0,
        checks: [],
        notes: ['Not run: local Worker unreachable.'],
        measurements: {},
        screenshot: null,
        error: `BASE_URL unreachable (${BASE_URL}): ${preflightError.message}`,
      })),
    };
    writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(report, null, 2));
    await browser.close();
    printSummary(report);
    return 2;
  }

  async function runCase(def, fn) {
    const ctx = makeCaseContext(def.id);
    const t0 = Date.now();
    let res;
    try {
      res = await fn(ctx);
    } catch (e) {
      const checks = e.checks || ctx.checks;
      const status = e instanceof BlockedError ? 'blocked' : 'fail';
      const error = e instanceof BlockedError || e instanceof CaseFailure ? e.message : (e.stack || e.message);
      const out = {
        id: def.id,
        title: def.title,
        status,
        durationMs: Date.now() - t0,
        checks,
        notes: ctx.notes,
        measurements: ctx.measurements,
        screenshot: ctx.screenshot,
        error,
      };
      results.push(out);
      console.log(`[${status.toUpperCase()}] ${def.id} (${out.durationMs}ms)${error ? ` — ${String(error).slice(0, 180)}` : ''}`);
      return out;
    }
    const out = {
      id: def.id,
      title: def.title,
      status: res.status,
      durationMs: Date.now() - t0,
      checks: res.checks,
      notes: res.notes,
      measurements: res.measurements,
      screenshot: ctx.screenshot,
      error: null,
    };
    results.push(out);
    console.log(`[${out.status.toUpperCase()}] ${def.id} (${out.durationMs}ms)`);
    return out;
  }

  async function runFixtureCase(def, fn) {
    const ctx = makeCaseContext(def.id);
    const t0 = Date.now();
    let res;
    try {
      res = await fn(shared, ctx);
    } catch (e) {
      const checks = e.checks || ctx.checks;
      const status = e instanceof BlockedError ? 'blocked' : 'fail';
      const error = e instanceof BlockedError || e instanceof CaseFailure ? e.message : (e.stack || e.message);
      const out = {
        id: def.id,
        title: def.title,
        fixture: true,
        status,
        durationMs: Date.now() - t0,
        checks,
        notes: ctx.notes,
        measurements: ctx.measurements,
        screenshot: ctx.screenshot,
        error,
      };
      fixtureResults.push(out);
      console.log(`[FIXTURE ${status.toUpperCase()}] ${def.id} (${out.durationMs}ms)${error ? ` — ${String(error).slice(0, 180)}` : ''}`);
      return out;
    }
    const out = {
      id: def.id,
      title: def.title,
      fixture: true,
      status: res.status,
      durationMs: Date.now() - t0,
      checks: res.checks,
      notes: res.notes,
      measurements: res.measurements,
      screenshot: ctx.screenshot,
      error: null,
    };
    fixtureResults.push(out);
    console.log(`[FIXTURE ${out.status.toUpperCase()}] ${def.id} (${out.durationMs}ms)`);
    return out;
  }

  const defById = Object.fromEntries(CASE_DEFS.map((d) => [d.id, d]));

  await runCase(defById['bootstrap-ui-assets'], async (ctx) => {
    const mark = mainRec.mark();
    await mainPage.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await mainPage.waitForFunction(() => localStorage !== undefined && performance.getEntriesByType('resource').some((e) => e.name.endsWith('/questions.js')), null, { timeout: 10000 }).catch(() => {});
    const first = await getTurnSnapshot(mainPage, -1);
    ctx.assert(!first, 'no conversation turn exists on fresh load');
    const ui = await mainPage.evaluate(() => {
      const ask = document.querySelector('#view-ask');
      const discover = document.querySelector('#view-discover');
      const explore = document.querySelector('#view-explore');
      const navs = Array.from(document.querySelectorAll('.navmode')).map((b) => ({ view: b.dataset.view, current: b.getAttribute('aria-current') }));
      const label = document.querySelector('label[for="ask-input"]')?.textContent.trim() || '';
      const askSelects = ask ? ask.querySelectorAll('select, textarea').length : -1;
      return {
        askHidden: ask ? ask.hidden : null,
        discoverHidden: discover ? discover.hidden : null,
        exploreHidden: explore ? explore.hidden : null,
        bodyView: document.body.dataset.view,
        navs,
        label,
        askSelects,
        askInputVisible: Boolean(document.querySelector('#ask-input')?.offsetParent),
        askSubmitText: document.querySelector('#ask-submit')?.textContent.trim() || '',
        hasSidebar: Boolean(document.querySelector('#dataset-list')),
      };
    });
    ctx.assert(ui.askHidden === false && ui.bodyView === 'ask', 'fresh page shows Ask view', JSON.stringify(ui));
    ctx.assert(ui.discoverHidden === true && ui.exploreHidden === true, 'Discover/Explore hidden initially');
    ctx.assert(ui.askInputVisible, 'plain-language question box visible');
    ctx.assert(ui.askSelects === 0, 'no dataset select or SQL box in Ask view', String(ui.askSelects));
    ctx.assert(Boolean(ui.label), 'ask input has a label', ui.label);
    ctx.assert(ui.navs.length === 3 && ui.navs.some((n) => n.view === 'explore'), 'Ask/Discover/Explore navigation present', JSON.stringify(ui.navs));
    ctx.assert(ui.hasSidebar, 'catalog sidebar remains in DOM/reachable via Explore');
    const perf = await mainPage.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] || null;
      const entries = performance.getEntriesByType('resource').map((e) => ({
        name: e.name,
        path: (() => {
          try {
            return new URL(e.name).pathname;
          } catch {
            return '';
          }
        })(),
        initiatorType: e.initiatorType,
        transferSize: e.transferSize,
        encodedBodySize: e.encodedBodySize,
        decodedBodySize: e.decodedBodySize,
        duration: e.duration,
      }));
      const wanted = ['/style.css', '/app.js', '/questions.js'];
      const assets = entries.filter((e) => wanted.includes(e.path));
      const docEncoded = nav ? nav.encodedBodySize || 0 : 0;
      const docTransfer = nav ? nav.transferSize || 0 : 0;
      const encodedBytes = docEncoded + assets.reduce((s, e) => s + (e.encodedBodySize || 0), 0);
      const transferBytes = docTransfer + assets.reduce((s, e) => s + (e.transferSize || 0), 0);
      const decodedBytes = (nav ? nav.decodedBodySize || 0 : 0) + assets.reduce((s, e) => s + (e.decodedBodySize || 0), 0);
      return { nav: nav ? { transferSize: nav.transferSize, encodedBodySize: nav.encodedBodySize, decodedBodySize: nav.decodedBodySize, duration: nav.duration } : null, assets, encodedBytes, transferBytes, decodedBytes };
    });
    shared.globalMetrics.initialTransfer = perf;
    ctx.measurements.initialTransfer = { encodedBytes: perf.encodedBytes, transferBytes: perf.transferBytes, assets: perf.assets.length };
    ctx.assert(perf.assets.length >= 3, 'HTML/CSS/JS assets loaded', perf.assets.map((a) => a.path).join(','));
    await shot(ctx, mainPage, 'bootstrap-ui');
    checkCleanNetwork(ctx, mainRec, mark);
    await collectPerf(mainPage, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['answer-ns-2024'], async (ctx) => {
    const mark = mainRec.mark();
    const r = await askQuestionMouse(mainPage, ctx, QUESTIONS.ns2024, 'answer-ns-2024');
    recordQuestionMetrics(shared.globalMetrics, 'answer-ns-2024', QUESTIONS.ns2024, r);
    assertNs2024Answer(ctx, r.snap, 'NS 2024');
    await assertEvidenceComplete(ctx, mainPage, r.index, 'NS 2024 evidence', { resourceIncludes: ['data.novascotia.ca', 'emf8-vmuy'], requireTies: true });
    const evSnap = await getTurnSnapshot(mainPage, r.index);
    const kv = evSnap.evidenceItems[0]?.kv || {};
    ctx.assert(/allowed/i.test(kv['Commercial use'] || ''), 'NS licence allows commercial use', kv['Commercial use']);
    ctx.assert(/no/i.test(kv['Share-alike'] || ''), 'NS licence has no share-alike', kv['Share-alike']);
    const copyBtn = mainPage.locator('#thread .turn').nth(r.index).locator('.ev-item .copy-btn').first();
    if (await copyBtn.count()) {
      await copyBtn.click().catch(() => {});
      const toastText = await mainPage.locator('.toast').last().textContent({ timeout: 2000 }).catch(() => '');
      ctx.assert(/copied/i.test(toastText || ''), 'copyable query button confirms copy', toastText);
    } else {
      ctx.assert(false, 'copy query control exists in evidence');
    }
    ctx.assert((await mainPage.locator('#thread .turn').nth(r.index).locator('.turn-actions button', { hasText: 'Replay this answer' }).count()) > 0, 'replay action offered on answered turn');
    await layoutAndContrastCheck(ctx, mainPage, 'desktop-answer');
    await assertNoQuestionLeak(ctx, mainPage, QUESTIONS.ns2024, 'NS 2024', mainRec, { requests: mainRec.requests, expectPostBody: '/dcp/questions', queryText: QUESTIONS.ns2024 });
    await shot(ctx, mainPage, 'answer-ns-2024');
    checkCleanNetwork(ctx, mainRec, mark);
    await collectPerf(mainPage, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['followup-ns-2025'], async (ctx) => {
    const mark = mainRec.mark();
    const r = await askQuestionMouse(mainPage, ctx, QUESTIONS.ns2025Follow, 'followup-ns-2025');
    recordQuestionMetrics(shared.globalMetrics, 'followup-ns-2025', QUESTIONS.ns2025Follow, r);
    ctx.assert(/Follow-up/i.test(r.snap.label || ''), 'turn labelled Follow-up', r.snap.label);
    await assertNs2025Follow(ctx, r.snap, 'NS 2025 follow-up');
    await shot(ctx, mainPage, 'followup-ns-2025');
    checkCleanNetwork(ctx, mainRec, mark);
    return ctx.done();
  });

  await runCase(defById['followup-ns-2024'], async (ctx) => {
    const mark = mainRec.mark();
    const r = await askQuestionMouse(mainPage, ctx, QUESTIONS.ns2024Follow, 'followup-ns-2024');
    recordQuestionMetrics(shared.globalMetrics, 'followup-ns-2024', QUESTIONS.ns2024Follow, r);
    ctx.assert(/Follow-up/i.test(r.snap.label || ''), 'turn labelled Follow-up', r.snap.label);
    assertNs2024Answer(ctx, r.snap, 'NS 2024 follow-up');
    ctx.assert(/2024/.test(r.snap.scope.Period || '') || /2024/.test(r.snap.interpretation || ''), 'follow-up period changes to 2024', r.snap.scope.Period);
    ctx.assert(!/Geography:/.test(r.snap.changeLine || '') && !/Measure:/.test(r.snap.changeLine || ''), 'only period slot reported changed', r.snap.changeLine);
    await shot(ctx, mainPage, 'followup-ns-2024');
    checkCleanNetwork(ctx, mainRec, mark);
    return ctx.done();
  });

  await runCase(defById['followup-whole-us'], async (ctx) => {
    const mark = mainRec.mark();
    const r = await askQuestionMouse(mainPage, ctx, QUESTIONS.usFollow, 'followup-whole-us');
    recordQuestionMetrics(shared.globalMetrics, 'followup-whole-us', QUESTIONS.usFollow, r);
    ctx.assert(/Follow-up/i.test(r.snap.label || ''), 'turn labelled Follow-up', r.snap.label);
    if (r.snap.hasAnswerTable) {
      const geo = r.snap.scope.Geography || r.snap.interpretation || '';
      ctx.assert(/United States|US\b|national|USA/i.test(geo), 'US answer uses national geography', geo);
      ctx.assert(!/Nova Scotia|CA-NS/i.test(geo), 'US answer does not relabel Nova Scotia', geo);
      const evText = (r.snap.evidenceItems || []).map((e) => e.text).join(' ');
      ctx.assert(!/data\.novascotia\.ca|emf8-vmuy/i.test(evText), 'US answer does not reuse Nova Scotia resource', evText.slice(0, 200));
      ctx.assert(!(r.snap.answerRows.length === 5 && JSON.stringify(r.snap.answerRows).includes('Charlotte')), 'US answer is not relabelled state top list');
    } else {
      ctx.assert(Boolean(r.snap.outcomeLabel), 'US non-answer has explicit outcome label', r.snap.outcomeLabel);
      ctx.assert(!r.snap.hasAnswerSection, 'US non-answer contains no answer table');
      ctx.assert(!r.snap.clarifyQ, 'US follow-up explains non-answer rather than asking unrelated clarification', r.snap.clarifyQ);
    }
    await shot(ctx, mainPage, 'followup-whole-us');
    checkCleanNetwork(ctx, mainRec, mark);
    return ctx.done();
  });

  await runCase(defById['germany-2023'], async (ctx) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    const rec = attachRecorder(page, BASE_URL);
    shared.allPages.push({ name: 'germany', page, rec });
    const mark = rec.mark();
    await page.goto(BASE_URL, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    const r = await askQuestionMouse(page, ctx, QUESTIONS.germany, 'germany-2023');
    recordQuestionMetrics(shared.globalMetrics, 'germany-2023', QUESTIONS.germany, r);
    if (!r.snap.hasAnswerTable) {
      if (/source unavailable/i.test(r.snap.outcomeLabel || '')) {
        ctx.blocked(`Germany upstream source unavailable: ${r.snap.outcomeLabel} — ${r.snap.text.slice(0, 250)}`);
      }
      ctx.assert(false, 'Germany answer present (not a blanket refusal)', r.snap.outcomeLabel || r.snap.problemTitle || r.snap.text.slice(0, 160));
    } else {
      ctx.assert(r.snap.status === 'done', 'Germany turn completed');
      ctx.assert(/Germany/i.test(r.snap.scope.Geography || r.snap.interpretation || ''), 'Germany geography shown', r.snap.scope.Geography);
      ctx.assert(/2023|1 January 2023/i.test(r.snap.scope.Period || r.snap.interpretation || ''), '1 January 2023 period shown', r.snap.scope.Period);
      ctx.assert(r.snap.evidenceCount >= 1, 'Germany evidence present', String(r.snap.evidenceCount));
      const evText = (r.snap.evidenceItems || []).map((e) => e.text).join(' ');
      ctx.assert(/Germany|Eurostat|europa/i.test(evText), 'Germany evidence cites Germany/Eurostat/data.europa.eu', evText.slice(0, 240));
      const nums = r.snap.answerRows.flat().map((x) => Number(String(x).replace(/,/g, ''))).filter((n) => Number.isFinite(n) && n > 1000);
      ctx.assert(nums.length > 0, 'Germany answer contains a sourced population figure', JSON.stringify(r.snap.answerRows).slice(0, 160));
      await assertEvidenceComplete(ctx, page, r.index, 'Germany evidence', {
        requiredKeys: ['Publisher', 'Dataset', 'Resource', 'Retrieved', 'Period', 'Licence', 'Credit'],
        requireLimitations: false,
      });
      await shot(ctx, page, 'germany-2023');
    }
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['canada-2023'], async (ctx) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    const rec = attachRecorder(page, BASE_URL);
    shared.allPages.push({ name: 'canada', page, rec });
    const mark = rec.mark();
    await page.goto(BASE_URL, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    const r = await askQuestionMouse(page, ctx, QUESTIONS.canada, 'canada-2023');
    recordQuestionMetrics(shared.globalMetrics, 'canada-2023', QUESTIONS.canada, r);
    if (r.snap.hasAnswerTable) {
      ctx.assert(r.snap.status === 'done', 'Canada turn completed');
      ctx.assert(/Canada/i.test(r.snap.scope.Geography || r.snap.interpretation || ''), 'Canada geography shown', r.snap.scope.Geography);
      ctx.assert(/2023/.test(r.snap.scope.Period || r.snap.interpretation || ''), 'Canada 2023 period shown', r.snap.scope.Period);
      const evText = (r.snap.evidenceItems || []).map((e) => e.text).join(' ');
      ctx.assert(/Canada|StatCan|Statistics Canada/i.test(evText), 'Canada answer cites Canadian evidence', evText.slice(0, 240));
      const nums = r.snap.answerRows.flat().map((x) => Number(String(x).replace(/,/g, ''))).filter((n) => Number.isFinite(n) && n > 1000);
      ctx.assert(nums.length > 0, 'Canada answer contains sourced population figure');
    } else if (r.snap.clarifyQ) {
      ctx.assert(r.snap.status === 'done', 'Canada clarification turn completed');
      ctx.assert(/Canada/i.test(r.snap.scope.Geography || r.snap.interpretation || r.snap.text), 'clarification keeps Canada geography');
      ctx.assert(/date|reference|definition|estimate|population/i.test(r.snap.clarifyQ), 'clarification asks about reference date/definition', r.snap.clarifyQ);
      ctx.assert(!r.snap.hasAnswerTable, 'clarification shows no figure');
    } else if (/source unavailable/i.test(r.snap.outcomeLabel || '')) {
      ctx.blocked(`Canada upstream source unavailable: ${r.snap.text.slice(0, 220)}`);
    } else {
      ctx.assert(false, 'Canada answered or clarified', r.snap.outcomeLabel || r.snap.problemTitle || r.snap.text.slice(0, 160));
    }
    await shot(ctx, page, 'canada-2023');
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  let californiaState = null;
  await runCase(defById['california-refusal'], async (ctx) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    const rec = attachRecorder(page, BASE_URL);
    shared.allPages.push({ name: 'california', page, rec });
    californiaState = { context, page, rec };
    const mark = rec.mark();
    await page.goto(BASE_URL, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    const r = await askQuestionMouse(page, ctx, QUESTIONS.california, 'california-refusal');
    recordQuestionMetrics(shared.globalMetrics, 'california-refusal', QUESTIONS.california, r);
    const s = r.snap;
    ctx.assert(s.status === 'done', 'California turn completed', s.className);
    ctx.assert(!s.hasAnswerSection && !s.hasAnswerTable, 'California shows no answer table/figure');
    ctx.assert(/licence/i.test(s.outcomeLabel || '') && /not allow|ineligible/i.test(s.outcomeLabel || ''), 'outcome is ineligible licence', s.outcomeLabel);
    ctx.assert(/licen/i.test(s.text) && /unresolved|rights|general terms/i.test(s.text), 'explains unresolved rights', s.text.slice(0, 260));
    ctx.assert(/California/i.test(s.scope.Geography || s.interpretation || ''), 'geography remains California', s.scope.Geography);
    ctx.assert(!/Nova Scotia|Canada|Germany/i.test(s.scope.Geography || ''), 'no substitute geography', s.scope.Geography);
    ctx.assert(s.evidenceCount === 0, 'no evidence rows/fetched data shown', String(s.evidenceCount));
    ctx.assert(s.candidates.length >= 1, 'California candidate record remains visible', String(s.candidates.length));
    ctx.assert(s.candidates.some((c) => /California/i.test(`${c.title} ${c.publisher}`)), 'candidate names California/CHHS');
    ctx.assert(s.candidates.some((c) => /unresolved|not open|not eligible/i.test(c.licenceWord || '')), 'candidate shows unresolved licence', s.candidates.map((c) => c.licenceWord).join(' | '));
    ctx.assert(s.candidates.some((c) => /Queryable\s+(no|unknown)/i.test(c.facts || '')) && !s.candidates.some((c) => /Queryable\s+yes/i.test(c.facts || '')), 'candidate never shown as queryable', s.candidates.map((c) => c.facts).join(' | '));
    ctx.assert(!s.actionButtons.includes('Replay this answer'), 'no replay action on refusal');
    await shot(ctx, page, 'california-refusal');
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['refusal-followup-2024'], async (ctx) => {
    if (!californiaState) ctx.blocked('California refusal page unavailable from prior case');
    const { page, rec } = californiaState;
    const mark = rec.mark();
    const r = await askQuestionMouse(page, ctx, QUESTIONS.ns2024Follow, 'refusal-followup-2024');
    recordQuestionMetrics(shared.globalMetrics, 'refusal-followup-2024', QUESTIONS.ns2024Follow, r);
    const s = r.snap;
    ctx.assert(/Follow-up/i.test(s.label || ''), 'refusal follow-up labelled', s.label);
    ctx.assert(/California/i.test(s.scope.Geography || s.interpretation || ''), 'follow-up keeps California geography', s.scope.Geography);
    ctx.assert(/2024/.test(s.scope.Period || s.interpretation || ''), 'follow-up changes period to 2024', s.scope.Period);
    if (s.hasAnswerTable) {
      const evText = (s.evidenceItems || []).map((e) => e.text).join(' ');
      ctx.assert(/California/i.test(evText), 'answered follow-up uses California evidence', evText.slice(0, 200));
      ctx.assert(/2024/.test(evText) || /2024/.test(s.scope.Period || ''), 'answered follow-up is 2024-scoped');
    } else {
      ctx.assert(Boolean(s.outcomeLabel), 'non-answer follow-up has explicit outcome', s.outcomeLabel);
      ctx.assert(/licence|unavailable|unsupported|not found/i.test(s.outcomeLabel || ''), 'follow-up non-answer reason is explicit', s.outcomeLabel);
      ctx.assert(!s.hasAnswerSection, 'follow-up non-answer contains no figure/table');
    }
    await shot(ctx, page, 'refusal-followup-2024');
    checkCleanNetwork(ctx, rec, mark);
    return ctx.done();
  });

  await runCase(defById['replay-answer'], async (ctx) => {
    const mark = mainRec.mark();
    const turns = mainPage.locator('#thread .turn.status-done');
    const count = await turns.count();
    let target = null;
    for (let i = 0; i < count; i++) {
      const b = turns.nth(i).locator('.turn-actions button', { hasText: 'Replay this answer' });
      if ((await b.count()) > 0) {
        target = b.first();
        break;
      }
    }
    ctx.assert(Boolean(target), 'answered turn offers Replay this answer');
    if (!target) return ctx.done();
    const [resp] = await Promise.all([
      mainPage.waitForResponse((r) => safePathname(r.url()).startsWith('/dcp/questions/replay/') && r.request().method() === 'GET', { timeout: QUESTION_TIMEOUT_MS }),
      target.click(),
    ]);
    const body = await resp.json().catch(() => null);
    const req = resp.request();
    const url = req.url();
    ctx.assert(resp.status() === 200, 'replay endpoint returns 200', String(resp.status()));
    ctx.assert(['unchanged', 'changed', 'unavailable'].includes(body?.replayStatus), 'replay status is valid', body?.replayStatus);
    ctx.assert(Boolean(body?.originalRetrievedAt), 'replay returns original retrieval time', body?.originalRetrievedAt);
    ctx.assert(!decodeURIComponent(url).includes(QUESTIONS.ns2024), 'replay token URL contains no raw question text');
    ctx.assert(!url.includes('?'), 'replay URL has no query string', url);
    if (body?.cacheStatus != null) ctx.assert(body.cacheStatus === 'miss', 'replay bypasses cached rows', body.cacheStatus);
    if (resp.status() === 200) {
      await mainPage.waitForSelector('.replay-card', { timeout: DEFAULT_TIMEOUT_MS });
      const replayText = await mainPage.locator('.replay-card').first().innerText();
      ctx.assert(/Replay:\s*(Unchanged|Changed|Unavailable)/i.test(replayText), 'replay card shows status', replayText.slice(0, 160));
      ctx.assert(/Original retrieval/i.test(replayText), 'replay card shows original retrieval time', replayText.slice(0, 220));
    } else {
      ctx.note(`Replay endpoint returned ${resp.status()}; replay card not rendered.`);
    }
    ctx.assert(!JSON.stringify(body || {}).includes(QUESTIONS.ns2024), 'replay response body echoes no raw question text');
    await shot(ctx, mainPage, 'replay-answer');
    checkCleanNetwork(ctx, mainRec, mark);
    return ctx.done();
  });

  await runCase(defById['change-source'], async (ctx) => {
    const pagesToTry = [
      { name: 'main', page: mainPage, rec: mainRec },
      { name: 'germany', ...(shared.allPages.find((p) => p.name === 'germany') || {}) },
    ].filter((x) => x.page);
    let found = null;
    for (const p of pagesToTry) {
      const btn = p.page.locator('#thread .turn.status-done .cand button', { hasText: 'Use this source' }).first();
      if ((await btn.count()) > 0) {
        found = p;
        break;
      }
    }
    if (!found) {
      let candCount = 0;
      for (const p of pagesToTry) candCount += await p.page.locator('#thread .turn.status-done .cand').count();
      if (candCount === 0) {
        ctx.assert(false, 'candidate source list displayed for answered questions');
      }
      ctx.blocked('No unused alternate candidate source button available in current results; change-source not exercised');
    }
    const { page, rec } = found;
    const mark = rec.mark();
    const before = await page.evaluate(() => {
      const turns = Array.from(document.querySelectorAll('#thread .turn'));
      for (let i = turns.length - 1; i >= 0; i--) {
        const b = Array.from(turns[i].querySelectorAll('.cand button')).find((x) => /Use this source/i.test(x.textContent || ''));
        if (b) return { index: i, question: (turns[i].querySelector('.turn-q')?.textContent || '').trim(), scopeText: turns[i].querySelector('.scope-grid')?.innerText || '' };
      }
      return null;
    });
    ctx.assert(Boolean(before), 'alternate candidate button found in a turn');
    if (!before) ctx.blocked('No alternate candidate button could be located in the conversation');
    const btn = page.locator('#thread .turn').nth(before.index).locator('.cand button', { hasText: 'Use this source' }).first();
    const oldSnap = before ? await getTurnSnapshot(page, before.index) : null;
    const turnCount = await page.locator('#thread .turn').count();
    await btn.click();
    await waitForLastTurn(page, turnCount + 1, QUESTION_TIMEOUT_MS);
    const s = await getTurnSnapshot(page, turnCount);
    ctx.measurements.changeSource = { question: before?.question, originalScope: oldSnap?.scope, newScope: s.scope };
    ctx.assert(s.status === 'done', 'change-source completed without error', s.problemTitle || s.status);
    ctx.assert(/different source/i.test(s.label || ''), 'change-source turn labelled different source', s.label);
    ctx.assert(s.question === before?.question, 'same question text re-evaluated', `${before?.question} -> ${s.question}`);
    ctx.assert(/Same question, evaluated with a different source/i.test(s.note || ''), 'note explains same question/different source', s.note);
    const posts = rec.requests.slice(mark.requests).filter((r) => r.path === '/dcp/questions' && r.method === 'POST');
    const lastPost = posts[posts.length - 1];
    ctx.assert(Boolean(lastPost?.parsedPostData?.source?.candidateId), 'POST includes selected source.candidateId', JSON.stringify(lastPost?.parsedPostData?.source || null));
    ctx.assert(lastPost?.parsedPostData?.question === before?.question, 'POST preserves original question', lastPost?.parsedPostData?.question);
    if (oldSnap && s.scope && Object.keys(s.scope).length) {
      for (const key of ['Measure', 'Geography', 'Period', 'Filters', 'Ranking']) {
        if (oldSnap.scope[key] || s.scope[key]) {
          ctx.assert(oldSnap.scope[key] === s.scope[key], `same ${key} slot re-evaluated`, `${oldSnap.scope[key]} -> ${s.scope[key]}`);
        }
      }
    }
    ctx.assert(Boolean(s.hasAnswerTable || s.outcomeLabel), 'chosen source produces a real answer or explicit outcome', s.outcomeLabel);
    await shot(ctx, page, `change-source-${found.name}`);
    checkCleanNetwork(ctx, rec, mark);
    return ctx.done();
  });

  await runCase(defById['discovery-search'], async (ctx) => {
    const mark = (await ensureDiscoveryPage(shared, ctx)).rec.mark();
    const res = await runDiscoverySearch(shared, ctx, QUESTIONS.nodeGermany);
    const { page, rec, data, resp, postData } = res;
    ctx.assert(resp.status() === 200, 'search_nodes returns 200', String(resp.status()));
    ctx.assert(postData && postData.query === QUESTIONS.nodeGermany, 'search POST body has query only as body', JSON.stringify(postData));
    ctx.assert(resp.request().method() === 'POST', 'search_nodes uses POST');
    ctx.assert(safePathname(resp.url()) === '/dcp/search_nodes' && !resp.url().includes('?'), 'search_nodes URL has no query string', resp.url());
    ctx.assert(data.version === 1 && data.tool === 'search_nodes', 'search response tool/version', `${data.version}/${data.tool}`);
    ctx.assert(/^s1\.[a-z0-9-]{1,64}(\.[A-Za-z0-9_-]{22,64})?$/.test(data.snapshot?.handle || ''), 'snapshot handle format valid', data.snapshot?.handle);
    ctx.assert(data.snapshot?.immutableIndexed === true, 'snapshot marked immutable indexed');
    ctx.assert(Array.isArray(data.results) && data.results.length > 0, 'search returns compact hits', String(data.results?.length));
    ctx.assert(Array.isArray(data.sources) && Array.isArray(data.gaps), 'sources and gaps arrays present');
    ctx.assert(data.page && Number.isFinite(data.page.totalMatched), 'page metadata present', JSON.stringify(data.page || null));
    const allowedKinds = new Set(['concept', 'dataset', 'distribution', 'field']);
    for (const [i, hit] of (data.results || []).entries()) {
      ctx.assert(hit.nodeId && hit.label && allowedKinds.has(hit.kind), `hit ${i + 1} compact fields valid`, `${hit.nodeId}/${hit.kind}`);
      ctx.assert(hit.rank === i + 1, `hit ${i + 1} rank contiguous`, String(hit.rank));
      ctx.assert(hit.why && hit.why.rrf && hit.why.rrf.k === 60 && typeof hit.why.rrf.score === 'number', `hit ${i + 1} has RRF k=60 why`, JSON.stringify(hit.why?.rrf));
      ctx.assert(hit.why && hit.why.branches && typeof hit.why.branches === 'object', `hit ${i + 1} has branch evidence`);
      ctx.assert(!('attributes' in hit) && !('mappings' in hit) && !('relationships' in hit) && !('rows' in hit), `hit ${i + 1} is compact (no detail/rows)`);
    }
    const hasRowsKey = (() => {
      const seen = new Set();
      const walk = (o) => {
        if (!o || typeof o !== 'object' || seen.has(o)) return false;
        seen.add(o);
        if (Array.isArray(o)) return o.some(walk);
        for (const [k, v] of Object.entries(o)) {
          if (['rows', 'publisherRows'].includes(k)) return true;
          if (walk(v)) return true;
        }
        return false;
      };
      return walk(data);
    })();
    ctx.assert(!hasRowsKey, 'search response contains no publisher rows');
    const metaText = await page.locator('#node-results-meta').innerText();
    ctx.assert(/snapshot/i.test(metaText) || /idx-/i.test(metaText), 'UI displays snapshot/generated metadata', metaText.slice(0, 180));
    const whyDetails = page.locator('#node-results .why');
    ctx.assert((await whyDetails.count()) > 0, 'why details rendered per matched hit');
    if ((await whyDetails.count()) > 0) {
      const firstWhy = whyDetails.first();
      const open = await firstWhy.evaluate((d) => d.open);
      if (!open) await firstWhy.locator('summary').click();
      const whyText = await firstWhy.innerText();
      ctx.assert(/Lexical|Semantic|Graph/i.test(whyText) && /RRF k=60/i.test(whyText), 'why details expose branch + RRF evidence', whyText.slice(0, 180));
    }
    await assertNoQuestionLeak(ctx, page, QUESTIONS.nodeGermany, 'node search', rec, { requests: rec.requests, expectPostBody: '/dcp/search_nodes', queryText: QUESTIONS.nodeGermany });
    await shot(ctx, page, 'discovery-search');
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['discovery-detail-mappings'], async (ctx) => {
    const d = shared.discovery;
    if (!d || !d.searchJson) ctx.blocked('Node search results unavailable from prior case');
    const { page, rec, searchJson } = d;
    const handle = searchJson.snapshot.handle;
    const hits = searchJson.results || [];
    const mark = rec.mark();
    const priority = (h) => (h.kind === 'distribution' ? 0 : h.kind === 'dataset' ? 1 : h.kind === 'field' ? 2 : 3);
    const order = hits.map((h, i) => ({ h, i })).sort((a, b) => priority(a.h) - priority(b.h) || a.i - b.i).slice(0, 10);
    let opened = null;
    let mappingVerified = false;
    let bindingVerified = false;
    let claimVerified = false;
    let allSevenTypes = new Set(['measure', 'dimension', 'unit', 'geography', 'period', 'population', 'rowMeaning']);
    for (const { h, i } of order) {
      const { resp, body, postData } = await openNodeByHitIndex(page, i, h.nodeId, 30000);
      ctx.assert(resp.status() === 200, `get_node for ${h.kind} returns 200`, String(resp.status()));
      ctx.assert(postData?.nodeId === h.nodeId && postData?.snapshot === handle, 'get_node POST sends nodeId + snapshot handle', JSON.stringify(postData));
      ctx.assert(body.version === 1 && body.tool === 'get_node', 'get_node tool/version');
      ctx.assert(body.node?.nodeId === h.nodeId && body.node?.label && allowedKind(body.node?.kind), 'node identity/label/kind present', `${body.node?.nodeId}/${body.node?.kind}`);
      const node = body.node || {};
      const nodeText = await page.locator('#node-detail').innerText();
      ctx.assert(/Metadata/i.test(nodeText) || /Provenance/i.test(nodeText), 'node detail renders metadata/provenance sections');
      ctx.assert(/Provenance/i.test(nodeText), 'node provenance section rendered');
      const claim = node.attributes?.licenceClaim || node.attributes?.record?.licenceClaim || node.attributes?.distribution?.licenceClaim;
      if (claim) {
        const lc = claim;
        const expectedWord = lc.status === 'confirmed-open' ? /confirmed open licence/i : lc.status === 'ineligible' ? /not eligible/i : /licence unresolved/i;
        ctx.assert(expectedWord.test(nodeText), 'node detail renders source/claim status', `${lc.status}`);
        claimVerified = true;
      }
      if (node.mappings && typeof node.mappings === 'object') {
        const byType = node.mappings.byType || {};
        ctx.assert(allSevenTypes.size === 7 && Object.keys(byType).length >= 7, 'mappings include all seven types', Object.keys(byType).join(','));
        const mapHeads = await page.locator('#node-detail .mappings-section .map-type h4').allInnerTexts();
        ctx.assert(mapHeads.length === 7, 'UI renders seven mapping type sections', String(mapHeads.length));
        const mapTypes = ['Measure', 'Dimension', 'Unit', 'Geography', 'Period', 'Population covered', 'Row meaning'];
        ctx.assert(mapTypes.every((t) => mapHeads.some((h2) => h2.includes(t))), 'UI labels all seven mapping types', mapHeads.join(','));
        const entries = Object.values(byType).flat().filter(Boolean);
        ctx.assert(entries.length > 0, 'mapping entries rendered', String(entries.length));
        const mapMeta = await page.locator('#node-detail .map-meta').allInnerTexts();
        if (entries.some((e) => e.provenance)) ctx.assert(mapMeta.some((t) => /provenance:/i.test(t)), 'mapping provenance shown', mapMeta.slice(0, 200).join(' | '));
        const withBinding = entries.find((e) => e && e.binding && typeof e.binding === 'object');
        if (withBinding) {
          const bd = page.locator('#node-detail .binding-details').first();
          ctx.assert((await bd.count()) > 0, 'mapping data binding rendered');
          if ((await bd.count()) > 0) {
            const open = await bd.evaluate((x) => x.open);
            if (!open) await bd.locator('summary').first().click();
            const btext = await bd.innerText();
            ctx.assert(/Data binding/i.test(btext) && /(Source|Dataset|Distribution|Field|Field path)/i.test(btext), 'binding shows source/field details', btext.slice(0, 200));
            bindingVerified = true;
          }
        }
        mappingVerified = true;
      } else if (node.kind === 'concept') {
        ctx.assert(/Concepts carry ontology links rather than data mappings/i.test(nodeText), 'concept node explains ontology-only mappings');
      }
      const noRows = !containsKeyDeep(body, ['rows', 'publisherRows']);
      ctx.assert(noRows, 'get_node response contains no publisher rows');
      ctx.assert(body.relationships && Array.isArray(body.relationships.edges), 'relationships edges array present');
      ctx.assert(body.relationships.depth === 1 && body.relationships.recursive === false, 'direct depth-1 non-recursive relationships', `${body.relationships.depth}/${body.relationships.recursive}`);
      opened = { h, i, body, postData, nodeText };
      if (mappingVerified && bindingVerified && claimVerified) break;
    }
    ctx.assert(Boolean(opened), 'at least one node detail opened');
    ctx.assert(mappingVerified, 'mapping section verified on a dataset/distribution node');
    await shot(ctx, page, 'discovery-detail-mappings');
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    if (!bindingVerified) {
      ctx.blocked('Mappings verified but no opened node exposed a mapping column binding; binding UI not verified with current snapshot data');
    }
    if (!claimVerified) {
      ctx.blocked('Node detail verified but no opened dataset/distribution exposed licenceClaim/source claim status; claim UI not verified');
    }
    return ctx.done();
  });

  await runCase(defById['discovery-cursor-pagination'], async (ctx) => {
    const d = shared.discovery;
    if (!d || !d.searchJson) ctx.blocked('Node search results unavailable from prior case');
    const { page, rec, searchJson } = d;
    const handle = searchJson.snapshot.handle;
    const hits = searchJson.results || [];
    const mark = rec.mark();
    let verified = null;
    for (let i = 0; i < Math.min(hits.length, 8); i++) {
      const h = hits[i];
      const { body } = await openNodeByHitIndex(page, i, h.nodeId, 30000);
      const rel = body.relationships || {};
      const firstNext = rel.page?.nextCursor || null;
      if (!firstNext) continue;
      const total = rel.counts?.total;
      const collected = [];
      const seen = new Set();
      let pages = 0;
      let pageBody = body;
      let post = { nodeId: h.nodeId, snapshot: handle };
      let prevCursor = firstNext;
      let lossless = true;
      const addEdges = (edges, label) => {
        for (const e of edges) {
          const key = e.edgeId || `${e.type}|${e.from?.nodeId}|${e.to?.nodeId}`;
          if (seen.has(key)) {
            lossless = false;
            ctx.assert(false, `duplicate edge across cursor pages at ${label}`, key);
          }
          seen.add(key);
          collected.push(e);
        }
      };
      ctx.assert((rel.edges || []).length <= 100, 'initial node edge page respects 100-edge cap', String(rel.edges?.length));
      addEdges(rel.edges || [], 'initial');
      pages = 1;
      let safety = 0;
      while (prevCursor && safety < 100) {
        safety += 1;
        const more = page.locator('#rel-more');
        ctx.assert((await more.count()) > 0, 'Load next links control present when cursor exists');
        if ((await more.count()) === 0) {
          lossless = false;
          break;
        }
        const [resp] = await Promise.all([
          page.waitForResponse((r) => safePathname(r.url()) === '/dcp/get_node' && r.request().method() === 'POST', { timeout: 30000 }),
          more.first().click(),
        ]);
        const nextBody = await resp.json();
        post = resp.request().postDataJSON();
        ctx.assert(post?.cursor === prevCursor, 'next page POST sends previous cursor', `${post?.cursor?.slice(0, 20)} vs ${prevCursor?.slice(0, 20)}`);
        ctx.assert(post?.nodeId === h.nodeId && post?.snapshot === handle, 'cursor page keeps nodeId + snapshot');
        ctx.assert((nextBody.relationships?.edges || []).length <= 100, 'cursor page respects 100-edge cap', String(nextBody.relationships?.edges?.length));
        addEdges(nextBody.relationships?.edges || [], `page ${pages + 1}`);
        ctx.assert(nextBody.relationships?.counts?.total === total, 'cursor page reports same total', `${nextBody.relationships?.counts?.total} vs ${total}`);
        const nextCursor = nextBody.relationships?.page?.nextCursor || null;
        if (nextCursor) {
          ctx.assert(nextBody.relationships?.page?.pageTruncated !== false, 'truncated page discloses truncation');
        }
        pages += 1;
        prevCursor = nextCursor;
        pageBody = nextBody;
        await page.waitForFunction(
          ({ prevCount, hasNext }) => {
            const b = document.querySelector('#rel-more');
            if (!b) return !hasNext;
            if (/Loading/i.test(b.textContent || '')) return false;
            const count = document.querySelectorAll('.relationships-section .edge-list .edge:not(.unresolved)').length;
            return !hasNext || count > prevCount;
          },
          { prevCount: collected.length, hasNext: Boolean(nextCursor) },
          { timeout: 10000 }
        ).catch(() => {});
      }
      ctx.assert(lossless && collected.length === seen.size, 'all cursor pages lossless (no duplicates)', `${collected.length}/${seen.size}`);
      ctx.assert(collected.length === total, 'all directly attached relationships reached', `collected=${collected.length} total=${total}`);
      const finalText = await page.locator('#node-detail').innerText();
      const compactFinal = finalText.replace(/,/g, '');
      const showingAll = compactFinal.includes(`Showing ${collected.length} of ${total}`) || !/Load next links/i.test(finalText);
      ctx.assert(showingAll, 'UI shows all direct links reached', finalText.match(/Showing[^\n]*/)?.[0] || '');
      ctx.assert((await page.locator('#rel-more').count()) === 0 || (await page.locator('#rel-more').isDisabled()), 'Load next links exhausted after final page');
      ctx.assert(pageBody.completeness?.relationshipsComplete === true, 'relationship completeness reported true for snapshot', String(pageBody.completeness?.relationshipsComplete));
      ctx.measurements.pagination = { nodeId: h.nodeId, kind: h.kind, pages, edges: collected.length, total };
      verified = { nodeId: h.nodeId, pages, edges: collected.length, total };
      break;
    }
    if (!verified) {
      ctx.blocked('No opened node returned a relationships.nextCursor; cursor pagination could not be exercised with current snapshot results');
    }
    await shot(ctx, page, 'discovery-cursor-pagination');
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['discovery-snapshot-expired'], async (ctx) => {
    const d = shared.discovery;
    if (!d || !d.searchJson) ctx.blocked('Node search results unavailable from prior case');
    const snap = d.searchJson.snapshot || {};
    const overlay = snap.overlay;
    const { page, rec } = d;
    if (OVERLAY_WAIT_MS > 0) {
      const remaining = Date.parse(overlay?.expiresAt) - Date.now();
      if (!Number.isFinite(remaining)) ctx.blocked('Timed expiry requested but no live overlay');
      if (remaining > OVERLAY_WAIT_MS) ctx.blocked(`Live overlay exceeds requested timeout by ${remaining - OVERLAY_WAIT_MS} ms`);
      if (remaining > 0) await sleep(remaining + 1200);
    } else {
      // Exercise a stale client after an index change, without waiting fifteen minutes
      // or replacing the server response. Only the outgoing snapshot ID is changed.
      await page.route('**/dcp/get_node', async route => {
        const args = route.request().postDataJSON();
        args.snapshot = 's1.idx-v1-0000000000000000';
        await route.continue({ postData: JSON.stringify(args) });
      }, { times: 1 });
    }
    const mark = rec.mark();
    const hit = page.locator('#node-results .node-hit-btn').first();
    if ((await hit.count()) === 0) ctx.assert(false, 'search hit exists to trigger expired get_node');
    const [resp] = await Promise.all([
      page.waitForResponse((r) => safePathname(r.url()) === '/dcp/get_node' && r.request().method() === 'POST', { timeout: 30000 }),
      hit.click(),
    ]);
    const body = await resp.json().catch(() => null);
    ctx.assert(resp.status() === 409 && (body?.code === 'snapshot-expired' || /snapshot-expired/i.test(body?.type || '')), 'expired handle returns real 409 snapshot-expired', `${resp.status()} ${body?.code}`);
    await page.waitForSelector('#node-status .badge.bad', { timeout: DEFAULT_TIMEOUT_MS });
    const statusText = await page.locator('#node-status').innerText();
    ctx.assert(/snapshot-expired/i.test(statusText), 'UI shows explicit snapshot-expired badge', statusText.slice(0, 200));
    ctx.assert(/expired/i.test(statusText), 'UI explains snapshot expired', statusText.slice(0, 200));
    const rerun = page.locator('#node-status button', { hasText: 'Rerun search' });
    ctx.assert((await rerun.count()) > 0, 'UI offers Rerun search action');
    ctx.assert((await page.locator('#node-results .node-hit-btn:disabled').count()) > 0, 'stale hit buttons disabled');
    if ((await rerun.count()) > 0) {
      const [newResp] = await Promise.all([
        page.waitForResponse((r) => safePathname(r.url()) === '/dcp/search_nodes' && r.request().method() === 'POST', { timeout: 30000 }),
        rerun.first().click(),
      ]);
      ctx.assert(newResp.status() === 200, 'Rerun search succeeds', String(newResp.status()));
      await page.waitForSelector('#node-results .node-hit', { timeout: DEFAULT_TIMEOUT_MS });
      ctx.assert((await page.locator('#node-results .node-hit-btn:not([disabled])').count()) > 0, 'rerun restores enabled hits');
    }
    await shot(ctx, page, 'discovery-snapshot-expired');
    checkCleanNetwork(ctx, rec, mark, { allowStatuses: [409] });
    return ctx.done();
  });

  await runCase(defById['keyboard-desktop'], async (ctx) => {
    await runKeyboardFlow(shared, ctx, { viewport: { width: 1280, height: 900 }, name: 'keyboard-desktop' });
    return ctx.done();
  });

  await runCase(defById['keyboard-mobile-320'], async (ctx) => {
    await runKeyboardFlow(shared, ctx, { viewport: { width: 320, height: 760 }, name: 'keyboard-mobile-320' });
    return ctx.done();
  });

  await runCase(defById['overflow-mobile-390'], async (ctx) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    const rec = attachRecorder(page, BASE_URL);
    shared.allPages.push({ name: 'mobile-390', page, rec });
    const mark = rec.mark();
    await page.goto(BASE_URL, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    await layoutAndContrastCheck(ctx, page, '390-fresh');
    const r = await askQuestionMouse(page, ctx, QUESTIONS.ns2024, 'overflow-390');
    recordQuestionMetrics(shared.globalMetrics, 'overflow-mobile-390', QUESTIONS.ns2024, r);
    assertNs2024Answer(ctx, r.snap, '390 NS 2024');
    await openFirstEvidence(page, r.index);
    await layoutAndContrastCheck(ctx, page, '390-answer');
    await page.locator('.navmode[data-view="discover"]').click();
    await page.waitForSelector('#view-discover:not([hidden])');
    await page.locator('#node-query').fill(QUESTIONS.nodeGermany);
    const [searchResp] = await Promise.all([
      page.waitForResponse((x) => safePathname(x.url()) === '/dcp/search_nodes' && x.request().method() === 'POST', { timeout: 30000 }),
      page.locator('#node-search-btn').click(),
    ]);
    ctx.assert(searchResp.status() === 200, '390 discovery search returns 200', String(searchResp.status()));
    await page.waitForSelector('#node-results .node-hit', { timeout: 30000 });
    await layoutAndContrastCheck(ctx, page, '390-discover');
    await page.locator('#node-results .node-hit-btn').first().click();
    await page.waitForFunction(() => {
      const host = document.querySelector('#node-detail');
      return host && host.querySelector('.node-title') && !/Loading node/i.test(host.innerText || '');
    }, null, { timeout: 30000 });
    await layoutAndContrastCheck(ctx, page, '390-node-detail');
    await shot(ctx, page, 'overflow-mobile-390');
    checkCleanNetwork(ctx, rec, mark);
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['legacy-explorer-reload'], async (ctx) => {
    await runLegacyFlow(shared, ctx);
    return ctx.done();
  });

  await runCase(defById['network-error-retry'], async (ctx) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    const rec = attachRecorder(page, BASE_URL);
    shared.allPages.push({ name: 'network-error', page, rec });
    await page.goto(BASE_URL, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForSelector('#ask-input', { timeout: DEFAULT_TIMEOUT_MS });
    const mark = rec.mark();
    await context.setOffline(true);
    await page.locator('#ask-input').fill(QUESTIONS.ns2024);
    await armFeedbackObserver(page);
    await page.locator('#ask-submit').click();
    let sawError = false;
    try {
      await page.waitForSelector('#thread .turn.status-error .problem', { timeout: 15000 });
      sawError = true;
    } catch {
      /* asserted below */
    }
    const fb = await readFeedback(page);
    const errSnap = await getTurnSnapshot(page, 0);
    ctx.assert(sawError && errSnap?.status === 'error', 'offline request shows error state', errSnap?.status);
    ctx.assert(/Network error/i.test(errSnap?.problemTitle || ''), 'network failure explains connectivity', errSnap?.problemTitle);
    ctx.assert(!errSnap?.hasAnswerSection, 'network error shows no answer table');
    const liveText = await page.locator('#ask-live').textContent();
    ctx.assert(/Request failed/i.test(liveText || '') || (fb?.live || []).some((x) => /Request failed/i.test(x.text)), 'aria-live announces request failure', liveText);
    const retry = page.locator('#thread .turn button', { hasText: 'Try again' });
    ctx.assert((await retry.count()) > 0, 'Try again control appears');
    await context.setOffline(false);
    if ((await retry.count()) > 0) {
      const t0 = Date.now();
      await retry.first().click();
      await page.waitForFunction(
        () => {
          const turns = Array.from(document.querySelectorAll('#thread .turn'));
          if (!turns.length) return false;
          const last = turns[turns.length - 1];
          return !last.classList.contains('status-loading') && !last.classList.contains('status-error');
        },
        null,
        { timeout: QUESTION_TIMEOUT_MS }
      );
      const responseMs = Date.now() - t0;
      ctx.measurements.retryResponseMs = responseMs;
      const okSnap = await getTurnSnapshot(page, -1);
      ctx.assert(okSnap?.status === 'done', 'retry completes after connectivity restored', okSnap?.status);
      ctx.assert(Boolean(okSnap?.hasAnswerTable || okSnap?.outcomeLabel), 'retry yields real Worker answer/outcome', okSnap?.outcomeLabel || 'answer table');
      ctx.assert(!okSnap?.problemTitle, 'retry clears network error');
      globalMetricsPush(shared.globalMetrics, 'network-error-retry', QUESTIONS.ns2024, responseMs, okSnap);
    }
    await shot(ctx, page, 'network-error-retry');
    checkCleanNetwork(ctx, rec, mark, { allowOffline: true });
    await collectPerf(page, shared.globalMetrics);
    return ctx.done();
  });

  await runCase(defById['privacy-no-leak'], async (ctx) => {
    const main = shared.main;
    await assertNoQuestionLeak(ctx, main.page, QUESTIONS.ns2024, 'NS 2024 after full thread', main.rec, { requests: main.rec.requests });
    await assertNoQuestionLeak(ctx, main.page, QUESTIONS.ns2025Follow, 'NS 2025 follow-up', main.rec, { requests: main.rec.requests });
    await assertNoQuestionLeak(ctx, main.page, QUESTIONS.ns2024Follow, 'NS 2024 follow-up', main.rec, { requests: main.rec.requests });
    await assertNoQuestionLeak(ctx, main.page, QUESTIONS.usFollow, 'US follow-up', main.rec, { requests: main.rec.requests });
    ctx.assert(main.rec.requests.filter((r) => r.path === '/dcp/questions').every((r) => r.method === 'POST'), 'all /dcp/questions requests are POST');
    ctx.assert(main.rec.requests.filter((r) => r.path === '/dcp/questions').every((r) => !r.url.includes('?')), 'no /dcp/questions query string');
    if (shared.discovery) {
      await assertNoQuestionLeak(ctx, shared.discovery.page, QUESTIONS.nodeGermany, 'node search', shared.discovery.rec, { requests: shared.discovery.rec.requests });
      ctx.assert(shared.discovery.rec.requests.filter((r) => r.path === '/dcp/search_nodes' || r.path === '/dcp/get_node').every((r) => r.method === 'POST'), 'node tools use POST only');
    } else {
      ctx.note('Discovery page unavailable; node-search leak check not exercised');
    }
    for (const log of shared.globalMetrics.feedbackLogs) {
      const joined = log.texts.join(' | ');
      for (const q of [QUESTIONS.ns2024, QUESTIONS.ns2025Follow, QUESTIONS.ns2024Follow, QUESTIONS.usFollow, QUESTIONS.nodeGermany]) {
        ctx.assert(!joined.includes(q), 'progress/live text contains no raw question', `${log.caseId}: ${q.slice(0, 30)}`);
      }
    }
    return ctx.done();
  });

  await runCase(defById['timing-budgets'], async (ctx) => {
    for (const p of shared.allPages) await collectPerf(p.page, shared.globalMetrics);
    const gm = shared.globalMetrics;
    const transfer = gm.initialTransfer;
    ctx.assert(Boolean(transfer), 'initial transfer measured');
    if (transfer) {
      const bytes = transfer.encodedBytes || transfer.transferBytes || transfer.decodedBytes || 0;
      ctx.measurements.initialTransfer = { encodedBytes: transfer.encodedBytes, transferBytes: transfer.transferBytes, decodedBytes: transfer.decodedBytes, budgetBytes: 150 * 1024 };
      ctx.assert(bytes > 0 && bytes <= 150 * 1024, 'initial HTML+CSS+JS compressed transfer <= 150 KB', `${bytes} bytes`);
    }
    const feedback = gm.feedbackSamples.map((x) => x.feedbackMs).filter((x) => typeof x === 'number');
    ctx.assert(feedback.length > 0, 'primary interaction feedback measured');
    if (feedback.length) {
      const sorted = [...feedback].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      ctx.measurements.feedback = { samples: feedback.length, maxMs: Math.max(...feedback), p95Ms: p95, samplesMs: feedback };
      ctx.assert(p95 <= 200, 'primary interaction feedback p95 <= 200 ms', `${p95} ms`);
    }
    const qd = gm.questionDurations.filter((x) => x.caseId !== 'network-error-retry');
    ctx.assert(qd.length > 0, 'question end-to-end durations measured');
    if (qd.length) {
      const under = qd.filter((x) => x.ms <= 30000).length;
      const pct = under / qd.length;
      const sorted = [...qd].sort((a, b) => a.ms - b.ms);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))].ms;
      ctx.measurements.questionLatency = { count: qd.length, under30s: under, pctUnder30s: Number(pct.toFixed(3)), p95Ms: p95, maxMs: Math.max(...qd.map((x) => x.ms)) };
      ctx.assert(pct >= 0.9, '>=90% indexed/reachable questions completed <= 30 s', `${under}/${qd.length} (${(pct * 100).toFixed(1)}%)`);
      const over = qd.filter((x) => x.ms > 30000).map((x) => `${x.caseId}:${x.ms}ms`);
      if (over.length) ctx.note(`Questions over 30s: ${over.join(', ')}`);
    }
    const apiDurations = Array.from(gm.perfEntries.values())
      .map((e) => ({ ...e, path: safePathname(e.name) }))
      .filter((e) => ['/dcp/datasets', '/dcp/questions/manifest', '/dcp/search_nodes', '/dcp/get_node', '/dcp/search'].includes(e.path))
      .map((e) => e.duration)
      .filter((x) => Number.isFinite(x) && x >= 0);
    ctx.assert(apiDurations.length > 0, 'API resource timings measured');
    if (apiDurations.length) {
      const sorted = [...apiDurations].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      ctx.measurements.apiLatency = { samples: apiDurations.length, p95Ms: Math.round(p95), maxMs: Math.round(Math.max(...apiDurations)) };
      ctx.assert(p95 <= 2000, 'indexed/fast API p95 <= 2 s', `${p95.toFixed(0)} ms across ${apiDurations.length} observed UI API requests`);
    }
    const slow = gm.progressObservations.filter((x) => x.responseMs > 2000);
    const slowWithStages = slow.filter((x) => {
      const atTwo = (x.samples || []).some((s) => s.t >= 2000 && s.live && s.live.length > 0);
      return (x.stages || []).length > 0 && atTwo;
    });
    ctx.measurements.stageProgress = {
      slowRequests: slow.length,
      slowWithVisibleStages: slowWithStages.length,
      observedStageTexts: gm.progressObservations.flatMap((x) => (x.stages || []).map((s) => s.text)).slice(0, 10),
    };
    if (slow.length > 0) {
      ctx.assert(slowWithStages.length >= Math.ceil(slow.length * 0.9), 'stage progress visible after 2 s on slow requests', `${slowWithStages.length}/${slow.length}`);
    } else {
      ctx.note('All observed questions completed < 2 s; >2 s stage-progress emission not exercised (loading UI present from feedback ms)');
    }
    await collectPerf(mainPage, gm);
    return ctx.done();
  });

  // Deterministic UI fixture scenarios run after the live cases and are kept
  // out of shared.allPages / globalMetrics so timing budgets stay live-only.
  for (const def of FIXTURE_CASE_DEFS) {
    await runFixtureCase(def, FIXTURE_RUNNERS[def.id]);
  }

  const report = {
    mode: 'full',
    startedAt,
    finishedAt: nowIso(),
    baseUrl: BASE_URL,
    preflight: 'ok',
    playwrightSource,
    launchInfo,
    browserVersion: browser.version(),
    nodeVersion: process.version,
    timing: {
      initialTransfer: shared.globalMetrics.initialTransfer,
      questionDurations: shared.globalMetrics.questionDurations,
      feedbackSamples: shared.globalMetrics.feedbackSamples,
      progressObservations: shared.globalMetrics.progressObservations,
      perfEntries: Array.from(shared.globalMetrics.perfEntries.values()),
    },
    cases: results,
    fixtureCases: fixtureResults,
  };
  writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(report, null, 2));
  await browser.close();

  const allResults = [...results, ...fixtureResults];
  const failed = allResults.filter((r) => r.status === 'fail').length;
  const blocked = allResults.filter((r) => r.status === 'blocked').length;
  printSummary(report);
  if (failed > 0) return 1;
  if (blocked > 0) return 2;
  return 0;
}

function globalMetricsPush(gm, caseId, question, ms, snap) {
  gm.questionDurations.push({ caseId, question, ms, status: snap?.status || 'unknown', outcome: snap?.outcomeLabel || null });
}

function allowedKind(kind) {
  return ['concept', 'dataset', 'distribution', 'field'].includes(kind);
}

function containsKeyDeep(obj, keys) {
  const seen = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object' || seen.has(o)) return false;
    seen.add(o);
    if (Array.isArray(o)) return o.some(walk);
    for (const [k, v] of Object.entries(o)) {
      if (keys.includes(k)) return true;
      if (walk(v)) return true;
    }
    return false;
  };
  return walk(obj);
}

function printSummary(report) {
  console.log('\n=== Open Data DCP browser-check summary ===');
  console.log(`baseUrl: ${report.baseUrl} | browser: ${report.browserVersion} | playwright: ${report.playwrightSource}`);
  if (report.preflight !== 'ok') console.log(`preflight: ${report.preflight} — ${report.preflightError || ''}`);
  for (const c of report.cases) {
    const extra = c.error ? ` — ${String(c.error).slice(0, 140)}` : '';
    console.log(`${c.status.toUpperCase().padEnd(7)} ${c.id} (${c.durationMs}ms)${extra}`);
  }
  const counts = report.cases.reduce((acc, c) => {
    acc[c.status] = (acc[c.status] || 0) + 1;
    return acc;
  }, {});
  console.log(`counts: ${JSON.stringify(counts)} | output: ${OUT_DIR}`);
  if (Array.isArray(report.fixtureCases) && report.fixtureCases.length) {
    console.log('--- deterministic UI fixtures (route-intercepted; NOT live acceptance data) ---');
    for (const c of report.fixtureCases) {
      const extra = c.error ? ` — ${String(c.error).slice(0, 140)}` : '';
      console.log(`${c.status.toUpperCase().padEnd(7)} ${c.id} (${c.durationMs}ms)${extra}`);
    }
    const fcounts = report.fixtureCases.reduce((acc, c) => {
      acc[c.status] = (acc[c.status] || 0) + 1;
      return acc;
    }, {});
    console.log(`fixtureCounts: ${JSON.stringify(fcounts)}`);
  }
}

// ---------------------------------------------------------------------------
// Non-network discovery / syntax checks
// ---------------------------------------------------------------------------

async function runDiscovery() {
  ensureOutDirs();
  const checks = [];
  const add = (ok, msg, detail) => {
    checks.push({ ok: Boolean(ok), msg, ...(detail !== undefined ? { detail: String(detail) } : {}) });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}${detail !== undefined ? ` — ${detail}` : ''}`);
  };
  const major = Number((process.versions.node || '0').split('.')[0]);
  add(major >= 24, 'Node.js 24+ available', process.version);
  add(isLoopbackUrl(BASE_URL), 'BASE_URL is local loopback (no prod/API probes)', BASE_URL);

  const required = [
    'public/questions.js',
    'public/index.html',
    'public/app.js',
    'public/style.css',
    'specs/001-open-data-questions/quickstart.md',
    'scripts/browser-check.mjs',
  ];
  for (const rel of required) {
    const file = path.join(REPO_ROOT, rel);
    add(existsSync(file), `required file exists: ${rel}`);
  }
  for (const rel of ['public/questions.js', 'public/app.js', 'scripts/browser-check.mjs']) {
    const r = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, rel)], { encoding: 'utf8', timeout: 15000 });
    add(r.status === 0, `node --check passes: ${rel}`, (r.stderr || r.stdout || '').trim().slice(0, 200));
  }
  const html = await fs.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  const qjs = await fs.readFile(path.join(REPO_ROOT, 'public/questions.js'), 'utf8');
  const ajs = await fs.readFile(path.join(REPO_ROOT, 'public/app.js'), 'utf8');
  const htmlSelectors = ['id="ask-form"', 'id="ask-input"', 'id="node-search-form"', 'id="node-query"', 'id="view-ask"', 'id="view-discover"', 'id="view-explore"', 'id="dataset-list"', 'id="panel"', 'id="tab-btn-query"', 'id="tab-btn-sql"', 'id="tab-btn-json"'];
  add(htmlSelectors.every((s) => html.includes(s)), 'index.html has acceptance selectors', htmlSelectors.filter((s) => !html.includes(s)).join(','));
  const qStrings = ['/dcp/questions', '/dcp/questions/manifest', '/dcp/questions/replay/', '/dcp/search_nodes', '/dcp/get_node', 'snapshot-expired', 'startOver', 'Use this source', 'Replay this answer'];
  add(qStrings.every((s) => qjs.includes(s)), 'questions.js wires expected routes and UI controls', qStrings.filter((s) => !qjs.includes(s)).join(','));
  const aStrings = ['/dcp/search?q=', '/dcp/query', '/dcp/sql', '/dcp/open', 'dataset-list'];
  add(aStrings.every((s) => ajs.includes(s)), 'app.js keeps legacy explorer routes', aStrings.filter((s) => !ajs.includes(s)).join(','));

  let pwInfo = null;
  try {
    const { mod: pw, source } = loadPlaywright();
    pwInfo = { source };
    const { browser, launchInfo } = await launchBrowser(pw);
    pwInfo.launchInfo = launchInfo;
    pwInfo.browserVersion = browser.version();
    const page = await browser.newPage();
    await page.goto('data:text/html,<h1 id="ok">discovery</h1>');
    const got = await page.locator('#ok').textContent();
    add(got === 'discovery', 'Playwright launches Chromium and evaluates DOM without network', `${source} | ${launchInfo.mode} ${pwInfo.browserVersion}`);
    await page.close();
    await browser.close();
  } catch (e) {
    add(false, 'Playwright launch/smoke test', e.message);
  }

  const allOk = checks.every((c) => c.ok);
  const report = {
    mode: 'discover',
    startedAt: nowIso(),
    finishedAt: nowIso(),
    baseUrl: BASE_URL,
    nodeVersion: process.version,
    playwright: pwInfo,
    discoveryPassed: allOk,
    checks,
    cases: CASE_DEFS.map((d) => ({
      id: d.id,
      title: d.title,
      status: 'blocked',
      reason: 'Integration/timing not run in --check discovery mode; requires local Worker',
      checks: [],
      notes: [],
      measurements: {},
      screenshot: null,
    })),
    fixtureCases: FIXTURE_CASE_DEFS.map((d) => ({
      id: d.id,
      title: d.title,
      fixture: true,
      status: 'blocked',
      reason: 'Deterministic UI fixture not run in --check discovery mode; requires local UI assets',
      checks: [],
      notes: [],
      measurements: {},
      screenshot: null,
    })),
  };
  writeFileSync(path.join(OUT_DIR, 'discovery.json'), JSON.stringify(report, null, 2));
  console.log(`\nDiscovery ${allOk ? 'PASSED' : 'FAILED'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks; ${CASE_DEFS.length} integration/timing cases blocked (not run); ${FIXTURE_CASE_DEFS.length} deterministic UI fixtures blocked. Output: ${OUT_DIR}`);
  printSummary({ ...report, preflight: 'ok', browserVersion: pwInfo?.browserVersion || 'n/a', playwrightSource: pwInfo?.source || 'n/a', cases: report.cases.map((c) => ({ ...c, durationMs: 0, error: c.reason })), fixtureCases: report.fixtureCases.map((c) => ({ ...c, durationMs: 0, error: c.reason })) });
  return allOk ? 0 : 1;
}

// Run ONLY the clearly labeled deterministic UI fixture scenarios (fast path
// while live index/data corrections are in progress). Never runs live cases.
async function runFixtureOnlySuite() {
  if (!isLoopbackUrl(BASE_URL)) {
    throw new Error(`BASE_URL must be a local loopback URL (no production/API probes): ${BASE_URL}`);
  }
  ensureOutDirs();
  const startedAt = nowIso();
  const { mod: pw, source: playwrightSource } = loadPlaywright();
  const { browser, launchInfo } = await launchBrowser(pw);
  const shared = { browser, BASE_URL, globalMetrics: { perfEntries: new Map() } };
  const results = [];
  for (const def of FIXTURE_CASE_DEFS) {
    const ctx = makeCaseContext(def.id);
    const t0 = Date.now();
    let res;
    try {
      res = await FIXTURE_RUNNERS[def.id](shared, ctx);
    } catch (e) {
      const checks = e.checks || ctx.checks;
      const status = e instanceof BlockedError ? 'blocked' : 'fail';
      const error = e instanceof BlockedError || e instanceof CaseFailure ? e.message : (e.stack || e.message);
      const out = {
        id: def.id,
        title: def.title,
        fixture: true,
        status,
        durationMs: Date.now() - t0,
        checks,
        notes: ctx.notes,
        measurements: ctx.measurements,
        screenshot: ctx.screenshot,
        error,
      };
      results.push(out);
      console.log(`[FIXTURE ${status.toUpperCase()}] ${def.id} (${out.durationMs}ms)${error ? ` — ${String(error).slice(0, 180)}` : ''}`);
      continue;
    }
    const out = {
      id: def.id,
      title: def.title,
      fixture: true,
      status: res.status,
      durationMs: Date.now() - t0,
      checks: res.checks,
      notes: res.notes,
      measurements: res.measurements,
      screenshot: ctx.screenshot,
      error: null,
    };
    results.push(out);
    console.log(`[FIXTURE ${out.status.toUpperCase()}] ${def.id} (${out.durationMs}ms)`);
  }
  const report = {
    mode: 'fixtures-only',
    startedAt,
    finishedAt: nowIso(),
    baseUrl: BASE_URL,
    preflight: 'ok',
    note: 'Deterministic Playwright route-intercepted UI fixtures; NOT live acceptance data.',
    playwrightSource,
    launchInfo,
    browserVersion: browser.version(),
    nodeVersion: process.version,
    cases: [],
    fixtureCases: results,
  };
  writeFileSync(path.join(OUT_DIR, 'fixture-results.json'), JSON.stringify(report, null, 2));
  await browser.close();
  printSummary(report);
  const failed = results.filter((r) => r.status === 'fail').length;
  const blocked = results.filter((r) => r.status === 'blocked').length;
  if (failed > 0) return 1;
  if (blocked > 0) return 2;
  return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  if (ARGS.has('--help') || ARGS.has('-h')) {
    console.log(`Usage:
  node scripts/browser-check.mjs --check          # non-network syntax/Playwright/selector discovery
  node scripts/browser-check.mjs --fixtures-only  # deterministic UI fixtures only (no live cases)
  BASE_URL=http://127.0.0.1:8787 node scripts/browser-check.mjs
Options:
  --headed             run headed (default headless)
  --check, --discover   no-network discovery only; integration/timing stay blocked
  --fixtures-only       run only fixture-ui-* deterministic Playwright route fixtures (not live cases)
Env:
  BASE_URL             local loopback Worker URL (default http://127.0.0.1:8787)
  PLAYWRIGHT_PATH      Playwright module path (default require('playwright') then local npx cache)
  QUESTION_TIMEOUT_MS  per-question wait (default 75000)
  DCP_OVERLAY_WAIT_MS  max wait for a real live-overlay expiry test (default 0 = report blocked)
  TMPDIR               QA results/screenshots go under $TMPDIR/dcp-g2/ only`);
    return 0;
  }
  if (MODE_CHECK) return runDiscovery();
  try {
    if (ARGS.has('--fixtures-only')) return await runFixtureOnlySuite();
    return await runFullSuite();
  } catch (e) {
    console.error(`FATAL: ${e.stack || e.message}`);
    return 3;
  }
}

main().then((code) => {
  process.exitCode = code;
});
