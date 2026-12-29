// Cloudflare Worker entry: DCP 0.1 demo (DCAT 3 catalog + views of rows + receipts).

import { DATASETS, findDataset, findViewBySlug, summary, slug } from "./registry.js";
import { datasetToJsonLd, catalogJsonLd, wellKnownJsonLd, serviceJsonLd, frictionlessSchema, openApi } from "./dcat.js";
import { jsonResponse, problemResponse, withSecurity, Problem, b64urlDecode, b64urlEncode, stableStringify } from "./lib.js";
import { parseQueryInput, execute, canonicalToken, searchDatasets } from "./query.js";
import { parseSql } from "./sql.js";
import { checkUrl, openTable, openUrlFromId, buildOpenDataset } from "./open.js";
import { createAssetRuntime, isVerifiedDatasetId, assetKeyFromVerifiedDatasetId } from "./assets/runtime.js";
import { authCatalog, providerAuthStatus } from "./adapters/common.js";

import { cachedTable } from "./resource-cache.js";
import { createNodeTools, handleNodeRequest } from "./nodes/tools.js";

const LD = "application/ld+json; charset=utf-8";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (request.method === "OPTIONS") return preflight();

      const assetRoute =
        path === "/dcp/assets" ||
        path === "/dcp/assets/manifest" ||
        path.startsWith("/dcp/assets/");
      if (assetRoute) {
        if (request.method !== "GET") {
          throw new Problem(405, "invalid-query", "Use GET", "GET the verified asset routes.");
        }
        const runtime = createAssetRuntime({ env, ctx, origin });
        if (path === "/dcp/assets/manifest") {
          const manifest = await runtime.getManifest();
          return withSecurity(jsonResponse(manifest, { origin, cacheControl: "no-store" }));
        }
        if (path === "/dcp/assets") {
          const page = await runtime.listAssets({
            status: url.searchParams.get("status"),
            source: url.searchParams.get("source"),
            limit: url.searchParams.get("limit"),
            cursor: url.searchParams.get("cursor"),
          });
          return withSecurity(jsonResponse(page, { origin }));
        }
        const rawKey = path.slice("/dcp/assets/".length);
        let assetKey;
        try {
          assetKey = decodeURIComponent(rawKey);
        } catch {
          throw new Problem(
            400,
            "invalid-query",
            "Invalid asset key",
            "The asset key is not valid percent-encoding."
          );
        }
        if (!assetKey) {
          throw new Problem(404, "asset-not-found", "Asset not found", "No published asset key was given.");
        }
        const profile = await runtime.getAsset(assetKey);
        if (!profile) {
          throw new Problem(
            404,
            "asset-not-found",
            "Asset not found",
            `No published asset with key "${assetKey}".`
          );
        }
        return withSecurity(jsonResponse(profile, { origin }));
      }

      const nodeRoute = path === "/dcp/search_nodes" || path === "/dcp/get_node";
      const questionRoute = path === "/dcp/questions" || path === "/dcp/questions/manifest" || path.startsWith("/dcp/questions/replay/");
      if (nodeRoute || questionRoute) {
        const { createNodeService } = await import("./nodes/service.js");
        const tools = createNodeTools(createNodeService(env, ctx, { origin }));
        if (nodeRoute) {
          const response = await handleNodeRequest(request, tools);
          if (response) return response;
          throw new Problem(404, "not-found", "Unknown tool", "Check the tool path.");
        }
        const { handleQuestions } = await import("./questions/api.js");
        const response = await handleQuestions(request, { env, ctx, origin, tools });
        if (!response) throw new Problem(404, "not-found", "Unknown question route", "Check the question path.");
        return withSecurity(response);
      }

      if (url.pathname === "/.well-known/dcp") {
        return jsonResponse(wellKnownJsonLd(origin), { origin, contentType: LD });
      }
      if (url.pathname === "/dcp/catalog") {
        return jsonResponse(catalogJsonLd(origin), { origin, contentType: LD });
      }
      if (url.pathname === "/dcp/service") {
        return jsonResponse(serviceJsonLd(origin), { origin, contentType: LD });
      }
      if (url.pathname === "/dcp/openapi.json") {
        return jsonResponse(openApi(origin), { origin });
      }
      if (url.pathname === "/dcp" || url.pathname === "/dcp/") {
        return jsonResponse(
          {
            name: "open-data-dcp",
            protocol: "DCP 0.1",
            description: "One way to ask for open data. Dataset records are DCAT 3 JSON-LD; queries run over views of rows.",
            catalog: `${origin}/dcp/catalog`,
            openapi: `${origin}/dcp/openapi.json`,
            endpoints: ["/.well-known/dcp", "/dcp/catalog", "/dcp/datasets", "/dcp/datasets/{key}", "/dcp/auth", "/dcp/auth/{provider}", "/dcp/assets", "/dcp/assets/manifest", "/dcp/assets/{encodedKey}", "/dcp/search?q=", "/dcp/search_nodes", "/dcp/get_node", "/dcp/questions", "/dcp/questions/manifest", "/dcp/questions/replay/{token}", "/dcp/query", "/dcp/sql", "/dcp/open", "/dcp/q/{token}", "/dcp/schemas/{slug}.json"],
          },
          { origin }
        );
      }

      if (path === "/dcp/auth" || path.startsWith("/dcp/auth/")) {
        if (request.method !== "GET") {
          throw new Problem(405, "invalid-query", "Use GET", "GET the provider authentication status.");
        }
        const authSpecs = DATASETS.map((ds) => ds.auth).filter(Boolean);
        if (path === "/dcp/auth") {
          return withSecurity(jsonResponse(authCatalog(authSpecs, env), { origin }));
        }
        const provider = path.slice("/dcp/auth/".length);
        const spec = authSpecs.find((auth) => auth.provider === provider);
        const status = spec ? providerAuthStatus(spec, env) : null;
        if (!status) {
          throw new Problem(404, "provider-not-found", "Unknown auth provider",
            `No authentication provider named "${provider}".`, { available: ["huggingface", "kaggle"] });
        }
        return withSecurity(jsonResponse(status, { origin }));
      }

      if (path === "/dcp/datasets") {
        const list = DATASETS.map(summary);
        let verifiedDatasets = [];
        try {
          if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") {
            const runtime = createAssetRuntime({ env, ctx, origin });
            verifiedDatasets = await runtime.listVerifiedDatasets();
          }
        } catch {
          verifiedDatasets = [];
        }
        return jsonResponse(
          {
            count: list.length,
            datasets: list,
            verifiedDatasets,
            verifiedCount: verifiedDatasets.length,
          },
          { origin }
        );
      }

      if (path.startsWith("/dcp/datasets/")) {
        const rest = path.slice("/dcp/datasets/".length);
        if (rest.endsWith("/bulk")) {
          const key = decodeURIComponent(rest.slice(0, -"/bulk".length));
          const ds = findDataset(key);
          if (!ds) throw new Problem(404, "dataset-not-found", "Unknown dataset", `No dataset with id "${key}".`);
          if (ds.status === "excluded") {
            throw new Problem(403, "licence-denied", "Dataset is excluded from the open layer", ds.excludedReason || "This dataset does not pass the open-licence test.");
          }
          const files = (ds.bulk || []).map((b) => ({
            title: b.title,
            format: b.format,
            mediaType: b.mediaType,
            url: b.url,
            licence: { id: ds.licence.id, url: ds.licence.url, credit: ds.licence.credit },
          }));
          if (!files.length) throw new Problem(404, "not-offered", "No bulk file", `Dataset "${ds.id}" has no bulk distribution.`);
          return jsonResponse({ dataset: ds.id, files }, { origin });
        }
        const key = decodeURIComponent(rest);
        if (key.startsWith("open:") || key.startsWith("open-")) {
          const dyn = await resolveDynamicDataset(origin, key, ctx);
          if (dyn) return jsonResponse(datasetToJsonLd(dyn, origin), { origin, contentType: LD });
        }
        let verifiedId = null;
        if (key.startsWith("verified:")) {
          verifiedId = key;
        } else if (key.startsWith("verified-")) {
          const candidate = "verified:" + key.slice("verified-".length);
          if (assetKeyFromVerifiedDatasetId(candidate) !== null) verifiedId = candidate;
        }
        if (verifiedId) {
          const runtime = createAssetRuntime({ env, ctx, origin });
          const dyn = await runtime.resolveVerifiedDataset(verifiedId);
          return jsonResponse(datasetToJsonLd(dyn, origin), { origin, contentType: LD });
        }
        const ds = findDataset(key);
        if (!ds) throw new Problem(404, "dataset-not-found", "Unknown dataset", `No dataset with id "${key}".`);
        return jsonResponse(datasetToJsonLd(ds, origin), { origin, contentType: LD });
      }

      if (path === "/dcp/search") {
        const q = url.searchParams.get("q") || "";
        const results = searchDatasets(q);
        return jsonResponse({ query: q, count: results.length, results }, { origin });
      }

      if (path.startsWith("/dcp/schemas/")) {
        const slugPart = decodeURIComponent(path.slice("/dcp/schemas/".length)).replace(/\.json$/, "");
        if (slugPart.startsWith("open-")) {
          const base = slugPart.endsWith("--rows") ? slugPart.slice(0, -"--rows".length) : slugPart;
          const dyn = await resolveDynamicDataset(origin, base, ctx);
          if (dyn) return jsonResponse(frictionlessSchema(dyn, dyn.views[0], origin), { origin });
        }
        if (slugPart.startsWith("verified-")) {
          const base = slugPart.endsWith("--rows") ? slugPart.slice(0, -"--rows".length) : slugPart;
          const candidate = "verified:" + base.slice("verified-".length);
          if (assetKeyFromVerifiedDatasetId(candidate) !== null) {
            const runtime = createAssetRuntime({ env, ctx, origin });
            const dyn = await runtime.resolveVerifiedDataset(candidate);
            return jsonResponse(frictionlessSchema(dyn, dyn.views[0], origin), { origin });
          }
        }
        const found = findViewBySlug(slugPart);
        if (!found) throw new Problem(404, "dataset-not-found", "Unknown view schema", `No view with slug "${slugPart}".`);
        return jsonResponse(frictionlessSchema(found.dataset, found.view, origin), { origin });
      }

      if (path === "/dcp/query") {
        if (request.method !== "POST") {
          throw new Problem(405, "invalid-query", "Use POST", "POST a JSON query body to /dcp/query.");
        }
        let input;
        try {
          input = await request.json();
        } catch {
          throw new Problem(400, "invalid-query", "Invalid JSON", "The request body is not valid JSON.");
        }
        const plan = parseQueryInput(input, await openOptions(origin, input, ctx, env));
        return await respondWithCache(origin, plan, canonicalToken(plan), ctx, env);
      }

      if (path === "/dcp/sql") {
        if (request.method !== "POST") {
          throw new Problem(405, "invalid-query", "Use POST", 'POST { "sql": "SELECT ..." } to /dcp/sql.');
        }
        let input;
        try {
          input = await request.json();
        } catch {
          throw new Problem(400, "invalid-query", "Invalid JSON", "The request body is not valid JSON.");
        }
        if (!input || typeof input.sql !== "string") {
          throw new Problem(400, "invalid-query", "Missing sql", 'Send a JSON object with a "sql" string.');
        }
        const translated = parseSql(input.sql);
        if (input.licence && typeof input.licence === "object") translated.licence = input.licence;
        if (input.cursor != null && translated.cursor == null) translated.cursor = String(input.cursor);
        const plan = parseQueryInput(translated, await openOptions(origin, translated, ctx, env));
        const token = canonicalToken(plan);
        const out = await loadResult(origin, plan, token, ctx, env);
        return jsonResponse({ ...out.result, query: translated }, { origin, extraHeaders: { "x-dcp-cache": out.cache } });
      }

      if (path === "/dcp/open") {
        if (request.method !== "POST") {
          throw new Problem(405, "invalid-query", "Use POST", 'POST { "url": "https://..." } to /dcp/open.');
        }
        let input;
        try {
          input = await request.json();
        } catch {
          throw new Problem(400, "invalid-query", "Invalid JSON", "The request body is not valid JSON.");
        }
        if (!input || typeof input.url !== "string") {
          throw new Problem(400, "invalid-query", "Missing url", 'Send a JSON object with a "url" string.');
        }
        const target = checkUrl(input.url).toString();
        let limit = input.limit == null ? 25 : Number(input.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
          throw new Problem(400, "invalid-query", "Invalid limit", "limit must be an integer between 1 and 500.");
        }
        let offset = 0;
        if (input.cursor != null) {
          try {
            const c = JSON.parse(b64urlDecode(String(input.cursor)));
            if (!Number.isInteger(c.o) || c.o < 0) throw new Error("bad cursor");
            offset = c.o;
          } catch {
            throw new Problem(400, "invalid-query", "Invalid cursor", "The cursor is not valid for this resource.");
          }
        }
        const table = await loadOpenTable(origin, target, ctx);
        const openDs = buildOpenDataset(target, table);
        const rows = table.rows.slice(offset, offset + limit);
        const next = offset + rows.length < table.rows.length ? b64urlEncode(stableStringify({ o: offset + rows.length })) : null;
        let host = "";
        try {
          host = new URL(table.source.url).host;
        } catch {
          host = "";
        }
        return jsonResponse(
          {
            dataset: openDs.id,
            view: `${openDs.id}#rows`,
            schema: `${origin}/dcp/schemas/${slug(openDs.id)}--rows.json`,
            source: table.source,
            columns: table.columns,
            rows: rows.map((r) => table.columns.map((_, i) => (r[i] === undefined ? null : r[i]))),
            rowCount: rows.length,
            totalRows: table.rows.length,
            truncated: Boolean(table.truncated),
            complete: table.complete,
            truncationReasons: table.truncationReasons,
            next,
            receipt: {
              dataset: "resource",
              publisher: host,
              sources: [table.source.url],
              fetchedAt: table.retrievedAt,
              truncated: table.truncated,
              complete: table.complete,
              temporaryCopy: table.cache === "hit",
              licence: { id: "see-resource", url: table.source.url, commercial: null, shareAlike: null },
              credit: "The licence and credit follow the catalog record for this resource.",
              changes: [],
              canonical: `${origin}/dcp/open`,
              cache: table.cache,
            },
          },
          { origin, extraHeaders: { "x-dcp-cache": table.cache } }
        );
      }

      if (path.startsWith("/dcp/q/")) {
        const token = decodeURIComponent(path.slice("/dcp/q/".length));
        let input;
        try {
          input = JSON.parse(b64urlDecode(token));
        } catch {
          throw new Problem(400, "invalid-query", "Invalid token", "The canonical token could not be decoded.");
        }
        const plan = parseQueryInput(input, await openOptions(origin, input, ctx, env));
        return await respondWithCache(origin, plan, canonicalToken(plan), ctx, env);
      }

      // Everything else is a static asset (with security headers added).
      if (env && env.ASSETS) {
        const res = await env.ASSETS.fetch(request);
        return withSecurity(res);
      }
      return new Response("Not found", { status: 404 });
    } catch (err) {
      if (err instanceof Problem) return problemResponse(origin, err);
      console.error("Worker request failed: internal-error");
      return problemResponse(origin, new Problem(500, "internal-error", "Internal error", "The gateway hit an unexpected error."));
    }
  },
};

function preflight() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
    },
  });
}

function viewDatasetId(input) {
  if (input && typeof input.view === "string" && input.view.includes("#")) {
    return input.view.slice(0, input.view.indexOf("#"));
  }
  if (input && input.dataset) return String(input.dataset);
  return null;
}

async function resolveDynamicDataset(origin, idOrSlug, ctx) {
  let id = null;
  if (typeof idOrSlug === "string") {
    if (idOrSlug.startsWith("open:")) id = idOrSlug;
    else if (idOrSlug.startsWith("open-")) id = "open:" + idOrSlug.slice(5);
  }
  if (!id) return null;
  const url = openUrlFromId(id);
  if (!url) throw new Problem(400, "invalid-query", "Invalid opened-resource id", "Open the resource again with POST /dcp/open.");
  checkUrl(url);
  const table = await loadOpenTable(origin, url, ctx);
  return buildOpenDataset(url, table);
}

async function openOptions(origin, input, ctx, env) {
  const id = viewDatasetId(input);
  if (!id) return {};
  if (id.startsWith("open:") || id.startsWith("open-")) {
    return { dataset: await resolveDynamicDataset(origin, id, ctx) };
  }
  if (isVerifiedDatasetId(id)) {
    const runtime = createAssetRuntime({ env, ctx, origin });
    return { dataset: await runtime.resolveVerifiedDataset(id) };
  }
  return {};
}

async function loadOpenTable(origin, url, ctx) {
  return cachedTable(url, () => openTable(url), { origin, ctx, cache: globalThis.caches?.default ?? null });
}

async function loadResult(origin, plan, token, ctx, env) {
  // The opened table already has a cache policy. A second cache would bypass
  // no-store, preserve stale parser versions and outlive its original source.
  if (plan.dataset._table) {
    const { result } = await execute(plan, origin, env);
    return { result, cache: plan.dataset._table.cache };
  }
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request(`${origin}/dcp/q/${token}`, { method: "GET" });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      try {
        const data = await hit.json();
        data.receipt.cache = "hit";
        return { result: data, cache: "hit" };
      } catch {
        /* fall through to a fresh read */
      }
    }
  }

  const { result } = await execute(plan, origin, env);
  if (cache) {
    const stored = new Response(JSON.stringify(result), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
    const put = cache.put(cacheKey, stored).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(put);
    else await put;
  }
  return { result, cache: "miss" };
}

async function respondWithCache(origin, plan, token, ctx, env) {
  const out = await loadResult(origin, plan, token, ctx, env);
  return jsonResponse(out.result, { origin, extraHeaders: { "x-dcp-cache": out.cache } });
}