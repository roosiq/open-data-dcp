// Registered-origin safe fetch for question-flow resources.
// Defense in depth: exact HTTPS origin allowlist + literal/DNS public-address
// checks + manual redirect revalidation + content-type allowlist + byte cap.
// DNS preflight is not claimed to be SSRF protection on its own.

import { Problem } from "./lib.js";
import { LIMITS } from "./questions/limits.js";

export const ALLOWED_CONTENT_TYPES = Object.freeze([
  "text/csv",
  "text/tab-separated-values",
  "application/csv",
  "application/json",
  "application/geo+json",
  "application/ld+json",
  "application/vnd.sdmx.data+json",
  "application/vnd.sdmx+json",
  "application/vnd.sdmx.data+csv",
  "application/vnd.sdmx.structure+xml",
  "application/json-stat",
  "application/vnd.json-stat",
  "text/plain",
  "text/xml",
  "application/xml",
]);

const DEFAULT_ACCEPT =
  "text/csv, text/tab-separated-values, application/json, application/geo+json, application/ld+json, text/plain;q=0.8";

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

function parseIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host).trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts;
}

function isPublicIPv4(parts) {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function parseIPv6(input) {
  let s = String(input).trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (s.includes("%")) s = s.slice(0, s.indexOf("%"));
  if (!s.includes(":")) return null;

  if (s.includes(".")) {
    const idx = s.lastIndexOf(":");
    if (idx < 0) return null;
    const v4 = parseIPv4(s.slice(idx + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = s.slice(0, idx + 1) + hi + ":" + lo;
  }

  const doubleColon = s.split("::");
  if (doubleColon.length > 2) return null;
  let left = doubleColon[0] ? doubleColon[0].split(":") : [];
  let right = doubleColon.length === 2 && doubleColon[1] ? doubleColon[1].split(":") : [];

  if (doubleColon.length === 1) {
    if (left.length !== 8) return null;
  } else {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    left = [...left, ...new Array(missing).fill("0"), ...right];
  }
  if (left.length !== 8) return null;
  const groups = left.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  if (groups.some((g) => Number.isNaN(g))) return null;
  return groups;
}

function isPublicIPv6(g) {
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  // IPv4-mapped ::ffff:a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const v4 = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
    return isPublicIPv4(v4);
  }
  // Deprecated site-local and various special-use prefixes.
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return false; // site-local
  if ((g[0] & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // discard
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo / special
  return true;
}

export function isIpLiteral(host) {
  const h = String(host || "").trim().replace(/^\[|\]$/g, "");
  return Boolean(parseIPv4(h) || parseIPv6(h));
}

export function isPublicAddress(address) {
  const raw = String(address || "").trim().replace(/^\[|\]$/g, "");
  if (!raw) return false;
  const v4 = parseIPv4(raw);
  if (v4) return isPublicIPv4(v4);
  const v6 = parseIPv6(raw);
  if (v6) return isPublicIPv6(v6);
  return false;
}

function normalizeOrigins(origins) {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Problem(
      403,
      "unregistered-origin",
      "Registered origin allowlist is required",
      "safeFetch requires an explicit list of registered https publisher origins."
    );
  }
  const set = new Set();
  for (const rawOrigin of origins) {
    if (typeof rawOrigin !== "string" || !rawOrigin.trim()) {
      throw new Problem(403, "unregistered-origin", "Invalid registered origin", "Registered origins must be https origin strings.");
    }
    let u;
    try {
      u = new URL(rawOrigin.trim());
    } catch {
      throw new Problem(403, "unregistered-origin", "Invalid registered origin", `"${rawOrigin}" is not a valid origin.`);
    }
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      (u.pathname && u.pathname !== "/")
    ) {
      throw new Problem(
        403,
        "unregistered-origin",
        "Invalid registered origin",
        `Registered origin "${rawOrigin}" must be an https origin without credentials, path, query, or fragment.`
      );
    }
    set.add(u.origin);
  }
  return set;
}

function blockedUrl(detail, extra = {}) {
  return new Problem(400, "blocked-url", "URL is not allowed", detail, extra);
}

export function validateFetchUrl(raw, origins, { requireRegistered = true } = {}) {
  let u;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw blockedUrl("The resource URL is not a valid URL.");
  }
  if (u.protocol !== "https:") {
    throw blockedUrl("Only https URLs can be fetched.");
  }
  if (u.username || u.password) {
    throw blockedUrl("URLs with userinfo are not allowed.", { reason: "userinfo" });
  }
  if (u.port && u.port !== "443") {
    throw blockedUrl("Only the default HTTPS port is allowed.", { reason: "non-default-port" });
  }
  const host = u.hostname.toLowerCase();
  if (!host) throw blockedUrl("The URL has no hostname.", { reason: "missing-host" });
  const bareHost = host.replace(/^\[|\]$/g, "");
  if (isIpLiteral(bareHost)) {
    throw blockedUrl("IP-literal hosts are not allowed.", { reason: "ip-literal" });
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw blockedUrl("Local and internal hostnames are not allowed.", { reason: "local-hostname" });
  }
  if (requireRegistered) {
    const allowed = origins instanceof Set ? origins : normalizeOrigins(origins);
    if (!allowed.has(u.origin)) {
      throw new Problem(
        403,
        "unregistered-origin",
        "Origin is not a registered publisher",
        `Origin ${u.origin} is not on the registered publisher allowlist.`,
        { origin: u.origin, reason: "unregistered-origin" }
      );
    }
  }
  return u;
}

export function createDohResolver(fetchImpl = globalThis.fetch, { endpoint = "https://cloudflare-dns.com/dns-query", signal } = {}) {
  if (typeof fetchImpl !== "function") {
    return async () => {
      throw new Error("No fetch implementation available for DoH resolution");
    };
  }
  return async (hostname) => {
    const addresses = [];
    for (const type of ["A", "AAAA"]) {
      const url = `${endpoint}?name=${encodeURIComponent(hostname)}&type=${type}`;
      const res = await fetchImpl(url, {
        headers: { accept: "application/dns-json" },
        signal,
      });
      if (!res || !res.ok) throw new Error(`DoH ${type} lookup failed`);
      const data = await res.json();
      const answers = Array.isArray(data?.Answer) ? data.Answer : [];
      const wanted = type === "A" ? 1 : 28;
      for (const ans of answers) {
        if (ans && ans.data && (ans.type === wanted || ans.type === undefined)) {
          addresses.push(String(ans.data));
        }
      }
    }
    if (!addresses.length) throw new Error("DoH returned no addresses");
    return addresses;
  };
}

export async function resolvePublicAddresses(resolve, hostname, url) {
  let result;
  try {
    result = await resolve(hostname, url);
  } catch {
    throw blockedUrl(`DNS resolution failed for ${hostname}.`, { reason: "dns-resolution-failed", host: hostname });
  }
  let addresses;
  if (Array.isArray(result)) addresses = result;
  else if (result && Array.isArray(result.addresses)) addresses = result.addresses;
  else if (result && Array.isArray(result.Answer)) {
    addresses = result.Answer.map((a) => a?.data).filter(Boolean);
  } else if (typeof result === "string" && result.trim()) addresses = [result.trim()];
  else addresses = [];

  addresses = addresses.map((a) => String(a || "").trim()).filter(Boolean);
  if (!addresses.length) {
    throw blockedUrl(`DNS resolution returned no addresses for ${hostname}.`, {
      reason: "dns-empty",
      host: hostname,
    });
  }
  for (const address of addresses) {
    if (!isPublicAddress(address)) {
      throw blockedUrl(`Hostname ${hostname} resolved to a non-public address.`, {
        reason: "dns-non-public-address",
        host: hostname,
        address,
      });
    }
  }
  return addresses;
}

function sanitizeHeaders(input) {
  const out = new Headers();
  if (input) {
    let headers;
    try {
      headers = new Headers(input);
    } catch {
      headers = new Headers();
    }
    for (const [key, value] of headers.entries()) {
      if (!CREDENTIAL_HEADERS.has(key.toLowerCase())) out.set(key, value);
    }
  }
  if (!out.has("accept")) out.set("accept", DEFAULT_ACCEPT);
  if (!out.has("user-agent")) {
    out.set("user-agent", "open-data-dcp-safe-fetch/0.1 (https://open-data-dcp.r-k-cook.workers.dev)");
  }
  return out;
}

function limitResponseBody(body, maxBytes) {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel("byte-cap");
          } catch {
            /* ignore cancel errors */
          }
          controller.error(
            new Problem(
              413,
              "too-large",
              "Resource too large",
              `The resource is larger than ${maxBytes} bytes and cannot be opened here. Download it directly instead.`
            )
          );
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    },
  });
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export async function safeFetch(url, options = {}) {
  const origins = normalizeOrigins(options.origins);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Problem(502, "upstream-unavailable", "Resource unavailable", "No fetch implementation is available.");
  }
  const resolve = options.resolve || createDohResolver(options.dnsFetchImpl || globalThis.fetch);
  const timeoutMs = options.timeoutMs ?? LIMITS.fetchMs;
  const maxBytes = options.maxBytes ?? LIMITS.bytes;
  const maxRedirects = options.maxRedirects ?? LIMITS.redirects;
  const allowedTypes = new Set(
    (options.allowedContentTypes || ALLOWED_CONTENT_TYPES).map((t) => String(t).toLowerCase())
  );
  const controller = new AbortController();
  const externalSignal = options.signal;
  let timedOut = false;
  let timeoutTimer = null;
  let rejectTimeout;
  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(
          new Problem(502, "upstream-unavailable", "Resource unavailable", "The resource could not be fetched or timed out.", {
            reason: "timeout",
          })
        );
      }, timeoutMs);
    }
  });
  // Avoid unhandled rejection if timeout fires while not racing a fetch.
  timeoutPromise.catch(() => {});

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let requestedUrl;
  let initialOrigin;
  const redirectsChecked = [];

  try {
    let current = validateFetchUrl(url, origins, { requireRegistered: true });
    requestedUrl = current.toString();
    initialOrigin = current.origin;

    let res = null;
    for (let hop = 0; ; hop++) {
      current = validateFetchUrl(current.toString(), origins, { requireRegistered: true });
      const hostname = current.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      await resolvePublicAddresses(resolve, hostname, current);
      if (timedOut) throw new Problem(502, "upstream-unavailable", "Resource unavailable", "The resource request timed out.", { reason: "timeout" });

      let rawRes;
      try {
        const fetchPromise = Promise.resolve().then(() =>
          fetchImpl(current.toString(), {
            method: options.method || "GET",
            headers: sanitizeHeaders(options.headers),
            redirect: "manual",
            signal: controller.signal,
          })
        );
        fetchPromise.catch(() => {});
        rawRes = await Promise.race([fetchPromise, timeoutPromise]);
      } catch (err) {
        if (err instanceof Problem) throw err;
        if (timedOut) {
          throw new Problem(502, "upstream-unavailable", "Resource unavailable", "The resource could not be fetched or timed out.", {
            reason: "timeout",
          });
        }
        if (externalSignal?.aborted) {
          throw new Problem(502, "upstream-unavailable", "Resource unavailable", "The resource fetch was aborted.", {
            reason: "aborted",
          });
        }
        throw new Problem(502, "upstream-unavailable", "Resource unavailable", "The resource could not be fetched or timed out.", {
          reason: "fetch-failed",
        });
      }

      if (isRedirectStatus(rawRes.status)) {
        const location = rawRes.headers.get("location");
        if (!location) {
          throw new Problem(502, "upstream-unavailable", "Invalid redirect", "The upstream returned a redirect without a Location header.");
        }
        if (hop >= maxRedirects) {
          throw new Problem(
            502,
            "too-many-redirects",
            "Too many redirects",
            `The resource exceeded the maximum of ${maxRedirects} redirects.`,
            { reason: "too-many-redirects" }
          );
        }
        let next;
        try {
          next = new URL(location, current);
        } catch {
          throw blockedUrl("The redirect target is not a valid URL.", { reason: "invalid-redirect" });
        }
        // Revalidate the redirect target before performing another network request.
        next = validateFetchUrl(next.toString(), origins, { requireRegistered: true });
        redirectsChecked.push(next.toString());
        try {
          await rawRes.body?.cancel?.();
        } catch {
          /* ignore */
        }
        current = next;
        continue;
      }
      res = rawRes;
      break;
    }

    const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (res.ok) {
      if (!contentType || !allowedTypes.has(contentType)) {
        throw new Problem(
          422,
          "unsupported-resource",
          "Unsupported resource type",
          `Only allowlisted text/tabular resources can be fetched (got ${contentType || "an unknown content type"}).`,
          { contentType: contentType || null, reason: "unsupported-content-type" }
        );
      }
      const declared = Number(res.headers.get("content-length") || 0);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Problem(
          413,
          "too-large",
          "Resource too large",
          `The resource is larger than ${maxBytes} bytes and cannot be opened here. Download it directly instead.`,
          { declaredBytes: declared, maxBytes }
        );
      }
    }

    let out;
    if (res.body) {
      const limited = limitResponseBody(res.body, maxBytes);
      out = new Response(limited, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers),
      });
    } else {
      out = new Response(null, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers),
      });
    }

    const finalUrl = current.toString();
    try {
      Object.defineProperty(out, "url", { value: finalUrl, configurable: true });
    } catch {
      /* response url is read-only in some runtimes */
    }
    try {
      out.finalUrl = finalUrl;
      out.requestedUrl = requestedUrl;
    } catch {
      /* ignore */
    }
    const evidence = {
      literalChecked: true,
      dnsResolvedFailClosed: true,
      redirectsChecked: [...redirectsChecked],
      registeredOrigin: initialOrigin,
      dnsNotPreflightAlone: true,
    };
    try {
      out.safeFetchEvidence = evidence;
    } catch {
      /* ignore */
    }
    if (typeof options.onEvidence === "function") options.onEvidence(evidence);
    return out;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (externalSignal) externalSignal.removeEventListener?.("abort", onExternalAbort);
    void rejectTimeout;
  }
}
