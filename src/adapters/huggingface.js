// Hugging Face Hub dataset catalog adapter (metadata only).
// API: GET https://huggingface.co/api/datasets?search=&limit=&full=true
// Files: GET https://huggingface.co/api/datasets/{repo_id}/tree/main
//
// Optional server-side HF_TOKEN is sent only to huggingface.co. Public
// repositories work keyless; gated metadata and rate limits can use a token.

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
function textValue(v) {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v)) return v.map(textValue).filter(Boolean).join(", ");
  if (typeof v === "object") return textValue(v.en || v.name || v.label || v.title || Object.values(v)[0]);
  return String(v).trim();
}
function licenceOf(raw) {
  const card = raw?.cardData && typeof raw.cardData === "object" ? raw.cardData : {};
  const fromCard = textValue(card.license);
  if (fromCard) return fromCard;
  const tags = Array.isArray(raw?.tags) ? raw.tags : [];
  const tag = tags.find((t) => typeof t === "string" && t.toLowerCase().startsWith("license:"));
  return tag ? tag.slice(tag.indexOf(":") + 1) : "";
}
function titleOf(raw) {
  const card = raw?.cardData && typeof raw.cardData === "object" ? raw.cardData : {};
  return textValue(card.pretty_name) || textValue(card.title) || textValue(raw?.id);
}
function parseNextLink(header) {
  if (!header || typeof header !== "string") return null;
  const match = header.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
  if (!match) return null;
  try { return new URL(match[1]).toString(); } catch { return null; }
}

async function providerJson(url, q, env, timeoutMs) {
  const headers = { accept: "application/json", ...providerHeaders("huggingface", env, url) };
  const res = await fetchWithTimeout(url, { ...requestInit(q), headers, redirect: "error" }, timeoutMs);
  if (res.status === 401 || res.status === 403) {
    throw new Problem(401, "provider-auth-required", "Hugging Face authentication required",
      `Hugging Face rejected this request (HTTP ${res.status}). Configure HF_TOKEN on the server for gated metadata or rate limits.`,
      { provider: "huggingface", upstream_status: res.status, docs: PROVIDER_AUTH.huggingface.docs });
  }
  if (res.status === 429) {
    throw new Problem(429, "rate-limited", "Upstream rate limit",
      "Hugging Face asked us to slow down. Configure HF_TOKEN or retry shortly.",
      { provider: "huggingface", retry_after_seconds: Number(res.headers.get("retry-after")) || 5 });
  }
  if (!res.ok) {
    throw new Problem(502, "upstream-unavailable", "Upstream source error",
      `Hugging Face returned HTTP ${res.status}.`, { provider: "huggingface", upstream_status: res.status });
  }
  let data;
  try { data = await res.json(); } catch {
    throw new Problem(502, "upstream-unavailable", "Upstream source error", "Hugging Face did not return valid JSON.", { provider: "huggingface" });
  }
  return { data, next: parseNextLink(res.headers.get("link")) };
}

export function mapDataset(raw) {
  const id = textValue(raw?.id);
  return {
    id,
    title: titleOf(raw),
    author: textValue(raw?.author || (id.includes("/") ? id.slice(0, id.indexOf("/")) : "")),
    licence: licenceOf(raw),
    gated: typeof raw?.gated === "string" ? raw.gated !== "false" : Boolean(raw?.gated),
    private: Boolean(raw?.private),
    downloads: Number.isFinite(Number(raw?.downloads)) ? Number(raw.downloads) : null,
    likes: Number.isFinite(Number(raw?.likes)) ? Number(raw.likes) : null,
    modified: raw?.lastModified || null,
    landing: id ? `https://huggingface.co/datasets/${id}` : "https://huggingface.co/datasets",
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
  const timeoutMs = requestTimeout(q, 25000);
  const offset = q.offset || 0;
  const limit = Math.min(Math.max(1, q.limit), 100);
  const want = offset + limit;
  const qtext = qtextOf(q);
  let nextUrl = "https://huggingface.co/api/datasets?limit=100&full=true" + (qtext ? `&search=${encodeURIComponent(qtext)}` : "");
  let collected = [];
  const sources = [];
  for (let page = 0; page < 5 && nextUrl && collected.length < want; page++) {
    const { data, next } = await providerJson(nextUrl, q, env, timeoutMs);
    if (!Array.isArray(data)) {
      throw new Problem(502, "upstream-unavailable", "Upstream source error", "Hugging Face returned an invalid dataset list.", { provider: "huggingface" });
    }
    sources.push(nextUrl);
    collected = collected.concat(data.map(mapDataset).filter((row) => row.id && !row.private));
    nextUrl = next;
  }
  const sorted = sortRows(collected, q.order);
  const sliced = sorted.slice(offset, offset + limit);
  return { rows: sliced, hasMore: Boolean(nextUrl) || sorted.length > offset + sliced.length, sources };
}

export function mapFile(id, entry) {
  const path = textValue(entry?.path);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return {
    dataset: id,
    path,
    type: textValue(entry?.type) || "file",
    size: Number.isFinite(Number(entry?.size)) ? Number(entry.size) : null,
    oid: textValue(entry?.oid),
    url: path ? `https://huggingface.co/datasets/${id}/resolve/main/${encodedPath}` : "",
  };
}

async function files(view, q, env) {
  const timeoutMs = requestTimeout(q, 25000);
  const ids = collect(q.filters?.dataset, "eq", "in").map((v) => String(v).trim()).filter(Boolean);
  if (!ids.length) {
    throw new Problem(400, "invalid-query", "A files query needs a dataset id",
      "Filter dataset = '<repo_id>' (take a value from huggingface:catalog#datasets).");
  }
  const rows = [];
  const sources = [];
  for (const id of ids.slice(0, 5)) {
    if (!/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
      throw new Problem(400, "invalid-query", "Invalid Hugging Face dataset id",
        "Use the owner/name identifier from huggingface:catalog#datasets.");
    }
    const url = `https://huggingface.co/api/datasets/${id.split("/").map(encodeURIComponent).join("/")}/tree/main`;
    const { data } = await providerJson(url, q, env, timeoutMs);
    if (!Array.isArray(data)) {
      throw new Problem(502, "upstream-unavailable", "Upstream source error", "Hugging Face returned an invalid file list.", { provider: "huggingface" });
    }
    sources.push(url);
    for (const entry of data) rows.push(mapFile(id, entry));
  }
  const sorted = sortRows(rows, q.order);
  const offset = q.offset || 0;
  const sliced = sorted.slice(offset, offset + q.limit);
  return { rows: sliced, hasMore: offset + sliced.length < sorted.length, sources };
}
