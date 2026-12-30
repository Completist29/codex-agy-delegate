import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const invalidName = /[\p{Cc}\p{Cf}\p{Cs}\\/:"*?<>|]|[. ]$/u;
const reserved = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?: *\.|$)/iu;
const sensitive = /(?:^|[._ -])(?:credentials?|secrets?|private[-_ ]?keys?|passwd|passwords?|tokens?|api[-_ ]?keys?)(?:[._ -]|$)|^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._ -]|$)/iu;
const forbidden = /^(?:node_modules|obj|bin|out|dist|cache|logs?|certs?|keys?|kubeconfig|(?:release|debug)(?:_.*)?)$/iu;
const sensitiveType = /\.(?:pem|key|pfx|p12|ppk|keystore|jks|kdbx|gpg|asc|env)$/iu;
const script = fileURLToPath(new URL('./personal-native.ps1', import.meta.url));
const nativeArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script];

export function personalFailure(code = 'SCOPE_DENIED') {
  return Object.assign(new Error(code), { code });
}

function safePiece(piece) {
  return Boolean(piece) && !invalidName.test(piece) && !reserved.test(piece);
}

export function safeRelative(value) {
  return typeof value === 'string' && value.length <= 512 && value.split('/').every(piece => {
    const comparable = piece.normalize('NFKC');
    return safePiece(piece) && safePiece(comparable) && !comparable.startsWith('.') && !sensitive.test(comparable) &&
      !forbidden.test(comparable) && !sensitiveType.test(comparable);
  });
}

export function driveSpelling(name) {
  return name[0].toUpperCase() + name.slice(1);
}

export function localPath(value) {
  return process.platform === 'win32' && typeof value === 'string' && value.length <= 1024 &&
    /^[a-z]:\\/iu.test(value) && value === path.resolve(value) &&
    (value.length === 3 || value.slice(3).split('\\').every(safePiece));
}

export function relativeTo(base, filename) {
  const prefix = driveSpelling(base) + path.sep;
  const spelling = driveSpelling(filename);
  return spelling.startsWith(prefix) ? spelling.slice(prefix.length).split(path.sep).join('/') : undefined;
}

export function fileMeta(filename, directory = false) {
  if (!localPath(filename)) throw personalFailure('PATH_DENIED');
  const entry = lstatSync(filename, { bigint: true });
  if (entry.ino === 0n || entry.isSymbolicLink() ||
      (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n) ||
      driveSpelling(realpathSync.native(filename)) !== driveSpelling(filename)) throw personalFailure('PATH_DENIED');
  return entry;
}

export const directoryVersion = info => [info.dev, info.ino, info.birthtimeNs].join(':');
export const fileVersion = info => [directoryVersion(info), info.size, info.ctimeNs, info.mtimeNs, info.nlink].join(':');

function launchOptions() {
  const systemRoot = process.env.SystemRoot;
  if (!localPath(systemRoot) || systemRoot.length === 3) throw personalFailure('PATH_DENIED');
  return {
    command: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    options: { windowsHide: true, env: { SystemRoot: systemRoot, WINDIR: systemRoot,
      TEMP: process.env.TEMP, TMP: process.env.TMP } },
  };
}

function serialize(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 1024 || items.some(item =>
    !localPath(item?.path) || !['file', 'directory', 'digest'].includes(item.kind))) throw personalFailure('PATH_DENIED');
  return JSON.stringify(items) + '\n';
}

function answers(line, count) {
  const values = line.trimEnd().split(' ');
  if (values.length !== count || values.some(value => !/^(?:-|ok|[0-9a-f]{64})$/u.test(value))) {
    throw personalFailure('PATH_DENIED');
  }
  return values;
}

export function nativeCheck(items) {
  const { command, options } = launchOptions();
  const result = spawnSync(command, nativeArgs, { ...options, input: serialize(items), encoding: 'utf8',
    timeout: 12000, maxBuffer: 160 * 1024 });
  if (result.status !== 0 || result.error) throw personalFailure('PATH_DENIED');
  return answers(result.stdout, items.length);
}

// Reuse the fixed broker for path and digest queries. No user command reaches the broker.
export function createPersonalProbe() {
  let worker, idle, uncertain = false;
  let queue = Promise.resolve();

  function open() {
    const { command, options } = launchOptions();
    const child = spawn(command, [...nativeArgs, '-Stream'], { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const running = { child, reader, closed: false };
    running.exit = new Promise(resolve => child.once('close', () => {
      reader.close();
      running.closed = true;
      if (worker === running) worker = undefined;
      resolve();
    }));
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    return running;
  }

  async function stop(running) {
    if (!running || running.closed) return true;
    running.child.kill();
    let timer;
    const closed = await Promise.race([
      running.exit.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 1500); }),
    ]);
    clearTimeout(timer);
    if (!closed) uncertain = true;
    return closed;
  }

  function query(items, signal) {
    const payload = serialize(items);
    const result = queue.then(async () => {
      signal?.throwIfAborted();
      if (uncertain) throw personalFailure('REAP_UNCONFIRMED');
      clearTimeout(idle);
      const running = worker ??= open();
      let cancel, receive, timer;
      try {
        const line = await Promise.race([
          new Promise((resolve, reject) => {
            receive = resolve;
            cancel = () => reject(signal?.reason ?? personalFailure('PATH_DENIED'));
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) { cancel(); return; }
            running.reader.once('line', receive);
            timer = setTimeout(() => reject(personalFailure('PATH_DENIED')), 12000);
            running.child.stdin.write(payload, error => { if (error) reject(error); });
          }),
          running.exit.then(() => { throw personalFailure('PATH_DENIED'); }),
        ]);
        return answers(line, items.length);
      } catch (error) {
        if (!await stop(running)) throw personalFailure('REAP_UNCONFIRMED');
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        running.reader.removeListener('line', receive);
        if (!running.closed && !uncertain) idle = setTimeout(() => {
          if (worker === running) worker = undefined;
          queue = queue.then(() => stop(running)).catch(() => { uncertain = true; });
        }, 2000).unref();
      }
    });
    queue = result.catch(() => undefined);
    return result;
  }

  async function drain() {
    await queue;
    clearTimeout(idle);
    return await stop(worker) && !uncertain;
  }

  return Object.freeze({ query, drain });
}
