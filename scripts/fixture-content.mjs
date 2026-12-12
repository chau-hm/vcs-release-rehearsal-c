import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { variants, parseMarker } from '../fixture/model.ts';

export const base = '/vcs-release-rehearsal-c/';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();

export function sourceMarker(source) {
  if (!/^[a-f0-9]{40}$/.test(source) || git('rev-parse', source + '^{commit}') !== source) throw Error('Invalid fixture source');
  return parseMarker(execFileSync('git', ['show', source + ':fixture/marker.txt'], { encoding: 'utf8' }));
}

export function render(marker) {
  const { color, shape } = variants[parseMarker(marker + '\n')];
  const palette = `body { background: ${color}; color: white; font: 22px system-ui; margin: 8vw; }\n#palette::before { content: "Palette ${marker}"; }\n`;
  const specimen = `#specimen { padding: 1rem; border: 3px solid currentColor; }\n#specimen::before { content: "Specimen ${shape}"; }\n`;
  const files = new Map();
  for (const [label, css] of [['palette', palette], ['specimen', specimen]]) {
    files.set(`assets/${label}-${sha(css).slice(0,16)}.css`, css);
  }
  const links = [...files.keys()].map((path) => `<link rel="stylesheet" href="${base}${path}">`).join('\n');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Release rehearsal ${marker}</title>
${links}
</head><body><main><h1>Release rehearsal ${marker}</h1><p id="palette"></p><p id="specimen"></p></main></body></html>
`;
  files.set('.nojekyll', '');
  files.set('index.html', html);
  files.set('404.html', html);
  return files;
}

export function expectedInventory(marker) {
  return [...render(marker)].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, bytes]) => ({ path, size: Buffer.byteLength(bytes), sha256: sha(bytes) }));
}
