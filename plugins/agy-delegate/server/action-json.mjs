import { failure } from './policy.mjs';
const limits = { textBytes: 64*1024 };
export function parseActionJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > limits.textBytes) {
    throw failure('PROPOSAL_INVALID_FORMAT');
  }
  let proposal;
  try {
    proposal = JSON.parse(text);
  } catch {
    throw failure('PROPOSAL_INVALID_FORMAT');
  }
  // JSON.parse 合并同名字段。用已通过语法检查的字符串保留字段边界，拒绝歧义。
  const stack = [];
  for (const [token, property] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/gu)) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (property) {
      const key = JSON.parse(token.slice(0, -property.length));
      const keys = stack.at(-1);
      if (keys.has(key)) throw failure('PROPOSAL_INVALID_FORMAT');
      keys.add(key);
    }
  }
  return proposal;
}
