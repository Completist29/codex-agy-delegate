// CLI 子进程和所有自定义配置均位于本任务的隔离运行目录。
import { PIPE_PREFIX, validArguments } from '../runtime/workspace-mcp.mjs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failure, NEON } from './policy.mjs';
import { defaults, expectedName, validateChoice } from './settings.mjs';
import { legacyFixture } from './cli-runtime-binding.mjs';
import { checkedExecutable, cliEnvironment, protocolVersion, validateProtocol, validateRun, verifyRuntime } from './cli-runtime.mjs';
import { readObservation } from '../runtime/p3-observe.mjs';

export { binary, expectedHash } from './cli-runtime.mjs';
const workspaceToolEntry = fileURLToPath(new URL('../runtime/workspace-mcp.mjs',import.meta.url));
const permissions = { ask: [], deny: ['write_file(*)', 'command(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'] };
const settingsFor = allow => ({useG1Credits:false, toolPermission:'strict', permissions:{...permissions,allow}});
export const settings = settingsFor(legacyFixture ? [legacyFixture.permission] : []);
export const liveSettings = settingsFor(['mcp(p3review/workspace)']);

export function modelSelection(options, target=NEON) {
  const model = options?.find(o => o.id === 'model');
  const effort = options?.find(o => o.id === 'thought_level');
  const available = (model?.options ?? []).flatMap(o => o.options ?? [o]);
  if (!available.some(v => v.value === target)) throw failure(target===NEON ? 'NO_DIRECT_NEON' : 'MODEL_UNAVAILABLE');
  return { model: model.currentValue, effort: effort?.currentValue ?? null };
}

function evidenceKey(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const {op,...args} = input;
  if (!validArguments(op,args)) return null;
  return JSON.stringify(Object.entries(input).sort(([a],[b])=>a.localeCompare(b)));
}

// 宿主不宣告任何文件或终端能力。只允许对指定服务的特定操作进行单次确认。
export function permissionReply(params, scoped = false, live = false) {
  const call = params?.toolCall ?? {};
  const name = String(call.title ?? '');
  const info = call.rawInput ?? {};
  // MCP 调用也可能归为 execute。核对本轮观测、服务、方法及一次性选项。
  const exact = live
    ? name === 'MCP Tool workspace' && info.ServerName === 'p3review' && info.ToolName === 'workspace'
      && Object.keys(info).length === 3 && !!evidenceKey(info.Arguments)
    : legacyFixture?.permissionMatches(call) === true;
  const once = Array.isArray(params?.options) ? params.options.filter(o=>o?.kind === 'allow_once') : [];
  const [onceOption] = once;
  if (scoped && exact && once.length === 1 && typeof onceOption.optionId === 'string' && onceOption.optionId &&
      !params.options.some(o=>o?.kind !== 'allow_once' && o?.optionId === onceOption.optionId) &&
      ['execute','other','read'].includes(call.kind)) {
    return { outcome: { outcome: 'selected', optionId: onceOption.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

export function quotaSummary(text, live = false) {
  const section = text.split(/quota/i).slice(1).join(' ');
  const gemini = section.split(/Gemini/i)[1]?.split(/Claude|GPT|Third.party/i)[0] ?? '';
  const levels = Array.from(gemini.matchAll(/\b(\d{1,3})%/g), m => Number(m[1]));
  if (live && levels.length >= 2 && levels.slice(0,2).includes(0)) throw failure('QUOTA');
  if (levels.length < 2 || levels.some(v => v <= 0 || v > 100)) throw failure('QUOTA_UNCONFIRMED');
  return levels.slice(0, 2);
}

function workspaceServer(server) {
  const args = ['--permission', '--allow-fs-read=' + workspaceToolEntry, workspaceToolEntry];
  const env = server?.env;
  if (server?.name !== 'p3review' || server.command !== process.execPath ||
      !Array.isArray(server.args) || server.args.length !== args.length || !args.every((arg,i)=>server.args[i]===arg) ||
      !Array.isArray(env) || env.length !== 4) throw failure('INVALID_SERVER');
  const values = new Map(env.map(pair=>[pair?.name,pair?.value]));
  const pipe = values.get('AGY_P3_PIPE');
  if (typeof pipe !== 'string' || !pipe.startsWith(PIPE_PREFIX) || !/^[a-f0-9]{32}$/.test(pipe.slice(PIPE_PREFIX.length)) ||
      !/^[a-f0-9]{64}$/.test(values.get('AGY_P3_SECRET') ?? '') ||
      values.get('NODE_OPTIONS') !== '' || values.get('NODE_PATH') !== '') throw failure('INVALID_SERVER');
  return {name:server.name, command:process.execPath, args, env:env.map(({name,value})=>({name,value}))};
}

export class NativeSession {
  #child;
  #closed;
  #id = 0;
  #pending = new Map();
  #remaining = '';
  #active;
  #working;
  #session;
  #initial;
  #probing = false;
  #target;
  #discussion;
  #closeFeature = false;
  #ended = false;
  #waitingCommands;
  #commandsSession;
  #permissionIndex = 0;
  #server;
  #canRead;
  #run;
  #attestation;
  #closePromise;
  #authorized = new Set();
  #approved = [];
  consume(op,args) {
    const index = this.#approved.indexOf(evidenceKey({op,...args}));
    if (index === -1 || !this.#active || this.#active.cancelling || !this.#readAllowed()) return false;
    this.#approved.splice(index,1);
    return true;
  }
  #matches() {
    return this.#model?.model===this.#target.model && (!this.#server || this.#model.effort===this.#target.effort);
  }
  get usable() { return !this.#ended && !this.#broken && this.#matches(); }
  get imageSupport() { return this.#initial?.agentCapabilities?.promptCapabilities?.image === true; }
  #readAllowed() {
    if (this.#discussion || this.#ended || this.#broken) return false;
    try { return this.#canRead() === true; } catch { return false; }
  }
  #checkedObservation() {
    try {
      const rows = readObservation(dirname(this.#working)).filter(e=>e.event==='PreToolUse');
      if (rows.length !== this.#permissionIndex + 1 || rows.length > (this.#server ? 40 : 2)) return false;
      this.#permissionIndex = rows.length;
      const last = rows.at(-1);
      return this.#server ? last.category === 'workspace' && last.model === expectedName(this.#target) :
        legacyFixture?.observed(last) === true;
    } catch { return false; }
  }
  #usage = false;
  #model;
  #broken;
  #decoder = new TextDecoder('utf8', { fatal: true });
  events = [];
  permissions = [];
  get model() { return this.#model; }

  constructor(run, server = null, canRead = ()=>false, choice=defaults, discussion=false, attestation) {
    this.#target = validateChoice(choice);
    this.#discussion = discussion === true;
    this.#canRead = canRead;
    if (server ? server.name !== 'p3review' : !legacyFixture || this.#discussion) throw failure('INVALID_SERVER');
    this.#server = server;
    this.#run = run;
    this.#attestation = attestation;
    this.#working = join(run,'workspace');
    this.#waitingCommands = Promise.withResolvers();
  }

  #launch(attestation) {
    const run = this.#run;
    validateRun(run,this.#server ? 'agy-p3-' : legacyFixture.prefix);
    const profile = join(run,'profile');
    const settings = this.#discussion ? settingsFor([]) : this.#server ? liveSettings : settingsFor([legacyFixture.permission]);
    const args = ['--settings', JSON.stringify(settings), 'acp', '--stdio',
      '--gemini-dir', join(profile,'.gemini'), '--log-file', join(run, 'probe.log'),
      '--include-default-customizations=false', '--disable-telemetry', '--agent', this.#server ? 'p3-reader' : legacyFixture.agent];
    this.#child = spawn(checkedExecutable(attestation), args, { env: cliEnvironment(profile), cwd: this.#working,
      shell: false, stdio: ['pipe','pipe','ignore'], windowsHide: true });
    this.#closed = new Promise(resolveClose => this.#child.once('close', (code, signal) => {
      this.#fail('ACP_CLOSED');
      resolveClose({ code, signal });
    }));
    for (const stream of [this.#child, this.#child.stdin, this.#child.stdout]) {
      stream.on('error', () => this.#fail('ACP_IO'));
    }
    this.#child.stdout.on('data', chunk => {
      try {
        this.#remaining += this.#decoder.decode(chunk, { stream: true });
        let end;
        while ((end = this.#remaining.indexOf('\n')) !== -1) {
          const line = this.#remaining.slice(0, end).trim();
          this.#remaining = this.#remaining.slice(end + 1);
          if (line) this.#dispatch(JSON.parse(line));
        }
        if (this.#remaining.length > 1_048_576) this.#fail('FRAME_LIMIT');
      } catch { this.#fail('BAD_ACP_FRAME'); }
    });
  }

  #fail(code) {
    this.#broken ??= code;
    for (const p of this.#pending.values()) p.reject(failure(code));
    this.#pending.clear();
  }
  #send(frame) {
    if (this.#broken || this.#ended) throw failure(this.#broken ?? 'ACP_CLOSED');
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }
  async #rpc(method, params, timeoutMs = 35_000, lifecycle) {
    const id = ++this.#id;
    const q = Promise.withResolvers();
    const timer = setTimeout(() => q.reject(failure('ACP_TIMEOUT')), timeoutMs);
    q.received = lifecycle?.received;
    this.#pending.set(id, q);
    try {
      lifecycle?.before();
      this.#send({ id, method, params });
      lifecycle?.sent();
      return await q.promise;
    } finally { clearTimeout(timer); this.#pending.delete(id); }
  }
  #dispatch(frame) {
    if (frame.jsonrpc !== '2.0') return this.#fail('INVALID_RPC');
    if (!frame.method) {
      const q = this.#pending.get(frame.id);
      if (!q) return;
      q.received?.();
      if (frame.error) {
        const msg = frame.error.message ?? '';
        const code = /not logged|authenticate|login|sign in/i.test(msg) ? 'AUTH_REQUIRED' :
          /location|eligib/i.test(msg) ? 'ELIGIBILITY' :
          /agent .*not found|unknown agent/i.test(msg) ? 'AGENT_NOT_FOUND' :
          /quota|resource.exhausted/i.test(msg) ? 'QUOTA' : 'ACP_ERROR_' + Math.abs(Number(frame.error.code));
        q.reject(failure(code));
      } else q.resolve(frame.result);
      return;
    }
    const params = frame.params ?? {};
    if (frame.id != null) {
      if (frame.method === 'session/request_permission') {
        const callId = params.toolCall?.toolCallId;
        const permitted = !this.#server || (this.#readAllowed() && typeof callId === 'string' &&
          callId.length > 0 && callId.length <= 128 && !this.#authorized.has(callId));
        const result = permitted && this.#active && !this.#active.cancelling && params.sessionId === this.#session
          ? permissionReply(params, this.#checkedObservation(), !!this.#server) : {outcome:{outcome:'cancelled'}};
        const event = {kind:params.toolCall?.kind, decision:result.outcome.outcome,
          ...(!this.#server ? legacyFixture?.permissionDetails(params.toolCall) : {}),
          allowOnce:Array.isArray(params.options) && params.options.some(v=>v?.kind==='allow_once')};
        if (this.#server && result.outcome.outcome==='selected') {
          this.#authorized.add(callId);
          this.#approved.push(evidenceKey(params.toolCall.rawInput.Arguments));
        }
        this.permissions.push(event);
        this.#send({ id: frame.id, result });
      } else this.#send({ id: frame.id, error: { code: -32601, message: 'Not available' } });
      return;
    }
    if (frame.method !== 'session/update') return;
    const u = params.update;
    if (u?.sessionUpdate === 'available_commands_update') {
      this.#commandsSession = params.sessionId;
      this.#usage = u.availableCommands.some(v => v.name === 'usage');
      this.#waitingCommands.resolve();
    }
    if (!this.#session || params.sessionId !== this.#session) return;
    if (!this.#probing && u?.sessionUpdate === 'config_option_update' && u.configOptions?.some(o => o.id === 'model')) {
      this.#model = modelSelection(u.configOptions,this.#target.model);
      if (this.#active && !this.#matches()) this.#fail('MODEL_CHANGED');
    }
    if (!this.#active) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      this.#active.body += u.content.text;
      if (this.#active.body.length > 48_000) this.#fail('TEXT_LIMIT');
    }
    if (['tool_call','tool_call_update'].includes(u.sessionUpdate)) {
      const kind = ['read','other','execute','edit','delete','move','search','fetch','think','switch_mode'].includes(u.kind) ? u.kind : 'unspecified';
      const state = ['pending','in_progress','completed','failed'].includes(u.status) ? u.status : 'update';
      if (this.events.length < 256) this.events.push({ kind, state });
      if (this.events.length >= 256) this.#fail('TOOL_EVENT_LIMIT');
    }
  }
  async #initialize(fixtureArgs, probe = false) {
    if (!probe && !this.#server && !legacyFixture.validate(fixtureArgs)) throw failure('INVALID_PROBE');
    if (this.#child || this.#ended) throw failure('INVALID_PROBE');
    const servers = probe || this.#discussion ? [] : this.#server ? [workspaceServer(this.#server)] :
      legacyFixture.servers(this.#run,fixtureArgs);
    const attestation = this.#attestation ?? await verifyRuntime();
    if (this.#child || this.#ended) throw failure('INVALID_PROBE');
    this.#launch(attestation);
    this.#initial = await this.#rpc('initialize', {protocolVersion, clientCapabilities:{},
      clientInfo:this.#server ? {name:'agy-consult',version:'0.4.0'} : legacyFixture.client});
    validateProtocol(this.#initial);
    this.#closeFeature = !!this.#initial.agentCapabilities?.sessionCapabilities?.close;
    const result = await this.#rpc('session/new', {cwd:this.#working, mcpServers:servers});
    this.#session = result.sessionId;
    if (!this.#session) throw failure('NO_SESSION');
    return result.configOptions;
  }

  // 仅进行 ACP 配置协商，不提交问题，不加载工程或工具。
  async catalog() {
    this.#probing = true;
    const options = await this.#initialize([],true);
    const choices = (list,key)=> (list?.find(x=>x.id===key)?.options ?? []).flatMap(x=>x.options ?? [x])
      .map(x=>({value:x.value,name:x.name}));
    const models = choices(options,'model');
    const result = [];
    for (const item of models) {
      if (!/^[a-z0-9][a-z0-9_.-]{0,95}$/i.test(item.value) || /orchestrat|auto/i.test(item.value)) continue;
      const selected = await this.#rpc('session/set_config_option',{
        sessionId:this.#session,configId:'model',value:item.value,
      });
      const opts = selected.configOptions;
      if (opts?.find(x=>x.id==='model')?.currentValue !== item.value) throw failure('MODEL_UNVERIFIED');
      const efforts=choices(opts,'thought_level');
      for (const level of efforts) {
        const checked=await this.#rpc('session/set_config_option',{
          sessionId:this.#session,configId:'thought_level',value:level.value,
        });
        const actual=modelSelection(checked.configOptions,item.value);
        if (actual.model!==item.value || actual.effort!==level.value) throw failure('EFFORT_UNVERIFIED');
      }
      result.push({...item,efforts});
    }
    return {models,result};
  }

  async open(...fixtureArgs) {
    let options = await this.#initialize(fixtureArgs);
    const {model,effort}=this.#target;
    this.#model = modelSelection(options,model);
    if (this.#model.model !== model) {
      const changed = await this.#rpc('session/set_config_option', { sessionId:this.#session,configId:'model',value:model });
      options=changed.configOptions;
      this.#model=modelSelection(options,model);
    }
    if (this.#model.model!==model) throw failure('MODEL_UNVERIFIED');
    if (this.#server && this.#model.effort !== effort) {
      const levels=options.find(o=>o.id==='thought_level')?.options ?? [];
      if (!levels.some(o=>o.value===effort)) throw failure('EFFORT_UNAVAILABLE');
      const changed = await this.#rpc('session/set_config_option', {sessionId:this.#session,configId:'thought_level',value:effort});
      this.#model=modelSelection(changed.configOptions,model);
    }
    if (!this.#matches()) throw failure('MODEL_UNVERIFIED');
    let timer;
    try {
      await Promise.race([this.#waitingCommands.promise, new Promise(resolveWait => {
        timer = setTimeout(resolveWait, 4000);
      })]);
    } finally { clearTimeout(timer); }
    return { ...this.#model, usageSupported: this.#usage && this.#commandsSession === this.#session };
  }

  async cancel() {
    const active = this.#active;
    if (!active || !this.#session || this.#broken) return false;
    if (!active.cancelling) {
      active.cancelling = true;
      this.#send({method:'session/cancel',params:{sessionId:this.#session}});
    }
    let timer;
    try { return await Promise.race([active.done.promise, new Promise(r => {timer = setTimeout(()=>r(false),4000);})]); }
    finally { clearTimeout(timer); }
  }

  async turn(text, blocks = [], lifecycle) {
    if (this.#probing || this.#active || !this.#session || !this.usable) throw failure('NOT_READY');
    if (text === '/usage' && (!this.#usage || this.#commandsSession !== this.#session)) throw failure('NO_USAGE');
    if (blocks.length && (!this.#server || !this.imageSupport)) throw failure('IMAGES_UNSUPPORTED');
    this.#active = { body:'', done:Promise.withResolvers(), cancelling:false };
    try {
      const result = await this.#rpc('session/prompt', { sessionId: this.#session,
        prompt:[{type:'text',text}, ...blocks] }, this.#server ? (text === '/usage' ? 12_000 : 170_000) : 70_000, lifecycle);
      this.#active.done.resolve(result.stopReason === 'cancelled');
      if (this.#active.cancelling) throw failure('INCOMPLETE');
      if (result.stopReason !== 'end_turn' || !this.#matches()) throw failure('INCOMPLETE');
      const total = result.usage?.totalTokens;
      const tokens = Object.fromEntries(['inputTokens','outputTokens','totalTokens','thoughtTokens','cachedReadTokens']
        .map(k=>[k, Number.isSafeInteger(result.usage?.[k]) && result.usage[k]>=0 ? result.usage[k] : null]));
      return { text: this.#active.body, tokens, totalTokens: Number.isSafeInteger(total) ? total : null,
        stopReason: result.stopReason };
    } catch (err) {
      if (!this.#broken && !this.#active.cancelling) this.#send({ method: 'session/cancel', params: {sessionId:this.#session} });
      throw err;
    } finally { this.#approved = []; this.#active.done.resolve(false); this.#active = null; }
  }

  close() { return this.#closePromise ??= this.#stop(); }

  async #stop() {
    if (!this.#child) {
      this.#ended = true;
      return {notStarted:true, confirmed:false};
    }
    if (this.#active && !this.#active.cancelling) {
      try { await this.cancel(); } catch { /* 无回执时仍须回收进程。 */ }
    }
    if (!this.#ended) {
      let confirmed = false;
      if (this.#session && this.#closeFeature && !this.#broken) {
        try {
          await this.#rpc('session/close', { sessionId: this.#session }, 4500);
          confirmed = true;
        } catch { /* 单独检查进程退出，不能把它当作会话关闭回执。 */ }
      }
      this.#ended = true;
      this.confirmed = confirmed;
      this.#child.stdin.end();
    }
    const timer = setTimeout(() => { if (this.#child.exitCode === null) { try { this.#child.kill(); } catch { /* 由截止时间判定未回收。 */ } } }, 4500);
    let deadline;
    try {
      const result = await Promise.race([this.#closed,new Promise(resolve=>{
        deadline=setTimeout(()=>resolve({timeout:true}),6500);
      })]);
      if (result.timeout) {
        this.#child.stdout.destroy();
        this.#child.stdin.destroy();
        this.#child.unref();
      }
      return { ...result, confirmed: this.confirmed };
    } finally { clearTimeout(timer); clearTimeout(deadline); }
  }
}
