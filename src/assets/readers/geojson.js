// Bounded GeoJSON FeatureCollection reader for asset verification and
// profiling.
//
// Design constraints:
// - No dependencies and no Node built-ins (Workers-compatible).
// - Only a FeatureCollection is accepted; other GeoJSON types are rejected
//   with a structured GeoJSONError.
// - Feature properties become tabular columns and row values. Geometry is
//   never flattened into a tabular column: it is preserved separately in
//   `metadata.geometries` (aligned with `rows`) with a summary in
//   `metadata.geometry`.
// - Property values are returned as parsed, without coercion. A property that
//   is absent on a feature is `undefined` in the row so a profiler can tell it
//   apart from an explicit `null`.
// - Hard caps (bytes, features, columns, issues) are explicit outcomes. Byte
//   overflow throws a GeoJSONError with code "byte-cap"; feature and column
//   overflow retain the first bounded portion and report an issue.
//
// Return shape:
//   {
//     columns: string[],
//     rows: unknown[][],
//     totalFeatures: number,
//     retainedFeatures: number,
//     truncated: boolean,
//     issues: Array<{ code: string, ... }>,
//     metadata: {
//       geojsonType: "FeatureCollection",
//       featureCount: number,
//       retainedFeatures: number,
//       geometries: unknown[],
//       geometry: {
//         present: number,
//         missing: number,
//         invalid: number,
//         types: Record<string, number>,
//         bounds: [number, number, number, number] | null
//       }
//     }
//   }

export const GEOJSON_DEFAULTS = Object.freeze({
  maxBytes: 12 * 1024 * 1024,
  maxFeatures: 50000,
  maxColumns: 60,
  maxIssues: 1000,
});

const GEOMETRY_TYPES = new Set([
  "Point",
  "MultiPoint",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "GeometryCollection",
]);

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export class GeoJSONError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "GeoJSONError";
    this.code = code;
    for (const [key, value] of Object.entries(details)) {
      if (key !== "name" && key !== "message" && key !== "code") this[key] = value;
    }
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeLimit(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.floor(number));
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof ArrayBuffer !== "undefined" && input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === "string") return new TextEncoder().encode(input);
  if (input === undefined || input === null) return new Uint8Array(0);
  return new TextEncoder().encode(String(input));
}

function decodeUtf8(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new GeoJSONError("invalid-utf8", "GeoJSON input contains bytes that are not valid UTF-8.");
  }
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isPosition(value) {
  return Array.isArray(value) && value.length >= 2 && value.every(isFiniteNumber);
}

function positionsEvery(items, predicate) {
  return Array.isArray(items) && items.every(predicate);
}

function validateGeometryValue(geometry) {
  if (!isPlainObject(geometry)) {
    return { valid: false, reason: "Geometry must be a JSON object." };
  }
  const type = geometry.type;
  if (typeof type !== "string" || !GEOMETRY_TYPES.has(type)) {
    return {
      valid: false,
      reason: `Unknown geometry type ${typeof type === "string" ? `"${type}"` : "(missing)"}.`,
    };
  }
  if (type === "GeometryCollection") {
    if (!Array.isArray(geometry.geometries)) {
      return { valid: false, reason: "GeometryCollection must have a geometries array." };
    }
    for (let index = 0; index < geometry.geometries.length; index += 1) {
      const child = validateGeometryValue(geometry.geometries[index]);
      if (!child.valid) {
        return { valid: false, reason: `GeometryCollection child ${index} is invalid: ${child.reason}` };
      }
    }
    return { valid: true };
  }
  const coordinates = geometry.coordinates;
  if (!Array.isArray(coordinates)) {
    return { valid: false, reason: `${type} coordinates must be an array.` };
  }
  switch (type) {
    case "Point":
      if (!isPosition(coordinates)) {
        return { valid: false, reason: "Point coordinates must be a position array of at least two finite numbers." };
      }
      break;
    case "MultiPoint":
      if (!positionsEvery(coordinates, isPosition)) {
        return { valid: false, reason: "MultiPoint coordinates must be an array of positions." };
      }
      break;
    case "LineString":
      if (coordinates.length < 2 || !positionsEvery(coordinates, isPosition)) {
        return { valid: false, reason: "LineString coordinates must contain at least two positions." };
      }
      break;
    case "MultiLineString":
      if (!positionsEvery(coordinates, (line) => positionsEvery(line, isPosition))) {
        return { valid: false, reason: "MultiLineString coordinates must be an array of positions arrays." };
      }
      break;
    case "Polygon":
      if (!positionsEvery(coordinates, (ring) => positionsEvery(ring, isPosition))) {
        return { valid: false, reason: "Polygon coordinates must be an array of position arrays." };
      }
      break;
    case "MultiPolygon":
      if (
        !positionsEvery(
          coordinates,
          (polygon) => positionsEvery(polygon, (ring) => positionsEvery(ring, isPosition)),
        )
      ) {
        return { valid: false, reason: "MultiPolygon coordinates must be an array of polygons." };
      }
      break;
    default:
      return { valid: false, reason: "Unsupported geometry type." };
  }
  return { valid: true };
}

function visitPositions(geometry, visit) {
  if (!isPlainObject(geometry)) return;
  const { type, coordinates } = geometry;
  if (type === "GeometryCollection") {
    if (Array.isArray(geometry.geometries)) {
      for (const child of geometry.geometries) visitPositions(child, visit);
    }
    return;
  }
  if (type === "Point") {
    if (isPosition(coordinates)) visit(coordinates);
    return;
  }
  if (type === "MultiPoint" || type === "LineString") {
    if (Array.isArray(coordinates)) {
      for (const position of coordinates) if (isPosition(position)) visit(position);
    }
    return;
  }
  if (type === "MultiLineString" || type === "Polygon") {
    if (Array.isArray(coordinates)) {
      for (const line of coordinates) {
        if (!Array.isArray(line)) continue;
        for (const position of line) if (isPosition(position)) visit(position);
      }
    }
    return;
  }
  if (type === "MultiPolygon") {
    if (Array.isArray(coordinates)) {
      for (const polygon of coordinates) {
        if (!Array.isArray(polygon)) continue;
        for (const ring of polygon) {
          if (!Array.isArray(ring)) continue;
          for (const position of ring) if (isPosition(position)) visit(position);
        }
      }
    }
  }
}

export function parseGeoJSON(bytesOrString, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const maxBytes = normalizeLimit(opts.maxBytes ?? opts.byteLimit, GEOJSON_DEFAULTS.maxBytes);
  const maxFeatures = normalizeLimit(
    opts.maxFeatures ?? opts.featureLimit ?? opts.maxRows ?? opts.rowLimit,
    GEOJSON_DEFAULTS.maxFeatures,
  );
  const maxColumns = normalizeLimit(
    opts.maxColumns ?? opts.columnLimit ?? opts.colLimit,
    GEOJSON_DEFAULTS.maxColumns,
  );
  const maxIssues = normalizeLimit(opts.maxIssues ?? opts.issueLimit, GEOJSON_DEFAULTS.maxIssues);

  const sourceBytes = toBytes(bytesOrString);
  if (sourceBytes.length > maxBytes) {
    throw new GeoJSONError(
      "byte-cap",
      `GeoJSON input is ${sourceBytes.length} bytes; the limit is ${maxBytes} bytes.`,
      { limit: maxBytes, actualBytes: sourceBytes.length, truncated: true },
    );
  }

  let bytes = sourceBytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3);
  }
  let text = decodeUtf8(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GeoJSONError("invalid-json", `GeoJSON input is not valid JSON: ${error.message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new GeoJSONError("invalid-geojson", "GeoJSON input must be a FeatureCollection object.");
  }
  if (parsed.type !== "FeatureCollection") {
    const actual = typeof parsed.type === "string" ? parsed.type : null;
    throw new GeoJSONError(
      "invalid-geojson-type",
      `Expected a GeoJSON FeatureCollection; got ${actual ? `"${actual}"` : "no type"}.`,
      { expected: "FeatureCollection", actual },
    );
  }
  if (!Array.isArray(parsed.features)) {
    throw new GeoJSONError("invalid-features", "A GeoJSON FeatureCollection must have a features array.");
  }

  const issues = [];
  let suppressedIssues = 0;
  const addIssue = (issue) => {
    if (issues.length < maxIssues) issues.push(issue);
    else suppressedIssues += 1;
  };

  const features = parsed.features;
  const totalFeatures = features.length;
  let truncated = false;
  let featureCap = null;
  if (totalFeatures > maxFeatures) {
    truncated = true;
    featureCap = { limit: maxFeatures, observed: totalFeatures };
  }
  const retained = features.slice(0, Math.min(totalFeatures, maxFeatures));

  const geometryStats = {
    present: 0,
    missing: 0,
    invalid: 0,
    types: new Map(),
    bounds: null,
  };
  const geometries = [];
  const extendBounds = (position) => {
    const x = position[0];
    const y = position[1];
    if (!geometryStats.bounds) {
      geometryStats.bounds = [x, y, x, y];
      return;
    }
    const bounds = geometryStats.bounds;
    if (x < bounds[0]) bounds[0] = x;
    if (y < bounds[1]) bounds[1] = y;
    if (x > bounds[2]) bounds[2] = x;
    if (y > bounds[3]) bounds[3] = y;
  };

  const records = retained.map((feature, index) => {
    let properties = null;
    const geometry = isPlainObject(feature) && hasOwn(feature, "geometry") ? feature.geometry : null;
    geometries.push(geometry === undefined ? null : geometry);

    if (!isPlainObject(feature)) {
      addIssue({
        code: "invalid-feature",
        feature: index,
        featureIndex: index,
        message: `Feature ${index + 1} is not a JSON object.`,
      });
    } else if (feature.type !== "Feature") {
      addIssue({
        code: "invalid-feature",
        feature: index,
        featureIndex: index,
        actualType: typeof feature.type === "string" ? feature.type : null,
        message: `Feature ${index + 1} has type ${typeof feature.type === "string" ? `"${feature.type}"` : "(missing)"} instead of "Feature".`,
      });
    }

    if (isPlainObject(feature)) {
      if (isPlainObject(feature.properties)) {
        properties = feature.properties;
      } else if (feature.properties === null || feature.properties === undefined) {
        addIssue({
          code: "missing-properties",
          feature: index,
          featureIndex: index,
          message: `Feature ${index + 1} has no properties object.`,
        });
      } else {
        addIssue({
          code: "invalid-properties",
          feature: index,
          featureIndex: index,
          message: `Feature ${index + 1} properties must be a JSON object.`,
        });
      }
    }

    if (geometry === null || geometry === undefined) {
      geometryStats.missing += 1;
      addIssue({
        code: "missing-geometry",
        feature: index,
        featureIndex: index,
        message: `Feature ${index + 1} has no geometry.`,
      });
    } else {
      const validation = validateGeometryValue(geometry);
      if (!validation.valid) {
        geometryStats.invalid += 1;
        addIssue({
          code: "invalid-geometry",
          feature: index,
          featureIndex: index,
          reason: validation.reason,
          message: `Feature ${index + 1} geometry is invalid: ${validation.reason}`,
        });
      } else {
        geometryStats.present += 1;
        const type = geometry.type;
        geometryStats.types.set(type, (geometryStats.types.get(type) || 0) + 1);
        visitPositions(geometry, extendBounds);
      }
    }

    return { properties };
  });

  // Preserve property column order by first appearance across retained
  // features, never flattening geometry into a column.
  const columnOrder = new Map();
  for (const record of records) {
    if (!record.properties) continue;
    for (const key of Object.keys(record.properties)) {
      if (!columnOrder.has(key)) columnOrder.set(key, true);
    }
  }
  const allColumns = [...columnOrder.keys()];

  let columns = allColumns;
  let columnCap = null;
  if (allColumns.length > maxColumns) {
    columns = allColumns.slice(0, maxColumns);
    truncated = true;
    columnCap = { limit: maxColumns, observed: allColumns.length };
  }

  const rows = records.map((record) => columns.map((name) => {
    if (record.properties && hasOwn(record.properties, name)) return record.properties[name];
    return undefined;
  }));

  const geometryTypes = Object.fromEntries(
    [...geometryStats.types.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

  if (featureCap) {
    issues.push({
      code: "feature-cap",
      limit: featureCap.limit,
      observed: featureCap.observed,
      message: `FeatureCollection has ${featureCap.observed} features; only the first ${featureCap.limit} were retained.`,
    });
  }
  if (columnCap) {
    issues.push({
      code: "column-cap",
      limit: columnCap.limit,
      observed: columnCap.observed,
      message: `Observed ${columnCap.observed} property columns; only the first ${columnCap.limit} were retained.`,
    });
  }
  if (suppressedIssues > 0) {
    issues.push({
      code: "issues-truncated",
      limit: maxIssues,
      suppressed: suppressedIssues,
      message: `${suppressedIssues} additional issue(s) were suppressed after the issue cap.`,
    });
  }

  const metadata = {
    geojsonType: "FeatureCollection",
    featureCount: totalFeatures,
    retainedFeatures: rows.length,
    geometries,
    geometry: {
      present: geometryStats.present,
      missing: geometryStats.missing,
      invalid: geometryStats.invalid,
      types: geometryTypes,
      bounds: geometryStats.bounds ? geometryStats.bounds.slice() : null,
    },
  };
  if (parsed.bbox !== undefined) metadata.bbox = parsed.bbox;
  if (parsed.crs !== undefined) metadata.crs = parsed.crs;

  return {
    columns,
    rows,
    totalFeatures,
    retainedFeatures: rows.length,
    truncated,
    issues,
    metadata,
  };
}

export default parseGeoJSON;
