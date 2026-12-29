// Server-owned replay identity resolution.
//
// Replay tokens carry only an opaque candidate ID plus canonical record and
// distribution keys. The authoritative candidate metadata (resource URL,
// licence claim, declared columns, concept mappings, dataset record) is
// resolved from the current immutable snapshot served through env.ASSETS.
// Nothing in the token may supply a URL, licence claim, mapping, or column
// list. Missing, expired, mismatched, or non-open registrations fail closed
// before any upstream publisher request is attempted.

import { Problem } from '../lib.js';
import {
  CANDIDATE_ID_MAX_CHARS,
  CANDIDATE_ID_RE,
  clone,
  isObj,
} from './conversation.js';
import { normalizeLicence, requireOpen } from './licence.js';
import { createSnapshotStore } from '../nodes/snapshot.js';

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/~-]{0,299}$/;
const MAPPING_TYPES = new Set([
  'measure', 'geography', 'dimension', 'period', 'unit', 'population', 'rowMeaning',
]);

function registrationProblem(code, detail, outcome = 'unsupported-by-available-data', reason = code) {
  return new Problem(
    409,
    code,
    'Replay registration unavailable',
    detail,
    { outcome, reason }
  );
}

function expiredProblem(detail = 'The registered resource is no longer current.') {
  return registrationProblem('registration-expired', detail, 'source-unavailable', 'snapshot-expired');
}

function missingProblem(detail = 'The registered resource is not present in the current snapshot.') {
  return registrationProblem('registration-missing', detail);
}

function invalidProblem(detail = 'The registered resource metadata is invalid.') {
  return registrationProblem('registration-invalid', detail);
}

function assertIdentityKey(value, label) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 300 ||
    value.includes('://') ||
    !KEY_RE.test(value)
  ) {
    throw invalidProblem(`The replay ${label} is invalid.`);
  }
  return value;
}

function assertCandidateId(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > CANDIDATE_ID_MAX_CHARS ||
    value.includes('://') ||
    !CANDIDATE_ID_RE.test(value)
  ) {
    throw invalidProblem('The replay candidate ID is invalid.');
  }
  return value;
}

function nowMsFrom(now) {
  if (typeof now === 'function') {
    const value = now();
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value;
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function checkExpiry(registration, now) {
  const raw =
    registration?.expiresAt ??
    registration?.metadata?.expiresAt ??
    registration?.candidate?.expiresAt;
  if (raw == null) return;
  const parsed = Date.parse(String(raw));
  if (!Number.isFinite(parsed)) throw invalidProblem('The registration expiry is invalid.');
  if (parsed <= nowMsFrom(now)) {
    throw expiredProblem('The trusted registration record has expired.');
  }
}

function trustedLicence(distribution, record) {
  const raw = distribution?.licenceClaim;
  let rawObj;
  if (typeof raw === 'string') rawObj = { rawId: raw };
  else if (isObj(raw)) rawObj = raw;
  else rawObj = {};
  const claim = normalizeLicence({
    ...rawObj,
    level: rawObj.level || 'distribution',
    publisher: rawObj.publisher ?? record?.publisher,
    source: rawObj.source ?? distribution?.source ?? record?.source,
  });
  requireOpen(claim);
  if (typeof claim.shareAlike !== 'boolean') {
    throw new Problem(
      403,
      'ineligible-licence',
      'Licence not confirmed open',
      'Rows were not fetched; the distribution licence does not disclose share-alike terms.',
      { outcome: 'ineligible-licence', reason: 'licence-unresolved', licenceStatus: claim.status || 'unknown' }
    );
  }
  return claim;
}

function trustedDistributionUrl(distribution) {
  for (const key of ['url', 'accessUrl']) {
    const raw = distribution?.[key];
    if (raw == null) continue;
    if (typeof raw !== 'string') {
      throw invalidProblem(`The registered distribution ${key} is invalid.`);
    }
    if (!raw.trim()) continue;
    let parsed;
    try {
      parsed = new URL(raw.trim());
    } catch {
      throw invalidProblem(`The registered distribution ${key} is not a valid URL.`);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw invalidProblem(`The registered distribution ${key} must be HTTPS without credentials.`);
    }
  }
}

function normalizeDistributionMappings(mappings) {
  if (!isObj(mappings)) return undefined;
  const out = {};
  for (const [type, entries] of Object.entries(mappings)) {
    if (!MAPPING_TYPES.has(type) || !Array.isArray(entries)) continue;
    out[type] = entries.filter(isObj).map((entry) => clone(entry));
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeColumns(columns) {
  if (!Array.isArray(columns)) return [];
  return columns.filter(isObj).map((column) => clone(column));
}

/**
 * Validate a potential registration record and build the trusted candidate
 * used by the resolver, validator, calculator, and evidence builder.
 */
export function buildTrustedReplayCandidate(identity, registration, { snapshotId = null } = {}) {
  const expectedRecordKey = assertIdentityKey(identity?.recordKey, 'recordKey');
  const expectedDistributionKey = assertIdentityKey(identity?.distributionKey, 'distributionKey');
  const expectedCandidateId = assertCandidateId(identity?.candidateId);

  const source = isObj(registration?.candidate) ? registration.candidate : registration;
  if (!isObj(source)) throw invalidProblem('The trusted registration record is missing.');

  const record = isObj(source.record) ? clone(source.record) : null;
  const distribution = isObj(source.distribution) ? clone(source.distribution) : null;
  if (!record || !distribution) {
    throw invalidProblem('The trusted registration record has no dataset or distribution metadata.');
  }

  const registrationRecordKey = assertIdentityKey(
    record.key ?? source.recordKey,
    'registered record key'
  );
  const registrationDistributionKey = assertIdentityKey(
    distribution.key ?? source.distributionKey,
    'registered distribution key'
  );
  if (registrationRecordKey !== expectedRecordKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The registered record key does not match the replay identity.'
    );
  }
  if (registrationDistributionKey !== expectedDistributionKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The registered distribution key does not match the replay identity.'
    );
  }
  if (distribution.recordKey != null && distribution.recordKey !== expectedRecordKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The registered distribution record key does not match the replay identity.'
    );
  }
  if (source.recordKey != null && source.recordKey !== expectedRecordKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The registered candidate record key does not match the replay identity.'
    );
  }
  if (source.distributionKey != null && source.distributionKey !== expectedDistributionKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The registered candidate distribution key does not match the replay identity.'
    );
  }
  if (source.candidateId != null) assertCandidateId(source.candidateId);

  trustedDistributionUrl(distribution);
  const claim = trustedLicence(distribution, record);

  const trustedRecord = {
    ...record,
    key: expectedRecordKey,
    conceptMappings: normalizeDistributionMappings(record.conceptMappings),
  };
  if (trustedRecord.conceptMappings === undefined) delete trustedRecord.conceptMappings;

  const trustedDistribution = {
    ...distribution,
    key: expectedDistributionKey,
    recordKey: expectedRecordKey,
    licenceClaim: claim,
    columns: normalizeColumns(distribution.columns),
  };
  const conceptMappings = normalizeDistributionMappings(distribution.conceptMappings);
  if (conceptMappings) trustedDistribution.conceptMappings = conceptMappings;
  else delete trustedDistribution.conceptMappings;

  const candidateId =
    source.candidateId && !String(source.candidateId).includes('://') && CANDIDATE_ID_RE.test(source.candidateId)
      ? source.candidateId
      : expectedCandidateId;

  return {
    candidate: {
      candidateId,
      recordKey: expectedRecordKey,
      distributionKey: expectedDistributionKey,
      title:
        trustedDistribution.title ||
        trustedRecord.title ||
        source.title ||
        expectedDistributionKey,
      publisher:
        trustedRecord.publisher ||
        trustedDistribution.publisher ||
        source.publisher ||
        '',
      licenceStatus: claim.status,
      indexed: true,
      searchedLive: false,
      record: trustedRecord,
      distribution: trustedDistribution,
      searchStatus: {
        indexed: true,
        searchedLive: false,
        reachable: null,
        queryable: null,
        reasons: [],
      },
    },
    snapshotId,
    recordKey: expectedRecordKey,
    distributionKey: expectedDistributionKey,
    licenceClaim: claim,
  };
}

async function resolveInjectedRegistration(identity, deps) {
  const injected = deps.registration ?? deps.trustedRegistration;
  if (injected === undefined || injected === null) return null;
  let value = injected;
  if (typeof value === 'function') {
    value = await value(identity, deps);
  } else if (value instanceof Map) {
    value = value.get(identity.distributionKey) ?? value.get(identity.recordKey);
  } else if (isObj(value) && !isObj(value.candidate) && !isObj(value.distribution)) {
    value = value[identity.distributionKey] ?? value[identity.recordKey] ?? null;
  }
  if (value == null) {
    throw missingProblem('No trusted registration record was injected for this replay.');
  }
  checkExpiry(value, deps.now);
  return value;
}

async function resolveSnapshotRegistration(identity, deps) {
  const env = deps.env;
  if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== 'function') {
    throw registrationProblem(
      'registration-unavailable',
      'The immutable index snapshot is not available to resolve the replay identity.',
      'source-unavailable',
      'assets-unavailable'
    );
  }

  let store;
  let snapshot;
  try {
    store = createSnapshotStore(env, deps.ctx || {}, {
      origin: deps.origin,
      now: deps.now,
    });
    snapshot = await store.current();
  } catch (error) {
    if (error instanceof Problem && error.code === 'snapshot-expired') {
      throw expiredProblem('The immutable index snapshot is expired or unavailable.');
    }
    throw registrationProblem(
      'registration-unavailable',
      error instanceof Problem ? error.detail : 'The immutable index snapshot could not be loaded.',
      'source-unavailable',
      'snapshot-unavailable'
    );
  }
  if (!snapshot || typeof snapshot.snapshotId !== 'string') {
    throw expiredProblem('The immutable index snapshot has no current identity.');
  }

  const distributionNodeId = `distribution:${identity.distributionKey}`;
  const recordNodeId = `dataset:${identity.recordKey}`;
  let distributionDetail;
  let recordDetail;
  try {
    distributionDetail = await store.detail(snapshot, distributionNodeId);
    recordDetail = await store.detail(snapshot, recordNodeId);
  } catch (error) {
    if (error instanceof Problem && error.code === 'snapshot-expired') {
      throw expiredProblem('The immutable index snapshot expired while resolving the replay identity.');
    }
    throw registrationProblem(
      'registration-invalid',
      error instanceof Problem ? error.detail : 'The immutable snapshot record could not be read.',
      'source-unavailable',
      'snapshot-invalid'
    );
  }

  if (!isObj(distributionDetail) || !isObj(distributionDetail.node)) {
    throw missingProblem('The replay distribution is not registered in the current snapshot.');
  }
  const distributionNode = distributionDetail.node;
  if (distributionNode.origin === 'live') {
    throw missingProblem('Live-only records cannot be re-resolved from the immutable snapshot.');
  }
  if (distributionNode.kind !== 'distribution' || distributionNode.nodeId !== distributionNodeId) {
    throw invalidProblem('The snapshot distribution node identity is invalid.');
  }
  const distIdentity = isObj(distributionNode.identity) ? distributionNode.identity : null;
  if (distIdentity) {
    if (distIdentity.distributionKey !== identity.distributionKey) {
      throw registrationProblem(
        'registration-identity-mismatch',
        'The snapshot distribution identity does not match the replay identity.'
      );
    }
    if (distIdentity.recordKey !== identity.recordKey) {
      throw registrationProblem(
        'registration-identity-mismatch',
        'The snapshot distribution identity does not match the replay record identity.'
      );
    }
  }
  const distribution = isObj(distributionNode.attributes?.distribution)
    ? distributionNode.attributes.distribution
    : null;
  if (!distribution) {
    throw invalidProblem('The snapshot registration distribution has no metadata.');
  }
  if (distribution.key != null && distribution.key !== identity.distributionKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The snapshot distribution key does not match the replay identity.'
    );
  }
  if (distribution.recordKey != null && distribution.recordKey !== identity.recordKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The snapshot distribution record key does not match the replay identity.'
    );
  }

  if (!isObj(recordDetail) || !isObj(recordDetail.node)) {
    throw missingProblem('The replay dataset is not registered in the current snapshot.');
  }
  const recordNode = recordDetail.node;
  if (recordNode.origin === 'live') {
    throw missingProblem('Live-only records cannot be re-resolved from the immutable snapshot.');
  }
  if (recordNode.kind !== 'dataset' || recordNode.nodeId !== recordNodeId) {
    throw invalidProblem('The snapshot dataset node identity is invalid.');
  }
  const recIdentity = isObj(recordNode.identity) ? recordNode.identity : null;
  if (recIdentity && recIdentity.recordKey !== identity.recordKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The snapshot dataset identity does not match the replay identity.'
    );
  }
  const record = isObj(recordNode.attributes?.record) ? recordNode.attributes.record : null;
  if (!record) {
    throw invalidProblem('The snapshot registration record has no dataset metadata.');
  }
  if (record.key != null && record.key !== identity.recordKey) {
    throw registrationProblem(
      'registration-identity-mismatch',
      'The snapshot dataset key does not match the replay identity.'
    );
  }

  return { candidate: { record, distribution }, snapshotId: snapshot.snapshotId };
}

/**
 * Resolve the trusted candidate registration for a decoded replay identity.
 *
 * Production callers pass env/ctx/origin so the current immutable snapshot
 * served by ASSETS is authoritative. Offline tests may inject `registration`
 * (object, map, or loader function); the public replay route never forwards a
 * request-controlled value into that option.
 */
export async function resolveReplayRegistration(identity, deps = {}) {
  let registration = await resolveInjectedRegistration(identity, deps);
  let snapshotId = null;
  if (!registration) {
    const fromSnapshot = await resolveSnapshotRegistration(identity, deps);
    registration = fromSnapshot;
    snapshotId = fromSnapshot.snapshotId || null;
  }
  return buildTrustedReplayCandidate(identity, registration, { snapshotId });
}

export default { resolveReplayRegistration, buildTrustedReplayCandidate };
