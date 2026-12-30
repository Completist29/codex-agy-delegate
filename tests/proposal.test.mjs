import test from 'node:test';
import assert from 'node:assert/strict';
import {join,dirname} from 'node:path';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Consultations} from '../plugins/agy-delegate/server/tasks.mjs';
import {createPersonalStore} from '../plugins/agy-delegate/server/personal-access.mjs';

test('Registered UI project: restricted retrieval, same-reader proposal, no edits and no replay',
 {skip:process.platform!=='win32',timeout:120000},async t=>{
 const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'agy-proposal-')),root=join(base,'ui app');
 const state=join(base,'state'),name='view.tsx',file=join(root,name);
 mkdirSync(root);mkdirSync(state);
 const before='// header\r\nconst label = "Start";\r\n// footer\r\n';
 writeFileSync(file,before);writeFileSync(join(root,'other.tsx'),'// not granted');
 const local={input:{isTTY:true},output:{isTTY:true},confirm:async()=>true};
 const store=createPersonalStore({directory:state}),requestId='preview-fixer';
 const {workspaceRef}=await store.register(root,local);
 const {scopeRef}=await store.issue({requestId,workspaceRef,role:'fixer',extensions:['.tsx'],
   writeSet:[name],windows:[{path:name,start:2,end:2}]},local);
 const inputs={requestId,workspaceRef,scopeRef,trigger:'explicit',purpose:'execute',role:'fixer',question:'请让 AGY 生成一个只读修改提案',writeSet:[name],synthetic:true};
 const service=new Consultations({live:true,ledgerDir:state,preferences:join(state,'preferences.json'),host:{
  accessDir:state,reader(){throw Error('wrong reader')}},
  clientFactory(invoke,grant,choice){return {usable:true,async open(){return {sessionModel:choice.model,effort:choice.effort}},
   async prompt(p){
    p.beforeDispatch();p.onDispatch();
    const items=(await invoke('list',{})).items;
    assert.deepEqual(items.map(i=>i.path),[name]);
    const page=await invoke('read',{id:items[0].id});
    assert.equal(page.text,'const label = "Start";\r\n');
    const edit={path:name,receiptId:page.receiptId,startLine:2,endLine:2,oldLines:[page.text.trim()],newLines:['const label = "Open";']};
    p.onReturn();
    return {stopReason:'end_turn',observedModel:choice.model,observation:choice.model+'-'+choice.effort,
     text:JSON.stringify({edits:[edit],tests:['Check the label'],risks:['Translation may change']}),evidenceIds:[page.receiptId]};
   },async close(){return true},async cancel(){return true}}}});
 t.after(async()=>{await service.shutdown();assert.equal(dirname(realpathSync.native(base)),parent);rmSync(base,{recursive:true,force:true,maxRetries:3})});
 const submitted=await service.call('agy_submit',inputs);
 let r;
 for(let i=0;i<14;i++){
  r=await service.call('agy_result',{taskId:submitted.taskId,waitMs:5000});
  if(!['queued','running','checking','cancelling'].includes(r.status))break;
 }
 assert.equal(r.status,'completed',r.error);
 assert.equal(r.result.proposal.edits[0].startLine,2);
 assert.equal(r.processReaped,true);assert.equal(readFileSync(file,'utf8'),before);
 assert.throws(()=>store.acquire(inputs),{code:'SCOPE_ALREADY_USED'});
});

test('Changing a role default requires a fresh task under the same Gemini role grant',
 {skip:process.platform!=='win32',timeout:120000},async t=>{
 const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'agy-role-')),root=join(base,'example');
 const state=join(base,'state');mkdirSync(root);mkdirSync(state);
 t.after(()=>{assert.equal(dirname(realpathSync.native(base)),parent);rmSync(base,{recursive:true,force:true})});
 const local={input:{isTTY:true},output:{isTTY:true},confirm:async()=>true};
 const choice={model:'gemini-4-neon',effort:'high'};
 const access=createPersonalStore({directory:state,capabilities:{rules:true},choiceFor:()=>choice});
 const {workspaceRef}=await access.register(root,local);
 const {ruleRef}=await access.trust({workspaceRef,role:'advisor',extensions:['.txt']},local);
 const issue=requestId=>access.issue({workspaceRef,ruleRef,role:'advisor',requestId},local);
 const old=await issue('old');
 choice.model='gemini-helium';choice.effort='medium';
 assert.throws(()=>access.acquire(old,choice),{code:'GRANT_MODEL_MISMATCH'});
 const next=await issue('new');
 const grant=access.acquire(next,choice);grant.claim('sample');
 await access.revoke(workspaceRef,ruleRef,local);
 assert.throws(()=>grant.check(),{code:'AUTH_REVOKED'});
 await grant.drainPaths();
});
