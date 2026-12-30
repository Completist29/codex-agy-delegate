import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import assert from 'node:assert/strict';
const folder=fileURLToPath(new URL('.',import.meta.url));
test('Mock ACP, cancellation and installed-mode catalog without model calls', t=>{
 const parent=realpathSync.native(tmpdir()),user=mkdtempSync(join(parent,'agy-local-user-'));
 t.after(()=>{assert.equal(dirname(realpathSync.native(user)),parent);rmSync(user,{recursive:true,force:true})});
 for(const mode of ['offline','catalog']){
  execFileSync(process.execPath,[join(folder,'smoke.mjs'),join(folder,'../plugins/agy-delegate'),mode],
   {env:{...process.env,USERPROFILE:user,HOME:user,AGY_CLI_PATH:''},timeout:30000,windowsHide:true});
 }
});
