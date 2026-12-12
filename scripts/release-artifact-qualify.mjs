import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = /^[a-f0-9]{40}$/;
export const ENROLLMENT_PATH = 'scripts/rehearsal-enrollment.json';
export const RELEASE_B_PATHS = [
  'scripts/release-artifact-preflight.mjs', 'scripts/release-artifact-transport.mjs',
  'scripts/release-candidate-eligibility.mjs', 'scripts/rq1a-source-profile.mjs',
  'scripts/extract-pages-artifact.py', 'scripts/pages-artifact.mjs',
];
export const ORCHESTRATION_PATHS = [
  ENROLLMENT_PATH, 'scripts/release-artifact-qualify.mjs', 'scripts/qualified-artifact-issuer.mjs',
  'scripts/qualified-artifact-verify.mjs', 'scripts/release-run-identity.mjs', 'scripts/rehearsal-writer-target.mjs', 'scripts/rehearsal-seed.mjs', '.github/workflows/qualified-artifact.yml',
  'scripts/fixture-browser.mjs', 'scripts/fixture-history.mjs', 'scripts/fixture-content.mjs',
  'package.json', 'package-lock.json', 'fixture/model.ts',
];
const git = async (args, cwd = root, allowFailure = false) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  const response = { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  if (!allowFailure && response.status !== 0) throw new Error(`git-${args[0]}-failed:${response.stderr.slice(-1000)}`);
  return allowFailure ? response : response.stdout;
};

export async function verifyReleaseBContract({ runGit = git, repositoryRoot = root, singleIssuer = false } = {}) {
  const origin = await runGit(["remote", "get-url", "origin"], repositoryRoot, true);
  if (origin.status !== 0 || !["https://github.com/chau-hm/vcs-release-rehearsal-c.git", "git@github.com:chau-hm/vcs-release-rehearsal-c.git"].includes(origin.stdout.trim())) throw new Error("release-orchestration-remote-mismatch");
  const remote = await runGit(["ls-remote", "--heads", "origin", "refs/heads/main"], repositoryRoot, true);
  const local = await runGit(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], repositoryRoot, true);
  const refs = remote.stdout.trim().split(/\s+/);
  if (remote.status !== 0 || local.status !== 0 || !sha.test(refs[0] ?? "") || refs[1] !== "refs/heads/main" || local.stdout.trim() !== refs[0]) throw new Error("release-orchestration-main-stale");
  const canonical = async (path) => {
    const onMain = await runGit(['rev-parse', '--verify', `refs/remotes/origin/main:${path}`], repositoryRoot, true);
    const tracked = await runGit(['rev-parse', '--verify', `HEAD:${path}`], repositoryRoot, true);
    const actual = await runGit(['hash-object', '--no-filters', '--', path], repositoryRoot, true);
    const unchanged = await runGit(['diff', '--quiet', 'HEAD', '--', path], repositoryRoot, true);
    if (![onMain, tracked, actual, unchanged].every(result => result.status === 0) ||
        !sha.test(onMain.stdout.trim()) || onMain.stdout.trim() !== tracked.stdout.trim() ||
        tracked.stdout.trim() !== actual.stdout.trim() || !lstatSync(join(repositoryRoot, path)).isFile())
      throw Error(`release-orchestration-not-canonical:${path}`);
  };
  for (const path of [...ORCHESTRATION_PATHS, ...(singleIssuer ? ['scripts/release-single.mjs', '.github/workflows/release-single.yml'] : [])]) await canonical(path);
  const enrollment = JSON.parse(readFileSync(join(repositoryRoot, ENROLLMENT_PATH), 'utf8'));
  if (enrollment.version !== 1 || !sha.test(enrollment.toolingCommit ?? '') || !enrollment.releaseB ||
      Object.keys(enrollment.releaseB).length !== RELEASE_B_PATHS.length ||
      RELEASE_B_PATHS.some(path => !sha.test(enrollment.releaseB[path] ?? ''))) throw Error('invalid-reviewed-release-b-enrollment');
  for (const [path, expected] of Object.entries(enrollment.releaseB)) {
    await canonical(path);
    const enrolled = await runGit(['rev-parse', '--verify', `${enrollment.toolingCommit}:${path}`], repositoryRoot, true);
    const tracked = await runGit(['rev-parse', '--verify', `HEAD:${path}`], repositoryRoot, true);
    if (enrolled.status !== 0 || enrolled.stdout.trim() !== expected ||
        tracked.status !== 0 || tracked.stdout.trim() !== expected) throw Error(`release-b-reviewed-contract-not-integrated:${path}`);
  }
}

function run(...args) {
  return execFileSync(...args);
}

export async function qualifyCandidate(ids, { preflight, candidateDirectory, command = run } = {}) {
  if (!Array.isArray(ids) || ids.length !== 6 || !sha.test(ids[0]) || !ids.slice(1).every(id => /^[1-9][0-9]{0,15}$/.test(id))) throw Error('qualification-identifiers-invalid');
  const { runPreflight, checkArchive } = await import('./release-artifact-preflight.mjs');
  const { verifyPinned } = await import('./pages-artifact.mjs');
  const candidate = await (preflight ?? runPreflight)(ids);
  const [source, ciId, ciAttempt, producerId, producerAttempt, artifactId] = ids;
  if (candidate.status !== 'RELEASE_PREFLIGHT_VERIFIED' || candidate.qualification !== 'RELEASE_QUALIFICATION_PENDING' ||
      candidate.deployment !== 'NOT_DEPLOYED' || candidate.repository !== 'chau-hm/vcs-release-rehearsal-c' ||
      candidate.source !== source || !sha.test(candidate.tree) || candidate.identity.sourceTree !== candidate.tree ||
      candidate.identity.sourceCommit !== source || candidate.ci.runId !== ciId || candidate.ci.attempt !== Number(ciAttempt) ||
      candidate.producer.runId !== producerId || candidate.producer.attempt !== Number(producerAttempt) || candidate.artifact.id !== artifactId) throw Error('qualification-preflight-identity-mismatch');
  const temp = mkdtempSync(join(tmpdir(), 'rehearsal-source-qualification-'));
  try {
    const directory = candidateDirectory ?? join(temp, 'candidate');
    if (!candidateDirectory) {
      const bytes = command('gh', ['api', `repos/chau-hm/vcs-release-rehearsal-c/actions/artifacts/${artifactId}/zip`], { maxBuffer: 128 * 1024 * 1024 });
      checkArchive({ digest: candidate.artifact.transportDigest, size_in_bytes: candidate.artifact.transportSize }, bytes);
      const zip = join(temp, 'candidate.zip');
      writeFileSync(zip, bytes, { flag: 'wx', mode: 0o600 });
      command('python3', [join(root, 'scripts/extract-pages-artifact.py'), zip, directory]);
    }
    const verify = () => verifyPinned(directory, candidate.identity, { sourceCommit: source, sourceTree: candidate.tree }, true);
    verify();
    const evidence = (script, ...args) => {
      const path = join(temp, script + '.json');
      command(process.execPath, [join(root, 'scripts', script + '.mjs'), ...args, path], { cwd: root });
      return JSON.parse(readFileSync(path));
    };
    const history = evidence('fixture-history', source);
    const browser = evidence('fixture-browser', join(directory, 'payload'), source);
    const marker = command('git', ['show', `${source}:fixture/marker.txt`], { cwd: root, encoding: 'utf8' }).trimEnd();
    if (history.status !== 'SYNTHETIC_FIXTURE_HISTORY_VERIFIED' || history.source !== source || history.tree !== candidate.tree ||
        !Array.isArray(history.changedPaths) || !history.changedPaths.includes('fixture/marker.txt') ||
        !Array.isArray(history.history) || history.history.at(-1)?.contentDigest !== candidate.identity.contentDigest ||
        history.history.at(-1)?.marker !== marker || history.marker !== marker ||
        browser.status !== 'SYNTHETIC_FIXTURE_BROWSER_VERIFIED' || browser.source !== source || browser.marker !== marker ||
        browser.contentDigest !== candidate.identity.contentDigest || !Array.isArray(browser.css) || !browser.css.length)
      throw Error('qualification-synthetic-evidence-mismatch');
    verify();
    const remote = (await git(['ls-remote', '--heads', 'origin', 'refs/heads/main'])).trim().split(/\s+/);
    if (remote[0] !== candidate.main || remote[1] !== 'refs/heads/main') throw Error('qualification-main-moved');
    return { schemaVersion: 1, status: 'RELEASE_HISTORICALLY_QUALIFIED', historicalDecision: 'QUALIFIED',
      deploymentAuthorization: 'NOT_GRANTED', deployment: 'NOT_DEPLOYED', pagesArtifactBuilds: 0, candidate,
      qualification: { mode: 'synthetic-exact-source', source, tree: candidate.tree, profileCommit: candidate.profileCommit, history, browser } };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (resolve(process.cwd()) !== root) throw Error('qualification-must-run-from-repository-root');
    await verifyReleaseBContract();
    console.log(JSON.stringify(await qualifyCandidate(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error('RELEASE_QUALIFICATION_FAILED', error.message);
    process.exitCode = 1;
  }
}
