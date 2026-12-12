// Offline only. Review output and commit it separately from these source operands.
import { execFileSync } from 'node:child_process';
import { RELEASE_B_PATHS } from './release-artifact-qualify.mjs';
import { PROFILE_PATHS } from './rq1a-source-profile.mjs';
const args = process.argv.slice(2);
if (args.length < 2 || !args.every(commit => /^[0-9a-f]{40}$/.test(commit))) throw Error('expected exact tooling commit followed by exact source-profile commits');
const [toolingCommit, ...sources] = args;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const blobs = (commit, paths) => Object.fromEntries(paths.map(path => {
  const oid = git('rev-parse', '--verify', commit + ':' + path);
  if (git('cat-file', '-t', oid) !== 'blob') throw Error('missing pinned source file ' + path);
  return [path, oid];
}));
for (const commit of args) {
  if (git('rev-parse', '--verify', commit + '^{commit}') !== commit) throw Error('expected committed fixture history');
  git('merge-base', '--is-ancestor', commit, toolingCommit);
}
const profiles = sources.map(commit => ({ commit, blobs: blobs(commit, PROFILE_PATHS) }));
if (new Set(profiles.map(item => JSON.stringify(item.blobs))).size !== profiles.length) throw Error('duplicate whole source profile');
console.log(JSON.stringify({ version: 1, toolingCommit, releaseB: blobs(toolingCommit, RELEASE_B_PATHS), profiles }, null, 2));
