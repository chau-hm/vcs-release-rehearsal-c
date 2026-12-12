import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'chau-hm/vcs-release-rehearsal-c';
const ID = /^[1-9][0-9]{0,15}$/;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX = 128 * 1024 * 1024;
const fail = (message) => { throw Error(message); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Only an exact-ID 404 may be an artifact visibility delay. All other errors,
// metadata mismatches and payload failures are terminal.
function ghApi(path) {
  const result = spawnSync('gh', ['api', `repos/${REPO}/${path}`], { maxBuffer: MAX, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0 || result.error) {
    const stderr = result.stderr?.toString() ?? '';
    if (/\(HTTP 404\)/.test(stderr)) return null;
    fail('artifact-api-request-failed');
  }
  return result.stdout;
}

export async function retrieve({ artifactId, runId, attempt, source, uploadDigest, destination }, { api = ghApi, delay = sleep, expectedBranch = 'main', extract = (archive, target) => execFileSync('python3', ['scripts/extract-pages-artifact.py', archive, target]) } = {}) {
  if (![artifactId, runId, attempt].every((value) => typeof value === 'string' && ID.test(value)) || !SHA.test(source ?? '') || !DIGEST.test(uploadDigest ?? '') || !destination) fail('artifact-request-invalid');
  let metadata;
  for (let i = 0; i < 4; i++) {
    const bytes = await api(`actions/artifacts/${artifactId}`);
    if (bytes !== null) {
      try { metadata = JSON.parse(bytes.toString()); } catch { fail('artifact-metadata-invalid'); }
      break;
    }
    if (i === 3) fail('artifact-metadata-unavailable');
    console.log(`Artifact ${artifactId} metadata not yet available; retry ${i + 1}/3`);
    await delay([2000, 5000, 10000][i]);
  }
  const run = metadata?.workflow_run;
  if (!Number.isSafeInteger(metadata.id) || !Number.isSafeInteger(run?.id) || String(metadata.id) !== artifactId || metadata.name !== `pages-candidate-${runId}-${attempt}` || metadata.expired !== false || metadata.digest !== `sha256:${uploadDigest}` || !Number.isSafeInteger(metadata.size_in_bytes) || metadata.size_in_bytes < 1 || metadata.size_in_bytes > MAX || String(run?.id) !== runId || run.head_sha !== source || run.head_branch !== expectedBranch || run.repository_id !== 1493477695 || run.head_repository_id !== 1493477695 || !Number.isFinite(Date.parse(metadata.created_at)) || !Number.isFinite(Date.parse(metadata.expires_at)) || Date.parse(metadata.expires_at) <= Date.now()) fail('artifact-metadata-mismatch');
  let archive;
  for (let i = 0; i < 4; i++) {
    archive = await api(`actions/artifacts/${artifactId}/zip`);
    if (archive !== null) break;
    if (i === 3) fail('artifact-download-unavailable');
    console.log(`Artifact ${artifactId} download not yet available; retry ${i + 1}/3`);
    await delay([2000, 5000, 10000][i]);
  }
  if (!Buffer.isBuffer(archive) || archive.length !== metadata.size_in_bytes || createHash('sha256').update(archive).digest('hex') !== uploadDigest) fail('artifact-transport-mismatch');
  const staging = mkdtempSync(join(tmpdir(), 'vcs-ci-artifact-'));
  try {
    const zip = join(staging, 'candidate.zip');
    writeFileSync(zip, archive, { mode: 0o600 });
    await extract(zip, destination);
  } finally { rmSync(staging, { recursive: true, force: true }); }
  console.log(`Retrieved exact candidate (ID: ${artifactId}, SHA-256: ${uploadDigest})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.env.GITHUB_REPOSITORY !== REPO || !process.env.GH_TOKEN) fail('artifact-context-invalid');
    await retrieve({ artifactId: process.env.ARTIFACT_ID, runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, source: process.env.GITHUB_SHA, uploadDigest: process.env.ARTIFACT_DIGEST, destination: process.env.ARTIFACT_DESTINATION });
  } catch (error) { console.error(`ARTIFACT_RETRIEVAL_FAILED: ${error.message}`); process.exitCode = 1; }
}
