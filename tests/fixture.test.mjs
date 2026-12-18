import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseMarker } from '../fixture/model.ts';
import { base, render, expectedInventory } from '../scripts/fixture-content.mjs';
import { inventory, contentDigest } from '../scripts/pages-artifact.mjs';
// Keep the hosted-derived predecessor-reader regressions in ordinary fixture CI.
import './cancelled-publication.test.mjs';
import './release-evidence-transport.test.mjs';

test('each enrolled variant has repeatable bytes and two independently referenced stylesheets', () => {
  const digests = new Set();
  for (const marker of ['SEED', 'A', 'B']) {
    const files = render(marker);
    assert.deepEqual(files, render(marker));
    assert.equal(files.get('index.html'), files.get('404.html'));
    assert.equal(files.get('.nojekyll'), '');
    assert.equal(files.size, 5);
    assert.doesNotMatch(files.get('index.html'), /<script|<iframe|<form|onload\s*=/i);
    for (const f of expectedInventory(marker).filter(f => f.path.startsWith('assets/'))) {
      assert.ok(f.path.endsWith('-' + f.sha256.slice(0,16) + '.css'));
      assert.ok(files.get('index.html').includes('href="' + base + f.path + '"'));
    }
    digests.add(contentDigest(expectedInventory(marker)));
  }
  assert.equal(digests.size, 3);
  assert.throws(() => parseMarker('A'));
  assert.throws(() => parseMarker('SEED\nB\n'));
});

test('canonical marker bytes distinguish malformed data from an unenrolled label', () => {
  for (const text of ['SEED\r\n', 'A\n\n', 'A\nB\n', ' A\n', 'Ｂ\n']) {
    assert.throws(() => parseMarker(text), /exactly one LF/);
  }
  for (const text of ['C\n', 'toString\n', 'constructor\n']) {
    assert.throws(() => parseMarker(text), /Unenrolled fixture variant/);
  }
});

test('source-bound inventory detects both byte corruption and whole-asset substitution', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inert-fixture-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = render('SEED');
  for (const [path, text] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const expected = expectedInventory('SEED');
  assert.deepEqual(inventory(dir), expected);
  const [path] = files.keys();
  for (const bytes of [files.get(path) + '\n', render('A').values().next().value]) {
    writeFileSync(join(dir, path), bytes);
    assert.notDeepEqual(inventory(dir), expected);
    assert.notEqual(contentDigest(inventory(dir)), contentDigest(expected));
  }
});
