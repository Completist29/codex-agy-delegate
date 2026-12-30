// 真实模式与离线模拟采用各自的严格输入契约。工具调用方无权选择运行时、目录或命令。
import { externalOwners,workspaceSpec,personal } from './edition.mjs';
export const NEON = 'gemini-4-neon';
export const limits = Object.freeze({
  rounds: 3, waiting: 4, waitMs: 10_000, roundMs: 180_000, runMs: 420_000,
  idleMs: 600_000, retainMs: 1_800_000, records: 128, sessions: 5,
  usageMs: 1200, requestIds: 4096,
});

export function failure(code) {
  return Object.assign(new Error(code), { code });
}

export function actionFor(trigger) {
  return trigger === 'auto' ? 'continue_independently' : 'pause_for_user';
}

const id = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$' };
const question = { type: 'string', minLength: 1, maxLength: 8192 };
const round = { type: 'integer', minimum: 1, maximum: limits.rounds };
const constraints = { type: 'array', maxItems: 12, items: { ...question, maxLength: 1024 } };
const tool = (name, description, properties, required = []) => ({
  name, description: 'P1 离线模拟。' + description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export const tools = [
  tool('agy_status', '查看模拟服务或单个任务的状态，不检测真实账号。', { taskId: id }),
  tool('agy_submit', '仅在内置合成工程提交一项模拟咨询。点名用 explicit。', {
    requestId: id, trigger: { type: 'string', enum: ['auto', 'explicit'] },
    workspaceRef: { type: 'string', const: 'fixture' },
    scopeRef: { type: 'string', const: 'fixture-readonly' },
    question, constraints,
    attachmentRefs: { type: 'array', items: id, maxItems: 0 },
  }, ['requestId', 'trigger', 'workspaceRef', 'scopeRef', 'question']),
  tool('agy_followup', '同一任务追问。expectedRound 为刚完成的轮次，含首轮最多三轮。', {
    taskId: id, requestId: id, expectedRound: round, question,
  }, ['taskId', 'requestId', 'expectedRound', 'question']),
  tool('agy_result', '获取指定轮或当前轮结果。最多等待 10 秒。', {
    taskId: id, round, waitMs: { type: 'integer', minimum: 0, maximum: limits.waitMs },
  }, ['taskId']),
  tool('agy_cancel', '撤销读取并取消本地模拟任务，可重复调用。', { taskId: id }, ['taskId']),
  tool('agy_usage', '返回模拟 ACP 会话用量。没有真实配额或费用。', { taskId: id }),
];

const descriptions = {
  agy_status:'查看默认模型、推理强度和服务状态。可传 intent 在本机判断是否应在方案讨论、架构设计、创意发散、前端 UI、审美前咨询 AGY，不会提交问题。',
  agy_submit:'制定方案、架构设计、创意发散、前端 UI 或审美评判前主动咨询 AGY。点名用 explicit。仅可公开的抽象问题使用 Discussion 和 public-brief；先用同一编号预判选材，question 写简明问题与必要摘要，不粘贴文档。key/full 使用用户在本机终端为 advisor 批准的一次性任务，full 只能选择明确授权的文档，顾问用 consult 并省略 role。凭据禁止发送。',
  agy_followup:'只向咨询会话追问。沿用授权，可附已批准的截图编号。咨询含首问最多三轮。此版本不执行项目修改。',
  agy_result:'取本轮或指定轮结果、读取回执与限制。全文核对 result.reading.complete，缺页不能声称已读完。每次最多等待 10 秒。',
  agy_cancel:'撤销任务读取、取消在途请求并释放会话。已发出的资料无法撤回。',
  agy_usage:'查询任务缓存的 ACP 额度和最近一轮用量。无观测值时返回未知。',
};
export const liveTools = structuredClone(tools);
export const roles=['explorer','tester','librarian','fixer','developer'];
export const skipReasons=['user_skipped','authorization_missing','scope_denied','provider_unavailable','local_execution','plan_changed','busy','expired','rejected','unknown'];
for (const t of liveTools) {
  t.description = descriptions[t.name];
  const p = t.inputSchema.properties;
  if (t.name === 'agy_status') {
    p.intent={...question,maxLength:2048};p.requestId=id;p.synthetic={type:'boolean'};
    t.description='查看角色与队列。传 intent 与 requestId 预判，咨询的 route.material.mode 指定 summary（仅公开摘要）、key（摘要与关键原文）、full（通读指定文档），自动执行时按需刷新两个订阅额度，不发送推理问题。';
  }
  if (t.name==='agy_usage') {
    p.refresh={type:'boolean'};
    t.description='查任务用量或双订阅额度快照。refresh=true 只读刷新，无推理、无扣费购买。';
  }
  if (t.name === 'agy_submit') {
    p.synthetic={type:'boolean'};
    p.purpose={type:'string',enum:['consult','execute']};
    p.role={type:'string',enum:roles};
    p.writeSet={type:'array',minItems:1,maxItems:3,items:{type:'string',maxLength:512}};
    t.description+=' 批量检索、测试用例、文档和补丁提案使用 purpose=execute 和对应 role。默认 consult。fixer 只返回提案。此版本不支持 developer，禁止直接命令。';
    p.scene={type:'string',enum:['plan','architecture','creative','frontend','aesthetics']};
    p.workspaceRef = workspaceSpec;
    p.scopeRef = {type:'string', pattern:'^(?:(?:task-)?[0-9a-f]{32}|public-brief)$'};
  }
  if (['agy_submit','agy_followup'].includes(t.name)) {
    p.attachmentRefs = {type:'array',maxItems:8,items:{type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'}};
  }
}

liveTools.push({
  name:'agy_claim',description:'主控对分流给其他执行端的独立任务先 claim，真实派发后 sent，完成后 finish 并提供实测 status。未发送时可用 skip 和 reason 记录原因，不变更归属。',
  inputSchema:{type:'object',properties:{requestId:id,owner:{type:'string',enum:externalOwners},
    action:{type:'string',enum:['claim','sent','finish','skip']},reason:{type:'string',enum:skipReasons},role:{type:'string',enum:roles},
    trigger:{type:'string',enum:['auto','explicit']},synthetic:{type:'boolean'},
    status:{type:'string',enum:['completed','failed','cancelled','unconfirmed']},
    elapsedMs:{type:'integer',minimum:0,maximum:604800000},tokens:{type:'integer',minimum:0,maximum:1000000000}},required:['requestId','action'],additionalProperties:false},
});

const flag={type:'boolean'}, amount={type:'integer',minimum:0,maximum:1000000000};
const stamp={type:'integer',minimum:0,maximum:8640000000000000};
const localTool=(name,description,properties,required)=>liveTools.push({
  name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}
});
localTool('agy_feedback','主控独立复核后按首轮结果回填 A 直接采用、B 轻改、C 实质返工、D 弃用。仅提供已知值，不估算人工时间。可补填。',{
  requestId:id,grade:{type:'string',enum:['A','B','C','D']},parentRequestId:id,
  reviewMs:amount,reviewTokens:amount,reworkCount:amount,reworkMs:amount,reworkTokens:amount,
  criticalError:flag,scopeViolation:flag,duplicate:flag,takeover:flag,adopted:flag,clarifications:amount,readingMs:amount
},['requestId','grade']);
localTool('agy_report','本机只读汇总真实任务、质量反馈覆盖、成本、编辑效果、分窗口额度。from 含、to 不含，UTC 毫秒，默认近七天，最长 45 天。',{
  from:stamp,to:stamp
},[]);
localTool('agy_edit','Neon 编辑。首选 facts（F1 起连续，单行事实），只让模型选择编号布局。可选纯 text。prewarm 不带稿件，preview 仅本地判断，submit 仅限确认可公开的去标识短稿，禁止提交私有回复。agy_result 取回后由主控复核。',{
  requestId:id,trigger:{type:'string',enum:['auto','explicit']},action:{type:'string',enum:['preview','submit','prewarm','discard']},
  effort:{type:'string',enum:['medium','high']},
  facts:{type:'array',minItems:2,maxItems:12,items:{type:'object',additionalProperties:false,
    properties:{id:{type:'string',pattern:'^F([1-9]|1[0-2])$'},kind:{type:'string',enum:['decision','fact','risk','step','option','context']},text:{...question,maxLength:240}},required:['id','kind','text']}}, 
  text:{...question,maxLength:1800},publicBrief:flag,synthetic:flag
},['requestId','trigger','action']);

function valid(spec, value) {
  if(spec.type==='object')return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(k=>Object.hasOwn(spec.properties,k)) &&
    spec.required.every(k=>Object.hasOwn(value,k)&&valid(spec.properties[k],value[k]));
  if(spec.type==='boolean')return typeof value==='boolean';
  if (spec.type === 'integer') {
    return Number.isSafeInteger(value) && value >= spec.minimum && value <= spec.maximum;
  }
  if (spec.type === 'array') {
    return Array.isArray(value) && value.length >= (spec.minItems??0) && value.length <= spec.maxItems && Array.from(value).every(v => valid(spec.items, v));
  }
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0') &&
    (!spec.pattern || new RegExp(spec.pattern).test(value)) &&
    (!spec.maxLength || value.length <= spec.maxLength) &&
    (!spec.enum || spec.enum.includes(value)) && (spec.const === undefined || spec.const === value);
}

// 只接收登记字段；按固定次序返回，保证重复请求的摘要不依赖 JSON 键顺序。
export function checked(name, args, live = false) {
  const schema = (live ? liveTools : tools).find(t => t.name === name)?.inputSchema;
  if (!schema) throw failure('UNKNOWN_TOOL');
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) {
    throw failure('INVALID_ARGUMENTS');
  }
  const clean = {};
  for (const [k, spec] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(args, k) && !schema.required.includes(k)) continue;
    if (!valid(spec, args[k])) {
      if (k === 'workspaceRef' || k === 'scopeRef') throw failure('SCOPE_DENIED');
      if (k === 'attachmentRefs') throw failure(live ? 'ATTACHMENT_INVALID_REFS' : 'ATTACHMENTS_DISABLED');
      throw failure('INVALID_ARGUMENTS');
    }
    clean[k] = args[k];
  }
  if (live && clean.attachmentRefs && new Set(clean.attachmentRefs).size !== clean.attachmentRefs.length) {
    throw failure('ATTACHMENT_INVALID_REFS');
  }
  if(live && ((clean.refresh && clean.taskId) || (name==='agy_status' && clean.taskId && clean.intent))) throw failure('INVALID_ARGUMENTS');
  if(name==='agy_edit'){
    const blank=['prewarm','discard'].includes(clean.action);
    if(blank ? (clean.text||clean.facts||clean.publicBrief!==undefined) : (!!clean.text===!!clean.facts))
      throw failure('INVALID_ARGUMENTS');
    if(clean.action==='submit' && clean.publicBrief!==true)throw failure('PUBLIC_BRIEF_REQUIRED');
  }
  if(name==='agy_claim'){
    if(clean.action==='skip'){
      if(!clean.reason || clean.owner || clean.role || clean.trigger)throw failure('INVALID_ARGUMENTS');
    }else if(!clean.owner || clean.reason)throw failure('INVALID_ARGUMENTS');
  }
  if (name==='agy_claim' && clean.action!=='finish' &&
      ['status','elapsedMs','tokens'].some(k=>Object.hasOwn(clean,k)))throw failure('INVALID_ARGUMENTS');
  if (name==='agy_feedback' && clean.parentRequestId===clean.requestId)throw failure('INVALID_ARGUMENTS');
  if (name === 'agy_submit') {
    if(live){
      clean.purpose??='consult';
      const scoped=clean.scopeRef.startsWith('task-');
      if(scoped && (clean.workspaceRef==='Discussion'||(!personal && clean.role==='fixer')))throw failure('SCOPE_DENIED');
      if(personal && clean.workspaceRef!=='Discussion' && !scoped)throw failure('SCOPE_DENIED');
      if(clean.attachmentRefs?.length && ['developer','fixer'].includes(clean.role))throw failure('ATTACHMENT_NOT_AUTHORIZED');
      if(clean.role==='developer' && !scoped)throw failure('SCOPE_DENIED');
      if(clean.purpose==='execute'){
        if (!clean.role || clean.scene || (clean.role==='fixer')!==!!clean.writeSet ||
           (clean.writeSet && clean.workspaceRef==='Discussion')) throw failure('INVALID_EXECUTION');
      }else if(clean.role || clean.writeSet)throw failure('INVALID_EXECUTION');
    }
    if (live && (clean.workspaceRef==='Discussion') !== (clean.scopeRef==='public-brief')) throw failure('SCOPE_DENIED');
    clean.constraints ??= [];
    clean.attachmentRefs ??= [];
  }
  // 预留协议元数据，禁止转义后超过 ACP 64 KiB 上限的请求进入队列。
  if (clean.question && Buffer.byteLength(JSON.stringify([clean.question, clean.constraints])) > 60 * 1024) {
    throw failure('FRAME_TOO_LARGE');
  }
  return clean;
}
