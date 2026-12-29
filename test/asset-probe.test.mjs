import test from "node:test";
import assert from "node:assert/strict";

import {
  PROBE_LIMITS,
  classifyAsset,
  probeReachability,
  verifyContent,
  parseRetryAfter,
} from "../src/assets/probe.js";

const ALLOWED = ["https://data.example.gov", "https://data2.example.gov"];
const PUBLIC_IP = "93.184.216.34";

function makeLookup(map = {}) {
  const calls = [];
  const lookup = async (hostname) => {
    calls.push(hostname);
    if (Object.prototype.hasOwnProperty.call(map, hostname)) {
      const value = map[hostname];
      if (value instanceof Error) throw value;
      return value;
    }
    return [PUBLIC_IP];
  };
  lookup.calls = calls;
  return lookup;
}

function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url,
      method: init.method,
      headers: init.headers || {},
      redirect: init.redirect,
      signal: init.signal,
    };
    calls.push(call);
    return handler(url, init, calls.length - 1, call);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function headResponse({ status = 200, headers = {}, forbiddenBody = true } = {}) {
  const res = {
    status,
    ok: status >= 200 && status < 300,
    statusText: String(status),
    headers: new Headers(headers),
  };
  if (forbiddenBody) {
    Object.defineProperty(res, "body", {
      configurable: true,
      get() {
        throw new Error("HEAD reachability must not access the response body");
      },
    });
  }
  return res;
}

function redirectResponse(location, status = 302) {
  return headResponse({ status, headers: { location } });
}

test("limits match the approved probe contract", () => {
  assert.equal(PROBE_LIMITS.timeoutMs, 15000);
  assert.equal(PROBE_LIMITS.maxRedirects, 3);
  assert.equal(PROBE_LIMITS.maxBytes, 12 * 1024 * 1024);
  assert.ok(PROBE_LIMITS.maxRetries >= 1);
  assert.equal(parseRetryAfter("2"), 2000);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter(new Date(106 + 5000).toUTCString(), 1000), 4000);
});

test("probeReachability sends HEAD only, never reads a body, and records metadata", async () => {
  const lookup = makeLookup();
  const fetchImpl = makeFetch(() =>
    headResponse({
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-length": "123",
        etag: '"abc"',
        "last-modified": "Mon, 01 Jan 2026 00:00:00 GMT",
        "set-cookie": "secret=should-not-be-recorded",
      },
    })
  );

  const result = await probeReachability("https://data.example.gov/a.csv", {
    origins: ALLOWED,
    fetchImpl,
    lookup,
  });

  assert.equal(result.status, "reachable");
  assert.equal(result.ok, true);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.finalOrigin, "https://data.example.gov");
  assert.equal(result.evidence.method, "HEAD");
  assert.equal(result.evidence.bodyRead, false);
  assert.equal(result.evidence.contentRead, false);
  assert.equal(result.evidence.attempts, 1);
  assert.equal(result.evidence.credentialsSent, false);
  assert.equal(result.evidence.responseHeaders.contentType, "text/csv; charset=utf-8");
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].method, "HEAD");
  assert.equal(fetchImpl.calls[0].redirect, "manual");
  assert.equal(fetchImpl.calls.filter((c) => c.method === "GET").length, 0);
  assert.equal(lookup.calls.length, 1);
});

test("probeReachability allows HEAD metadata even when rights/content gates are not approved", async () => {
  const lookup = makeLookup();
  const fetchImpl = makeFetch(() => headResponse({ status: 204 }));

  const result = await probeReachability(
    {
      url: "https://data.example.gov/pending.csv",
      rightsAllowed: false,
      originApproved: false,
    },
    { origins: ALLOWED, fetchImpl, lookup }
  );

  assert.equal(result.status, "reachable");
  assert.equal(result.evidence.rightsAllowed, false);
  assert.equal(result.evidence.originApproved, false);
  assert.equal(result.evidence.contentAllowed, false);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].method, "HEAD");
  assert.equal(fetchImpl.calls.filter((c) => c.method === "GET").length, 0);
});

test("verifyContent sends zero requests for rights-pending, denied or unapproved origins", async () => {
  const cases = [
    {
      target: { rightsAllowed: false, originApproved: true },
      reason: "rights-not-allowed",
    },
    {
      target: { rightsAllowed: false, originApproved: false },
      reason: "rights-not-allowed",
    },
    {
      target: { rightsAllowed: true, originApproved: false },
      reason: "origin-not-approved",
    },
    {
      target: { rightsAllowed: "true", originApproved: true },
      reason: "rights-not-allowed",
    },
    {
      target: { rightsAllowed: true, originApproved: 1 },
      reason: "origin-not-approved",
    },
  ];

  for (const { target, reason } of cases) {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => {
      throw new Error("verifyContent must not fetch when gates are not exactly true");
    });
    const result = await verifyContent(
      { url: "https://data.example.gov/asset.csv", ...target },
      { origins: ALLOWED, fetchImpl, lookup }
    );

    assert.equal(result.status, "denied");
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.equal(result.zeroContentRequest, true);
    assert.equal(result.verificationStatus, "pending");
    assert.equal(result.evidence.attempts, 0);
    assert.equal(result.evidence.bodyRead, false);
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(lookup.calls.length, 0);
  }
});

test("https-only, IP-literal, local hostnames and non-public DNS are blocked before fetch", async () => {
  const badUrls = [
    { url: "http://data.example.gov/a.csv", reason: "https-only" },
    { url: "https://127.0.0.1/a.csv", reason: "ip-literal" },
    { url: "https://10.0.0.5/a.csv", reason: "ip-literal" },
    { url: "https://[::1]/a.csv", reason: "ip-literal" },
    { url: "https://localhost/a.csv", reason: "local-hostname" },
    { url: "https://service.local/a.csv", reason: "local-hostname" },
    { url: "https://metadata.internal/latest", reason: "local-hostname" },
  ];

  for (const { url, reason } of badUrls) {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => {
      throw new Error("blocked URL must not fetch");
    });
    const result = await probeReachability(url, {
      origins: [...ALLOWED, "http://data.example.gov", "https://127.0.0.1", "https://localhost"],
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked", url);
    assert.equal(result.reason, reason, url);
    assert.equal(fetchImpl.calls.length, 0, url);
  }

  const dnsCases = [
    { answers: ["10.0.0.5"], reason: "dns-non-public-address" },
    { answers: ["127.0.0.1"], reason: "dns-non-public-address" },
    { answers: ["169.254.169.254"], reason: "dns-non-public-address" },
    { answers: ["::1"], reason: "dns-non-public-address" },
    { answers: [PUBLIC_IP, "192.168.1.20"], reason: "dns-non-public-address" },
    { answers: new Error("ENOTFOUND"), reason: "dns-resolution-failed" },
  ];

  for (const entry of dnsCases) {
    const lookup = makeLookup({ "dns.example.gov": entry.answers });
    const fetchImpl = makeFetch(() => {
      throw new Error("non-public DNS must not fetch");
    });
    const result = await probeReachability("https://dns.example.gov/a.csv", {
      origins: ['https://dns.example.gov'],
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, entry.reason);
    assert.equal(result.evidence.dnsChecked, false);
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test("origin allowlist is required and redirects cannot escape it", async () => {
  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => headResponse({}));
    const result = await probeReachability("https://data.example.gov/a.csv", {
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "missing-allowlist");
    assert.equal(fetchImpl.calls.length, 0);
  }

  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => headResponse({}));
    const result = await probeReachability("https://evil.example/a.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "unregistered-origin");
    assert.equal(fetchImpl.calls.length, 0);
  }

  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() =>
      redirectResponse("https://evil.example/escaped.csv")
    );
    const result = await probeReachability("https://data.example.gov/start.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "unregistered-origin");
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(lookup.calls.length, 1);
    assert.equal(result.evidence.redirectChain.length, 0);
  }

  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() =>
      redirectResponse("http://data.example.gov/downgrade.csv")
    );
    const result = await probeReachability("https://data.example.gov/start.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "https-only");
    assert.equal(fetchImpl.calls.length, 1);
  }

  {
    const lookup = makeLookup({ "private.example.gov": ["10.0.0.9"] });
    const fetchImpl = makeFetch(() =>
      redirectResponse("https://private.example.gov/private.csv")
    );
    const result = await probeReachability("https://data.example.gov/start.csv", {
      origins: [...ALLOWED, "https://private.example.gov"],
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "dns-non-public-address");
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(lookup.calls.length, 2);
  }
});

test("redirects are capped at three and record the final origin", async () => {
  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch((url) => {
      const match = /\/r(\d+)$/.exec(url);
      const index = Number(match[1]);
      if (index >= 4) return headResponse({ status: 200 });
      return redirectResponse(`https://data.example.gov/r${index + 1}`, 301);
    });
    const result = await probeReachability("https://data.example.gov/r0", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "too-many-redirects");
    assert.equal(result.reason, "too-many-redirects");
    assert.equal(fetchImpl.calls.length, 4);
    assert.equal(result.evidence.redirectCount, 3);
    assert.equal(result.evidence.redirectChain.length, 3);
  }

  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch((url) => {
      if (url === "https://data.example.gov/start.csv") {
        return redirectResponse("https://data2.example.gov/final.csv", 307);
      }
      return headResponse({ status: 200, headers: { "content-type": "text/csv" } });
    });
    const result = await probeReachability("https://data.example.gov/start.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
    });
    assert.equal(result.status, "reachable");
    assert.equal(result.requestedUrl, "https://data.example.gov/start.csv");
    assert.equal(result.finalUrl, "https://data2.example.gov/final.csv");
    assert.equal(result.finalOrigin, "https://data2.example.gov");
    assert.equal(result.originChanged, true);
    assert.equal(result.redirectCount, 1);
    assert.equal(result.redirects[0].toOrigin, "https://data2.example.gov");
    assert.deepEqual(result.evidence.redirectsChecked, [
      "https://data2.example.gov/final.csv",
    ]);
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(fetchImpl.calls.every((c) => c.method === "HEAD"), true);
  }
});

test("verifyContent GETs approved assets under limits, strips credentials, and never returns rows", async () => {
  const lookup = makeLookup();
  const fetchImpl = makeFetch(() =>
    new Response("country,year\nCanada,2020\n", {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        etag: '"v1"',
        "set-cookie": "session=secret",
      },
    })
  );

  const result = await verifyContent(
    {
      url: "https://data.example.gov/table.csv",
      rightsAllowed: true,
      originApproved: true,
    },
    {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      headers: {
        authorization: "Bearer secret",
        cookie: "session=secret",
        "x-api-key": "secret",
        "x-custom": "kept",
      },
    }
  );

  assert.equal(result.status, "verified");
  assert.equal(result.ok, true);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.bytes, 25);
  assert.equal(result.classification.detectedKind, "csv");
  assert.equal(result.classification.isCsv, true);
  assert.equal(result.classification.mismatch, false);
  assert.equal(result.classification.category, "tabular-file");
  assert.equal(result.evidence.method, "GET");
  assert.equal(result.evidence.bodyRead, true);
  assert.equal(result.evidence.contentRead, true);
  assert.equal(result.evidence.credentialsSent, false);
  assert.equal(result.evidence.responseHeaders.etag, '"v1"');
  assert.equal(Object.prototype.hasOwnProperty.call(result, "rows"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(result.classification, "rows"), false);

  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.method, "GET");
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers["x-api-key"], undefined);
  assert.equal(call.headers["x-custom"], "kept");
  assert.match(call.headers["user-agent"], /open-data-dcp-asset-probe/);
  assert.equal(JSON.stringify(result).includes("Bearer secret"), false);
  assert.equal(JSON.stringify(result).includes("session=secret"), false);
});

test("HTML disguised as CSV is identified as a mismatch", async () => {
  const html = "<!DOCTYPE html><html><head><title>Login</title></head><body>Sign in</body></html>";
  const lookup = makeLookup();
  const fetchImpl = makeFetch(() =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/csv; charset=utf-8" },
    })
  );

  const result = await verifyContent(
    {
      url: "https://data.example.gov/looks-like.csv",
      rightsAllowed: true,
      originApproved: true,
    },
    { origins: ALLOWED, fetchImpl, lookup }
  );

  assert.equal(result.status, "content-mismatch");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "disguised-as-data");
  assert.equal(result.htmlAsCsv, true);
  assert.equal(result.contentMismatch, true);
  assert.equal(result.classification.declaredKind, "csv");
  assert.equal(result.classification.detectedKind, "html");
  assert.equal(result.classification.kind, "html");
  assert.equal(result.classification.category, "document");
  assert.equal(result.classification.htmlAsCsv, true);
  assert.equal(result.classification.disguisedAsData, true);
  assert.equal(result.classification.mismatch, true);
  assert.match(result.classification.message, /HTML/);
});

test("classifyAsset detects declarations and magic bytes", () => {
  const htmlAsCsv = classifyAsset("text/csv", "<!DOCTYPE html><html><body>error</body></html>");
  assert.equal(htmlAsCsv.detectedKind, "html");
  assert.equal(htmlAsCsv.htmlAsCsv, true);
  assert.equal(htmlAsCsv.mismatch, true);
  assert.equal(htmlAsCsv.safeToParseAsTable, false);

  const pdf = classifyAsset({
    contentType: "text/csv",
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
  });
  assert.equal(pdf.detectedKind, "pdf");
  assert.equal(pdf.mismatch, true);
  assert.equal(pdf.category, "document");

  const zip = classifyAsset({
    contentType: "application/zip",
    bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
  });
  assert.equal(zip.detectedKind, "zip");
  assert.equal(zip.mismatch, false);
  assert.equal(zip.category, "archive");

  const json = classifyAsset("application/json", '{"a":1}');
  assert.equal(json.detectedKind, "json");
  assert.equal(json.mismatch, false);
  assert.equal(json.isTabular, true);

  const tsv = classifyAsset("text/tab-separated-values", "a\tb\n1\t2\n");
  assert.equal(tsv.detectedKind, "tsv");
  assert.equal(tsv.mismatch, false);

  const plainCsv = classifyAsset("text/plain", "a,b\n1,2\n");
  assert.equal(plainCsv.declaredKind, "text");
  assert.equal(plainCsv.detectedKind, "csv");
  assert.equal(plainCsv.mismatch, false);

  const htmlAsPlain = classifyAsset("text/plain", "<html><body>not data</body></html>");
  assert.equal(htmlAsPlain.detectedKind, "html");
  assert.equal(htmlAsPlain.mismatch, true);

  const png = classifyAsset({
    contentType: "text/csv",
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
  assert.equal(png.detectedKind, "image");
  assert.equal(png.mismatch, true);
});

test("retries honor Retry-After and are bounded to 429 and 5xx only", async () => {
  {
    const sleeps = [];
    const lookup = makeLookup();
    const fetchImpl = makeFetch((url, init, index) =>
      index === 0
        ? headResponse({ status: 429, headers: { "retry-after": "2" } })
        : headResponse({ status: 200 })
    );
    const result = await probeReachability("https://data.example.gov/rate.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.status, "reachable");
    assert.equal(result.httpStatus, 200);
    assert.equal(fetchImpl.calls.length, 2);
    assert.deepEqual(sleeps, [2000]);
    assert.equal(result.evidence.retryAfterHonored, true);
    assert.equal(result.evidence.retryCount, 1);
    assert.equal(result.evidence.retries[0].source, "retry-after");
    assert.equal(result.evidence.retries[0].delayMs, 2000);
  }

  {
    const sleeps = [];
    const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
    const httpDate = new Date(nowMs + 2000).toUTCString();
    const lookup = makeLookup();
    const fetchImpl = makeFetch((url, init, index) =>
      index === 0
        ? headResponse({ status: 503, headers: { "retry-after": httpDate } })
        : headResponse({ status: 200 })
    );
    const result = await probeReachability("https://data.example.gov/transient.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      now: nowMs,
      sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.status, "reachable");
    assert.deepEqual(sleeps, [2000]);
    assert.equal(fetchImpl.calls.length, 2);
  }

  {
    const sleeps = [];
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() =>
      headResponse({ status: 429, headers: { "retry-after": "0" } })
    );
    const result = await probeReachability("https://data.example.gov/limited.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      maxRetries: 1,
      sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.status, "rate-limited");
    assert.equal(result.httpStatus, 429);
    assert.equal(result.reason, "rate-limited");
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(result.evidence.retryCount, 1);
  }

  {
    const sleeps = [];
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => headResponse({ status: 404 }));
    const result = await probeReachability("https://data.example.gov/missing.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.status, "http-error");
    assert.equal(result.reason, "client-error");
    assert.equal(result.httpStatus, 404);
    assert.equal(fetchImpl.calls.length, 1);
    assert.deepEqual(sleeps, []);
  }

  {
    const sleeps = [];
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => headResponse({ status: 500 }));
    const result = await probeReachability("https://data.example.gov/broken.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      retryBaseMs: 10,
      sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.status, "http-error");
    assert.equal(result.reason, "server-error");
    assert.equal(fetchImpl.calls.length, 3);
    assert.deepEqual(sleeps, [10, 20]);
    assert.equal(result.evidence.retryCount, 2);
  }

  {
    const sleeps = [];
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() =>
      headResponse({ status: 429, headers: { "retry-after": "10" } })
    );
    const result = await probeReachability("https://data.example.gov/wait.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      timeoutMs: 200,
      sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.status, "rate-limited");
    assert.equal(result.reason, "rate-limited");
    assert.equal(result.retryAfterMs, 10000);
    assert.equal(result.evidence.retryAfterHonored, false);
    assert.equal(fetchImpl.calls.length, 1);
    assert.deepEqual(sleeps, []);
  }
});

test("timeout covers a hanging fetch and a hanging body read", async () => {
  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => new Promise(() => {}));
    const started = Date.now();
    const result = await probeReachability("https://data.example.gov/hang.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      timeoutMs: 40,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.status, "timeout");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "timeout");
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(elapsed < 1000, `timeout took ${elapsed} ms`);
  }

  {
    const lookup = async () => new Promise(() => {});
    const fetchImpl = makeFetch(() => headResponse({ status: 200 }));
    const result = await probeReachability("https://data.example.gov/dns-hang.csv", {
      origins: ALLOWED,
      fetchImpl,
      lookup,
      timeoutMs: 40,
    });
    assert.equal(result.status, "timeout");
    assert.equal(fetchImpl.calls.length, 0);
  }

  {
    const lookup = makeLookup();
    const stream = new ReadableStream({
      pull() {
        return new Promise(() => {});
      },
    });
    const fetchImpl = makeFetch(() =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/csv" },
      })
    );
    const result = await verifyContent(
      {
        url: "https://data.example.gov/stalled.csv",
        rightsAllowed: true,
        originApproved: true,
      },
      {
        origins: ALLOWED,
        fetchImpl,
        lookup,
        timeoutMs: 40,
      }
    );
    assert.equal(result.status, "timeout");
    assert.equal(result.evidence.bodyRead, false);
  }
});

test("content size cap rejects declared oversized and streaming oversized responses", async () => {
  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() => {
      const res = {
        status: 200,
        ok: true,
        headers: new Headers({
          "content-type": "text/csv",
          "content-length": "9999",
        }),
      };
      Object.defineProperty(res, "body", {
        configurable: true,
        get() {
          throw new Error("declared oversized response must not read the body");
        },
      });
      return res;
    });
    const result = await verifyContent(
      {
        url: "https://data.example.gov/huge.csv",
        rightsAllowed: true,
        originApproved: true,
      },
      {
        origins: ALLOWED,
        fetchImpl,
        lookup,
        maxBytes: 32,
      }
    );
    assert.equal(result.status, "too-large");
    assert.equal(result.reason, "too-large");
    assert.equal(result.declaredBytes, 9999);
    assert.equal(result.evidence.bodyRead, false);
    assert.equal(fetchImpl.calls.length, 1);
  }

  {
    const lookup = makeLookup();
    let reads = 0;
    let cancelled = false;
    const body = {
      getReader() {
        return {
          async read() {
            reads += 1;
            if (reads === 1) return { done: false, value: new Uint8Array(40) };
            return { done: true };
          },
          async cancel() {
            cancelled = true;
          },
          releaseLock() {},
        };
      },
    };
    const fetchImpl = makeFetch(() => ({
      status: 200,
      ok: true,
      statusText: "OK",
      headers: new Headers({ "content-type": "text/csv" }),
      body,
    }));
    const result = await verifyContent(
      {
        url: "https://data.example.gov/stream.csv",
        rightsAllowed: true,
        originApproved: true,
      },
      {
        origins: ALLOWED,
        fetchImpl,
        lookup,
        maxBytes: 32,
      }
    );
    assert.equal(result.status, "too-large");
    assert.equal(result.reason, "too-large");
    assert.equal(result.bytesRead, 40);
    assert.equal(result.evidence.bodyRead, true);
    assert.equal(cancelled, true);
    assert.equal(reads, 1);
  }

  {
    const lookup = makeLookup();
    const fetchImpl = makeFetch(() =>
      new Response("a,b\n1,2\n", {
        status: 200,
        headers: { "content-type": "text/csv" },
      })
    );
    const result = await verifyContent(
      {
        url: "https://data.example.gov/exact.csv",
        rightsAllowed: true,
        originApproved: true,
      },
      {
        origins: ALLOWED,
        fetchImpl,
        lookup,
        maxBytes: 8,
      }
    );
    assert.equal(result.status, "verified");
    assert.equal(result.bytes, 8);
  }
});
