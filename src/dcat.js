import { toolDefinitions } from "./nodes/tools.js";
// DCAT 3 JSON-LD builders for datasets, views, the service and the catalog.

import { context, SPEC_URI } from "./lib.js";
import { DATASETS, datasetSlug, viewSlug, allowedFilters } from "./registry.js";

export function datasetToJsonLd(ds, origin) {
  const doc = {
    "@context": context(origin),
    "@id": `${origin}/dcp/datasets/${datasetSlug(ds)}`,
    "@type": "dcat:Dataset",
    "dct:identifier": ds.id,
    "dct:title": ds.title,
    "dct:description": ds.description,
    "dct:publisher": { "@type": "foaf:Agent", "foaf:name": ds.publisher },
    "dct:license": ds.licence.url,
    "dct:rights": ds.licence.credit,
    "dcat:keyword": ds.keywords || [],
    "dcat:landingPage": ds.landingPage,
  };
  if (ds.version) doc["dcat:version"] = ds.version;
  if (ds.modified) doc["dct:modified"] = ds.modified;
  if (ds.theme) doc["dcat:theme"] = ds.theme;
  if (ds.temporal) {
    doc["dct:temporal"] = {
      "@type": "dct:PeriodOfTime",
      "dcat:startDate": ds.temporal.start,
      "dcat:endDate": ds.temporal.end,
    };
  }
  if (ds.temporalResolution) doc["dcat:temporalResolution"] = ds.temporalResolution;
  if (ds.accrualPeriodicity) doc["dct:accrualPeriodicity"] = ds.accrualPeriodicity;

  const distributions = [];
  for (const v of ds.views || []) {
    distributions.push({
      "@id": `${origin}/dcp/views/${viewSlug(ds, v)}`,
      "@type": "dcat:Distribution",
      "dct:title": v.name,
      "dcp:shape": v.shape,
      "dcp:schema": `${origin}/dcp/schemas/${viewSlug(ds, v)}.json`,
      "dcp:filter": allowedFilters(v),
      "dcp:maxPageSize": v.maxPageSize,
      "dcat:accessURL": `${origin}/dcp/query`,
      "dcat:accessService": `${origin}/dcp/service`,
      "dcat:mediaType": "application/json",
      "dct:conformsTo": SPEC_URI,
    });
  }
  for (const b of ds.bulk || []) {
    distributions.push({
      "@id": `${origin}/dcp/bulk/${datasetSlug(ds)}-${b.slug}`,
      "@type": "dcat:Distribution",
      "dct:title": b.title,
      "dcat:downloadURL": b.url,
      "dcat:mediaType": b.mediaType,
      "dct:format": b.format,
      "dct:conformsTo": SPEC_URI,
    });
  }
  if (distributions.length) doc["dcat:distribution"] = distributions;
  return doc;
}

export function serviceJsonLd(origin) {
  return {
    "@context": context(origin),
    "@id": `${origin}/dcp/service`,
    "@type": "dcat:DataService",
    "dct:title": "Talk to public data — DCP 0.1 service",
    "dct:description":
      "One query endpoint over open datasets: DCAT 3 descriptions, views of rows, receipts with licence and provenance.",
    "dcat:endpointURL": `${origin}/dcp/query`,
    "dcat:endpointDescription": `${origin}/dcp/openapi.json`,
    "dcat:servesDataset": DATASETS.filter((d) => d.status !== "excluded").map((d) => `${origin}/dcp/datasets/${datasetSlug(d)}`),
    "dct:conformsTo": SPEC_URI,
  };
}

export function catalogJsonLd(origin) {
  return {
    "@context": context(origin),
    "@id": `${origin}/dcp/catalog`,
    "@type": "dcat:Catalog",
    "dct:title": "Talk to public data — DCP 0.1 catalog",
    "dct:description": "A DCAT 3 catalog of open datasets exposed as queryable views of rows, with a small DCP profile.",
    "dct:publisher": { "@type": "foaf:Agent", "foaf:name": "open-data-dcp demo" },
    "dct:conformsTo": SPEC_URI,
    "dcat:dataset": DATASETS.map((d) => datasetToJsonLd(d, origin)),
    "dcat:service": [serviceJsonLd(origin)],
  };
}

// The well-known document is a compact DCAT catalog pointing at each dataset record.
export function wellKnownJsonLd(origin) {
  return {
    "@context": context(origin),
    "@id": `${origin}/.well-known/dcp`,
    "@type": "dcat:Catalog",
    "dct:title": "Talk to public data — DCP 0.1",
    "dct:description": "DCP 0.1 service. Dataset records use DCAT 3; queries use views of rows.",
    "dct:conformsTo": SPEC_URI,
    "dcat:service": [serviceJsonLd(origin)],
    "dcat:dataset": DATASETS.map((d) => ({
      "@id": `${origin}/dcp/datasets/${datasetSlug(d)}`,
      "@type": "dcat:Dataset",
      "dct:identifier": d.id,
      "dct:title": d.title,
      "dct:license": d.licence.url,
    })),
  };
}

export function frictionlessSchema(ds, v, origin) {
  const fields = v.columns.map((c) => {
    const f = { name: c.name, type: c.type };
    if (c.role) f.role = c.role;
    if (c.unit) f.unit = c.unit;
    if (c.description) f.description = c.description;
    if (c.filters && c.filters.length) f.filters = c.filters;
    return f;
  });
  const out = {
    resource: `${origin}/dcp/views/${viewSlug(ds, v)}`,
    "dc:title": v.name,
    "dc:description": `View ${v.name} of ${ds.title}`,
    fields,
  };
  return out;
}

export function openApi(origin) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Talk to public data — DCP 0.1",
      version: "0.1.0",
      description:
        "DCP 0.1: catalog, dataset descriptions (DCAT 3 JSON-LD), search, and POST /dcp/query over views of rows. Errors are RFC 9457 problem+json.",
    },
    servers: [{ url: origin }],
    paths: {
      ...Object.fromEntries(toolDefinitions.map(({ function: fn }) => [`/dcp/${fn.name}`, {
        post: {
          operationId: fn.name, summary: fn.description,
          requestBody: { required: true, content: { "application/json": { schema: fn.parameters } } },
          responses: { 200: { description: "Metadata only; no publisher observations" }, default: { $ref: "#/components/responses/Problem" } },
        },
      }])),
      "/dcp/questions": { post: {
        summary: "Ask a question or refine a previous answer",
        requestBody: { required: true, content: { "application/json": { schema: {
          type: "object", required: ["question"], additionalProperties: false,
          properties: { question: { type: "string", minLength: 1, maxLength: 500 }, context: { type: "object" },
            source: { type: "object", required: ["candidateId"], properties: { candidateId: { type: "string" } } }, stream: { type: "boolean" } },
        } } } },
        responses: { 200: { description: "Answer with evidence, clarification or reason no figure can be provided", content: { "application/json": {}, "application/x-ndjson": {} } }, default: { $ref: "#/components/responses/Problem" } },
      } },
      "/dcp/questions/manifest": { get: { summary: "Metadata coverage, freshness and gaps", responses: { 200: { description: "Index manifest" } } } },
      "/dcp/questions/replay/{token}": { get: {
        summary: "Recheck an answer against the original publisher",
        parameters: [{ name: "token", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Fresh result and change status" }, default: { $ref: "#/components/responses/Problem" } },
      } },
      "/.well-known/dcp": { get: { summary: "Service discovery (DCAT 3 JSON-LD)", responses: { 200: { description: "OK" } } } },
      "/dcp/catalog": { get: { summary: "DCAT 3 catalog", responses: { 200: { description: "OK" } } } },
      "/dcp/datasets": { get: { summary: "List registered datasets plus verified connector summaries", responses: { 200: { description: "OK" } } } },
      "/dcp/auth": { get: { summary: "Provider authentication status and OAuth metadata (no credential values)", responses: { 200: { description: "OK" } } } },
      "/dcp/auth/{provider}": { get: {
        summary: "Authentication status for one provider (huggingface or kaggle)",
        parameters: [{ name: "provider", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "OK" }, 404: { $ref: "#/components/responses/Problem" } },
      } },
      "/dcp/assets/manifest": { get: { summary: "Published verified-asset registry manifest", responses: { 200: { description: "OK" }, 503: { $ref: "#/components/responses/Problem" } } } },
      "/dcp/assets": {
        get: {
          summary: "List verified asset profiles (metadata only)",
          parameters: [
            { name: "status", in: "query", schema: { type: "string" } },
            { name: "source", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500 } },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: { 200: { description: "OK" }, 400: { $ref: "#/components/responses/Problem" }, 503: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/assets/{encodedKey}": {
        get: {
          summary: "Describe one verified asset profile (metadata only)",
          parameters: [{ name: "encodedKey", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "OK" }, 404: { $ref: "#/components/responses/Problem" }, 503: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/datasets/{key}": {
        get: {
          summary: "Describe one dataset (DCAT 3 JSON-LD)",
          parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "OK" }, 404: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/datasets/{key}/bulk": {
        get: {
          summary: "Bulk file distributions",
          parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "OK" }, 404: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/search": {
        get: {
          summary: "Search datasets",
          parameters: [{ name: "q", in: "query", schema: { type: "string" } }],
          responses: { 200: { description: "OK" } },
        },
      },
      "/dcp/query": {
        post: {
          summary: "Query a view; returns rows and a receipt",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Query" } } } },
          responses: {
            200: { description: "Result", content: { "application/json": { schema: { $ref: "#/components/schemas/Result" } } } },
            400: { $ref: "#/components/responses/Problem" },
            403: { $ref: "#/components/responses/Problem" },
            404: { $ref: "#/components/responses/Problem" },
            502: { $ref: "#/components/responses/Problem" },
          },
        },
      },
      "/dcp/sql": {
        post: {
          summary: "Run a small SQL statement over a view (translated to a DCP query)",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] } } } },
          responses: { 200: { description: "Result plus the translated query" }, 400: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/open": {
        post: {
          summary: "Open a catalog resource URL (CSV, TSV, JSON or GeoJSON) as rows",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { url: { type: "string" }, limit: { type: "integer" }, cursor: { type: "string" } }, required: ["url"] } } } },
          responses: { 200: { description: "Rows read from the resource" }, 400: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/q/{token}": {
        get: {
          summary: "Run or replay a query from its canonical token",
          parameters: [{ name: "token", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "Result" }, 400: { $ref: "#/components/responses/Problem" } },
        },
      },
      "/dcp/schemas/{slug}.json": {
        get: {
          summary: "Frictionless Table Schema for a view",
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "OK" }, 404: { $ref: "#/components/responses/Problem" } },
        },
      },
    },
    components: {
      schemas: {
        Query: {
          type: "object",
          properties: {
            view: { type: "string", description: "datasetId#viewName" },
            select: { type: "array", items: { type: "string" } },
            filter: { type: "object", additionalProperties: { type: "object" } },
            order: { type: "array", items: { type: "string" } },
            limit: { type: "integer", minimum: 1 },
            cursor: { type: "string" },
            licence: { type: "object", properties: { requireCommercial: { type: "boolean" }, allowShareAlike: { type: "boolean" } } },
          },
          required: ["view"],
        },
        Result: {
          type: "object",
          properties: {
            columns: { type: "array", items: { type: "object", properties: { name: { type: "string" }, type: { type: "string" } } } },
            rows: { type: "array", items: { type: "array" } },
            rowCount: { type: "integer" },
            next: { type: ["string", "null"] },
            receipt: { type: "object" },
          },
        },
        Problem: {
          type: "object",
          properties: {
            type: { type: "string" },
            title: { type: "string" },
            status: { type: "integer" },
            detail: { type: "string" },
            code: { type: "string" },
          },
        },
      },
      responses: {
        Problem: { description: "RFC 9457 problem", content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } } },
      },
    },
  };
}