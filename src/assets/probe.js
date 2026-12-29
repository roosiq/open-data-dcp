// Safe, injectable reachability and content verification for indexed assets.
//
// This module is intentionally Node-compatible: all network and DNS work is
// performed through injected functions so verification batches and tests can
// run deterministically without live requests. URL validation, DNS/address
// checks, and redirect revalidation are delegated to src/safe-fetch.js so the
// batch verifier is never weaker than the live service.
//
// Safety model:
//   - HTTPS only, exact registered-origin allowlist on every hop.
//   - Literal/local hostnames rejected; every resolved address must be public.
//   - Redirects are followed manually, revalidated, capped at 3.
//   - A HEAD reachability probe never reads a response body.
//   - A content GET is sent only when rightsAllowed === true AND
//     originApproved === true. Pending/denied/unapproved assets make zero
//     requests in verifyContent.
//   - Retries only 429 and 5xx responses, honor Retry-After, and are bounded.
//   - Per-request timeout is 15 seconds; content is read under a 12 MiB cap.
//   - No credentials are forwarded or recorded; no rows or request bodies are
//     returned, logged, or persisted by this module.

import {
  validateFetchUrl,
  resolvePublicAddresses,
  createDohResolver,
} from "../safe-fetch.js";

export const PROBE_LIMITS = Object.freeze({
  timeoutMs: 15000,
  maxRedirects: 3,
  maxBytes: 12 * 1024 * 1024,
  maxRetries: 2,
  retryBaseMs: 500,
});

export const PROBE_USER_AGENT =
  "open-data-dcp-asset-probe/0.1 (+https://data.ryancook.name)";

const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "set-cookie",
  "host",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-api-token",
  "www-authenticate",
  "proxy-authenticate",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DEFAULT_ACCEPT_HEAD =
  "*/*";

const DEFAULT_ACCEPT_GET =
  "text/csv, text/tab-separated-values, application/json, application/geo+json, application/ld+json, text/plain;q=0.8, */*;q=0.1";

// ---------------------------------------------------------------------------
// Small result/evidence helpers
// ---------------------------------------------------------------------------

function originOrNull(raw) {
  try {
    return new URL(String(raw)).origin;
  } catch {
    return null;
  }
}

function resolveNowMs(nowOption) {
  if (nowOption === undefined || nowOption === null) return Date.now();
  const value = typeof nowOption === "function" ? nowOption() : nowOption;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : Date.now();
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : Date.now();
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : Date.now();
  }
  return Date.now();
}

function getHeader(res, name) {
  if (!res || !res.headers) return null;
  const headers = res.headers;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value === undefined || value === null ? null : String(value);
  }
  if (typeof headers === "object") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        const value = headers[key];
        return value === undefined || value === null ? null : String(value);
      }
    }
  }
  return null;
}

function sanitizeHeaders(input, method) {
  const out = {};
  if (input) {
    let entries = [];
    if (typeof input.entries === "function") {
      try {
        entries = [...input.entries()];
      } catch {
        entries = [];
      }
    } else if (typeof input === "object") {
      entries = Object.entries(input);
    }
    for (const [key, value] of entries) {
      if (value === undefined || value === null) continue;
      const lower = String(key).toLowerCase();
      if (CREDENTIAL_HEADERS.has(lower)) continue;
      const textValue = String(value);
      if (/[\r\n]/.test(lower) || /[\r\n]/.test(textValue)) continue;
      out[lower] = textValue;
    }
  }
  if (!out["user-agent"]) out["user-agent"] = PROBE_USER_AGENT;
  if (!out.accept) out.accept = method === "HEAD" ? DEFAULT_ACCEPT_HEAD : DEFAULT_ACCEPT_GET;
  return out;
}

function extractResponseHeaders(res) {
  return {
    contentType: getHeader(res, "content-type"),
    contentLength: getHeader(res, "content-length"),
    etag: getHeader(res, "etag"),
    lastModified: getHeader(res, "last-modified"),
    cacheControl: getHeader(res, "cache-control"),
    location: getHeader(res, "location"),
    retryAfter: getHeader(res, "retry-after"),
  };
}

function normalizeAllowlist(raw) {
  if (raw === undefined || raw === null) return null;
  if (raw instanceof Set) {
    const list = [...raw].map((item) => String(item).trim()).filter(Boolean);
    return list.length ? list : null;
  }
  if (typeof raw === "string") {
    const value = raw.trim();
    return value ? [value] : null;
  }
  if (!Array.isArray(raw)) return null;
  const list = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
  return list.length ? list : null;
}

function normalizeLookupResult(result) {
  if (Array.isArray(result)) {
    if (result.length && result.every((item) => item && typeof item === "object" && typeof item.address === "string")) {
      return result.map((item) => item.address);
    }
    return result;
  }
  if (result && typeof result === "object") {
    if (typeof result.address === "string") return [result.address];
    if (Array.isArray(result.addresses)) {
      return result.addresses.map((item) =>
        item && typeof item === "object" && typeof item.address === "string" ? item.address : item
      );
    }
  }
  return result;
}

function reasonFromError(err) {
  if (!err) return "blocked";
  if (err.extra && typeof err.extra.reason === "string" && err.extra.reason) return err.extra.reason;
  if (err.code === "unregistered-origin") return "unregistered-origin";
  if (err.code === "blocked-url") {
    const detail = String(err.detail || err.message || "").toLowerCase();
    if (detail.includes("only https")) return "https-only";
    if (detail.includes("valid url")) return "invalid-url";
    if (detail.includes("no hostname")) return "missing-host";
    if (detail.includes("ip-literal")) return "ip-literal";
    if (detail.includes("local and internal")) return "local-hostname";
    if (detail.includes("default https port")) return "non-default-port";
    return "blocked-url";
  }
  return typeof err.code === "string" && err.code ? err.code : "blocked";
}

function errorMessage(err) {
  if (!err) return "Blocked";
  if (typeof err.detail === "string" && err.detail) return err.detail;
  if (typeof err.message === "string" && err.message) return err.message;
  return "Blocked";
}

function normalizeOptions(target, options, method) {
  const targetObject =
    target && typeof target === "object" && !Array.isArray(target) ? target : {};
  const opts = options && typeof options === "object" ? options : {};
  const urlRaw =
    typeof target === "string"
      ? target
      : targetObject.url ?? targetObject.canonicalUrl ?? targetObject.URL ?? opts.url;

  const readGate = (name) => {
    if (Object.prototype.hasOwnProperty.call(targetObject, name)) {
      return targetObject[name] === true;
    }
    return opts[name] === true;
  };

  const rightsAllowed = readGate("rightsAllowed");
  const originApproved = readGate("originApproved");

  const fetchImpl = opts.fetchImpl || opts.fetch || globalThis.fetch;
  const lookupImpl = opts.resolve || opts.lookup || opts.dnsLookup || opts.resolveHost;
  let resolve;
  if (typeof lookupImpl === "function") {
    resolve = async (hostname, url) => normalizeLookupResult(await lookupImpl(hostname, url));
  } else if (typeof fetchImpl === "function") {
    const doh = createDohResolver(fetchImpl);
    resolve = async (hostname, url) => normalizeLookupResult(await doh(hostname, url));
  } else {
    resolve = null;
  }

  const origins = normalizeAllowlist(
    opts.origins ??
      opts.allowedOrigins ??
      opts.allowlist ??
      opts.originAllowlist ??
      targetObject.origins ??
      targetObject.allowedOrigins
  );

  const timeoutMs = Number.isFinite(Number(opts.timeoutMs))
    ? Math.max(0, Number(opts.timeoutMs))
    : PROBE_LIMITS.timeoutMs;
  // Optional in-memory raw bytes for schema profiling. Off by default; the
  // content GET path only reaches body reads after BOTH rights and origin
  // gates pass, so rawBytes can never be populated for a denied asset.
  // Callers must never log or persist the returned bytes.
  const returnBytes =
    opts.returnBytes === true || targetObject.returnBytes === true;
  const maxRedirects = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0
    ? opts.maxRedirects
    : PROBE_LIMITS.maxRedirects;
  const maxBytes = Number.isFinite(Number(opts.maxBytes))
    ? Math.max(0, Number(opts.maxBytes))
    : PROBE_LIMITS.maxBytes;
  const maxRetries = Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0
    ? opts.maxRetries
    : PROBE_LIMITS.maxRetries;
  const retryBaseMs = Number.isFinite(Number(opts.retryBaseMs))
    ? Math.max(0, Number(opts.retryBaseMs))
    : PROBE_LIMITS.retryBaseMs;

  const sleep =
    typeof opts.sleep === "function"
      ? opts.sleep
      : (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

  const now = () => resolveNowMs(opts.now);

  return {
    urlRaw: typeof urlRaw === "string" ? urlRaw : urlRaw == null ? "" : String(urlRaw),
    rightsAllowed,
    originApproved,
    fetchImpl,
    resolve,
    origins,
    timeoutMs,
    maxRedirects,
    maxBytes,
    maxRetries,
    retryBaseMs,
    returnBytes,
    sleep,
    now,
    headers: sanitizeHeaders(opts.headers, method),
  };
}

function createGuard(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  let rejectTimeout;
  const timeoutError = new Error("probe timeout");
  timeoutError.probeTimeout = true;
  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });
  // Avoid unhandled rejection when the timeout fires outside a race.
  timeoutPromise.catch(() => {});

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectTimeout(timeoutError);
    }, timeoutMs);
  }

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener?.("abort", onExternalAbort, { once: true });
  }

  function race(promise) {
    const wrapped = Promise.resolve(promise);
    wrapped.catch(() => {});
    return Promise.race([wrapped, timeoutPromise]);
  }

  return {
    controller,
    race,
    isTimedOut: () => timedOut,
    isAborted: () => Boolean(externalSignal?.aborted),
    clear() {
      if (timer) clearTimeout(timer);
      timer = null;
      if (externalSignal) externalSignal.removeEventListener?.("abort", onExternalAbort);
    },
  };
}

function baseEvidence(method, cfg, requestedUrl) {
  const rightsAllowed = cfg.rightsAllowed === true;
  const originApproved = cfg.originApproved === true;
  return {
    method,
    requestedUrl: requestedUrl || null,
    finalUrl: requestedUrl || null,
    initialOrigin: originOrNull(requestedUrl),
    finalOrigin: originOrNull(requestedUrl),
    originChanged: false,
    redirectCount: 0,
    redirectChain: [],
    redirectsChecked: [],
    dnsChecked: false,
    dnsFailClosed: true,
    literalChecked: false,
    publicAddressChecked: false,
    publicAddressOnly: true,
    allowlistEnforced: true,
    rightsAllowed,
    originApproved,
    contentAllowed: rightsAllowed && originApproved,
    attempts: 0,
    retries: [],
    retryCount: 0,
    retryAfterHonored: false,
    bodyRead: false,
    contentRead: false,
    credentialsSent: false,
    maxRedirects: cfg.maxRedirects,
    maxBytes: cfg.maxBytes,
    maxRetries: cfg.maxRetries,
    timeoutMs: cfg.timeoutMs,
    checkedAt: new Date(cfg.now()).toISOString(),
  };
}

function buildResult(status, details, evidence, mode) {
  const reachable = status === "reachable" || status === "verified";
  const ok = reachable;
  const reportReachability =
    status === "reachable"
      ? "reachable"
      : status === "blocked"
        ? "blocked"
        : status === "denied"
          ? "pending"
          : status === "timeout" || status === "rate-limited" || status === "transient-failure"
            ? "transient-failure"
            : status === "http-error"
              ? "unavailable"
              : status === "unreachable" || status === "too-many-redirects" || status === "error"
                ? "unreachable"
                : undefined;
  const reportVerification =
    mode === "content"
      ? status === "verified"
        ? "verified"
        : status === "denied"
          ? "pending"
          : status === "unsupported"
            ? "unsupported"
            : "failed"
      : undefined;

  const result = {
    ok,
    reachable,
    status,
    httpStatus: null,
    reason: null,
    ...details,
    requestedUrl: evidence.requestedUrl,
    finalUrl: evidence.finalUrl,
    finalOrigin: evidence.finalOrigin,
    originChanged: evidence.originChanged,
    redirects: evidence.redirectChain,
    redirectCount: evidence.redirectCount,
    attempts: evidence.attempts,
    retryCount: evidence.retryCount,
    evidence,
  };
  if (reportReachability) result.reachabilityStatus = reportReachability;
  if (reportVerification) result.verificationStatus = reportVerification;
  return result;
}

function serializableDetails(err) {
  return {
    code: err?.code || "probe-error",
    message: errorMessage(err),
  };
}

function parseRetryAfterMs(headerValue, nowMs) {
  if (headerValue === null || headerValue === undefined) return null;
  const text = String(headerValue).trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Math.max(0, Math.round(Number(text) * 1000));
  }
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) {
    return Math.max(0, parsed - nowMs);
  }
  return null;
}

export function parseRetryAfter(headerValue, nowMs = Date.now()) {
  return parseRetryAfterMs(headerValue, nowMs);
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

// ---------------------------------------------------------------------------
// Bounded response body reader
// ---------------------------------------------------------------------------

function toChunk(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === "string") return new TextEncoder().encode(value);
  return new Uint8Array(0);
}

function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readBodyCapped(res, maxBytes, guard) {
  const declaredRaw = getHeader(res, "content-length");
  const declared = declaredRaw === null ? NaN : Number(declaredRaw);
  if (Number.isFinite(declared) && declared > maxBytes) {
    const error = new Error(`Response is larger than ${maxBytes} bytes`);
    error.probeTooLarge = true;
    error.declaredBytes = declared;
    throw error;
  }

  const body = res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await guard.race(reader.read());
        if (done) break;
        const chunk = toChunk(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel("probe-too-large");
          } catch {
            /* ignore cancel failure */
          }
          const error = new Error(`Response is larger than ${maxBytes} bytes`);
          error.probeTooLarge = true;
          error.bytesRead = total;
          throw error;
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore lock release failure */
      }
    }
    return concatChunks(chunks, total);
  }

  if (body && typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const value of body) {
      const chunk = toChunk(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        const error = new Error(`Response is larger than ${maxBytes} bytes`);
        error.probeTooLarge = true;
        error.bytesRead = total;
        throw error;
      }
      chunks.push(chunk);
    }
    return concatChunks(chunks, total);
  }

  if (body instanceof Uint8Array || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = toChunk(body);
    if (bytes.byteLength > maxBytes) {
      const error = new Error(`Response is larger than ${maxBytes} bytes`);
      error.probeTooLarge = true;
      error.bytesRead = bytes.byteLength;
      throw error;
    }
    return bytes;
  }

  if (typeof res.arrayBuffer === "function") {
    const buffer = await guard.race(res.arrayBuffer());
    const bytes = toChunk(buffer);
    if (bytes.byteLength > maxBytes) {
      const error = new Error(`Response is larger than ${maxBytes} bytes`);
      error.probeTooLarge = true;
      error.bytesRead = bytes.byteLength;
      throw error;
    }
    return bytes;
  }

  if (typeof res.text === "function") {
    const text = await guard.race(res.text());
    const bytes = new TextEncoder().encode(String(text));
    if (bytes.byteLength > maxBytes) {
      const error = new Error(`Response is larger than ${maxBytes} bytes`);
      error.probeTooLarge = true;
      error.bytesRead = bytes.byteLength;
      throw error;
    }
    return bytes;
  }

  return new Uint8Array(0);
}

// ---------------------------------------------------------------------------
// Content-type / magic-byte classification
// ---------------------------------------------------------------------------

function parseContentTypeHeader(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return { raw: null, mime: "", charset: null };
  const parts = raw.split(";");
  const mime = (parts[0] || "").trim().toLowerCase();
  let charset = null;
  for (const part of parts.slice(1)) {
    const match = /^\s*charset\s*=\s*"?([^";]+)"?\s*$/i.exec(part);
    if (match) charset = match[1].trim().toLowerCase();
  }
  return { raw, mime, charset };
}

function declaredKindForMime(mime) {
  const type = String(mime || "").toLowerCase();
  if (!type) return "unknown";
  if (type === "text/csv" || type === "application/csv" || type === "text/comma-separated-values") {
    return "csv";
  }
  if (type === "text/tab-separated-values") return "tsv";
  if (type === "application/geo+json") return "geojson";
  if (type.includes("json")) return "json";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "application/xml" || type === "text/xml" || type.endsWith("+xml")) return "xml";
  if (type === "text/plain") return "text";
  if (type === "application/pdf") return "pdf";
  if (type === "application/zip" || type === "application/x-zip-compressed") return "zip";
  if (type === "application/gzip" || type === "application/x-gzip") return "gzip";
  if (type.includes("spreadsheetml") || type.includes("ms-excel")) return "xlsx";
  if (type.includes("msword") || type.includes("officedocument")) return "document";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  if (type === "application/octet-stream") return "binary";
  if (type.startsWith("text/")) return "text";
  return "unknown";
}

function categoryForKind(kind) {
  switch (kind) {
    case "csv":
    case "tsv":
    case "json":
      return "tabular-file";
    case "geojson":
      return "geospatial";
    case "html":
    case "pdf":
    case "xml":
    case "document":
      return "document";
    case "zip":
    case "gzip":
      return "archive";
    case "xlsx":
      return "spreadsheet";
    case "image":
    case "audio":
    case "video":
    case "binary":
    case "executable":
      return "non-tabular";
    default:
      return "unknown";
  }
}

function mimeForKind(kind) {
  switch (kind) {
    case "csv":
      return "text/csv";
    case "tsv":
      return "text/tab-separated-values";
    case "json":
    case "geojson":
      return "application/json";
    case "html":
      return "text/html";
    case "xml":
      return "application/xml";
    case "text":
      return "text/plain";
    case "pdf":
      return "application/pdf";
    case "zip":
      return "application/zip";
    case "gzip":
      return "application/gzip";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "image":
      return "image/*";
    case "audio":
      return "audio/*";
    case "video":
      return "video/*";
    case "executable":
    case "binary":
      return "application/octet-stream";
    default:
      return null;
  }
}

function kindsCompatible(declaredKind, detectedKind) {
  if (declaredKind === detectedKind) return true;
  if (declaredKind === "unknown" || declaredKind === "binary") return true;
  if (declaredKind === "text") {
    return ["text", "csv", "tsv", "json", "xml"].includes(detectedKind);
  }
  if (declaredKind === "geojson" && detectedKind === "json") return true;
  if (declaredKind === "json" && detectedKind === "geojson") return true;
  if (declaredKind === "xlsx" && detectedKind === "zip") return true;
  if (declaredKind === "zip" && detectedKind === "xlsx") return true;
  if (declaredKind === "document" && ["pdf", "html", "xml", "document"].includes(detectedKind)) return true;
  if (declaredKind === "text" && detectedKind === "text") return true;
  return false;
}

function toBytes(value) {
  if (value === null || value === undefined) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (Array.isArray(value)) {
    try {
      return Uint8Array.from(value);
    } catch {
      return new Uint8Array(0);
    }
  }
  return new Uint8Array(0);
}

function startsWithBytes(bytes, signature) {
  if (bytes.byteLength < signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[i] !== signature[i]) return false;
  }
  return true;
}

function sniffContent(bytes, declaredKind, url) {
  const length = bytes.byteLength;
  if (length === 0) {
    return { kind: "unknown", mime: null, reason: "empty", textLike: true, binary: false };
  }

  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return { kind: "pdf", mime: "application/pdf", reason: "magic:pdf", textLike: false, binary: true };
  }
  if (
    startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWithBytes(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    const headText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(length, 4096)));
    const kind = declaredKind === "xlsx" || /xl\/(?:workbook|worksheets)\//.test(headText) ? "xlsx" : "zip";
    return { kind, mime: mimeForKind(kind), reason: "magic:zip", textLike: false, binary: true };
  }
  if (startsWithBytes(bytes, [0x1f, 0x8b])) {
    return { kind: "gzip", mime: "application/gzip", reason: "magic:gzip", textLike: false, binary: true };
  }
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: "image", mime: "image/png", reason: "magic:png", textLike: false, binary: true };
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return { kind: "image", mime: "image/jpeg", reason: "magic:jpeg", textLike: false, binary: true };
  }
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return { kind: "image", mime: "image/gif", reason: "magic:gif", textLike: false, binary: true };
  }
  if (
    length >= 12 &&
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { kind: "image", mime: "image/webp", reason: "magic:webp", textLike: false, binary: true };
  }
  if (startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
    return { kind: "executable", mime: "application/octet-stream", reason: "magic:elf", textLike: false, binary: true };
  }
  if (startsWithBytes(bytes, [0x4d, 0x5a])) {
    return { kind: "executable", mime: "application/octet-stream", reason: "magic:pe", textLike: false, binary: true };
  }

  const sampleLength = Math.min(length, 1024);
  let nulBytes = 0;
  let controlBytes = 0;
  for (let i = 0; i < sampleLength; i++) {
    const byte = bytes[i];
    if (byte === 0) nulBytes++;
    else if (byte < 9 || (byte > 13 && byte < 32)) controlBytes++;
  }
  const binary = nulBytes > 0 || controlBytes > Math.max(2, Math.floor(sampleLength * 0.05));

  const headBytes = bytes.subarray(0, Math.min(length, 8192));
  let headText = new TextDecoder("utf-8", { fatal: false }).decode(headBytes);
  if (headText.charCodeAt(0) === 0xfeff) headText = headText.slice(1);
  const trimmed = headText.replace(/^\s+/, "");

  if (!binary) {
    if (
      /^<!doctype\s+html\b/i.test(trimmed) ||
      /^<html[\s>]/i.test(trimmed) ||
      /^<head[\s>]/i.test(trimmed) ||
      /^<body[\s>]/i.test(trimmed) ||
      /<html[\s>]/i.test(headText.slice(0, 1024))
    ) {
      return { kind: "html", mime: "text/html", reason: "text:html", textLike: true, binary: false };
    }
    if (/^<\?xml\b/i.test(trimmed) || /^<(?:rss|feed|wfs:|FeatureCollection|GetCapabilities|Capabilities|root)\b/i.test(trimmed)) {
      return { kind: "xml", mime: "application/xml", reason: "text:xml", textLike: true, binary: false };
    }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return { kind: "json", mime: "application/json", reason: "text:json", textLike: true, binary: false };
    }
    if (trimmed.startsWith("<")) {
      // Unknown markup is still XML-ish/document, never a CSV table.
      return { kind: "xml", mime: "application/xml", reason: "text:markup", textLike: true, binary: false };
    }
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim() !== "");
    const firstLine = lines[0] || "";
    const tabs = (firstLine.match(/\t/g) || []).length;
    const commas = (firstLine.match(/,/g) || []).length;
    const semicolons = (firstLine.match(/;/g) || []).length;
    if (tabs > 0 && tabs >= commas && tabs >= semicolons) {
      return { kind: "tsv", mime: "text/tab-separated-values", reason: "text:tsv", textLike: true, binary: false };
    }
    if (commas > 0 || semicolons > 0) {
      return { kind: "csv", mime: "text/csv", reason: "text:csv", textLike: true, binary: false };
    }
    return { kind: "text", mime: "text/plain", reason: "text:plain", textLike: true, binary: false };
  }

  return { kind: "binary", mime: "application/octet-stream", reason: "binary", textLike: false, binary: true };
}

/**
 * Classify an asset from its declared Content-Type and leading bytes.
 *
 * Accepted call shapes:
 *   classifyAsset({ contentType, bytes, headers, url })
 *   classifyAsset(contentType, bytes, { headers, url })
 *
 * Returns declared/detected kinds, effective kind/category, a strict
 * declaration/body mismatch flag, and explicit disguised-content flags such as
 * htmlAsCsv. The raw body/rows are never returned.
 */
export function classifyAsset(input, bytesOrOptions, maybeOptions) {
  let contentType;
  let bytesInput;
  let meta = {};

  if (
    (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) &&
    typeof bytesOrOptions === "string"
  ) {
    // Convenience: classifyAsset(bytes, contentType, options)
    bytesInput = input;
    contentType = bytesOrOptions;
    meta = maybeOptions && typeof maybeOptions === "object" ? maybeOptions : {};
  } else if (input && typeof input === "object" && !(input instanceof Uint8Array) && !(input instanceof ArrayBuffer) && !ArrayBuffer.isView(input)) {
    meta = input;
    contentType = input.contentType ?? (input.headers ? getHeader({ headers: input.headers }, "content-type") : null);
    bytesInput = input.bytes ?? input.body ?? input.buffer ?? input.text ?? input.data;
  } else {
    contentType = input;
    bytesInput = bytesOrOptions;
    meta = maybeOptions && typeof maybeOptions === "object" ? maybeOptions : {};
  }

  if (!contentType && meta.headers) {
    contentType = getHeader({ headers: meta.headers }, "content-type");
  }

  const parsedType = parseContentTypeHeader(contentType);
  const declaredKind = declaredKindForMime(parsedType.mime);
  const bytes = toBytes(bytesInput);
  const detected = sniffContent(bytes, declaredKind, meta.url);
  const detectedKind = detected.kind;
  const compatible = kindsCompatible(declaredKind, detectedKind);
  const mismatch = !compatible;
  const htmlAsCsv = declaredKind === "csv" && detectedKind === "html";
  const htmlAsTsv = declaredKind === "tsv" && detectedKind === "html";
  const disguisedAsData =
    detectedKind === "html" && ["csv", "tsv", "json", "geojson", "xml"].includes(declaredKind);
  const isTabular = ["csv", "tsv", "json", "geojson"].includes(detectedKind);

  let message;
  if (htmlAsCsv) {
    message = "Declared as CSV but body is HTML";
  } else if (htmlAsTsv) {
    message = "Declared as TSV but body is HTML";
  } else if (disguisedAsData) {
    message = `Declared as ${declaredKind} but body is HTML`;
  } else if (mismatch) {
    message = `Declared ${declaredKind} but detected ${detectedKind}`;
  } else {
    message = `Detected ${detectedKind}`;
  }

  return {
    declared: {
      contentType: parsedType.raw,
      mime: parsedType.mime || null,
      kind: declaredKind,
      charset: parsedType.charset,
    },
    detected: {
      kind: detectedKind,
      mime: detected.mime,
      reason: detected.reason,
    },
    declaredType: parsedType.raw,
    declaredKind,
    declaredMime: parsedType.mime || null,
    detectedType: detected.mime,
    detectedKind,
    detectedReason: detected.reason,
    kind: detectedKind,
    contentType: detected.mime,
    category: categoryForKind(detectedKind),
    classification: categoryForKind(detectedKind),
    mismatch,
    compatible,
    htmlAsCsv,
    htmlAsTsv,
    disguisedAsData,
    isHtml: detectedKind === "html",
    isCsv: detectedKind === "csv",
    isTsv: detectedKind === "tsv",
    isJson: detectedKind === "json" || detectedKind === "geojson",
    isTabular,
    safeToParseAsTable: isTabular && !mismatch && !detected.binary,
    binary: detected.binary,
    textLike: detected.textLike,
    bytes: bytes.byteLength,
    message,
  };
}

// ---------------------------------------------------------------------------
// Core probe loop
// ---------------------------------------------------------------------------

async function runProbe(target, options, { method, readContent }) {
  const cfg = normalizeOptions(target, options, method);
  const evidence = baseEvidence(method, cfg, cfg.urlRaw || null);

  const deny = (reason) => {
    evidence.checkedAt = new Date(cfg.now()).toISOString();
    const details = {
      httpStatus: null,
      reason,
      gates: {
        rightsAllowed: cfg.rightsAllowed,
        originApproved: cfg.originApproved,
      },
      zeroContentRequest: true,
    };
    if (readContent) {
      const result = buildResult("denied", details, evidence, "content");
      result.verificationStatus = "pending";
      return result;
    }
    return buildResult("denied", details, evidence, "reachability");
  };

  // Content reads require BOTH explicit gates, checked before any network work.
  if (readContent && !(cfg.rightsAllowed === true && cfg.originApproved === true)) {
    const reason = !cfg.rightsAllowed ? "rights-not-allowed" : "origin-not-approved";
    return deny(reason);
  }

  if (!cfg.urlRaw || !cfg.urlRaw.trim()) {
    return buildResult("blocked", { reason: "missing-url", message: "A target URL is required." }, evidence, readContent ? "content" : "reachability");
  }

  if (!cfg.origins) {
    return buildResult(
      "blocked",
      { reason: "missing-allowlist", message: "An explicit registered-origin allowlist is required." },
      evidence,
      readContent ? "content" : "reachability"
    );
  }

  if (typeof cfg.fetchImpl !== "function") {
    return buildResult(
      "error",
      { reason: "missing-fetch", message: "No fetch implementation is available." },
      evidence,
      readContent ? "content" : "reachability"
    );
  }

  if (typeof cfg.resolve !== "function") {
    return buildResult(
      "blocked",
      { reason: "missing-dns-resolver", message: "A DNS resolver or lookup function is required." },
      evidence,
      readContent ? "content" : "reachability"
    );
  }

  let currentUrl;
  try {
    const parsed = validateFetchUrl(cfg.urlRaw, cfg.origins, { requireRegistered: true });
    const clean = new URL(parsed.href);
    clean.hash = "";
    currentUrl = clean;
  } catch (err) {
    evidence.checkedAt = new Date(cfg.now()).toISOString();
    return buildResult(
      "blocked",
      { reason: reasonFromError(err), message: errorMessage(err), error: serializableDetails(err) },
      evidence,
      readContent ? "content" : "reachability"
    );
  }

  const requestedUrl = currentUrl.toString();
  evidence.requestedUrl = requestedUrl;
  evidence.finalUrl = requestedUrl;
  evidence.initialOrigin = currentUrl.origin;
  evidence.finalOrigin = currentUrl.origin;
  evidence.literalChecked = true;

  const guard = createGuard(cfg.timeoutMs, options?.signal);
  const startedAt = Date.now();
  const deadlineAt = cfg.timeoutMs > 0 ? startedAt + cfg.timeoutMs : Infinity;

  const timeoutResult = () => {
    evidence.checkedAt = new Date(cfg.now()).toISOString();
    return buildResult(
      "timeout",
      {
        reason: "timeout",
        message: `Probe timed out after ${cfg.timeoutMs} ms.`,
        retryAfterMs: null,
      },
      evidence,
      readContent ? "content" : "reachability"
    );
  };

  const blockedResult = (err, fallbackReason) => {
    evidence.checkedAt = new Date(cfg.now()).toISOString();
    return buildResult(
      "blocked",
      {
        reason: reasonFromError(err) || fallbackReason,
        message: errorMessage(err),
        error: serializableDetails(err),
      },
      evidence,
      readContent ? "content" : "reachability"
    );
  };

  try {
    let redirectCount = 0;

    while (true) {
      let res = null;
      let innerDone = false;

      // Retry loop for this hop. Retries are limited across the whole probe.
      while (true) {
        let validUrl;
        try {
          validUrl = validateFetchUrl(currentUrl.toString(), cfg.origins, { requireRegistered: true });
          const clean = new URL(validUrl.href);
          clean.hash = "";
          validUrl = clean;
        } catch (err) {
          return blockedResult(err, "blocked-url");
        }

        const hostname = validUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        try {
          const addresses = await guard.race(resolvePublicAddresses(cfg.resolve, hostname, validUrl));
          evidence.dnsChecked = true;
          evidence.publicAddressChecked = true;
          evidence.lastCheckedAddressCount = addresses.length;
        } catch (err) {
          if (err?.probeTimeout || guard.isTimedOut()) return timeoutResult();
          return blockedResult(err, "dns-non-public-address");
        }

        if (guard.isTimedOut()) return timeoutResult();
        if (guard.isAborted()) {
          return buildResult(
            "unreachable",
            { reason: "aborted", message: "The probe was aborted." },
            evidence,
            readContent ? "content" : "reachability"
          );
        }

        evidence.attempts += 1;
        const attemptNumber = evidence.attempts;
        const fetchPromise = Promise.resolve().then(() =>
          cfg.fetchImpl(validUrl.toString(), {
            method,
            headers: { ...cfg.headers },
            redirect: "manual",
            signal: guard.controller.signal,
          })
        );
        try {
          res = await guard.race(fetchPromise);
        } catch (err) {
          if (err?.probeTimeout || guard.isTimedOut()) return timeoutResult();
          evidence.checkedAt = new Date(cfg.now()).toISOString();
          return buildResult(
            "unreachable",
            {
              reason: guard.isAborted() ? "aborted" : "fetch-failed",
              message: errorMessage(err),
              error: serializableDetails(err),
              httpStatus: null,
            },
            evidence,
            readContent ? "content" : "reachability"
          );
        }

        if (!res) {
          return buildResult(
            "unreachable",
            { reason: "empty-response", message: "The fetch implementation returned no response." },
            evidence,
            readContent ? "content" : "reachability"
          );
        }

        const status = Number(res.status);
        evidence.httpStatus = Number.isFinite(status) ? status : null;
        evidence.responseHeaders = extractResponseHeaders(res);

        if (REDIRECT_STATUSES.has(status)) {
          innerDone = true;
          break;
        }

        if (isRetryableStatus(status)) {
          const retryAfterMs = parseRetryAfterMs(getHeader(res, "retry-after"), cfg.now());
          const retriesUsed = evidence.retries.length;
          if (retriesUsed >= cfg.maxRetries) {
            const finalStatus = status === 429 ? "rate-limited" : "http-error";
            evidence.checkedAt = new Date(cfg.now()).toISOString();
            return buildResult(
              finalStatus,
              {
                httpStatus: status,
                retryAfterMs,
                retryAfterHonored: false,
                reason: status === 429 ? "rate-limited" : "server-error",
                message:
                  status === 429
                    ? "Rate limited by publisher; retry budget exhausted."
                    : `Publisher returned HTTP ${status}; retry budget exhausted.`,
                retryable: true,
              },
              evidence,
              readContent ? "content" : "reachability"
            );
          }

          const delayMs = retryAfterMs !== null
            ? retryAfterMs
            : cfg.retryBaseMs * 2 ** retriesUsed;
          const source = retryAfterMs !== null ? "retry-after" : "backoff";
          const remainingMs = cfg.timeoutMs > 0 ? deadlineAt - Date.now() : Infinity;
          if (delayMs > remainingMs) {
            const finalStatus = status === 429 ? "rate-limited" : "http-error";
            evidence.checkedAt = new Date(cfg.now()).toISOString();
            return buildResult(
              finalStatus,
              {
                httpStatus: status,
                retryAfterMs,
                retryDelayMs: delayMs,
                retryAfterHonored: false,
                reason: status === 429 ? "rate-limited" : "server-error",
                message: "Retry-After exceeds the remaining request timeout; not retrying early.",
                retryable: true,
              },
              evidence,
              readContent ? "content" : "reachability"
            );
          }

          evidence.retries.push({
            attempt: attemptNumber,
            httpStatus: status,
            delayMs,
            retryAfterMs,
            source,
          });
          evidence.retryCount = evidence.retries.length;
          if (source === "retry-after") evidence.retryAfterHonored = true;

          try {
            await guard.race(cfg.sleep(delayMs));
          } catch (err) {
            if (err?.probeTimeout || guard.isTimedOut()) return timeoutResult();
            throw err;
          }
          if (guard.isTimedOut()) return timeoutResult();
          continue;
        }

        innerDone = true;
        break;
      }

      if (guard.isTimedOut()) return timeoutResult();

      const status = Number(res.status);

      if (REDIRECT_STATUSES.has(status)) {
        const location = getHeader(res, "location");
        if (!location) {
          evidence.checkedAt = new Date(cfg.now()).toISOString();
          return buildResult(
            "blocked",
            { reason: "invalid-redirect", message: "Redirect response has no Location header." },
            evidence,
            readContent ? "content" : "reachability"
          );
        }
        if (redirectCount >= cfg.maxRedirects) {
          evidence.checkedAt = new Date(cfg.now()).toISOString();
          return buildResult(
            "too-many-redirects",
            {
              httpStatus: status,
              reason: "too-many-redirects",
              message: `Probe exceeded the maximum of ${cfg.maxRedirects} redirects.`,
            },
            evidence,
            readContent ? "content" : "reachability"
          );
        }
        let next;
        try {
          next = new URL(location, currentUrl);
        } catch {
          evidence.checkedAt = new Date(cfg.now()).toISOString();
          return buildResult(
            "blocked",
            { reason: "invalid-redirect", message: "Redirect target is not a valid URL." },
            evidence,
            readContent ? "content" : "reachability"
          );
        }
        let nextValid;
        try {
          nextValid = validateFetchUrl(next.toString(), cfg.origins, { requireRegistered: true });
          const clean = new URL(nextValid.href);
          clean.hash = "";
          nextValid = clean;
        } catch (err) {
          evidence.checkedAt = new Date(cfg.now()).toISOString();
          return buildResult(
            "blocked",
            {
              reason: reasonFromError(err),
              message: errorMessage(err),
              error: serializableDetails(err),
              redirectTarget: next.toString(),
            },
            evidence,
            readContent ? "content" : "reachability"
          );
        }

        const from = currentUrl.toString();
        const to = nextValid.toString();
        evidence.redirectChain.push({
          status,
          from,
          to,
          fromOrigin: currentUrl.origin,
          toOrigin: nextValid.origin,
          origin: nextValid.origin,
        });
        evidence.redirectsChecked.push(to);
        evidence.redirectCount = evidence.redirectChain.length;
        evidence.finalUrl = to;
        evidence.finalOrigin = nextValid.origin;
        evidence.originChanged = nextValid.origin !== evidence.initialOrigin;
        redirectCount += 1;
        currentUrl = nextValid;
        continue;
      }

      if (!innerDone) {
        // Defensive: the status should already have been handled above.
        return buildResult(
          "error",
          { httpStatus: status, reason: "unexpected-loop-state", message: "Probe ended in an unexpected state." },
          evidence,
          readContent ? "content" : "reachability"
        );
      }

      evidence.checkedAt = new Date(cfg.now()).toISOString();
      const finalUrl = currentUrl.toString();
      evidence.finalUrl = finalUrl;
      evidence.finalOrigin = currentUrl.origin;
      evidence.originChanged = currentUrl.origin !== evidence.initialOrigin;

      const responseHeaders = evidence.responseHeaders || extractResponseHeaders(res);
      const contentType = responseHeaders.contentType;

      if (status < 200 || status >= 300) {
        const reason = status >= 500 ? "server-error" : status === 429 ? "rate-limited" : "client-error";
        return buildResult(
          status === 429 ? "rate-limited" : "http-error",
          {
            httpStatus: status,
            reason,
            message: `Publisher returned HTTP ${status}.`,
            responseHeaders,
          },
          evidence,
          readContent ? "content" : "reachability"
        );
      }

      // Reachability: HEAD/metadata result only; never touch the body.
      if (!readContent) {
        return buildResult(
          "reachable",
          {
            httpStatus: status,
            reason: "ok",
            responseHeaders,
            metadata: responseHeaders,
          },
          evidence,
          "reachability"
        );
      }

      let bytes;
      try {
        bytes = await readBodyCapped(res, cfg.maxBytes, guard);
      } catch (err) {
        if (err?.probeTimeout || guard.isTimedOut()) return timeoutResult();
        if (err?.probeTooLarge) {
          if (err.bytesRead !== undefined && err.bytesRead > 0) evidence.bodyRead = true;
          evidence.bytesRead = err.bytesRead ?? null;
          evidence.checkedAt = new Date(cfg.now()).toISOString();
          return buildResult(
            "too-large",
            {
              httpStatus: status,
              reason: "too-large",
              message: `Response exceeded the ${cfg.maxBytes}-byte limit.`,
              maxBytes: cfg.maxBytes,
              declaredBytes: err.declaredBytes ?? null,
              bytesRead: err.bytesRead ?? null,
              responseHeaders,
            },
            evidence,
            "content"
          );
        }
        evidence.checkedAt = new Date(cfg.now()).toISOString();
        return buildResult(
          "unreachable",
          {
            httpStatus: status,
            reason: "body-read-failed",
            message: errorMessage(err),
            error: serializableDetails(err),
          },
          evidence,
          "content"
        );
      }

      evidence.bodyRead = true;
      evidence.contentRead = true;
      evidence.bytesRead = bytes.byteLength;

      const classification = classifyAsset({
        contentType,
        bytes,
        headers: res.headers,
        url: finalUrl,
      });

      const details = {
        httpStatus: status,
        responseHeaders,
        metadata: responseHeaders,
        bytes: bytes.byteLength,
        contentType: responseHeaders.contentType,
        classification,
        content: classification,
        contentMismatch: classification.mismatch,
        htmlAsCsv: classification.htmlAsCsv,
        disguisedAsData: classification.disguisedAsData,
        category: classification.category,
        // Explicit opt-in only, and only after both content gates passed.
        ...(cfg.returnBytes ? { rawBytes: bytes } : {}),
      };

      if (classification.kind === "executable") {
        return buildResult(
          "unsupported",
          {
            ...details,
            reason: "executable-content",
            message: "Response body is an executable and cannot be ingested.",
          },
          evidence,
          "content"
        );
      }

      if (classification.mismatch) {
        return buildResult(
          "content-mismatch",
          {
            ...details,
            reason: classification.disguisedAsData ? "disguised-as-data" : "content-type-mismatch",
            message: classification.message,
          },
          evidence,
          "content"
        );
      }

      return buildResult(
        "verified",
        {
          ...details,
          reason: "ok",
          message: classification.message,
        },
        evidence,
        "content"
      );
    }
  } finally {
    guard.clear();
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Reachability probe. Sends HEAD only (no body read, no GET), enforces the
 * registered-origin allowlist and public-address checks on every hop, follows
 * at most three redirects, honors Retry-After on 429/5xx, and times out after
 * 15 seconds. Rights flags are recorded but do not block a metadata-only HEAD.
 */
export async function probeReachability(target, options = {}) {
  return runProbe(target, options, { method: "HEAD", readContent: false });
}

/**
 * Bounded content verification. Sends GET only when the target/options carry
 * rightsAllowed === true AND originApproved === true; otherwise returns a
 * denied result with zero network requests. The response body is read under
 * the 12 MiB cap, classified by Content-Type and magic bytes, and never
 * returned as rows.
 */
export async function verifyContent(target, options = {}) {
  return runProbe(target, options, { method: "GET", readContent: true });
}

export default { PROBE_LIMITS, classifyAsset, probeReachability, verifyContent };
