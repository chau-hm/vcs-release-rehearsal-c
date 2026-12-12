// Local content-structure control. The descriptor has no hosted issuer identity.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { render, expectedInventory, sourceMarker, base, git } from '../scripts/fixture-content.mjs';
import { candidateIdentity, contentDigest } from '../scripts/pages-artifact.mjs';

const head = git('rev-parse','HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const repository = 'chau-hm/vcs-release-rehearsal-c';
const root = fileURLToPath(new URL('../', import.meta.url));
test('retained archive loads independently of candidate eligibility and distinguishes revocation', () => {
  const temp = mkdtempSync(join(tmpdir(),'r1-retained-loading-'));
  try {
    const archiveRoot = join(temp,'archive');
    const candidate = join(archiveRoot,'candidate');
    const payload = join(candidate,'payload');
    const marker = sourceMarker(head);
    for (const [path, bytes] of render(marker)) {
      const dest = join(payload,path);
      mkdirSync(dirname(dest),{recursive:true});
      writeFileSync(dest,bytes);
    }
    const json = (path,obj) => writeFileSync(path,JSON.stringify(obj)+'\n');
    const files = expectedInventory(marker);
    json(join(candidate,'manifest.json'),{schemaVersion:1, repository, sourceCommit:head,sourceTree:tree,
      buildConfiguration:'vite-pages-after-typecheck-v1',buildCommand:'npm run build:production-preview:after-typecheck -- --base=<basePath>',
      basePath:base,mode:'production',nodeVersion:process.version,packageLockSha256:hash(readFileSync(join(root,'package-lock.json'))),
      files,contentDigest:contentDigest(files),workflow:null, runId:null,runAttempt:null});
    const identity = candidateIdentity(candidate);
    json(join(candidate,'validation.json'),{...identity,status:'ARTIFACT_VALIDATED',qualification:'RELEASE_QUALIFICATION_PENDING',deployment:'NOT_DEPLOYED'});
    // The historical content reader relies on its caller for issuer authentication.
    // Keep this structural sample explicitly ineligible as actual Actions provenance.
    const record = {schemaVersion:1,status:'ARTIFACT_QUALIFIED',repository,source:head,tree,identity,
      issuer:{runId:'LOCAL-STRUCTURE-ONLY',attempt:'LOCAL-STRUCTURE-ONLY'},
      deploymentAuthorization:'NOT_GRANTED',deployment:'NOT_DEPLOYED'};
    json(join(archiveRoot,'qualified.json'),record);
    for (const name of ['qualification','browser-evidence']) json(join(archiveRoot,name+'.json'),{status:'LOCAL_ARCHIVE_STRUCTURE_CONTROL'});
    const recordSha256 = hash(readFileSync(join(archiveRoot,'qualified.json')));
    const zip = join(temp,'archive.zip');
    execFileSync('python3',['-c', "import sys, zipfile, pathlib; root=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(sys.argv[2],'w'); [z.write(p,p.relative_to(root)) for p in root.rglob('*') if p.is_file()]; z.close()",archiveRoot,zip]);
    const bytes = readFileSync(zip);
    const descriptor = {schemaVersion:1,repository,source:head,tree,issuerRun:record.issuer.runId,
      issuerAttempt:record.issuer.attempt,contentDigest:identity.contentDigest,recordSha256,archiveSha256:hash(bytes),archiveSize:bytes.length};
    const desc = join(temp,'descriptor.json');
    json(desc,descriptor);
    const script = `
      import { registerHooks } from 'node:module';
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      registerHooks({load(url,context,next) {
        if (['rq1a-source-profile','release-candidate-eligibility','release-artifact-preflight','release-artifact-qualify','qualified-artifact-issuer']
          .some(name=>url.endsWith('/'+name+'.mjs'))) throw Error('unexpected candidate policy evaluated:' + url);
        return next(url,context);
      }});
      const {inspectRetainedArchive,authenticateRetainedArchive} = await import('./scripts/retained-qualified-archive.mjs');
      const bytes=readFileSync(process.argv[1]), desc=JSON.parse(readFileSync(process.argv[2]));
      const live={schemaVersion:1,invalidations:[]}, revoked={schemaVersion:1,invalidations:[{recordSha256:desc.recordSha256,reason:'structural negative control'}]};
      const checked=inspectRetainedArchive(bytes,desc,live);
      assert.equal(checked.status,'RETAINED_CONTENT_VERIFIED');
      assert.equal(checked.deploymentAuthorization,'NOT_GRANTED');
      assert.equal(authenticateRetainedArchive(bytes,desc,revoked).qualificationRevoked,true);
      assert.throws(()=>inspectRetainedArchive(bytes,desc,revoked),/retained-record-invalidated/);
      assert.throws(()=>inspectRetainedArchive(bytes,{...desc,archiveSha256:'0'.repeat(64)},live),/retained-archive-identity-mismatch/);
    `;
    execFileSync(process.execPath,['--input-type=module','-e',script,zip,desc],{cwd:root});
  } finally { rmSync(temp,{recursive:true,force:true}); }
});
