import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRelay } from '../plugins/agy-delegate/server/relay.mjs';
import { EVIDENCE_TIMEOUT_MS, PIPE_PREFIX, readFrames } from '../plugins/agy-delegate/runtime/workspace-mcp.mjs';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 15_000 };
const DENIED = 'DENIED_BY_SCOPE';
const TEST_TERM = '工作区 ToolbarEntry';
const EVIDENCE_ID = '12e71e6a-0e5e-4d8f-bef1-e7bcee236313';
const CURSOR = 'authorized_next-page';

function startMcp(t, relay) {
  const { command, args, env } = relay.server;
  const overrides = Object.fromEntries(env.map(({ name, value }) => [name, value]));
  const child = spawn(command, args, {
    env: { ...process.env, ...overrides },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const replies = [];
  const output = lines[Symbol.asyncIterator]();
  const diagnostics = [];
  let stderr = '';
  child.stdout.on('error', (error) => diagnostics.push(error.code));
  child.stdin.on('error', (error) => diagnostics.push(error.code));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { stderr += text; });
  lines.on('line', (line) => replies.push(JSON.parse(line)));
  t.after(async () => {
    await relay.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await exited;
  });

  return {
    child,
    exited,
    replies,
    diagnostics,
    stderr: () => stderr,
    send(id, method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    },
    async next() {
      const line = await output.next();
      assert.equal(line.done, false);
      return JSON.parse(line.value);
    },
  };
}

async function startReview(testClient) {
  testClient.send(1, 'initialize', { protocolVersion: '2025-11-25' });
  const init = await testClient.next();
  assert.deepEqual(init.result, {
    protocolVersion: '2025-11-25',
    capabilities: { tools: {} },
    serverInfo: { name: 'agy-p3-workspace', version: '1.0.0' },
  });
}

function call(testClient, id, args, name = 'workspace') {
  testClient.send(id, 'tools/call', { name, arguments: args, _meta: { progressToken: id } });
}

function readPayload(reply) {
  return JSON.parse(reply.result.content[0].text);
}

function assertToolError(reply, code) {
  assert.deepEqual(reply.result, { content: [{ type: 'text', text: code }], isError: true });
}

async function expectAutoClose(relay) {
  for (let attempt = 0; attempt < 25 && !relay.stats().closed; attempt += 1) {
    await delay(20);
  }
  assert.equal(relay.stats().closed, true);
}

test('P3 Windows 具名管道与独立 MCP 进程，只转发白名单操作及参数', windowsOnly, async (t) => {
  const observed = [];
  const relay = await createRelay(async (op, args) => {
    observed.push([op, args]);
    if (op === 'list') {
      return { items: [{ id: EVIDENCE_ID, path: 'toolbar/entry.txt' }], nextCursor: CURSOR };
    }
    if (op === 'search') {
      return { items: [{ id: EVIDENCE_ID }], nextCursor: null };
    }
    if (args.id !== EVIDENCE_ID) {
      throw new Error('SYNTHETIC_PRIVATE_PATH_AND_MESSAGE');
    }
    return { id: EVIDENCE_ID, text: 'SYNTHETIC_TOOLBAR' };
  });
  assert.equal(relay.server.name, 'p3review');
  assert.equal(relay.server.command, process.execPath);
  assert.equal(relay.server.args[0], '--permission');
  assert.ok(relay.server.env.find(({ name }) => name === 'AGY_P3_PIPE').value.startsWith(PIPE_PREFIX));
  const secret = relay.server.env.find(({ name }) => name === 'AGY_P3_SECRET');
  assert.ok(/^[a-f0-9]{64}$/.test(secret.value));

  const client = startMcp(t, relay);
  await startReview(client);
  assert.ok(secret.value === '');
  client.send(undefined, 'notifications/initialized');
  client.send(undefined, 'notifications/cancelled', { requestId: 'no-such-request' });
  client.send(2, 'tools/list');
  const listing = await client.next();
  assert.equal(listing.id, 2);
  const [workspace] = listing.result.tools;
  assert.equal(listing.result.tools.length, 1);
  assert.equal(workspace.name, 'workspace');
  assert.deepEqual(workspace.inputSchema.required, ['op']);
  assert.deepEqual(workspace.inputSchema.properties.op.enum, ['list', 'search', 'read']);
  assert.equal(workspace.inputSchema.additionalProperties, false);
  assert.equal(workspace.inputSchema.properties.pathTerm.maxLength, 128);
  client.send(3, 'resources/list');
  assert.deepEqual((await client.next()).result, { resources: [] });
  client.send(4, 'prompts/list');
  assert.deepEqual((await client.next()).result, { prompts: [] });

  call(client, 5, { op: 'list' });
  const page = readPayload(await client.next());
  call(client, 6, { op: 'list', cursor: page.nextCursor });
  assert.equal(readPayload(await client.next()).items[0].id, EVIDENCE_ID);
  call(client, 7, { op: 'search', term: TEST_TERM, kind: 'text', pathTerm: 'toolbar/', cursor: page.nextCursor });
  const found = readPayload(await client.next());
  call(client, 8, { op: 'read', id: found.items[0].id, offset: 1, limit: 3 });
  assert.deepEqual(readPayload(await client.next()), { id: EVIDENCE_ID, text: 'SYNTHETIC_TOOLBAR' });

  const invalidCalls = [
    [{ op: 'read', id: '../outside.txt' }],
    [{ op: 'read', id: EVIDENCE_ID, path: 'outside.txt' }],
    [{ op: 'read', id: EVIDENCE_ID, limit: 1.5 }],
    [{ op: 'read', id: EVIDENCE_ID, offset: 0 }],
    [{ op: 'read', id: EVIDENCE_ID, limit: 201 }],
    [{ op: 'search', term: ' ' }],
    [{ op: 'search', term: 'symbol', kind: 'regex' }],
    [{ op: 'search', term: 'symbol', pathTerm: 'toolbar/' }],
    [{ op: 'search', term: 'symbol', kind: 'path', pathTerm: 'toolbar/' }],
    [{ op: 'search', term: 'symbol', kind: 'text', pathTerm: ' ' }],
    [{ op: 'search', term: 'symbol', kind: 'text', pathTerm: 'x'.repeat(129) }],
    [{ op: 'search', term: 'symbol', kind: 'text', pathTerm: 'toolbar\n' }],
    [{ op: 'list', cursor: '' }],
    [{ op: 'write' }],
    [{ op: 'list' }, 'run_command'],
  ];
  for (const [index, args] of invalidCalls.entries()) {
    call(client, 10 + index, ...args);
    assertToolError(await client.next(), DENIED);
  }
  call(client, 30, { op: 'read', id: 'forged-but-well-formed' });
  assertToolError(await client.next(), DENIED);
  client.send(31, 'terminal/exec', { command: 'SYNTHETIC_COMMAND' });
  assert.deepEqual((await client.next()).error, { code: -32601, message: DENIED });
  assert.deepEqual(observed, [
    ['list', {}],
    ['list', { cursor: CURSOR }],
    ['search', { term: TEST_TERM, kind: 'text', pathTerm: 'toolbar/', cursor: CURSOR }],
    ['read', { id: EVIDENCE_ID, offset: 1, limit: 3 }],
    ['read', { id: 'forged-but-well-formed' }],
  ]);
  assert.deepEqual(relay.stats(), {
    calls: 5, denied: invalidCalls.length + 2, listed: 1, pid: client.child.pid, closed: false,
  });
  client.child.stdin.end();
  assert.deepEqual(await client.exited, [0, null]);
  assert.equal(client.stderr(), '');
  assert.deepEqual(client.diagnostics, []);
  await expectAutoClose(relay);
});

function openPipe(relay) {
  const pipeName = relay.server.env.find(({ name }) => name === 'AGY_P3_PIPE').value;
  const pipe = createConnection({ path: pipeName });
  pipe.on('error', () => pipe.destroy());
  return pipe;
}

async function rejectedPeer(relay, token) {
  const pipe = openPipe(relay);
  const closed = once(pipe, 'close').catch(() => []);
  const output = [];
  pipe.on('data', (chunk) => output.push(chunk));
  pipe.write(JSON.stringify({ type: 'hello', secret: token, pid: process.pid }) + '\n');
  await closed;
  assert.equal(output.length, 0);
}

test('错误会话、已用校验值、宿主侧越界和超限响应均遭拒绝', windowsOnly, async (t) => {
  let observedCalls = 0;
  const relay = await createRelay(() => {
    observedCalls += 1;
    return { text: 'x'.repeat(256 * 1024) };
  });
  t.after(() => relay.close());
  const token = relay.server.env.find(({ name }) => name === 'AGY_P3_SECRET').value;
  await rejectedPeer(relay, randomBytes(32).toString('hex'));
  assert.equal(relay.stats().denied, 1);
  const pipe = openPipe(relay);
  t.after(() => pipe.destroy());
  const input = readFrames(pipe, 256 * 1024);
  const send = (request) => pipe.write(JSON.stringify(request) + '\n');
  const answer = async () => JSON.parse((await input.next()).value);
  send({ type: 'hello', secret: token, pid: process.pid });
  assert.deepEqual(await answer(), { ok: true });
  await rejectedPeer(relay, token);
  send({ type: 'call', op: 'read', args: { id: EVIDENCE_ID, path: 'private' } });
  assert.deepEqual(await answer(), { ok: false, code: DENIED });
  send({ type: 'call', op: 'read', args: { id: EVIDENCE_ID } });
  assert.deepEqual(await answer(), { ok: false, code: 'EVIDENCE_RESPONSE_LIMIT' });
  assert.equal(observedCalls, 1);
  assert.equal(relay.stats().denied, 4);
  pipe.destroy();
  await expectAutoClose(relay);
});

test('关闭期间撤销挂起请求，不转发排队或迟到的证据', windowsOnly, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const observed = [];
  const relay = await createRelay(async (op) => {
    observed.push(op);
    entered.resolve();
    return release.promise;
  });
  const client = startMcp(t, relay);
  await startReview(client);
  call(client, 2, { op: 'read', id: EVIDENCE_ID });
  await entered.promise;
  call(client, 3, { op: 'list' });

  const closed = relay.close();
  assert.strictEqual(relay.close(), closed);
  await closed;
  release.resolve({ text: 'SYNTHETIC_LATE_EVIDENCE' });
  assert.deepEqual(await client.exited, [0, null]);
  assert.deepEqual(client.replies.map((reply) => reply.id), [1]);
  assert.equal(client.stderr(), '');
  assert.deepEqual(observed, ['read']);
  assert.equal(relay.stats().closed, true);
  assert.equal(relay.stats().calls, 1);
});

test('无换行的超长输入触发有界退出', windowsOnly, async (t) => {
  const relay = await createRelay(() => assert.fail('不得执行超长帧'));
  const client = startMcp(t, relay);
  await startReview(client);
  client.child.stdin.write('x'.repeat(9 * 1024));
  assert.deepEqual(await client.exited, [1, null]);
  assert.equal(client.stderr().trim(), 'P3_WORKSPACE_IO_FAILED');
  assert.equal(relay.stats().calls, 0);
  await expectAutoClose(relay);
});

test('证据回调超时返回固定错误并退出', windowsOnly, async (t) => {
  const entered = Promise.withResolvers();
  const relay = await createRelay(() => {
    entered.resolve();
    return new Promise(() => {});
  });
  const client = startMcp(t, relay);
  await startReview(client);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  call(client, 2, { op: 'list' });
  await entered.promise;
  t.mock.timers.tick(EVIDENCE_TIMEOUT_MS);
  assertToolError(await client.next(), 'EVIDENCE_TIMEOUT');
  assert.deepEqual(await client.exited, [0, null]);
  assert.equal(relay.stats().denied, 1);
  await expectAutoClose(relay);
});

test('server/discover before initialization is unsupported, never authorizes or conceals an access denial', {skip:process.platform!=='win32'},async t=>{
  const relay=await createRelay(()=>{throw Error('no call expected')});
  const client=startMcp(t,relay);
  client.send(33,'server/discover',{_meta:{}});
  assert.deepEqual((await client.next()).error,{code:-32601,message:'Method not found'});
  assert.equal(relay.stats().unsupportedDiscovery,1);
  assert.equal(relay.stats().denied,0);
  client.send(34,'server/discover',{op:'read'});
  assert.equal((await client.next()).error.code,-32601);
  client.send(35,'server/discover',{_meta:[]});
  assert.equal((await client.next()).error.code,-32601);
  client.send(36,'server/unknown',{_meta:{}});
  assert.equal((await client.next()).error.code,-32601);
  await startReview(client);
  client.send(37,'server/discover',{_meta:{}});
  assert.equal((await client.next()).error.code,-32601);
  call(client,38,{op:'read',id:'../outside'});
  assert.equal((await client.next()).result.isError,true);
  assert.equal(relay.stats().unsupportedDiscovery,1);
  assert.equal(relay.stats().denied,5);assert.equal(relay.stats().calls,0);
});
