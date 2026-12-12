import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qualifyCandidate, verifyReleaseBContract } from './release-artifact-qualify.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'chau-hm/vcs-release-rehearsal-c';
const hash = (data) => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const json = (data) => Buffer.from(`${JSON.stringify(data, null, 2)}\n`);
const id = (value) => /^[1-9][0-9]{0,15}$/.test(value ?? '');

export async function issueQualifiedArtifact(ids, { preflight, qualify = qualifyCandidate, issuerWorkflow = '.github/workflows/qualified-artifact.yml',
  download = (artifactId) => execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${artifactId}/zip`], { maxBuffer: 128 * 1024 * 1024 }),
  tempRoot = process.env.RUNNER_TEMP } = {}) {
  if (!Array.isArray(ids) || ids.length !== 6 || !/^[a-f0-9]{40}$/.test(ids[0] ?? '') || !ids.slice(1).every(id)) throw new Error('qualified-issuer-invalid-identifiers');
  if (issuerWorkflow === '.github/workflows/release-single.yml') {
    if (process.env.GITHUB_RUN_ATTEMPT !== '1' || process.env.GITHUB_SHA !== ids[0] ||
        ids[1] !== ids[3] || ids[2] !== ids[4]) throw new Error('qualified-issuer-single-selection');
  } else if (issuerWorkflow !== '.github/workflows/qualified-artifact.yml') throw new Error('qualified-issuer-workflow');
  const { runPreflight, checkArchive } = await import('./release-artifact-preflight.mjs');
  const { verifyPinned } = await import('./pages-artifact.mjs');
  const candidate = await (preflight ?? runPreflight)(ids);
  if (candidate?.status !== 'RELEASE_PREFLIGHT_VERIFIED' || candidate.source !== ids[0] || candidate.artifact?.id !== ids[5]) throw Error('qualified-issuer-preflight-mismatch');
  const paths = ['scripts/fixture-history.mjs', 'scripts/fixture-browser.mjs', '.github/workflows/pages.yml'];
  const blobs = Object.fromEntries(paths.map(path => [path, git('rev-parse', `${candidate.source}:${path}`)]));
  const stage = mkdtempSync(join(realpathSync(tempRoot), 'vcs-qualified-'));
  try {
    const archive = download(ids[5]);
    checkArchive({ size_in_bytes: candidate.artifact.transportSize, digest: candidate.artifact.transportDigest }, archive);
    const zip = join(stage, 'candidate.zip');
    writeFileSync(zip, archive, { flag: 'wx', mode: 0o600 });
    execFileSync('python3', [join(root, 'scripts/extract-pages-artifact.py'), zip, join(stage, 'candidate')]);
    rmSync(zip);
    verifyPinned(join(stage, 'candidate'), candidate.identity, { sourceCommit: candidate.source, sourceTree: candidate.tree }, true);
    const qualification = await qualify(ids, { preflight: async () => candidate, candidateDirectory: join(stage, 'candidate') });
    const details = qualification.qualification.browser;
    const browserBytes = json(details);
    const browserEvidence = { status: details.status, source: details.source, tree: candidate.tree,
      marker: details.marker, contentDigest: details.contentDigest, detailsSha256: hash(browserBytes) };
    writeFileSync(join(stage, 'browser-evidence.json'), browserBytes, { flag: 'wx', mode: 0o600 });
    if (qualification?.status !== 'RELEASE_HISTORICALLY_QUALIFIED' || qualification.deploymentAuthorization !== 'NOT_GRANTED' || qualification.deployment !== 'NOT_DEPLOYED' || qualification.candidate?.artifact?.id !== ids[5]) throw new Error('qualified-issuer-qualification-incomplete');
    verifyPinned(join(stage, 'candidate'), candidate.identity, { sourceCommit: candidate.source, sourceTree: candidate.tree }, true);
    const evidence = json(qualification);
    const record = { schemaVersion: 1, status: 'ARTIFACT_QUALIFIED', repository: repo, source: candidate.source, tree: candidate.tree,
      candidate: candidate.artifact, identity: candidate.identity, ci: candidate.ci, producer: candidate.producer, sourcePolicy: blobs,
      historicalDecision: qualification.historicalDecision, historicalEvidenceSha256: hash(evidence), browserEvidence,
      issuer: { workflow: issuerWorkflow, source: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT },
      qualifiedAt: new Date().toISOString(), deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED' };
    writeFileSync(join(stage, 'qualification.json'), evidence, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(stage, 'qualified.json'), json(record), { flag: 'wx', mode: 0o600 });
    return { stage, record };
  } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.cwd() !== root || process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_WORKFLOW_REF !== `${repo}/.github/workflows/qualified-artifact.yml@refs/heads/main` || process.env.GITHUB_WORKFLOW_SHA !== process.env.GITHUB_SHA || !id(process.env.GITHUB_RUN_ID) || !id(process.env.GITHUB_RUN_ATTEMPT) || git('rev-parse', 'HEAD') !== process.env.GITHUB_SHA || git('rev-parse', 'refs/remotes/origin/main') !== process.env.GITHUB_SHA) throw new Error('qualified-issuer-untrusted-invocation');
    await verifyReleaseBContract();
    const { assertCurrentWriter } = await import('./rehearsal-writer-target.mjs');
    assertCurrentWriter('.github/workflows/qualified-artifact.yml', path => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`])));
    const ids = ['SOURCE_SHA', 'CI_RUN', 'CI_ATTEMPT', 'PRODUCER_RUN', 'PRODUCER_ATTEMPT', 'ARTIFACT_ID'].map((name) => process.env[name]);
    const { stage } = await issueQualifiedArtifact(ids);
    try { appendFileSync(process.env.GITHUB_OUTPUT, `stage=${stage}\n`); }
    catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
    console.log('Artifact qualified; deployment authorization NOT_GRANTED.');
  } catch (error) { console.error(`QUALIFICATION_FAILED: ${error.message}`); process.exitCode = 1; }
}
