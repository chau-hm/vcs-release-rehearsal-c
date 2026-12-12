import { execFileSync } from 'node:child_process';

export const repository = 'chau-hm/vcs-release-rehearsal-c';
export const publicUrl = 'https://chau-hm.github.io/vcs-release-rehearsal-c/';
export const environmentId = 30493041118;
export const workflows = Object.freeze({
  '.github/workflows/qualified-artifact.yml': 450692225,
  '.github/workflows/retained-release.yml': 450692230,
  '.github/workflows/deploy-production.yml': 450692215,
  '.github/workflows/release-single.yml': 450692227,
});

export function trustedWriterRun(run) {
  return Object.hasOwn(workflows, run.path) && run.workflow_id === workflows[run.path] &&
    [run.repository, run.head_repository].every(repo => repo?.full_name === repository &&
      repo.id === 1493477695 && repo.owner?.id === 26915666);
}

export function assertPagesDestination(pages) {
  if (pages?.html_url !== publicUrl || pages.build_type !== 'workflow' || pages.cname !== null) {
    throw Error('rehearsal-pages-destination-mismatch');
  }
}

export function assertCurrentWriter(path, readApi, env = process.env) {
  if (env.GITHUB_REPOSITORY_ID !== '1493477695' || env.GITHUB_REPOSITORY_OWNER_ID !== '26915666' ||
      env.GITHUB_REPOSITORY !== repository || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.GITHUB_SERVER_URL !== 'https://github.com' || env.GITHUB_API_URL !== 'https://api.github.com' ||
      env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_WORKFLOW_REF !== `${repository}/${path}@refs/heads/main` ||
      env.GITHUB_WORKFLOW_SHA !== env.GITHUB_SHA || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
      !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID) || !Object.hasOwn(workflows, path)) throw Error('rehearsal-writer-context-mismatch');
  const run = readApi(`actions/runs/${env.GITHUB_RUN_ID}/attempts/1`);
  if (!trustedWriterRun(run) || run.path !== path || String(run.id) !== env.GITHUB_RUN_ID ||
      run.run_attempt !== 1 || run.head_sha !== env.GITHUB_SHA || run.head_branch !== 'main' ||
      run.event !== 'workflow_dispatch' || run.status !== 'in_progress' || run.conclusion !== null) throw Error('rehearsal-writer-run-mismatch');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (git('remote', 'get-url', 'origin') !== `https://github.com/${repository}.git` ||
      git('remote', 'get-url', '--push', 'origin') !== `https://github.com/${repository}.git` ||
      git('rev-parse', 'HEAD') !== env.GITHUB_SHA || git('rev-parse', 'refs/remotes/origin/main') !== env.GITHUB_SHA ||
      git('status', '--porcelain') || git('ls-remote', '--heads', 'origin', 'refs/heads/main') !==
        env.GITHUB_SHA + '\trefs/heads/main') throw Error('rehearsal-writer-checkout-mismatch');
}
