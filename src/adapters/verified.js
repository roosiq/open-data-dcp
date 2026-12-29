// Verified-asset adapter.
//
// A resolved verified dataset carries its published profile on
// ds._verifiedProfile. At execution time we re-check eligibility (defense in
// depth), fetch the profile's canonicalUrl through the legacy bounded opener
// and versioned resource cache, then apply the existing filter/sort/slice
// behavior shared with the opener adapter.
//
// Eligibility is enforced before ANY network call: pending, expired,
// quarantined, unreviewed or otherwise ineligible profiles never reach fetch.

import { Problem } from "../lib.js";
import { validateFetchUrl } from "../safe-fetch.js";
import { openTable } from "../open.js";
import { cachedTable } from "../resource-cache.js";
import { isEligible } from "../assets/registry.js";
import { filterRows, sortRows } from "./common.js";

function sameReviewedOrigin(profile, url) {
  try {
    const finalOrigin = new URL(String(url)).origin;
    return finalOrigin === new URL(String(profile.origin?.url || "")).origin;
  } catch {
    return false;
  }
}

function tableSourceUrl(table, fallback) {
  const source = table && table.source && typeof table.source === "object" ? table.source : null;
  if (source && typeof source.url === "string" && source.url) return source.url;
  if (table && typeof table.url === "string" && table.url) return table.url;
  return fallback;
}

export async function run(ds, view, q) {
  const profile = ds && ds._verifiedProfile;
  if (!profile || typeof profile !== "object") {
    throw new Problem(
      500,
      "internal-error",
      "Internal error",
      "The verified asset profile was not attached to the dataset."
    );
  }

  const nowMs = Date.now();
  if (!isEligible(profile, nowMs)) {
    const status = typeof profile.status === "string" ? profile.status : "unknown";
    throw new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${profile.assetKey}" is not active, unexpired and eligible, so no publisher request was made.`,
      { assetKey: profile.assetKey, assetStatus: status, reason: "ineligible" }
    );
  }

  if (!profile.origin || profile.origin.reviewed !== true) {
    throw new Problem(
      403,
      "asset-not-eligible",
      "Verified asset is not available",
      `Asset "${profile.assetKey}" has an unreviewed publisher origin, so no publisher request was made.`,
      { assetKey: profile.assetKey, assetStatus: profile.status || null, reason: "unreviewed-origin" }
    );
  }

  // Exact reviewed-origin allowlist check before any fetch. openTable's own
  // checkUrl still enforces https, no IP literals/local hosts, public DNS
  // resolution, redirect revalidation, byte/row caps and content sniffing.
  const target = validateFetchUrl(profile.canonicalUrl, [profile.origin.url], {
    requireRegistered: true,
  }).toString();

  const origin = ds._origin || "https://dcp.invalid";
  const cache =
    ds._cache !== undefined
      ? ds._cache
      : typeof caches !== "undefined" && caches.default
        ? caches.default
        : null;

  const table = await cachedTable(
    target,
    async () => {
      const loaded = await openTable(target);
      if (!sameReviewedOrigin(profile, tableSourceUrl(loaded, target))) {
        throw new Problem(
          403,
          "unreviewed-origin",
          "Origin is not a reviewed publisher",
          `The verified asset redirected outside its reviewed origin ${profile.origin.url}.`,
          { assetKey: profile.assetKey, origin: profile.origin.url }
        );
      }
      return loaded;
    },
    { origin, ctx: ds._ctx, cache }
  );

  // Cached tables are re-checked too, so a stale entry cannot bypass the
  // reviewed-origin boundary.
  if (!sameReviewedOrigin(profile, tableSourceUrl(table, target))) {
    throw new Problem(
      403,
      "unreviewed-origin",
      "Origin is not a reviewed publisher",
      `The cached verified asset does not belong to its reviewed origin ${profile.origin.url}.`,
      { assetKey: profile.assetKey, origin: profile.origin.url }
    );
  }

  // Make the parsed table visible to execute() for the standard coverage and
  // temporary-copy receipt fields.
  ds._table = table;

  const columns = Array.isArray(table.columns) ? table.columns : [];
  const objects = (Array.isArray(table.rows) ? table.rows : []).map((row) => {
    const out = {};
    columns.forEach((column, index) => {
      out[column.name] = row[index] === undefined ? null : row[index];
    });
    return out;
  });

  let matched = filterRows(objects, q.filters || {}, columns);
  matched = sortRows(matched, q.order);
  const offset = q.offset || 0;
  const sliced = matched.slice(offset, offset + q.limit);
  return {
    rows: sliced,
    hasMore: offset + sliced.length < matched.length,
    sources: [tableSourceUrl(table, target)].filter(Boolean),
  };
}
