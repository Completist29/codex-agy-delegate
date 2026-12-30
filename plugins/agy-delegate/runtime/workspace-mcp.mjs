import { createConnection } from 'node:net';
import { pathToFileURL } from 'node:url';

export const PIPE_PREFIX = '\\\\.\\pipe\\agy-p3-';
export const REQUEST_LIMIT = 8 * 1024;
export const RESPONSE_LIMIT = 256 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 4000;
export const EVIDENCE_TIMEOUT_MS = 45_000;
export const IDLE_TIMEOUT_MS = 600_000;

const DENIED = 'DENIED_BY_SCOPE';
const UNAVAILABLE = 'EVIDENCE_UNAVAILABLE';
const TIMEOUT = 'EVIDENCE_TIMEOUT';
const RESULT_LIMIT = 'EVIDENCE_RESPONSE_LIMIT';
const ERROR_CODES = new Set([DENIED, UNAVAILABLE, TIMEOUT, RESULT_LIMIT]);
const OPAQUE_TOKEN = /^[A-Za-z0-9_=-]{1,256}$/;
const PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const TOOL = {
  name: 'workspace',
  description: 'Search paths or symbols in the authorized review workspace, then read a returned id. Use kind text for symbols or text, with an optional literal pathTerm to focus the search. Use list to browse. Read accepts optional 1-based line offset and line limit.',
  inputSchema: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['list', 'search', 'read'] },
      cursor: { type: 'string', description: 'Pagination cursor for list or search.', maxLength: 256 },
      term: { type: 'string', description: 'Literal path, symbol, or text to find with search.', minLength: 1, maxLength: 128 },
      kind: { type: 'string', enum: ['path', 'text'], description: 'Search paths or text (including symbols).' },
      pathTerm: { type: 'string', description: 'Optional literal path filter for kind text.', minLength: 1, maxLength: 128 },
      id: { type: 'string', description: 'Opaque id returned by list or search.', minLength: 1, maxLength: 256 },
      offset: { type: 'integer', minimum: 1, description: 'First line to read, starting at 1.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum lines to read.' },
    },
    required: ['op'],
    additionalProperties: false,
  },
};

const DISCOVERY = new Map([
  ['notifications/initialized', {}],
  ['notifications/cancelled', {}],
  ['notifications/progress', {}],
  ['notifications/message', {}],
  ['notifications/roots/list_changed', {}],
  ['notifications/tools/list_changed', {}],
  ['notifications/prompts/list_changed', {}],
  ['notifications/resources/list_changed', {}],
  ['notifications/resources/updated', {}],
  ['notifications/elicitation/complete', {}],
  ['prompts/list', { prompts: [] }],
  ['resources/list', { resources: [] }],
  ['resources/templates/list', { resourceTemplates: [] }],
  ['logging/setLevel', {}],
  ['completion/complete', { completion: { values: [], total: 0, hasMore: false } }],
]);

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasOnly(value, allowed) {
  return isRecord(value) && Object.keys(value).every((field) => allowed.includes(field));
}

function isOpaqueToken(value) {
  return typeof value === 'string' && OPAQUE_TOKEN.test(value);
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isSearchTerm(value) {
  return typeof value === 'string' && value.length <= 128 && value.trim() !== ''
    && !/[\r\n\0]/.test(value);
}

export function validArguments(op, args) {
  switch (op) {
    case 'list':
      return hasOnly(args, ['cursor'])
        && (!Object.hasOwn(args, 'cursor') || isOpaqueToken(args.cursor));
    case 'search':
      return hasOnly(args, ['term', 'kind', 'pathTerm', 'cursor']) && isSearchTerm(args.term)
        && (!Object.hasOwn(args, 'kind') || args.kind === 'path' || args.kind === 'text')
        && (!Object.hasOwn(args, 'pathTerm') || (args.kind === 'text' && isSearchTerm(args.pathTerm)))
        && (!Object.hasOwn(args, 'cursor') || isOpaqueToken(args.cursor));
    case 'read':
      return hasOnly(args, ['id', 'offset', 'limit']) && isOpaqueToken(args.id)
        && (!Object.hasOwn(args, 'offset') || positiveInteger(args.offset))
        && (!Object.hasOwn(args, 'limit') || (positiveInteger(args.limit) && args.limit <= 200));
    default:
      return false;
  }
}

export async function* readFrames(input, limit) {
  // 防止缺少分隔符的输入无限累积。限制基于原始 UTF-8 字节。
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let partial = Buffer.alloc(0);
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      if (partial.length + part.length > limit) {
        throw new Error('FRAME_LIMIT');
      }
      const frame = partial.length ? Buffer.concat([partial, part]) : part;
      if (newline === -1) {
        partial = frame;
        break;
      }
      partial = Buffer.alloc(0);
      start = newline + 1;
      yield decoder.decode(frame);
    }
  }
  if (partial.length) {
    throw new Error('TRUNCATED_FRAME');
  }
}

export function encodeFrame(value, limit) {
  const line = JSON.stringify(value);
  if (typeof line !== 'string' || Buffer.byteLength(line, 'utf8') > limit) {
    throw new Error('FRAME_LIMIT');
  }
  return line + '\n';
}

function readConfiguration() {
  const pipeName = process.env.AGY_P3_PIPE;
  const secret = process.env.AGY_P3_SECRET;
  delete process.env.AGY_P3_PIPE;
  delete process.env.AGY_P3_SECRET;
  if (!process.permission?.has('fs.read', import.meta.filename)
      || process.permission.has('fs.write') || process.permission.has('child')
      || !pipeName?.startsWith(PIPE_PREFIX)
      || !/^[a-f0-9]{32}$/.test(pipeName.slice(PIPE_PREFIX.length))
      || !/^[a-f0-9]{64}$/.test(secret ?? '')) {
    throw new Error(UNAVAILABLE);
  }
  return { pipeName, secret };
}

function connect({ pipeName, secret }, stop) {
  // 唯一可连接的地址由宿主提供，已校验为本机具名管道。
  const channel = createConnection({ path: pipeName });
  channel.on('error', () => {
    stop();
    channel.destroy();
  });
  channel.once('end', stop);
  channel.once('close', stop);
  const input = readFrames(channel, RESPONSE_LIMIT);

  const exchange = async (request, timeoutMs) => {
    if (channel.destroyed) {
      throw new Error(UNAVAILABLE);
    }
    const timer = setTimeout(() => channel.destroy(), timeoutMs);
    try {
      channel.write(encodeFrame(request, REQUEST_LIMIT));
      const next = await input.next();
      if (next.done) {
        stop();
        throw new Error(UNAVAILABLE);
      }
      return JSON.parse(next.value);
    } finally {
      clearTimeout(timer);
    }
  };

  const ready = exchange({ type: 'hello', secret, pid: process.pid }, HANDSHAKE_TIMEOUT_MS)
    .then((response) => {
      if (!hasOnly(response, ['ok']) || response.ok !== true) {
        throw new Error(UNAVAILABLE);
      }
    });
  return { ready, exchange, close: () => channel.destroy() };
}

function toolResult(text, isError) {
  return { content: [{ type: 'text', text }], isError };
}

async function main() {
  const configuration = readConfiguration();
  let stopped = false;
  let ready = false;
  const stop = () => {
    stopped = true;
    process.stdin.destroy();
  };
  const relay = connect(configuration, stop);
  configuration.secret = undefined;
  process.stdout.on('error', stop);
  let initialized = false;

  const send = (frame) => new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n', (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
  const reject = (id, code) => send({ id, error: { code, message: DENIED } });
  const audit = (type) => relay.exchange({ type }, HANDSHAKE_TIMEOUT_MS);
  const denyTool = async (id) => {
    await audit('denied');
    if (id !== undefined) {
      await send({ id, result: toolResult(DENIED, true) });
    }
  };

  try {
    await relay.ready;
    ready = true;
    for await (const line of readFrames(process.stdin, REQUEST_LIMIT)) {
      if (!line.trim()) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        await audit('denied');
        await reject(null, -32700);
        continue;
      }
      if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string'
          || (Object.hasOwn(message, 'id') && typeof message.id !== 'string' && typeof message.id !== 'number')) {
        await audit('denied');
        await reject(null, -32600);
        continue;
      }

      const { method, id, params } = message;
      const respond = async (result) => {
        if (id !== undefined) {
          await send({ id, result });
        }
      };

      // CLI 1.6.4 probes this optional method before initialize. No capabilities
      // are advertised. Keep method-not-found and separate it from access denials.
      if (method === 'server/discover' && !initialized && id !== undefined &&
          hasOnly(message,['jsonrpc','id','method','params']) &&
          (params === undefined || (hasOnly(params,['_meta']) &&
            (!Object.hasOwn(params,'_meta') || isRecord(params._meta))))) {
        await audit('unsupportedDiscovery');
        await send({id,error:{code:-32601,message:'Method not found'}});
        continue;
      }

      switch (method) {
        case 'initialize':
          if (id === undefined || initialized) {
            await audit('denied');
            if (id !== undefined) {
              await reject(id, -32600);
            }
            break;
          }
          initialized = true;
          await respond({
            protocolVersion: PROTOCOLS.has(params?.protocolVersion) ? params.protocolVersion : '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'agy-p3-workspace', version: '1.0.0' },
          });
          break;
        case 'ping':
          await respond({});
          break;
        case 'tools/list':
          if (!initialized || id === undefined || (params !== undefined && !hasOnly(params, ['_meta']))) {
            await audit('denied');
            if (id !== undefined) {
              await reject(id, -32600);
            }
            break;
          }
          await audit('listed');
          await respond({ tools: [TOOL] });
          break;
        case 'tools/call': {
          if (!initialized || id === undefined || !hasOnly(params, ['name', 'arguments', '_meta'])
              || params.name !== TOOL.name || !isRecord(params.arguments)) {
            await denyTool(id);
            break;
          }
          const { op, ...args } = params.arguments;
          if (!validArguments(op, args)) {
            await denyTool(id);
            break;
          }
          const response = await relay.exchange({ type: 'call', op, args }, EVIDENCE_TIMEOUT_MS + 2000);
          if (hasOnly(response, ['ok', 'value']) && response.ok === true && Object.hasOwn(response, 'value')) {
            await respond(toolResult(JSON.stringify(response.value), false));
            break;
          }
          const code = hasOnly(response, ['ok', 'code']) && response.ok === false && ERROR_CODES.has(response.code)
            ? response.code : UNAVAILABLE;
          await respond(toolResult(code, true));
          break;
        }
        default:
          if (DISCOVERY.has(method)) {
            await respond(DISCOVERY.get(method));
          } else {
            await audit('denied');
            if (id !== undefined) {
              await reject(id, -32601);
            }
          }
      }
    }
  } catch (error) {
    if (!stopped || !ready) {
      throw error;
    }
  } finally {
    relay.close();
  }
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try {
    await main();
  } catch {
    // 标准流和管道可能在撤销时同时关闭。诊断不包含环境、路径或原始错误。
    process.stderr.write('P3_WORKSPACE_IO_FAILED\n');
    process.exitCode = 1;
  }
}
