import { currentLanguage } from './settings.mjs';
import { messages, errorText } from './messages.mjs';
import { stdin, stdout, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createPersonalStore } from './personal-access.mjs';
import { fileMeta, fileVersion, nativeCheck, personalFailure } from './personal-paths.mjs';

const language=currentLanguage(),labels=messages(language);

function specFrom(filename) {
  const before = fileMeta(filename);
  if (before.size > 64n * 1024n) throw personalFailure('INVALID_ARGUMENTS');
  const [expected] = nativeCheck([{ path: filename, kind: 'digest' }]);
  const bytes = readFileSync(filename);
  if (BigInt(bytes.length) !== before.size || fileVersion(fileMeta(filename)) !== fileVersion(before) ||
      createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw personalFailure('INVALID_ARGUMENTS');
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function run([command, target, ref, ...extra]) {
  if (extra.length || !target || (ref !== undefined && !['inspect', 'revoke'].includes(command))) {
    throw personalFailure('INVALID_ARGUMENTS');
  }
  if (command !== 'inspect' && (!stdin.isTTY || !stdout.isTTY)) throw personalFailure('TRUSTED_TERMINAL_REQUIRED');
  const store = createPersonalStore();
  const terminal = { input: stdin, output: stdout,
    async confirm(phrase, details) {
      const visible = { ...details, confirmation: labels[phrase] ?? details.confirmation };
      stdout.write(JSON.stringify(visible, null, 2) + '\n');
      const reader = createInterface({ input: stdin, output: stdout });
      const timeout = AbortSignal.timeout(120_000);
      reader.once('SIGINT', () => reader.close());
      try { return await reader.question(`${labels.confirm} ${phrase} > `, { signal: timeout }) === phrase; }
      finally { reader.close(); }
    },
  };
  switch (command) {
    case 'register': return store.register(target, terminal);
    case 'trust': return store.trust(specFrom(target), terminal);
    case 'issue': return store.issue(specFrom(target), terminal);
    case 'approve-image': return store.approveImage(specFrom(target), terminal);
    case 'inspect': return store.inspect(target, ref);
    case 'revoke': return store.revoke(target, ref, terminal);
    default: throw personalFailure('INVALID_ARGUMENTS');
  }
}

try {
  stdout.write(JSON.stringify(await run(process.argv.slice(2)), null, 2) + '\n');
} catch (error) {
  const safeErrors = new Set(['PATH_DENIED', 'SCOPE_DENIED', 'TRUSTED_TERMINAL_REQUIRED', 'APPROVAL_DECLINED',
    'INVALID_ARGUMENTS', 'AUTH_EXPIRED', 'AUTH_REVOKED', 'SCOPE_ALREADY_USED', 'GRANT_MODEL_MISMATCH',
    'ATTACHMENT_NOT_AUTHORIZED', 'ATTACHMENT_INVALID_IMAGE', 'DEVELOPER_DISABLED', 'FEATURE_DISABLED']);
  const code = safeErrors.has(error.code) ? error.code : 'PERSONAL_ACCESS_FAILED';
  stderr.write(code + '\n' + errorText(language,code) + '\n');
  if (error.code === 'INVALID_ARGUMENTS') {
    stderr.write(labels.usage + '  personal-cli.mjs register <directory> | trust|issue|approve-image <json-file> | inspect|revoke <workspace-ref> [reference]\n');
  }
  process.exitCode = 1;
}
