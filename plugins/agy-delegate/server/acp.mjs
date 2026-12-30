import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MOCK = fileURLToPath(new URL('../runtime/mock-acp.mjs', import.meta.url));
const MODEL = 'gemini-4-neon';
const EFFORT = 'high';
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 32 * 1024;
const RPC_TIMEOUT_MS = 3500;
const CANCEL_TIMEOUT_MS = 1200;
const SCENARIOS = new Set([
  'ok', 'slow', 'hang', 'disconnect', 'wrong-model', 'unverified', 'no-neon', 'no-usage',
]);
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(id) {
  return Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128);
}

function usageCounts(value) {
  if (!record(value) || !Number.isSafeInteger(value.inputTokens) || value.inputTokens < 0
      || !Number.isSafeInteger(value.outputTokens) || value.outputTokens < 0) {
    throw failure('PROTOCOL_ERROR', '模拟 ACP 用量回执无效');
  }
  return { inputTokens: value.inputTokens, outputTokens: value.outputTokens };
}

function settlesBefore(promise, timeoutMs) {
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export class OfflineAcp {
  #child;
  #childClosed;
  #opening;
  #closing;
  #terminalError;
  #session;
  #ready;
  #pending = new Map();
  #nextId = 0;
  #fragment = Buffer.alloc(0);
  #decoder = new TextDecoder('utf-8', { fatal: true });
  #commands;
  #active;
  #usagePending = false;
  #scenario;
  #onEvidence;

  constructor({ scenario = 'ok', onEvidence } = {}) {
    if (!SCENARIOS.has(scenario) || (onEvidence !== undefined && typeof onEvidence !== 'function')) {
      throw failure('INVALID_ARGUMENT', '模拟 ACP 参数无效');
    }
    this.#scenario = scenario;
    this.#onEvidence = onEvidence;
  }

  get usable() {
    return Boolean(this.#ready && !this.#terminalError && !this.#child.stdin.destroyed
      && this.#child.exitCode === null && this.#child.signalCode === null);
  }

  async open() {
    if (this.#closing || this.#terminalError) {
      throw this.#terminalError ?? failure('CLOSED', '模拟 ACP 已关闭');
    }
    this.#opening ??= this.#open();
    return this.#opening;
  }

  async #open() {
    try {
      // 固定执行当前 Node 和本地模拟器，子进程不继承用户环境和 Node 启动选项。
      this.#child = spawn(process.execPath, [MOCK, this.#scenario], {
        cwd: fileURLToPath(new URL('../runtime/', import.meta.url)),
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      this.#childClosed = new Promise(resolve => {
        this.#child.once('close', () => {
          this.#fail(failure('DISCONNECTED', '模拟 ACP 子进程已退出'), false);
          resolve(true);
        });
      });
      this.#child.on('error', () => this.#fail(failure('DISCONNECTED', '模拟 ACP 子进程失败')));
      this.#child.stdin.on('error', () => this.#fail(failure('DISCONNECTED', '模拟 ACP 输入管道中断')));
      this.#child.stdout.on('error', () => this.#fail(failure('DISCONNECTED', '模拟 ACP 输出管道中断')));
      this.#child.stdout.on('data', chunk => this.#receive(chunk));

      const initialized = await this.#rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
      if (initialized?.protocolVersion !== 1) {
        throw failure('PROTOCOL_ERROR', '模拟端未确认 ACP 协议版本 1');
      }

      const session = await this.#rpc('session/new', {
        cwd: fileURLToPath(new URL('../runtime/', import.meta.url)),
        mcpServers: [],
        _meta: { mockEvidenceEnabled: this.#onEvidence !== undefined },
      });
      if (typeof session?.sessionId !== 'string' || !session.sessionId) {
        throw failure('PROTOCOL_ERROR', '模拟端未返回有效会话');
      }
      this.#session = session.sessionId;
      const modelOptions = await this.#select(session.configOptions, 'model', MODEL, 'MODEL_UNAVAILABLE');
      await this.#select(modelOptions, 'thought_level', EFFORT, 'EFFORT_UNAVAILABLE');
      const usageSupported = this.#commands?.sessionId === this.#session
        && this.#commands.availableCommands.some(command => command.name === 'usage');
      this.#ready = Object.freeze({ sessionId: this.#session, sessionModel: MODEL, effort: EFFORT, usageSupported });
      return this.#ready;
    } catch (error) {
      this.#fail(error);
      await this.close();
      throw error;
    }
  }

  async #select(options, category, value, code) {
    const choice = Array.isArray(options) && options.find(option => option?.category === category);
    if (choice?.type !== 'select' || typeof choice.id !== 'string'
        || !Array.isArray(choice.options) || !choice.options.some(option => option?.value === value)) {
      throw failure(code, '模拟 ACP 未提供所需选项 ' + value);
    }
    if (choice.currentValue === value) return options;

    const result = await this.#rpc('session/set_config_option', {
      sessionId: this.#session, configId: choice.id, value,
    });
    if (!Array.isArray(result?.configOptions)
        || !result.configOptions.some(option => option?.id === choice.id && option.currentValue === value)) {
      throw failure(code, '模拟 ACP 未确认所需选项 ' + value);
    }
    return result.configOptions;
  }

  async prompt({ question, constraints = [], round = 1 } = {}) {
    this.#requireReady();
    if (this.#active || this.#usagePending) {
      throw failure('BUSY', '模拟 ACP 已有在途请求');
    }
    if (typeof question !== 'string' || !question.trim() || !Number.isSafeInteger(round) || round < 1
        || (typeof constraints !== 'string'
          && (!Array.isArray(constraints) || !constraints.every(item => typeof item === 'string')))) {
      throw failure('INVALID_ARGUMENT', '模拟 ACP 提问参数无效');
    }
    const active = { text: '', model: undefined };
    this.#active = active;
    const prompt = [{ type: 'text', text: question }];
    if (constraints.length) prompt.push({ type: 'text', text: [constraints].flat().join('\n') });
    const request = this.#request('session/prompt', {
      sessionId: this.#session, prompt, _meta: { mockRound: round },
    });
    active.id = request.id;
    active.completion = this.#completePrompt(active, request.promise);
    return active.completion;
  }

  async #completePrompt(active, response) {
    try {
      const result = await response;
      if (result?.stopReason === 'cancelled') {
        active.cancelled = true;
        throw failure('CANCELLED', '模拟 ACP 已确认取消原提问');
      }
      if (result?.stopReason !== 'end_turn' || !active.text
          || !Array.isArray(result._meta?.mockEvidenceIds)
          || !result._meta.mockEvidenceIds.every(id => typeof id === 'string' && id.length > 0)) {
        throw failure('PROTOCOL_ERROR', '模拟 ACP 提问回执无效');
      }
      if (!active.model) throw failure('MODEL_UNVERIFIED', '模拟 ACP 未提供本轮运行模型');
      if (active.model !== MODEL) throw failure('MODEL_MISMATCH', '模拟 ACP 本轮运行模型与所选模型不同');
      return {
        text: active.text,
        stopReason: result.stopReason,
        observedModel: active.model,
        usage: usageCounts(result._meta.mockUsage),
        evidenceIds: result._meta.mockEvidenceIds,
      };
    } finally {
      this.#active = undefined;
    }
  }

  async usage() {
    this.#requireReady();
    if (!this.#ready.usageSupported) {
      return { source: 'unavailable', inputTokens: null, outputTokens: null, remainingPercent: null };
    }
    if (this.#active || this.#usagePending) throw failure('BUSY', '模拟 ACP 已有在途请求');

    this.#usagePending = true;
    try {
      const result = await this.#rpc('session/prompt', {
        sessionId: this.#session, prompt: [{ type: 'text', text: '/usage' }],
      });
      const usage = result?._meta?.mockUsage;
      if (result?.stopReason !== 'end_turn' || !Number.isFinite(usage?.remainingPercent)
          || usage.remainingPercent < 0 || usage.remainingPercent > 100) {
        throw failure('PROTOCOL_ERROR', '模拟 ACP /usage 回执无效');
      }
      return { source: 'mock-acp:/usage', ...usageCounts(usage), remainingPercent: usage.remainingPercent };
    } finally {
      this.#usagePending = false;
    }
  }

  async cancel() {
    const active = this.#active;
    if (!active) return true;
    if (!active.cancellation) {
      active.cancellation = this.#cancel(active);
    }
    return active.cancellation;
  }

  async #cancel(active) {
    active.cancelRequested = true;
    try {
      this.#send({ method: 'session/cancel', params: { sessionId: this.#session } });
    } catch {
      return false;
    }
    const confirmed = active.completion.then(() => false, () => active.cancelled === true);
    return settlesBefore(confirmed, CANCEL_TIMEOUT_MS);
  }

  async close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close() {
    this.#fail(failure('CLOSED', '模拟 ACP 已关闭'), false);
    if (!this.#child) return true;
    this.#child.stdin.end();
    if (await settlesBefore(this.#childClosed, 350)) return true;

    // 仅回收本实例直接创建的子进程，等待其 close 事件确认。
    this.#child.kill();
    return settlesBefore(this.#childClosed, 2000);
  }

  #requireReady() {
    if (this.#terminalError) throw this.#terminalError;
    if (!this.#ready) throw failure('NOT_OPEN', '模拟 ACP 会话尚未就绪');
  }

  #fail(error, terminate = true) {
    if (this.#terminalError) return;
    this.#terminalError = error;
    for (const pending of this.#pending.values()) pending.finish(error);
    if (terminate) this.#child?.kill();
  }

  #rpc(method, params) {
    return this.#request(method, params).promise;
  }

  #request(method, params) {
    const id = ++this.#nextId;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(failure('TIMEOUT', '模拟 ACP 请求超时 ' + method)), RPC_TIMEOUT_MS);
      const finish = (error, result) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      this.#pending.set(id, { finish });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        finish(error);
      }
    });
    return { id, promise };
  }

  #send(message) {
    if (this.#terminalError) throw this.#terminalError;
    const wire = JSON.stringify({ jsonrpc: '2.0', ...message });
    if (Buffer.byteLength(wire) > MAX_FRAME_BYTES) {
      const error = failure('FRAME_TOO_LARGE', '模拟 ACP 发送帧过长');
      if ('method' in message && 'id' in message) error.dispatch = 'not_sent';
      throw error;
    }
    this.#child.stdin.write(wire + '\n');
  }

  #receive(chunk) {
    if (this.#terminalError) return;
    try {
      let offset = 0;
      while (offset < chunk.length && !this.#terminalError) {
        const end = chunk.indexOf(10, offset);
        const tail = chunk.subarray(offset, end < 0 ? chunk.length : end);
        const length = this.#fragment.length + tail.length;
        if (length > MAX_FRAME_BYTES) throw failure('FRAME_TOO_LARGE', '模拟 ACP 响应帧过长');
        const line = Buffer.concat([this.#fragment, tail], length);
        if (end < 0) {
          this.#fragment = line;
          break;
        }
        this.#fragment = Buffer.alloc(0);
        this.#dispatch(JSON.parse(this.#decoder.decode(line)));
        offset = end + 1;
      }
    } catch (error) {
      this.#fail(error?.code === 'FRAME_TOO_LARGE'
        ? error : failure('PROTOCOL_ERROR', '模拟 ACP 收到无效 JSON-RPC 帧'));
    }
  }

  #dispatch(frame) {
    if (!record(frame) || frame.jsonrpc !== '2.0' || ('id' in frame && !validId(frame.id))) {
      throw failure('PROTOCOL_ERROR', '模拟 ACP 帧标识无效');
    }
    if ('method' in frame) {
      if (typeof frame.method !== 'string' || 'result' in frame || 'error' in frame) {
        throw failure('PROTOCOL_ERROR', '模拟 ACP 方法帧无效');
      }
      if ('id' in frame) {
        void this.#serve(frame).catch(() => {
          // 会话关闭后丢弃异步工具结果，在途时将发送失败视为断线。
          this.#fail(failure('DISCONNECTED', '模拟 ACP 工具回执无法发送'));
        });
      } else {
        this.#notify(frame.method, frame.params);
      }
      return;
    }

    const pending = this.#pending.get(frame.id);
    if (!pending || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) {
      throw failure('PROTOCOL_ERROR', '模拟 ACP 回执标识无效');
    }
    if ('error' in frame) {
      if (!Number.isInteger(frame.error?.code) || typeof frame.error.message !== 'string') {
        throw failure('PROTOCOL_ERROR', '模拟 ACP 错误回执无效');
      }
      const code = frame.error.data?.code;
      pending.finish(failure(typeof code === 'string' && ERROR_CODE.test(code) ? code : 'RPC_ERROR', frame.error.message));
    } else {
      pending.finish(null, frame.result);
    }
  }

  #notify(method, params) {
    if (method === 'session/update') {
      const update = params?.update;
      if (update?.sessionUpdate === 'available_commands_update') {
        if (typeof params.sessionId !== 'string' || !Array.isArray(update.availableCommands)
            || update.availableCommands.some(command => typeof command?.name !== 'string')) {
          throw failure('PROTOCOL_ERROR', '模拟 ACP 命令公告无效');
        }
        this.#commands = { sessionId: params.sessionId, availableCommands: update.availableCommands };
      } else if (this.#active && params?.sessionId === this.#session && update?.sessionUpdate === 'agent_message_chunk') {
        if (update.content?.type !== 'text' || typeof update.content.text !== 'string'
            || this.#active.text.length + update.content.text.length > MAX_TEXT_CHARS) {
          throw failure('PROTOCOL_ERROR', '模拟 ACP 文本更新无效');
        }
        this.#active.text += update.content.text;
      }
    }
    // 这是模拟器的扩展通知，运行模型必须按本次请求的标识单独确认。
    if (method === 'mock/model_observed' && this.#active && params?.sessionId === this.#session
        && params.promptId === this.#active.id && typeof params.model === 'string' && params.model) {
      if (this.#active.model !== undefined) throw failure('PROTOCOL_ERROR', '模拟 ACP 重复报告运行模型');
      this.#active.model = params.model;
    }
  }

  async #serve({ id, method, params }) {
    if (method !== 'mock/evidence' || !this.#onEvidence) {
      this.#send({ id, error: { code: -32601, message: '未知的模拟 ACP 服务端方法' } });
      return;
    }
    const active = this.#active;
    const operation = params?.method;
    if (params?.sessionId !== this.#session || !active || params.promptId !== active.id
        || (operation !== 'search' && operation !== 'read') || !record(params.args)) {
      this.#send({ id, error: { code: -32602, message: '模拟 ACP 取证参数无效' } });
      return;
    }
    if (active.cancelRequested) return;
    try {
      const result = await this.#onEvidence(operation, params.args);
      if (this.#active !== active || active.cancelRequested || this.#terminalError) return;
      if (!record(result)) throw failure('EVIDENCE_ERROR', '模拟 ACP 取证结果无效');
      this.#send({ id, result });
    } catch (error) {
      if (this.#active !== active || active.cancelRequested || this.#terminalError) return;
      const code = typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : 'EVIDENCE_ERROR';
      this.#send({ id, error: { code: -32000, message: '模拟 ACP 取证失败', data: { code } } });
    }
  }
}
