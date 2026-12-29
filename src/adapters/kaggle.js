// Kaggle public dataset catalog adapter (metadata only).
// List: GET https://www.kaggle.com/api/v1/datasets/list?search=&page=
// Files: GET https://www.kaggle.com/api/v1/datasets/list/{owner}/{slug}
//
// Public listings work keyless. Optional server-side credentials
// (KAGGLE_API_TOKEN / OAuth bearer, or KAGGLE_USERNAME + KAGGLE_KEY) are sent
// only to www.kaggle.com. Private datasets are excluded from catalog results.

import { Problem } from "../lib.js";
import { fetchWithTimeout, sortRows, collect } from "./common.js";
import { providerHeaders, PROVIDER_AUTH } from "../auth/providers.js";

function requestInit(q) {
  return { fetchImpl: q?.fetchImpl, signal: q?.signal };
}
function requestTimeout(q, fallbackMs) {
  const ms = Number(q?.timeoutMs);
  return Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
}
function val(raw, key) {
  const v = raw?.[key];
  if (v != null && v !== "") return v;
  const nullable = raw?.[`${key}Nullable`];
  return nullable != null ? nullable : null;
}
function str(raw, key) {
  const v = val(raw, key);
  return typeof v === "string" ? v.trim() : (v == null ? "" : String(v));
}

async function providerJson(url, q, env, timeoutMs) {
  const headers = { accept: "application/json", ...providerHeaders("kaggle", env, url) };
  const res = await fetchWithTimeout(url, { ...requestInit(q), headers, redirect: "error" }, timeoutMs);
  if (res.status === 401 || res.status === 403) {
    throw new Problem(401, "provider-auth-required", "Kaggle authentication required",
      `Kaggle rejected this request (HTTP ${res.status}). Configure KAGGLE_API_TOKEN (or KAGGLE_USERNAME + KAGGLE_KEY) on the server.`,
      { provider: "kaggle", upstream_status: res.status, docs: PROVIDER_AUTH.kaggle.docs });
  }
  if (res.status === 429) {
    throw new Problem(429, "rate-limited", "Upstream rate limit",
      "Kaggle asked us to slow down. Configure a Kaggle token or retry shortly.",
      { provider: "kaggle", retry_after_seconds: Number(res.headers.get("retry-after")) || 5 });
  }
  if (!res.ok) {
    throw new Problem(502, "upstream-unavailable", "Upstream source error",
      `Kaggle returned HTTP ${res.status}.`, { provider: "kaggle", upstream_status: res.status });
  }
  try { return await res.json(); } catch {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", "Kaggle did not return valid JSON.", { provider: "kaggle" });
  }
}

export function mapDataset(raw) {
  const ref = str(raw, "ref");
  return {
    id: ref,
    title: str(raw, "title"),
    owner: str(raw, "ownerName"),
    licence: str(raw, "licenseName"),
    modified: val(raw, "lastUpdated") || null,
    downloads: Number.isFinite(Number(val(raw, "downloadCount"))) ? Number(val(raw, "downloadCount")) : null,
    votes: Number.isFinite(Number(val(raw, "voteCount"))) ? Number(val(raw, "voteCount")) : null,
    size_bytes: Number.isFinite(Number(val(raw, "totalBytes"))) ? Number(val(raw, "totalBytes")) : null,
    private: Boolean(val(raw, "isPrivate")),
    landing: str(raw, "url") || (ref ? `https://www.kaggle.com/datasets/${ref}` : "https://www.kaggle.com/datasets"),
  };
}

function qtextOf(q) {
  return (q.filters?.title || [])
    .filter((c) => c.op === "contains")
    .map((c) => String(c.value).trim())
    .filter(Boolean)
    .join(" ");
}

export async function run(ds, view, q, env = {}) {
  if (view.name === "files") return files(view, q, env);
  return datasets(view, q, env);
}

async function datasets(view, q, env) {
  const timeoutMs = requestTimeout(q, 30000);
  const pageSize = 20;
  const offset = q.offset || 0;
  const limit = Math.min(Math.max(1, q.limit), 100);
  const skip = offset % pageSize;
  const want = skip + limit;
  const qtext = qtextOf(q);
  let page = Math.floor(offset / pageSize) + 1;
  let collected = [];
  const sources = [];
  let exhausted = false;
  for (let guard = 0; guard < 8 && page <= 500; guard++, page++) {
    const url = new URL("https://www.kaggle.com/api/v1/datasets/list");
    url.searchParams.set("search", qtext);
    url.searchParams.set("page", String(page));
    url.searchParams.set("group", "public");
    url.searchParams.set("sortBy", "hottest");
    const data = await providerJson(url.toString(), q, env, timeoutMs);
    if (!Array.isArray(data)) {
      throw new Problem(502, "upstream-unavailable", "Upstream source error", "Kaggle returned an invalid dataset list.", { provider: "kaggle" });
    }
    sources.push(url.toString());
    const fresh = data.map(mapDataset).filter((row) => row.id && !row.private);
    collected = collected.concat(fresh);
    if (data.length < pageSize) { exhausted = true; break; }
    if (collected.length >= want) break;
  }
  const sorted = sortRows(collected, q.order);
  const sliced = sorted.slice(skip, skip + limit);
  return { rows: sliced, hasMore: !exhausted && (sorted.length > skip + sliced.length || page * pageSize >= want), sources };
}

export function mapFile(dataset, raw) {
  return {
    dataset,
    name: str(raw, "name") || str(raw, "ref"),
    description: str(raw, "description"),
    file_type: str(raw, "fileType"),
    size: Number.isFinite(Number(val(raw, "totalBytes"))) ? Number(val(raw, "totalBytes")) : null,
    modified: val(raw, "creationDate") || null,
  };
}

async function files(view, q, env) {
  const timeoutMs = requestTimeout(q, 30000);
  const ids = collect(q.filters?.dataset, "eq", "in").map((v) => String(v).trim()).filter(Boolean);
  if (!ids.length) {
    throw new Problem(400, "invalid-query", "A files query needs a dataset ref",
      "Filter dataset = '<owner>/<dataset>' (take a value from kaggle:catalog#datasets).");
  }
  const rows = [];
  const sources = [];
  for (const id of ids.slice(0, 5)) {
    if (!/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
      throw new Problem(400, "invalid-query", "Invalid Kaggle dataset ref",
        "Use the owner/dataset ref from kaggle:catalog#datasets.");
    }
    const url = `https://www.kaggle.com/api/v1/datasets/list/${id.split("/").map(encodeURIComponent).join("/")}`;
    const data = await providerJson(url, q, env, timeoutMs);
    const files = Array.isArray(data?.datasetFiles) ? data.datasetFiles : [];
    sources.push(url);
    for (const f of files) rows.push(mapFile(id, f));
  }
  const sorted = sortRows(rows, q.order);
  const offset = q.offset || 0;
  const sliced = sorted.slice(offset, offset + q.limit);
  return { rows: sliced, hasMore: offset + sliced.length < sorted.length, sources };
}
