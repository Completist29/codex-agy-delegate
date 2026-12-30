// Exercise only the installed plugin through its declared MCP transport. No AGY command execution here.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
const root=process.argv[2];
const offline=process.argv[3]==='offline';
const {command,args}=JSON.parse(readFileSync(join(root,'mcp.json'),'utf8')).mcpServers.agy_personal;
if(command!=='node'||args.join(' ')!=='./server/index.mjs --live')throw Error('installation mismatch');
if(offline)args[1]="--offline";
const rpc=spawn(process.execPath,args,{cwd:root,windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']});
const out=createInterface({input:rpc.stdout});const pending=new Map();let seq=0;
const exit=new Promise(resolve=>rpc.once('close',c=>{for(const cb of pending.values())cb({error:'closed'});resolve(c)}));
out.on('line',s=>{const f=JSON.parse(s);pending.get(f.id)?.(f)});
const send=(method,params,id)=>rpc.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n');
function request(method,params){
  return new Promise((resolve,reject)=>{
    const id=++seq, timer=setTimeout(()=>{pending.delete(id);reject(Error('MCP_TIMEOUT'))},85000);
    pending.set(id,r=>{clearTimeout(timer);pending.delete(id);r.error?reject(Error('MCP_TRANSPORT')):resolve(r.result)});
    send(method,params,id);
  });
}
async function call(name,args={}){
  const r=await request('tools/call',{name,arguments:args});
  const value=r.structuredContent??JSON.parse(r.content[0].text);
  if(r.isError)throw Error(value.error??'plugin failure');
  return value;
}

import assert from 'node:assert/strict';
try{
 const hello=await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'local-install-check',version:'1'}});
 send('notifications/initialized',{});
 const list=await request('tools/list',{}),state=await call('agy_status');
 assert.equal(state.offline,offline);
 assert.equal(list.tools.length,offline?6:10);
 if(offline){
  const t=await call('agy_submit',{requestId:'demo-'+randomUUID(),trigger:'explicit',workspaceRef:'fixture',scopeRef:'fixture-readonly',question:'Compare the two fixture modules.'});
  const r=await call('agy_result',{taskId:t.taskId,waitMs:10000});
  assert.equal(r.status,'awaiting_followup',r.error);assert.ok(r.result.simulated);
  assert.equal((await call('agy_cancel',{taskId:t.taskId})).processReaped,true);
 }else{
  assert.equal(hello.serverInfo.version,JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version);
  assert.equal(state.version,hello.serverInfo.version);assert.ok(state.roleChoices.advisor);
  const route=await call('agy_status',{requestId:'check-'+randomUUID(),synthetic:true,intent:'请向 AGY 咨询架构方案'});
  assert.equal(route.route.purpose,'consult');
  for(const [intent,mode] of [['请向 AGY 咨询创意发散方案','summary'],['请向 AGY 比较现有架构取舍','key'],['请向 AGY 通读并评审现有方案','full']]){
    const check=await call('agy_status',{intent,requestId:'check-'+randomUUID(),synthetic:true});
    assert.equal(check.route.purpose,'consult');assert.equal(check.route.trigger,'explicit');
    assert.equal(check.route.material.mode,mode);
  }
  if(!state.capabilities.auto){
   const auto=await call('agy_status',{requestId:'check-'+randomUUID(),synthetic:true,intent:'比较两种架构设计方案'});
   assert.notEqual(auto.route.recommended,'antigravity');
  }
  console.log(JSON.stringify({version:state.version,features:state.capabilities,tools:list.tools.length}));
 }
}finally{rpc.stdin.end();assert.equal(await exit,0)}
