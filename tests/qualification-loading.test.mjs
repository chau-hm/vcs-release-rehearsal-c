// Real ESM evaluation in child processes. The local Git transport reads real objects.
// No successful HTTP response is simulated; the positive route stops on its first API read.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = 'chau-hm/vcs-release-rehearsal-c';
const root = fileURLToPath(new URL('../', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const hook = `
import cp from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
for (const method of ['execFileSync','spawnSync']) {
  const original = cp[method];
  cp[method] = (command, args, options) => {
    if (command === 'gh') throw Error('local-control-stopped-at-api:' + args.at(-1));
    if (command === 'git' && args[0] === 'ls-remote') {
      if (args.join(' ') !== 'ls-remote --heads origin refs/heads/main') throw Error('unexpected-git-remote-read');
      args = ['ls-remote','--heads',process.env.CONTROL_GIT_OBJECTS,'refs/heads/main'];
    }
    return original(command,args,options);
  };
}
syncBuiltinESMExports();
registerHooks({load(url,context,next) {
 const result = next(url,context);
 if (url.endsWith('/release-artifact-qualify.mjs')) {
   const at = 'await verifyReleaseBContract();';
   if (!String(result.source).includes(at)) throw Error('gate marker missing');
   return {...result,source:String(result.source).replace(at, at + 'console.log("canonical gate passed");')};
 }
 for (const file of ['rq1a-source-profile','release-candidate-eligibility','release-artifact-preflight']) {
   if (url.endsWith('/' + file + '.mjs')) return {...result,source:'console.log("evaluated ' + file + '");\\n' + result.source};
 }
 return result;
}});
`;
test('approved gate precedes profile evaluation and the real exact-candidate preflight', () => {
  const temp = mkdtempSync(join(tmpdir(), 'r1-qsp-control-'));
  const clone = join(temp, 'fixture');
  try {
    git(temp, 'clone', '--quiet', '--local', '--no-hardlinks', root, clone);
    git(clone, 'remote', 'set-url', 'origin', 'https://github.com/' + repo + '.git');
    const source = git(clone, 'rev-parse', 'HEAD');
    const invoke = (args = ['scripts/release-artifact-qualify.mjs', source, '1','1','1','1','1'], env = {}) =>
      spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), ...args], {
        cwd: clone, encoding:'utf8', env:{...process.env, CONTROL_GIT_OBJECTS: root, ...env},
      });
    const positive = invoke();
    assert.equal(positive.status, 1);
    assert.match(positive.stderr, /local-control-stopped-at-api:repos\/chau-hm\/vcs-release-rehearsal-c\/actions\/runs\/1\/attempts\/1/);
    assert.deepEqual(positive.stdout.trim().split('\n'), ['canonical gate passed','evaluated rq1a-source-profile','evaluated release-candidate-eligibility','evaluated release-artifact-preflight']);
    const wrongSource = invoke(['scripts/release-artifact-qualify.mjs','0'.repeat(40),'1','1','1','1','1']);
    assert.match(wrongSource.stderr, /source commit unavailable/);
    assert.doesNotMatch(wrongSource.stderr, /local-control-stopped-at-api/);
    const wrongWorkflow = invoke(['scripts/qualified-artifact-issuer.mjs'], {GITHUB_WORKFLOW_REF: repo + '/.github/workflows/pages.yml@refs/heads/main', GITHUB_REPOSITORY:repo, GITHUB_REF:'refs/heads/main', GITHUB_EVENT_NAME:'workflow_dispatch', GITHUB_SHA:source, GITHUB_WORKFLOW_SHA:source, GITHUB_RUN_ID:'1', GITHUB_RUN_ATTEMPT:'1'});
    assert.match(wrongWorkflow.stderr,/qualified-issuer-untrusted-invocation/);
    assert.equal(wrongWorkflow.stdout,'');
    git(clone,'remote','set-url','origin','https://example.invalid/untrusted.git');
    const wrongRepo = invoke();
    assert.match(wrongRepo.stderr,/release-orchestration-remote-mismatch/);
    assert.equal(wrongRepo.stdout,'');
    git(clone,'remote','set-url','origin','https://github.com/' + repo + '.git');
    for (const path of ['scripts/rq1a-source-profile.mjs','scripts/release-artifact-preflight.mjs','scripts/rehearsal-enrollment.json','scripts/fixture-history.mjs']) {
      const file = resolve(clone,path);
      const original = readFileSync(file);
      git(clone,'update-index','--assume-unchanged',path);
      writeFileSync(file,"throw Error('unreviewed bytes executed');\n");
      assert.equal(git(clone,'diff','--name-only','HEAD','--',path),'');
      for (const missing of [false,true]) {
        if (missing) rmSync(file);
        const result = invoke();
        assert.equal(result.status,1);
        assert.ok(result.stderr.includes('release-orchestration-not-canonical:' + path),result.stderr);
        assert.equal(result.stdout,'');
      }
      writeFileSync(file,original);
      git(clone,'update-index','--no-assume-unchanged',path);
    }
  } finally { rmSync(temp,{recursive:true,force:true}); }
});

test('only an entire reviewed source tuple is accepted', async () => {
  const { PROFILE_PATHS, reviewedSourceProfile } = await import('../scripts/rq1a-source-profile.mjs');
  const enrollment = JSON.parse(readFileSync(join(root,'scripts/rehearsal-enrollment.json')));
  for (const expected of enrollment.profiles) {
    const actual = Object.fromEntries(PROFILE_PATHS.map(path => [path,git(root,'rev-parse',expected.commit + ':' + path)]));
    assert.equal(reviewedSourceProfile(actual).commit,expected.commit);
    for (const path of PROFILE_PATHS) {
      assert.throws(() => reviewedSourceProfile({...actual,[path]:'0'.repeat(40)}), /unreviewed fixture source-profile tuple/);
    }
  }
  assert.ok(enrollment.profiles.length >= 2, 'at least two distinct reviewed source tuples required');
  const [first, second] = enrollment.profiles;
  const differences = PROFILE_PATHS.filter(path => first.blobs[path] !== second.blobs[path]);
  assert.ok(differences.length >= 2, 'reviewed variants must exercise a correlated change');
  assert.throws(() => reviewedSourceProfile({...first.blobs, [differences[0]]:second.blobs[differences[0]]}), /unreviewed fixture source-profile tuple/);
  const { parseMarker } = await import('../fixture/model.ts');
  for (const marker of ['unsupported\n','A\nB\n','SEED','B\r\n']) assert.throws(() => parseMarker(marker));
});
