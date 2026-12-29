import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REVIEW_STATUS,
  buildOriginReviewQueue,
  buildOriginReviewQueueFromFiles,
  hostOfUrl,
  isApprovedOrigin,
  normalizeOrigin,
  serializeOriginReviewQueue,
  validateOriginReviewQueue,
  validateOriginReviewRecord,
  validateReviewRecord,
} from '../src/assets/origin-review.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function digestFile(relativePath) {
  return createHash('sha256').update(readFileSync(path.join(ROOT, relativePath))).digest('hex');
}

function loadIndexRecords() {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'public/index/v1/manifest.json'), 'utf8'));
  const records = [];
  for (const shard of manifest.shards) {
    const doc = JSON.parse(readFileSync(path.join(ROOT, 'public/index/v1', shard.path), 'utf8'));
    records.push(...doc.records);
  }
  return { manifest, records };
}

test('builds a deterministic queue for every distribution URL host with exact totals', () => {
  const queue = buildOriginReviewQueueFromFiles({ root: ROOT });
  const { manifest, records } = loadIndexRecords();
  const approvedOrigins = JSON.parse(readFileSync(path.join(ROOT, 'data/publisher-origins.json'), 'utf8'));

  // Independent count from the index files.
  const distributionUrls = [];
  for (const record of records) {
    for (const distribution of record.distributions || []) {
      const url = distribution.url || distribution.accessUrl;
      if (url) distributionUrls.push(url);
    }
  }
  const hosts = new Set(distributionUrls.map((url) => hostOfUrl(url)));
  const approvedHostSet = new Set(approvedOrigins.map((origin) => hostOfUrl(origin)));

  assert.equal(manifest.indexVersion, queue.indexVersion);
  assert.equal(queue.summary.totalDatasetRecords, records.length);
  assert.equal(queue.summary.totalDatasetRecords, 813);
  assert.equal(queue.summary.totalDistributions, 2120);
  assert.equal(queue.summary.distributionsWithUrl, distributionUrls.length);
  assert.equal(queue.summary.distributionsWithUrl, 2048);
  assert.equal(queue.summary.distributionsWithoutUrl, 72);
  assert.equal(queue.summary.uniqueHosts, hosts.size);
  assert.equal(queue.summary.uniqueHosts, 209);
  assert.equal(queue.summary.uniqueOrigins, new Set(distributionUrls.map(normalizeOrigin)).size);
  assert.equal(queue.summary.uniqueOrigins, 209);
  assert.equal(queue.summary.allowlistedOrigins, approvedOrigins.length);
  assert.equal(queue.summary.allowlistedOrigins, 38);

  const approvedRecords = queue.records.filter((record) => record.currentlyApproved);
  assert.equal(queue.summary.approvedHostMatches, approvedRecords.length);
  assert.equal(queue.summary.approvedHostMatches, 37);
  assert.equal(queue.summary.unreviewedHosts, queue.records.length - approvedRecords.length);
  assert.equal(queue.summary.unreviewedHosts, 172);
  assert.equal(approvedRecords.length, [...hosts].filter((host) => approvedHostSet.has(host)).length);
  assert.deepEqual(queue.summary.unmatchedAllowlistOrigins, ['https://api.worldbank.org']);
  assert.equal(queue.summary.matchedAllowlistOrigins.length, 37);

  assert.equal(queue.records.length, 209);
  assert.equal(new Set(queue.records.map((record) => record.host)).size, 209);
  assert.equal(
    queue.records.reduce((sum, record) => sum + record.distributionCount, 0),
    distributionUrls.length
  );

  // Stable ordering: asset count descending, then host ascending by code unit.
  for (let i = 1; i < queue.records.length; i += 1) {
    const previous = queue.records[i - 1];
    const current = queue.records[i];
    assert.ok(
      previous.distributionCount > current.distributionCount ||
        (previous.distributionCount === current.distributionCount && previous.host < current.host),
      `records out of order at ${previous.host} / ${current.host}`
    );
  }

  for (const record of queue.records) {
    assert.ok(record.origins.length > 0);
    assert.deepEqual(record.origins, [...record.origins].sort());
    assert.ok(record.datasetCount >= 1 && record.datasetCount <= record.distributionCount);
    assert.ok(record.sources.length >= 1);
    assert.ok(record.sampleLabels.length >= 1 && record.sampleLabels.length <= 5);
    assert.equal(record.reviewer, '');
    assert.deepEqual(record.evidence, []);
    if (record.currentlyApproved) {
      assert.equal(record.status, REVIEW_STATUS.ALLOWLISTED);
      assert.deepEqual(record.approvedOrigins, record.origins);
    } else {
      assert.equal(record.status, REVIEW_STATUS.UNREVIEWED);
      assert.deepEqual(record.approvedOrigins, []);
    }
  }

  assert.deepEqual(validateOriginReviewQueue(queue), { valid: true, errors: [] });
  assert.equal(validateReviewRecord, validateOriginReviewRecord);
});

test('matches origins exactly by scheme, host and explicit port', () => {
  assert.equal(normalizeOrigin('HTTPS://Example.ORG/path?x=1'), 'https://example.org');
  assert.equal(normalizeOrigin('https://example.org:443/path'), 'https://example.org');
  assert.equal(normalizeOrigin('https://example.org:8443/path'), 'https://example.org:8443');
  assert.equal(normalizeOrigin('http://example.org:80/'), 'http://example.org');

  const allowlist = ['https://example.org'];
  assert.equal(isApprovedOrigin('https://example.org', allowlist), true);
  assert.equal(isApprovedOrigin('https://example.org:443', allowlist), true);
  assert.equal(isApprovedOrigin('http://example.org', allowlist), false);
  assert.equal(isApprovedOrigin('https://example.org:8443', allowlist), false);
  assert.equal(isApprovedOrigin('https://sub.example.org', allowlist), false);
  assert.equal(isApprovedOrigin('https://example.org./', allowlist), false);
  assert.equal(isApprovedOrigin('ftp://example.org', allowlist), false);

  const queue = buildOriginReviewQueue({
    records: [
      {
        key: 'ds:one',
        source: 'example-source',
        title: 'First dataset',
        distributions: [
          { key: 'ds:one:d1', url: 'https://example.org/a.csv' },
          { key: 'ds:one:d2', url: 'http://example.org/b.csv' },
          { key: 'ds:one:d3', url: 'https://example.org:8443/c.csv' },
          { key: 'ds:one:d4', url: 'https://example.org:443/d.csv' },
          { key: 'ds:one:d5', accessUrl: 'https://sub.example.org/landing' },
        ],
      },
      {
        key: 'ds:two',
        source: 'other-source',
        title: 'Second dataset',
        distributions: [
          { key: 'ds:two:d1', url: 'https://example.org/e.csv' },
          { key: 'ds:two:d2', url: null, accessUrl: null },
        ],
      },
    ],
    approvedOrigins: allowlist,
    indexVersion: 'test',
  });

  const example = queue.records.find((record) => record.host === 'example.org');
  assert.deepEqual(example.origins, [
    'http://example.org',
    'https://example.org',
    'https://example.org:8443',
  ]);
  assert.deepEqual(example.approvedOrigins, ['https://example.org']);
  assert.equal(example.currentlyApproved, false);
  assert.equal(example.status, REVIEW_STATUS.UNREVIEWED);
  assert.equal(example.distributionCount, 5);
  assert.equal(example.datasetCount, 2);
  assert.deepEqual(example.sources, ['example-source', 'other-source']);
  assert.deepEqual(example.sampleLabels, ['First dataset', 'Second dataset']);

  const sub = queue.records.find((record) => record.host === 'sub.example.org');
  assert.deepEqual(sub.origins, ['https://sub.example.org']);
  assert.equal(sub.currentlyApproved, false);
  assert.equal(sub.status, REVIEW_STATUS.UNREVIEWED);

  assert.deepEqual(queue.records.map((record) => record.host), ['example.org', 'sub.example.org']);
  assert.equal(queue.summary.totalDistributions, 7);
  assert.equal(queue.summary.distributionsWithUrl, 6);
  assert.equal(queue.summary.distributionsWithoutUrl, 1);
  assert.equal(queue.summary.approvedHostMatches, 0);
  assert.equal(queue.summary.unreviewedHosts, 2);
  assert.equal(queue.summary.uniqueHosts, 2);
  assert.deepEqual(queue.summary.matchedAllowlistOrigins, ['https://example.org']);
  assert.deepEqual(queue.summary.unmatchedAllowlistOrigins, []);
  assert.equal(validateOriginReviewQueue(queue).valid, true);

  // A host is allowlisted only when every exact origin is approved.
  const allApproved = buildOriginReviewQueue({
    records: [{ key: 'ds:ok', source: 's', title: 'Ok', distributions: [{ key: 'd', url: 'https://example.org/a' }] }],
    approvedOrigins: allowlist,
  });
  assert.equal(allApproved.records[0].currentlyApproved, true);
  assert.equal(allApproved.records[0].status, REVIEW_STATUS.ALLOWLISTED);
  assert.equal(allApproved.summary.approvedHostMatches, 1);
  assert.deepEqual(allApproved.summary.unmatchedAllowlistOrigins, []);
});

test('does not mutate production allowlist or index files and checked-in queue is current', () => {
  const files = [
    'data/publisher-origins.json',
    'public/index/v1/manifest.json',
    'public/index/v1/shards/data-gov-0001.json',
    'public/index/v1/shards/registry-0001.json',
  ];
  const before = Object.fromEntries(files.map((file) => [file, digestFile(file)]));

  const first = buildOriginReviewQueueFromFiles({ root: ROOT });
  const second = buildOriginReviewQueueFromFiles({ root: ROOT });
  const firstText = serializeOriginReviewQueue(first);
  const secondText = serializeOriginReviewQueue(second);
  assert.equal(firstText, secondText);

  const after = Object.fromEntries(files.map((file) => [file, digestFile(file)]));
  assert.deepEqual(after, before);

  const checkedIn = readFileSync(path.join(ROOT, 'data/origin-review/queue.json'), 'utf8');
  assert.equal(checkedIn, firstText, 'data/origin-review/queue.json must match a fresh deterministic build');
  assert.equal(first.source.publisherOriginsSha256, before['data/publisher-origins.json']);
  assert.equal(first.source.manifestSha256, before['public/index/v1/manifest.json']);
});

test('review record validation requires explicit evidence and owner before approval', () => {
  const base = {
    host: 'example.org',
    origins: ['https://example.org'],
    approvedOrigins: [],
    currentlyApproved: false,
    distributionCount: 2,
    datasetCount: 1,
    sources: ['example-source'],
    sampleLabels: ['Example dataset'],
    status: REVIEW_STATUS.UNREVIEWED,
    reviewer: '',
    reviewedAt: '',
    evidence: [],
  };

  assert.deepEqual(validateOriginReviewRecord(base), { valid: true, errors: [] });
  assert.deepEqual(validateOriginReviewRecord({ ...base, status: REVIEW_STATUS.ALLOWLISTED, currentlyApproved: true, approvedOrigins: ['https://example.org'] }), { valid: true, errors: [] });

  const missingOwnerAndEvidence = validateOriginReviewRecord({
    ...base,
    status: REVIEW_STATUS.APPROVED,
    reviewer: '',
    evidence: [],
  });
  assert.equal(missingOwnerAndEvidence.valid, false);
  assert.ok(missingOwnerAndEvidence.errors.some((error) => /reviewer\/owner/.test(error)));
  assert.ok(missingOwnerAndEvidence.errors.some((error) => /evidence/.test(error)));

  const missingOwner = validateOriginReviewRecord({
    ...base,
    status: REVIEW_STATUS.APPROVED,
    reviewer: '   ',
    evidence: ['https://example.org/terms'],
  });
  assert.equal(missingOwner.valid, false);
  assert.ok(missingOwner.errors.some((error) => /reviewer\/owner/.test(error)));

  const missingEvidence = validateOriginReviewRecord({
    ...base,
    status: REVIEW_STATUS.APPROVED,
    reviewer: 'policy-reviewer',
    evidence: [],
  });
  assert.equal(missingEvidence.valid, false);
  assert.ok(missingEvidence.errors.some((error) => /evidence/.test(error)));

  const blankEvidence = validateOriginReviewRecord({
    ...base,
    status: REVIEW_STATUS.APPROVED,
    reviewer: 'policy-reviewer',
    evidence: ['', {}],
  });
  assert.equal(blankEvidence.valid, false);

  const approved = validateOriginReviewRecord({
    ...base,
    status: REVIEW_STATUS.APPROVED,
    reviewer: 'policy-reviewer',
    reviewedAt: '2026-12-29',
    evidence: ['https://example.org/terms', { url: 'https://example.org/terms', quote: 'Open Government Licence' }],
  });
  assert.deepEqual(approved, { valid: true, errors: [] });

  const badOrigin = validateOriginReviewRecord({
    ...base,
    origins: ['HTTPS://Example.ORG'],
  });
  assert.equal(badOrigin.valid, false);

  const wrongHost = validateOriginReviewRecord({
    ...base,
    origins: ['https://other.example.org'],
  });
  assert.equal(wrongHost.valid, false);

  const fakeUnreviewedApproval = validateOriginReviewRecord({
    ...base,
    currentlyApproved: true,
  });
  assert.equal(fakeUnreviewedApproval.valid, false);

  const fakeAllowlisted = validateOriginReviewRecord({
    ...base,
    status: REVIEW_STATUS.ALLOWLISTED,
    currentlyApproved: true,
    approvedOrigins: [],
  });
  assert.equal(fakeAllowlisted.valid, false);
});