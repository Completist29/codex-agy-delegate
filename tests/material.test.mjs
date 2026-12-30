import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {WorkspaceEvidence} from '../plugins/agy-delegate/server/workspace.mjs';
import {materialIntent} from '../plugins/agy-delegate/server/route.mjs';
import {bindMaterial,ConsultationPages} from '../plugins/agy-delegate/server/consult-material.mjs';
import {Consultations} from '../plugins/agy-delegate/server/tasks.mjs';
import {NEON} from '../plugins/agy-delegate/server/policy.mjs';

const advisor={rawAccess:true,role:'advisor',documentCount:1};
const full={mode:'full',documents:1};
function fixture(t,{n=307,wide=0,plan=full,question='离线地图恢复策略',grant={},lines}={}){
 const parent=realpathSync.native(tmpdir()),root=mkdtempSync(join(parent,'consult-case-'));
 const data=lines??Array.from({length:n},(_,i)=>i===127?'离线地图恢复策略':'甲'.repeat(wide||5)+' item '+(i+1));
 const file=join(root,'demo.txt');writeFileSync(file,data.join('\r\n'));
 let active=true,reads=0;
 const g={...advisor,root,extensions:['.txt'],exclude:[],check(){return active},...grant};
 const reader=async(paths,{offset,limit})=>{reads++;assert.deepEqual(paths,[file]);
  return [{offset,lines:data.slice(offset-1,offset-1+limit),totalLines:data.length,truncated:offset+limit<=data.length}]};
 const e=new WorkspaceEvidence({taskId:'fixture',grant:g,reader,material:plan,question});
 t.after(async()=>{e.revoke();await e.drained();assert.equal(dirname(realpathSync.native(root)),parent);rmSync(root,{recursive:true,maxRetries:3})});
 return {e,g,file,data,reader,count:()=>reads,stop(){active=false},async id(){return (await e.invoke('list')).items[0].id}};
}
test('Scene routing distinguishes public ideation, grounded design and existing document review',()=>{
 for(const [q,expected] of [['给我五种创意','summary'],['只用摘要评审这份方案全文','summary'],['请对比架构选型','key'],
 ['评审现有方案','full'],['读完原文再建议','full'],['不要全文，提取关键行段','key'],['对照截图优化当前工具栏','key'],
 ['Compare the existing design','key'],['review this document','full'],['summary only, full text review','summary'],
 ['只用摘要。引用：“需要完整原文”','summary'],['请构思新主题。\n> 需要通读文档全文','summary']])assert.equal(materialIntent(q).mode,expected,q);
 assert.equal(materialIntent('设计两种样式','architecture').mode,'key');
});
test('No permission amplification or fallback for required source, summary or directory grants',()=>{
 const bind=(question,g,preview)=>bindMaterial({question},g,preview);
 assert.throws(()=>bind('请通读全文',{discussion:true}),{code:'ORIGINAL_SCOPE_REQUIRED'});
 assert.throws(()=>bind('比较架构',advisor,materialIntent('只用摘要')),{code:'SUMMARY_REQUIRES_PUBLIC_BRIEF'});
 assert.throws(()=>bind('通读全文',{...advisor,documentCount:0}),{code:'DOCUMENT_SCOPE_REQUIRED'});
 assert.equal(bind('评审现有方案',{...advisor,documentCount:0}).mode,'key');
 assert.equal(bind('评审现有方案',advisor).mode,'full');
 assert.equal(bind('只用摘要',{discussion:true}).mode,'summary');
 assert.equal(bind('核对架构',{discussion:true}).mode,'summary');
 assert.equal(bind('比较架构',advisor,materialIntent('关键原文')).mode,'key');
 assert.equal(bind('比较架构',{windows:[]}),null);
});
test('Replay the 8 original ranges. No second download or receipt for the first hundred lines',async t=>{
 const f=fixture(t),id=await f.id(),ranges=[[1,100],[1,35],[36,85],[86,135],[136,185],[186,235],[236,280],[281,307]];
 const seen=[];
 for(const [offset,end] of ranges){
  const page=await f.e.invoke('read',{id,offset,limit:end-offset+1});
  if(page.alreadyRead){assert.equal(page.nextOffset,101);assert.ok(!page.text&&!page.receiptId);continue}
  assert.equal(page.sha256,createHash('sha256').update(page.text).digest('hex'));
  seen.push(...page.text.trimEnd().split('\r\n'));
 }
 assert.deepEqual(seen,f.data);assert.equal(f.count(),6);
 assert.equal(f.e.stats().reading.savedLines,100);assert.equal(f.e.stats().reading.deliveryComplete,true);assert.equal(f.e.stats().reading.complete,false);
 assert.equal(f.e.citations().length,6);
});
test('Auto paging respects the smaller visible response bound and requires independent page-tail acknowledgements',async t=>{
 for(const wide of [0,210]){
  const f=fixture(t,{wide,n:wide?90:307}),id=await f.id();let offset=1,total=0;
  const tails=[];
  while(offset){
   const page=await f.e.invoke('read',{id,offset});
   assert.ok(page.endLine-page.startLine+1<=200);assert.ok(page.bytes<=4096);assert.match(page.pageEnd,/^[0-9A-F]{8}$/);tails.push(page.pageEnd);
   assert.equal(page.startLine,total+1);total=page.endLine;offset=page.nextOffset;
  }
  assert.equal(total,f.data.length);assert.equal(f.e.stats().reading.deliveryComplete,true);
  assert.equal(f.e.stats().reading.complete,false);assert.ok(tails.length>1);
  assert.equal(f.e.acknowledge('review\nAGY_PAGES='+tails.slice(1).join(',')),'review');
  assert.equal(f.e.stats().reading.unconfirmed.length,1);
  assert.equal(f.e.acknowledge('invalid\nAGY_PAGES=BAD'),'invalid');
  assert.equal(f.e.stats().reading.complete,false);
  f.e.acknowledge('checked\nAGY_PAGES='+tails[0]);assert.equal(f.e.stats().reading.complete,true);
 }
});
test('Concurrency, holes and stale duplicate: no cached content or fabricated citations',async t=>{
 const f=fixture(t),id=await f.id();
 const read=(offset,limit)=>f.e.invoke('read',{id,offset,limit});
 const [one,two]=await Promise.all([read(21,40),read(21,40)]);
 assert.equal(one.nextOffset,1);assert.equal(two.alreadyRead,true);assert.equal(f.count(),1);
 const gap=await read(1,100);assert.equal(gap.endLine,20);assert.equal(gap.nextOffset,61);
 assert.equal(f.e.stats().reading.complete,false);
 writeFileSync(f.file,'drift');await assert.rejects(read(21,20),{code:'EVIDENCE_READ_UNAVAILABLE'});
 f.stop();await assert.rejects(read(1,5),{code:'EVIDENCE_REVOKED'});
});
test('Key excerpts use local relevance, honor explicit offsets and stop at aggregate limits',async t=>{
 const f=fixture(t,{plan:{mode:'key'}}),id=await f.id();
 const key=await f.e.invoke('read',{id});assert.match(key.text,/离线地图/);
 assert.equal(key.endLine-key.startLine+1,40);
 const explicit=await f.e.invoke('read',{id,offset:201});assert.equal(explicit.startLine,201);
 await f.e.invoke('read',{id,offset:1});assert.equal(f.e.stats().reading.uniqueLines,120);
 await assert.rejects(f.e.invoke('read',{id,offset:245}),{code:'EVIDENCE_BUDGET_EXCEEDED'});
 const b=fixture(t,{plan:{mode:'key'},wide:500}),other=await b.id();
 const p=await b.e.invoke('read',{id:other,offset:1});assert.ok(p.bytes<=24576&&p.endLine<40);
 let next=p.nextOffset;
 while(b.e.stats().reading.remainingBytes>1600){
   const chunk=await b.e.invoke('read',{id:other,offset:next});assert.ok(chunk.bytes<=4096);next=chunk.nextOffset;
 }
 await assert.rejects(b.e.invoke('read',{id:other,offset:next}),{code:'EVIDENCE_BUDGET_EXCEEDED'});
});
test('Truncated lines and an unread second document never satisfy full coverage',()=>{
 for(const [documents,lineTruncated] of [[2,false],[1,true]]){
   const p=new ConsultationPages({mode:'full',documents},'');const a=p.prepare('id',1,3,3);
   p.commit('id',a,{startLine:1,endLine:3,lineTruncated},3);assert.equal(p.stats().complete,false);
 }
});
test('No classified credentials from local focus; execution and ordinary access keep original reread behavior',async t=>{
 const f=fixture(t,{plan:{mode:'key'},lines:['a','token:','sample-fixture-key-987654321','b']});
 await assert.rejects(f.e.invoke('read',{id:await f.id()}),{code:'EVIDENCE_READ_UNAVAILABLE'});
 assert.equal(f.e.citations().length,0);
 const x=fixture(t,{grant:{role:'tester'}}),id=await x.id();
 for(let n=0;n<2;n++)assert.ok((await x.e.invoke('read',{id,offset:1,limit:2})).text);
 assert.equal(x.count(),2);assert.equal(x.e.stats().reading,undefined);
});

test('Live service carries the intent across submit and follow-up without granting more scope',async t=>{
 const f=fixture(t), requestId='test-'+randomUUID(),scopeRef='task-'+randomUUID().replaceAll('-','');
 const request={purpose:'consult',workspaceRef:'ws-'+'7'.repeat(32),trigger:'explicit',scene:'plan',requestId,scopeRef,synthetic:true,question:'核对主要约束'};
 let calls=0;
 const service=new Consultations({live:true,host:{reader:f.reader,acquireTaskAccess(){return {...f.g,claim(){}}}},
   preferences:join(f.g.root,'prefs.json'),
   clientFactory:invoke=>({usable:true,async open(){return {sessionModel:NEON,effort:'high'}},async close(){return true},
     async prompt(p){
       p.beforeDispatch();p.onDispatch();calls++;
       const id=(await invoke('list',{})).items[0].id;
       const page=await invoke('read',{id,offset:1,limit:20});
       if(calls===2)assert.equal(page.alreadyRead,true);
       p.onReturn();
       return {observedModel:NEON,observation:NEON+'-high',stopReason:'end_turn',text:'部分核对',evidenceIds:page.receiptId?[page.receiptId]:[]};
     }})});
 t.after(()=>service.shutdown());
 const status=await service.call('agy_status',{requestId,intent:'请让 AGY 通读方案全文并评审',synthetic:true});
 assert.equal(status.route.material.mode,'full');
 const {taskId,material}=await service.call('agy_submit',request);
 assert.equal(material.mode,'full');
 const get=()=>service.call('agy_result',{taskId,waitMs:5000});
 const first=await get();
 assert.equal(first.status,'awaiting_followup',first.error);
 assert.equal(first.result.reading.complete,false);
 assert.equal(first.result.warning,'FULL_READING_UNCONFIRMED');
 await service.call('agy_followup',{taskId,requestId:'second',expectedRound:1,question:'继续评估'});
 const next=await get();
 assert.equal(next.result.citations.length,0);assert.equal(next.result.reading.duplicateRequests,1);
 assert.equal(f.count(),1);assert.equal(next.result.material.mode,'full');
 assert.equal((await service.call('agy_cancel',{taskId})).processReaped,true);
 const narrow='only-brief';
 await service.call('agy_status',{requestId:narrow,intent:'请向 AGY 咨询架构，只用摘要',synthetic:true});
 await assert.rejects(service.call('agy_submit',{...request,requestId:narrow}),{code:'SUMMARY_REQUIRES_PUBLIC_BRIEF'});
 assert.equal(calls,2);
});

test('Unsent text is reused only at a contiguous offset and must survive fresh identity and grant checks',async t=>{
 const f=fixture(t,{wide:25}),id=await f.id();
 const first=await f.e.invoke('read',{id});
 const second=await f.e.invoke('read',{id,offset:first.nextOffset});
 assert.equal(second.startLine,first.endLine+1);assert.equal(f.count(),1);
 assert.equal(second.text,f.data.slice(second.startLine-1,second.endLine).join('\r\n')+'\r\n');
 writeFileSync(f.file,'different');
 await assert.rejects(f.e.invoke('read',{id,offset:second.nextOffset}),{code:'EVIDENCE_READ_UNAVAILABLE'});
 const other=fixture(t,{wide:25}),id2=await other.id();
 const initial=await other.e.invoke('read',{id:id2});
 other.stop();
 await assert.rejects(other.e.invoke('read',{id:id2,offset:initial.nextOffset}),{code:'EVIDENCE_REVOKED'});
});
test('Only a real page footer can confirm coverage. Unknown and repeated markers do not count',async t=>{
 const f=fixture(t,{n:4}),id=await f.id();
 const a=await f.e.invoke('read',{id,limit:2});
 const b=await f.e.invoke('read',{id,offset:a.nextOffset});
 assert.equal(f.e.acknowledge('ok\nAGY_PAGES='+[a.pageEnd,a.pageEnd,'NO'].join(',')).startsWith('ok'),true);
 assert.equal(f.e.stats().reading.complete,false);
 assert.equal(f.e.acknowledge('ok\nAGY_PAGES='+[a.pageEnd,a.pageEnd].join(',')),'ok');
 assert.equal(f.e.stats().reading.acknowledgedPages,1);
 assert.deepEqual(f.e.stats().reading.unconfirmed,[{id,startLine:3,endLine:4}]);
 assert.equal(f.e.acknowledge('ok\nAGY_PAGES='+b.pageEnd),'ok');
 assert.equal(f.e.stats().reading.complete,true);
});
