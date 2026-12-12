import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyQualifiedArtifact } from './qualified-artifact-verify.mjs';
import { verifyPinned } from './pages-artifact.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'chau-hm/vcs-release-rehearsal-c';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const fail = (reason) => { throw new Error(reason); };
const digest = (value) => /^[a-f0-9]{64}$/.test(value ?? '');

// Content verification only. The caller must first authenticate the descriptor
// using trusted repository release/retention provenance. A digest in a caller's
// own descriptor is not qualification or authorization.
export function inspectRetainedArchive(bytes, descriptor, invalidations, tempRoot) {
  const content = authenticateRetainedArchive(bytes, descriptor, invalidations, tempRoot);
  if (content.qualificationRevoked) fail('retained-record-invalidated');
  return { ...content, status: 'RETAINED_CONTENT_VERIFIED' };
}

export function authenticateRetainedArchive(bytes, descriptor, invalidations, tempRoot = tmpdir()) {
  if (!Buffer.isBuffer(bytes) || !descriptor || descriptor.schemaVersion !== 1 || descriptor.repository !== repo ||
      !Number.isSafeInteger(descriptor.archiveSize) || descriptor.archiveSize !== bytes.length || bytes.length > 128 * 1024 * 1024 ||
      !digest(descriptor.archiveSha256) || sha256(bytes) !== descriptor.archiveSha256 || !digest(descriptor.recordSha256)) fail('retained-archive-identity-mismatch');
  if (invalidations?.schemaVersion !== 1 || !Array.isArray(invalidations.invalidations) || invalidations.invalidations.some((entry) => !digest(entry?.recordSha256) || typeof entry.reason !== 'string' || !entry.reason.trim())) fail('retained-invalidation-policy-invalid');
  const qualificationRevoked = invalidations.invalidations.some((entry) => entry.recordSha256 === descriptor.recordSha256);
  const stage = mkdtempSync(join(tempRoot, 'vcs-retained-check-'));
  try {
    const zip = join(stage, 'qualified.zip'), unpacked = join(stage, 'contents');
    writeFileSync(zip, bytes, { flag: 'wx', mode: 0o600 });
    execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), zip, unpacked], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (JSON.stringify(readdirSync(unpacked).sort()) !== JSON.stringify(['browser-evidence.json', 'candidate', 'qualification.json', 'qualified.json'])) fail('retained-archive-entries-invalid');
    const recordBytes = readFileSync(join(unpacked, 'qualified.json'));
    if (sha256(recordBytes) !== descriptor.recordSha256) fail('retained-record-mismatch');
    const record = JSON.parse(recordBytes.toString('utf8'));
    if (record.schemaVersion !== 1 || record.status !== 'ARTIFACT_QUALIFIED' || record.repository !== repo ||
        record.source !== descriptor.source || record.tree !== descriptor.tree ||
        String(record.issuer?.runId) !== String(descriptor.issuerRun) || String(record.issuer?.attempt) !== String(descriptor.issuerAttempt) ||
        record.identity?.contentDigest !== descriptor.contentDigest || record.deploymentAuthorization !== 'NOT_GRANTED' || record.deployment !== 'NOT_DEPLOYED') fail('retained-record-identity-mismatch');
    const identity = verifyPinned(join(unpacked, 'candidate'), record.identity, { sourceCommit: record.source, sourceTree: record.tree }, true);
    return { status: 'RETAINED_CONTENT_AUTHENTICATED', qualificationRevoked, source: record.source, tree: record.tree, recordSha256: descriptor.recordSha256, identity, candidate: record.candidate, ci: record.ci, producer: record.producer, deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

// Authenticate the original Actions issuer using the existing verifier before
// producing a representation suitable for retention. Capture exactly the bytes
// the verifier authenticated: do not redownload or reconstruct that archive.
export function prepareQualifiedArchive(selection, { invalidations, download, verify = verifyQualifiedArtifact } = {}) {
  if (typeof download !== 'function') fail('qualified-archive-downloader-required');
  let archive;
  const result = verify(selection, { invalidations, download: (id) => {
    if (archive) fail('qualified-archive-downloaded-more-than-once');
    archive = download(id);
    return archive;
  } });
  if (result?.status !== 'QUALIFIED_ARTIFACT_VERIFIED' || !Buffer.isBuffer(archive) || !digest(result.recordSha256)) fail('qualified-archive-not-verified');
  const descriptor = { schemaVersion: 1, repository: repo, source: result.source, tree: result.tree,
    issuerRun: String(selection.runId), issuerAttempt: String(selection.attempt), qualifiedArtifactId: String(selection.artifactId),
    recordSha256: result.recordSha256, contentDigest: result.contentDigest, archiveSha256: sha256(archive), archiveSize: archive.length };
  const content = inspectRetainedArchive(archive, descriptor, invalidations);
  if (content.identity.contentDigest !== result.contentDigest) fail('qualified-archive-content-mismatch');
  return { descriptor, archive, content };
}
