import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  EVIDENCE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, IDLE_TIMEOUT_MS, PIPE_PREFIX, REQUEST_LIMIT, RESPONSE_LIMIT,
  encodeFrame, hasOnly, readFrames, validArguments,
} from '../runtime/workspace-mcp.mjs';

const ENTRY = fileURLToPath(new URL('../runtime/workspace-mcp.mjs', import.meta.url));
const MAX_CONNECTIONS = 4;
const DENIED = 'DENIED_BY_SCOPE';

function keepWithinDeadline(action, signal) {
  if (signal.aborted) {
    return Promise.resolve({ ok: false, code: 'EVIDENCE_UNAVAILABLE' });
  }
  return new Promise((resolve) => {
    const onAbort = () => finish({ ok: false, code: 'EVIDENCE_UNAVAILABLE' });
    const timer = setTimeout(() => finish({ ok: false, code: 'EVIDENCE_TIMEOUT' }), EVIDENCE_TIMEOUT_MS);
    function finish(result) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    // 捕获回调的同步和异步失败。工具只接收固定错误码。
    Promise.resolve().then(() => {
      if (!signal.aborted) {
        return action();
      }
    }).then(
      (value) => finish({ ok: true, value }),
      () => finish({ ok: false, code: DENIED }),
    );
  });
}

const ACK_FRAME = encodeFrame({ ok: true }, RESPONSE_LIMIT);
const DENIED_FRAME = encodeFrame({ ok: false, code: DENIED }, RESPONSE_LIMIT);
const RESPONSE_LIMIT_FRAME = encodeFrame({ ok: false, code: 'EVIDENCE_RESPONSE_LIMIT' }, RESPONSE_LIMIT);

function writeFrame(socket, frame) {
  return new Promise((resolve, reject) => {
    socket.write(frame, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export async function createRelay(onEvidence) {
  if (process.platform !== 'win32' || typeof onEvidence !== 'function') {
    throw new Error('P3_RELAY_UNAVAILABLE');
  }

  const pipeName = PIPE_PREFIX + randomBytes(16).toString('hex');
  const secret = randomBytes(32);
  const secretEnv = { name: 'AGY_P3_SECRET', value: secret.toString('hex') };
  const sockets = new Map();
  const counts = { calls: 0, denied: 0, listed: 0, pid: null };
  let closed = false;
  let closePromise;
  let authenticated = false;
  const listener = createServer(onConnection);
  listener.maxConnections = MAX_CONNECTIONS;
  const idleTimer = setTimeout(() => void close(), IDLE_TIMEOUT_MS);
  idleTimer.unref();

  function consumeSecret() {
    secret.fill(0);
    secretEnv.value = '';
  }

  function close() {
    if (!closePromise) {
      closed = true;
      clearTimeout(idleTimer);
      consumeSecret();
      for (const [socket, controller] of sockets) {
        controller.abort();
        socket.destroy();
      }
      closePromise = new Promise((resolve) => listener.close(() => resolve()));
    }
    return closePromise;
  }

  function authenticate(request) {
    if (authenticated || !hasOnly(request, ['type', 'secret', 'pid']) || request.type !== 'hello'
        || !Number.isSafeInteger(request.pid) || request.pid <= 0
        || typeof request.secret !== 'string' || !/^[a-f0-9]{64}$/.test(request.secret)) {
      return false;
    }
    const supplied = Buffer.from(request.secret, 'hex');
    const valid = timingSafeEqual(secret, supplied);
    supplied.fill(0);
    if (valid) {
      authenticated = true;
      counts.pid = request.pid;
      consumeSecret();
    }
    return valid;
  }

  function onConnection(socket) {
    if (closed || authenticated) {
      counts.denied += 1;
      socket.destroy();
      return;
    }
    const controller = new AbortController();
    sockets.set(socket, controller);
    socket.on('error', () => socket.destroy());
    const handshakeTimer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
    socket.once('close', () => {
      clearTimeout(handshakeTimer);
      controller.abort();
      sockets.delete(socket);
    });

    let accepted = false;
    async function serve() {
      for await (const frame of readFrames(socket, REQUEST_LIMIT)) {
        if (closed || controller.signal.aborted) {
          break;
        }
        const request = JSON.parse(frame);
        if (!accepted) {
          if (!authenticate(request)) {
            counts.denied += 1;
            break;
          }
          accepted = true;
          clearTimeout(handshakeTimer);
          for (const other of sockets.keys()) {
            if (other !== socket) {
              other.destroy();
            }
          }
          idleTimer.refresh();
          await writeFrame(socket, ACK_FRAME);
          continue;
        }

        idleTimer.refresh();
        if (hasOnly(request,['type']) && request.type==='unsupportedDiscovery') {
          counts.unsupportedDiscovery=(counts.unsupportedDiscovery??0)+1;
          await writeFrame(socket,ACK_FRAME);
          continue;
        }
        if (hasOnly(request, ['type']) && (request.type === 'listed' || request.type === 'denied')) {
          counts[request.type] += 1;
          await writeFrame(socket, ACK_FRAME);
          continue;
        }
        if (!hasOnly(request, ['type', 'op', 'args']) || request.type !== 'call'
            || !validArguments(request.op, request.args)) {
          counts.denied += 1;
          await writeFrame(socket, DENIED_FRAME);
          continue;
        }
        counts.calls += 1;
        const result = await keepWithinDeadline(() => onEvidence(request.op, request.args), controller.signal);
        if (closed || controller.signal.aborted) {
          break;
        }
        let frameToSend;
        try {
          frameToSend = result.ok && result.value === undefined ? DENIED_FRAME : encodeFrame(result, RESPONSE_LIMIT);
        } catch {
          frameToSend = RESPONSE_LIMIT_FRAME;
        }
        if (!result.ok || frameToSend === DENIED_FRAME || frameToSend === RESPONSE_LIMIT_FRAME) {
          counts.denied += 1;
        }
        await writeFrame(socket, frameToSend);
        if (result.code === 'EVIDENCE_TIMEOUT') {
          break;
        }
      }
    }

    void serve().catch(() => {
      if (!closed && !controller.signal.aborted) {
        counts.denied += 1;
      }
    }).finally(() => {
      socket.destroy();
      if (accepted) {
        // 每项任务仅接受一个子进程。EOF、超时或退出后一并关闭监听。
        void close();
      }
    });
  }

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      listener.once('error', onError);
      listener.listen({ path: pipeName }, () => {
        listener.off('error', onError);
        listener.on('error', () => void close());
        resolve();
      });
    });
  } catch {
    await close();
    throw new Error('P3_RELAY_UNAVAILABLE');
  }

  return {
    server: {
      name: 'p3review',
      command: process.execPath,
      args: ['--permission', '--allow-fs-read=' + ENTRY, ENTRY],
      env: [
        { name: 'AGY_P3_PIPE', value: pipeName },
        secretEnv,
        { name: 'NODE_OPTIONS', value: '' },
        { name: 'NODE_PATH', value: '' },
      ],
    },
    close,
    stats: () => ({ ...counts, closed }),
  };
}
