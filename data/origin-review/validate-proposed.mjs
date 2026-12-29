// Independent validation for data/origin-review/proposed-additions.json.
// Read-only: never modifies the proposal, allowlist, index, or candidate ledger.
//
// Run: node data/origin-review/validate-proposed.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const errors = [];
const fail = (msg) => errors.push(msg);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

const proposal = readJson('data/origin-review/proposed-additions.json');
const candidates = readJson('data/licence-evidence/candidates/v1.candidates.json').evidence;
const allowlist = readJson('data/publisher-origins.json');
const manifest = readJson('public/index/v1/manifest.json');

const byKey = new Map();
for (const shard of manifest.shards || []) {
  const doc = readJson(path.join('public/index/v1', shard.path));
  for (const record of doc.records || []) {
    for (const dist of record.distributions || []) byKey.set(dist.key, { record, dist });
  }
}

const allowSet = new Set(allowlist.map((o) => String(o).toLowerCase()));
const expected = new Map();
let assetsWithUrl = 0;
let assetsWithoutUrl = 0;

for (const c of candidates) {
  const assetKey = c?.scope?.assetKey;
  const hit = byKey.get(assetKey);
  if (!hit) { fail(`candidate asset key not found in index: ${assetKey}`); continue; }
  const raw = (hit.dist.url && hit.dist.url.trim()) || (hit.dist.accessUrl && hit.dist.accessUrl.trim()) || '';
  if (!raw) { assetsWithoutUrl += 1; continue; }
  assetsWithUrl += 1;
  let url;
  try { url = new URL(raw); } catch { fail(`invalid URL for ${assetKey}: ${raw}`); continue; }
  if (url.protocol !== 'https:') fail(`non-HTTPS URL for ${assetKey}: ${raw}`);
  const origin = `https://${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ''}`;
  let entry = expected.get(origin);
  if (!entry) {
    entry = { assetCount: 0, datasets: new Set(), sources: new Set(), titles: new Set(), publishers: new Set() };
    expected.set(origin, entry);
  }
  entry.assetCount += 1;
  entry.datasets.add(hit.record.key);
  if (hit.record.source) entry.sources.add(hit.record.source);
  if (hit.record.title) entry.titles.add(hit.record.title);
  const pub = typeof hit.record.publisher === 'string' ? hit.record.publisher : hit.record.publisher?.name;
  if (pub) entry.publishers.add(pub);
}

const expectedRemaining = [...expected.entries()].filter(([origin]) => !allowSet.has(origin));
const expectedAllowlisted = [...expected.entries()].filter(([origin]) => allowSet.has(origin));

if (candidates.length !== 175) fail(`expected 175 candidate assets, found ${candidates.length}`);
if (assetsWithoutUrl !== 1) fail(`expected 1 URL-less candidate asset, found ${assetsWithoutUrl}`);
if (assetsWithUrl !== 174) fail(`expected 174 URL-bearing candidate assets, found ${assetsWithUrl}`);
if (expected.size !== 38) fail(`expected 38 total origins, found ${expected.size}`);
if (expectedAllowlisted.length !== 4) fail(`expected 4 already-allowlisted origins, found ${expectedAllowlisted.length}`);
if (expectedRemaining.length !== 34) fail(`expected 34 remaining origins, found ${expectedRemaining.length}`);

const records = Array.isArray(proposal.records) ? proposal.records : [];
if (!Array.isArray(proposal.records)) fail('proposal.records must be an array');
if (records.length !== expectedRemaining.length) fail(`proposal has ${records.length} records; expected ${expectedRemaining.length}`);

const statuses = new Set(['propose-approve', 'needs-review', 'reject']);
const seen = new Set();
const counts = { 'propose-approve': { origins: 0, assets: 0 }, 'needs-review': { origins: 0, assets: 0 }, reject: { origins: 0, assets: 0 } };

records.forEach((r, i) => {
  const label = r?.origin || `records[${i}]`;
  for (const key of ['origin', 'host', 'recommendation', 'recommendationRationale', 'correspondence', 'reviewer', 'reviewedAt']) {
    if (typeof r?.[key] !== 'string' || !r[key].trim()) fail(`${label}: ${key} must be a non-empty string`);
  }
  if (!statuses.has(r?.recommendation)) fail(`${label}: invalid recommendation ${JSON.stringify(r?.recommendation)}`);
  if (seen.has(r?.origin)) fail(`${label}: duplicate origin`);
  seen.add(r?.origin);
  if (!Number.isInteger(r?.assetCount) || r.assetCount <= 0) fail(`${label}: assetCount must be a positive integer`);
  if (!Number.isInteger(r?.datasetCount) || r.datasetCount <= 0) fail(`${label}: datasetCount must be a positive integer`);
  if (!Array.isArray(r?.sources) || r.sources.length === 0 || !r.sources.every((s) => typeof s === 'string' && s.trim())) fail(`${label}: sources must be a non-empty string array`);
  if (!Array.isArray(r?.sampleTitles) || r.sampleTitles.length === 0 || !r.sampleTitles.every((s) => typeof s === 'string' && s.trim())) fail(`${label}: sampleTitles must be a non-empty string array`);
  if (!Array.isArray(r?.risks) || r.risks.length === 0 || !r.risks.every((s) => typeof s === 'string' && s.trim())) fail(`${label}: risks must be a non-empty string array`);
  if (!Array.isArray(r?.evidence) || r.evidence.length === 0) fail(`${label}: evidence must be non-empty`);
  if (!r?.hostIdentity || typeof r.hostIdentity.evidence !== 'string' || !r.hostIdentity.evidence.trim()) fail(`${label}: hostIdentity.evidence must be non-empty`);
  if (!r?.hostIdentity?.dns || !Array.isArray(r.hostIdentity.dns.addresses) || typeof r.hostIdentity.dns.allPublic !== 'boolean') fail(`${label}: hostIdentity.dns missing`);
  if (!r?.hostIdentity?.tls || typeof r.hostIdentity.tls.valid !== 'boolean' || typeof r.hostIdentity.tls.sanMatchesHost !== 'boolean') fail(`${label}: hostIdentity.tls missing`);
  if (!r?.http?.homepage || !r?.http?.robots || !r?.http?.sampleAsset) fail(`${label}: http results incomplete`);
  if (allowSet.has(r?.origin)) fail(`${label}: proposed origin is already in data/publisher-origins.json`);
  if (r?.requiresHumanApproval !== true) fail(`${label}: requiresHumanApproval must be true`);
  if (statuses.has(r?.recommendation)) {
    counts[r.recommendation].origins += 1;
    counts[r.recommendation].assets += r.assetCount || 0;
  }
});

const expectedByOrigin = new Map(expectedRemaining);
for (const r of records) {
  const e = expectedByOrigin.get(r.origin);
  if (!e) { fail(`unexpected origin in proposal: ${r.origin}`); continue; }
  if (r.host !== new URL(r.origin).hostname) fail(`${r.origin}: host does not match origin`);
  if (r.assetCount !== e.assetCount) fail(`${r.origin}: assetCount ${r.assetCount} != expected ${e.assetCount}`);
  if (r.datasetCount !== e.datasets.size) fail(`${r.origin}: datasetCount ${r.datasetCount} != expected ${e.datasets.size}`);
  const expSources = [...e.sources].sort();
  if (JSON.stringify(r.sources) !== JSON.stringify(expSources)) fail(`${r.origin}: sources mismatch`);
  const expTitles = [...e.titles].sort().slice(0, 5);
  if (JSON.stringify(r.sampleTitles) !== JSON.stringify(expTitles)) fail(`${r.origin}: sampleTitles mismatch`);
  const expPublishers = [...e.publishers].filter(Boolean).sort();
  if (JSON.stringify(r.publishers) !== JSON.stringify(expPublishers)) fail(`${r.origin}: publishers mismatch`);
}

// Verify sort order: assetCount desc, then origin asc.
for (let i = 1; i < records.length; i += 1) {
  const a = records[i - 1];
  const b = records[i];
  const ok = a.assetCount > b.assetCount || (a.assetCount === b.assetCount && a.origin.localeCompare(b.origin) < 0);
  if (!ok) fail(`records not sorted by assetCount desc then origin asc at index ${i}: ${a.origin} before ${b.origin}`);
}

// Summary reconciliation.
const s = proposal.summary || {};
if (s.confirmedOpenAssets !== 175) fail(`summary.confirmedOpenAssets ${s.confirmedOpenAssets} != 175`);
if (s.assetsWithHttpsUrl !== 174) fail(`summary.assetsWithHttpsUrl ${s.assetsWithHttpsUrl} != 174`);
if (s.assetsWithoutUrl !== 1) fail(`summary.assetsWithoutUrl ${s.assetsWithoutUrl} != 1`);
if (s.totalOrigins !== 38) fail(`summary.totalOrigins ${s.totalOrigins} != 38`);
if (s.alreadyAllowlistedOrigins !== 4) fail(`summary.alreadyAllowlistedOrigins ${s.alreadyAllowlistedOrigins} != 4`);
if (s.remainingOrigins !== 34) fail(`summary.remainingOrigins ${s.remainingOrigins} != 34`);
if (s.remainingAssets !== 163) fail(`summary.remainingAssets ${s.remainingAssets} != 163`);
if (s.proposedApproveOrigins !== counts['propose-approve'].origins) fail(`summary.proposedApproveOrigins mismatch (${s.proposedApproveOrigins} vs ${counts['propose-approve'].origins})`);
if (s.needsReviewOrigins !== counts['needs-review'].origins) fail(`summary.needsReviewOrigins mismatch (${s.needsReviewOrigins} vs ${counts['needs-review'].origins})`);
if (s.rejectOrigins !== counts.reject.origins) fail(`summary.rejectOrigins mismatch (${s.rejectOrigins} vs ${counts.reject.origins})`);
if (s.proposedApprove?.assets !== counts['propose-approve'].assets) fail('summary.proposedApprove.assets mismatch');
if (s.needsReview?.assets !== counts['needs-review'].assets) fail('summary.needsReview.assets mismatch');
if (s.reject?.assets !== counts.reject.assets) fail('summary.reject.assets mismatch');
if (counts['propose-approve'].origins + counts['needs-review'].origins + counts.reject.origins !== records.length) fail('recommendation origins do not sum to records');
if (counts['propose-approve'].assets + counts['needs-review'].assets + counts.reject.assets !== 163) fail('recommendation assets do not sum to 163');

if (errors.length) {
  console.error(`proposed-additions validation FAILED (${errors.length} error(s)):`);
  for (const e of errors) console.error(`- ${e}`);
  process.exit(1);
}

console.log('proposed-additions validation passed.');
console.log(`Origins: 38 total = 4 already allowlisted + 34 reviewed (${records.length} records, sorted by assetCount desc).`);
console.log(`Assets: 175 confirmed-open = 1 no-URL + 11 already allowlisted + 163 reviewed.`);
console.log(`Recommendations: propose-approve ${counts['propose-approve'].origins} origins/${counts['propose-approve'].assets} assets; needs-review ${counts['needs-review'].origins}/${counts['needs-review'].assets}; reject ${counts.reject.origins}/${counts.reject.assets}.`);
