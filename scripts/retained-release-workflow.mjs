import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareQualifiedArchive, inspectRetainedArchive } from './retained-qualified-archive.mjs';
import { verifyPreviousPagesOutcome, verifyPriorDeployment, verifyRetainedRelease, verifyReleaseContents, validateRecoveryRequest, observeReleaseRead, readReleaseEvidence, FRESH_PACKAGE_WAITS, APPROVED_PACKAGE_WAITS, transientReleaseTransport, evidenceTimeout } from './retained-release.mjs';
import { verifyPinned, verify } from './pages-artifact.mjs';
import { checkArchive } from './release-artifact-transport.mjs';
import { verifyPublishedPages } from './verify-published-pages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'chau-hm/vcs-release-rehearsal-c';
const workflow = `${repo}/.github/workflows/retained-release.yml@refs/heads/main`;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (reason) => { throw new Error(reason); };
const gh = (...args) => execFileSync('gh', args, { maxBuffer: 128 * 1024 * 1024 });
const api = (path) => JSON.parse(gh('api', `repos/${repo}/${path}`).toString('utf8'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const policy = () => JSON.parse(readFileSync(join(root, 'scripts/qualified-artifact-invalidations.json'), 'utf8'));
const json = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const id = (value) => /^[1-9][0-9]{0,15}$/.test(value ?? '');
const sha = (value) => /^[a-f0-9]{40}$/.test(value ?? '');
const digest = (value) => /^[a-f0-9]{64}$/.test(value ?? '');
function output(key, value) {
  if (!process.env.GITHUB_OUTPUT || /[\r\n]/.test(String(value))) fail('invalid-workflow-output');
  appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}
export const singleWorkflow = '.github/workflows/release-single.yml';
export function invocation(mode) {
  const single = mode === 'single' && process.env.GITHUB_RUN_ATTEMPT === '1' && process.env.GITHUB_WORKFLOW_REF === `${repo}/${singleWorkflow}@refs/heads/main`;
  if (mode === 'single' && !single) fail('single-workflow-invocation-invalid');
  const parent = process.env.GITHUB_WORKFLOW_REF === `${repo}/.github/workflows/deploy-production.yml@refs/heads/main`;
  if (parent && (process.env.GITHUB_RUN_ATTEMPT !== '1' || !['stage', 'recheck', 'verify-package', 'restore', 'verify-environment', 'reconcile'].includes(mode))) fail('native-publication-invocation-invalid');
  if (resolve(process.cwd()) !== root || process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.GITHUB_REF !== 'refs/heads/main' || (!parent && !single && process.env.GITHUB_WORKFLOW_REF !== workflow) || process.env.GITHUB_WORKFLOW_SHA !== process.env.GITHUB_SHA || !sha(process.env.GITHUB_SHA) || !id(process.env.GITHUB_RUN_ID) || !id(process.env.GITHUB_RUN_ATTEMPT)) fail('retained-workflow-invocation-invalid');
  if (git('remote', 'get-url', 'origin') !== `https://github.com/${repo}.git` || git('rev-parse', 'HEAD') !== process.env.GITHUB_SHA || git('rev-parse', 'refs/remotes/origin/main') !== process.env.GITHUB_SHA || git('status', '--porcelain')) fail('retained-workflow-checkout-invalid');
  const remote = git('ls-remote', '--heads', 'origin', 'refs/heads/main').split(/\s+/);
  if (remote[0] !== process.env.GITHUB_SHA || remote[1] !== 'refs/heads/main') fail('retained-workflow-main-moved');
}
export function verifyPublicationEnvironment({ runId, attempt, includeApprover, readApi = api } = {}) {
  if (!id(runId) || attempt !== '1') fail('deployment-requires-fresh-dispatch');
  const environment = readApi('environments/github-pages');
  if (environment.id !== 30493041118 || environment.name !== 'github-pages' || environment.can_admins_bypass !== false || !Array.isArray(environment.protection_rules) || !environment.protection_rules.some((rule) => rule.type === 'required_reviewers' && rule.prevent_self_review === false && rule.reviewers?.length === 1 && rule.reviewers[0].type === 'User' && rule.reviewers[0].reviewer?.id === 26915666)) fail('deployment-approval-not-configured');
  const branches = readApi('environments/github-pages/deployment-branch-policies?per_page=100');
  if (!environment.deployment_branch_policy?.custom_branch_policies || !Array.isArray(branches.branch_policies) || branches.total_count !== branches.branch_policies.length || branches.branch_policies.length !== 1 || branches.branch_policies[0].name !== 'main' || branches.branch_policies[0].type !== 'branch' || branches.branch_policies[0].id !== 70601913) fail('deployment-branch-policy-not-isolated');
  const approvals = readApi(`actions/runs/${runId}/approvals`);
  if (!id(String(environment.id)) || !Array.isArray(approvals)) fail('deployment-approval-evidence-unavailable');
  const relevant = approvals.filter((entry) => Array.isArray(entry.environments) && entry.environments.some((item) => String(item.id) === String(environment.id) && item.name === 'github-pages'));
  if (relevant.length !== 1 || relevant[0].state !== 'approved' || relevant[0].user?.id !== 26915666) fail('deployment-approval-not-demonstrated');
  return { status: 'PUBLICATION_ENVIRONMENT_PROTECTED', ...(includeApprover && { approver: String(relevant.at(-1).user.id) }) };
}
export function stagePath(value) {
  const temp = realpathSync(process.env.RUNNER_TEMP ?? fail('runner-temp-required'));
  const stage = realpathSync(value ?? fail('stage-required'));
  if (dirname(stage) !== temp || !stage.startsWith(join(temp, 'vcs-retained-release-'))) fail('invalid-stage');
  return stage;
}
function checkedStage(stage, descriptorHash, archiveHash) {
  if (!digest(descriptorHash) || !digest(archiveHash)) fail('invalid-pinned-stage');
  const descriptorBytes = readFileSync(join(stage, 'release.json'));
  const bytes = readFileSync(join(stage, 'qualified-pages.zip'));
  if (hash(descriptorBytes) !== descriptorHash || hash(bytes) !== archiveHash) fail('retained-stage-changed');
  const descriptor = JSON.parse(descriptorBytes);
  const result = inspectRetainedArchive(bytes, descriptor, policy(), process.env.RUNNER_TEMP);
  return { bytes, descriptorBytes, descriptor, result };
}
// Public-state proof is produced locally from an authenticated retained archive;
// a caller-supplied digest or a manually edited JSON record is never proof.
export async function verifyRecoveryPublicState(recovery, { verifyRetained = verifyRetainedRelease, invalidations = policy(), tempRoot = process.env.RUNNER_TEMP, checkPublic = verifyPublishedPages } = {}) {
  if (recovery.observation) {
    const checked = await checkPublic({ basePath: '/vcs-release-rehearsal-c/', files: recovery.observation.files }, { requireReferencedAssets: true, requireNoRedirect: true });
    if (checked?.status !== 'PUBLICATION_VERIFIED') fail('recovery-public-state-unverified');
    return { status: checked.status, kind: 'OBSERVED_NOT_IDENTIFIED', observationSha256: hash(Buffer.from(JSON.stringify(recovery.observation))) };
  }
  const retained = verifyRetained(recovery.currentTag, { invalidations });
  if (retained.releaseId !== recovery.currentReleaseId || retained.tagObjectId !== recovery.currentTagObject || retained.archiveSha256 !== recovery.currentArchive || retained.descriptor.recordSha256 !== recovery.currentRecord || retained.descriptor.contentDigest !== recovery.currentDigest) fail('recovery-current-release-mismatch');
  const temp = mkdtempSync(join(realpathSync(tempRoot), 'vcs-recovery-'));
  try {
    const archive = join(temp, 'qualified.zip');
    writeFileSync(archive, retained.archive, { flag: 'wx', mode: 0o600 });
    execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), archive, join(temp, 'contents')]);
    const manifest = JSON.parse(readFileSync(join(temp, 'contents/candidate/manifest.json')));
    const checked = await checkPublic(manifest, { requireNoRedirect: true });
    if (checked?.status !== 'PUBLICATION_VERIFIED') fail('recovery-public-state-unverified');
    const again = verifyRetained(recovery.currentTag, { invalidations });
    if (again.releaseId !== retained.releaseId || again.tagObjectId !== retained.tagObjectId || again.archiveAssetId !== retained.archiveAssetId || again.descriptorSha256 !== retained.descriptorSha256 || again.archiveSha256 !== retained.archiveSha256) fail('recovery-current-release-changed');
    return { status: checked.status, qualificationRevoked: again.qualificationRevoked, tag: recovery.currentTag, releaseId: retained.releaseId, tagObjectId: retained.tagObjectId, archiveSha256: retained.archiveSha256, recordSha256: retained.descriptor.recordSha256, contentDigest: retained.descriptor.contentDigest };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
function prepare() {
  const source = process.env.SOURCE_SHA ?? '';
  if (source && !sha(source)) fail('invalid-selected-source');
  const pin = process.env.QUALIFICATION_PIN ? JSON.parse(process.env.QUALIFICATION_PIN) : null;
  const args = pin ? [pin.issuerRun, String(pin.issuerAttempt), pin.artifactId] : source ? ['--source', source] : ['--latest'];
  const selectionResult = JSON.parse(execFileSync(process.execPath, [join(root, 'scripts/qualified-artifact-verify.mjs'), ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 }));
  const selected = pin ? selectionResult : selectionResult.result;
  if (selected?.status !== 'QUALIFIED_ARTIFACT_VERIFIED' || (source && selected.source !== source)) fail('qualified-selection-failed');
  const selection = { runId: selected.issuerRun, attempt: String(selected.issuerAttempt), artifactId: selected.artifactId };
  const prepared = prepareQualifiedArchive(selection, { invalidations: policy(), download: (artifact) => gh('api', `repos/${repo}/actions/artifacts/${artifact}/zip`) });
  if (prepared.descriptor.recordSha256 !== selected.recordSha256 || prepared.descriptor.contentDigest !== selected.contentDigest || prepared.descriptor.source !== selected.source) fail('qualified-selection-changed');
  if (pin) verifyQualificationPin(pin, prepared.descriptor);
  return writeQualifiedStage(prepared);
}
export function writeQualifiedStage(prepared, workflow = '.github/workflows/retained-release.yml') {
  const stage = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), 'vcs-retained-release-'));
  try {
    const descriptor = { ...prepared.descriptor, retention: { workflow, source: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT } };
    const descriptorBytes = json(descriptor);
    writeFileSync(join(stage, 'release.json'), descriptorBytes, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(stage, 'qualified-pages.zip'), prepared.archive, { flag: 'wx', mode: 0o600 });
    return { stage, descriptor, descriptorHash: hash(descriptorBytes), archiveHash: hash(prepared.archive), tag: `vcs-${descriptor.source}` };
  } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
}
export function verifyQualificationPin(pin, descriptor) {
  const keys = ['issuerRun', 'issuerAttempt', 'artifactId', 'source', 'tree', 'recordSha256', 'contentDigest', 'archiveSha256'];
  if (!pin || Object.keys(pin).sort().join(',') !== [...keys].sort().join(',') || !id(pin.issuerRun) || !id(pin.issuerAttempt) || !id(pin.artifactId) || !sha(pin.source) || !sha(pin.tree) || !digest(pin.recordSha256) || !digest(pin.contentDigest) || !digest(pin.archiveSha256)) fail('qualification-pin-invalid');
  for (const [key, actual] of Object.entries({ issuerRun: descriptor.issuerRun, issuerAttempt: descriptor.issuerAttempt, artifactId: descriptor.qualifiedArtifactId, source: descriptor.source, tree: descriptor.tree, recordSha256: descriptor.recordSha256, contentDigest: descriptor.contentDigest, archiveSha256: descriptor.archiveSha256 })) if (String(pin[key]) !== String(actual)) fail(`qualification-pin-mismatch:${key}`);
}
export function verifyReleasePin(pin, retained) {
  const keys = ['tag', 'releaseId', 'tagObjectId', 'descriptorAssetId', 'archiveAssetId', 'descriptorSha256', 'archiveSha256', 'source', 'tree', 'recordSha256', 'contentDigest'];
  if (!pin || Object.keys(pin).sort().join(',') !== [...keys].sort().join(',') || !/^vcs-[a-f0-9]{40}$/.test(pin.tag ?? '') || !id(pin.releaseId) || !id(pin.descriptorAssetId) || !id(pin.archiveAssetId) || !sha(pin.tagObjectId) || !sha(pin.source) || !sha(pin.tree) || ![pin.descriptorSha256, pin.archiveSha256, pin.recordSha256, pin.contentDigest].every(digest)) fail('release-pin-invalid');
  const actual = releasePin(retained);
  for (const key of keys) if (String(pin[key]) !== String(actual[key])) fail(`release-pin-mismatch:${key}`);
}
export function releasePin(retained) {
  if (retained?.status !== 'RETAINED_RELEASE_VERIFIED') fail('retained-release-ineligible');
  return { tag: retained.tag, releaseId: retained.releaseId, tagObjectId: retained.tagObjectId, descriptorAssetId: retained.descriptorAssetId, archiveAssetId: retained.archiveAssetId, descriptorSha256: retained.descriptorSha256, archiveSha256: retained.archiveSha256, source: retained.descriptor.source, tree: retained.descriptor.tree, recordSha256: retained.descriptor.recordSha256, contentDigest: retained.descriptor.contentDigest };
}
export function assertMatchingRetainedRelease(retained, archiveHash, recordSha256) {
  if (retained?.status !== 'RETAINED_RELEASE_VERIFIED' || retained.archiveSha256 !== archiveHash || retained.descriptor?.recordSha256 !== recordSha256) fail('retained-release-conflict');
}
// Operates on a checked stage. Dependencies are injectable so tests exercise the
// actual creation order without creating remote tags or releases.
export function createRetention({ descriptor, descriptorBytes, bytes, descriptorHash, archiveHash, invalidations }, ops) {
  const tag = `vcs-${descriptor.source}`;
  const context = `tag=${tag} current_run=${descriptor.retention.runId} current_attempt=${descriptor.retention.attempt}`;
  const stop = (kind, detail) => fail(`${kind}: ${context} ${detail}; inspect the run, release and tag; manual recovery requires separate authorization`);
  let existing;
  try { existing = ops.lookupRelease(tag); } catch { stop('RETENTION_OUTCOME_UNVERIFIED', 'release metadata unavailable'); }
  if (existing) {
    if (existing.draft === true) {
      const names = Array.isArray(existing.assets) ? existing.assets.map((asset) => asset.name) : [];
      const detail = names.length === 2 && names.includes('release.json') && names.includes('qualified-pages.zip') ? 'complete asset inventory but unpublished draft' : 'draft missing or unexpected assets';
      stop('RETENTION_INCOMPLETE', `release=${existing.id ?? 'unknown'} draft=true ${detail}`);
    }
    let retained;
    try { retained = ops.verifyCompleted(tag); } catch (error) { stop('RETENTION_OUTCOME_UNVERIFIED', `release=${existing.id ?? 'unknown'} draft=${existing.draft} originating run and completed retention or evidence unverified (${error.message}); inspect release.json and its tag binding`); }
    if (!id(String(existing.id)) || retained.releaseId !== String(existing.id)) stop('RETENTION_OUTCOME_UNVERIFIED', 'release identity changed during verification');
    try { assertMatchingRetainedRelease(retained, archiveHash, descriptor.recordSha256); } catch { stop('RETENTION_CONFLICT', `release=${existing.id ?? 'unknown'} archive or record differs`); }
    return { status: 'RETENTION_ALREADY_COMPLETE', tag, releaseId: String(existing.id), deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' };
  }
  let ref;
  try { ref = ops.lookupTag(tag); } catch { stop('RETENTION_OUTCOME_UNVERIFIED', 'tag metadata unavailable'); }
  if (ref) stop('RETENTION_INCOMPLETE', 'annotated tag exists without a release');
  const binding = JSON.stringify({ schemaVersion: 1, descriptorSha256: descriptorHash, archiveSha256: archiveHash, recordSha256: descriptor.recordSha256, retentionRun: descriptor.retention.runId, retentionAttempt: descriptor.retention.attempt });
  let releaseId, publicationAttempted = false;
  try {
    const tagObject = ops.createTag(tag, descriptor.source, binding);
    if (!sha(tagObject.sha) || tagObject.object?.sha !== descriptor.source || tagObject.object?.type !== 'commit') fail('retained-tag-creation-invalid');
    ops.createRef(tag, tagObject.sha);
    const created = ops.createDraft(tag, descriptor);
    if (!id(String(created.id)) || created.tag_name !== tag || created.draft !== true) fail('retained-draft-creation-invalid');
    releaseId = String(created.id);
    ops.uploadAssets(tag);
    const draft = ops.readRelease(releaseId);
    const check = verifyReleaseContents(tag, draft, { singleRun: ops.singleRun, readApi: ops.readApi, download: ops.download, invalidations, draft: true, expectedId: releaseId, expectedDescriptor: descriptorBytes, expectedArchive: bytes, expectedTagObject: tagObject.sha });
    const identities = [check.descriptorAsset.asset, check.archive.asset].map(({ id: assetId, name, size, digest: assetDigest }) => ({ id: String(assetId), name, size, digest: assetDigest }));
    publicationAttempted = true;
    ops.publishDraft(tag);
    const published = ops.readRelease(releaseId);
    const after = verifyReleaseContents(tag, published, { singleRun: ops.singleRun, readApi: ops.readApi, download: ops.download, invalidations, draft: false, expectedId: releaseId, expectedDescriptor: descriptorBytes, expectedArchive: bytes, expectedTagObject: tagObject.sha });
    const current = [after.descriptorAsset.asset, after.archive.asset].map(({ id: assetId, name, size, digest: assetDigest }) => ({ id: String(assetId), name, size, digest: assetDigest }));
    if (JSON.stringify(identities) !== JSON.stringify(current)) fail('retained-release-assets-changed');
    return { status: 'RETENTION_PUBLISHED_PENDING_WORKFLOW', tag, releaseId, deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' };
  } catch (error) {
    stop('RETENTION_OUTCOME_UNVERIFIED', `release=${releaseId ?? 'unknown'} draft=${releaseId ? (publicationAttempted ? 'unknown' : 'expected') : 'unknown'} ${publicationAttempted ? 'publication outcome requires inspection' : 'creation or draft verification could not be established'}: ${error.message}`);
  }
}
function optionalRead(path) {
  const result = spawnSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8' });
  if (result.status === 0) return JSON.parse(result.stdout);
  if (/HTTP 404/.test(result.stderr ?? '')) return null;
  fail('github-metadata-unavailable');
}
export function publish(stage, descriptorHash, archiveHash, singleRun) {
  const { descriptor, descriptorBytes, bytes } = checkedStage(stage, descriptorHash, archiveHash);
  if (descriptor.retention?.source !== process.env.GITHUB_SHA || descriptor.retention?.runId !== process.env.GITHUB_RUN_ID || descriptor.retention?.attempt !== process.env.GITHUB_RUN_ATTEMPT || descriptor.retention?.workflow !== (singleRun ? singleWorkflow : '.github/workflows/retained-release.yml')) fail('retention-provenance-mismatch');
  const invalidations = policy();
  const result = createRetention({ descriptor, descriptorBytes, bytes, descriptorHash, archiveHash, invalidations }, {
    singleRun,
    lookupRelease: (tag) => optionalRead(`releases/tags/${tag}`),
    lookupTag: (tag) => optionalRead(`git/ref/tags/${tag}`),
    verifyCompleted: (tag) => verifyRetainedRelease(tag, { invalidations, singleRun }),
    createTag: (tag, source, binding) => JSON.parse(gh('api', '--method', 'POST', `repos/${repo}/git/tags`, '-f', `tag=${tag}`, '-f', `message=${binding}`, '-f', `object=${source}`, '-f', 'type=commit', '-f', 'tagger[name]=github-actions[bot]', '-f', 'tagger[email]=41898282+github-actions[bot]@users.noreply.github.com').toString('utf8')),
    createRef: (tag, object) => gh('api', '--method', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/tags/${tag}`, '-f', `sha=${object}`),
    createDraft: (tag, d) => JSON.parse(gh('api', '--method', 'POST', `repos/${repo}/releases`, ...(singleRun ? ['-f', `target_commitish=${d.source}`] : []), '-f', `tag_name=${tag}`, '-f', `name=Qualified release ${d.source.slice(0, 12)}`, '-f', `body=Qualified source ${d.source}; payload ${d.contentDigest}.`, '-F', 'draft=true').toString('utf8')),
    uploadAssets: (tag) => gh('release', 'upload', tag, join(stage, 'qualified-pages.zip'), join(stage, 'release.json'), '--repo', repo),
    readRelease: (releaseId) => api(`releases/${releaseId}`), readApi: api,
    download: (asset) => gh('api', '-H', 'Accept: application/octet-stream', `repos/${repo}/releases/assets/${asset}`),
    publishDraft: (tag) => gh('release', 'edit', tag, '--repo', repo, '--draft=false'),
  });
  console.log(JSON.stringify(result));
  return result;
}

function checkIntent(tag, descriptor) {
  const intent = process.env.RELEASE_INTENT;
  if (!['deploy', 'redeploy'].includes(intent)) fail('release-intent-invalid');
  if (intent === 'redeploy') {
    if (!process.env.PRIOR_DEPLOYMENT_RUN) fail('prior-deployment-required');
    verifyPriorDeployment(process.env.PRIOR_DEPLOYMENT_RUN, tag, descriptor.contentDigest, { attempt: process.env.PRIOR_DEPLOYMENT_ATTEMPT });
  } else if (process.env.PRIOR_DEPLOYMENT_RUN || process.env.PRIOR_DEPLOYMENT_ATTEMPT) fail('unexpected-prior-deployment');
}
function stageRelease(tag) {
  const result = verifyRetainedRelease(tag, { invalidations: policy() });
  if (process.env.GITHUB_WORKFLOW_REF?.includes("/deploy-production.yml@") && !process.env.RELEASE_PIN) fail("release-pin-required");
  if (process.env.RELEASE_PIN) verifyReleasePin(JSON.parse(process.env.RELEASE_PIN), result);
  checkIntent(tag, result.descriptor);
  return writeRetainedStage(result);
}
export function writeRetainedStage(result) {
  if (result?.status !== 'RETAINED_RELEASE_VERIFIED') fail('retained-release-ineligible');
  const { tag } = result;
  const stage = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), 'vcs-retained-release-'));
  try {
    const descriptorBytes = json(result.descriptor);
    writeFileSync(join(stage, 'release.json'), descriptorBytes, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(stage, 'qualified-pages.zip'), result.archive, { flag: 'wx', mode: 0o600 });
    execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), join(stage, 'qualified-pages.zip'), join(stage, 'contents')]);
    const descriptorHash = hash(descriptorBytes), archiveHash = hash(result.archive);
    checkedStage(stage, descriptorHash, archiveHash);
    return { stage, tag, descriptor: result.descriptor, descriptorHash, archiveHash, releaseId: result.releaseId, assetId: result.archiveAssetId, tagObjectId: result.tagObjectId };
  } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
}
export async function verifyPackage(stage, descriptorHash, archiveHash, artifactId, { single, readApi = api, download = (artifact, timeout) => readReleaseEvidence(`actions/artifacts/${artifact}/zip`, timeout), job = process.env.GITHUB_JOB, now = Date.now, pause, log } = {}) {
  if (!id(artifactId)) fail('invalid-pages-artifact-id');
  const { descriptor } = checkedStage(stage, descriptorHash, archiveHash);
  const record = JSON.parse(readFileSync(join(stage, 'contents/qualified.json')));
  verifyPinned(join(stage, 'contents/candidate'), record.identity, { sourceCommit: descriptor.source, sourceTree: descriptor.tree }, true);
  const runId = process.env.GITHUB_RUN_ID, attempt = process.env.GITHUB_RUN_ATTEMPT;
  const expectedDigest = process.env.EXPECTED_PACKAGE_DIGEST;
  if (!['prepare', 'deploy'].includes(job)) fail('pages-package-job-unverified');
  const freshUpload = job === 'prepare';
  if (!freshUpload && !/^sha256:[a-f0-9]{64}$/.test(expectedDigest ?? '')) fail('approved-pages-package-digest-required');
  const name = `pages-retained-${runId}-${attempt}`;
  const waits = freshUpload ? FRESH_PACKAGE_WAITS : APPROVED_PACKAGE_WAITS;
  const deadline = now() + (freshUpload ? 120000 : 60000);
  const observe = (read, operation, { visibility404 = false, incomplete } = {}) => observeReleaseRead(read, {
    label: `pages-artifact/${artifactId}/run/${runId}/attempt/${attempt}/${operation}`, waits, deadline, now, pause, log, incomplete,
    retryHttp: (status) => transientReleaseTransport(status) || (freshUpload && visibility404 && status === 404),
  });
  const readMetadata = readApi === api ? (path, timeout) => JSON.parse(readReleaseEvidence(path, timeout)) : readApi;
  const readArtifact = (timeout) => readMetadata(`actions/artifacts/${artifactId}`, timeout);
  const artifact = await observe(readArtifact, 'metadata', { visibility404: true });
  if (String(artifact?.id) !== artifactId || artifact.name !== name || artifact.expired !== false || String(artifact.workflow_run?.id) !== runId || artifact.workflow_run?.head_sha !== process.env.GITHUB_SHA || artifact.workflow_run?.head_branch !== 'main' || !Number.isFinite(Date.parse(artifact.expires_at)) || Date.parse(artifact.expires_at) <= now() || artifact.workflow_run?.repository_id !== 1493477695 || artifact.workflow_run?.head_repository_id !== 1493477695) fail('pages-package-association-mismatch');
  if (!/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '') || !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 || artifact.size_in_bytes > 128 * 1024 * 1024) fail('pages-package-transport-metadata-invalid');
  if (expectedDigest && expectedDigest !== artifact.digest) fail('pages-package-identity-changed');
  let verifyInventory;
  if (single || !freshUpload || process.env.GITHUB_WORKFLOW_REF?.includes('/deploy-production.yml@')) {
    const stageName = single ? `single-qualified-pages-${runId}-${attempt}` : `retained-stage-${runId}-${attempt}`;
    const count = single && !single.qualifiedId ? 1 : 2;
    let stageId = single?.qualifiedId;
    const readInventory = (timeout) => {
      const inventory = readMetadata(`actions/runs/${runId}/artifacts?per_page=100`, timeout);
      const { artifacts, total_count: total } = inventory ?? {};
      const invalid = () => fail('native-publication-artifact-inventory-invalid');
      if (!Array.isArray(artifacts) || total !== artifacts.length || total > count) invalid();
      const names = new Set();
      for (const entry of artifacts) {
        const entryId = String(entry?.id);
        if (!id(entryId) || entry.expired !== false || names.has(entry.name)) invalid();
        names.add(entry.name);
        if (entry.name === name && entryId === artifactId) {
          if ((entry.digest !== undefined && entry.digest !== artifact.digest) ||
              (entry.size_in_bytes !== undefined && entry.size_in_bytes !== artifact.size_in_bytes)) invalid();
          continue;
        }
        if (count === 1 || entry.name !== stageName || entryId === artifactId || (stageId && stageId !== entryId)) invalid();
        stageId = entryId;
      }
      if (total === count) return true;
      if (!freshUpload) invalid();
      return undefined;
    };
    verifyInventory = () => observe(readInventory, 'inventory', { incomplete: freshUpload ? 'expected-artifact-inventory-incomplete' : undefined });
    await verifyInventory();
  }
  if (Date.parse(artifact.expires_at) <= now()) fail('pages-package-expired');
  const bytes = await observe((timeout) => download(artifactId, timeout), 'download', { visibility404: true });
  checkArchive(artifact, bytes);
  const zip = join(stage, 'pages.zip'); writeFileSync(zip, bytes, { flag: 'wx', mode: 0o600 });
  execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), zip, join(stage, 'pages-outer')]);
  if (JSON.stringify(readdirSync(join(stage, 'pages-outer')).sort()) !== JSON.stringify(['artifact.tar'])) fail('unexpected-pages-archive');
  execFileSync('python3', [join(root, 'scripts/release-pages-inspect.py'), join(stage, 'pages-outer/artifact.tar'), join(stage, 'contents/candidate/manifest.json'), join(stage, 'pages-unpacked')]);
  const manifest = JSON.parse(readFileSync(join(stage, 'contents/candidate/manifest.json')));
  const payload = verify(join(stage, 'pages-unpacked'), manifest, { sourceCommit: descriptor.source, sourceTree: descriptor.tree });
  if (payload.contentDigest !== descriptor.contentDigest) fail('pages-package-payload-mismatch');
  checkedStage(stage, descriptorHash, archiveHash);
  verifyPinned(join(stage, 'contents/candidate'), record.identity, { sourceCommit: descriptor.source, sourceTree: descriptor.tree }, true);
  if (!freshUpload) {
    await verifyInventory();
    // A later successful download does not extend the approved identity or expiry.
    const current = await observe(readArtifact, 'final-metadata');
    if (current?.id !== artifact.id || current.name !== name || current.digest !== expectedDigest ||
        current.size_in_bytes !== artifact.size_in_bytes || current.expired !== false ||
        current.expires_at !== artifact.expires_at || Date.parse(current.expires_at) <= now() ||
        current.workflow_run?.id !== artifact.workflow_run.id ||
        ['head_sha', 'head_branch', 'repository_id', 'head_repository_id'].some((key) => current.workflow_run[key] !== artifact.workflow_run[key])) fail('pages-package-identity-changed');
  }
  evidenceTimeout(deadline, now);
  if (Date.parse(artifact.expires_at) <= now()) fail('pages-package-expired');
  return { artifactId, name, transportDigest: artifact.digest, payload, descriptor };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2]; invocation(mode);
    if (mode === 'prepare' || mode === 'stage') {
      const r = mode === 'prepare' ? prepare() : stageRelease(process.env.RELEASE_TAG);
      for (const [key, value] of Object.entries({ stage: r.stage, tag: r.tag, descriptor_hash: r.descriptorHash, archive_hash: r.archiveHash, source: r.descriptor.source, source_tree: r.descriptor.tree, record_hash: r.descriptor.recordSha256, content_digest: r.descriptor.contentDigest })) output(key, value);
      if (mode === 'stage') { output('release_id', r.releaseId); output('asset_id', r.assetId); output('tag_object_id', r.tagObjectId); }
      console.log(JSON.stringify({ status: mode === 'prepare' ? 'QUALIFIED_RETENTION_PREPARED' : 'RETAINED_RELEASE_VERIFIED', tag: r.tag, source: r.descriptor.source, contentDigest: r.descriptor.contentDigest, deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' }));
    } else if (mode === 'restore') {
      const stage = stagePath(process.env.RETENTION_STAGE);
      const { descriptor } = checkedStage(stage, process.env.DESCRIPTOR_HASH, process.env.ARCHIVE_HASH);
      const retained = verifyRetainedRelease(process.env.RELEASE_TAG, { invalidations: policy() });
      if (retained.archiveSha256 !== process.env.ARCHIVE_HASH || retained.descriptorSha256 !== process.env.DESCRIPTOR_HASH || retained.releaseId !== process.env.RELEASE_ID || retained.archiveAssetId !== process.env.RELEASE_ASSET_ID || retained.tagObjectId !== process.env.TAG_OBJECT_ID || retained.descriptor.recordSha256 !== descriptor.recordSha256 || retained.descriptor.source !== descriptor.source) fail('retained-selection-changed');
      if (process.env.GITHUB_WORKFLOW_REF?.includes("/deploy-production.yml@") && !process.env.RELEASE_PIN) fail("release-pin-required");
      if (process.env.RELEASE_PIN) verifyReleasePin(JSON.parse(process.env.RELEASE_PIN), retained);
      checkIntent(process.env.RELEASE_TAG, descriptor);
      execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), join(stage, 'qualified-pages.zip'), join(stage, 'contents')]);
    } else if (mode === 'validate-recovery') {
      if (!process.env.RECOVERY || process.env.RECOVERY.length > 3000) fail('recovery-request-invalid');
      validateRecoveryRequest(JSON.parse(process.env.RECOVERY), process.env.RELEASE_TAG, process.env.CONTENT_DIGEST);
      console.log('RECOVERY_REQUEST_BOUND_NOT_AUTHORIZED');
    } else if (mode === 'verify-environment') {
      console.log(JSON.stringify(verifyPublicationEnvironment({ runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT })));
    } else if (mode === 'publish') publish(stagePath(process.env.RETENTION_STAGE), process.env.DESCRIPTOR_HASH, process.env.ARCHIVE_HASH);
    else if (mode === 'reconcile') {
      const run = process.env.GITHUB_RUN_ID, attempt = process.env.GITHUB_RUN_ATTEMPT;
      const inventory = api(`actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`);
      const name = `Publish ${process.env.RELEASE_TAG} / ${process.env.CONTENT_DIGEST}`;
      if (!Array.isArray(inventory.jobs) || inventory.total_count !== inventory.jobs.length) fail('deployment-job-inventory-invalid');
      const jobs = inventory.jobs.filter((job) => job.name === name && String(job.run_id) === run && String(job.run_attempt) === attempt && job.status === 'in_progress');
      if (jobs.length !== 1 || !id(String(jobs[0].id))) fail('deployment-current-job-unverified');
      let recovery, publicProof;
      if (process.env.RECOVERY) {
        if (process.env.RECOVERY.length > 3000) fail('recovery-request-too-large');
        recovery = validateRecoveryRequest(JSON.parse(process.env.RECOVERY), process.env.RELEASE_TAG, process.env.CONTENT_DIGEST);
        publicProof = await verifyRecoveryPublicState(recovery);
        invocation(mode); // Stop if main moved while public-state evidence was collected.
        const selected = verifyRetainedRelease(process.env.RELEASE_TAG, { invalidations: policy() });
        if (selected.releaseId !== process.env.RELEASE_ID || selected.archiveAssetId !== process.env.RELEASE_ASSET_ID || selected.tagObjectId !== process.env.TAG_OBJECT_ID || selected.descriptorSha256 !== process.env.DESCRIPTOR_HASH || selected.archiveSha256 !== process.env.ARCHIVE_HASH || selected.descriptor.contentDigest !== process.env.CONTENT_DIGEST) fail('recovery-selected-release-changed');
      }
      const readLog = (jobId, step) => gh('api', '--allow-escape-sequences', '-H', 'X-GitHub-Api-Version: 2026-03-10', `repos/${repo}/actions/jobs/${jobId}/steps/${step}/logs`).toString('utf8');
      const result = verifyPreviousPagesOutcome(run, { currentJob: String(jobs[0].id), recovery, selectedTag: process.env.RELEASE_TAG, selectedDigest: process.env.CONTENT_DIGEST, publicProof, readLog });
      invocation(mode); // Recheck current policy after the incident metadata reads.
      console.log(JSON.stringify(result));
    }
    else if (mode === 'recheck') checkedStage(stagePath(process.env.RETENTION_STAGE), process.env.DESCRIPTOR_HASH, process.env.ARCHIVE_HASH);
    else if (mode === 'verify-package') { const result = await verifyPackage(stagePath(process.env.RETENTION_STAGE), process.env.DESCRIPTOR_HASH, process.env.ARCHIVE_HASH, process.env.PAGES_ARTIFACT_ID); invocation(mode); output('package_digest', result.transportDigest); output('file_count', result.payload.fileCount); output('payload_size', result.payload.size); console.log(JSON.stringify(result)); }
    else fail('unknown-retained-workflow-mode');
  } catch (error) { console.error(`RETAINED_RELEASE_FAILED: ${error.message}`); process.exitCode = 1; }
}
