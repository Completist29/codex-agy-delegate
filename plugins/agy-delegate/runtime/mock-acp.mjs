import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const scenario = process.argv[2];
const directModel = 'gemini-4-neon';
const orchestrator = 'gemini-pro-orchestrator-neon';
const sessionId = 'mock-' + randomUUID();
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_EVIDENCE_CHARS = 8000;
const BUDGET_TOKENS = 10000;

let initialized = false;
let sessionCreated = false;
let evidenceEnabled = false;
let selectedModel = orchestrator;
let effort = 'medium';
let active;
let nextEvidenceId = 0;
let inputTokens = 0;
let outputTokens = 0;
const evidenceRequests = new Map();

function send(message) {
  const frame = JSON.stringify({ jsonrpc: '2.0', ...message });
  if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error('模拟器输出帧过长');
  process.stdout.write(frame + '\n');
}

function rpcError(id, code, message, errorCode) {
  send({ id, error: { code, message, data: { code: errorCode } } });
}

function configOptions() {
  const models = [{ value: orchestrator, name: 'Orchestrator (Neon)' }];
  if (scenario !== 'no-neon') models.push({ value: directModel, name: 'Gemini 4 Neon' });
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: selectedModel, options: models },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
    },
  ];
}

function update(update) {
  send({ method: 'session/update', params: { sessionId, update } });
}

// mock/* 帧及 _meta.mock* 是离线夹具扩展，用于验证资料回调和本轮运行证据。
function requestEvidence(turn, method, args) {
  if (turn !== active) return Promise.reject(new Error('模拟提问已结束'));
  const id = 'evidence-' + ++nextEvidenceId;
  return new Promise((resolve, reject) => {
    evidenceRequests.set(id, { turn, resolve, reject });
    send({ id, method: 'mock/evidence', params: { sessionId, promptId: turn.id, method, args } });
  });
}

async function readEvidence(turn, term) {
  const found = await requestEvidence(turn, 'search', { term });
  const id = found?.items?.[0]?.id;
  if (typeof id !== 'string' || !id) {
    throw Object.assign(new Error('模拟取证未找到资料'), { code: 'EVIDENCE_NOT_FOUND' });
  }
  const read = await requestEvidence(turn, 'read', { id, offset: 1, limit: 20 });
  if (typeof read?.receiptId !== 'string' || !read.receiptId || typeof read.text !== 'string' || !read.text.trim()) {
    throw Object.assign(new Error('模拟取证读取结果无效'), { code: 'EVIDENCE_ERROR' });
  }
  return read;
}

function release(turn) {
  if (!turn || active !== turn) return;
  active = undefined;
  clearTimeout(turn.timer);
  for (const [id, pending] of evidenceRequests) {
    if (pending.turn !== turn) continue;
    evidenceRequests.delete(id);
    pending.reject(new Error('模拟提问已结束'));
  }
}

async function complete(turn) {
  try {
    let answer = '第 ' + turn.round + ' 轮。';
    const evidenceIds = [];
    if (evidenceEnabled) {
      const first = await readEvidence(turn, 'toolbar');
      // 第二次检索直接取自第一份资料中的依赖声明。
      const dependency = /^[ \t]*DEPENDS:[ \t]*([^\s]+)[ \t]*$/mu.exec(first.text)?.[1];
      if (!dependency) {
        throw Object.assign(new Error('模拟取证缺少依赖声明'), { code: 'EVIDENCE_NOT_FOUND' });
      }
      const second = await readEvidence(turn, dependency);
      evidenceIds.push(first.receiptId, second.receiptId);
      answer += '\n' + second.text.slice(0, MAX_EVIDENCE_CHARS);
    } else {
      answer += '\n模拟答复已生成。';
    }
    if (turn !== active) return;

    if (scenario !== 'unverified') {
      send({
        method: 'mock/model_observed',
        params: { sessionId, promptId: turn.id, model: scenario === 'wrong-model' ? orchestrator : directModel },
      });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } });

    const promptBytes = turn.prompt.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
    const count = {
      inputTokens: Math.max(1, Math.ceil(promptBytes / 4)),
      outputTokens: Math.ceil(Buffer.byteLength(answer) / 4),
    };
    inputTokens += count.inputTokens;
    outputTokens += count.outputTokens;
    send({ id: turn.id, result: { stopReason: 'end_turn', _meta: { mockUsage: count, mockEvidenceIds: evidenceIds } } });
  } catch (error) {
    if (turn === active) rpcError(turn.id, -32000, '模拟提问失败', error?.code ?? 'EVIDENCE_ERROR');
  } finally {
    release(turn);
  }
}

function handle({ id, method, params }) {
  if (method === 'initialize') {
    if (initialized || params?.protocolVersion !== 1) {
      rpcError(id, -32602, '模拟初始化参数无效', 'PROTOCOL_ERROR');
      return;
    }
    initialized = true;
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'offline-mock-acp', version: '1' } } });
    return;
  }

  if (method === 'session/new') {
    if (!initialized || sessionCreated || !Array.isArray(params?.mcpServers) || params.mcpServers.length) {
      rpcError(id, -32602, '模拟会话参数无效', 'PROTOCOL_ERROR');
      return;
    }
    sessionCreated = true;
    evidenceEnabled = params._meta?.mockEvidenceEnabled === true;
    const availableCommands = scenario === 'no-usage' ? [] : [{ name: 'usage', description: '显示模拟会话用量' }];
    update({ sessionUpdate: 'available_commands_update', availableCommands });
    send({ id, result: { sessionId, configOptions: configOptions() } });
    return;
  }

  if (!sessionCreated || params?.sessionId !== sessionId) {
    if (id !== undefined) rpcError(id, -32602, '模拟会话标识无效', 'PROTOCOL_ERROR');
    return;
  }

  if (method === 'session/set_config_option') {
    const { configId, value } = params;
    if (!configOptions().find(choice => choice.id === configId)?.options.some(option => option.value === value)) {
      rpcError(id, -32602, '模拟会话配置选项无效', 'PROTOCOL_ERROR');
      return;
    }
    if (configId === 'model') selectedModel = value;
    else effort = value;
    send({ id, result: { configOptions: configOptions() } });
    return;
  }

  if (method === 'session/cancel' && id === undefined) {
    const turn = active;
    if (!turn) return;
    release(turn);
    send({ id: turn.id, result: { stopReason: 'cancelled' } });
    return;
  }

  if (method !== 'session/prompt') {
    if (id !== undefined) rpcError(id, -32601, '未知的模拟 ACP 方法', 'PROTOCOL_ERROR');
    return;
  }

  if (active) {
    rpcError(id, -32000, '模拟 ACP 已有在途请求', 'BUSY');
    return;
  }
  const { prompt } = params;
  const round = params._meta?.mockRound;
  if (!Array.isArray(prompt) || !prompt.length
      || !prompt.every(item => item?.type === 'text' && typeof item.text === 'string')
      || selectedModel !== directModel || effort !== 'high') {
    rpcError(id, -32602, '模拟提问参数无效', 'PROTOCOL_ERROR');
    return;
  }
  if (round === undefined && prompt.length === 1 && prompt[0].text === '/usage' && scenario !== 'no-usage') {
    const remainingPercent = Math.max(0, 100 * (1 - (inputTokens + outputTokens) / BUDGET_TOKENS));
    send({ id, result: { stopReason: 'end_turn', _meta: { mockUsage: { inputTokens, outputTokens, remainingPercent } } } });
    return;
  }
  if (!Number.isSafeInteger(round) || round < 1) {
    rpcError(id, -32602, '模拟提问轮次无效', 'PROTOCOL_ERROR');
    return;
  }
  if (scenario === 'disconnect') process.exit(0);

  const turn = { id, round, prompt };
  active = turn;
  if (scenario === 'hang') return;
  if (scenario === 'slow') {
    turn.timer = setTimeout(() => void complete(turn), 700);
  } else {
    void complete(turn);
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  try {
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error('模拟器收到过长帧');
    const frame = JSON.parse(line);
    if (frame?.jsonrpc !== '2.0') throw new Error('模拟器收到无效协议帧');
    if (frame.method) {
      handle(frame);
      return;
    }
    const pending = evidenceRequests.get(frame.id);
    if (!pending) return;
    evidenceRequests.delete(frame.id);
    if (frame.error) {
      pending.reject(Object.assign(new Error(frame.error.message), { code: frame.error.data?.code }));
    } else {
      pending.resolve(frame.result);
    }
  } catch {
    release(active);
    process.exitCode = 1;
    input.close();
    process.stdin.destroy();
  }
});
input.on('close', () => release(active));
