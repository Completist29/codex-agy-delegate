import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cliPath, cliPathSource } from './cli-runtime-binding.mjs';
import { failure } from './policy.mjs';

export const binary = cliPath;
export const expectedHash = '23a63ac81eac53b55b62f41638b684a38c80a961a875999e71a14279e6e338582264a270c1fa09871006522839c3af8dd1e22a980f14e6e6728c90fced14bb2c';
export const protocolVersion = 1;
export const cliVersion = '1.6.4';

const verified = new WeakMap();
const MAX_CLI_BYTES = 1024n ** 3n;
const observerEntry = fileURLToPath(new URL('../runtime/p3-observe.mjs', import.meta.url));
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();

function localPath(path) {
  if (typeof path !== 'string' || !/^[A-Z]:\\/i.test(path) || win32.normalize(path) !== path) return false;
  return path.slice(3).split('\\').every(part =>
    part && !/[:*?"<>|\u0000-\u001f]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:[. ]|$)/iu.test(part));
}

function plainFile(path) {
  const entry = lstatSync(path, {bigint:true});
  if (!entry.isFile() || entry.ino === 0n || !samePath(realpathSync.native(path), path)) throw failure('CLI_PATH_UNSAFE');
  return entry;
}

function sameFile(a, b) {
  return ['dev','ino','size','mtimeNs','ctimeNs','nlink'].every(key => a[key] === b[key]);
}

export function runtimeTempRoot() {
  try {
    const root = realpathSync.native(resolve(tmpdir()));
    if (localPath(root) && lstatSync(root).isDirectory()) return root;
  } catch {}
  throw failure('TEMP_UNAVAILABLE');
}

export function validateRun(run, prefix) {
  if (process.platform !== 'win32' || !localPath(run) || !samePath(dirname(run),runtimeTempRoot()) ||
      !basename(run).startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(basename(run).slice(prefix.length)))
    throw failure('INVALID_RUN');
  try {
    for (const path of [run,join(run,'workspace'),join(run,'profile')]) {
      if (!lstatSync(path).isDirectory() || !samePath(realpathSync.native(path),path)) throw new Error();
    }
  } catch { throw failure('INVALID_RUN'); }
}

export async function verifyRuntime() {
  if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 24) throw failure('RUNTIME_UNSUPPORTED');
  if (!binary) throw failure('CLI_NOT_CONFIGURED');
  if (!localPath(binary) || extname(binary).toLowerCase() !== '.exe') throw failure('CLI_PATH_UNSAFE');
  let handle;
  try {
    const initial = plainFile(binary);
    if (initial.size < 1n || initial.size > MAX_CLI_BYTES) throw failure('BINARY_CHANGED');
    handle = await open(binary,'r');
    if (!sameFile(initial, await handle.stat({bigint:true}))) throw failure('BINARY_CHANGED');
    const digest = createHash('sha512');
    let bytes = 0;
    const stream = handle.createReadStream({autoClose:false,end:Number(initial.size)-1});
    for await (const data of stream) {
      bytes += data.length;
      digest.update(data);
    }
    if (BigInt(bytes) !== initial.size || digest.digest('hex') !== expectedHash ||
        !sameFile(initial, await handle.stat({bigint:true})) || !sameFile(initial, plainFile(binary)))
      throw failure('BINARY_CHANGED');
    const attestation = Object.freeze({});
    verified.set(attestation, initial);
    return attestation;
  } catch (error) {
    throw failure(['BINARY_CHANGED','CLI_PATH_UNSAFE'].includes(error.code) ? error.code : 'CLI_UNAVAILABLE');
  } finally {
    await handle?.close();
  }
}

// Bind each launch to a fresh, single-use check. The path is never selected by an MCP request.
export function checkedExecutable(attestation) {
  const initial = verified.get(attestation);
  verified.delete(attestation);
  if (!initial) throw failure('CLI_UNVERIFIED');
  try {
    if (sameFile(initial,plainFile(binary))) return binary;
  } catch {}
  throw failure('BINARY_CHANGED');
}

export function validateProtocol(info) {
  if (info?.protocolVersion !== protocolVersion || info?.agentInfo?.version !== cliVersion) throw failure('VERSION_CHANGED');
}

export function cliEnvironment(profile) {
  const env = { USERPROFILE:profile, HOME:profile, TEMP:profile, TMP:profile };
  for (const key of ['SYSTEMROOT','WINDIR','SystemDrive','ComSpec','APPDATA','LOCALAPPDATA','ProgramData','ProgramFiles','PATHEXT','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.Path = join(process.env.SystemRoot,'System32');
  return env;
}

export function observerCommand(entry = observerEntry, node = process.execPath) {
  // Double quotes preserve spaces, parentheses and Unicode. Reject cmd variable expansion and escapes.
  if (![entry,node].every(path=>localPath(path) && !/[%!^&]/.test(path))) throw failure('UNSAFE_OBSERVER_PATH');
  try {
    plainFile(entry);
    plainFile(node);
  } catch { throw failure('OBSERVER_UNAVAILABLE'); }
  const command = '"' + node + '" "' + entry + '"';
  if (command.length > 7600) throw failure('UNSAFE_OBSERVER_PATH');
  return command;
}

export async function runtimeDoctor() {
  const supported = process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 24;
  const result = {supported, cliPathSource, cliDigest:'not_checked', expectedCliVersion:cliVersion,
    expectedAcpProtocol:protocolVersion, handshake:'not_checked', observer:'not_checked', temporaryRoot:'not_checked'};
  if (!supported) return {...result, reason:'RUNTIME_UNSUPPORTED'};
  try {
    await verifyRuntime();
    result.cliDigest = 'verified';
  } catch (error) {
    result.cliDigest = error.code ?? 'CLI_UNAVAILABLE';
  }
  try { observerCommand(); result.observer = 'available'; }
  catch (error) { result.observer = error.code ?? 'OBSERVER_UNAVAILABLE'; }
  try { runtimeTempRoot(); result.temporaryRoot = 'available'; }
  catch (error) { result.temporaryRoot = error.code ?? 'TEMP_UNAVAILABLE'; }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { currentLanguage } = await import('./settings.mjs');
  const { messages, errorText } = await import('./messages.mjs');
  const language = currentLanguage();
  if (process.argv.length !== 3 || process.argv[2] !== '--doctor') {
    process.stderr.write(messages(language).doctor+'\n');
    process.exitCode = 2;
  } else {
    const report = await runtimeDoctor();
    const problem = report.reason ?? (report.cliDigest !== 'verified' ? report.cliDigest :
      report.observer !== 'available' ? 'OBSERVER_UNAVAILABLE' : report.temporaryRoot !== 'available' ? 'TEMP_UNAVAILABLE' : null);
    const message = problem ? errorText(language,problem,'CLI_UNAVAILABLE') : messages(language).ready;
    process.stdout.write(JSON.stringify({...report,language,message}) + '\n');
  }
}
