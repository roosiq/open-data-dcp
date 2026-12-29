// Origin review queue for the open-data index.
//
// Builds a deterministic, read-only registry of every distribution URL host in
// the harvested index so an operator can review origins in bulk. This module:
//   - never performs network requests;
//   - never modifies data/publisher-origins.json or any index input;
//   - never marks a previously unknown origin as approved.
//
// Origin approval is exact-origin: scheme + host + explicit port must match an
// entry in data/publisher-origins.json. A host with any unapproved exact origin
// stays out of the approved state for review purposes.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const QUEUE_SCHEMA_VERSION = 1;

export const REVIEW_STATUS = Object.freeze({
  UNREVIEWED: 'unreviewed',
  ALLOWLISTED: 'allowlisted',
  APPROVED: 'approved',
  DENIED: 'denied',
});

const STATUSES = new Set(Object.values(REVIEW_STATUS));
const MAX_SAMPLE_LABELS = 5;

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collapseWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Return a canonical exact origin (lowercase scheme/host, explicit non-default
 * port only). Throws on non-http(s) or unparseable input.
 */
export function normalizeOrigin(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('Origin must be a non-empty URL');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`Invalid origin: ${text}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported origin scheme: ${parsed.protocol}`);
  }
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}`;
}

/** Exact origin for a distribution URL, or null when the value is empty. */
export function originOfUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return normalizeOrigin(value.trim());
}

/** Hostname (no port) for a distribution URL, or null when empty. */
export function hostOfUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error(`Invalid distribution URL: ${value}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported distribution URL scheme: ${parsed.protocol}`);
  }
  return parsed.hostname.toLowerCase().replace(/\.$/, '');
}

/** True only for an exact normalized origin present in the allowlist. */
export function isApprovedOrigin(origin, approvedOrigins) {
  let normalized;
  try {
    normalized = normalizeOrigin(origin);
  } catch {
    return false;
  }
  const allow = new Set();
  for (const entry of approvedOrigins || []) {
    try {
      allow.add(normalizeOrigin(entry));
    } catch {
      // Ignore malformed allowlist entries; they cannot approve anything.
    }
  }
  return allow.has(normalized);
}

function primaryUrl(distribution) {
  const url = typeof distribution?.url === 'string' && distribution.url.trim()
    ? distribution.url.trim()
    : '';
  if (url) return url;
  const accessUrl = typeof distribution?.accessUrl === 'string' && distribution.accessUrl.trim()
    ? distribution.accessUrl.trim()
    : '';
  return accessUrl || null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isExplicitEvidenceEntry(entry) {
  if (isNonEmptyString(entry)) return true;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  return ['url', 'reference', 'quote', 'sha256', 'note'].some((key) => isNonEmptyString(entry[key]));
}

function normalizeApprovedOrigins(approvedOrigins) {
  const normalized = new Set();
  for (const entry of approvedOrigins || []) {
    normalized.add(normalizeOrigin(entry));
  }
  return normalized;
}

/**
 * Build the deterministic review queue from in-memory records and allowlist.
 *
 * Input:
 *   records: array of dataset records shaped like public/index/v1 shard records
 *   approvedOrigins: array of exact origins from data/publisher-origins.json
 *   indexVersion: optional manifest index version
 */
export function buildOriginReviewQueue({ records = [], approvedOrigins = [], indexVersion = null } = {}) {
  const allowlist = normalizeApprovedOrigins(approvedOrigins);
  const byHost = new Map();
  let totalDistributions = 0;
  let distributionsWithUrl = 0;
  let distributionsWithoutUrl = 0;
  const allOrigins = new Set();

  for (const record of records) {
    const distributions = Array.isArray(record?.distributions) ? record.distributions : [];
    const datasetKey = record?.key || record?.recordKey || null;
    for (const distribution of distributions) {
      totalDistributions += 1;
      const url = primaryUrl(distribution);
      if (!url) {
        distributionsWithoutUrl += 1;
        continue;
      }
      distributionsWithUrl += 1;
      const origin = originOfUrl(url);
      const host = hostOfUrl(url);
      allOrigins.add(origin);

      let entry = byHost.get(host);
      if (!entry) {
        entry = {
          host,
          origins: new Set(),
          distributionCount: 0,
          datasetKeys: new Set(),
          sources: new Set(),
          labels: new Set(),
        };
        byHost.set(host, entry);
      }
      entry.origins.add(origin);
      entry.distributionCount += 1;
      entry.datasetKeys.add(datasetKey || distribution.recordKey || distribution.key || origin);
      const source = collapseWhitespace(record?.source ?? distribution?.source);
      if (source) entry.sources.add(source);
      const label = collapseWhitespace(record?.title || distribution?.title || datasetKey || distribution.key);
      if (label) entry.labels.add(label);
    }
  }

  const entries = [];
  for (const entry of byHost.values()) {
    const origins = [...entry.origins].sort(compareStrings);
    const approvedForHost = origins.filter((origin) => allowlist.has(origin));
    const currentlyApproved = origins.length > 0 && approvedForHost.length === origins.length;
    entries.push({
      host: entry.host,
      origins,
      approvedOrigins: approvedForHost,
      currentlyApproved,
      distributionCount: entry.distributionCount,
      datasetCount: entry.datasetKeys.size,
      sources: [...entry.sources].sort(compareStrings),
      sampleLabels: [...entry.labels].sort(compareStrings).slice(0, MAX_SAMPLE_LABELS),
      status: currentlyApproved ? REVIEW_STATUS.ALLOWLISTED : REVIEW_STATUS.UNREVIEWED,
      reviewer: '',
      reviewedAt: '',
      evidence: [],
    });
  }

  entries.sort((a, b) =>
    b.distributionCount - a.distributionCount ||
    compareStrings(a.host, b.host));

  const matchedAllowlistOrigins = [...allowlist].filter((origin) => allOrigins.has(origin)).sort(compareStrings);
  const unmatchedAllowlistOrigins = [...allowlist].filter((origin) => !allOrigins.has(origin)).sort(compareStrings);
  const approvedHosts = entries.filter((entry) => entry.currentlyApproved).length;

  return {
    schemaVersion: QUEUE_SCHEMA_VERSION,
    indexVersion,
    summary: {
      totalDatasetRecords: records.length,
      totalDistributions,
      distributionsWithUrl,
      distributionsWithoutUrl,
      uniqueHosts: entries.length,
      uniqueOrigins: allOrigins.size,
      allowlistedOrigins: allowlist.size,
      approvedHostMatches: approvedHosts,
      unreviewedHosts: entries.length - approvedHosts,
      matchedAllowlistOrigins,
      unmatchedAllowlistOrigins,
    },
    records: entries,
  };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Build the queue directly from the checked-in manifest, shards and production
 * origin allowlist. All reads are local and side-effect free.
 */
export function buildOriginReviewQueueFromFiles({ root = defaultRoot() } = {}) {
  const base = path.resolve(root);
  const manifestPath = path.join(base, 'public/index/v1/manifest.json');
  const publisherOriginsPath = path.join(base, 'data/publisher-origins.json');

  const manifestBytes = readFileSync(manifestPath);
  const publisherOriginsBytes = readFileSync(publisherOriginsPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const approvedOrigins = JSON.parse(publisherOriginsBytes.toString('utf8'));

  const records = [];
  const sourceRecords = {};
  for (const shard of manifest.shards || []) {
    const shardPath = path.join(base, 'public/index/v1', shard.path);
    const shardBytes = readFileSync(shardPath);
    const shardDoc = JSON.parse(shardBytes.toString('utf8'));
    if (Array.isArray(shardDoc.records)) records.push(...shardDoc.records);
    sourceRecords[shard.path] = {
      bytes: shardBytes.byteLength,
      sha256: sha256(shardBytes),
    };
  }

  const queue = buildOriginReviewQueue({
    records,
    approvedOrigins,
    indexVersion: manifest.indexVersion ?? null,
  });

  return {
    ...queue,
    source: {
      manifest: 'public/index/v1/manifest.json',
      manifestSha256: sha256(manifestBytes),
      publisherOrigins: 'data/publisher-origins.json',
      publisherOriginsSha256: sha256(publisherOriginsBytes),
      shards: sourceRecords,
    },
  };
}

function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

/**
 * Validate a review record. A record may only carry `status: "approved"` when
 * it names a reviewer (owner) and at least one explicit evidence entry.
 * Unknown origins must stay `unreviewed`; production-allowlisted entries are
 * reported as `allowlisted`, not as reviewed approvals.
 */
export function validateOriginReviewRecord(record) {
  const errors = [];
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { valid: false, errors: ['record must be an object'] };
  }
  if (!isNonEmptyString(record.host) || record.host !== record.host.toLowerCase() || record.host.includes('://') || record.host.includes('/')) {
    errors.push('host must be a lowercase hostname without scheme or path');
  }
  if (!Array.isArray(record.origins) || record.origins.length === 0) {
    errors.push('origins must be a non-empty array');
  } else {
    const seen = new Set();
    for (const origin of record.origins) {
      if (!isNonEmptyString(origin)) {
        errors.push('origins entries must be non-empty strings');
        continue;
      }
      let normalized;
      try {
        normalized = normalizeOrigin(origin);
      } catch (err) {
        errors.push(err.message);
        continue;
      }
      if (normalized !== origin) errors.push(`origin must be normalized exact origin: ${origin}`);
      if (seen.has(origin)) errors.push(`duplicate origin: ${origin}`);
      seen.add(origin);
      if (isNonEmptyString(record.host)) {
        try {
          const host = hostOfUrl(origin);
          if (host !== record.host) errors.push(`origin ${origin} does not match host ${record.host}`);
        } catch {
          // normalizeOrigin already reported the failure.
        }
      }
    }
  }
  if (!Number.isInteger(record.distributionCount) || record.distributionCount < 0) {
    errors.push('distributionCount must be a non-negative integer');
  }
  if (!Number.isInteger(record.datasetCount) || record.datasetCount < 0) {
    errors.push('datasetCount must be a non-negative integer');
  }
  if (!Array.isArray(record.sources) || !record.sources.every(isNonEmptyString)) {
    errors.push('sources must be an array of non-empty strings');
  }
  if (!Array.isArray(record.sampleLabels) || !record.sampleLabels.every(isNonEmptyString)) {
    errors.push('sampleLabels must be an array of non-empty strings');
  }
  if (!STATUSES.has(record.status)) {
    errors.push(`status must be one of: ${[...STATUSES].join(', ')}`);
  }
  if (typeof record.reviewer !== 'string') errors.push('reviewer must be a string');
  if (typeof record.reviewedAt !== 'string') errors.push('reviewedAt must be a string');
  if (!Array.isArray(record.evidence)) {
    errors.push('evidence must be an array');
  } else if (!record.evidence.every(isExplicitEvidenceEntry)) {
    errors.push('evidence entries must be non-empty references');
  }

  if (record.status === REVIEW_STATUS.APPROVED) {
    if (!isNonEmptyString(record.reviewer)) {
      errors.push('approved record requires a non-empty reviewer/owner');
    }
    if (!Array.isArray(record.evidence) || record.evidence.length === 0) {
      errors.push('approved record requires at least one explicit evidence entry');
    }
  }
  if (record.status === REVIEW_STATUS.UNREVIEWED) {
    if (record.currentlyApproved === true) {
      errors.push('unreviewed record cannot be currently approved');
    }
  }
  if (record.status === REVIEW_STATUS.ALLOWLISTED) {
    if (record.currentlyApproved !== true) {
      errors.push('allowlisted record must be currently approved');
    }
    if (!Array.isArray(record.approvedOrigins) || record.approvedOrigins.length !== (record.origins?.length ?? 0)) {
      errors.push('allowlisted record must have every exact origin approved');
    }
  }

  return { valid: errors.length === 0, errors };
}

export function validateOriginReviewQueue(queue) {
  const errors = [];
  if (queue === null || typeof queue !== 'object' || Array.isArray(queue)) {
    return { valid: false, errors: ['queue must be an object'] };
  }
  if (!Array.isArray(queue.records)) {
    return { valid: false, errors: ['queue.records must be an array'] };
  }
  const hosts = new Set();
  queue.records.forEach((record, index) => {
    const result = validateOriginReviewRecord(record);
    for (const error of result.errors) errors.push(`records[${index}] (${record?.host ?? 'unknown'}): ${error}`);
    if (isNonEmptyString(record?.host)) {
      if (hosts.has(record.host)) errors.push(`records[${index}]: duplicate host ${record.host}`);
      hosts.add(record.host);
    }
  });
  const summary = queue.summary || {};
  const expectedHosts = queue.records.length;
  if (summary.uniqueHosts !== expectedHosts) {
    errors.push(`summary.uniqueHosts (${summary.uniqueHosts}) does not match records length (${expectedHosts})`);
  }
  const approved = queue.records.filter((record) => record.currentlyApproved === true).length;
  if (summary.approvedHostMatches !== approved) {
    errors.push(`summary.approvedHostMatches (${summary.approvedHostMatches}) does not match records (${approved})`);
  }
  const unreviewed = queue.records.filter((record) => record.status === REVIEW_STATUS.UNREVIEWED).length;
  if (summary.unreviewedHosts !== unreviewed) {
    errors.push(`summary.unreviewedHosts (${summary.unreviewedHosts}) does not match records (${unreviewed})`);
  }
  return { valid: errors.length === 0, errors };
}

export const validateReviewRecord = validateOriginReviewRecord;

export function serializeOriginReviewQueue(queue) {
  return `${JSON.stringify(queue, null, 2)}\n`;
}

function main(argv) {
  const root = defaultRoot();
  const outputPath = path.join(root, 'data/origin-review/queue.json');
  const queue = buildOriginReviewQueueFromFiles({ root });
  const validation = validateOriginReviewQueue(queue);
  if (!validation.valid) {
    console.error('Origin review queue validation failed:');
    for (const error of validation.errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  const text = serializeOriginReviewQueue(queue);
  if (argv.includes('--check')) {
    let existing = null;
    try {
      existing = readFileSync(outputPath, 'utf8');
    } catch {
      existing = null;
    }
    if (existing !== text) {
      console.error('Origin review queue is out of date. Run: node src/assets/origin-review.js');
      process.exitCode = 1;
      return;
    }
    console.log('Origin review queue is up to date.');
    return;
  }
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, text);
  console.log(
    `Wrote ${path.relative(root, outputPath)}: ${queue.summary.uniqueHosts} hosts, ` +
    `${queue.summary.approvedHostMatches} approved matches, ${queue.summary.unreviewedHosts} unreviewed.`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
