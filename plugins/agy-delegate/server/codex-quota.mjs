import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = 'codex-app-server';
const queryTimeoutMs = 8_000;
const closeTimeoutMs = 250;
const maximumFrameLength = 131_072;
const pluginRoot = fileURLToPath(new URL('../', import.meta.url));

function parseWindow(snapshot, durationMins) {
  const window = [snapshot?.primary, snapshot?.secondary]
    .find(candidate => candidate?.windowDurationMins === durationMins);
  if (!Number.isFinite(window?.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100) {
    return null;
  }

  // The app-server reports resetsAt as Unix seconds.
  const resetAt = window.resetsAt * 1_000;
  return {
    remainingPercent: 100 - window.usedPercent,
    resetAt: Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 &&
      Number.isSafeInteger(resetAt) ? resetAt : null,
  };
}

export function parseCodexQuota(result, observedAt = Date.now()) {
  const codex = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const snapshot = codex?.limitId != null && codex.limitId !== 'codex' ? null : codex;
  return {
    weekly: parseWindow(snapshot, 7 * 24 * 60),
    fiveHour: parseWindow(snapshot, 5 * 60),
    observedAt,
    source,
  };
}

function findDesktopCodex() {
  const { LOCALAPPDATA: localAppData, CODEX_APP_RUNTIME_CLI_PATH: activeCli } = process.env;
  if (!localAppData || !isAbsolute(localAppData)) return null;

  const installRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
  const versionDirectory = /^[0-9a-f]{16}$/i;
  if (activeCli && isAbsolute(activeCli)) {
    const [version, filename, ...tail] = relative(installRoot, activeCli).split(sep);
    if (!tail.length && versionDirectory.test(version) && filename?.toLowerCase() === 'codex.exe' &&
        statSync(activeCli, { throwIfNoEntry: false })?.isFile()) {
      return activeCli;
    }
  }

  // An MCP host can start without the desktop runtime's environment.
  const installs = [];
  for (const version of readdirSync(installRoot, { withFileTypes: true })) {
    if (!version.isDirectory() || !versionDirectory.test(version.name)) continue;
    const path = join(installRoot, version.name, 'codex.exe');
    const file = statSync(path, { throwIfNoEntry: false });
    if (file?.isFile()) installs.push({ path, modifiedAt: file.mtimeMs });
  }
  installs.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return installs[0]?.path ?? null;
}

function accountEnvironment() {
  // Let Codex locate its own login. Avoid inheriting API keys, overrides and plugin bindings.
  const names = ['SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
    'ProgramData', 'ProgramFiles', 'TEMP', 'TMP', 'CODEX_HOME'];
  return Object.fromEntries(names.filter(name => process.env[name]).map(name => [name, process.env[name]]));
}

function readReply(child) {
  return new Promise(resolve => {
    let responseId = 1;
    let buffer = '';
    const timeout = setTimeout(() => finish(null), queryTimeoutMs);

    function finish(result) {
      if (responseId === 0) return;
      responseId = 0;
      clearTimeout(timeout);
      resolve(result);
    }

    function send(message) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }

    function handleLine(line) {
      if (!line.trim()) return;
      const reply = JSON.parse(line);
      if (reply?.method || reply?.id !== responseId) return;
      if (reply.error || !reply.result) {
        finish(null);
      } else if (responseId === 1) {
        responseId = 2;
        send({ method: 'initialized' });
        send({ id: responseId, method: 'account/rateLimits/read' });
      } else {
        finish(reply.result);
      }
    }

    child.once('close', () => finish(null));
    for (const stream of [child, child.stdin, child.stdout]) {
      stream.on('error', () => finish(null));
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (responseId === 0) return;
      buffer += chunk;
      try {
        let end = buffer.indexOf('\n');
        while (end !== -1 && responseId !== 0) {
          if (end > maximumFrameLength) return finish(null);
          handleLine(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          end = buffer.indexOf('\n');
        }
        if (buffer.length > maximumFrameLength) finish(null);
      } catch {
        finish(null);
      }
    });

    send({ id: responseId, method: 'initialize', params: {
      clientInfo: { name: 'antigravity_codex_quota', version: '1.0' },
    } });
  });
}

async function closeWithin(closed) {
  let timer;
  try {
    return await Promise.race([
      closed,
      new Promise(resolve => { timer = setTimeout(() => resolve(false), closeTimeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readAccountRateLimits(executable) {
  const child = spawn(executable, [
    'app-server', '--listen', 'stdio://', '--forced-login-method', 'chatgpt',
    '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'plugin_sharing',
    '--disable', 'hooks', '--disable', 'apps', '--disable', 'api_key_model_discovery',
    '--disable', 'model_catalog_lookup', '--enable', 'mcp_lazy_stdio_startup',
    '-c', 'mcp_servers={}', '-c', 'analytics.enabled=false',
  ], { cwd: pluginRoot, env: accountEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => child.once('close', () => resolve(true)));
  try {
    return await readReply(child);
  } finally {
    child.stdin.end();
    if (!await closeWithin(closed)) {
      child.kill();
      if (!await closeWithin(closed)) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.unref();
      }
    }
  }
}

export async function readCodexQuota() {
  try {
    const executable = findDesktopCodex();
    if (executable) return parseCodexQuota(await readAccountRateLimits(executable));
  } catch {
    // Quota is advisory. Do not expose credentials, RPC details or native diagnostics.
  }
  return parseCodexQuota(null);
}
