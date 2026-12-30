import { createHash } from 'node:crypto';
import path from 'node:path';
import { defaultReader, readerErrors } from './edition.mjs';
import { parseActionJson } from './action-json.mjs';
import { assertNoCredentials } from './credentials.mjs';
export { parseActionJson };
import { failure } from './policy.mjs';

const limits = Object.freeze({
  files: 3, edits: 8, oldLines: 40, newLines: 60, changedLines: 120,
  textBytes: 64 * 1024, lineLength: 2000, receiptLines: 200,
  noteCount: 6, noteLength: 400,
});
const reservedName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/iu;
const unsafePath = /[\\/:*?"<>|[\]{},\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u;
const unsafeText = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u;
const sha256 = /^[a-f0-9]{64}$/u;

function isRelativeFilePath(value) {
  return typeof value === 'string' && value.length <= 512 && value.isWellFormed()
    && value.split('/').every(part => part && !part.startsWith('.') && !/[. ]$/u.test(part)
      && !unsafePath.test(part) && !reservedName.test(part.split('.')[0].trimEnd()));
}

export function validateWriteSet(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > limits.files) {
    throw failure('INVALID_WRITE_SET');
  }
  const paths = Array.from(list);
  if (!paths.every(isRelativeFilePath)
      || new Set(paths.map(value => value.toLowerCase())).size !== paths.length) {
    throw failure('INVALID_WRITE_SET');
  }
  return paths;
}

export function proposalInstruction(writeSet) {
  return [
    'P10 受限补丁提案。只读工作区，仅对这些既有文件提出逐行替换：' + JSON.stringify(validateWriteSet(writeSet)),
    '只返回一个 JSON 对象，不加 Markdown 包裹或附加字段。格式：',
    '{"edits":[{"path":"根相对路径","receiptId":"本轮读取回执编号","startLine":10,"endLine":10,"oldLines":["完整旧行"],"newLines":["完整新行"]}],"tests":["待验证的场景和预期结果"],"risks":["可能的回归或约束"]}',
    'path、receiptId 按本轮 workspace.read 回执原样填写。同一编辑的起止行号均包含在同一回执的范围内，从 1 开始；单行截断的回执不可用。无需填写摘要。',
    'oldLines 必须逐行复制原文，包括缩进和行尾空格。每个数组元素是一整行，不含换行符；删除部分行可用空的 newLines，插入请用相邻原行作为锚点并保留该行。',
    '不创建、移动或删除文件，不执行命令。tests 和 risks 用单行文字描述，分别给出 1 到 ' + limits.noteCount + ' 项，tests 写待执行的验收场景及预期结果。',
    '提案包含 1 到 ' + limits.edits + ' 处互不重叠的编辑，每处最多 ' + limits.oldLines
      + ' 旧行和 ' + limits.newLines + ' 新行，旧行和新行合计最多 ' + limits.changedLines + ' 行。',
  ].join('\n');
}

function fields(value, required) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === required.length && required.every(key => Object.hasOwn(value, key));
}

function validLine(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength && value.isWellFormed() && !unsafeText.test(value);
}

function notes(items) {
  return Array.isArray(items) && items.length >= 1 && items.length <= limits.noteCount
    && items.every(item => validLine(item, limits.noteLength) && item.trim().length > 0);
}

function lineRange(startLine, endLine, maxLength) {
  return Number.isSafeInteger(startLine) && startLine > 0 && Number.isSafeInteger(endLine)
    && endLine >= startLine && endLine - startLine + 1 <= maxLength;
}

function parseProposal(text) {
  const proposal = parseActionJson(text);
  if (!fields(proposal, ['edits', 'tests', 'risks']) || !Array.isArray(proposal.edits)
      || proposal.edits.length < 1 || proposal.edits.length > limits.edits
      || !notes(proposal.tests) || !notes(proposal.risks)) {
    throw failure('PROPOSAL_INVALID_FORMAT');
  }
  return proposal;
}

function validateEdits(edits, allowed, citations) {
  const references = new Map(citations.map(receipt => [receipt?.receiptId, receipt]));
  if (references.size !== citations.length) throw failure('PROPOSAL_INVALID_RECEIPT');

  let lineCount = 0;
  const used = new Map();
  for (const edit of edits) {
    if (!fields(edit, ['path', 'receiptId', 'startLine', 'endLine', 'oldLines', 'newLines'])
        || typeof edit.path !== 'string' || typeof edit.receiptId !== 'string' || !edit.receiptId
        || !lineRange(edit.startLine, edit.endLine, limits.oldLines)
        || !Array.isArray(edit.oldLines) || edit.oldLines.length !== edit.endLine - edit.startLine + 1
        || !Array.isArray(edit.newLines) || edit.newLines.length > limits.newLines
        || ![...edit.oldLines, ...edit.newLines].every(line => validLine(line, limits.lineLength))) {
      throw failure('PROPOSAL_INVALID_FORMAT');
    }
    if (!allowed.has(edit.path)) throw failure('PROPOSAL_PATH_DENIED');
    const receipt = references.get(edit.receiptId);
    if (!receipt || receipt.path !== edit.path || receipt.lineTruncated
        || !lineRange(receipt.startLine, receipt.endLine, limits.receiptLines)
        || edit.startLine < receipt.startLine || edit.endLine > receipt.endLine
        || typeof receipt.sha256 !== 'string' || !sha256.test(receipt.sha256)) {
      throw failure('PROPOSAL_INVALID_RECEIPT');
    }
    if (edit.oldLines.length === edit.newLines.length && edit.oldLines.every((line, i) => line === edit.newLines[i])) {
      throw failure('PROPOSAL_NO_CHANGE');
    }
    lineCount += edit.oldLines.length + edit.newLines.length;
    if (lineCount > limits.changedLines) throw failure('PROPOSAL_TOO_LARGE');
    used.set(edit.receiptId, receipt);
  }
  edits.sort((a, b) => (a.path > b.path) - (a.path < b.path) || a.startLine - b.startLine);
  for (let i = 1; i < edits.length; i += 1) {
    const prev = edits[i - 1];
    if (prev.path === edits[i].path && prev.endLine >= edits[i].startLine) {
      throw failure('PROPOSAL_OVERLAP');
    }
  }
  return used;
}

function checkActive(grant, signal) {
  if (signal?.aborted) throw failure('PROPOSAL_ABORTED');
  if (grant.check() === false) throw failure('PROPOSAL_AUTH_REVOKED');
}

async function reread(receipt, grant, reader, signal) {
  checkActive(grant, signal);
  const { path: relativePath, startLine, endLine, sha256: expectedHash } = receipt;
  const limit = endLine - startLine + 1;
  let result;
  try {
    result = await reader([path.join(grant.root, relativePath)], { offset: startLine, limit, signal });
  } catch {
    checkActive(grant, signal);
    throw failure('PROPOSAL_READ_FAILED');
  }
  if (result?.[0]?.error === readerErrors.reap) throw failure(readerErrors.reap);
  checkActive(grant, signal);
  const window = Array.isArray(result) && result.length === 1 && result[0];
  if (!window || window.error || window.offset !== startLine || !Number.isSafeInteger(window.totalLines)
      || window.totalLines < endLine || window.lineTruncated
      || window.truncated !== (endLine < window.totalLines)
      || !Array.isArray(window.lines) || window.lines.length !== limit
      || !window.lines.every(line => validLine(line, limits.lineLength))) {
    throw failure('PROPOSAL_READ_FAILED');
  }
  // 回执对取证页的 UTF-8/CRLF 表示取摘要，与磁盘编码和文件末尾换行无关。
  assertNoCredentials(window.lines.join('\n'));
  const digest = createHash('sha256').update(window.lines.join('\r\n') + '\r\n', 'utf8').digest('hex');
  if (digest !== expectedHash) throw failure('PROPOSAL_BASELINE_CHANGED');
  return window;
}

function difference(edits, verified) {
  const diff = [];
  let previousPath;
  let delta = 0;
  let totalLines = 0;
  for (const edit of edits) {
    const { path, receiptId, startLine, endLine, oldLines, newLines } = edit;
    const { receipt, window } = verified.get(receiptId);
    if (!oldLines.every((line, i) => window.lines[startLine - receipt.startLine + i] === line)) {
      throw failure('PROPOSAL_OLD_LINES_MISMATCH');
    }
    if (path !== previousPath) {
      previousPath = path;
      delta = 0;
      totalLines = window.totalLines;
      diff.push('--- a/' + path, '+++ b/' + path);
    }
    if (totalLines !== window.totalLines) throw failure('PROPOSAL_BASELINE_CHANGED');
    const newStart = startLine + delta - (newLines.length === 0 ? 1 : 0);
    delta += newLines.length - (endLine - startLine + 1);
    // 编辑按原文件顺序排列，每个正、负行数变化分别取自互不重叠的范围。
    diff.push('@@ -' + startLine + ',' + oldLines.length + ' +' + newStart + ',' + newLines.length + ' @@',
      ...oldLines.map(line => '-' + line), ...newLines.map(line => '+' + line));
  }
  return diff.join('\n') + '\n';
}

export async function validateProposal(text, { grant, writeSet, citations, reader = defaultReader, signal } = {}) {
  const allowed = new Set(validateWriteSet(writeSet));
  if (!grant || typeof grant.root !== 'string' || !path.isAbsolute(grant.root)
      || path.resolve(grant.root) !== grant.root || typeof grant.check !== 'function'
      || typeof reader !== 'function' || !Array.isArray(citations)) throw failure('PROPOSAL_SCOPE_DENIED');
  checkActive(grant, signal);
  const { edits, tests, risks } = parseProposal(text);
  const used = validateEdits(edits, allowed, citations);
  const verified = new Map();
  for (const [receiptId, receipt] of used) {
    const window = await reread(receipt, grant, reader, signal);
    verified.set(receiptId, { receipt, window });
  }
  const added = new Map();
  for (const { path, receiptId, oldLines, newLines } of edits) {
    const { window } = verified.get(receiptId);
    const present = added.get(path) ?? window.totalLines;
    added.set(path, present + newLines.length - oldLines.length);
  }
  if ([...added.values()].some(lines => lines < 1)) throw failure('PROPOSAL_EMPTY_FILE');
  const suggestedDiff = difference(edits, verified);
  checkActive(grant, signal);
  const baseline = Array.from(used.values(), ({ path, receiptId, startLine, endLine, sha256 }) => (
    { path, receiptId, startLine, endLine, sha256 }
  ));
  return { baseline, edits, suggestedDiff, tests, risks };
}
