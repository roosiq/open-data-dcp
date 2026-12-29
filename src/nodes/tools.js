// Shared two-function node tools and their POST-only HTTP wrapper.
// Inputs are validated before any service call; service output is checked for
// minimal contract invariants and never exposes publisher rows.

import { jsonResponse, problemResponse, withSecurity, Problem } from "../lib.js";
import { LIMITS } from "../questions/limits.js";
import {
  toolDefinitions,
  isPlainObject,
  validateToolArguments,
  validateSearchResponse,
  validateGetNodeResponse,
} from "./schema.js";

export { toolDefinitions };

const ROUTES = Object.freeze({
  "/dcp/search_nodes": {
    tool: "search_nodes",
    bodyBytes: LIMITS.searchBodyBytes,
    validateResponse: validateSearchResponse,
  },
  "/dcp/get_node": {
    tool: "get_node",
    bodyBytes: LIMITS.detailBodyBytes,
    validateResponse: validateGetNodeResponse,
  },
});

function normalizeServiceError(error) {
  if (error instanceof Problem) return error;
  return new Problem(500, "internal-error", "Internal error", "The node tool failed.");
}

/**
 * Wrap an injected search/detail service with strict validation and response
 * checks. The service owns snapshot loading, ranking, and detail assembly.
 */
export function createNodeTools(service) {
  if (
    !service ||
    typeof service.search_nodes !== "function" ||
    typeof service.get_node !== "function"
  ) {
    throw new TypeError("createNodeTools requires search_nodes and get_node service functions.");
  }

  async function search_nodes(args) {
    validateToolArguments("search_nodes", args);
    let result;
    try {
      result = await service.search_nodes(args);
    } catch (error) {
      throw normalizeServiceError(error);
    }
    validateSearchResponse(result, args);
    return result;
  }

  async function get_node(args) {
    validateToolArguments("get_node", args);
    let result;
    try {
      result = await service.get_node(args);
    } catch (error) {
      throw normalizeServiceError(error);
    }
    validateGetNodeResponse(result, args);
    return result;
  }

  return { search_nodes, get_node };
}

function normalizePath(pathname) {
  return pathname.replace(/\/+$/, "") || "/";
}

async function readJsonBody(request, maxBytes) {
  let buffer;
  try {
    buffer = request.body == null ? new ArrayBuffer(0) : await request.arrayBuffer();
  } catch {
    throw new Problem(400, "invalid-query", "Invalid body", "The request body could not be read.");
  }
  if (buffer.byteLength > maxBytes) {
    throw new Problem(413, "too-large", "Request too large", `The request body exceeds ${maxBytes} bytes.`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new Problem(400, "invalid-query", "Invalid encoding", "The request body must be UTF-8.");
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Problem(400, "invalid-query", "Invalid JSON", "The request body is not valid JSON.");
  }
  if (!isPlainObject(body)) {
    throw new Problem(400, "invalid-query", "Invalid body", "The request body must be a JSON object.");
  }
  return body;
}

function problemResponseFor(origin, problem) {
  const response = problemResponse(origin, problem);
  if (problem.status === 405) response.headers.set("allow", "POST");
  return withSecurity(response);
}

/**
 * Handle POST /dcp/search_nodes and POST /dcp/get_node. Returns null for any
 * other path so the caller's router can continue. Non-POST requests are
 * rejected before reading the body or query string.
 */
export async function handleNodeRequest(request, tools) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const route = ROUTES[normalizePath(url.pathname)];
  if (!route) return null;
  const origin = url.origin;

  try {
    if (request.method !== "POST") {
      throw new Problem(405, "invalid-query", "Use POST", `POST a JSON body to ${normalizePath(url.pathname)}.`);
    }
    if (url.search.length > 0) {
      throw new Problem(400, "invalid-query", "Query string not allowed", "Send node tool arguments only in the JSON body.");
    }
    const contentType = request.headers.get("content-type") || "";
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/json") {
      throw new Problem(400, "invalid-query", "Invalid content type", "Send application/json.");
    }

    const tool = tools && tools[route.tool];
    if (typeof tool !== "function") {
      throw new Problem(500, "internal-error", "Internal error", "The node tool is unavailable.");
    }

    const body = await readJsonBody(request, route.bodyBytes);
    const result = await tool(body);
    route.validateResponse(result, body);
    return withSecurity(jsonResponse(result, { origin }));
  } catch (error) {
    if (error instanceof Problem) return problemResponseFor(origin, error);
    return problemResponseFor(
      origin,
      new Problem(500, "internal-error", "Internal error", "The node request failed.")
    );
  }
}
