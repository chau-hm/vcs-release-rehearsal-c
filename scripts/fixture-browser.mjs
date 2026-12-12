import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { variants } from '../fixture/model.ts';
import { base, expectedInventory, sourceMarker } from './fixture-content.mjs';
import { inventory, contentDigest } from './pages-artifact.mjs';

const [root, source, destination] = process.argv.slice(2);
const marker = sourceMarker(source);
const files = inventory(root);
assert.deepEqual(files, expectedInventory(marker), 'Prebuilt bytes differ from the approved fixture variant');
const css = files.filter(f => f.path.endsWith('.css')).map(f => f.path);
assert.equal(css.length, 2);
const server = createServer((request, response) => {
  const path = request.url === base ? 'index.html' : request.url?.slice(base.length);
  if (!request.url?.startsWith(base) || !files.some(file => file.path === path)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': path.endsWith('.css') ? 'text/css' : 'text/html' });
  response.end(readFileSync(join(root, path)));
});
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch();
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const served = new Set();
  const failures = [];
  await context.route('**/*', async route => {
    const path = new URL(route.request().url());
    if (path.origin !== origin || !(path.pathname === base || css.some(file => path.pathname === base + file))) {
      failures.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  page.on('response', response => {
    if (response.status() !== 200) failures.push(response.url());
    served.add(response.url());
  });
  page.on('pageerror', error => failures.push(error.message));
  await page.goto(origin + base, { waitUntil: 'load' });
  assert.equal(await page.title(), 'Release rehearsal ' + marker);
  assert.equal(await page.getByRole('heading', { level: 1, name: 'Release rehearsal ' + marker, exact: true }).isVisible(), true);
  const observed = await page.evaluate(() => ({
    css: [...document.querySelectorAll('link[rel="stylesheet"]')].map(link => link.getAttribute('href')),
    palette: getComputedStyle(document.querySelector('#palette'), '::before').content,
    specimen: getComputedStyle(document.querySelector('#specimen'), '::before').content,
    scriptCount: document.scripts.length
  }));
  assert.deepEqual(observed.css, css.map(path => base + path));
  assert.equal(observed.palette, JSON.stringify('Palette ' + marker));
  assert.equal(observed.specimen, JSON.stringify('Specimen ' + variants[marker].shape));
  assert.equal(observed.scriptCount, 0);
  assert.deepEqual(failures, []);
  assert.deepEqual([...served].sort(), [origin + base, ...css.map(path => origin + base + path)].sort());
  const receipt = { status: 'SYNTHETIC_FIXTURE_BROWSER_VERIFIED', source, marker, contentDigest: contentDigest(files), css };
  if (destination) writeFileSync(destination, JSON.stringify(receipt) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(receipt));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
