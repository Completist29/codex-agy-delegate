import { actionFor, tools as offlineTools, liveTools } from './policy.mjs';
import { dirname } from 'node:path';
import { preferences, currentLanguage } from './settings.mjs';
import { errorText } from './messages.mjs';
import { toolCatalog, enInstructions, rpcMessage, reportNotes } from './tool-text.mjs';
import { Consultations } from './tasks.mjs';
import { resolveHost,features,personal,editionVersion } from './edition.mjs';
// 服务不是签发端。即使启动环境误带主控签发能力，也不允许它流入子进程。
delete process.env.AGY_TASK_ISSUER;

const offline = !process.argv.includes('--live') && (personal ||
  (process.argv.includes('--offline') || Object.hasOwn(process.env,'AGY_P1_SCENARIO')));
// Pin the UI language for this connection, including errors and follow-up rounds.
const language=currentLanguage();
const tools = toolCatalog(offline ? offlineTools : liveTools,offline,language);
const service = new Consultations({ live:!offline,
  host:!offline&&process.argv.includes('--live')?await resolveHost():{},
  sampleInterval:features.background&&!offline && process.argv.includes('--live')?60000:0,
  ledgerDir:!offline && process.argv.includes('--live')?dirname(preferences):undefined, scenario:process.env.AGY_P1_SCENARIO,
  grantDir:process.argv.includes('--live') ? undefined : process.env.AGY_P3_GRANT_DIR });
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FRAME = 128 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const outstanding = new Set();
let initialized = false;
let closing = false;

function send(id, response) {
  if (closing) return;
  const ok = process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\n');
  if (!ok) process.stdin.pause();
}

function rpcError(id, code, message) {
  send(id, { error: { code, message:rpcMessage(language,message) } });
}

function toolReply(id, data, isError = false) {
  if(data?.error && typeof data.error==='string') data={...data,message:errorText(language,data.error)};
  send(id, { result: { isError, content: [{ type: 'text', text: JSON.stringify(data) }] } });
}

async function dispatch(message) {
  const { id, method, params } = message ?? {};
  if (message?.jsonrpc !== '2.0' || typeof method !== 'string' ||
      (id !== undefined && !(Number.isSafeInteger(id) || typeof id === 'string'))) {
    return rpcError(null, -32600, 'Invalid request');
  }
  if (id === undefined) return; // 通知永远不能触发一次工具执行。
  if (method === 'initialize') {
    if (initialized || typeof params?.protocolVersion !== 'string') {
      return rpcError(id, -32602, 'Invalid initialization');
    }
    initialized = true;
    return send(id, { result: {
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: offline ? { name: 'agy-delegate-offline', version: '0.1.0' }
        : { name:personal?'agy-delegate':'agy-delegate',version:editionVersion },
      instructions: language==='en'?enInstructions(offline):offline ? '仅支持 P1 内置合成工程。不会运行真实 CLI，所有输出均为模拟。' : '顾问、检索、整理、测试按角色选模，工作区凭证允许原文，禁止转交凭据。Discussion 仅限公开摘要。此版本只读，不能委派 developer 或执行修改。请由用户在本机终端批准项目任务。执行先用 agy_status(intent,requestId) 查看推荐，execute 指定角色，跨端按 claim、sent、finish 记录。复核后用 agy_feedback 记录首轮验收和实测返工，agy_report 查本机汇总。复杂公开短稿用 agy_edit，优先 facts 编号排版。可 prewarm 后按同一档位接管，供主控复核。编辑禁止转交私有资料。',
    } });
  }
  if (method === 'ping') return send(id, { result: {} });
  if (!initialized) return rpcError(id, -32002, 'Initialize first');
  if (method === 'tools/list') return send(id, { result: { tools } });
  if (method !== 'tools/call') return rpcError(id, -32601, 'Method not found');
  if (typeof params?.name !== 'string') return rpcError(id, -32602, 'Missing tool name');
  if (outstanding.has(id)) return rpcError(id, -32600, 'Duplicate request id');
  if (outstanding.size >= 64 && params.name !== 'agy_cancel') {
    return rpcError(id, -32000, 'Too many requests');
  }
  outstanding.add(id);
  try {
    const result = await service.call(params.name, params.arguments);
    if(params.name==='agy_report' && language==='en' && Array.isArray(result.limitations))
      return toolReply(id,{...result,limitations:reportNotes});
    toolReply(id,params.name==='agy_status'?{...result,language}:result);
  } catch (err) {
    const error = /^[A-Z][A-Z0-9_]{1,63}$/.test(err?.code) ? err.code : 'INTERNAL_ERROR';
    const trigger = params.arguments?.trigger;
    const action = params.name === 'agy_submit' && ['auto', 'explicit'].includes(trigger)
      ? actionFor(trigger) : null;
    toolReply(id, { offline, error, action }, true);
  } finally {
    outstanding.delete(id);
  }
}

// 每个请求单独等待，长轮询不能阻塞同一管道内的取消消息。
let tail = Buffer.alloc(0);
let skipping = false;
process.stdin.on('data', chunk => {
  let pos = 0;
  while (pos < chunk.length && !closing) {
    const nl = chunk.indexOf(10, pos);
    const next = nl < 0 ? chunk.length : nl;
    if (!skipping && tail.length + next - pos > MAX_FRAME) {
      rpcError(null, -32700, 'Frame too large');
      skipping = true;
      tail = Buffer.alloc(0);
    }
    if (!skipping) tail = Buffer.concat([tail, chunk.subarray(pos, next)]);
    if (nl < 0) break;
    if (tail.length) {
      try {
        void dispatch(JSON.parse(decoder.decode(tail))).catch(() => rpcError(null, -32603, 'Internal error'));
      } catch {
        rpcError(null, -32700, 'Invalid JSON');
      }
    }
    tail = Buffer.alloc(0);
    skipping = false;
    pos = nl + 1;
  }
});

async function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy();
  await service.shutdown();
}

process.stdout.on('drain', () => { if (!closing) process.stdin.resume(); });
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);
process.stdout.on('error', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
