import { readFileSync } from 'node:fs';
import { build } from 'vite';
import { parseMarker } from '../fixture/model.ts';
import { base, render } from './fixture-content.mjs';

const args = process.argv.slice(2);
if ((args.length && (args.length !== 1 || args[0] !== '--base=' + base)) ||
    (process.env.VITE_BASE_PATH && process.env.VITE_BASE_PATH !== base)) throw Error('Unexpected Pages base');
const files = render(parseMarker(readFileSync('fixture/marker.txt', 'utf8')));
await build({
  base, configFile: false, publicDir: false, envDir: false,
  build: { outDir: 'dist', emptyOutDir: true, rollupOptions: { input: 'virtual:inert-fixture' } },
  plugins: [{
    name: 'inert-static-fixture',
    resolveId(id) { if (id === 'virtual:inert-fixture') return '\0' + id; },
    load(id) { if (id === '\0virtual:inert-fixture') return 'export {}'; },
    generateBundle(_options, bundle) {
      for (const [path, file] of Object.entries(bundle)) {
        if (file.type !== 'chunk' || file.code.trim()) throw Error('Unexpected executable fixture output');
        delete bundle[path];
      }
      for (const [fileName, source] of files) this.emitFile({ type: 'asset', fileName, source });
    }
  }]
});
