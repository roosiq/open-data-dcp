// Licence claim normalisation and preflight gate.
// Only a confirmed-open licence with HTTPS evidence may authorise a row fetch.

import licencesData from "../../data/licences.json" with { type: "json" };
import { Problem } from "../lib.js";

const LICENCES = Array.isArray(licencesData?.licences) ? licencesData.licences : [];

function normText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ");
}

function normUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value).trim());
    u.hash = "";
    return u.toString().replace(/\/+$/, "").toLowerCase();
  } catch {
    return null;
  }
}

function isHttps(value) {
  return typeof value === "string" && /^https:\/\//i.test(value.trim());
}

function publisherEvidenceFor(entry, raw) {
  const map = entry?.publisherEvidence;
  if (!map || typeof map !== "object") return null;
  const candidates = [raw?.publisher, raw?.publisherId, raw?.source]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  for (const key of candidates) {
    if (map[key]) return map[key];
  }
  // Allow simpler key matches such as "eurostat" against "Eurostat (ESTAT)".
  for (const key of Object.keys(map)) {
    const k = String(key).toLowerCase();
    if (candidates.some((c) => c.includes(k) || k.includes(c))) return map[key];
  }
  return null;
}

const byId = new Map();
const byUrl = new Map();
const byLabel = new Map();

for (const entry of LICENCES) {
  if (!entry || typeof entry !== "object") continue;
  for (const id of [entry.normalizedId, ...(entry.ids || [])]) {
    if (id) byId.set(normText(id), entry);
  }
  const evidenceUrls = [];
  if (typeof entry.evidenceUrl === "string") evidenceUrls.push(entry.evidenceUrl);
  if (entry.publisherEvidence && typeof entry.publisherEvidence === "object") {
    for (const pe of Object.values(entry.publisherEvidence)) {
      if (typeof pe === "string") evidenceUrls.push(pe);
      else if (pe && typeof pe.evidenceUrl === "string") evidenceUrls.push(pe.evidenceUrl);
    }
  }
  for (const url of [entry.url, ...(entry.urls || []), ...evidenceUrls]) {
    const n = normUrl(url);
    if (n) byUrl.set(n, entry);
  }
  for (const label of entry.labels || []) {
    if (label) byLabel.set(normText(label), entry);
  }
}

function matchedEntry(raw, inputUrl) {
  const idCandidates = [raw.normalizedId, raw.rawId, raw.id, raw.licenceId, raw.licenseId];
  for (const id of idCandidates) {
    if (!id) continue;
    const direct = normText(id);
    if (byId.has(direct)) return byId.get(direct);
    // A raw value can itself be a licence URL.
    const n = normUrl(id);
    if (n && byUrl.has(n)) return byUrl.get(n);
  }
  const urlCandidates = [inputUrl, raw.url, raw.licenceUrl, raw.licenseUrl, raw.urlTemplate];
  for (const u of urlCandidates) {
    if (!u) continue;
    const n = normUrl(u);
    if (n && byUrl.has(n)) return byUrl.get(n);
  }
  for (const label of [raw.rawLabel, raw.label]) {
    if (!label) continue;
    const exact = byLabel.get(normText(label));
    if (exact) return exact;
  }
  return null;
}

/**
 * Normalise a publisher licence value into a LicenceClaim.
 *
 * raw may be a string (id or URL) or an object {rawId, rawLabel, url, level,
 * source, publisher, ...}. Matching is by id/URL first, then exact known
 * labels; raw labels are always preserved and never translated or guessed.
 */
export function normalizeLicence(raw, evidenceUrl) {
  const isString = typeof raw === "string";
  const obj = isString ? { rawId: raw, rawLabel: "" } : raw && typeof raw === "object" ? raw : {};
  const rawId = String(obj.rawId ?? obj.id ?? obj.licenceId ?? obj.licenseId ?? (isString ? raw : "") ?? "");
  const rawLabel = String(obj.rawLabel ?? obj.label ?? "");
  const rawLanguage = obj.rawLanguage ?? obj.language ?? null;
  const level = obj.level || obj.claimLevel || "distribution";
  const source = obj.source ?? null;
  const inputUrl = obj.url ?? obj.licenceUrl ?? obj.licenseUrl ?? (isString && /^https?:\/\//i.test(raw) ? raw : null);

  const catalogOnly =
    obj.catalogOnly === true ||
    level === "record" ||
    level === "source-metadata" ||
    // A bare catalogue licence without distribution/publisher confirmation.
    (source && /catalog/i.test(String(source)) && !obj.evidenceUrl && !evidenceUrl);

  const entry = matchedEntry({ ...obj, rawId, rawLabel, normalizedId: obj.normalizedId }, inputUrl);

  const pubEvidence = entry ? publisherEvidenceFor(entry, obj) : null;
  const pubEvidenceUrl =
    typeof pubEvidence === "string"
      ? pubEvidence
      : pubEvidence && typeof pubEvidence === "object"
        ? pubEvidence.evidenceUrl ?? null
        : null;
  const pubCredit =
    pubEvidence && typeof pubEvidence === "object" && typeof pubEvidence.credit === "string"
      ? pubEvidence.credit
      : null;

  const candidateEvidence = evidenceUrl ?? obj.evidenceUrl ?? pubEvidenceUrl ?? entry?.evidenceUrl ?? entry?.url ?? null;
  const validEvidence = isHttps(candidateEvidence) ? String(candidateEvidence).trim() : null;

  const normalizedId = entry ? entry.normalizedId : null;
  const url = entry
    ? entry.url
    : isHttps(inputUrl)
      ? String(inputUrl).trim()
      : null;
  const commercial = entry ? (entry.commercial === true ? true : entry.commercial === false ? false : null) : null;
  const shareAlike = entry ? (entry.shareAlike === true ? true : entry.shareAlike === false ? false : null) : null;
  const credit = entry ? pubCredit || entry.credit || null : null;

  let status;
  let evidenceNote;
  if (!entry) {
    status = "unknown";
    evidenceNote = "Unknown or unconfirmed licence terms; raw label preserved and not guessed.";
  } else if (entry.commercial !== true || entry.noDerivatives === true) {
    status = "ineligible";
    evidenceNote = `Licence is ineligible: ${entry.reason || "non-commercial or restricted terms"}.`;
  } else if (catalogOnly) {
    status = "unknown";
    evidenceNote = "Catalog/record-level licence claim is insufficient without distribution or publisher terms evidence.";
  } else if (!validEvidence) {
    status = "unknown";
    evidenceNote = "Matched an open licence but no HTTPS evidence URL is available.";
  } else {
    status = "confirmed-open";
    evidenceNote = `Matched ${normalizedId}; commercial reuse permitted${shareAlike ? "; share-alike disclosure required." : "."}`;
  }

  return {
    rawId,
    rawLabel,
    rawLanguage,
    level,
    source,
    normalizedId,
    url,
    commercial,
    shareAlike,
    status,
    evidenceUrl: validEvidence,
    evidenceNote,
    checkedAt: new Date().toISOString(),
    credit,
  };
}

/** Return the licence/terms details a refusal should expose. */
export function licenceTerms(claim) {
  const c = claim && typeof claim === "object" ? claim : {};
  return {
    rawId: c.rawId ?? "",
    rawLabel: c.rawLabel ?? "",
    normalizedId: c.normalizedId ?? null,
    url: c.url ?? null,
    commercial: c.commercial ?? null,
    shareAlike: c.shareAlike ?? null,
    status: c.status ?? "unknown",
    evidenceUrl: c.evidenceUrl ?? null,
    evidenceNote: c.evidenceNote ?? null,
  };
}

/** Throw an RFC 9457 Problem unless the claim is confirmed-open with evidence. */
export function requireOpen(claim) {
  const c = claim && typeof claim === "object" ? claim : null;
  const ok =
    c &&
    c.status === "confirmed-open" &&
    c.commercial === true &&
    typeof c.evidenceUrl === "string" &&
    isHttps(c.evidenceUrl);
  if (ok) return claim;

  const status = c?.status || "unknown";
  const reason = status === "ineligible" ? "licence-ineligible" : "licence-unresolved";
  const terms = licenceTerms(c);
  throw new Problem(
    403,
    "ineligible-licence",
    "Licence not confirmed open",
    `Rows were not fetched; ${c?.evidenceNote || "the distribution licence is not confirmed as open for commercial reuse."}`,
    {
      outcome: "ineligible-licence",
      reason,
      licenceStatus: status,
      licence: terms,
    }
  );
}
