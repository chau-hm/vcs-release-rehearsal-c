// Fixture counterpart of the reviewed RQ1-A whole-tuple source policy.
import { readFileSync } from 'node:fs';

export const PROFILE_PATHS = Object.freeze([
  '.github/workflows/pages.yml', 'fixture/model.ts', 'scripts/fixture-content.mjs',
  'scripts/build-fixture.mjs', 'scripts/fixture-browser.mjs', 'scripts/fixture-history.mjs',
  'scripts/pages-artifact.mjs', 'scripts/retrieve-ci-artifact.mjs', 'scripts/extract-pages-artifact.py',
  'package.json', 'package-lock.json', 'tsconfig.json', 'tests/fixture.test.mjs',
]);
const exact = (a, b) => Object.keys(a).length === b.length && b.every(path => /^[0-9a-f]{40}$/.test(a[path]));
export function reviewedSourceProfile(blobs) {
  const enrollment = JSON.parse(readFileSync(new URL('./rehearsal-enrollment.json', import.meta.url)));
  if (enrollment.version !== 1 || !Array.isArray(enrollment.profiles) || !enrollment.profiles.length ||
      enrollment.profiles.some(item => !/^[a-f0-9]{40}$/.test(item.commit) || !exact(item.blobs, PROFILE_PATHS))) throw Error('invalid-reviewed-source-enrollment');
  if (!blobs || !exact(blobs, PROFILE_PATHS)) throw Error('UNVERIFIED:source build profile incomplete');
  const profile = enrollment.profiles.find(item => PROFILE_PATHS.every(path => blobs[path] === item.blobs[path]));
  if (!profile) throw Error('INELIGIBLE:unreviewed fixture source-profile tuple');
  return profile;
}
