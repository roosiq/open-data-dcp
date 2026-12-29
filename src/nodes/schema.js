// Strict validation for the shared node tools. The OpenAI-style function
// schemas in specs/.../contracts/node-tools.json are the source of truth for
// request arguments; response checks enforce the minimal wire invariants and
// the no-raw-rows boundary.

import contractTools from "../../specs/001-open-data-questions/contracts/node-tools.json" with { type: "json" };
import { Problem, stableStringify } from "../lib.js";
import { LIMITS } from "../questions/limits.js";

export const toolDefinitions = contractTools;

const toolSchemas = new Map();
for (const entry of contractTools) {
  if (entry && entry.type === "function" && entry.function && typeof entry.function.name === "string") {
    toolSchemas.set(entry.function.name, entry.function.parameters);
  }
}

function schemaFor(name) {
  const schema = toolSchemas.get(name);
  if (!schema) throw new Error(`Missing node tool schema: ${name}`);
  return schema;
}

const searchSchema = schemaFor("search_nodes");
const getNodeSchema = schemaFor("get_node");
const filterSchema = searchSchema.properties.filters;
const SEARCH_LIMIT_MAX = searchSchema.properties.limit.maximum;
const KINDS = new Set(filterSchema.properties.kinds.items.enum);
const CONCEPT_TYPES = new Set(filterSchema.properties.conceptTypes.items.enum);
const ORIGINS = new Set(["index", "live"]);
const HANDLE_FIELDS = new Set(["nodeId", "snapshot", "cursor"]);
const NODE_ID_RE = new RegExp(getNodeSchema.properties.nodeId.pattern);
const SNAPSHOT_RE = new RegExp(getNodeSchema.properties.snapshot.pattern);
const CURSOR_RE = new RegExp(searchSchema.properties.cursor.pattern);
const OVERLAY_ID_RE = /^[A-Za-z0-9_-]{22,64}$/;
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const RAW_ROW_KEYS = new Set([
  "rows",
  "rawrows",
  "raw_rows",
  "rowdata",
  "row_data",
  "publisherrows",
  "publisher_rows",
]);
const patternCache = new Map();

function regexFor(pattern) {
  let re = patternCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    patternCache.set(pattern, re);
  }
  return re;
}

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePointLength(value) {
  let n = 0;
  for (const _ of value) n += 1;
  return n;
}

function unknownField() {
  throw new Problem(400, "field-unknown", "Unknown field", "The request contains an unknown property.");
}

function missingField(tool, path) {
  const name = path[path.length - 1];
  if (path.length === 1 && HANDLE_FIELDS.has(name)) {
    throw new Problem(400, "invalid-handle", "Invalid handle", `Missing required handle: ${name}.`);
  }
  throw new Problem(400, "invalid-query", "Invalid query", `Missing required field: ${name}.`);
}

function invalidValue(tool, path, reason) {
  const top = path[0];
  if (HANDLE_FIELDS.has(top)) {
    throw new Problem(400, "invalid-handle", "Invalid handle", `The ${top} handle ${reason}.`);
  }
  const field = path.filter((part) => typeof part === "string").join(".") || "request";
  throw new Problem(400, "invalid-query", "Invalid query", `The ${field} value ${reason}.`);
}

function tooLargeValue(field) {
  throw new Problem(413, "too-large", "Request too large", `The ${field} value exceeds the maximum length.`);
}

function validateSchemaValue(tool, value, schema, path) {
  if (!schema) return;
  if (schema.type === "object") {
    if (!isPlainObject(value)) invalidValue(tool, path, "must be an object");
    const properties = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) unknownField();
      }
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
          missingField(tool, [...path, key]);
        }
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue;
      const childSchema = properties[key];
      if (!childSchema) continue;
      validateSchemaValue(tool, child, childSchema, [...path, key]);
    }
    return;
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) invalidValue(tool, path, "must be an array");
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      invalidValue(tool, path, "has too few items");
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      invalidValue(tool, path, "has too many items");
    }
    if (schema.items) {
      value.forEach((item, index) => validateSchemaValue(tool, item, schema.items, [...path, index]));
    }
    if (schema.uniqueItems) {
      const seen = new Set();
      for (const item of value) {
        const key = stableStringify(item);
        if (seen.has(key)) invalidValue(tool, path, "must contain unique items");
        seen.add(key);
      }
    }
    return;
  }

  if (schema.type === "string") {
    if (typeof value !== "string") invalidValue(tool, path, "must be a string");
    const length = codePointLength(value);
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      const top = path.length === 1 ? path[0] : null;
      if (top && (top === "query" || HANDLE_FIELDS.has(top))) tooLargeValue(top);
      invalidValue(tool, path, "is longer than allowed");
    }
    if (schema.minLength !== undefined && length < schema.minLength) {
      invalidValue(tool, path, "is shorter than allowed");
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      invalidValue(tool, path, "is not an allowed value");
    }
    if (schema.pattern && !regexFor(schema.pattern).test(value)) {
      invalidValue(tool, path, "has an invalid format");
    }
    if (path.length === 1 && path[0] === "query") {
      if (CONTROL_RE.test(value)) invalidValue(tool, path, "contains control characters");
      if (value.trim().length === 0) invalidValue(tool, path, "must not be blank");
    }
    if (path.length === 1 && (path[0] === "nodeId" || path[0] === "snapshot") && value.includes("://")) {
      invalidValue(tool, path, "must not be a URL");
    }
    return;
  }

  if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      invalidValue(tool, path, "must be an integer");
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      invalidValue(tool, path, "is below the minimum");
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      invalidValue(tool, path, "is above the maximum");
    }
    return;
  }

  if (schema.type === "boolean") {
    if (typeof value !== "boolean") invalidValue(tool, path, "must be a boolean");
    return;
  }

  if (schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      invalidValue(tool, path, "must be a number");
    }
  }
}

/** Validate direct tool arguments against the published function parameters. */
export function validateToolArguments(toolName, args) {
  const schema = schemaFor(toolName);
  if (!isPlainObject(args)) {
    throw new Problem(400, "invalid-query", "Invalid request", "Tool arguments must be a JSON object.");
  }
  validateSchemaValue(toolName, args, schema, []);
  return args;
}

function invalidResponse(tool, reason) {
  throw new Problem(500, "internal-error", "Internal error", `The ${tool} service returned an invalid response (${reason}).`);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function assertNoRawRows(tool, value) {
  const ancestors = new WeakSet();

  function walk(current, depth) {
    if (current === null || typeof current !== "object") return;
    if (depth > 200) invalidResponse(tool, "response is nested too deeply");
    if (ancestors.has(current)) invalidResponse(tool, "response contains a cycle");
    ancestors.add(current);
    if (Array.isArray(current)) {
      for (const item of current) walk(item, depth + 1);
    } else {
      for (const [key, child] of Object.entries(current)) {
        if (RAW_ROW_KEYS.has(key.toLowerCase())) invalidResponse(tool, "response contains raw row data");
        walk(child, depth + 1);
      }
    }
    ancestors.delete(current);
  }

  walk(value, 0);
}

function requireStringField(tool, object, key, label) {
  if (typeof object[key] !== "string" || object[key].length === 0) {
    invalidResponse(tool, `${label} must be a non-empty string`);
  }
  return object[key];
}

function requireStringOrNull(tool, object, key, label) {
  if (!(object[key] === null || typeof object[key] === "string")) {
    invalidResponse(tool, `${label} must be a string or null`);
  }
  return object[key];
}

function requireBoolean(tool, object, key, label) {
  if (typeof object[key] !== "boolean") invalidResponse(tool, `${label} must be a boolean`);
  return object[key];
}

function requireInteger(tool, object, key, label, min, max) {
  const value = object[key];
  if (!Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    invalidResponse(tool, `${label} is out of range`);
  }
  return value;
}

function validateSnapshot(tool, snapshot, expectedHandle) {
  if (!isPlainObject(snapshot)) invalidResponse(tool, "snapshot must be an object");
  if (typeof snapshot.handle !== "string" || !SNAPSHOT_RE.test(snapshot.handle)) {
    invalidResponse(tool, "snapshot.handle is malformed");
  }
  if (expectedHandle !== undefined && snapshot.handle !== expectedHandle) {
    invalidResponse(tool, "snapshot.handle does not match the request");
  }
  const snapshotId = requireStringField(tool, snapshot, "snapshotId", "snapshot.snapshotId");
  requireStringField(tool, snapshot, "indexVersion", "snapshot.indexVersion");
  requireStringField(tool, snapshot, "generatedAt", "snapshot.generatedAt");
  requireStringField(tool, snapshot, "ontologyVersion", "snapshot.ontologyVersion");
  if (snapshot.immutableIndexed !== true) {
    invalidResponse(tool, "snapshot.immutableIndexed must be true");
  }
  if (snapshot.overlay === null) {
    if (snapshot.handle !== `s1.${snapshotId}`) {
      invalidResponse(tool, "snapshot.handle does not match snapshotId");
    }
  } else if (isPlainObject(snapshot.overlay)) {
    const overlay = snapshot.overlay;
    if (typeof overlay.id !== "string" || !OVERLAY_ID_RE.test(overlay.id)) {
      invalidResponse(tool, "snapshot.overlay.id is malformed");
    }
    requireStringField(tool, overlay, "expiresAt", "snapshot.overlay.expiresAt");
    requireInteger(tool, overlay, "nodeCount", "snapshot.overlay.nodeCount", 0);
    requireInteger(tool, overlay, "edgeCount", "snapshot.overlay.edgeCount", 0);
    if (snapshot.handle !== `s1.${snapshotId}.${overlay.id}`) {
      invalidResponse(tool, "snapshot.handle does not match snapshotId and overlay id");
    }
  } else {
    invalidResponse(tool, "snapshot.overlay must be an object or null");
  }
  return snapshot;
}

function validateSearchHit(tool, hit) {
  if (!isPlainObject(hit)) invalidResponse(tool, "results entries must be objects");
  for (const key of ["attributes", "mappings", "relationships", "edges", "provenance"]) {
    if (hasOwn(hit, key)) invalidResponse(tool, "results entries must be compact hits");
  }
  if (typeof hit.nodeId !== "string" || !NODE_ID_RE.test(hit.nodeId) || hit.nodeId.includes("://")) {
    invalidResponse(tool, "results[].nodeId is malformed");
  }
  if (!KINDS.has(hit.kind)) invalidResponse(tool, "results[].kind is invalid");
  if (typeof hit.label !== "string") invalidResponse(tool, "results[].label must be a string");
  requireStringOrNull(tool, hit, "labelLang", "results[].labelLang");
  requireInteger(tool, hit, "rank", "results[].rank", 1);
  requireStringOrNull(tool, hit, "source", "results[].source");
  if (!ORIGINS.has(hit.origin)) invalidResponse(tool, "results[].origin is invalid");
  requireBoolean(tool, hit, "indexed", "results[].indexed");
  requireBoolean(tool, hit, "searchedLive", "results[].searchedLive");
  if (hit.origin === "index" && hit.indexed !== true) {
    invalidResponse(tool, "indexed hits must set indexed true");
  }
  if (hit.origin === "live" && (hit.indexed !== false || hit.searchedLive !== true)) {
    invalidResponse(tool, "live hits must set indexed false and searchedLive true");
  }
  if (!isPlainObject(hit.why)) invalidResponse(tool, "results[].why must be an object");
  const branches = hit.why.branches;
  if (!isPlainObject(branches)) invalidResponse(tool, "results[].why.branches must be an object");
  for (const branch of ["lexical", "semantic", "graph"]) {
    if (!hasOwn(branches, branch)) invalidResponse(tool, "results[].why.branches is incomplete");
    if (branches[branch] !== null && !isPlainObject(branches[branch])) {
      invalidResponse(tool, "results[].why.branches entries must be objects or null");
    }
  }
  const rrf = hit.why.rrf;
  if (!isPlainObject(rrf) || rrf.k !== 60 || typeof rrf.score !== "number" || !Number.isFinite(rrf.score)) {
    invalidResponse(tool, "results[].why.rrf is invalid");
  }
}

/** Validate minimal search_nodes response invariants and the no-rows boundary. */
export function validateSearchResponse(response, args) {
  const tool = "search_nodes";
  if (!isPlainObject(response)) invalidResponse(tool, "response must be an object");
  if (response.version !== 1 || response.tool !== "search_nodes") {
    invalidResponse(tool, "version or tool is invalid");
  }
  if (hasOwn(response, "query")) invalidResponse(tool, "response must not echo query text");
  validateSnapshot(tool, response.snapshot);
  requireStringField(tool, response, "queryHash", "queryHash");
  if (!Array.isArray(response.results)) invalidResponse(tool, "results must be an array");

  const page = response.page;
  if (!isPlainObject(page)) invalidResponse(tool, "page must be an object");
  requireInteger(tool, page, "limit", "page.limit", 1, SEARCH_LIMIT_MAX);
  requireInteger(tool, page, "returned", "page.returned", 0);
  requireInteger(tool, page, "totalMatched", "page.totalMatched", 0);
  requireBoolean(tool, page, "totalMatchedIsLowerBound", "page.totalMatchedIsLowerBound");
  requireBoolean(tool, page, "truncated", "page.truncated");
  if (!(page.nextCursor === null || (typeof page.nextCursor === "string" && codePointLength(page.nextCursor) <= LIMITS.cursorChars && CURSOR_RE.test(page.nextCursor)))) {
    invalidResponse(tool, "page.nextCursor is malformed");
  }
  if (!Array.isArray(page.capReasons) || page.capReasons.some((reason) => typeof reason !== "string")) {
    invalidResponse(tool, "page.capReasons must be an array of strings");
  }
  if (page.returned !== response.results.length) {
    invalidResponse(tool, "page.returned must equal results.length");
  }
  if (response.results.length > page.limit) {
    invalidResponse(tool, "results exceed page.limit");
  }
  if (page.totalMatched < page.returned) {
    invalidResponse(tool, "page.totalMatched cannot be below page.returned");
  }

  let previousRank = 0;
  for (const hit of response.results) {
    validateSearchHit(tool, hit);
    if (hit.rank <= previousRank) invalidResponse(tool, "results ranks must increase");
    previousRank = hit.rank;
  }
  if ((!args || args.cursor === undefined) && response.results.length > 0 && response.results[0].rank !== 1) {
    invalidResponse(tool, "first page must start at rank 1");
  }

  if (!Array.isArray(response.sources)) invalidResponse(tool, "sources must be an array");
  for (const source of response.sources) {
    if (!isPlainObject(source)) invalidResponse(tool, "sources entries must be objects");
    if (typeof source.source !== "string") invalidResponse(tool, "sources[].source must be a string");
  }
  if (!Array.isArray(response.gaps) || response.gaps.some((gap) => typeof gap !== "string")) {
    invalidResponse(tool, "gaps must be an array of strings");
  }
  assertNoRawRows(tool, response);
  return response;
}

function validateMappings(tool, node) {
  if (node.kind === "concept") {
    if (node.mappings !== null) invalidResponse(tool, "concept node mappings must be null");
    return;
  }
  if (!isPlainObject(node.mappings)) invalidResponse(tool, "node.mappings must be an object");
  const byType = node.mappings.byType;
  if (!isPlainObject(byType)) invalidResponse(tool, "node.mappings.byType must be an object");
  for (const type of CONCEPT_TYPES) {
    if (!hasOwn(byType, type) || !Array.isArray(byType[type])) {
      invalidResponse(tool, "node.mappings.byType must include all seven concept types as arrays");
    }
  }
  for (const key of Object.keys(byType)) {
    if (!CONCEPT_TYPES.has(key)) invalidResponse(tool, "node.mappings.byType has an unknown concept type");
  }
  const counts = node.mappings.counts;
  if (!isPlainObject(counts)) invalidResponse(tool, "node.mappings.counts must be an object");
  for (const key of ["same", "related", "unresolved", "notApplicable"]) {
    requireInteger(tool, counts, key, `node.mappings.counts.${key}`, 0);
  }
}

/** Validate minimal get_node response invariants and the no-rows boundary. */
export function validateGetNodeResponse(response, args) {
  const tool = "get_node";
  if (!isPlainObject(response)) invalidResponse(tool, "response must be an object");
  if (response.version !== 1 || response.tool !== "get_node") {
    invalidResponse(tool, "version or tool is invalid");
  }
  if (hasOwn(response, "query")) invalidResponse(tool, "response must not echo query text");
  const expectedHandle = args && typeof args.snapshot === "string" ? args.snapshot : undefined;
  const expectedNodeId = args && typeof args.nodeId === "string" ? args.nodeId : undefined;
  validateSnapshot(tool, response.snapshot, expectedHandle);

  const node = response.node;
  if (!isPlainObject(node)) invalidResponse(tool, "node must be an object");
  if (typeof node.nodeId !== "string" || !NODE_ID_RE.test(node.nodeId) || node.nodeId.includes("://")) {
    invalidResponse(tool, "node.nodeId is malformed");
  }
  if (expectedNodeId !== undefined && node.nodeId !== expectedNodeId) {
    invalidResponse(tool, "node.nodeId does not match the request");
  }
  if (!KINDS.has(node.kind)) invalidResponse(tool, "node.kind is invalid");
  if (typeof node.label !== "string") invalidResponse(tool, "node.label must be a string");
  requireStringOrNull(tool, node, "labelLang", "node.labelLang");
  if (!ORIGINS.has(node.origin)) invalidResponse(tool, "node.origin is invalid");
  requireStringOrNull(tool, node, "source", "node.source");
  requireBoolean(tool, node, "indexed", "node.indexed");
  requireBoolean(tool, node, "searchedLive", "node.searchedLive");
  if (node.origin === "index" && node.indexed !== true) {
    invalidResponse(tool, "indexed nodes must set indexed true");
  }
  if (node.origin === "live" && (node.indexed !== false || node.searchedLive !== true)) {
    invalidResponse(tool, "live nodes must set indexed false and searchedLive true");
  }
  if (!isPlainObject(node.attributes)) invalidResponse(tool, "node.attributes must be an object");
  if (!isPlainObject(node.provenance)) invalidResponse(tool, "node.provenance must be an object");
  validateMappings(tool, node);

  const relationships = response.relationships;
  if (!isPlainObject(relationships)) invalidResponse(tool, "relationships must be an object");
  if (!Array.isArray(relationships.edges)) invalidResponse(tool, "relationships.edges must be an array");
  for (const edge of relationships.edges) {
    if (!isPlainObject(edge)) invalidResponse(tool, "relationships.edges entries must be objects");
  }
  if (!Array.isArray(relationships.unresolved)) invalidResponse(tool, "relationships.unresolved must be an array");
  const counts = relationships.counts;
  if (!isPlainObject(counts)) invalidResponse(tool, "relationships.counts must be an object");
  const outbound = requireInteger(tool, counts, "outbound", "relationships.counts.outbound", 0);
  const inbound = requireInteger(tool, counts, "inbound", "relationships.counts.inbound", 0);
  const total = requireInteger(tool, counts, "total", "relationships.counts.total", 0);
  if (total !== outbound + inbound) invalidResponse(tool, "relationships.counts.total is inconsistent");

  const page = relationships.page;
  if (!isPlainObject(page)) invalidResponse(tool, "relationships.page must be an object");
  if (requireInteger(tool, page, "pageLimit", "relationships.page.pageLimit", 1) !== LIMITS.pageSize) {
    invalidResponse(tool, "relationships.page.pageLimit must be fixed at 100");
  }
  const returned = requireInteger(tool, page, "returned", "relationships.page.returned", 0);
  if (returned !== relationships.edges.length) {
    invalidResponse(tool, "relationships.page.returned must equal edges.length");
  }
  if (!(page.nextCursor === null || (typeof page.nextCursor === "string" && codePointLength(page.nextCursor) <= LIMITS.cursorChars && CURSOR_RE.test(page.nextCursor)))) {
    invalidResponse(tool, "relationships.page.nextCursor is malformed");
  }
  requireBoolean(tool, page, "pageTruncated", "relationships.page.pageTruncated");
  requireStringField(tool, relationships, "ordering", "relationships.ordering");
  if (relationships.depth !== 1 || relationships.recursive !== false) {
    invalidResponse(tool, "relationships must be direct, non-recursive depth 1");
  }

  const completeness = response.completeness;
  if (!isPlainObject(completeness)) invalidResponse(tool, "completeness must be an object");
  requireStringField(tool, completeness, "scope", "completeness.scope");
  requireBoolean(tool, completeness, "relationshipsComplete", "completeness.relationshipsComplete");
  requireBoolean(tool, completeness, "pageTruncated", "completeness.pageTruncated");
  if (!Array.isArray(completeness.coverage)) {
    invalidResponse(tool, "completeness.coverage must be an array");
  }
  requireStringField(tool, completeness, "caveat", "completeness.caveat");
  assertNoRawRows(tool, response);
  return response;
}
