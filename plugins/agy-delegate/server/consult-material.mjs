import { randomBytes } from 'node:crypto';
import { materialIntent } from './route.mjs';
import { failure } from './policy.mjs';

export const KEY_LINES=120, KEY_PAGE=40, KEY_BYTES=24*1024;

// Only the local host can choose a scope. A scene is never a substitute for a grant.
export function bindMaterial(args,grant,preview) {
  const current=materialIntent(args.question,args.scene);
  // A host-supplied brief may mention the review task but must not widen the
  // locally classified scope. A narrower explicit choice in the question wins.
  const rank={summary:0,key:1,full:2};
  const requested=!preview || (current.explicit && rank[current.mode]<rank[preview.mode]) ? current : preview;
  if(grant.discussion){
    if(requested.explicit&&requested.mode!=='summary')throw failure('ORIGINAL_SCOPE_REQUIRED');
    return {mode:'summary',reason:requested.mode==='summary'?requested.reason:'public_only'};
  }
  if((requested.mode==='summary'&&(requested.explicit||requested.reason==='early_ideas'))||
     (current.mode==='summary'&&current.explicit))
    throw failure('SUMMARY_REQUIRES_PUBLIC_BRIEF');
  // Legacy grants keep their previous line and model constraints.
  if(!grant.rawAccess||grant.role!=='advisor'){
    if(requested.mode==='full'&&requested.explicit)throw failure('DOCUMENT_SCOPE_REQUIRED');
    return null;
  }
  if(requested.mode==='full'&&grant.documentCount>0&&!grant.windows)
    return {mode:'full',reason:requested.reason,documents:grant.documentCount};
  if(requested.mode==='full'&&requested.explicit)throw failure('DOCUMENT_SCOPE_REQUIRED');
  return {mode:'key',reason:requested.mode==='key'?requested.reason:'bounded_scope',
    maxLines:KEY_LINES,maxPageLines:KEY_PAGE,maxTextBytes:KEY_BYTES};
}

export function materialInstruction(plan) {
  if(plan?.mode==='full')return '通读获准文档。只调用一次 list。对每个 id，首次只发 {"op":"read","id":"实际编号"}，随后只按 nextOffset 续读，省略 limit。nextOffset 为 null 即本文件结束。所有文档读完立即作答，不要重新检索或复读。每页正文末尾有一个 pageEnd 短码，请记住。答案后另起最后一行写 AGY_PAGES= 并按顺序列出所有亲眼看到的 pageEnd 值（逗号分隔，技术回执不计入字数），不猜测。报告缺口，引用实读行号。';
  if(plan?.mode==='key')return '按问题摘要选择关键原文，无需通读。只调用一次 list。指定文档首次只发 {"op":"read","id":"实际编号"}，不传 offset 和 limit，由本机定位相关片段。其他文件先搜索再读。每次最多 40 行，共 120 行或 24 KiB。获得所需信息立即作答，不把摘录当全文。';
  return null;
}

// Compute a local focus hint from a short question, never from model-supplied commands.
// Retain only the offset. Extracts are served by the normal checked reader.
export function focusTerms(question){
  const words=String(question??'').normalize('NFKC').toLowerCase().match(/[a-z][a-z0-9_.-]{1,39}|[\p{Script=Han}]{2,}/gu)??[];
  const terms=new Set();
  for(const word of words){
    if(/^[a-z]/.test(word)){if(!/^(?:please|agy|the|and|for|review|with|from|this|that|how|our|use)$/.test(word))terms.add(word);}
    else for(let i=0;i<word.length-1&&terms.size<64;i++){
      const token=word.slice(i,i+2);
      if(!/^(?:请问|方案|这个|一下|比较|问题|建议|分析|设计|摘要|原文|关键|如何|评估|考虑|当前|已有|对比)$/.test(token))terms.add(token);
    }
    if(terms.size>=64)break;
  }
  return Array.from(terms);
}
export function focalPoint(lines,terms){
  let best=0,score=0;
  for(let i=0;i<lines.length;i++){
    const s=lines[i].normalize('NFKC').toLowerCase();
    let value=0;
    for(const term of terms)if(s.includes(term))value+=term.length>3?4:1;
    if(value>score){score=value;best=i;}
  }
  return {best,score};
}

// Intervals are keyed by the opaque record id and live only as long as the
// evidence instance. Repeated requests return navigation metadata, never cached text.
export class ConsultationPages {
  #files=new Map();
  #marks=new Map();
  #confirmed=new Set();
  #bodyBytes=0; #lines=0; #skipped=0; #duplicates=0; #clipped=false;
  #pending=Promise.resolve();
  #terms;
  constructor(plan,question){
    this.mode=plan.mode;
    this.documents=plan.documents??0;
    this.#terms=this.mode==='key'?focusTerms(question):[];
  }
  close(){this.#terms=[];}
  // Fresh sentinels are placed after tool content, never in list results or prompts.
  // Echoing them demonstrates receipt of page tails, not understanding.
  acknowledge(text){
    if(this.mode!=='full')return text;
    const match=/(?:^|\r?\n)[ \t]*AGY_PAGES[ \t]*=[ \t]*([A-Fa-f0-9,， \t-]{1,640})\s*$/u.exec(text);
    if(!match)return text;
    for(const item of match[1].split(/[,， \t]+/u)){
      const code=item.toUpperCase();
      if(this.#marks.has(code))this.#confirmed.add(code);
    }
    return text.slice(0,match.index).trimEnd();
  }
  serialize(read){
    const promise=this.#pending.then(read);
    this.#pending=promise.catch(()=>{});
    return promise;
  }
  get remainingBytes(){return this.mode==='key'?KEY_BYTES-this.#bodyBytes:Infinity;}
  get remainingLines(){return this.mode==='key'?KEY_LINES-this.#lines:Infinity;}
  get terms(){return this.#terms;}
  seen(id){return this.#files.has(id);}
  #next(file,from){
    for(const [lo,hi] of file?.segments??[]){
      if(from<lo)break;
      if(from<=hi)from=hi+1;
    }
    return file && from>file.total?null:from;
  }
  skip(id,offset,limit,start=1){
    const file=this.#files.get(id);
    if(!file)return {offset,limit};
    if(offset>file.total)throw failure('EVIDENCE_RANGE');
    const hi=Math.min(file.total,offset+limit-1);
    let cursor=offset, overlap=0;
    for(const [a,b] of file.segments){
      if(b<offset||a>hi)continue;
      overlap+=Math.min(b,hi)-Math.max(a,offset)+1;
      if(a<=cursor&&cursor<=b)cursor=b+1;
    }
    this.#skipped+=overlap;
    if(cursor>hi){
      this.#duplicates++;
      return {alreadyRead:true,id,requestedOffset:offset,nextOffset:this.#next(file,start),totalLines:file.total};
    }
    const next=file.segments.find(([lo])=>lo>cursor);
    return {offset:cursor,limit:Math.min(hi,(next?.[0]??Infinity)-1)-cursor+1};
  }
  prepare(id,offset,end,total){
    const file=this.#files.get(id);
    if(file&&file.total!==total)throw failure('EVIDENCE_READ_UNAVAILABLE');
    const segments=[...(file?.segments??[]),[offset,end]].sort((a,b)=>a[0]-b[0]);
    const next={segments,total};
    return {file:next,...(this.mode==='full'?{mark:randomBytes(4).toString('hex').toUpperCase()}:{}),nextOffset:this.#next(next,this.mode==='full'?1:end+1)};
  }
  commit(id,plan,receipt,bytes){
    this.#files.set(id,plan.file);
    if(plan.mark)this.#marks.set(plan.mark,{id,startLine:receipt.startLine,endLine:receipt.endLine});
    this.#lines+=receipt.endLine-receipt.startLine+1;
    this.#bodyBytes+=bytes;
    if(receipt.lineTruncated)this.#clipped=true;
  }
  stats(){
    const files=Array.from(this.#files.values());
    const full=this.mode==='full';
    const deliveryComplete=full&&!this.#clipped&&files.length===this.documents&&
      files.every(file=>this.#next(file,1)===null);
    const unconfirmed=Array.from(this.#marks).filter(([mark])=>!this.#confirmed.has(mark)).map(([,span])=>({...span}));
    return {mode:this.mode,readFiles:files.length,uniqueLines:this.#lines,bodyBytes:this.#bodyBytes,
      savedLines:this.#skipped,duplicateRequests:this.#duplicates,lineTruncated:this.#clipped,
      ...(full?{documents:this.documents,deliveryComplete,pages:this.#marks.size,
        acknowledgedPages:this.#confirmed.size,unconfirmed,
        complete:deliveryComplete&&this.#marks.size>0&&!unconfirmed.length}:{remainingLines:this.remainingLines,remainingBytes:this.remainingBytes})};
  }
}
