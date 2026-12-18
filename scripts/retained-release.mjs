import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticateRetainedArchive, inspectRetainedArchive } from './retained-qualified-archive.mjs';
import { trustedWriterRun, environmentId } from './rehearsal-writer-target.mjs';
import { assertCancelledWriter } from './qualified-artifact-verify.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'chau-hm/vcs-release-rehearsal-c';
const retentionWorkflow = '.github/workflows/retained-release.yml';
const singleWorkflow = '.github/workflows/release-single.yml';
const publicationWorkflows = new Set([retentionWorkflow, '.github/workflows/deploy-production.yml']);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const gh = (...args) => execFileSync('gh', args, { maxBuffer: 128 * 1024 * 1024 });
const repositoryEndpoint = (path) => `repos/${repo}${path ? `/${path}` : ''}`;
const api = (path) => JSON.parse(gh('api', repositoryEndpoint(path)).toString('utf8'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const id = (v) => typeof v === 'number' ? Number.isSafeInteger(v) && v > 0 : typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v);
const sha = (v) => /^[a-f0-9]{40}$/.test(v ?? '');
const fail = (reason) => { throw new Error(reason); };

// A standalone exact deployment audit has no live workflow and cannot admit one.
const completedOnly = Symbol('completed-single-run-audit');
const singleContext = (current) => current === completedOnly || id(current?.runId) && typeof current.source === 'string' && sha(current.source);
const publicationRun = (run, current) => publicationWorkflows.has(run.path) ||
  (run.path === singleWorkflow && singleContext(current) && String(run.run_attempt) === '1' && String(run.id) !== String(current.runId));

function retentionOutcome(run, current) {
  if (run.path !== singleWorkflow) return run.status === 'completed' && run.conclusion === 'success';
  // The same run is still staging or awaiting deployment. A different run must
  // be terminal, but downstream failure does not undo successful retention.
  if (String(run.id) === String(current.runId)) {
    return run.head_sha === current.source && run.status === 'in_progress' && run.conclusion === null;
  }
  return run.status === 'completed' && ['success', 'failure', 'cancelled'].includes(run.conclusion);
}

export function readReleaseEvidence(path, timeout = 30000, headers = []) {
  return execFileSync('gh', ['api', '--method', 'GET', ...headers, repositoryEndpoint(path)], {
    maxBuffer: 128 * 1024 * 1024, timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// GitHub CLI emits its HTTP status on stderr. Do not classify response bodies,
// JSON parse failures, validation exceptions or process failures as HTTP errors.
export function githubReadStatus(error) {
  if (error?.status !== 1 || error.signal || !error.stderr) return undefined;
  const line = String(error.stderr).trim().split('\n').at(-1);
  const match = /^gh: [^\r\n]+ \(HTTP ([1-5][0-9]{2})\)$/.exec(line);
  return match ? Number(match[1]) : undefined;
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
export const transientReleaseTransport = (status) => [502, 503, 504].includes(status);
export const CHILD_TRANSPORT_WAITS = [2000, 5000, 10000];
export const FRESH_PACKAGE_WAITS = [2000, 5000, 10000];
export const APPROVED_PACKAGE_WAITS = [1000, 3000, 6000];
// The incident was clear by a later observation roughly four minutes away.
// Sample frequently at first, then at most every 30s within a 4-minute cap.
export const RETENTION_CONSISTENCY_WAITS = [2000, 5000, 10000, 15000, 20000, 25000, 30000, 30000, 30000, 30000, 30000, 12000];

export function evidenceTimeout(deadline, now) {
  const remaining = deadline - now();
  if (remaining < 1) fail('release-evidence-deadline-exceeded');
  return Math.min(30000, Math.floor(remaining));
}

// A caller may return undefined only after classifying an otherwise valid snapshot as incomplete.
export async function observeReleaseRead(read, { label, waits, incomplete, retryHttp = () => false, pause = delay, now = Date.now, deadline, log = console.log }) {
  const started = now();
  let observations = 0, reason = 'not-observed', exhausted = 'deadline';
  while (now() < deadline) {
    observations++;
    try {
      const evidence = await read(evidenceTimeout(deadline, now));
      reason = evidence === undefined ? incomplete : 'observation-after-deadline';
      if (evidence !== undefined && now() < deadline) return evidence;
      if (evidence === undefined && !incomplete) fail('release-evidence-response-invalid');
    } catch (error) {
      const status = githubReadStatus(error);
      if (!retryHttp(status)) {
        if (error.code !== 'ETIMEDOUT' || now() < deadline) throw error;
        reason = 'request-deadline-exceeded';
        break;
      }
      reason = `http-${status}`;
    }
    if (now() >= deadline) break;
    if (observations > waits.length) { exhausted = 'attempts'; break; }
    const ms = waits[observations - 1];
    if (now() + ms >= deadline) break;
    log(`Release evidence retry ${observations}/${waits.length}: ${label} (${reason})`);
    await pause(ms);
  }
  fail(`release-evidence-unavailable:${label}:observations=${observations}:elapsed_ms=${now() - started}:final_reason=${reason}:exhausted=${exhausted}`);
}

// Shared by in-progress draft readback and completed retention verification.
// This authenticates content and tag binding, not workflow completion.
export function verifyReleaseContents(tag, release, options) {
  return readReleaseContents(tag, release, options, inspectRetainedArchive);
}

function readReleaseContents(tag, release, { readApi, download, invalidations, draft, singleRun, expectedId, expectedDescriptor, expectedArchive, expectedTagObject }, inspectArchive) {
  if (!id(release?.id) || (expectedId && String(release.id) !== String(expectedId)) || release.tag_name !== tag || release.draft !== draft || release.prerelease !== false || release.author?.login !== 'github-actions[bot]' || !Array.isArray(release.assets)) fail('retained-release-untrusted');
  const assets = release.assets;
  if (assets.length !== 2 || new Set(assets.map((asset) => String(asset.id))).size !== 2) fail('retained-release-assets-invalid');
  const get = (name, limit, expected) => {
    const matches = assets.filter((asset) => asset.name === name);
    if (matches.length !== 1) fail('retained-release-assets-invalid');
    const asset = matches[0];
    if (!id(asset.id) || asset.state !== 'uploaded' || asset.uploader?.login !== 'github-actions[bot]' || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > limit || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) fail('retained-release-asset-untrusted');
    const bytes = download(String(asset.id));
    if (!Buffer.isBuffer(bytes) || bytes.length !== asset.size || `sha256:${hash(bytes)}` !== asset.digest || (expected && !bytes.equals(expected))) fail('retained-release-asset-corrupt');
    return { asset, bytes };
  };
  const descriptorAsset = get('release.json', 64 * 1024, expectedDescriptor);
  const descriptor = JSON.parse(descriptorAsset.bytes.toString('utf8'));
  const retention = descriptor.retention;
  const single = retention?.workflow === singleWorkflow && singleContext(singleRun) && String(retention.attempt) === '1';
  if (!retention || (!single && retention.workflow !== retentionWorkflow) || !id(retention.runId) || !id(retention.attempt) || !sha(retention.source) || tag !== `vcs-${descriptor.source}`) fail('retained-release-descriptor-invalid');
  const tagRef = readApi(`git/ref/tags/${tag}`);
  if (tagRef.ref !== `refs/tags/${tag}` || tagRef.object?.type !== 'tag' || !sha(tagRef.object.sha) || (expectedTagObject && tagRef.object.sha !== expectedTagObject)) fail('retained-release-tag-mismatch');
  const tagObject = readApi(`git/tags/${tagRef.object.sha}`);
  if (tagObject.sha !== tagRef.object.sha || tagObject.tag !== tag || tagObject.object?.type !== 'commit' || tagObject.object?.sha !== descriptor.source) fail('retained-release-tag-mismatch');
  let binding;
  try { binding = JSON.parse(tagObject.message); } catch { fail('retained-release-tag-binding-invalid'); }
  if (binding.schemaVersion !== 1 || binding.descriptorSha256 !== hash(descriptorAsset.bytes) || binding.archiveSha256 !== descriptor.archiveSha256 || binding.recordSha256 !== descriptor.recordSha256 || String(binding.retentionRun) !== String(retention.runId) || String(binding.retentionAttempt) !== String(retention.attempt)) fail('retained-release-tag-binding-invalid');
  const archive = get('qualified-pages.zip', 128 * 1024 * 1024, expectedArchive);
  const content = inspectArchive(archive.bytes, descriptor, invalidations);
  return { descriptorAsset, descriptor, retention, tagRef, archive, content };
}

// Authentication uses GitHub's repository-controlled retention execution and
// release metadata. Authorized repository release writers remain trusted; this
// does not turn mutable GitHub Releases into immutable or signed attestations.
export function verifyRetainedRelease(tag, options = {}) {
  return readRetainedRelease(tag, options, inspectRetainedArchive);
}

// This observation has no eligible-release status. Historical callers still
// authenticate the archive, retention execution and tag before using its identity.
export function observeHistoricalRelease(tag, options = {}) {
  if (options.freshRetention) fail('historical-release-requires-completed-retention');
  return readRetainedRelease(tag, { ...options, singleRun: completedOnly }, authenticateRetainedArchive);
}

function readRetainedRelease(tag, { readApi = api, download = (asset, timeout) => timeout === undefined ? gh('api', '-H', 'Accept: application/octet-stream', `repos/${repo}/releases/assets/${asset}`) : readReleaseEvidence(`releases/assets/${asset}`, timeout, ['-H', 'Accept: application/octet-stream']), invalidations,
  freshRetention, singleRun, pause, log, now = Date.now, canonical = (source) => git('rev-list', '--first-parent', 'refs/remotes/origin/main').split('\n').includes(source), sourceTree = (source) => git('rev-parse', `${source}^{tree}`) }, inspectArchive) {
  if (!/^vcs-[a-f0-9]{40}$/.test(tag ?? '')) fail('retained-release-invalid-tag');
  if (singleRun !== undefined && (freshRetention || !singleContext(singleRun))) fail('retained-release-context-invalid');
  const overallDeadline = freshRetention?.deadline ?? Infinity;
  const read = freshRetention && readApi === api ? (path) => JSON.parse(readReleaseEvidence(path, evidenceTimeout(overallDeadline, now))) : readApi;
  const getArchive = freshRetention ? (asset) => download(asset, evidenceTimeout(overallDeadline, now)) : download;
  const currentPolicy = () => typeof invalidations === 'function' ? invalidations() : invalidations;
  const endpoint = `releases/tags/${tag}`;
  const release = read(endpoint);
  const { descriptorAsset, descriptor, retention, tagRef, archive, content } = readReleaseContents(tag, release, { readApi: read, download: getArchive, invalidations: currentPolicy(), draft: false, singleRun }, inspectArchive);
  const readRun = (expectedWorkflow) => {
    const run = read(`actions/runs/${retention.runId}/attempts/${retention.attempt}`);
    if (String(run.id) !== String(retention.runId) || String(run.run_attempt) !== String(retention.attempt) || run.path !== retention.workflow || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' || run.head_sha !== retention.source || !retentionOutcome(run, singleRun) || !trustedWriterRun(run) || !id(run.workflow_id) || (expectedWorkflow && String(run.workflow_id) !== expectedWorkflow) || !canonical(run.head_sha)) fail('retained-release-run-untrusted');
    const workflow = read(`actions/workflows/${run.workflow_id}`);
    if (String(workflow.id) !== String(run.workflow_id) || workflow.path !== retention.workflow) fail('retained-release-workflow-untrusted');
    return run;
  };
  const run = readRun();
  if (run.path === singleWorkflow && descriptor.source !== run.head_sha && !canonical(descriptor.source)) fail('retained-release-source-untrusted');
  if (freshRetention && (String(retention.runId) !== freshRetention.runId || String(retention.attempt) !== '1' || run.head_sha !== freshRetention.source)) fail('retained-identity-mismatch');
  let retainJobId;
  const completedSteps = new Set();
  const readSteps = (allowPending, timeout) => {
    const path = `actions/runs/${retention.runId}/attempts/${retention.attempt}/jobs?per_page=100`;
    const inventory = freshRetention && readApi === api ? JSON.parse(readReleaseEvidence(path, timeout)) : readApi(path, timeout);
    if (!Array.isArray(inventory?.jobs) || inventory.total_count !== inventory.jobs.length || inventory.jobs.some((job) => !id(job?.id) || String(job.run_id) !== String(retention.runId) || String(job.run_attempt) !== String(retention.attempt) || job.head_sha !== run.head_sha) || new Set(inventory.jobs.map((job) => String(job.id))).size !== inventory.jobs.length) fail('retained-release-job-inventory-invalid');
    if (run.path === singleWorkflow) {
      const admission = inventory.jobs.filter((job) => job.name === 'admit');
      if (admission.length !== 1 || admission[0].status !== 'completed' || admission[0].conclusion !== 'success') fail('retained-release-admission-untrusted');
    }
    const jobs = inventory.jobs.filter((job) => job.name === 'retain');
    if (jobs.length !== 1 || jobs[0].status !== 'completed' || jobs[0].conclusion !== 'success' || !Array.isArray(jobs[0].steps) || (retainJobId && retainJobId !== String(jobs[0].id))) fail('retained-release-job-untrusted');
    retainJobId = String(jobs[0].id);
    let pending = false;
    for (const name of ['Recheck verified archive', 'Publish verified release']) {
      const steps = jobs[0].steps.filter((step) => step?.name === name);
      if (steps.length !== 1) fail('retained-release-step-untrusted');
      const [{ status, conclusion }] = steps;
      if (status === 'completed' && conclusion === 'success') { completedSteps.add(name); continue; }
      if (allowPending && !completedSteps.has(name) && status === 'pending' && conclusion === null) pending = true;
      else fail('retained-release-step-untrusted');
    }
    if (run.conclusion === 'cancelled') assertCancelledWriter(inventory, jobs[0], 'Publish verified release');
    return pending ? undefined : true;
  };
  if (sourceTree(descriptor.source) !== descriptor.tree) fail('retained-release-source-tree-mismatch');
  const result = () => ({ status: content.status === 'RETAINED_CONTENT_VERIFIED' ? 'RETAINED_RELEASE_VERIFIED' : 'HISTORICAL_RELEASE_AUTHENTICATED',
    qualificationRevoked: content.qualificationRevoked, tag, releaseId: String(release.id), descriptorAssetId: String(descriptorAsset.asset.id), descriptorSha256: hash(descriptorAsset.bytes), archiveAssetId: String(archive.asset.id), tagObjectId: tagRef.object.sha, archiveSha256: hash(archive.bytes), descriptor, content, archive: archive.bytes, deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' });
  if (freshRetention) {
    return observeReleaseRead((timeout) => readSteps(true, timeout), {
      label: `retention/${retention.runId}/attempt/1/job-steps`, waits: RETENTION_CONSISTENCY_WAITS,
      incomplete: 'required-step-pending', pause, log, now, deadline: Math.min(now() + 240000, overallDeadline - 30000),
    }).then(() => {
      const assets = new Map([[String(descriptorAsset.asset.id), descriptorAsset.bytes], [String(archive.asset.id), archive.bytes]]);
      const current = readReleaseContents(tag, read(endpoint), {
        readApi: read, download: (asset) => assets.get(asset), invalidations: currentPolicy(), draft: false,
        expectedId: String(release.id), expectedTagObject: tagRef.object.sha,
        expectedDescriptor: descriptorAsset.bytes, expectedArchive: archive.bytes,
      }, inspectArchive);
      if (sourceTree(current.descriptor.source) !== current.descriptor.tree) fail('retained-release-source-tree-mismatch');
      readRun(String(run.workflow_id));
      readSteps(false, evidenceTimeout(overallDeadline, now));
      evidenceTimeout(overallDeadline, now);
      return result();
    });
  }
  readSteps(false);
  return result();
}

export const readPagesLog = (job, step) => readReleaseEvidence(`actions/jobs/${job}/steps/${step}/logs`, 30000,
  ['--allow-escape-sequences', '-H', 'X-GitHub-Api-Version: 2026-03-10']).toString('utf8');

export function pagesOperation(log, source) {
  const match = typeof log === 'string' && log.match(/Created deployment for ([a-f0-9]{40}), ID: ([A-Za-z0-9_-]{1,100})(?=\s|$)/);
  if (!match || match[1] !== source || log.split('Created deployment for ').length !== 2) fail('pages-operation-ambiguous');
  return match[2];
}

function publicationSteps(job, single) {
  const names = ['Deploy approved Pages package', 'Verify public index bytes'];
  if (single) names.push('Record verified deployment');
  return names.map(name => {
    const matches = job.steps?.filter(step => step.name === name);
    if (matches?.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success') fail('prior-deployment-not-verified');
    return matches[0];
  });
}

// A generic final success cannot replace the earlier custom status. An older
// successful deployment can become inactive after a subsequent publication.
function bindingStatus(entry, statuses, job, incident = false) {
  const url = `https://github.com/${repo}/actions/runs/${job.run_id}/job/${job.id}`;
  if (!id(entry?.id) || entry.environment !== 'github-pages' || entry.sha !== job.head_sha ||
      !Array.isArray(statuses) || !statuses.length || statuses.length >= 100 ||
      statuses.some(s => !id(s?.id) || !Number.isFinite(Date.parse(s.created_at)) || s.environment !== entry.environment) ||
      new Set(statuses.map(s => String(s.id))).size !== statuses.length) fail('deployment-history-unverified');
  const ordered = [...statuses].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const final = ordered.find(s => s.state !== 'inactive');
  const bindings = ordered.filter(s => /^verified\b/.test(s.description));
  const bound = bindings[0];
  if (!final || final.log_url !== url || (incident ? !['error', 'failure'].includes(final.state) : final.state !== 'success') ||
      ordered.filter(s => Date.parse(s.created_at) === Date.parse(final.created_at)).length !== 1 ||
      ordered.some(s => s !== final && ['success', 'failure', 'error'].includes(s.state)) ||
      bindings.length > 1 || (!incident && !bound)) fail('deployment-binding-unverified');
  if (!bound) return;
  const fields = /^verified ([1-9]\d{0,15}) ([a-f0-9]{64}) ([A-Za-z0-9_-]{1,100}) ([1-9]\d{0,15})$/.exec(bound.description);
  if (!fields || bound.creator?.login !== 'github-actions[bot]' || bound.log_url !== url || bound.state !== 'in_progress' ||
      Date.parse(bound.created_at) >= Date.parse(final.created_at) ||
      ordered.filter(s => Date.parse(s.created_at) === Date.parse(bound.created_at)).length !== 1) fail('deployment-binding-invalid');
  const [, releaseId, descriptorSha256, operation, approver] = fields;
  return { releaseId, descriptorSha256, operation, approver, statusId: String(bound.id) };
}

function checkBinding(binding, job, operation, { readApi, singleRun, invalidations, retained, verify = observeHistoricalRelease }) {
  const target = /^Publish (vcs-[a-f0-9]{40}) \/ ([a-f0-9]{64})$/.exec(job.name);
  if (!target || operation !== binding.operation) fail('deployment-operation-mismatch');
  const approvals = readApi(`actions/runs/${job.run_id}/approvals`);
  const relevant = Array.isArray(approvals) && approvals.filter(a => a.environments?.some(e => e.name === 'github-pages' && e.id === environmentId));
  if (relevant?.length !== 1 || relevant[0].state !== 'approved' || String(relevant[0].user?.id) !== binding.approver) fail('deployment-approval-mismatch');
  const result = retained?.tag === target[1] ? retained : verify(target[1], { singleRun, invalidations, readApi });
  const authenticatedHistory = result.status === 'HISTORICAL_RELEASE_AUTHENTICATED' && typeof result.qualificationRevoked === 'boolean';
  if ((!authenticatedHistory && result.status !== 'RETAINED_RELEASE_VERIFIED') || result.tag !== target[1] || `vcs-${result.descriptor.source}` !== target[1] ||
      result.descriptor.contentDigest !== target[2] || result.releaseId !== binding.releaseId ||
      result.descriptorSha256 !== binding.descriptorSha256) fail('deployment-release-mismatch');
  return { ...binding, qualificationRevoked: authenticatedHistory && result.qualificationRevoked, tag: result.tag, source: result.descriptor.source, contentDigest: result.descriptor.contentDigest };
}

function successfulAssociation(entry, statuses, job, options) {
  const [deploy] = publicationSteps(job, true);
  const binding = bindingStatus(entry, statuses, job);
  if (!id(deploy.number)) fail('deployment-step-unavailable');
  const operation = pagesOperation((options.readLog ?? readPagesLog)(job.id, deploy.number), job.head_sha);
  // The writer required live success before recording this binding. Pages can change the operation state after replacement.
  return checkBinding(binding, job, operation, options);
}

// Only the observed retained-archive route is accepted when a completed
// single-workflow parent was cancelled. The historical writer is trusted under
// the existing canonical-source contract: it verifies live Pages success and
// public bytes before writing and reading back the protected binding. Changes
// to that writer contract require independent review.
const cancelledCompletedPublication = run => run.path === singleWorkflow && String(run.run_attempt) === '1' &&
  run.status === 'completed' && run.conclusion === 'cancelled';

function verifyCancelledPublication(run, publication, inventory) {
  const invalid = () => fail('cancelled-publication-unverified');
  if (!cancelledCompletedPublication(run) || !Array.isArray(inventory?.jobs) || inventory.total_count !== 6 ||
      inventory.jobs.length !== 6 || new Set(inventory.jobs.map(job => String(job?.id))).size !== 6 ||
      inventory.jobs.some(job => !id(job?.id) || String(job.run_id) !== String(run.id) ||
        String(job.run_attempt) !== '1' || job.head_sha !== run.head_sha)) invalid();
  const one = name => {
    const matches = inventory.jobs.filter(job => job.name === name);
    if (matches.length !== 1) invalid();
    return matches[0];
  };
  if (!/^Publish vcs-[a-f0-9]{40} \/ [a-f0-9]{64}$/.test(publication.name ?? '')) invalid();
  const admission = one('admit'), qualification = one('qualify'), retention = one('retain');
  const preparation = one('prepare'), published = one(publication.name), result = one('result');
  if ([admission, preparation, published, result].some(job => job.status !== 'completed' || job.conclusion !== 'success') ||
      [qualification, retention].some(job => job.status !== 'completed' || job.conclusion !== 'skipped' ||
        !Array.isArray(job.steps) || job.steps.some(step => step.status !== 'completed' || step.conclusion !== 'skipped'))) invalid();
  const fields = ['id', 'run_id', 'run_attempt', 'head_sha', 'name', 'status', 'conclusion', 'started_at', 'completed_at'];
  if (fields.some(field => published[field] !== publication[field])) invalid();
  const time = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) invalid();
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) invalid();
    const canonical = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, ms = '') => `.${ms.padEnd(3, '0')}Z`);
    if (new Date(parsed).toISOString() !== canonical) invalid();
    return parsed;
  };
  const interval = object => {
    const start = time(object?.started_at), end = time(object?.completed_at);
    if (start > end) invalid();
    return { start, end };
  };
  const steps = (job, names) => {
    if (!Array.isArray(job.steps) || new Set(job.steps.map(step => step.number)).size !== job.steps.length ||
        job.steps.some(step => !id(step.number))) invalid();
    const jobTime = interval(job);
    let previous = jobTime.start, number = 0;
    return names.map(name => {
      const matches = job.steps.filter(step => step.name === name);
      if (matches.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success' || matches[0].number <= number) invalid();
      const step = matches[0], stepTime = interval(step);
      if (stepTime.start < previous || stepTime.end > jobTime.end) invalid();
      previous = stepTime.end; number = step.number;
      return ['number', 'status', 'conclusion', 'started_at', 'completed_at'].map(field => step[field]);
    });
  };
  steps(admission, ['Run node scripts/release-single.mjs admit']);
  steps(preparation, ['Run node scripts/release-single.mjs stage', 'Run actions/upload-pages-artifact@v3', 'Run node scripts/release-single.mjs package']);
  const publishSteps = ['Run node scripts/release-single.mjs deploy', 'Deploy approved Pages package', 'Verify public index bytes', 'Record verified deployment'];
  if (JSON.stringify(steps(published, publishSteps)) !== JSON.stringify(steps(publication, publishSteps))) invalid();
  if (!Array.isArray(result.steps) || !result.steps.length || new Set(result.steps.map(step => step.number)).size !== result.steps.length ||
      result.steps.some(step => !id(step.number) || step.status !== 'completed' || !['success', 'skipped'].includes(step.conclusion))) invalid();
  steps(result, ['Run if test "$RESULT" != success; then']);
  const [a, p, d, r] = [admission, preparation, published, result].map(interval);
  if (a.end > p.start || p.end > d.start || d.end > r.start) invalid();
  for (const step of result.steps.filter(step => step.conclusion === 'success')) {
    const execution = interval(step);
    if (execution.start < r.start || execution.end > r.end) invalid();
  }
}

// The latest deployment list is needed only for the intervening-writer check.
// A direct audit starts from a known environment deployment, never a Release list.
export function verifyDeploymentAssociation(deploymentId, options = {}) {
  if (!id(deploymentId)) fail('deployment-id-required');
  const readApi = options.readApi ?? api;
  const entry = readApi(`deployments/${deploymentId}`);
  if (String(entry.id) !== String(deploymentId)) fail('deployment-id-mismatch');
  return confirmDeployment(entry, readApi(`deployments/${deploymentId}/statuses?per_page=100`),
    { ...options, readApi, singleRun: completedOnly });
}

function confirmDeployment(entry, statuses, options) {
  const { singleRun, readApi, canonical = source => git('rev-list', '--first-parent', 'refs/remotes/origin/main').split('\n').includes(source) } = options;
  const final = Array.isArray(statuses) && [...statuses].filter(s => s.state !== 'inactive')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  const match = final && jobLink.exec(final.log_url);
  if (!match || final.state !== 'success' || !Number.isFinite(Date.parse(final.created_at)) || statuses.filter(s => Date.parse(s.created_at) === Date.parse(final.created_at)).length !== 1 || entry.environment !== 'github-pages') fail('deployment-success-unverified');
  const [, runId, jobId] = match;
  const job = readApi(`actions/jobs/${jobId}`);
  if (String(job.id) !== jobId || String(job.run_id) !== runId || !id(job.run_attempt) || job.status !== 'completed' ||
      job.conclusion !== 'success' || job.head_sha !== entry.sha) fail('deployment-job-unverified');
  const run = readApi(`actions/runs/${runId}/attempts/${job.run_attempt}`);
  if (String(run.id) !== runId || String(run.run_attempt) !== String(job.run_attempt) || !publicationRun(run, singleRun) ||
      run.status !== 'completed' || (run.conclusion !== 'success' && !cancelledCompletedPublication(run)) || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' ||
      !trustedWriterRun(run) || !sha(entry.sha) || run.head_sha !== entry.sha ||
      !canonical(entry.sha)) fail('deployment-run-unverified');
  const result = { deploymentId: String(entry.id), runId, attempt: String(job.run_attempt), jobId, workflow: run.path };
  if (run.path !== singleWorkflow) return result;
  if (!id(run.workflow_id)) fail('deployment-workflow-unverified');
  const workflow = readApi(`actions/workflows/${run.workflow_id}`);
  if (String(workflow.id) !== String(run.workflow_id) || workflow.path !== run.path) fail('deployment-workflow-unverified');
  if (cancelledCompletedPublication(run)) verifyCancelledPublication(run, job, readApi(`actions/runs/${runId}/attempts/${job.run_attempt}/jobs?per_page=100`));
  return { ...result, ...successfulAssociation(entry, statuses, job, options) };
}
const jobLink = /^https:\/\/github\.com\/chau-hm\/vcs-release-rehearsal-c\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/;

// A rollback is the same preparation/deployment path, with a successful prior
// deployment run supplied as evidence. Merely preparing a release is not a
// successful deployment. GitHub run/job metadata remains the outcome record.
export function verifyPriorDeployment(runId, tag, contentDigest, { attempt, singleRun, deploymentId, retained, readLog, readApi = api,
  canonical = (source) => git('rev-list', '--first-parent', 'refs/remotes/origin/main').split('\n').includes(source) } = {}) {
  if (!id(runId) || !/^vcs-[a-f0-9]{40}$/.test(tag ?? '') || !/^[a-f0-9]{64}$/.test(contentDigest ?? '')) fail('prior-deployment-identity-invalid');
  if (!id(attempt)) fail('prior-deployment-attempt-required');
  const run = readApi(`actions/runs/${runId}/attempts/${attempt}`);
  if (String(run.id) !== String(runId) || String(run.run_attempt) !== String(attempt) || !publicationRun(run, singleRun) || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' || !sha(run.head_sha) || run.status !== 'completed' || (run.conclusion !== 'success' && !cancelledCompletedPublication(run)) || !trustedWriterRun(run) || !id(run.workflow_id) || !canonical(run.head_sha)) fail('prior-deployment-run-untrusted');
  const workflow = readApi(`actions/workflows/${run.workflow_id}`);
  if (String(workflow.id) !== String(run.workflow_id) || workflow.path !== run.path) fail('prior-deployment-workflow-untrusted');
  const inventory = readApi(`actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (!Array.isArray(inventory.jobs) || inventory.total_count !== inventory.jobs.length || inventory.jobs.some((job) => !id(job.id) || String(job.run_id) !== String(runId) || String(job.run_attempt) !== String(run.run_attempt) || job.head_sha !== run.head_sha) || new Set(inventory.jobs.map((job) => String(job.id))).size !== inventory.jobs.length) fail('prior-deployment-inventory-invalid');
  const jobs = inventory.jobs.filter((job) => job.name === `Publish ${tag} / ${contentDigest}`);
  if (jobs.length !== 1 || jobs[0].status !== 'completed' || jobs[0].conclusion !== 'success' || !Array.isArray(jobs[0].steps)) fail('prior-deployment-not-successful');
  if (cancelledCompletedPublication(run)) verifyCancelledPublication(run, jobs[0], inventory);
  if (run.path === singleWorkflow) {
    if (!id(deploymentId)) {
      publicationSteps(jobs[0], true);
      fail('prior-deployment-id-required');
    }
    const entry = readApi(`deployments/${deploymentId}`);
    if (String(entry.id) !== String(deploymentId) || retained?.status !== 'RETAINED_RELEASE_VERIFIED' || retained.tag !== tag || retained.descriptor?.contentDigest !== contentDigest) fail('prior-deployment-association-required');
    successfulAssociation(entry, readApi(`deployments/${deploymentId}/statuses?per_page=100`), jobs[0], { readApi, singleRun, retained, readLog });
  } else {
    if (deploymentId) fail('unexpected-legacy-deployment-id');
    publicationSteps(jobs[0], false);
  }
  return { status: 'PRIOR_DEPLOYMENT_VERIFIED', runId: String(runId), attempt: run.run_attempt, tag, contentDigest };
}

export function validateRecoveryRequest(recovery, selectedTag, selectedDigest) {
  const common = ['schemaVersion', 'deploymentId', 'statusId', 'environmentState', 'runId', 'attempt', 'jobId', 'pagesId', 'pagesStatus', 'selectedTag', 'selectedDigest', 'reason'];
  const observed = Object.hasOwn(recovery ?? {}, 'observation');
  const keys = common.concat(observed ? ['observation'] : ['currentTag', 'currentReleaseId', 'currentTagObject', 'currentRecord', 'currentArchive', 'currentDigest']);
  if (!recovery || typeof recovery !== 'object' || Array.isArray(recovery) || recovery.schemaVersion !== 1 || Object.keys(recovery).sort().join(',') !== keys.sort().join(',') || !id(recovery.deploymentId) || !id(recovery.statusId) || !id(recovery.runId) || !id(recovery.attempt) || !id(recovery.jobId) || !/^vcs-[a-f0-9]{40}$/.test(recovery.selectedTag ?? '') || recovery.selectedTag !== selectedTag || recovery.selectedDigest !== selectedDigest || !/^[a-f0-9]{64}$/.test(recovery.selectedDigest ?? '') || !/^[A-Za-z0-9_-]{1,100}$/.test(recovery.pagesId ?? '') || !['failure', 'error'].includes(recovery.environmentState) || !['deployment_failed', 'deployment_perms_error', 'deployment_content_failed', 'succeed'].includes(recovery.pagesStatus) || typeof recovery.reason !== 'string' || recovery.reason.trim().length < 12 || recovery.reason.length > 500 || /[\r\n`]/.test(recovery.reason)) fail('recovery-authorization-invalid');
  if (observed) {
    const files = recovery.observation?.files;
    if (Object.keys(recovery.observation ?? {}).join(',') !== 'files' || !Array.isArray(files) || files.length !== 3 || new Set(files.map((entry) => entry?.path)).size !== 3 || files.filter((entry) => entry?.path === 'index.html').length !== 1 || files.filter((entry) => /^assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]+\.(js|css)$/.test(entry?.path ?? '')).length !== 2 || files.some((entry) => !entry || Object.keys(entry).sort().join(',') !== 'path,sha256,size' || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 20 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? ''))) fail('recovery-observation-invalid');
  } else if (!/^vcs-[a-f0-9]{40}$/.test(recovery.currentTag ?? '') || !id(recovery.currentReleaseId) || !sha(recovery.currentTagObject) || !/^[a-f0-9]{64}$/.test(recovery.currentRecord ?? '') || !/^[a-f0-9]{64}$/.test(recovery.currentArchive ?? '') || !/^[a-f0-9]{64}$/.test(recovery.currentDigest ?? '')) fail('recovery-authorization-invalid');
  return recovery;
}

// This pinned writer graph makes the protected publication job the only Pages
// submitter. A changed historical writer needs its own independent review.
const rejectedWriterBlob = 'a527519a3fd506ef19d580aa8935144dae3b3c71';

function verifyPreExecutionRejection(entry, statuses, publication, run, { readApi, sourceWorkflowBlob }) {
  const invalid = () => fail('previous-pages-deployment-unresolved');
  if (run.path !== singleWorkflow || run.status !== 'completed' || run.conclusion !== 'failure' ||
      String(run.run_attempt) !== '1' || publication.status !== 'completed' || publication.conclusion !== 'failure' ||
      !Array.isArray(publication.steps) || publication.steps.length !== 0 ||
      publication.runner_id !== 0 || publication.runner_name !== '' ||
      publication.runner_group_id !== 0 || publication.runner_group_name !== '' ||
      entry.ref !== 'main' || entry.sha !== run.head_sha || sourceWorkflowBlob(run.head_sha) !== rejectedWriterBlob) invalid();

  // The reviews endpoint is run-scoped, so a later attempt would make its
  // relationship to this historical attempt ambiguous.
  const latest = readApi(`actions/runs/${run.id}`);
  const repository = readApi('');
  const owner = repository?.owner;
  const sameRepository = candidate => candidate?.full_name === repo &&
    String(candidate.id) === String(repository.id) && candidate.owner?.login === owner.login &&
    String(candidate.owner?.id) === String(owner.id);
  if (repository?.full_name !== repo || !id(repository?.id) || owner?.login !== repo.split('/')[0] ||
      !id(owner?.id) || owner.type !== 'User' ||
      !sameRepository(run.repository) || !sameRepository(run.head_repository) ||
      String(latest?.id) !== String(run.id) || String(latest.run_attempt) !== '1' ||
      String(latest.workflow_id) !== String(run.workflow_id) || latest.path !== run.path ||
      latest.event !== 'workflow_dispatch' || latest.head_branch !== 'main' || latest.head_sha !== run.head_sha ||
      latest.status !== 'completed' || latest.conclusion !== 'failure' ||
      !sameRepository(latest.repository) || !sameRepository(latest.head_repository)) invalid();

  const environment = readApi('environments/github-pages');
  const reviews = readApi(`actions/runs/${run.id}/approvals`);
  if (environment?.name !== 'github-pages' || environment.id !== environmentId || !id(environment.id) ||
      !Array.isArray(reviews) || reviews.length !== 1 || reviews[0]?.state !== 'rejected' ||
      String(reviews[0]?.user?.id) !== String(owner.id) || reviews[0].user?.login !== owner.login ||
      reviews[0].user?.type !== 'User' || !Array.isArray(reviews[0].environments) ||
      reviews[0].environments.length !== 1 || reviews[0].environments[0]?.name !== environment.name ||
      String(reviews[0].environments[0]?.id) !== String(environment.id)) invalid();

  const inventory = readApi(`actions/runs/${run.id}/attempts/1/jobs?per_page=100`);
  if (!Array.isArray(inventory?.jobs) || inventory.total_count !== 6 || inventory.jobs.length !== 6 ||
      new Set(inventory.jobs.map(job => String(job?.id))).size !== 6 ||
      inventory.jobs.some(job => !id(job?.id) || String(job.run_id) !== String(run.id) ||
        String(job.run_attempt) !== '1' || job.head_sha !== run.head_sha || job.status !== 'completed')) invalid();
  const one = name => {
    const matches = inventory.jobs.filter(job => job.name === name);
    if (matches.length !== 1) invalid();
    return matches[0];
  };
  const admission = one('admit'), preparation = one('prepare'), qualification = one('qualify');
  const retention = one('retain'), published = one(publication.name), result = one('result');
  if (!/^Publish vcs-[a-f0-9]{40} \/ [a-f0-9]{64}$/.test(publication.name ?? '') ||
      admission.conclusion !== 'success' || preparation.conclusion !== 'success' ||
      qualification.conclusion !== 'skipped' || retention.conclusion !== 'skipped' ||
      !Array.isArray(qualification.steps) || qualification.steps.length !== 0 ||
      !Array.isArray(retention.steps) || retention.steps.length !== 0 ||
      published.conclusion !== 'failure' || result.conclusion !== 'failure') invalid();
  const fields = ['id', 'run_id', 'run_attempt', 'head_sha', 'name', 'status', 'conclusion',
    'started_at', 'completed_at', 'runner_id', 'runner_name', 'runner_group_id', 'runner_group_name'];
  if (fields.some(field => !Object.hasOwn(published, field) || !Object.hasOwn(publication, field) ||
      published[field] !== publication[field]) || !Array.isArray(published.steps) || published.steps.length !== 0) invalid();
  const time = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) invalid();
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) invalid();
    const normalized = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, ms = '') => `.${ms.padEnd(3, '0')}Z`);
    if (new Date(parsed).toISOString() !== normalized) invalid();
    return parsed;
  };
  const interval = object => {
    const start = time(object?.started_at), end = time(object?.completed_at);
    if (start > end) invalid();
    return { start, end };
  };
  const requireSteps = (job, expected) => {
    if (!Array.isArray(job.steps) || !job.steps.length ||
        new Set(job.steps.map(step => step?.number)).size !== job.steps.length ||
        job.steps.some(step => !id(step?.number) || step.status !== 'completed')) invalid();
    const bounds = interval(job);
    let lastNumber = 0, lastTime = bounds.start;
    for (const [name, conclusion] of expected) {
      const matches = job.steps.filter(step => step.name === name);
      if (matches.length !== 1 || matches[0].conclusion !== conclusion || matches[0].number <= lastNumber) invalid();
      const current = interval(matches[0]);
      if (current.start < lastTime || current.end > bounds.end) invalid();
      lastNumber = matches[0].number; lastTime = current.end;
    }
  };
  requireSteps(admission, [['Run node scripts/release-single.mjs admit', 'success']]);
  requireSteps(preparation, [['Run node scripts/release-single.mjs stage', 'success'],
    ['Run actions/upload-pages-artifact@v3', 'success'], ['Run node scripts/release-single.mjs package', 'success']]);
  requireSteps(result, [['Run if test "$RESULT" != success; then', 'failure']]);
  if ([admission, preparation].some(job => job.steps.some(step => !['success', 'skipped'].includes(step.conclusion))) ||
      result.steps.some(step => !['success', 'skipped', 'failure'].includes(step.conclusion)) ||
      result.steps.filter(step => step.conclusion === 'failure').length !== 1) invalid();
  const [a, p, d, r] = [admission, preparation, published, result].map(interval);
  const runCreated = time(run.created_at), runUpdated = time(run.updated_at), deploymentCreated = time(entry.created_at);
  if (runCreated > a.start || r.end > runUpdated || a.end > p.start || p.end > d.start ||
      deploymentCreated < p.end || deploymentCreated < d.start || d.end > r.start ||
      inventory.jobs.some(job => job !== published && job.steps?.some(step => step.name === 'Deploy approved Pages package'))) invalid();

  const url = `https://github.com/${repo}/actions/runs/${run.id}/job/${publication.id}`;
  if (!id(entry.id) || entry.environment !== 'github-pages' || !Array.isArray(statuses) || statuses.length !== 3 ||
      new Set(statuses.map(status => String(status?.id))).size !== 3 ||
      statuses.some(status => !id(status?.id) || status.environment !== entry.environment ||
        status.log_url !== url || status.target_url !== url || status.description !== '' ||
        !['waiting', 'failure'].includes(status.state))) invalid();
  const failed = statuses.filter(status => status.state === 'failure');
  const waiting = statuses.filter(status => status.state === 'waiting');
  if (failed.length !== 1 || waiting.length !== 2) invalid();
  const failureTime = time(failed[0].created_at);
  if (waiting.some(status => {
    const t = time(status.created_at);
    return t < deploymentCreated || t > d.end || t >= failureTime;
  }) || failureTime < d.end || failureTime > r.start) invalid();
}

// Fail closed if the latest earlier Pages deployment has no confirmed success.
// The environment creates a deployment for the current job before steps run;
// identify it by GitHub's status log URL and do not confuse it with a previous
// unresolved publication. An operator must reconcile failures before retrying.
export function verifyPreviousPagesOutcome(currentRun, { currentJob, singleRun, beforeApproval = false, readApi = api, invalidations, retained, verify, recovery, selectedTag, selectedDigest, publicProof, readLog, sourceWorkflowBlob = (source) => git('rev-parse', `${source}:${singleWorkflow}`), canonical = (source) => git('rev-list', '--first-parent', 'refs/remotes/origin/main').split('\n').includes(source) } = {}) {
  if (!id(currentRun) || (beforeApproval ? !singleRun || currentJob !== undefined : !id(currentJob)) || (singleRun !== undefined && (!singleContext(singleRun) || String(currentRun) !== String(singleRun.runId)))) fail('deployment-reconciliation-run-invalid');
  const deployments = readApi('deployments?environment=github-pages&per_page=100');
  if (!Array.isArray(deployments) || deployments.some((entry) => !id(entry?.id) || entry.environment !== 'github-pages') || new Set(deployments.map((entry) => String(entry.id))).size !== deployments.length) fail('deployment-reconciliation-inventory-invalid');
  // A single-writer traversal must not return an older success before seeing
  // a newer unresolved deployment hidden by truncation or reordered records.
  if (singleRun) {
    if (deployments.length >= 100) fail('deployment-reconciliation-inventory-incomplete');
    let previous = Infinity;
    for (const candidate of deployments) {
      const value = candidate.created_at;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) fail('deployment-reconciliation-order-ambiguous');
      const created = Date.parse(value);
      const normalized = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, ms = '') => `.${ms.padEnd(3, '0')}Z`);
      if (!Number.isFinite(created) || new Date(created).toISOString() !== normalized || created >= previous) fail('deployment-reconciliation-order-ambiguous');
      previous = created;
    }
  }
  if (recovery && !singleRun && deployments.length === 100) fail('recovery-deployment-inventory-incomplete');
  if (recovery && !singleRun && (deployments.some((entry) => !Number.isFinite(Date.parse(entry.created_at))) || deployments.some((entry, i) => i > 0 && Date.parse(deployments[i - 1].created_at) <= Date.parse(entry.created_at)))) fail('recovery-deployment-order-ambiguous');
  let currentDeploymentId;
  let lastCreated = Infinity;
  for (const entry of deployments) {
    if (recovery && singleRun) {
      const created = Date.parse(entry.created_at);
      if (!Number.isFinite(created) || created >= lastCreated) fail('recovery-deployment-order-ambiguous');
      lastCreated = created;
    }
    const statuses = readApi(`deployments/${entry.id}/statuses?per_page=100`);
    if (!Array.isArray(statuses) || !statuses.length || statuses.some((status) => !Number.isFinite(Date.parse(status?.created_at)) || typeof status.state !== 'string' || typeof status.log_url !== 'string')) fail('deployment-reconciliation-status-unavailable');
    const newest = [...statuses].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    if (singleRun && statuses.filter(s => Date.parse(s.created_at) === Date.parse(newest.created_at)).length !== 1) fail('deployment-status-ambiguous');
    const current = !beforeApproval && newest.log_url === `https://github.com/${repo}/actions/runs/${currentRun}/job/${currentJob}`;
    if (singleRun && !beforeApproval && (!currentDeploymentId ? !current || entry.sha !== singleRun.source || newest.state !== 'in_progress' : current)) fail('deployment-reconciliation-current-unverified');
    if (current) { currentDeploymentId = String(entry.id); continue; }
    // A failed environment job can be ignored only when GitHub identifies its
    // exact trusted workflow attempt and proves the deployment step was skipped.
    const match = newest.log_url.match(new RegExp(`^https://github\\.com/${repo}/actions/runs/([1-9][0-9]*)/job/([1-9][0-9]*)$`));
    if (match && ['failure', 'error'].includes(newest.state) && !(singleRun && String(entry.id) === recovery?.deploymentId)) {
      const [, runId, jobId] = match;
      const job = readApi(`actions/jobs/${jobId}`);
      if (String(job.id) !== jobId || String(job.run_id) !== runId || !id(job.run_attempt)) fail('deployment-reconciliation-job-unverified');
      const run = readApi(`actions/runs/${runId}/attempts/${job.run_attempt}`);
      const steps = Array.isArray(job.steps) ? job.steps.filter((step) => step.name === 'Deploy approved Pages package') : [];
      if (String(run.id) !== runId || String(run.run_attempt) !== String(job.run_attempt) || !publicationRun(run, singleRun) || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' || !trustedWriterRun(run)) fail('deployment-reconciliation-job-unverified');
      if (run.path !== retentionWorkflow && (!/^Publish vcs-[a-f0-9]{40} \/ [a-f0-9]{64}$/.test(job.name ?? '') ||
          String(job.run_attempt) !== '1' || !sha(run.head_sha) || run.head_sha !== job.head_sha || entry.sha !== job.head_sha ||
          !canonical(run.head_sha))) fail('deployment-reconciliation-job-unverified');
      if (run.path === singleWorkflow) {
        if (!id(run.workflow_id) || run.status !== 'completed' || !['failure', 'cancelled'].includes(run.conclusion)) fail('deployment-reconciliation-job-unverified');
        const workflow = readApi(`actions/workflows/${run.workflow_id}`);
        if (String(workflow.id) !== String(run.workflow_id) || workflow.path !== run.path) fail('deployment-reconciliation-workflow-unverified');
      }
      if (job.status === 'completed' && ['failure', 'cancelled'].includes(job.conclusion) && steps.length === 1 && steps[0].status === 'completed' && steps[0].conclusion === 'skipped') continue;
      if (singleRun && run.path === singleWorkflow && run.conclusion === 'failure' && job.conclusion === 'failure' &&
          Array.isArray(job.steps) && job.steps.length === 0) {
        verifyPreExecutionRejection(entry, statuses, job, run, { readApi, sourceWorkflowBlob });
        continue;
      }
    }
    if (recovery) {
      validateRecoveryRequest(recovery, selectedTag, selectedDigest);
      if ((!currentDeploymentId && !beforeApproval) || !id(recovery.deploymentId) || !id(recovery.statusId) || statuses.length === 100 || statuses.filter((status) => status.created_at === newest.created_at).length !== 1 || String(entry.id) !== recovery.deploymentId || String(newest.id) !== recovery.statusId || newest.state !== recovery.environmentState || !['failure', 'error'].includes(newest.state)) fail('recovery-incident-changed');
      if (!id(recovery.runId) || !id(recovery.attempt) || !id(recovery.jobId) || !/^[A-Za-z0-9_-]{1,100}$/.test(recovery.pagesId ?? '') || newest.log_url !== `https://github.com/${repo}/actions/runs/${recovery.runId}/job/${recovery.jobId}` || recovery.runId === String(currentRun) && recovery.jobId === String(currentJob)) fail('recovery-association-invalid');
      if (!publicProof || publicProof.status !== 'PUBLICATION_VERIFIED') fail('recovery-public-state-unverified');
      if (recovery.observation) {
        if (publicProof.kind !== 'OBSERVED_NOT_IDENTIFIED' || publicProof.observationSha256 !== hash(Buffer.from(JSON.stringify(recovery.observation)))) fail('recovery-public-state-unverified');
      } else if (publicProof.tag !== recovery.currentTag || publicProof.releaseId !== recovery.currentReleaseId || publicProof.archiveSha256 !== recovery.currentArchive || publicProof.tagObjectId !== recovery.currentTagObject || publicProof.recordSha256 !== recovery.currentRecord || publicProof.contentDigest !== recovery.currentDigest) fail('recovery-public-state-unverified');
      const job = readApi(`actions/jobs/${recovery.jobId}`);
      const run = readApi(`actions/runs/${recovery.runId}/attempts/${recovery.attempt}`);
      if (String(job.id) !== recovery.jobId || String(job.run_id) !== recovery.runId || String(job.run_attempt) !== recovery.attempt || !/^Publish vcs-[a-f0-9]{40} \/ [a-f0-9]{64}$/.test(job.name ?? '') || job.status !== 'completed' || !['failure', 'cancelled'].includes(job.conclusion) || String(run.id) !== recovery.runId || String(run.run_attempt) !== recovery.attempt || !publicationRun(run, singleRun) || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' || !trustedWriterRun(run) || entry.sha !== job.head_sha || run.head_sha !== job.head_sha || !sha(run.head_sha) || !canonical(run.head_sha) || run.status !== 'completed' || !['failure', 'cancelled'].includes(run.conclusion) || !id(run.workflow_id)) fail('recovery-job-unverified');
      const workflow = readApi(`actions/workflows/${run.workflow_id}`);
      if (String(workflow.id) !== String(run.workflow_id) || workflow.path !== run.path) fail('recovery-workflow-unverified');
      const deploy = Array.isArray(job.steps) ? job.steps.filter((step) => step.name === 'Deploy approved Pages package') : [];
      const publicCheck = Array.isArray(job.steps) ? job.steps.filter((step) => step.name === 'Verify public index bytes') : [];
      const singleIncident = run.path === singleWorkflow;
      if (deploy.length !== 1 || deploy[0].status !== 'completed' || !(singleIncident ? ['failure', 'success', 'cancelled'] : ['failure', 'success']).includes(deploy[0].conclusion) || !id(deploy[0].number)) fail('recovery-deployment-step-unverified');
      let incidentKind = 'terminal-deployment-failure';
      if (singleIncident && deploy[0].conclusion === 'success') {
        const recording = job.steps.filter(s => s.name === 'Record verified deployment');
        if (publicCheck.length !== 1 || publicCheck[0].status !== 'completed' || recording.length !== 1 ||
            recording[0].status !== 'completed') fail('recovery-job-incomplete');
        if (publicCheck[0].conclusion === 'success' && ['failure', 'cancelled', 'skipped'].includes(recording[0].conclusion)) incidentKind = 'recording-unverified';
        else if (['failure', 'cancelled', 'skipped'].includes(publicCheck[0].conclusion) && recording[0].conclusion === 'skipped') incidentKind = 'public-verification-incomplete';
        else fail('recovery-step-outcome-unsupported');
      } else if (deploy[0].conclusion === 'success') {
        if (publicCheck.length !== 1 || publicCheck[0].status !== 'completed' || publicCheck[0].conclusion !== 'failure') fail('recovery-public-failure-unverified');
        incidentKind = 'public-verification-incomplete';
      }
      if (typeof readLog !== 'function') fail('recovery-pages-log-unavailable');
      const log = readLog(recovery.jobId, deploy[0].number);
      let operation;
      try { operation = pagesOperation(log, job.head_sha); } catch { fail('recovery-pages-association-unverified'); }
      if (operation !== recovery.pagesId) fail('recovery-pages-association-unverified');
      const pages = readApi(`pages/deployments/${recovery.pagesId}`);
      const failures = ['deployment_failed', 'deployment_perms_error', 'deployment_content_failed'];
      if (pages.status !== recovery.pagesStatus || !(deploy[0].conclusion === 'success' ? pages.status === 'succeed' :
          failures.includes(pages.status) || (singleIncident && pages.status === 'succeed'))) fail('recovery-pages-outcome-unverified');
      if (singleIncident && deploy[0].conclusion !== 'success' && pages.status === 'succeed') incidentKind = 'operation-succeeded-after-interruption';
      let binding;
      if (singleIncident) {
        binding = bindingStatus(entry, statuses, job, true);
        if (binding) {
          if (incidentKind !== 'recording-unverified') fail('recovery-unexpected-binding');
          checkBinding(binding, job, recovery.pagesId, { readApi, singleRun, invalidations, retained, verify });
        }
      }
      return { status: 'PREVIOUS_DEPLOYMENT_RECONCILED', ...(singleRun && { currentDeploymentId, incidentKind, bindingId: binding?.statusId ?? 'absent' }),
        ...(singleRun && !recovery.observation && { publicQualificationRevoked: publicProof.qualificationRevoked }), deploymentId: recovery.deploymentId, statusId: recovery.statusId, pagesId: recovery.pagesId, priorOutcome: pages.status, publicState: recovery.observation ? 'OBSERVED_NOT_IDENTIFIED' : recovery.currentTag };
    }
    if (newest.state !== 'success') fail('previous-pages-deployment-unresolved');
    if (singleRun) {
      confirmDeployment(entry, statuses, { readApi, singleRun, canonical, readLog, invalidations, retained, verify });
    }
    return { status: 'PREVIOUS_DEPLOYMENT_CONFIRMED', ...(singleRun && { currentDeploymentId }), deploymentId: String(entry.id) };
  }
  fail('previous-pages-deployment-unavailable');
}
