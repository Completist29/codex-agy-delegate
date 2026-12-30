import { createHash, randomUUID } from 'node:crypto';

const DEFAULT_LIMITS = Object.freeze({
  maxCalls: 40,
  maxBytes: 256 * 1024,
  maxReadLines: 200,
  maxReadBytes: 32 * 1024,
});

// 内置快照与 tests/fixtures 中的白名单样例逐字节一致，运行时没有磁盘读取入口。
const FIXTURES = Object.freeze([
  Object.freeze({
    path: 'toolbar/entry.txt',
    symbol: 'ToolbarEntry',
    sha256: 'eadc64e9a0e8a1fa61175fe80dd90cadd906986a709e30608e60d826e2821082',
    text: [
      '// 仅供离线测试的合成文件',
      'MODULE: toolbar',
      'SYMBOL: ToolbarEntry',
      'DEPENDS: palette',
      'ACTION: resolve display color table',
      '',
    ].join('\r\n'),
  }),
  Object.freeze({
    path: 'palette/colors.txt',
    symbol: 'PaletteLookup',
    sha256: 'ad5541da2747a4dfbaaf964d776edef0621ea46a36fc12e8fe4461a9cc950459',
    text: [
      '// 仅供离线测试的合成文件',
      'MODULE: palette',
      'SYMBOL: PaletteLookup',
      'VALUE: SYNTHETIC_PALETTE_42',
      '',
    ].join('\r\n'),
  }),
]);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validateFields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !allowed.includes(key))) {
    fail('EVIDENCE_INVALID_ARGUMENT', '合成资料参数无效');
  }
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function verifiedLines(fixture) {
  if (sha256(fixture.text) !== fixture.sha256) {
    fail('EVIDENCE_INTEGRITY', '合成资料摘要不一致');
  }
  return fixture.text.slice(0, -2).split('\r\n');
}

export class FixtureEvidence {
  #records;
  #limits;
  #calls = 0;
  #bytes = 0;
  #revoked = false;
  #citations = [];

  constructor(options = {}) {
    validateFields(options, ['workspaceRef', 'scopeRef', 'taskId', 'limits']);
    const { workspaceRef, scopeRef, taskId, limits = {} } = options;
    if (workspaceRef !== 'fixture' || scopeRef !== 'fixture-readonly'
        || typeof taskId !== 'string' || !taskId.trim() || taskId.length > 128) {
      fail('EVIDENCE_DENIED', '合成资料范围未授权');
    }
    validateFields(limits, Object.keys(DEFAULT_LIMITS));
    for (const [key, value] of Object.entries(limits)) {
      if (!positiveInteger(value) || value > DEFAULT_LIMITS[key]) {
        fail('EVIDENCE_INVALID_ARGUMENT', '合成资料限额只能收紧');
      }
    }
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
    // 编号只在当前实例内解析，同名任务重新创建时也不会复用编号。
    this.#records = new Map(FIXTURES.map((fixture) => [randomUUID(), fixture]));
  }

  async invoke(method, args = {}) {
    if (this.#revoked) {
      fail('EVIDENCE_REVOKED', '合成资料访问已撤销');
    }
    if (this.#calls >= this.#limits.maxCalls) {
      fail('EVIDENCE_BUDGET_EXCEEDED', '合成资料调用次数已达上限');
    }
    this.#calls += 1;

    switch (method) {
      case 'list':
        validateFields(args, []);
        return this.#charge(this.#list());
      case 'search':
        validateFields(args, ['term']);
        if (typeof args.term !== 'string' || !args.term.trim() || args.term.length > 128) {
          fail('EVIDENCE_INVALID_ARGUMENT', '合成资料搜索词无效');
        }
        return this.#charge(this.#list(args.term.trim().toLowerCase()));
      case 'read':
        validateFields(args, ['id', 'offset', 'limit']);
        return this.#read(args);
      default:
        fail('EVIDENCE_INVALID_METHOD', '合成资料方法无效');
    }
  }

  revoke() {
    this.#revoked = true;
  }

  stats() {
    return { calls: this.#calls, bytes: this.#bytes, revoked: this.#revoked };
  }

  citations() {
    return this.#citations.map((citation) => ({ ...citation }));
  }

  #charge(result) {
    // 按 UTF-8 响应体计费，目录、检索和正文共用同一任务预算。
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (this.#bytes + bytes > this.#limits.maxBytes) {
      fail('EVIDENCE_BUDGET_EXCEEDED', '合成资料返回字节数将超过上限');
    }
    this.#bytes += bytes;
    return result;
  }

  #list(term) {
    const named = [];
    const inText = [];
    for (const [id, fixture] of this.#records) {
      const lines = verifiedLines(fixture);
      const item = {
        id,
        path: fixture.path,
        symbol: fixture.symbol,
        lines: lines.length,
      };
      if (!term || fixture.path.toLowerCase().includes(term)
          || fixture.symbol.toLowerCase().includes(term)) {
        named.push(item);
      } else if (fixture.text.toLowerCase().includes(term)) {
        inText.push(item);
      }
    }
    return { items: [...named, ...inText], truncated: false };
  }

  #read({ id, offset = 1, limit = this.#limits.maxReadLines }) {
    const fixture = this.#records.get(id);
    if (!fixture) {
      fail('EVIDENCE_UNKNOWN_ID', '未找到当前任务的合成资料编号');
    }
    const lines = verifiedLines(fixture);
    if (!positiveInteger(offset) || !positiveInteger(limit) || offset > lines.length) {
      fail('EVIDENCE_RANGE', '合成资料行范围无效');
    }
    const start = offset - 1;
    const requestedEnd = Math.min(start + Math.min(limit, this.#limits.maxReadLines), lines.length);
    let end = start;
    let bytes = 0;
    let text = '';
    while (end < requestedEnd) {
      const line = lines[end] + '\r\n';
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (bytes + lineBytes > this.#limits.maxReadBytes) {
        break;
      }
      text += line;
      bytes += lineBytes;
      end += 1;
    }
    if (end === start) {
      fail('EVIDENCE_PAGE_LIMIT', '合成资料单行超过读取字节上限');
    }

    const citation = {
      receiptId: randomUUID(),
      id,
      path: fixture.path,
      startLine: offset,
      endLine: end,
      sha256: sha256(text),
      fileSha256: fixture.sha256,
    };
    const truncated = end < lines.length;
    const result = this.#charge({
      ...citation,
      offset,
      text,
      bytes,
      truncated,
      nextOffset: truncated ? end + 1 : null,
    });
    this.#citations.push(citation);
    return result;
  }
}
