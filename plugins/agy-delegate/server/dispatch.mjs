import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { mkdirSync,lstatSync,realpathSync } from 'node:fs';
import { failure } from './policy.mjs';
import { fresh,FRESH_MS } from './quota.mjs';
import { readCodexQuota } from './codex-quota.mjs';
import { AgyConsultant } from './consultant.mjs';
import { executeDefaults } from './settings.mjs';

const key=id=>createHash('sha256').update(id).digest('hex');
const day=86400000;

// 当前用户跨进程原子认领。只持久化请求号摘要、归属、时间和额度数值，不保存任务材料。
export class Ledger {
  #db;
  constructor(directory) {this.directory=directory;}
  get db(){
    if (this.#db) return this.#db;
    const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
    if (this.directory) {
      if (resolve(this.directory)!==this.directory || this.directory.startsWith('\\\\')) throw failure('LEDGER_PATH');
      mkdirSync(this.directory,{recursive:true});
      for(let dir=this.directory;dirname(dir)!==dir;dir=dirname(dir)){
        if(lstatSync(dir).isSymbolicLink()||realpathSync.native(dir).toLowerCase()!==dir.toLowerCase())throw failure('LEDGER_PATH');
      }
    }
    const file=this.directory?join(this.directory,'dispatch.sqlite'):':memory:';
    if (this.directory) for(const name of [file,file+'-journal',file+'-wal',file+'-shm']){
      const stat=lstatSync(name,{throwIfNoEntry:false});
      if (stat && (!stat.isFile()||stat.nlink!==1||stat.isSymbolicLink())) throw failure('LEDGER_PATH');
    }
    const db=new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=2000;CREATE TABLE IF NOT EXISTS claims(id TEXT PRIMARY KEY,owner TEXT,started INTEGER,done INTEGER);CREATE TABLE IF NOT EXISTS quota(name TEXT PRIMARY KEY,stamp INTEGER,value TEXT);CREATE TABLE IF NOT EXISTS slots(id TEXT PRIMARY KEY,kind TEXT,expires INTEGER)');
    db.exec('CREATE TABLE IF NOT EXISTS pace(bucket INTEGER PRIMARY KEY,stamp INTEGER,reset INTEGER,remaining INTEGER)');
    // 占用租期只能限制调度，不能证明写入及子进程已回收。开发任务另设持久标记。
    db.exec('CREATE TABLE IF NOT EXISTS developer_active(id TEXT PRIMARY KEY,started INTEGER,pid INTEGER)');
    this.#db=db;return db;
  }
  claim(id,owner,kind=null,lease=null,developer=false){
    const db=this.db,now=Date.now(),k=key(id);
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('DELETE FROM claims WHERE done IS NOT NULL AND done<?').run(now-7*day);
      db.prepare('DELETE FROM slots WHERE expires<=?').run(now);
      if(db.prepare('SELECT id FROM claims WHERE id=?').get(k))throw failure('REQUEST_ALREADY_CLAIMED');
      // 普通咨询保留优先权。编辑的空白占位只能由持有随机租约的同一连接接管。
      if(lease && (kind!=='edit'||!db.prepare("DELETE FROM slots WHERE id=? AND kind='warm'").run(lease).changes))
        throw failure('PREWARM_EXPIRED');
      if((kind==='execute'||kind==='edit')&&db.prepare('SELECT id FROM slots LIMIT 1').get())throw failure('EXECUTOR_BUSY');
      if(developer){
        if(kind!=='execute'||owner!=='antigravity'||this.developerBusy())throw failure('DEVELOPER_RECOVERY_REQUIRED');
        db.prepare('INSERT INTO developer_active VALUES(?,?,?)').run(k,now,process.pid);
      }
      db.prepare('INSERT INTO claims VALUES(?,?,?,NULL)').run(k,owner,now);
      if(kind)db.prepare('INSERT INTO slots VALUES(?,?,?)').run(k,kind,now+10*60000);
      db.exec('COMMIT');
    }catch(err){db.exec('ROLLBACK');throw err;}
    return {claimed:true,owner};
  }
  renew(id,owner){
    const now=Date.now(),k=key(id);
    const result=this.db.prepare(
      'UPDATE slots SET expires=MAX(expires,?) WHERE id=? AND expires>? AND EXISTS '+
      '(SELECT 1 FROM claims WHERE id=slots.id AND owner=? AND done IS NULL)'
    ).run(now+10*60000,k,now,owner);
    if(!result.changes)throw failure('CLAIM_LEASE_LOST');
    return {renewed:true,owner};
  }
  developerBusy(){return !!this.db.prepare('SELECT 1 FROM developer_active LIMIT 1').get();}
  recoveryState(id){
    return this.db.prepare('SELECT pid,started FROM developer_active WHERE id=?').get(key(id))??null;
  }
  // 仅供人工核对后的恢复工具调用。不得根据时间自动解除未确认的写入占用。
  acknowledgeExit(id,started,isGone){
    const db=this.db;
    db.exec('BEGIN IMMEDIATE');
    try{
      const row=this.recoveryState(id);
      if(!row||started!==row.started||isGone(row.pid)!==true)throw failure('DEVELOPER_RECOVERY_REQUIRED');
      this.finish(id,'antigravity');
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  finish(id,owner){
    const db=this.db,k=key(id);
    if(!db.prepare('UPDATE claims SET done=coalesce(done,?) WHERE id=? AND owner=?').run(Date.now(),k,owner).changes)
      throw failure('CLAIM_OWNER_MISMATCH');
    db.prepare('DELETE FROM slots WHERE id=?').run(k);
    if(owner==='antigravity')db.prepare('DELETE FROM developer_active WHERE id=?').run(k);
    return {finished:true,owner};
  }
  busy(exclude=''){return !!this.db.prepare('SELECT 1 AS active FROM slots WHERE expires>? AND id<>? LIMIT 1').get(Date.now(),exclude);}
  owner(id){return this.db.prepare('SELECT owner,done FROM claims WHERE id=?').get(key(id))??null;}
  reserveWarm(id,now=Date.now()){
    return !!this.db.prepare("INSERT INTO slots(id,kind,expires) SELECT ?,'warm',? WHERE NOT EXISTS (SELECT 1 FROM slots WHERE expires>?)")
      .run(id,now+120000,now).changes;
  }
  releaseWarm(id){this.db.prepare("DELETE FROM slots WHERE id=? AND kind='warm'").run(id);}
  // 只有获得时间片且当前空闲时才启动定时采样。
  claimSample(now=Date.now()){
    const db=this.db;
    db.exec('CREATE TABLE IF NOT EXISTS sample_clock(id INTEGER PRIMARY KEY,stamp INTEGER NOT NULL)');
    return !!db.prepare('INSERT INTO sample_clock VALUES(1,?) ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp WHERE sample_clock.stamp<=? OR sample_clock.stamp>?')
      .run(now,now-30*60000,now+60000).changes;
  }
  cache(name,value){
    if(!value||!Number.isFinite(value.observedAt))return;
    this.onSample?.(name,value);
    this.db.prepare('INSERT INTO quota VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET stamp=excluded.stamp,value=excluded.value WHERE excluded.stamp>=quota.stamp')
      .run(name,value.observedAt,JSON.stringify(value));
    if(name==='gemini' && fresh(value,value.observedAt)){
      // 最多保留近一周的每日首个有效读数。跨周重置的读数不参与预测。
      const bucket=Math.floor(value.observedAt/day);
      this.db.prepare('DELETE FROM pace WHERE bucket<?').run(bucket-6);
      this.db.prepare('INSERT OR IGNORE INTO pace VALUES(?,?,?,?)')
        .run(bucket,value.observedAt,value.weekly.resetAt,value.weekly.remainingPercent);
    }
  }
  dailyUse(g){
    if(!fresh(g))return null;
    const sample=this.db.prepare('SELECT stamp,remaining FROM pace WHERE reset=? AND stamp BETWEEN ? AND ? ORDER BY stamp LIMIT 1')
      .get(g.weekly.resetAt,g.observedAt-3*day,g.observedAt-day);
    return sample?Math.max(0,sample.remaining-g.weekly.remainingPercent)*day/(g.observedAt-sample.stamp):null;
  }
  get(name){const row=this.db.prepare('SELECT value FROM quota WHERE name=?').get(name);return row?JSON.parse(row.value):null;}
  close(){this.#db?.close();this.#db=null;}
}

const legacyLimit=50;
const dynamicLimit=85;
const readonlyRoles=['explorer','librarian'];

function rolloutOf(profile){
  return profile?.rollout==='shadow'||profile?.rollout==='dynamic'?profile.rollout:'legacy';
}

function roleEnabled(profile,role){
  return Array.isArray(profile.enabledRoles)&&profile.enabledRoles.includes(role);
}

function weeklyPacing(gemini,dailyUse,reserve,now){
  const hours=(gemini.weekly.resetAt-now)/3600000;
  const pace=100*Math.min(1,hours/168);
  const projected=(dailyUse??0)*hours/24;
  return projected>gemini.weekly.remainingPercent-reserve || gemini.weekly.remainingPercent+12<pace;
}

function legacyShare({gemini,codex,dailyUse},left,reserve,now){
  if(weeklyPacing(gemini,dailyUse,reserve,now))return [25,'weekly_pacing'];
  const pressure=[codex?.weekly,codex?.fiveHour].some(w=>w&&w.resetAt>now&&codex.observedAt<=now&&
    now-codex.observedAt<FRESH_MS && w.remainingPercent<=25);
  const hours=(gemini.weekly.resetAt-now)/3600000;
  if(pressure || (hours<12&&left>reserve+15))return [legacyLimit,pressure?'codex_pressure':'near_reset'];
  if(left>=70)return [legacyLimit,'gemini_surplus'];
  if(left<50)return [40,'conserve'];
  return [legacyLimit,'balanced'];
}

function dynamicShare({gemini,dailyUse},left,reserve,now){
  if(weeklyPacing(gemini,dailyUse,reserve,now))return [25,'weekly_pacing'];
  if(left>=80)return [dynamicLimit,'gemini_surplus'];
  if(left>=60)return [70,'gemini_surplus'];
  return [50,'balanced'];
}

export function allocate({profile,requestId,trigger,role,quota,busy=false,now=Date.now()}) {
  const rollout=rolloutOf(profile);
  const answer=(recommended,policy,share=0)=>({recommended,policy,share});
  if(trigger==='explicit')return answer('antigravity','manual');
  const withRollout=(legacy,dynamic=legacy)=>{
    if(rollout==='dynamic')return {...dynamic,rollout};
    if(rollout==='shadow')return {...legacy,rollout,shadow:dynamic};
    return legacy;
  };
  if(!profile.autoExecute||profile.executeChoice.model!=='gemini-helium')return withRollout(answer('standard','manual_only'));
  if(!requestId)return withRollout(answer('standard','request_id_required'));
  if(role==='developer'&&!roleEnabled(profile,role))return withRollout(answer('standard','role_not_enabled'));
  if(busy)return withRollout(answer('standard','consultation_or_executor_busy'));
  const {gemini}=quota??{};
  if(!fresh(gemini,now))return withRollout(answer('standard','gemini_unknown'));
  const left=Math.min(gemini.weekly.remainingPercent,gemini.fiveHour.remainingPercent);
  const reserve=profile.reservePercent;
  if(left<=reserve)return withRollout(answer('standard','reserve'));
  const bucket=parseInt(key(requestId).slice(0,8),16)%100;
  const sample=([share,policy])=>answer(bucket<share?'antigravity':'standard',policy,share);
  if(left<40) {
    if(!readonlyRoles.includes(role))return withRollout(answer('standard','limited_to_readonly_batches'));
    return withRollout(sample([20,'limited']));
  }
  const legacy=sample(profile.quotaRouting?legacyShare(quota,left,reserve,now):[legacyLimit,'balanced']);
  const dynamic=rollout!=='legacy'&&profile.quotaRouting===true&&roleEnabled(profile,role)?
    sample(dynamicShare(quota,left,reserve,now)):legacy;
  return withRollout(legacy,dynamic);
}

async function sampleGemini(){
  const cli=new AgyConsultant(null,{discussion:true,check(){}},executeDefaults);
  let deadline;
  try{
    const raced=await Promise.race([cli.open(),new Promise(r=>{deadline=setTimeout(()=>r(null),13500);})]);
    if(!raced)return null;
    return cli.initialUsage?.gemini??null;
  }catch{return null;}
  finally{clearTimeout(deadline);if(!await cli.close())throw failure('CLEANUP_UNCONFIRMED');}
}
export class Quotas {
  #inflight;
  constructor(ledger,readGemini=sampleGemini,readCodex=readCodexQuota){
    this.ledger=ledger;this.readGemini=readGemini;this.readCodex=readCodex;
  }
  snapshot(profile){
    const gemini=this.ledger.get('gemini'),codex=this.ledger.get('codex');
    const rollout=rolloutOf(profile);
    const enabledRoles=profile?.quotaRouting===true&&Array.isArray(profile.enabledRoles)?profile.enabledRoles.slice():[];
    const dynamic=enabledRoles.length>0;
    const pilotLimit=rollout==='dynamic'&&dynamic?dynamicLimit:legacyLimit;
    return {gemini,codex,geminiFresh:fresh(gemini),dailyUse:this.ledger.dailyUse(gemini),pilotLimit,
      routingPolicy:{rollout,enabledRoles,...(rollout==='shadow'?{shadowLimit:dynamic?dynamicLimit:legacyLimit}:{})}};
  }
  async drain(){await this.#inflight?.catch(()=>{});}
  async refresh(force=false){
    if(this.#inflight)return this.#inflight;
    const {gemini,codex}=this.snapshot(),now=Date.now();
    const update=async(name,read,prior)=>{
      if(!force && prior && now>=prior.observedAt && now-prior.observedAt<FRESH_MS &&
        (name==='gemini'?fresh(prior):[prior.weekly,prior.fiveHour].some(w=>w?.resetAt>now)))return;
      let value;
      try{value=await read();}catch(error){
        this.ledger.cache(name,{observedAt:now,weekly:null,fiveHour:null,source:'unavailable'});
        throw error;
      }
      this.ledger.cache(name,value??{observedAt:now,weekly:null,fiveHour:null,source:'unavailable'});
    };
    this.#inflight=Promise.allSettled([update('gemini',this.readGemini,gemini),update('codex',this.readCodex,codex)])
      .then(results=>{
        const failed=results.filter(r=>r.status==='rejected');
        if(failed.length)throw (failed.find(r=>r.reason?.code==='CLEANUP_UNCONFIRMED')??failed[0]).reason;
        return this.snapshot();
      }).finally(()=>{this.#inflight=null;});
    return this.#inflight;
  }
}
