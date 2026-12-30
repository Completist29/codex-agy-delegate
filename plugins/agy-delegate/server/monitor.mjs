// 调度与统计分离。回执记录失败须显式暴露，但不能触发第二次模型请求。
import { Metrics } from './metrics.mjs';
import { buildReport } from './report.mjs';
import { failure, skipReasons } from './policy.mjs';

const day=86400000;
const defined=obj=>Object.fromEntries(Object.entries(obj).filter(([,v])=>v!=null));
export class Monitor {
  #ledger;
  #metrics;
  #missed=0;
  constructor(ledger,history=true){
    this.#ledger=ledger;
    this.#metrics=new Metrics(history?ledger:new ledger.constructor());
  }
  get missed(){return this.#missed;}
  sample(provider,value){
    try {this.#metrics.sample(provider,value);}catch{this.#missed++;}
  }
  event(data){
    try {this.#metrics.event(defined(data));}catch{this.#missed++;}
  }
  preview(a,r){
    if(!a.requestId || !r.purpose || r.recommended==='claimed')return;
    this.event({requestId:a.requestId,type:'preview',trigger:r.trigger,role:r.role,
      purpose:r.purpose,recommended:r.recommended,synthetic:a.synthetic,
      policy:r.policy,share:r.share,rollout:r.purpose==='execute'&&r.trigger==='auto'?r.rollout??'legacy':undefined,
      shadowRecommended:r.shadow?.recommended,shadowPolicy:r.shadow?.policy,shadowShare:r.shadow?.share});
  }
  skip(a,ticket){
    if(!skipReasons.includes(a.reason))throw failure('INVALID_ARGUMENTS');
    const preview=this.#metrics.firstAutoPreview(a.requestId);
    if(!preview)throw failure('PREVIEW_NOT_FOUND');
    const result=this.#metrics.event({type:'skip',requestId:a.requestId,purpose:'execute',trigger:'auto',
      role:preview.role??ticket?.role,skipReason:a.reason,
      synthetic:preview.synthetic===true||ticket?.synthetic===true||a.synthetic===true});
    return {...result,skipped:true};
  }
  task(t,type,fields={}){
    this.event({type,requestId:t.requestId,taskId:t.id,owner:'antigravity',purpose:t.purpose,
      role:t.role,trigger:t.trigger,synthetic:t.synthetic,round:t.round||1,...fields});
  }
  end(t,status){
    if(t.logged===t.round)return;
    t.logged=t.round;
    const result=t.results[t.round-1];
    this.task(t,'finish',{status,errorCode:t.code,model:result?.observation??t.observation,
      elapsedMs:result?.elapsedMs??(t.started!=null?Math.ceil(performance.now()-t.started):undefined),
      tokens:result?.usage?.totalTokens??t.tokens,
      ...(t.purpose==='edit'?{inputChars:t.inputChars,outputChars:t.outputChars,editMode:t.editMode,
        warmed:result?.edit?.warmed,warmLeadMs:result?.edit?.warmLeadMs,
        prepareMs:result?.edit?.prepareMs,replyMs:result?.edit?.replyMs,
        submitMs:t.submitMs,spanMs:t.spanMs,
        sourceCount:result?.edit?.diagnostic?.sourceCount,outputCount:result?.edit?.diagnostic?.outputCount,
        guard:result?.edit?.ok===true?'pass':'fallback',guardReason:result?.edit?.reason}:{})});
  }
  external(a,ticket){
    const {requestId,owner,action}=a,ledger=this.#ledger;
    if(action==='claim'){
      const result=ledger.claim(requestId,owner);
      this.event({type:'claim',requestId,owner,purpose:'execute',role:a.role??ticket?.role,
        trigger:a.trigger??ticket?.trigger,synthetic:a.synthetic??ticket?.synthetic});
      return result;
    }
    const record=ledger.owner(requestId);
    if(!record||record.owner!==owner)throw failure('CLAIM_OWNER_MISMATCH');
    if(record.done!=null){
      if(action==='finish')return {finished:true,owner};
      throw failure('CLAIM_ALREADY_FINISHED');
    }
    const last=this.#metrics.find(requestId);
    const common={requestId,owner,purpose:'execute',role:last?.role??a.role,
      trigger:last?.trigger??a.trigger,synthetic:last?.synthetic??a.synthetic};
    if(action==='sent'){
      if(last?.type==='sent')return {sent:true,duplicate:true};
      if(last?.type!=='claim')throw failure('CLAIM_NOT_FOUND');
      this.event({...common,type:'sent'});
      return {sent:true};
    }
    if(a.status==='completed'&&last?.type!=='sent')throw failure('SENT_RECEIPT_REQUIRED');
    const result=ledger.finish(requestId,owner);
    this.event({...common,type:'finish',status:a.status??'released',elapsedMs:a.elapsedMs,tokens:a.tokens});
    return result;
  }
  feedback(a){return this.#metrics.feedback(a);}
  report({from,to=Date.now()}){
    from??=to-7*day;
    if(from<0||from>=to||to-from>45*day||to>Date.now()+60000)throw failure('INVALID_REPORT_WINDOW');
    // 跨区间的发送与结案、原任务与编辑反馈需要读取本地保留期内的前置记录。
    const raw=this.#metrics.read(Math.min(from,Math.max(0,Date.now()-45*day)),to);
    return {...buildReport(raw,{from,to}),connectionMissedWrites:this.missed};
  }
}
