import test from "node:test";
import assert from "node:assert/strict";
import {
  GEOJSON_DEFAULTS,
  GeoJSONError,
  parseGeoJSON,
} from "../src/assets/readers/geojson.js";
import {
  PROFILE_DEFAULTS,
  profileTable,
  profileSchema,
} from "../src/assets/profile.js";

const fc = (features, extra = {}) => JSON.stringify({
  type: "FeatureCollection",
  features,
  ...extra,
});

const feature = (properties, geometry = null, extra = {}) => ({
  type: "Feature",
  properties,
  geometry,
  ...extra,
});

const issueCodes = (result) => result.issues.map((issue) => issue.code);

test("parses FeatureCollection properties into columns and rows, keeping geometry in metadata", () => {
  const input = fc([
    feature({ id: 1, name: "Alice", geometry: "property-value" }, {
      type: "Point",
      coordinates: [10, 20],
    }),
    feature({ id: 2, name: "Bob" }, null),
  ]);
  const result = parseGeoJSON(new TextEncoder().encode(`\uFEFF${input}`));

  assert.deepEqual(result.columns, ["id", "name", "geometry"]);
  assert.deepEqual(result.rows, [
    [1, "Alice", "property-value"],
    [2, "Bob", undefined],
  ]);
  assert.equal(result.totalFeatures, 2);
  assert.equal(result.retainedFeatures, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.metadata.geometries, [
    { type: "Point", coordinates: [10, 20] },
    null,
  ]);
  assert.equal(result.metadata.geojsonType, "FeatureCollection");
  assert.equal(result.metadata.featureCount, 2);
  assert.equal(result.metadata.geometry.present, 1);
  assert.equal(result.metadata.geometry.missing, 1);
  assert.equal(result.metadata.geometry.invalid, 0);
  assert.deepEqual(result.metadata.geometry.types, { Point: 1 });
  assert.deepEqual(result.metadata.geometry.bounds, [10, 20, 10, 20]);
  assert.deepEqual(result.issues.map((issue) => issue.code), ["missing-geometry"]);
});

test("an empty FeatureCollection is valid and has no geometry column", () => {
  const result = parseGeoJSON(fc([]));
  assert.deepEqual(result.columns, []);
  assert.deepEqual(result.rows, []);
  assert.equal(result.totalFeatures, 0);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.metadata.geometries, []);
  assert.equal(result.metadata.geometry.bounds, null);
});

test("validates GeoJSON type, JSON syntax and UTF-8", () => {
  assert.throws(
    () => parseGeoJSON(JSON.stringify({ type: "Feature", properties: {}, geometry: null })),
    (error) => error instanceof GeoJSONError && error.code === "invalid-geojson-type",
  );
  assert.throws(
    () => parseGeoJSON(JSON.stringify({ type: "GeometryCollection", geometries: [] })),
    (error) => error instanceof GeoJSONError && error.code === "invalid-geojson-type",
  );
  assert.throws(
    () => parseGeoJSON(JSON.stringify({ type: "FeatureCollection" })),
    (error) => error instanceof GeoJSONError && error.code === "invalid-features",
  );
  assert.throws(
    () => parseGeoJSON("{not json"),
    (error) => error instanceof GeoJSONError && error.code === "invalid-json",
  );
  assert.throws(
    () => parseGeoJSON(new Uint8Array([0xff, 0xfe, 0x00])),
    (error) => error instanceof GeoJSONError && error.code === "invalid-utf8",
  );
});

test("byte cap overflow throws a structured GeoJSONError", () => {
  const input = fc([feature({ a: 1 })]);
  assert.throws(
    () => parseGeoJSON(input, { maxBytes: 10 }),
    (error) => {
      assert.ok(error instanceof GeoJSONError);
      assert.equal(error.code, "byte-cap");
      assert.equal(error.limit, 10);
      assert.ok(error.actualBytes > 10);
      assert.equal(error.truncated, true);
      return true;
    },
  );
});

test("records invalid geometry and missing or invalid properties without dropping features", () => {
  const input = fc([
    feature({ id: 1 }, { type: "Point", coordinates: "not-a-position" }),
    feature({ id: 2 }, { type: "UnknownGeometry", coordinates: [] }),
    { type: "Feature", geometry: null },
    feature({ id: 3 }, null),
    { type: "NotAFeature", properties: { id: 4 }, geometry: { type: "Point", coordinates: [1, 2] } },
    "not-an-object",
  ]);
  const result = parseGeoJSON(input);

  assert.deepEqual(result.columns, ["id"]);
  assert.equal(result.rows.length, 6);
  assert.equal(result.rows[0][0], 1);
  assert.equal(result.rows[1][0], 2);
  assert.equal(result.rows[2][0], undefined);
  assert.equal(result.rows[3][0], 3);
  assert.equal(result.rows[4][0], 4);
  assert.equal(result.rows[5][0], undefined);

  const codes = issueCodes(result);
  assert.equal(codes.filter((code) => code === "invalid-geometry").length, 2);
  assert.equal(codes.filter((code) => code === "missing-properties").length, 1);
  assert.equal(codes.filter((code) => code === "invalid-feature").length, 2);
  assert.ok(codes.filter((code) => code === "missing-geometry").length >= 3);
  assert.equal(result.metadata.geometry.invalid, 2);
  assert.equal(result.metadata.geometry.present, 1);
  assert.equal(result.metadata.geometry.missing, 3);
  assert.equal(result.metadata.geometries.length, 6);
  // Invalid geometry is still preserved for evidence.
  assert.deepEqual(result.metadata.geometries[0], { type: "Point", coordinates: "not-a-position" });
});

test("caps features and reports the total and overflow explicitly", () => {
  const input = fc([
    feature({ id: 1 }, { type: "Point", coordinates: [0, 0] }),
    feature({ id: 2 }, { type: "Point", coordinates: [1, 1] }),
    feature({ id: 3, extra: "x" }, { type: "Point", coordinates: [2, 2] }),
  ]);
  const result = parseGeoJSON(input, { maxFeatures: 2 });

  assert.deepEqual(result.columns, ["id"]);
  assert.equal(result.rows.length, 2);
  assert.equal(result.totalFeatures, 3);
  assert.equal(result.retainedFeatures, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.metadata.featureCount, 3);
  assert.equal(result.metadata.retainedFeatures, 2);
  assert.equal(result.metadata.geometries.length, 2);
  const cap = result.issues.find((issue) => issue.code === "feature-cap");
  assert.deepEqual(cap && { limit: cap.limit, observed: cap.observed }, { limit: 2, observed: 3 });
});

test("enforces the 60-column cap with an explicit column-cap overflow issue", () => {
  assert.equal(GEOJSON_DEFAULTS.maxBytes, 12 * 1024 * 1024);
  assert.equal(GEOJSON_DEFAULTS.maxFeatures, 50000);
  assert.equal(GEOJSON_DEFAULTS.maxColumns, 60);
  const properties = {};
  for (let index = 1; index <= 65; index += 1) properties[`p${index}`] = index;
  const input = fc([feature(properties, { type: "Point", coordinates: [0, 0] })]);
  const result = parseGeoJSON(input);

  assert.equal(result.columns.length, 60);
  assert.equal(result.columns[0], "p1");
  assert.equal(result.columns[59], "p60");
  assert.equal(result.rows[0].length, 60);
  assert.equal(result.rows[0][0], 1);
  assert.equal(result.rows[0][59], 60);
  assert.equal(result.truncated, true);
  const cap = result.issues.find((issue) => issue.code === "column-cap");
  assert.ok(cap);
  assert.equal(cap.limit, 60);
  assert.equal(cap.observed, 65);

  // Exactly 60 columns is allowed without a cap issue.
  const exact = {};
  for (let index = 1; index <= 60; index += 1) exact[`c${index}`] = index;
  const exactResult = parseGeoJSON(fc([feature(exact)]));
  assert.equal(exactResult.columns.length, 60);
  assert.equal(exactResult.truncated, false);
  assert.equal(exactResult.issues.some((issue) => issue.code === "column-cap"), false);
});

test("profiles mixed types with conflicts and null/missing counts", () => {
  const table = {
    columns: ["id", "score", "flag", "created"],
    rows: [
      [1, 2.5, true, "2024-01-01"],
      [2, 3, false, "2024-01-02"],
      [null, "oops", "maybe", null],
      [3],
    ],
    issues: [],
  };
  const profile = profileTable(table, { assetKey: "distribution:test" });

  assert.equal(profile.sampleSize, 4);
  assert.equal(profile.rowCount, 4);
  assert.equal(profile.columnCount, 4);
  assert.equal(profile.complete, true);
  assert.equal(profile.truncated, false);
  assert.equal(profile.context.assetKey, "distribution:test");
  assert.equal(profileSchema, profileTable);

  const [id, score, flag, created] = profile.columns;
  assert.equal(id.type, "integer");
  assert.deepEqual(id.types, ["integer"]);
  assert.equal(id.conflict, false);
  assert.equal(id.nullCount, 1);
  assert.equal(id.missingCount, 0);
  assert.equal(id.nonNullCount, 3);
  assert.equal(id.distinct, 3);

  assert.equal(score.type, "mixed");
  assert.deepEqual(score.types, ["integer", "number", "string"]);
  assert.equal(score.conflict, true);
  assert.deepEqual(score.conflicts, ["integer", "number", "string"]);
  assert.equal(score.nullCount, 0);
  assert.equal(score.missingCount, 1);
  assert.equal(score.nonNullCount, 3);

  assert.equal(flag.type, "mixed");
  assert.deepEqual(flag.types, ["boolean", "string"]);
  assert.equal(flag.conflict, true);
  assert.equal(flag.missingCount, 1);

  assert.equal(created.type, "string");
  assert.equal(created.nullCount, 1);
  assert.equal(created.missingCount, 1);
  assert.equal(created.distinct, 2);
});

test("distinguishes explicit nulls from missing values and handles all-null columns", () => {
  const profile = profileTable({
    columns: ["maybe", "empty", "partial"],
    rows: [
      [null, null, 1],
      [null, null, undefined],
      [],
    ],
    issues: [],
  });
  const [maybe, empty, partial] = profile.columns;
  assert.equal(maybe.type, "unknown");
  assert.deepEqual(maybe.types, []);
  assert.equal(maybe.nullCount, 2);
  assert.equal(maybe.missingCount, 1);
  assert.equal(maybe.distinct, 0);

  assert.equal(empty.type, "unknown");
  assert.equal(empty.nullCount, 2);
  assert.equal(empty.missingCount, 1);

  assert.equal(partial.type, "integer");
  assert.equal(partial.nullCount, 0);
  assert.equal(partial.missingCount, 2);
  assert.equal(partial.distinct, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(profile)).columns, profile.columns);
});

test("preserves duplicate columns and reports duplicate-column issues", () => {
  const profile = profileTable({
    columns: ["id", "id", "name"],
    rows: [
      [1, 2, "Ada"],
      ["two", 3, "Grace"],
    ],
    issues: [],
  });

  assert.equal(profile.columnCount, 3);
  assert.deepEqual(profile.columns.map((column) => column.name), ["id", "id", "name"]);
  assert.deepEqual(profile.columns.map((column) => column.index), [0, 1, 2]);
  assert.equal(profile.columns[0].type, "mixed");
  assert.deepEqual(profile.columns[0].types, ["integer", "string"]);
  assert.equal(profile.columns[1].type, "integer");
  assert.equal(profile.columns[2].type, "string");

  const duplicate = profile.issues.find((issue) => issue.code === "duplicate-column");
  assert.ok(duplicate);
  assert.equal(duplicate.name, "id");
  assert.equal(duplicate.index, 1);
  assert.equal(duplicate.firstIndex, 0);
});

test("computes a stable checksum over sorted schema and type information", () => {
  const base = {
    columns: ["alpha", "beta"],
    rows: [["1", "x"], ["2", "y"]],
    issues: [],
  };
  const first = profileTable(base);
  const second = profileTable(base);
  assert.match(first.checksum, /^[0-9a-f]{64}$/);
  assert.equal(first.checksum, second.checksum);

  const reversedRows = profileTable({
    ...base,
    rows: [...base.rows].reverse(),
  });
  assert.equal(reversedRows.checksum, first.checksum);

  const reorderedColumns = profileTable({
    columns: ["beta", "alpha"],
    rows: [["x", "1"], ["y", "2"]],
    issues: [],
  });
  assert.equal(reorderedColumns.checksum, first.checksum);

  const sameSchemaWithNull = profileTable({
    columns: ["alpha", "beta"],
    rows: [["1", "x"], ["2", "y"], [null, null]],
    issues: [],
  });
  assert.equal(sameSchemaWithNull.checksum, first.checksum);

  const changedType = profileTable({
    columns: ["alpha", "beta"],
    rows: [["1", "x"], ["word", "y"]],
    issues: [],
  });
  assert.notEqual(changedType.checksum, first.checksum);
});

test("bounds distinct estimates, preserves issues, and carries no raw sample values", () => {
  const table = {
    columns: ["color", "amount"],
    rows: [
      ["red-secret-1", 1],
      ["blue-secret-2", 1],
      ["green-secret-3", 2],
      ["red-secret-1", 2],
      ["yellow-secret-5", 3],
    ],
    issues: [{ code: "row-cap", limit: 4, observed: 5, sample: "red-secret-1" }],
    truncated: true,
  };
  const profile = profileTable(table, { source: "fixture", maxDistinct: 3 });

  const color = profile.columns.find((column) => column.name === "color");
  assert.equal(color.distinct, 3);
  assert.equal(color.distinctCapped, true);
  assert.equal(color.distinctLimit, 3);
  assert.equal(color.nullCount, 0);
  assert.equal(color.missingCount, 0);

  const amount = profile.columns.find((column) => column.name === "amount");
  assert.equal(amount.distinct, 3);
  assert.equal(amount.distinctCapped, false);

  assert.equal(profile.truncated, true);
  assert.equal(profile.complete, false);
  assert.ok(profile.issues.some((issue) => issue.code === "row-cap"));
  const serialized = JSON.stringify(profile);
  for (const secret of [
    "red-secret-1",
    "blue-secret-2",
    "green-secret-3",
    "yellow-secret-5",
  ]) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal("rows" in profile, false);
});

test("profiles GeoJSON properties, keeps geometry out of columns, and reports overflow", () => {
  const input = fc([
    feature({ id: 1, name: "Alice-secret", active: true }, {
      type: "Point",
      coordinates: [10, 20],
    }),
    feature({ id: "two", name: null, active: false }, {
      type: "Polygon",
      coordinates: [[[0, 0], [5, 0], [5, 5], [0, 0]]],
    }),
    feature({ id: 3, name: "Cara-secret" }, null),
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: "bad" },
    },
  ]);
  const parsed = parseGeoJSON(input);
  assert.equal(parsed.columns.includes("geometry"), false);
  assert.deepEqual(parsed.columns, ["id", "name", "active"]);

  const profile = profileTable(parsed, { assetKey: "distribution:geojson" });
  assert.equal(profile.sampleSize, 4);
  assert.equal(profile.complete, true);
  assert.equal(profile.truncated, false);
  assert.equal(profile.columnCount, 3);
  assert.deepEqual(profile.columns.map((column) => column.name), ["id", "name", "active"]);
  assert.equal(profile.context.assetKey, "distribution:geojson");

  const [id, name, active] = profile.columns;
  assert.equal(id.type, "mixed");
  assert.deepEqual(id.types, ["integer", "string"]);
  assert.equal(id.conflict, true);
  assert.equal(id.missingCount, 1);
  assert.equal(name.type, "string");
  assert.equal(name.nullCount, 1);
  assert.equal(name.missingCount, 1);
  assert.equal(active.type, "boolean");
  assert.equal(active.missingCount, 2);

  const codes = issueCodes(profile);
  assert.ok(codes.includes("missing-properties"));
  assert.ok(codes.includes("missing-geometry"));
  assert.ok(codes.includes("invalid-geometry"));

  const serialized = JSON.stringify(profile);
  for (const secret of ["Alice-secret", "Cara-secret"]) {
    assert.equal(serialized.includes(secret), false);
  }

  // A column cap from the reader is preserved and marks the profile partial,
  // while all retained columns stay in the profile.
  const wide = {};
  for (let index = 1; index <= 65; index += 1) wide[`col${index}`] = index;
  const capped = parseGeoJSON(fc([feature(wide)]));
  const wideProfile = profileTable(capped, { assetKey: "distribution:wide" });
  assert.equal(wideProfile.columnCount, 60);
  assert.equal(wideProfile.columns.length, 60);
  assert.equal(wideProfile.columns[59].name, "col60");
  assert.equal(wideProfile.complete, false);
  assert.equal(wideProfile.truncated, true);
  const cap = wideProfile.issues.find((issue) => issue.code === "column-cap");
  assert.ok(cap);
  assert.equal(cap.limit, 60);
  assert.equal(cap.observed, 65);
});

test("profiles object rows and enforces its own sample row cap", () => {
  const profile = profileTable({
    columns: ["id", "label"],
    rows: [
      { id: 1, label: "a" },
      { id: 2 },
    ],
    issues: [],
  }, {}, { maxRows: 1 });
  assert.equal(profile.sampleSize, 1);
  assert.equal(profile.rowCount, 2);
  assert.equal(profile.truncated, true);
  assert.equal(profile.complete, false);
  assert.ok(profile.issues.some((issue) => issue.code === "row-cap"));
  assert.equal(profile.columns[0].type, "integer");
  assert.equal(profile.columns[1].type, "string");

  assert.equal(PROFILE_DEFAULTS.maxRows, 50000);
  assert.equal(PROFILE_DEFAULTS.maxDistinct, 1000);
  assert.equal(PROFILE_DEFAULTS.maxIssues, 1000);
});