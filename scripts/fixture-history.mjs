import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { expectedInventory, git, sourceMarker } from './fixture-content.mjs';
import { contentDigest } from './pages-artifact.mjs';

const source = process.argv[2] ?? git('rev-parse', 'HEAD');
const marker = sourceMarker(source);
const history = [];
const changedPaths = new Set();
let introduced = false;
for (const commit of git('rev-list', '--reverse', '--first-parent', source).split('\n')) {
  const ancestors = git('rev-list', '--parents', '-1', commit).split(' ');
  const diff = ancestors.length > 1 ? [ancestors[1], commit] : ['--root', commit];
  const paths = execFileSync('git', ['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', ...diff], { encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const path of paths) changedPaths.add(path);
  if (!git('ls-tree', commit, '--', 'fixture/marker.txt')) {
    if (introduced) throw Error('Fixture marker disappeared from source history');
    continue;
  }
  introduced = true;
  const variant = sourceMarker(commit);
  const digest = contentDigest(expectedInventory(variant));
  if (history.at(-1)?.marker !== variant) history.push({ commit, marker: variant, contentDigest: digest });
}
if (history[0]?.marker !== 'SEED' || history.at(-1).marker !== marker) throw Error('Invalid fixture marker history');
const receipt = { status: 'SYNTHETIC_FIXTURE_HISTORY_VERIFIED', source, tree: git('rev-parse',source+'^{tree}'), marker, changedPaths: [...changedPaths].sort(), history };
if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(receipt) + '\n', { flag: 'wx' });
console.log(JSON.stringify(receipt));
