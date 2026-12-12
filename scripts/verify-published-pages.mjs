import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = 'https://chau-hm.github.io/vcs-release-rehearsal-c/';
export async function verifyPublishedPages(manifest, { request = fetch, wait = (ms) => new Promise((done) => setTimeout(done, ms)), attempts = 6, requireReferencedAssets = true, requireNoRedirect = true } = {}) {
  if (manifest?.basePath !== '/vcs-release-rehearsal-c/' || !Array.isArray(manifest.files)) throw Error('public-manifest-invalid');
  const index = manifest.files.filter((entry) => entry.path === 'index.html');
  const assets = manifest.files.filter((entry) => /^assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]+\.(js|css)$/.test(entry.path)).sort((a, b) => a.path.localeCompare(b.path)).slice(0, 2);
  if (index.length !== 1 || assets.length !== 2 || !/^assets\/palette-[a-f0-9]{16}\.css$/.test(assets[0].path) || !/^assets\/specimen-[a-f0-9]{16}\.css$/.test(assets[1].path)) throw Error('public-manifest-assets-missing');
  for (const entry of [...index, ...assets]) {
    if (!/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 0) throw Error('public-manifest-entry-invalid');
    let matched = false;
    for (let i = 0; i < attempts; i++) {
      try {
        const response = await request(new URL(entry.path === 'index.html' ? '' : entry.path, base), { redirect: requireNoRedirect ? 'error' : 'follow', signal: AbortSignal.timeout(10000) });
        const bytes = Buffer.from(await response.arrayBuffer());
        matched = response.ok && bytes.length === entry.size && createHash('sha256').update(bytes).digest('hex') === entry.sha256;
        if (matched && requireReferencedAssets && entry.path === 'index.html' && !assets.every((asset) => bytes.toString('utf8').includes(asset.path))) throw Error('public-assets-not-referenced');
      } catch { matched = false; }
      if (matched) break;
      if (i + 1 < attempts) await wait(10000);
    }
    if (!matched) throw Error(`public-content-mismatch:${entry.path}`);
  }
  return { status: 'PUBLICATION_VERIFIED', files: 1 + assets.length };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await verifyPublishedPages(JSON.parse(readFileSync(process.argv[2], 'utf8'))))); }
  catch (error) { console.error(`PUBLICATION_UNRESOLVED: ${error.message}`); process.exitCode = 1; }
}
