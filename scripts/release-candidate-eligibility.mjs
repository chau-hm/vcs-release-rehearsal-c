import { REPO, verifyRun } from './release-run-identity.mjs';
export { REPO, verifyRun };
export const REPO_ID = 1493477695;
export const MAX_ARCHIVE = 128 * 1024 * 1024;

import { reviewedSourceProfile } from './rq1a-source-profile.mjs';
export const CI_STEPS = ['Checkout', 'Require successful fixture history and routing', 'Lint', 'Type-check', 'Unit and integration tests'];
export const PRODUCER_STEPS = ['Test artifact and workflow contracts', 'Build and identify candidate', 'Pin original identity outside the candidate', 'Test prebuilt candidate', 'Verify unchanged payload', 'Retain candidate and identity', 'Retrieve retained candidate into a fresh directory', 'Verify retained candidate'];
const fail = (message) => { throw new Error(message.startsWith('UNVERIFIED:') ? message : `INELIGIBLE:${message}`); };

export function validateJobInventory(response, run, attempt, source) {
  if (!Array.isArray(response?.jobs) || response.total_count !== response.jobs.length || response.jobs.some((job) => !job || typeof job !== 'object' || String(job.run_id) !== String(run) || job.run_attempt !== Number(attempt) || job.head_sha !== source)) throw new Error('UNVERIFIED:Incomplete or mismatched attempt job list');
  return response.jobs;
}

export function requireJob(jobs, name, steps) {
  const selected = jobs.filter((job) => job.name === name);
  if (selected.length !== 1) fail(`UNVERIFIED:Required job missing or ambiguous: ${name}`);
  if (selected[0].status !== 'completed' || !selected[0].conclusion || !Array.isArray(selected[0].steps)) fail(`UNVERIFIED:Required job incomplete: ${name}`);
  if (selected[0].conclusion !== 'success') fail(`Required job failed: ${name}`);
  for (const name of steps) {
    const matches = selected[0].steps.filter((step) => step.name === name);
    if (matches.length !== 1 || matches[0].status !== 'completed' || !matches[0].conclusion) fail(`UNVERIFIED:Required step missing, ambiguous or incomplete: ${name}`);
    if (matches[0].conclusion !== 'success') fail(`Required step failed: ${name}`);
  }
  return selected[0];
}

export function verifyArtifactMetadata(artifact, { artifactId, producerId, attempt, source, now = Date.now() }) {
  if (String(artifact.id) !== artifactId || artifact.name !== `pages-candidate-${producerId}-${attempt}` || artifact.expired !== false ||
      !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 || artifact.size_in_bytes > MAX_ARCHIVE ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '') || !Number.isFinite(Date.parse(artifact.created_at)) || !Number.isFinite(Date.parse(artifact.expires_at)) || Date.parse(artifact.expires_at) <= now ||
      String(artifact.workflow_run?.id) !== producerId || artifact.workflow_run?.head_sha !== source || artifact.workflow_run?.head_branch !== 'main' ||
      artifact.workflow_run?.repository_id !== REPO_ID || artifact.workflow_run?.head_repository_id !== REPO_ID) fail('Untrusted, missing, expired or mismatched artifact');
}

// Metadata-only decision; transport, logs and contents are verified later.
export function assessCandidateMetadata({ source, ciId, ciAttempt, producerId, producerAttempt, artifactId, blobs, ciRun, ciJobs, producerRun, producerJobs, artifact, now = Date.now() }) {
  try {
    if (![source, ciId, ciAttempt, producerId, producerAttempt, artifactId].every((v) => typeof v === 'string' && v.length) || !blobs || !ciRun || !Array.isArray(ciJobs) || !artifact) throw new Error('UNVERIFIED:missing metadata');
    if (!/^[a-f0-9]{40}$/.test(source) || ![ciId, ciAttempt, producerId, producerAttempt, artifactId].every((id) => /^[1-9][0-9]{0,15}$/.test(id))) throw new Error('UNVERIFIED:invalid metadata identifiers');
    reviewedSourceProfile(blobs);
    if (ciId !== producerId || ciAttempt !== producerAttempt) fail('fixture requires the single integrated producer');
    const policy = 'main-ci-integrated-v1';
    if (!artifact.workflow_run || artifact.workflow_run.id == null || !artifact.workflow_run.head_sha || !artifact.workflow_run.head_branch || artifact.workflow_run.repository_id == null || artifact.workflow_run.head_repository_id == null || artifact.id == null || !artifact.name || artifact.expired == null || !artifact.digest || artifact.size_in_bytes == null || !artifact.created_at || !artifact.expires_at) throw new Error('UNVERIFIED:incomplete artifact metadata');
    verifyArtifactMetadata(artifact, { artifactId, producerId, attempt: producerAttempt, source, now });
    if (ciRun.id == null || ciRun.run_attempt == null || !ciRun.path || ciRun.workflow_id == null || !ciRun.event || !ciRun.head_sha || !ciRun.head_branch || ciRun.status !== 'completed' || !ciRun.conclusion || !ciRun.repository?.full_name || !ciRun.head_repository?.full_name) throw new Error('UNVERIFIED:incomplete CI metadata');
    verifyRun(ciRun, { id: ciId, attempt: ciAttempt, source, path: '.github/workflows/pages.yml', event: 'push', workflowId: 450692224 });
    requireJob(ciJobs, 'feature-push-routing', ['Allow full CI for non-feature-push events']);
    requireJob(ciJobs, 'feature-push-validation-gate', ['Allow full CI unless exact PR validation covers this push']);
    const ciJob = requireJob(ciJobs, 'ci', [...CI_STEPS, ...PRODUCER_STEPS.slice(1)]);
    requireJob(ciJobs, 'historical-qualification / Historical evidence decision', ['Classify changes and run required historical qualification', 'Preserve machine-readable qualification result']);
    const producerJob = ciJob;
    return { state: 'ELIGIBLE_FOR_PREFLIGHT', policy, producerJob };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Missing/duplicate jobs and missing steps are ambiguous, not evidence of failure.
    const ineligible = reason.startsWith('INELIGIBLE:');
    return { state: ineligible ? 'INELIGIBLE' : 'UNVERIFIED', reason };
  }
}
