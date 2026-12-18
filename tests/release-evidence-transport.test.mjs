import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubReadStatus, readPagesLog, readReleaseEvidence } from '../scripts/retained-release.mjs';

const repo = 'chau-hm/vcs-release-rehearsal-c';

function withGh(mode, callback) {
  const dir = mkdtempSync(join(tmpdir(), 'vcs-r2f4-gh-'));
  const oldPath = process.env.PATH;
  const oldLog = process.env.R2F4_ARGV_LOG;
  const oldMode = process.env.R2F4_RESPONSE;
  const log = join(dir, 'argv.jsonl');
  const gh = join(dir, 'gh');
  writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.R2F4_ARGV_LOG, JSON.stringify(args) + '\\n');
if (args.at(-1) === 'repos/${repo}/' || process.env.R2F4_RESPONSE === '404') {
 process.stderr.write('gh: Not Found (HTTP 404)\\n');
 process.exit(1);
}
if (process.env.R2F4_RESPONSE === 'timeout') setTimeout(() => process.stdout.write('late'), 4000);
else if (process.env.R2F4_RESPONSE === 'check-auth') process.stdout.write(process.env.GH_TOKEN === 'r2f4-synthetic-test-token' ? 'auth-present' : 'auth-missing');
else if (process.env.R2F4_RESPONSE === 'binary') process.stdout.write(Buffer.from('00ff0a7f', 'hex'));
else process.stdout.write(process.env.R2F4_RESPONSE || 'root-ok');
`);
  chmodSync(gh, 0o700);
  process.env.PATH = dir + ':' + oldPath;
  process.env.R2F4_ARGV_LOG = log;
  process.env.R2F4_RESPONSE = mode;
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  try { return callback(calls); }
  finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldLog === undefined) delete process.env.R2F4_ARGV_LOG; else process.env.R2F4_ARGV_LOG = oldLog;
    if (oldMode === undefined) delete process.env.R2F4_RESPONSE; else process.env.R2F4_RESPONSE = oldMode;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('release gh transport uses the exact root and preserves repository-relative requests', () => withGh('', (calls) => {
  assert.equal(readReleaseEvidence('').toString('utf8'), 'root-ok');
  readReleaseEvidence('deployments');
  readReleaseEvidence('deployments?environment=github-pages&per_page=100');
  assert.deepEqual(calls(), [
    ['api', '--method', 'GET', `repos/${repo}`],
    ['api', '--method', 'GET', `repos/${repo}/deployments`],
    ['api', '--method', 'GET', `repos/${repo}/deployments?environment=github-pages&per_page=100`],
  ]);
}));

test('release gh transport inherits the synthetic authentication context', () => withGh('check-auth', (calls) => {
  const previousToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'r2f4-synthetic-test-token';
  try {
    assert.equal(readReleaseEvidence('deployments').toString('utf8'), 'auth-present');
    assert.equal(calls().length, 1);
  } finally {
    if (previousToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = previousToken;
  }
}));

test('release gh transport preserves asset headers and binary bytes', () => withGh('binary', (calls) => {
  assert.deepEqual(readReleaseEvidence('releases/assets/123', 4321, ['-H', 'Accept: application/octet-stream']), Buffer.from('00ff0a7f', 'hex'));
  assert.deepEqual(calls(), [['api', '--method', 'GET', '-H', 'Accept: application/octet-stream', `repos/${repo}/releases/assets/123`]]);
}));

test('release gh transport preserves log headers and text', () => withGh('actual log', (calls) => {
  assert.equal(readPagesLog('151', 6), 'actual log');
  assert.deepEqual(calls(), [['api', '--method', 'GET', '--allow-escape-sequences', '-H',
    'X-GitHub-Api-Version: 2026-03-10', `repos/${repo}/actions/jobs/151/steps/6/logs`]]);
}));

test('release gh transport propagates a 404 once', () => withGh('404', (calls) => {
  assert.throws(() => readReleaseEvidence('deployments/missing'), (error) => githubReadStatus(error) === 404);
  assert.equal(calls().length, 1);
}));

test('release gh transport honors the specified timeout', () => withGh('timeout', (calls) => {
  assert.throws(() => readReleaseEvidence('deployments/slow', 1000), { code: 'ETIMEDOUT', signal: 'SIGKILL' });
  assert.equal(calls().length, 1);
}));
