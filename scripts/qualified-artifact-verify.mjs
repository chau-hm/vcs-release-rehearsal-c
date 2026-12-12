import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPinned } from './pages-artifact.mjs';
import { checkArchive } from './release-artifact-transport.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'chau-hm/vcs-release-rehearsal-c';
const workflow = '.github/workflows/qualified-artifact.yml';
const singleWorkflow = '.github/workflows/release-single.yml';
const onMain = (source, path) => git('rev-list', '--first-parent', 'refs/remotes/origin/main').split('\n').includes(source) && Boolean(git('rev-parse', `${source}:${path}`));
const id = (v) => typeof v === 'number' ? Number.isSafeInteger(v) && v > 0 : typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v);
const sha = (v) => /^[a-f0-9]{40}$/.test(v ?? '');
const digest = (data) => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const gh = (...args) => execFileSync('gh', args, { maxBuffer: 128 * 1024 * 1024 });
const readApi = (path) => JSON.parse(gh('api', `repos/${repo}/${path}`).toString('utf8'));

// A cancelled parent does not certify whether its writer finished. Require
// positive ordering evidence in addition to the successful job and step checks.
export function assertCancelledWriter(inventory, writer, name) {
  const admission = inventory.jobs.find(job => job.name === 'admit');
  const step = writer.steps.find(item => item.name === name);
  const times = [admission.completed_at, writer.started_at, step.completed_at, writer.completed_at];
  if (times.some((time, i) => typeof time !== 'string' || !Number.isFinite(Date.parse(time)) ||
      (i && Date.parse(time) < Date.parse(times[i - 1])))) throw new Error('cancelled-writer-completion-unverified');
}

export function verifyIssuerEvidence({ runId, attempt }, { api = readApi, canonicalIssuer = onMain, singleRun } = {}) {
  if (![runId, attempt].every(id)) throw new Error('qualified-verifier-invalid-identifiers');
  const run = api(`actions/runs/${runId}/attempts/${attempt}`);
  if (String(run.id) !== String(runId) || String(run.run_attempt) !== String(attempt) || run.event !== 'workflow_dispatch' ||
      run.head_branch !== 'main' || !sha(run.head_sha) || [run.repository, run.head_repository].some(repository => repository?.full_name !== repo || repository.id !== 1493477695 || repository.owner?.id !== 26915666)) throw new Error('qualified-verifier-untrusted-run');
  const single = run.path === singleWorkflow;
  if (single) {
    if (!id(singleRun?.runId) || !sha(singleRun.source) || String(attempt) !== '1') throw new Error('qualified-verifier-single-context');
    // The issuer is a predecessor job. A later deployment failure does not
    // invalidate a completed qualification, but another live run cannot issue here.
    const current = String(runId) === String(singleRun.runId);
    const allowed = current
      ? run.head_sha === singleRun.source && run.status === 'in_progress' && run.conclusion === null
      : run.status === 'completed' && ['success', 'failure', 'cancelled'].includes(run.conclusion);
    if (!allowed) throw new Error('qualified-verifier-single-run');
  } else if (run.path !== workflow || run.status !== 'completed' || run.conclusion !== 'success') throw new Error('qualified-verifier-untrusted-run');
  if (run.workflow_id !== (single ? 450692227 : 450692225)) throw new Error('qualified-verifier-workflow-identity');
  const issuerWorkflow = api(`actions/workflows/${run.workflow_id}`);
  if (String(issuerWorkflow.id) !== String(run.workflow_id) || issuerWorkflow.path !== run.path || !canonicalIssuer(run.head_sha, run.path)) throw new Error('qualified-verifier-untrusted-issuer');
  const inventory = api(`actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  if (!Array.isArray(inventory.jobs) || inventory.total_count !== inventory.jobs.length || inventory.jobs.some((j) => !id(j?.id) || String(j.run_id) !== String(runId) || String(j.run_attempt) !== String(attempt) || j.head_sha !== run.head_sha) || new Set(inventory.jobs.map((j) => String(j.id))).size !== inventory.jobs.length) throw new Error('qualified-verifier-job-inventory');
  if (single) {
    const admit = inventory.jobs.find((j) => j.name === 'admit');
    if (new Set(inventory.jobs.map((j) => j.name)).size !== inventory.jobs.length ||
        admit?.status !== 'completed' || admit.conclusion !== 'success') throw new Error('qualified-verifier-single-admission');
  }
  const jobs = inventory.jobs.filter((j) => j.name === 'qualify');
  if (jobs.length !== 1 || jobs[0].status !== 'completed' || jobs[0].conclusion !== 'success' || !Array.isArray(jobs[0].steps)) throw new Error('qualified-verifier-job');
  const numbers = jobs[0].steps.map((step) => step.number);
  if (numbers.some((number) => !Number.isSafeInteger(number) || number < 1) || new Set(numbers).size !== numbers.length) throw new Error('qualified-verifier-step-inventory');
  for (const name of ['Require canonical manual invocation', 'Validate and normalize origin', 'Qualify exact candidate', 'Retain qualified candidate and evidence', 'Clean qualification staging']) {
    const steps = jobs[0].steps.filter((s) => s.name === name);
    if (steps.length !== 1 || steps[0].status !== 'completed' || steps[0].conclusion !== 'success') throw new Error(`qualified-verifier-step:${name}`);
  }
  if (run.conclusion === 'cancelled') assertCancelledWriter(inventory, jobs[0], 'Retain qualified candidate and evidence');
  return run;
}

export function verifyQualifiedArtifact({ runId, attempt, artifactId }, { api = readApi,
  download = (artifact) => gh('api', `repos/${repo}/actions/artifacts/${artifact}/zip`),
  canonicalIssuer = onMain, singleRun,
  sourceTree = (source) => git('rev-parse', `${source}^{tree}`),
  invalidations, tempRoot = tmpdir(), inspectionOnly = false } = {}) {
  if (![runId, attempt, artifactId].every(id)) throw new Error('qualified-verifier-invalid-identifiers');
  const run = verifyIssuerEvidence({ runId, attempt }, { api, canonicalIssuer, singleRun });
  const artifact = api(`actions/artifacts/${artifactId}`);
  // Separate names keep these archives outside the legacy discovery path.
  const single = run.path === singleWorkflow;
  const expectedName = `${single ? 'single-' : ''}qualified-pages-${runId}-${attempt}`;
  if (String(artifact.id) !== String(artifactId) || artifact.name !== expectedName || artifact.expired !== false || !Number.isFinite(Date.parse(artifact.expires_at)) || Date.parse(artifact.expires_at) <= Date.now() || String(artifact.workflow_run?.id) !== String(runId) || artifact.workflow_run?.head_sha !== run.head_sha || artifact.workflow_run?.head_branch !== 'main' || artifact.workflow_run?.repository_id !== 1493477695 || artifact.workflow_run?.head_repository_id !== 1493477695 || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '') || !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 || artifact.size_in_bytes > 128 * 1024 * 1024) throw new Error('qualified-verifier-artifact-unavailable-or-untrusted');
  const bytes = download(artifactId);
  checkArchive(artifact, bytes);
  const temp = mkdtempSync(join(tempRoot, 'vcs-qualified-verification-'));
  try {
    const zip = join(temp, 'issuer.zip'), contents = join(temp, 'issuer');
    writeFileSync(zip, bytes, { flag: 'wx', mode: 0o600 });
    execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), zip, contents]);
    if (JSON.stringify(readdirSync(contents).sort()) !== JSON.stringify(['browser-evidence.json', 'candidate', 'qualification.json', 'qualified.json'])) throw new Error('qualified-verifier-unexpected-entries');
    const qualificationBytes = readFileSync(join(contents, 'qualification.json'));
    const recordBytes = readFileSync(join(contents, 'qualified.json'));
    const record = JSON.parse(recordBytes), qualification = JSON.parse(qualificationBytes);
    const browserBytes = readFileSync(join(contents, 'browser-evidence.json'));
    const browserDetails = JSON.parse(browserBytes);
    const policyPaths = ['scripts/fixture-history.mjs', 'scripts/fixture-browser.mjs', '.github/workflows/pages.yml'];
    if (!id(record.candidate?.id) || !/^sha256:[a-f0-9]{64}$/.test(record.candidate?.transportDigest ?? '') || !Number.isSafeInteger(record.candidate?.transportSize) || record.candidate.transportSize < 1 || !id(record.ci?.runId) || !id(record.ci?.attempt) || !id(record.producer?.runId) || !id(record.producer?.attempt) || !record.sourcePolicy || Object.keys(record.sourcePolicy).length !== policyPaths.length || policyPaths.some((path) => !sha(record.sourcePolicy[path]) || git('rev-parse', `${record.source}:${path}`) !== record.sourcePolicy[path]) || !Number.isFinite(Date.parse(record.qualifiedAt))) throw new Error('qualified-verifier-record-schema');
    if (JSON.stringify(record.ci) !== JSON.stringify(qualification.candidate?.ci) || JSON.stringify(record.producer) !== JSON.stringify(qualification.candidate?.producer)) throw new Error('qualified-verifier-provenance-mismatch');
    if (record.schemaVersion !== 1 || record.status !== 'ARTIFACT_QUALIFIED' || record.repository !== repo || !sha(record.source) || !sha(record.tree) || record.issuer?.workflow !== run.path || record.issuer.source !== run.head_sha || String(record.issuer.runId) !== String(runId) || String(record.issuer.attempt) !== String(attempt) || record.deploymentAuthorization !== 'NOT_GRANTED' || record.deployment !== 'NOT_DEPLOYED' || record.historicalEvidenceSha256 !== digest(qualificationBytes) || record.historicalDecision !== 'QUALIFIED' || qualification.status !== 'RELEASE_HISTORICALLY_QUALIFIED' || qualification.historicalDecision !== record.historicalDecision || qualification.candidate?.source !== record.source || qualification.candidate?.tree !== record.tree || JSON.stringify(qualification.candidate?.identity) !== JSON.stringify(record.identity) || JSON.stringify(qualification.candidate?.artifact) !== JSON.stringify(record.candidate) || record.browserEvidence?.source !== record.source || record.browserEvidence?.tree !== record.tree || record.browserEvidence?.status !== 'SYNTHETIC_FIXTURE_BROWSER_VERIFIED') throw new Error('qualified-verifier-record-invalid');
    if (single && (record.source !== run.head_sha || record.ci.runId !== record.producer.runId ||
        record.ci.attempt !== record.producer.attempt)) throw new Error('qualified-verifier-single-selection');
    if (sourceTree(record.source) !== record.tree) throw new Error('qualified-verifier-source-tree-mismatch');
    const evidence = qualification.qualification;
    if (evidence?.source !== record.source || evidence.tree !== record.tree || evidence.history?.source !== record.source ||
        evidence.history?.tree !== record.tree || evidence.history?.status !== 'SYNTHETIC_FIXTURE_HISTORY_VERIFIED' ||
        !Array.isArray(evidence.history.history) || !evidence.history.history.length ||
        !['SEED', 'A', 'B'].includes(evidence.history.marker) || browserDetails.marker !== evidence.history.marker ||
        browserDetails.marker !== record.browserEvidence.marker || browserDetails.status !== record.browserEvidence.status ||
        record.browserEvidence.detailsSha256 !== digest(browserBytes) || browserDetails.source !== record.source ||
        browserDetails.contentDigest !== record.identity.contentDigest || record.browserEvidence.contentDigest !== browserDetails.contentDigest ||
        !Array.isArray(browserDetails.css) || !browserDetails.css.length || JSON.stringify(browserDetails) !== JSON.stringify(evidence.browser))
      throw Error('qualified-verifier-fixture-evidence-invalid');
    if (!invalidations || invalidations.schemaVersion !== 1 || !Array.isArray(invalidations.invalidations) || invalidations.invalidations.some((entry) => !/^[a-f0-9]{64}$/.test(entry?.recordSha256 ?? '') || typeof entry.reason !== 'string' || !entry.reason.trim())) throw new Error('qualified-verifier-invalidation-policy-unavailable');
    const recordSha256 = digest(recordBytes);
    const invalidation = invalidations.invalidations.find((entry) => entry.recordSha256 === recordSha256);
    const identity = { source: record.source, tree: record.tree, artifactId: String(artifactId), issuerRun: String(runId), issuerAttempt: Number(attempt), recordSha256, contentDigest: record.identity.contentDigest, historicalDecision: record.historicalDecision, deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' };
    if (invalidation) {
      if (inspectionOnly) return { ...identity, status: 'QUALIFIED_ARTIFACT_REVOKED', reason: invalidation.reason };
      throw new Error('qualified-verifier-record-invalidated');
    }
    if (inspectionOnly) return { ...identity, status: 'QUALIFIED_ARTIFACT_DISCOVERED' };
    verifyPinned(join(contents, 'candidate'), record.identity, { sourceCommit: record.source, sourceTree: record.tree }, true);
    return { ...identity, status: 'QUALIFIED_ARTIFACT_VERIFIED',
      ...(singleRun ? { ci: record.ci, candidate: record.candidate, identity: record.identity } : {}) };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.cwd() !== root) throw new Error('qualified-verifier-repository-root-required');
    if (!['https://github.com/chau-hm/vcs-release-rehearsal-c.git', 'git@github.com:chau-hm/vcs-release-rehearsal-c.git'].includes(git('remote', 'get-url', 'origin'))) throw new Error('qualified-verifier-remote-mismatch');
    const remote = git('ls-remote', '--heads', 'origin', 'refs/heads/main').split(/\s+/);
    const main = git('rev-parse', 'refs/remotes/origin/main');
    if (remote[0] !== main || remote[1] !== 'refs/heads/main' || git('rev-parse', 'HEAD') !== main || git('status', '--porcelain')) throw new Error('qualified-verifier-canonical-checkout-required');
    const invalidations = JSON.parse(readFileSync(join(root, 'scripts/qualified-artifact-invalidations.json'), 'utf8'));
    const args = process.argv.slice(2);
    if (args.length !== 3 || !args.every(id)) throw Error('qualified-verifier-exact-selection-required');
    console.log(JSON.stringify(verifyQualifiedArtifact({ runId: args[0], attempt: args[1], artifactId: args[2] }, { invalidations }), null, 2));
  } catch (error) { console.error(`QUALIFIED_VERIFICATION_FAILED: ${error.message}`); process.exitCode = 1; }
}
