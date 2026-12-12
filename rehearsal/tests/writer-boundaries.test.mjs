// Negative-only inputs. These tests never supply a successful GitHub run or call GitHub.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertCurrentWriter, assertPagesDestination, repository, trustedWriterRun } from '../../scripts/rehearsal-writer-target.mjs';
import { verifyPublishedPages } from '../../scripts/verify-published-pages.mjs';
import { checkCandidatePin, currentSeedJob, emptyHistory } from '../../scripts/rehearsal-seed.mjs';
import { request } from '../../scripts/release-single.mjs';
import { verifyPublicationEnvironment } from '../../scripts/retained-release-workflow.mjs';

const path = '.github/workflows/deploy-production.yml';
const repo = { full_name: repository, id: 1493477695, owner: { id: 26915666 } };
const never = () => assert.fail('local rejection should precede network or Git checks');
const source = 'a'.repeat(40);
const run = { path, workflow_id: 450692215, repository: repo, head_repository: repo };
const env = { GITHUB_REPOSITORY_ID: '1493477695', GITHUB_REPOSITORY_OWNER_ID: '26915666',
  GITHUB_REPOSITORY: repository, GITHUB_RUN_ATTEMPT: '1', GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: repository + '/' + path + '@refs/heads/main', GITHUB_WORKFLOW_SHA: source,
  GITHUB_SHA: source, GITHUB_RUN_ID: '1' };

test('writer requires enrolled repository, owner and exact workflow ID/path pair', () => {
  for (const change of [{ workflow_id: 1 }, { path: 'unknown.yml' },
    { repository: { ...repo, id: 1 } }, { repository: { ...repo, full_name: 'wrong/repo' } },
    { head_repository: { ...repo, owner: { id: 2 } } }]) {
    assert.equal(trustedWriterRun({ ...run, ...change }), false);
  }
});

test('unexpected event, branch, workflow, retry, host, repository or owner fails before any read', () => {
  for (const change of [{ GITHUB_REF: 'refs/heads/topic' }, { GITHUB_WORKFLOW_REF: 'renamed' },
    { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_REPOSITORY_ID: '1' }, { GITHUB_REPOSITORY_OWNER_ID: '2' },
    { GITHUB_SERVER_URL: 'https://example.invalid' }, { GITHUB_EVENT_NAME: 'push' }]) {
    assert.throws(() => assertCurrentWriter(path, never, { ...env, ...change }), /writer-context-mismatch/);
  }
});

test('another Pages destination or custom domain is rejected without a request', async () => {
  for (const html_url of ['https://example.invalid/', 'https://chau-hm.github.io/another-project/']) {
    assert.throws(() => assertPagesDestination({ html_url, build_type: 'workflow', cname: null }), /destination-mismatch/);
  }
  for (const basePath of ['/another-project/', '/']) {
    await assert.rejects(verifyPublishedPages({ basePath, files: [] }, { request: never }), /public-manifest-invalid/);
  }
});

test('SEED requires a recorded pin and cannot overwrite prior or ambiguous history', () => {
  const pins = JSON.parse(readFileSync(new URL('../seed-pins.json', import.meta.url)));
  // The empty value remains ineligible after future operators enroll a real tuple.
  assert.throws(() => checkCandidatePin(null), /candidate-unenrolled/);
  if (pins.candidate !== null) checkCandidatePin(pins.candidate);
  for (const prior of [undefined, { length: 0 }, [{ id: 1 }]]) {
    assert.throws(() => emptyHistory(prior), /predecessor-exists-or-unresolved/);
  }
  for (const after of [[], [{}, {}], [{ id: 1, environment: 'github-pages', sha: 'wrong' }]]) {
    assert.throws(() => currentSeedJob(after, undefined, never, {}, '1', source), /unexpected-history/);
  }
});

test('single writer keeps the authenticated predecessor requirement', () => {
  for (const previous of [undefined, '', '0', 'EMPTY']) {
    assert.throws(() => request({ mode: 'new', source, previous, run: '1', attempt: '1', artifact: '1' }, source), /invalid-request/);
  }
});

test('foreign environment identity fails even with a matching environment name', () => {
  assert.throws(() => verifyPublicationEnvironment({ runId: '1', attempt: '1', readApi: () => ({ id: 1, name: 'github-pages' }) }),
    /approval-not-configured/);
});
