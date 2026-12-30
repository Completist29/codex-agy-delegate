import { failure } from './policy.mjs';

// Known formats can be recognized without treating unlabelled hashes as keys.
const credentialFormats = [
  /-----[ \t]*BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY(?:[ \t]+BLOCK)?[ \t]*-----/iu,
  /PuTTY-User-Key-File-[23][ \t]*:/iu,
  /(?<![\w-])task[ \t]*-[ \t]*[a-f0-9]{32}(?![a-f0-9])/iu,
  /(?<![\w-])(?:gh[pousr]_\s*[A-Za-z0-9]{30,}|github_pat_\s*[A-Za-z0-9_]{30,}|glpat-\s*[\w-]{18,})/u,
  /(?<![\w-])(?:sk-(?:(?:proj|svcacct|admin)-)?\s*[\w-]{20,}|(?:sk|rk)_(?:live|test)_\s*\w{16,}|(?:gsk_|hf_|npm_|pypi-)\s*[\w-]{20,})/u,
  /(?<![\w-])(?:AIza\s*[\w-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|ya29\.\s*[\w-]{20,}|xox[baprs]-\s*[\w-]{12,})/u,
  /(?<![\w-])(?:xapp-\s*[\w-]{16,}|SG\.[\w-]{20,}\.[\w-]{30,}|(?:dop_v1_|dopr_v1_|doo_v1_)\s*[0-9a-f]{40,})/u,
  /(?<![\w-])eyJ[\w-]{7,}[ \t]*\.[ \t]*[\w-]{8,}[ \t]*\.[ \t]*[\w-]{12,}(?![\w-])/u,
  /(?<![\w.-])(?:[a-z][a-z0-9+.-]{1,31}):\/\/[^\s/@:<>"']+:[^\s/@<>"']+@/iu,
  /(?:^|[\s;,])(?:shared[ _-]*access[ _-]*key|account[ _-]*key|account[ _-]*sas)[ \t]*=[ \t]*[A-Za-z0-9+/_%=-]{12,}/iu,
  /(?:[?&])(?:x-amz-signature|x-goog-signature)=[a-f0-9]{32,}/iu,
  /\bPrivate-Lines:[ \t]*[1-9]\d*/u,
];

const compactKey = key => key.toLowerCase().replace(/[\s_.-]/gu, '');
const credentialKey = /^(?:password|passwd|pwd|passphrase|token|secret|credential|apikey|privatekey|accesskey|accesskeyid|secretkey|authorization|proxyauthorization|auth|bearer|clientsecret|signingkey|signingsecret|issuerkey|taskissuer|scoperef|connectionstring|connectionurl|databaseurl|credentialproof|issuanceproof|issuedcredential|口令|密码|令牌|凭据|签发凭证|签发密钥|接口密钥|私钥)$/u;
const compoundKey = /(?:password|passwd|passphrase|apikey|privatekey|clientsecret|secretkey|accesstoken|authtoken|refreshtoken|sessiontoken|idtoken|bottoken|credentialsecret|signingkey|signingsecret|issuerkey|taskissuer|connectionstring|databaseurl)$/u;
const envKey = /^[A-Z][A-Z0-9_]*(?:_|-)(?:TOKEN|SECRET|PASSWORD|API_KEY)$/u;
const placeholders = /^(?:redacted|masked|hidden|omitted|removed|placeholder|public-brief|fixture-readonly|fixture-write|change[ _-]?me|replace[ _-]?me|your[ _-]?(?:api[ _-]?)?(?:key|token|password|secret)(?:[ _-]?here)?|已隐藏|已遮挡|已脱敏|占位符|空|未设置|未配置|启用|禁用)$/iu;

// Match the label and separator separately so one assignment cannot hide a
// second assignment on the same line.
const keyWords = String.raw`(?:(?:proxy +)?authorization|api +key|(?:client|signing) +secret|(?:task +)?issuer +key|(?:access|refresh|session|auth|id|bot) +token|(?:private|access|secret|signing) +key|scope +ref|connection +string|database +url|口令|密码|令牌|凭据|签发凭证|签发密钥|接口密钥|私钥|[A-Za-z][A-Za-z0-9_.-]{0,63})`;
const label = new RegExp(String.raw`(?<![\w.-])(["']?)(` + keyWords + String.raw`)\1[ \t]*(:|=(?!=))[ \t]*|(?<![\w.-])--(` + keyWords + String.raw`)(?:[ \t]*=[ \t]*|[ \t]+)`, 'giu');
const labelledValue = /^(?:\r?\n[ \t]*)?(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`|([^\r\n,;}\]]*))/u;
const authorizationValue = /^(?:bearer|basic|token)(?:[ \t\r\n]+(.+))?$/iu;
const masked = /^(?:[*•●xX]{3,}|[.…]+|<[^>\r\n]+>|\[[^\]\r\n]+\]|\$\{[^}]+\}|%[\w]+%|\$[A-Z_]\w*)$/u;
const isPlaceholder = text => !text || placeholders.test(text) || masked.test(text);
const headerValue = /\b(?:proxy[ -]?)?authorization[ \t]*[:=][ \t\r\n]*(?:bearer|basic|token)[ \t\r\n]+([A-Za-z0-9._~+/-]{4,})/giu;
const standaloneBearer = /\bbearer[ \t\r\n]+(?=[\w.~+/-]{12,}(?![\w.~+/-]))(?=[\w.~+/-]*[\d_~+/])([\w.~+/-]+)/giu;
const digestHeader = /\b(?:proxy[ -]?)?authorization[ \t]*[:=][ \t\r\n]*digest\b[^\r\n]{0,512}\bresponse[ \t]*=[ \t]*"?[a-f0-9]{16,}/iu;

function isCredentialKey(name) {
  const key = compactKey(name);
  return credentialKey.test(key) || compoundKey.test(key) || envKey.test(name);
}

function isCredentialValue(name, value, literal) {
  if (!isCredentialKey(name)) return false;
  const key = compactKey(name);
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const text = (literal ? value : value.split(/\s+(?:#|\/\/|--\w)/u, 1)[0]).trim().replace(/^`([^`]+)`$/u, '$1');
  if (isPlaceholder(text)) return false;
  if (key === 'scoperef') return /^(?:task-)?[0-9a-f]{32}(?:$|[ \t.)])/iu.test(text);
  if (/^(?:proxy)?authorization$/u.test(key)) {
    const scheme = authorizationValue.exec(text);
    if (scheme) return !isPlaceholder(scheme[1]);
  }
  if (literal) return true;
  if (/^(?:null|none|nil|undefined|true|false|empty|unused|unset|required|optional|enabled|disabled|configured|missing|bearer|basic|digest)$/iu.test(text)) return false;
  // Source-level names and explanatory prose need no secret-value handling.
  if (/^(?:process\.env\.|os\.environ\b|getenv\s*\(|System\.getenv\s*\(|\$env:)/iu.test(text)) return false;
  if (/^(?:由|请|用来|用于|表示|指的是|包括|配置项|字段|格式|(?:from|used|use|the|a|an|must|should)\s)/iu.test(text)) return false;
  return /^[\p{L}\d_!@#$%^&*+=?./~-]{3,}(?:\s*$|[.)`]+$)/u.test(text) ||
    /^(?:passphrase|connectionstring|databaseurl)$/u.test(key) ||
    /^(?:bearer|basic|token)\s+[\w._~+/-]{4,}/iu.test(text);
}

function hasCredentialText(text) {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\u2010-\u2015\u2212]/gu, '-');
  if (credentialFormats.some(pattern => pattern.test(normalized)) ||
    digestHeader.test(normalized)) return true;
  for (const pattern of [headerValue, standaloneBearer]) {
    for (const [, token] of normalized.matchAll(pattern)) {
      if (!isPlaceholder(token)) return true;
    }
  }
  for (const match of normalized.matchAll(label)) {
    const key = match[2] ?? match[4];
    if (!isCredentialKey(key)) continue;
    const candidate = labelledValue.exec(normalized.slice(match.index + match[0].length));
    const quoted = candidate[1] ?? candidate[2] ?? candidate[3];
    if (isCredentialValue(key, quoted ?? candidate[4], quoted !== undefined)) return true;
  }
  return false;
}

export function hasCredential(value) {
  const pending = [value];
  const seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string') {
      if (hasCredentialText(current)) return true;
      continue;
    }
    if (current === null || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      // ACP and OCR can deliver one passage in several consecutive strings.
      let lines = [];
      for (const item of current) {
        if (typeof item === 'string') lines.push(item);
        else {
          if (lines.length && hasCredentialText(lines.join('\n'))) return true;
          lines = [];
          pending.push(item);
        }
      }
      if (lines.length && hasCredentialText(lines.join('\n'))) return true;
      continue;
    }
    const proto = Object.getPrototypeOf(current);
    if (proto !== null && proto !== Object.prototype) continue;
    for (const [key, member] of Object.entries(current)) {
      if (hasCredentialText(key) || isCredentialValue(key, member, true)) return true;
      pending.push(member);
    }
  }
  return false;
}

export function assertNoCredentials(value) {
  if (hasCredential(value)) throw failure('CREDENTIAL_BLOCKED');
}
