import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { createPersonalStore } from '../plugins/agy-delegate/server/personal-access.mjs';
import { WorkspaceEvidence } from '../plugins/agy-delegate/server/workspace.mjs';
import { bindMaterial } from '../plugins/agy-delegate/server/consult-material.mjs';
import { Consultations } from '../plugins/agy-delegate/server/tasks.mjs';

const terminal={input:{isTTY:true},output:{isTTY:true},confirm:async()=>true};
const options={skip:process.platform!=='win32',timeout:180000};

async function fixture(t){
  const parent=realpathSync.native(tmpdir()),dir=mkdtempSync(join(parent,'personal-doc-case-'));
  const directory=join(dir,'state'),root=join(dir,'project'),pages=join(root,'notes');
  mkdirSync(directory);mkdirSync(pages,{recursive:true});
  const doc=join(pages,'plan.txt');
  const lines=Array.from({length:307},(_,i)=>i===119?'Orchard meadow rule':'Member '+(i+1)+' / '+'a'.repeat(46));
  writeFileSync(doc,lines.join('\r\n'));
  writeFileSync(join(pages,'sibling.txt'),'PRIVATE SIBLING');
  writeFileSync(join(root,'other.txt'),'OTHER MATERIAL');
  const store=createPersonalStore({directory});
  const {workspaceRef}=await store.register(root,terminal);
  const spec={workspaceRef,role:'advisor',extensions:['.txt'],documents:['notes/plan.txt']};
  const resources=[];
  t.after(async()=>{
    for(const e of resources){e.revoke();await e.drained()}
    assert.equal(dirname(realpathSync.native(dir)),parent);rmSync(dir,{recursive:true,maxRetries:3});
  });
  async function open(s,question){
    const grant=store.acquire(s);
    const material=bindMaterial({question},grant);
    grant.claim(s.requestId);
    const e=new WorkspaceEvidence({taskId:s.requestId,grant,material,question,reader:grant.readPersonal});
    resources.push(e);
    const list=await e.invoke('list',{});
    assert.deepEqual(list.items.map(x=>x.path),['notes/plan.txt']);
    return {e,grant,id:list.items[0].id};
  }
  return {root,directory,store,workspaceRef,spec,open,doc,lines};
}
test('A file-specific advisory task pins identity, excludes siblings and distinguishes delivery from visibility',options,async t=>{
 const {root,store,spec,doc,open,lines}=await fixture(t);
 for(const patch of [{documents:[]},{documents:['../other.txt']},{documents:['notes/plan.txt','notes/PLAN.txt']},
   {documents:['notes/plan.txt'],exclude:['notes']},{extensions:['.md']},{windows:[{path:'notes/plan.txt',start:1,end:2}]},
   {role:'tester'}]){
    await assert.rejects(store.issue({...spec,...patch,requestId:'denied'},terminal));
 }
 const task=await store.issue({...spec,requestId:'full-sample'},terminal);
 assert.throws(()=>store.acquire({...task,documents:['other.txt']}),{code:'SCOPE_DENIED'});
 const {grant,e,id}=await open(task,'Review this document in full');
 assert.equal(grant.documentCount,1);
 assert.equal(grant.allowsEntry('notes/sibling.txt','file'),false);
 await assert.rejects(grant.readPersonal([join(root,'notes','sibling.txt')]),{code:'PATH_DENIED'});
 const marks=[],out=[];let offset=1;
 while(offset){
   const p=await e.invoke('read',{id,offset});
   assert.equal(p.startLine,out.length+1);assert.ok(p.bytes<=4096);marks.push(p.pageEnd);
   out.push(...p.text.trimEnd().split('\r\n'));offset=p.nextOffset;
 }
 assert.deepEqual(out,lines);assert.ok(marks.length>1);
 assert.equal(e.stats().reading.deliveryComplete,true);
 assert.equal(e.acknowledge('ok\nAGY_PAGES='+marks.slice(1).join(',')),'ok');
 assert.equal(e.stats().reading.complete,false);
 assert.equal(e.acknowledge('ok\nAGY_PAGES='+marks[0]),'ok');
 assert.equal(e.stats().reading.complete,true);
 const dup=await e.invoke('read',{id,offset:1,limit:2});
 assert.equal(dup.alreadyRead,true);assert.equal(dup.text,undefined);
 assert.equal(readFileSync(doc,'utf8'),lines.join('\r\n'));
 writeFileSync(doc,'replaced');
 await assert.rejects(e.invoke('read',{id}),{code:'EVIDENCE_REVOKED'});
});
test('No implicit whole-directory approval. An excerpt stays inside its document or line grant',options,async t=>{
 const {store,spec,open}=await fixture(t);
 const rootTask=await store.issue({...spec,documents:undefined,requestId:'root'},terminal);
 assert.throws(()=>bindMaterial({question:'通读完整原文'},store.acquire(rootTask)),{code:'DOCUMENT_SCOPE_REQUIRED'});
 const named=await store.issue({...spec,requestId:'only-key'},terminal);
 const focus=await open(named,'Show key excerpts on the Orchard meadow rule');
 const excerpt=await focus.e.invoke('read',{id:focus.id});
 assert.match(excerpt.text,/Orchard/);assert.equal(excerpt.excerpt,true);assert.equal(excerpt.pageEnd,undefined);
 await store.revoke(spec.workspaceRef,named.scopeRef,terminal);
 await assert.rejects(focus.e.invoke('read',{id:focus.id}),{code:'EVIDENCE_REVOKED'});
 const limited=await store.issue({...spec,documents:undefined,requestId:'window',windows:[{path:spec.documents[0],start:110,end:114}]},terminal);
 const {id,e}=await open(limited,'Compare key excerpts');
 const first=await e.invoke('read',{id});
 assert.equal(first.startLine,110);assert.equal(first.endLine,114);assert.equal(first.nextOffset,null);
 const dup=await e.invoke('read',{id});
 assert.equal(dup.alreadyRead,true);assert.equal(dup.nextOffset,null);assert.equal(dup.totalLines,undefined);
 await assert.rejects(e.invoke('read',{id,offset:115}),{code:'EVIDENCE_DENIED'});
});
test('Personal defaults allow local selection without automatic submission',async t=>{
 const parent=realpathSync.native(tmpdir()),dir=mkdtempSync(join(parent,'personal-preview-'));
 const s=new Consultations({live:true,preferences:join(dir,'settings.json'),clientFactory(){throw Error('no client expected')}});
 t.after(async()=>{await s.shutdown();assert.equal(dirname(realpathSync.native(dir)),parent);rmSync(dir,{recursive:true,maxRetries:3})});
 for(const [intent,mode] of [['帮我头脑风暴几个创意','summary'],['比较现有架构的方案','key'],['请通读并评审已有方案全文','full']]){
  const {route}=await s.call('agy_status',{intent,requestId:'sample-'+mode,synthetic:true});
  assert.equal(route.material.mode,mode);
  if(!(await s.call('agy_status')).capabilities.auto)assert.equal(route.recommended,'none');
 }
});
