// Shared adapter helpers: upstream fetch with a timeout, error mapping, filter matching.

import { Problem } from "../lib.js";

export const UA = "open-data-dcp-demo/0.1 (https://open-data-dcp.r-k-cook.workers.dev)";

export async function fetchWithTimeout(url, options = {}, ms = 15000) {
  const { fetchImpl = globalThis.fetch, signal: callerSignal, ...init } = options;
  const ctrl = new AbortController();
  let settled = false;
  let timer;
  let onCallerAbort;

  const abortPromise = new Promise((_, reject) => {
    const fail = (reason) => {
      if (settled) return;
      const err = new Error(reason === "timeout" ? "Upstream request timed out" : "Upstream request aborted");
      err.name = reason === "timeout" ? "TimeoutError" : "AbortError";
      err.reason = reason;
      reject(err);
      ctrl.abort();
    };
    timer = setTimeout(() => fail("timeout"), ms);
    if (callerSignal) {
      onCallerAbort = () => fail("aborted");
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  });

  try {
    const res = await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, { ...init, signal: ctrl.signal })),
      abortPromise,
    ]);
    settled = true;
    return res;
  } catch (e) {
    settled = true;
    const extra = { upstream: url };
    if (e && e.reason === "timeout") extra.reason = "timeout";
    else if (e && e.reason === "aborted") extra.reason = "aborted";
    throw new Problem(502, "upstream-unavailable", "Upstream source unavailable", `The upstream request failed or timed out: ${url}`, extra);
  } finally {
    settled = true;
    clearTimeout(timer);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
  }
}

export async function fetchJson(url, options = {}, timeoutMs = 15000) {
  const headers = { "user-agent": UA, ...(options.headers || {}) };
  const res = await fetchWithTimeout(url, { ...options, headers }, timeoutMs);
  if (res.status === 429) {
    throw new Problem(429, "rate-limited", "Upstream rate limit", "The upstream source asked us to slow down. Try again shortly.", {
      retry_after_seconds: Number(res.headers.get("retry-after")) || 5,
      upstream: url,
    });
  }
  if (!res.ok) {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", `Upstream returned HTTP ${res.status}.`, {
      upstream_status: res.status,
      upstream: url,
    });
  }
  try {
    return await res.json();
  } catch {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", "Upstream did not return valid JSON.", { upstream: url });
  }
}

export function toArr(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Values from the matching conditions on one field. */
export function collect(conds, ...ops) {
  const out = [];
  for (const c of conds || []) {
    if (!ops.length || ops.includes(c.op)) out.push(...toArr(c.value));
  }
  return out;
}

/** Numeric year matching for eq/in/gte/lte/gt/lt conditions. */
export function yearMatch(year, conds) {
  const y = Number(year);
  for (const c of conds || []) {
    if (c.op === "eq" && y !== Number(c.value)) return false;
    if (c.op === "in" && !toArr(c.value).some((v) => Number(v) === y)) return false;
    if (c.op === "gte" && !(y >= Number(c.value))) return false;
    if (c.op === "lte" && !(y <= Number(c.value))) return false;
    if (c.op === "gt" && !(y > Number(c.value))) return false;
    if (c.op === "lt" && !(y < Number(c.value))) return false;
  }
  return true;
}

/** Text matching for eq/ne/in/contains conditions. */
export function textMatch(value, conds) {
  const s = value == null ? "" : String(value);
  const lower = s.toLowerCase();
  for (const c of conds || []) {
    if (c.op === "eq" && s !== String(c.value)) return false;
    if (c.op === "ne" && s === String(c.value)) return false;
    if (c.op === "in" && !toArr(c.value).some((v) => String(v) === s)) return false;
    if (c.op === "contains" && !lower.includes(String(c.value).toLowerCase())) return false;
    if (c.op === "isNull" && (value != null) === Boolean(c.value)) return false;
  }
  return true;
}

/** Sort row objects by [{field, dir}]. Nulls last; numbers numerically. */
export function compareValues(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

export function sortRows(rows, order) {
  if (!order || !order.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { field, dir } of order) {
      const c = compareValues(a[field], b[field]);
      if (c !== 0) return dir === "desc" ? -c : c;
    }
    return 0;
  });
}

/** Loose equality across CSV strings and typed JSON values. */
function looseEq(v, cv, col) {
  if (v == null && cv == null) return true;
  if (v == null || cv == null) return false;
  if (col.type === "number" || col.type === "integer" || typeof v === "number" || typeof cv === "number") {
    const a = Number(v);
    const b = Number(cv);
    if (Number.isFinite(a) && Number.isFinite(b)) return a === b;
  }
  if (col.type === "boolean" || typeof v === "boolean" || typeof cv === "boolean") {
    const s = (x) => (typeof x === "boolean" ? x : String(x).trim().toLowerCase() === "true" ? true : String(x).trim().toLowerCase() === "false" ? false : x);
    return s(v) === s(cv);
  }
  return String(v) === String(cv);
}

/** Numeric/lexical ordering; NaN when either side is null. */
function cmpVal(v, cv, col) {
  if (v == null || cv == null) return NaN;
  if (col.type === "number" || col.type === "integer" || typeof v === "number" || typeof cv === "number") {
    return Number(v) - Number(cv);
  }
  return String(v).localeCompare(String(cv), undefined, { numeric: true, sensitivity: "base" });
}

/** In-memory filter for row objects, same operator semantics as the SQL/query language. */
export function filterRows(rows, filters, columns) {
  const byName = Object.fromEntries((columns || []).map((c) => [c.name, c]));
  let out = rows;
  for (const [field, conds] of Object.entries(filters || {})) {
    const col = byName[field];
    if (!col || !Array.isArray(conds) || !conds.length) continue;
    out = out.filter((r) => {
      const v = r[field];
      for (const c of conds) {
        const cv = c.value;
        if (c.op === "eq" && !looseEq(v, cv, col)) return false;
        if (c.op === "ne" && looseEq(v, cv, col)) return false;
        if (c.op === "in" && !(Array.isArray(cv) ? cv : [cv]).some((x) => looseEq(v, x, col))) return false;
        if (c.op === "contains" && !String(v ?? "").toLowerCase().includes(String(cv ?? "").toLowerCase())) return false;
        if (c.op === "isNull" && (v == null) !== Boolean(cv)) return false;
        if (c.op === "gt" && !(cmpVal(v, cv, col) > 0)) return false;
        if (c.op === "gte" && !(cmpVal(v, cv, col) >= 0)) return false;
        if (c.op === "lt" && !(cmpVal(v, cv, col) < 0)) return false;
        if (c.op === "lte" && !(cmpVal(v, cv, col) <= 0)) return false;
      }
      return true;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Provider authentication helpers (shared by catalog adapters)
// Auth descriptors live on registry datasets; this layer only resolves
// server-side env values and scopes headers to exact provider origins.
// ---------------------------------------------------------------------------

function firstProviderSecret(env, names) {
  for (const name of names || []) {
    const value = env && env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function providerOriginAllowed(auth, url) {
  if (!auth || !Array.isArray(auth.origins) || !auth.origins.length) return false;
  let parsed;
  try { parsed = new URL(String(url)); } catch { return false; }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return auth.origins.includes(parsed.origin);
}

/** Headers for one provider request; exact provider origins only. */
export function providerHeaders(auth, env, url) {
  if (!providerOriginAllowed(auth, url)) return {};
  const bearer = firstProviderSecret(env, auth.bearerEnv);
  if (bearer) return { authorization: `Bearer ${bearer}` };
  if (auth.basic) {
    const username = firstProviderSecret(env, auth.usernameEnv);
    const key = firstProviderSecret(env, auth.keyEnv);
    if (username && key) return { authorization: `Basic ${btoa(`${username}:${key}`)}` };
  }
  return {};
}

/** Public, value-free status for one provider auth descriptor. */
export function providerAuthStatus(auth, env = {}) {
  if (!auth || !auth.provider) return null;
  const bearer = firstProviderSecret(env, auth.bearerEnv);
  const username = firstProviderSecret(env, auth.usernameEnv);
  const key = firstProviderSecret(env, auth.keyEnv);
  const basic = Boolean(auth.basic && username && key);
  const mechanism = bearer ? "bearer" : basic ? "basic" : "none";
  return {
    provider: auth.provider,
    label: auth.label,
    configured: mechanism !== "none",
    mechanism,
    tokenEnv: auth.tokenEnv || [],
    apiOrigins: auth.origins || [],
    oauth: auth.oauth || null,
    docs: auth.docs || null,
    apiDocs: auth.apiDocs || null,
    note: auth.note || "",
  };
}

/** Aggregate status for all registry sources that declare provider auth. */
export function authCatalog(authDescriptors, env = {}) {
  const providers = (Array.isArray(authDescriptors) ? authDescriptors : [])
    .map((auth) => providerAuthStatus(auth, env))
    .filter(Boolean);
  return {
    schema: "open-data-dcp-provider-auth/1",
    policy: {
      credentials: "server-side only",
      browserTokenInput: false,
      privateDatasets: "excluded from catalog views by default",
      cache: "shared query cache; do not configure a credential that grants private rows to a multi-tenant deployment",
    },
    providers,
  };
}
