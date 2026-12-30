// Only translate fixed host copy. Never rewrite arguments, model text, evidence or action codes.
const liveEnglish={
  agy_status:'Check roles and queue state. Preview with intent and requestId. For consultation, route.material.mode indicates a public summary, key excerpts or full documents. Automatic routing may refresh both quota windows without submitting a question.',
  agy_submit:'Consult before planning, architecture, brainstorming, UI or visual feedback. Use explicit for a named request. Use Discussion with public-brief only for a public abstract question. Preview using the same requestId. Keep question short and omit document text. Key and full require a locally approved advisor task. Full requires individually approved documents. Use consult without role. Never transmit credentials. For search, test design, organization or proposals use execute with the corresponding role. Fixer proposes changes only. No developer tasks or commands.',
  agy_followup:'Follow up on a consultation under the same approval. Use separately approved image references only. At most three rounds including the first. This version is read-only.',
  agy_result:'Fetch a round, receipts and limits. Check result.reading.complete for full reviews. Do not claim full coverage when pages are missing. Wait up to ten seconds.',
  agy_cancel:'Revoke reads for this task, cancel pending work and release the session. Data already sent cannot be recalled.',
  agy_usage:'Check task usage or quota snapshots. refresh=true reads current limits without model inference or purchases.',
  agy_claim:'For tasks routed elsewhere, claim first, record sent after dispatch, then finish with the observed status. Use skip with a reason for unsent work without changing ownership.',
  agy_feedback:'After independent verification, grade the first result A for adoption, B for minor edits, C for substantial rework or D for rejection. Supply only known values. Do not estimate time. You may update later.',
  agy_report:'Read the local report on real tasks, quality coverage, cost, editing and quota windows. UTC milliseconds, from inclusive and to exclusive. Defaults to seven days, maximum 45.',
  agy_edit:'Neon editing. Prefer single-line facts numbered from F1 for layout selection. Plain text is optional. Use prewarm without content and preview locally. Submit only approved, de-identified public briefs. Never send private replies. Fetch with agy_result and independently check the result.'
};
const offlineEnglish={
  agy_status:'Inspect the mock service or a task without accessing an account.',
  agy_submit:'Submit a simulated consultation using only built-in fixtures. Use explicit when requested.',
  agy_followup:'Continue the same task. Set expectedRound to the completed round. Three rounds maximum including the first.',
  agy_result:'Fetch the selected or current round. Wait up to ten seconds.',
  agy_cancel:'Revoke reads and cancel the local simulation. Safe to repeat.',
  agy_usage:'Read simulated ACP usage. No real quota or fees.'
};
export function toolCatalog(original,offline,language) {
  if(language!=='en')return original;
  const labels=offline?offlineEnglish:liveEnglish;
  return original.map(tool=>({...tool,description:(offline?'Offline simulation. ':'')+labels[tool.name]}));
}
export const enInstructions = offline=>offline?
  'Built-in synthetic fixtures only. No real CLI or model calls. All output is simulated.':
  'Choose models by role. Only approved tasks may access original material. Never transmit credentials. Discussion accepts only public summaries. This is a read-only version. Never use developer tasks or apply changes. Project approvals require a user at a local terminal. Preview with agy_status(intent,requestId), supply role for execute, and record claim, sent and finish for external routing. Verify first results and measured rework before agy_feedback. Use agy_report for local summaries. For public briefs only use agy_edit, preferably numbered facts. A prewarmed session can be used with the same model and effort. Review the result. Never send private material for editing.';
const rpcChinese={
  'Invalid request':'请求格式无效','Invalid initialization':'初始化参数无效','Initialize first':'请先初始化',
  'Method not found':'找不到该方法','Missing tool name':'缺少工具名','Duplicate request id':'请求编号重复',
  'Too many requests':'并发请求过多','Frame too large':'请求超出大小限制','Internal error':'内部错误','Invalid JSON':'JSON 格式无效'
};
export const rpcMessage=(language,message)=>language==='en'?message:rpcChinese[message]??message;
export const reportNotes=[
  'The start is inclusive and the end is exclusive. Dispatch and closure use their own timestamps.',
  'Automatic work is grouped by first preview. Stages require a receipt before the cutoff. Missing send receipts without a skip reason count as unknown.',
  'First-round feedback uses the last revision before cutoff. Older records may be missing. Costs include reported observations only.',
  'Quota changes also reflect other account activity and sampling frequency. Paired editing differences are descriptive only.'
];
