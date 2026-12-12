// R2-only operations. All authority comes from this checkout's reviewed enrollment.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readReleaseEvidence, readPagesLog, pagesOperation, verifyRetainedRelease } from './retained-release.mjs';
import { verifyQualificationPin, verifyReleasePin, verifyPublicationEnvironment, stagePath } from './retained-release-workflow.mjs';
import { assertCurrentWriter, assertPagesDestination, publicUrl, repository } from './rehearsal-writer-target.mjs';
import { inspectRetainedArchive } from './retained-qualified-archive.mjs';
import { verifyPublishedPages } from './verify-published-pages.mjs';

const paths = {
  issue: '.github/workflows/qualified-artifact.yml',
  retain: '.github/workflows/retained-release.yml',
  deploy: '.github/workflows/deploy-production.yml',
};
const env = process.env;
const api = path => JSON.parse(readReleaseEvidence(path));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value);
const valid = (condition, message) => { if (!condition) throw Error(message); };
const out = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
const policy = () => JSON.parse(readFileSync('scripts/qualified-artifact-invalidations.json'));
const history = () => api('deployments?environment=github-pages&per_page=100');

export function emptyHistory(deployments) {
  valid(Array.isArray(deployments) && deployments.length === 0, 'seed-predecessor-exists-or-unresolved');
}

export function checkCandidatePin(candidate) {
  valid(candidate && Object.keys(candidate).sort().join(',') === 'artifact,attempt,run,source,transportDigest,tree' &&
    /^[a-f0-9]{40}$/.test(candidate.source) && /^[a-f0-9]{40}$/.test(candidate.tree) &&
    id(candidate.run) && candidate.attempt === '1' && id(candidate.artifact) &&
    /^sha256:[a-f0-9]{64}$/.test(candidate.transportDigest), 'seed-candidate-unenrolled');
}

export function currentSeedJob(deployments, inventory, read, pin, runId, source) {
  valid(Array.isArray(deployments) && deployments.length === 1 && deployments[0]?.environment === 'github-pages' &&
    deployments[0].sha === source && id(String(deployments[0].id)), 'seed-unexpected-history');
  valid(Array.isArray(inventory?.jobs) && inventory.total_count === inventory.jobs.length, 'seed-job-inventory-unresolved');
  const found = inventory.jobs.filter(job => job.name === `Publish ${pin.tag} / ${pin.contentDigest}`);
  const job = found[0];
  valid(found.length === 1 && job.status === 'in_progress' && job.run_attempt === 1 && job.head_sha === source &&
    String(job.run_id) === runId && id(String(job.id)), 'seed-job-unresolved');
  const statuses = read(`deployments/${deployments[0].id}/statuses?per_page=100`);
  const expected = `https://github.com/${repository}/actions/runs/${runId}/job/${job.id}`;
  valid(Array.isArray(statuses) && statuses.length > 0 && statuses.length < 100 && statuses[0].state === 'in_progress' &&
    statuses[0].log_url === expected && statuses.every(s => ['queued', 'pending', 'waiting', 'in_progress'].includes(s.state)),
    'seed-environment-deployment-unresolved');
  return job;
}

function originalSeed(candidate, content) {
  valid(content.candidate.id === candidate.artifact && content.candidate.transportDigest === candidate.transportDigest &&
    content.ci.runId === candidate.run && String(content.ci.attempt) === candidate.attempt &&
    content.producer.runId === candidate.run && String(content.producer.attempt) === candidate.attempt,
    'seed-original-candidate-mismatch');
}

async function run(mode) {
  const route = mode === 'issue' ? 'issue' : ['retain', 'publish-retained'].includes(mode) ? 'retain' : 'deploy';
  assertCurrentWriter(paths[route], api);
  const { candidate, qualification, release } = JSON.parse(readFileSync('rehearsal/seed-pins.json'));
  checkCandidatePin(candidate);
  valid(git('rev-list', '--first-parent', 'refs/remotes/origin/main').split('\n').includes(candidate.source) &&
    git('rev-parse', candidate.source + '^{tree}').trim() === candidate.tree &&
    git('show', candidate.source + ':fixture/marker.txt') === 'SEED\n', 'seed-source-untrusted');
  if (mode === 'issue') {
    const [source, ciRun, ciAttempt, producerRun, producerAttempt, artifact] =
      [env.SOURCE_SHA, env.CI_RUN, env.CI_ATTEMPT, env.PRODUCER_RUN, env.PRODUCER_ATTEMPT, env.ARTIFACT_ID];
    valid(source === candidate.source && ciRun === candidate.run && producerRun === candidate.run &&
      ciAttempt === candidate.attempt && producerAttempt === candidate.attempt && artifact === candidate.artifact, 'seed-candidate-mismatch');
    const metadata = api(`actions/artifacts/${artifact}`);
    valid(String(metadata.id) === artifact && metadata.digest === candidate.transportDigest && metadata.expired === false &&
      String(metadata.workflow_run?.id) === ciRun && metadata.workflow_run?.head_sha === source &&
      metadata.workflow_run?.repository_id === 1493477695 && metadata.workflow_run?.head_repository_id === 1493477695,
      'seed-candidate-transport-mismatch');
    return;
  }
  valid(qualification?.source === candidate.source && qualification.tree === candidate.tree && qualification.issuerAttempt === '1',
    'seed-qualification-unenrolled');
  if (route === 'retain') {
    valid(env.SOURCE_SHA === candidate.source && isDeepStrictEqual(JSON.parse(env.QUALIFICATION_PIN), qualification),
      'seed-qualification-mismatch');
    if (mode === 'publish-retained') {
      const stage = stagePath(env.RETENTION_STAGE);
      const descriptor = JSON.parse(readFileSync(join(stage, 'release.json')));
      verifyQualificationPin(qualification, descriptor);
      originalSeed(candidate, inspectRetainedArchive(readFileSync(join(stage, 'qualified-pages.zip')), descriptor, policy()));
    }
    return;
  }
  valid(release?.source === candidate.source && release.tree === candidate.tree &&
    release.recordSha256 === qualification.recordSha256 && release.archiveSha256 === qualification.archiveSha256 &&
    release.contentDigest === qualification.contentDigest && release.tag === 'vcs-' + candidate.source, 'seed-release-unenrolled');
  const retained = verifyRetainedRelease(release.tag, { invalidations: policy() });
  verifyReleasePin(release, retained);
  verifyQualificationPin(qualification, retained.descriptor);
  originalSeed(candidate, retained.content);
  assertPagesDestination(api('pages'));
  if (mode === 'empty') {
    emptyHistory(history());
    out('pin', JSON.stringify(release));
    out('tag', release.tag);
    return;
  }
  valid(['protected', 'observe'].includes(mode), 'seed-mode-invalid');
  const job = currentSeedJob(history(), api(`actions/runs/${env.GITHUB_RUN_ID}/attempts/1/jobs?per_page=100`),
    api, release, env.GITHUB_RUN_ID, env.GITHUB_SHA);
  verifyPublicationEnvironment({ runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT });
  if (mode === 'observe') {
    valid(env.PAGE_URL === publicUrl, 'seed-deployed-url-mismatch');
    const deploy = job.steps.filter(step => step.name === 'Deploy approved Pages package');
    valid(deploy.length === 1 && deploy[0].conclusion === 'success' && Number.isSafeInteger(deploy[0].number), 'seed-deploy-step-unresolved');
    const operation = pagesOperation(readPagesLog(job.id, deploy[0].number), env.GITHUB_SHA);
    valid(api('pages/deployments/' + operation)?.status === 'succeed', 'seed-operation-unverified');
    const manifest = JSON.parse(readFileSync(join(stagePath(env.RETENTION_STAGE), 'contents/candidate/manifest.json')));
    console.log(JSON.stringify({ operation, public: await verifyPublishedPages(manifest) }));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await run(process.argv[2]); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
