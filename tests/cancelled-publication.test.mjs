import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyDeploymentAssociation, verifyPreviousPagesOutcome, verifyPriorDeployment } from '../scripts/retained-release.mjs';
import { selectedRelease } from '../scripts/release-single.mjs';

// Sanitized job and step inventory of hosted C, run 49104296163 attempt 1.
const inventoryC = JSON.parse(readFileSync(new URL('./fixtures/cancelled-publication-c.json', import.meta.url), 'utf8'));
const repository = 'chau-hm/vcs-release-rehearsal-c', workflowPath = '.github/workflows/release-single.yml';
const source = '57ec14def2e2e73bd89b7b433bf8dfd58d7cc0d2', sourceA = '043ef679515aa2daed4a41c1e36b197a7bcd9676';
const digest = '820c79c69119acd3cfaf7cc8c4720262b34fefbcfc07f8fa863db2687fa816e3';
const descriptor = '59a1750221aa46379dbb3aeaca9c6873eae852463282a382291325671d0bc602';
const runId = '49104296163', jobId = '151049402020', deploymentId = '8511801686', tag = `vcs-${source}`;
const singleRun = { runId: '49110000000', source: 'f58e209c5586e54dc31f2192e2d1ecd3e231b93f' };
const url = `https://github.com/${repository}/actions/runs/${runId}/job/${jobId}`;
function fixture() {
  const inventory = structuredClone(inventoryC), job = inventory.jobs.find(j => String(j.id) === jobId);
  const repo = { full_name: repository, id: 1493477695, owner: { id: 26915666 } };
  const run = { id: Number(runId), workflow_id: 450692227, path: workflowPath, run_attempt: 1, head_sha: source,
    head_branch: 'main', repository: structuredClone(repo), head_repository: structuredClone(repo), event: 'workflow_dispatch', status: 'completed', conclusion: 'cancelled' };
  const workflow = { id: run.workflow_id, path: workflowPath };
  const deployment = { id: Number(deploymentId), environment: 'github-pages', sha: source, created_at: '2026-12-13T11:32:47Z' };
  const status = (id, state, created_at, description = '') => ({ id, state, created_at, description, environment: 'github-pages', log_url: url, creator: { login: 'github-actions[bot]' } });
  const binding = status(24693068149, 'in_progress', '2026-12-13T11:34:27Z', `verified 480341898 ${descriptor} ${source} 26915666`);
  const final = status(24693070468, 'success', '2026-12-13T11:34:31Z');
  const statuses = [final, binding, status(24693048283, 'in_progress', '2026-12-13T11:33:55Z')];
  const approvals = [{ state: 'approved', user: { id: 26915666 }, environments: [{ id: 30493041118, name: 'github-pages' }] }];
  const retained = { status: 'RETAINED_RELEASE_VERIFIED', releaseId: '480341898', tag, descriptorSha256: descriptor,
    archiveSha256: '5c7ba754d4e3e6d7a8926c9bbe3cd669db3d505af6738e9dd9341af0e36d915d', tagObjectId: '245e00f85ca1af35c3aca789f4c6122617be8d6d',
    descriptorAssetId: '100', archiveAssetId: '101', descriptor: { source, tree: 'e'.repeat(40), contentDigest: digest, recordSha256: 'a'.repeat(64) } };
  const state = { log: `Created deployment for ${source}, ID: ${source}\n`, canonical: true, revoked: false };
  const readApi = path => {
    switch (path) {
      case `deployments/${deploymentId}`: return deployment;
      case `deployments/${deploymentId}/statuses?per_page=100`: return statuses;
      case 'deployments?environment=github-pages&per_page=100': return [deployment];
      case `actions/jobs/${jobId}`: return job;
      case `actions/runs/${runId}/attempts/1`: return run;
      case `actions/runs/${runId}/attempts/1/jobs?per_page=100`: return inventory;
      case 'actions/workflows/450692227': return workflow;
      case `actions/runs/${runId}/approvals`: return approvals;
      default: throw Error('unexpected read: ' + path);
    }
  };
  const options = { singleRun, readApi, readLog: (id, step) => { assert.equal(String(id), jobId); assert.equal(step, 6); return state.log; },
    verify: () => state.revoked ? { ...retained, status: 'HISTORICAL_RELEASE_AUTHENTICATED', qualificationRevoked: true } : retained,
    canonical: candidate => state.canonical && candidate === source, invalidations: { schemaVersion: 1, invalidations: [] } };
  const audit = () => verifyDeploymentAssociation(deploymentId, options);
  const previous = () => verifyPreviousPagesOutcome(singleRun.runId, { ...options, beforeApproval: true });
  const prior = () => verifyPriorDeployment(runId, tag, digest, { ...options, attempt: '1', deploymentId, retained });
  const rollback = () => selectedRelease({ mode: 'rollback', previous: '8511449364', source, release: retained.releaseId, proof: descriptor,
    run: runId, attempt: '1', prior_deployment: deploymentId }, singleRun, options.invalidations, undefined, options.verify,
    (r, t, d, args) => verifyPriorDeployment(r, t, d, { ...options, ...args }));
  return { inventory, job, run, workflow, deployment, statuses, binding, final, approvals, retained, state, options, audit, previous, prior, rollback,
    named: name => inventory.jobs.find(j => j.name === name), step: (j, name) => j.steps.find(s => s.name === name) };
}

test('authenticates completed C through historical, predecessor and exact rollback readers without live Pages polling', () => {
  const f = fixture();
  assert.deepEqual({ source: f.audit().source, releaseId: f.audit().releaseId, digest: f.audit().contentDigest }, { source, releaseId: '480341898', digest });
  assert.equal(f.previous().deploymentId, deploymentId);
  assert.equal(f.prior().status, 'PRIOR_DEPLOYMENT_VERIFIED');
  assert.equal(f.rollback().releaseId, '480341898');
});
test('keeps revoked historical identity separate from rollback eligibility', () => {
  const f = fixture(); f.state.revoked = true;
  assert.equal(f.audit().qualificationRevoked, true);
  assert.equal(f.previous().deploymentId, deploymentId);
  assert.throws(f.rollback);
});
test('equal timestamps are accepted at second resolution', () => {
  const f = fixture(); f.job.started_at = f.named('prepare').completed_at; f.named('result').started_at = f.job.completed_at;
  assert.equal(f.audit().source, source);
});
for (const [name, mutate] of [
  ['parent still running', f => { f.run.status = 'in_progress'; }],
  ['failed parent', f => { f.run.conclusion = 'failure'; }],
  ['cancelled legacy parent', f => { f.run.path = f.workflow.path = '.github/workflows/deploy-production.yml'; }],
  ['wrong workflow', f => { f.workflow.path = '.github/workflows/other.yml'; }],
  ['wrong repository ID', f => { f.run.repository.id++; }],
  ['wrong owner ID', f => { f.run.head_repository.owner.id++; }],
  ['wrong branch', f => { f.run.head_branch = 'feature'; }],
  ['wrong event', f => { f.run.event = 'push'; }],
  ['wrong attempt', f => { f.run.run_attempt++; }],
  ['untrusted source', f => { f.state.canonical = false; }],
  ['truncated inventory', f => { f.inventory.total_count++; }],
  ['duplicate job ID', f => { f.inventory.jobs[0].id = f.inventory.jobs[1].id; }],
  ['duplicate admission', f => { f.inventory.jobs.push({ ...f.named('admit'), id: 2 }); f.inventory.total_count++; }],
  ['duplicate publication', f => { f.inventory.jobs.push({ ...f.job, id: 3 }); f.inventory.total_count++; }],
  ['conflicting run', f => { f.named('prepare').run_id++; }],
  ['conflicting attempt', f => { f.named('prepare').run_attempt++; }],
  ['unsupported graph', f => { f.inventory.jobs.push({ ...f.named('result'), id: 4, name: 'unknown' }); f.inventory.total_count++; }],
  ['failed admission', f => { f.named('admit').conclusion = 'failure'; }],
  ['failed preparation', f => { f.named('prepare').conclusion = 'failure'; }],
  ['qualification not skipped', f => { f.named('qualify').conclusion = 'success'; }],
  ['retention not skipped', f => { f.named('retain').conclusion = 'success'; }],
  ['cancelled publication', f => { f.job.conclusion = 'cancelled'; }],
  ['incomplete deployment', f => { f.step(f.job, 'Deploy approved Pages package').conclusion = 'failure'; }],
  ['incomplete public verification', f => { f.step(f.job, 'Verify public index bytes').conclusion = 'failure'; }],
  ['incomplete recording', f => { f.step(f.job, 'Record verified deployment').conclusion = 'failure'; }],
  ['missing result', f => { f.inventory.jobs.splice(f.inventory.jobs.indexOf(f.named('result')), 1); f.inventory.total_count--; }],
  ['failed result', f => { f.named('result').conclusion = 'failure'; }],
  ['missing result decision', f => { f.named('result').steps.splice(1, 1); }],
  ['skipped result decision', f => { f.named('result').steps[1].conclusion = 'skipped'; }],
  ['cancelled result', f => { f.named('result').conclusion = 'cancelled'; }],
  ['skipped result', f => { f.named('result').conclusion = 'skipped'; }],
  ['missing timestamp', f => { f.named('admit').started_at = ''; }],
  ['invalid timestamp', f => { f.named('prepare').completed_at = 'invalid'; }],
  ['publication before preparation', f => { f.job.started_at = '2026-12-13T11:32:00Z'; }],
  ['recording before public verification', f => { f.step(f.job, 'Record verified deployment').started_at = '2026-12-13T11:34:20Z'; }],
  ['recording after publication', f => { f.step(f.job, 'Record verified deployment').completed_at = '2026-12-13T11:34:31Z'; }],
  ['result before publication', f => { f.named('result').started_at = '2026-12-13T11:34:29Z'; }],
  ['missing binding', f => { f.statuses.splice(f.statuses.indexOf(f.binding), 1); }],
  ['conflicting binding', f => { f.statuses.push({ ...f.binding, id: 1, created_at: '2026-12-13T11:34:26Z' }); }],
  ['wrong binding author', f => { f.binding.creator.login = 'other'; }],
  ['missing final success', f => { f.statuses.splice(f.statuses.indexOf(f.final), 1); }],
  ['ambiguous status ordering', f => { f.binding.created_at = f.final.created_at; }],
  ['missing operation log', f => { f.state.log = ''; }],
  ['wrong operation', f => { f.binding.description = f.binding.description.replace(source, sourceA); }],
  ['approval mismatch', f => { f.approvals[0].user.id++; }],
  ['Release substitution', f => { f.retained.releaseId = '479668362'; }],
  ['descriptor mismatch', f => { f.retained.descriptorSha256 = 'f'.repeat(64); }],
  ['source substitution with equal payload', f => { f.retained.descriptor.source = sourceA; }],
]) test(`fails closed for ${name}`, () => {
  const f = fixture(); mutate(f); assert.throws(f.audit); assert.throws(f.previous); assert.throws(f.rollback);
});
