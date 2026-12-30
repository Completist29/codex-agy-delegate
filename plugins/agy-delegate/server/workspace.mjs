import { createHash, randomUUID } from 'node:crypto';
import { realpath as realpathCallback } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { defaultReader, readerErrors, excludedTrees, personal } from './edition.mjs';
import { hasCredential, assertNoCredentials } from './credentials.mjs';

import { ConsultationPages, KEY_PAGE, focalPoint } from './consult-material.mjs';

const realpath = promisify(realpathCallback.native);

const LIMITS = Object.freeze({
  calls: 40,
  bytes: 256 * 1024,
  readLines: 200,
  readBytes: 32 * 1024,
  pageItems: 48,
  directories: 8192,
  entries: 120000,
  files: 40000,
  depth: 32,
  indexMs: 27000,
  searchMs: 8000,
  searchWindows: 80,
  searchLines: 64,
  readBatch: 16,
});

const excludedDirectories = /^(?:node_modules|release_.*|debug_.*|win64-release|obj|x64|credentials?|secrets?|private[-_]?keys?)$/i;

const sensitiveExtensions = /\.(?:pem|key|pfx|p12|ppk|keystore|jks|kdbx|gpg|asc|env)$/i;
const sensitiveNames = /(?:^|[._ -])(?:credentials?|secrets?|private[-_]?keys?|passwd|passwords?|tokens?)(?:[._ -]|$)|^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._ -]|$)/i;
const credentialText = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:sk-|glpat-)[A-Za-z0-9_-]{24,})\b/;
const unsafeName = /[\x00-\x1f\x7f\\/:"*?<>|]|[. ]$/;
const reservedDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function fields(args, allowed) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !allowed.includes(key))) {
    throw failure('EVIDENCE_INVALID_ARGUMENT');
  }
}

function integer(value, minimum = 1) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function fromIndex(directory, name) {
  return directory.relative ? directory.relative + '/' + name : name;
}

function safeName(name) {
  return name.length > 0 && !name.startsWith('.') && !unsafeName.test(name) && !reservedDevice.test(name);
}

function sameDirectory(actual, expected) {
  return actual.isDirectory() && !actual.isSymbolicLink() && actual.ino !== 0n
    && actual.dev === expected.dev && actual.ino === expected.ino
    && actual.birthtimeNs === expected.birthtimeNs;
}

function plainFile(stats, device) {
  return stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1n
    && stats.ino !== 0n && stats.dev === device;
}

function sameFile(actual, expected) {
  return plainFile(actual, expected.dev) && actual.ino === expected.ino
    && actual.birthtimeNs === expected.birthtimeNs && actual.ctimeNs === expected.ctimeNs
    && actual.mtimeNs === expected.mtimeNs && actual.size === expected.size;
}

function waitAbortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function checkedWindow(window, offset, limit) {
  if (window?.error === readerErrors.denied) return {denied:true};
  if (window?.error === readerErrors.range) return { outOfRange: true };
  if (!window || window.error || !Array.isArray(window.lines) || window.lines.length > limit
      || !integer(window.totalLines, 0) || window.offset !== offset || typeof window.truncated !== 'boolean') {
    return null;
  }
  const endLine = offset + window.lines.length - 1;
  if (window.lines.length ? endLine > window.totalLines : offset <= window.totalLines) return null;
  if (hasCredential(window.lines.join('\n'))) return null;
  let bytes = 0;
  const lines = [];
  for (const line of window.lines) {
    if (typeof line !== 'string') return null;
    bytes += Buffer.byteLength(line, 'utf8') + 2;
    if (bytes > LIMITS.readBytes) break;
    if (/[\r\n\0]/.test(line) || credentialText.test(line)) return null;
    lines.push(line);
  }
  if (lines.length === 0 && window.lines.length > 0) return null;
  return {
    offset, lines, totalLines: window.totalLines, lineTruncated: window.lineTruncated === true,
    truncated: window.truncated || lines.length < window.lines.length,
  };
}

function validTerm(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128 && !/[\r\n\0]/.test(value);
}

function pathMatches(term) {
  const terms = term.replaceAll('\\', '/').split(/\s+/).filter(Boolean);
  return (record) => {
    const relative = record.relative.toLowerCase();
    return terms.every((piece) => relative.includes(piece));
  };
}

function resultItem(record) {
  return { id: record.id, path: record.relative, ...(record.window?{allowedLines:[record.window.start,record.window.end]}:{}) };
}

export class WorkspaceEvidence {
  #grant;
  #taskId;
  #root;
  #rootRecord;
  #extensions;
  #exclude;
  #reader;
  #controller = new AbortController();
  #index;
  #indexCounts = null;
  #reads = new Set();
  #pages;
  #tail;
  #tailTimer;
  #dropTail(){
    clearTimeout(this.#tailTimer);
    this.#tail=this.#tailTimer=undefined;
  }
  #reapFailed = false;
  async drained() {
    if (!this.#controller.signal.aborted) return false;
    let timer;
    try {
      return await Promise.race([
        Promise.all([Promise.allSettled([...this.#reads]),this.#grant.drainPaths?.()??true]).then(([,closed])=>closed===true&&!this.#reapFailed),
        new Promise(resolve=>{timer=setTimeout(()=>resolve(false),3000);}),
      ]);
    } finally { clearTimeout(timer); }
  }
  #published = new Map();
  #cursors = new Map();
  #receipts = [];
  #calls = 0;
  #bytes = 0;

  constructor({ grant, taskId, reader = defaultReader, material, question } = {}) {
    if(material && ['full','key'].includes(material.mode) && grant?.role==='advisor' && grant.rawAccess)
      this.#pages=new ConsultationPages(material,question);
    if (!grant || typeof grant.root !== 'string' || !path.isAbsolute(grant.root)
        || path.resolve(grant.root) !== grant.root || typeof grant.check !== 'function'
        || !Array.isArray(grant.extensions) || grant.extensions.length === 0
        || !grant.extensions.every((extension) => /^\.[a-z0-9]+$/i.test(extension))
        || !Array.isArray(grant.exclude) || !grant.exclude.every((name) => typeof name === 'string')
        || typeof taskId !== 'string' || !taskId.trim() || typeof reader !== 'function') {
      throw failure('EVIDENCE_DENIED');
    }
    const rootComponents = grant.root.slice(path.parse(grant.root).root.length).split(path.sep);
    if (rootComponents.some((name) => !safeName(name) || excludedDirectories.test(name))
        || excludedTrees.test(grant.root.replaceAll('\\', '/'))) throw failure('EVIDENCE_DENIED');
    this.#grant = grant;
    this.#taskId = taskId;
    this.#root = grant.root;
    this.#extensions = new Set(grant.extensions.map((extension) => extension.toLowerCase()));
    this.#exclude = new Set(grant.exclude.map((name) => name.replaceAll('\\', '/').toLowerCase()));
    this.#reader = reader;
  }

  revoke() {
    this.#controller.abort(failure('EVIDENCE_REVOKED'));
    this.#dropTail();
    this.#pages?.close();
    this.#published.clear();
    this.#cursors.clear();
    this.#index = undefined;
  }

  stats() {
    return {
      calls: this.#calls, bytes: this.#bytes, revoked: this.#controller.signal.aborted,
      ...(this.#pages?{reading:this.#pages.stats()}:{}),
      ...(this.#indexCounts ? { ...this.#indexCounts } : {}),
    };
  }

  pathForRead(id) {
    return this.#published.get(id)?.relative;
  }

  acknowledge(text) { this.#dropTail();return this.#pages?.acknowledge(text)??text; }

  citations() {
    return this.#receipts.map((receipt) => ({ ...receipt }));
  }

  #check() {
    this.#controller.signal.throwIfAborted();
    try {
      if (this.#grant.check(this.#taskId) === false) throw failure('EVIDENCE_REVOKED');
    } catch {
      this.revoke();
      this.#controller.signal.throwIfAborted();
    }
  }

  async invoke(method, args = {}) {
    this.#check();
    if (this.#calls >= LIMITS.calls) throw failure('EVIDENCE_BUDGET_EXCEEDED');
    this.#calls += 1;
    const operation = typeof method === 'string' ? method.replace(/^workspace[._]/, '') : '';
    switch (operation) {
      case 'list':
        fields(args, ['cursor']);
        return this.#browse('list', '', '', args.cursor);
      case 'search': {
        fields(args, ['term', 'kind', 'pathTerm', 'cursor']);
        const { term, kind = 'path', pathTerm, cursor } = args;
        if (!validTerm(term) || (kind !== 'path' && kind !== 'text')
            || (pathTerm !== undefined && (kind !== 'text' || !validTerm(pathTerm)))) {
          throw failure('EVIDENCE_INVALID_ARGUMENT');
        }
        return this.#browse(kind, term.trim().toLowerCase(), pathTerm?.trim().toLowerCase() ?? '', cursor);
      }
      case 'read':
        fields(args, ['id', 'offset', 'limit']);
        return this.#pages?this.#pages.serialize(()=>this.#read({...args})):this.#read(args);
      default:
        throw failure('EVIDENCE_INVALID_METHOD');
    }
  }

  #charge(result) {
    this.#check();
    assertNoCredentials(result);
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (this.#bytes + bytes > LIMITS.bytes) throw failure('EVIDENCE_BUDGET_EXCEEDED');
    this.#bytes += bytes;
    return result;
  }

  async #rootCurrent() {
    this.#check();
    let actual;
    try {
      const [resolved, stats] = await Promise.all([realpath(this.#root), lstat(this.#root, { bigint: true })]);
      if (resolved === this.#root && sameDirectory(stats, this.#rootRecord?.stats ?? stats)) actual = stats;
    } catch {
      // File-system errors may contain the absolute grant path.
    }
    this.#check();
    if (!actual) throw failure('EVIDENCE_WORKSPACE_CHANGED');
    this.#rootRecord ??= { absolute: this.#root, relative: '', stats: actual, depth: 0, parent: null };
    return this.#rootRecord;
  }

  #directoryCurrent(record, verified) {
    if (!verified.has(record)) {
      const check = async () => {
        if (!record.parent) {
          await this.#rootCurrent();
          return true;
        }
        if (!await this.#directoryCurrent(record.parent, verified)) return false;
        try {
          this.#controller.signal.throwIfAborted();
          const [resolved, stats] = await Promise.all([
            realpath(record.absolute), lstat(record.absolute, { bigint: true }),
          ]);
          return resolved === record.absolute && sameDirectory(stats, record.stats);
        } catch {
          this.#check();
          return false;
        }
      };
      verified.set(record, check());
    }
    return verified.get(record);
  }

  async #snapshot(directory, candidates) {
    return Promise.all(candidates.map(async ({ name, relative }) => {
      const absolute = path.join(directory.absolute, name);
      try {
        const stats = await lstat(absolute, { bigint: true });
        if (!plainFile(stats, directory.stats.dev)) return null;
        return { id: randomUUID(), absolute, relative, directory, stats };
      } catch {
        return undefined;
      }
    }));
  }

  async #indexDirectoryCurrent(directory) {
    try {
      const [resolved, stats] = await Promise.all([
        realpath(directory.absolute), lstat(directory.absolute, { bigint: true }),
      ]);
      return resolved === directory.absolute && sameDirectory(stats, directory.stats);
    } catch {
      return false;
    }
  }

  async #discover() {
    const index = { records: [], incomplete: false };
    const directories = [await this.#rootCurrent()];
    const deadline = performance.now() + LIMITS.indexMs;
    let entries = 0;
    let capped = false;
    for (let i = 0; i < directories.length && !capped; i += 1) {
      const directory = directories[i];
      this.#controller.signal.throwIfAborted();
      if (i % LIMITS.readBatch === 0) this.#check();
      if (performance.now() >= deadline) {
        capped = true;
        break;
      }
      if (!await this.#indexDirectoryCurrent(directory)) {
        index.incomplete = true;
        continue;
      }
      const files = [];
      const subdirs = [];
      try {
        const handle = await opendir(directory.absolute);
        for await (const entry of handle) {
          if (++entries > LIMITS.entries || performance.now() >= deadline) {
            capped = true;
            break;
          }
          if (entries % 128 === 0) this.#check();
          if (!safeName(entry.name) || entry.isSymbolicLink()) continue;
          const relative = fromIndex(directory, entry.name);
          if (hasCredential(relative)) { index.incomplete = true; continue; }
          if (this.#grant.allowsEntry?.(relative, entry.isDirectory() ? 'directory' : 'file') === false) continue;
          if (this.#grant.windows && !this.#grant.windows.some(w=>entry.isDirectory()?
            w.path.startsWith(relative+'/'):w.path===relative)) continue;
          const lowerRelative = relative.toLowerCase();
          if (this.#exclude.has(entry.name.toLowerCase()) || this.#exclude.has(lowerRelative)) continue;
          if (Buffer.byteLength(relative, 'utf8') > 1024) {
            index.incomplete = true;
            continue;
          }
          if (entry.isDirectory() && !excludedDirectories.test(entry.name)
              && !excludedTrees.test(this.#root.replaceAll('\\', '/') + '/' + relative)) {
            if (directory.depth < LIMITS.depth && directories.length + subdirs.length < LIMITS.directories) {
              subdirs.push({ relative, absolute: path.join(directory.absolute, entry.name) });
            } else {
              index.incomplete = true;
            }
          } else if (entry.isFile() && this.#extensions.has(path.extname(entry.name).toLowerCase())
              && !sensitiveExtensions.test(entry.name) && !sensitiveNames.test(entry.name)) {
            if (index.records.length + files.length >= LIMITS.files) {
              capped = true;
              break;
            }
            files.push({ name: entry.name, relative });
          }
        }
      } catch {
        index.incomplete = true;
        continue;
      }
      if (!await this.#indexDirectoryCurrent(directory)) {
        index.incomplete = true;
        continue;
      }
      for (let start = 0; start < files.length; start += LIMITS.readBatch) {
        this.#controller.signal.throwIfAborted();
        if (performance.now() >= deadline) {
          capped = true;
          break;
        }
        for (const file of await this.#snapshot(directory, files.slice(start, start + LIMITS.readBatch))) {
          if (file) index.records.push(file);
          else if (file === undefined) index.incomplete = true;
        }
      }
      for (const child of subdirs) {
        this.#controller.signal.throwIfAborted();
        if (performance.now() >= deadline || capped) {
          capped = true;
          break;
        }
        try {
          const stats = await lstat(child.absolute, { bigint: true });
          if (stats.dev === directory.stats.dev && sameDirectory(stats, stats)) {
            directories.push({ ...child, stats, parent: directory, depth: directory.depth + 1 });
          }
        } catch {
          index.incomplete = true;
        }
      }
    }
    this.#check();
    index.incomplete ||= capped;
    index.records.sort((first, second) => (first.relative > second.relative) - (first.relative < second.relative));
    this.#indexCounts = {
      indexedFiles: index.records.length, visitedEntries: entries, indexIncomplete: index.incomplete,
    };
    if(this.#grant.windows){
      index.records=index.records.flatMap(file=>this.#grant.windows.filter(w=>w.path===file.relative)
        .map(window=>({...file,id:randomUUID(),window})));
      if(index.records.length!==this.#grant.windows.length)throw failure('EVIDENCE_SCOPE_INCOMPLETE');
    }
    return index;
  }

  async #fileCurrent(record, verified) {
    if (this.#grant.allowsEntry?.(record.relative, 'file') === false) return false;
    if (!await this.#directoryCurrent(record.directory, verified)) return false;
    try {
      this.#controller.signal.throwIfAborted();
      const [resolved, stats] = await Promise.all([
        realpath(record.absolute), lstat(record.absolute, { bigint: true }),
      ]);
      return resolved === record.absolute && sameFile(stats, record.stats);
    } catch {
      this.#check();
      return false;
    }
  }

  #cursor(operation, term, pathTerm, token) {
    if (token === undefined) return { operation, term, pathTerm, position: 0, pending: [], incomplete: false };
    const existing = typeof token === 'string' && token.length === 36 ? this.#cursors.get(token) : undefined;
    if (existing?.operation !== operation || existing.term !== term || existing.pathTerm !== pathTerm) {
      throw failure('EVIDENCE_INVALID_CURSOR');
    }
    return { ...existing, pending: existing.pending.slice() };
  }

  async #browse(operation, term, pathTerm, token) {
    const state = this.#cursor(operation, term, pathTerm, token);
    this.#index ??= this.#discover();
    const index = await waitAbortable(this.#index, this.#controller.signal);
    const records = pathTerm ? index.records.filter(pathMatches(pathTerm)) : index.records;
    const matches = operation === 'text'
      ? await this.#searchText(records, state)
      : this.#searchPaths(records, state);
    const verified = new Map();
    const accepted = [];
    await this.#rootCurrent();
    for (let start = 0; start < matches.length; start += LIMITS.readBatch) {
      const batch = matches.slice(start, start + LIMITS.readBatch);
      const current = await Promise.all(batch.map(({ record }) => this.#fileCurrent(record, verified)));
      for (let i = 0; i < batch.length; i += 1) {
        if (current[i]) accepted.push(batch[i]);
        else state.incomplete = true;
      }
    }
    const native = await this.#physical(accepted.map(({ record }) => record), this.#controller.signal);
    const published = accepted.filter((_, index) => native[index]);
    if (published.length !== accepted.length) state.incomplete = true;
    const hasMore = state.position < records.length || state.pending.length > 0;
    const nextCursor = hasMore ? randomUUID() : null;
    const result = this.#charge({
      ...(this.#pages?.mode==='full'?{readHint:'read with id only, then id + nextOffset as offset. Omit limit. Never repeat a page.'}:
        this.#pages?.mode==='key'&&this.#grant.documentCount?{readHint:'Use read with id only for an automatically selected key passage. For more context, search a specific term.'}:{}),
      items: published.map(({ record, matchLine }) => ({ ...resultItem(record), ...(matchLine ? { matchLine } : {}) })),
      truncated: hasMore || index.incomplete || state.incomplete,
      incomplete: index.incomplete || state.incomplete,
      candidates:records.length, visited:state.position, remainingWindows:state.pending.length, nextCursor,
    });
    for (const { record } of published) this.#published.set(record.id, record);
    if (nextCursor) this.#cursors.set(nextCursor, state);
    return result;
  }

  #searchPaths(records, state) {
    const matches = [];
    const eligible = pathMatches(state.term);
    while (state.position < records.length && matches.length < LIMITS.pageItems) {
      const record = records[state.position++];
      if (eligible(record)) matches.push({ record });
    }
    return matches;
  }

  #nextBatch(records, state, limit) {
    if (this.#grant.windows) {
      const fresh=state.position<records.length;
      const record=fresh?records[state.position]:state.pending[0]?.record;
      if (!record) return null;
      const offset=fresh?record.window.start:state.pending[0].offset;
      return {records:[record],offset,limit:Math.min(LIMITS.searchLines,record.window.end-offset+1),
        advance:fresh?1:0,indexes:[0]};
    }
    if (state.position < records.length) {
      return {
        offset: 1,
        advance: Math.min(limit, records.length - state.position),
        records: records.slice(state.position, state.position + limit),
      };
    }
    if (state.pending.length === 0) return null;
    const offset = state.pending[0].offset;
    const batch = [];
    const indexes = [];
    for (let i = 0; i < state.pending.length && batch.length < limit; i += 1) {
      if (state.pending[i].offset === offset) {
        batch.push(state.pending[i].record);
        indexes.push(i);
      }
    }
    return { offset, records: batch, indexes };
  }

  async #searchText(records, state) {
    const matches = [];
    const deadline = performance.now() + LIMITS.searchMs;
    let windows = 0;
    while (matches.length < LIMITS.pageItems && windows < LIMITS.searchWindows) {
      const allowance = Math.min(LIMITS.readBatch, LIMITS.searchWindows - windows, LIMITS.pageItems - matches.length);
      const batch = this.#nextBatch(records, state, allowance);
      if (!batch || performance.now() >= deadline) break;
      let pages;
      try {
        pages = await this.#readBatch(batch.records, batch.offset, batch.limit??LIMITS.searchLines, deadline);
      } catch (error) {
        if (error?.code === 'EVIDENCE_READ_TIMEOUT') break;
        throw error;
      }
      windows += batch.records.length;
      if (batch.advance) state.position += batch.advance;
      else for (const i of batch.indexes.reverse()) state.pending.splice(i, 1);
      for (let i = 0; i < batch.records.length; i += 1) {
        const record = batch.records[i];
        const page = pages[i];
        if (!page || page.outOfRange || page.denied) {
          state.incomplete = true;
          continue;
        }
        if (page.lineTruncated) state.incomplete = true;
        const line = page.lines.findIndex((value) => value.toLowerCase().includes(state.term));
        if (line >= 0) {
          matches.push({ record, matchLine: page.offset + line });
        } else {
          const next = page.offset + page.lines.length;
          if (record.window && next>record.window.end) continue;
          if (next <= page.totalLines) state.pending.push({ record, offset: next });
          else if (page.truncated) state.incomplete = true;
        }
      }
    }
    return matches;
  }

  async #physical(records, signal) {
    if (records.length === 0 || typeof this.#grant.verifyPaths !== 'function') return records.map(() => true);
    try {
      const valid = await this.#grant.verifyPaths(records.map(record => record.absolute), signal);
      this.#check();
      signal.throwIfAborted();
      if (Array.isArray(valid) && valid.length === records.length) return valid.map(value => value === true);
    } catch {
      this.#check();
      signal.throwIfAborted();
    }
    return records.map(() => false);
  }

  async #readBatch(records, offset, limit, deadline) {
    this.#check();
    if (this.#grant.windows && records.some(r=>!r.window || offset<r.window.start ||
        offset+limit-1>r.window.end)) throw failure('EVIDENCE_DENIED');
    const before = new Map();
    const current = await Promise.all(records.map((record) => this.#fileCurrent(record, before)));
    let selected = records.filter((_, index) => current[index]);
    if (selected.length === 0) return records.map(() => null);
    this.#check();
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) throw failure('EVIDENCE_READ_TIMEOUT');
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(failure('EVIDENCE_READ_TIMEOUT')), remainingMs);
    const signal = AbortSignal.any([this.#controller.signal, timeout.signal]);
    let windows;
    let stable;
    try {
      const native = await this.#physical(records, signal);
      for (let index = 0; index < current.length; index += 1) current[index] &&= native[index];
      selected = records.filter((_, index) => current[index]);
      if (selected.length === 0) return records.map(() => null);
      this.#check();
      signal.throwIfAborted();
      // For authorized unrestricted text, check overlapping context locally. Never widen a line grant.
      const overlap=this.#grant.rawAccess && !this.#grant.windows && !personal;
      const lead=overlap?Math.min(3,offset-1):0;
      const pending = Promise.resolve(this.#reader(selected.map((record) => record.absolute),
        {offset:offset-lead,limit:limit+lead+(overlap?3:0),signal}));
      this.#reads.add(pending);
      pending.then(pages=>{
        if (Array.isArray(pages) && pages.some(page=>page?.error===readerErrors.reap)) this.#reapFailed = true;
        this.#reads.delete(pending);
      },()=>this.#reads.delete(pending));
      windows = await waitAbortable(pending, signal);
      if (overlap && Array.isArray(windows)) windows=windows.map(page=>{
        if(page?.error)return page;
        if(!Array.isArray(page?.lines)||page.offset!==offset-lead||page.lines.length>limit+lead+3||
          page.lines.some(line=>typeof line!=='string')||hasCredential(page.lines.join('\n')))return null;
        const lines=page.lines.slice(lead,lead+limit);
        if(!lines.length && offset>page.totalLines && page.totalLines)return {error:readerErrors.range};
        return {...page,offset,lines,truncated:page.truncated||offset+lines.length-1<page.totalLines};
      });
      stable = await this.#physical(selected, signal);
    } catch {
      this.#check();
      timeout.signal.throwIfAborted();
      return records.map(() => null);
    } finally {
      clearTimeout(timer);
    }
    this.#check();
    signal.throwIfAborted();
    if (!Array.isArray(windows) || windows.length !== selected.length) return records.map(() => null);
    // A path-based reader cannot pin a file handle. Discard windows when a path or its identity
    // changes across the request, and recheck parent directories even if the file still exists.
    const after = new Map();
    const confirmed = await Promise.all(selected.map((record) => this.#fileCurrent(record, after)));
    this.#check();
    let returned = 0;
    return current.map((valid) => {
      if (!valid) return null;
      const index = returned++;
      return confirmed[index] && stable[index] ? checkedWindow(windows[index], offset, limit) : null;
    });
  }

  async #validateCurrent(record) {
    this.#check();
    if(!await this.#fileCurrent(record,new Map())||
        !(await this.#physical([record],this.#controller.signal))[0]||
        !await this.#fileCurrent(record,new Map()))throw failure('EVIDENCE_READ_UNAVAILABLE');
    this.#check();
  }

  // A local checked window may be longer than an ACP-visible page. Keep only
  // the unsent suffix for the immediate next offset. All identity and revocation
  // checks still apply. A new file, discontinuous read or round drops the suffix.
  async #documentPage(record,offset,limit,deadline){
    const tail=this.#tail;
    this.#dropTail();
    if(tail?.id!==record.id || tail.offset!==offset)
      return (await this.#readBatch([record],offset,limit,deadline))[0];
    await this.#validateCurrent(record);
    let lines=tail.lines.slice(0,limit);
    const totalLines=tail.totalLines;
    const next=offset+lines.length;
    if(lines.length<limit && next<=totalLines && tail.lines.length===lines.length &&
       Buffer.byteLength(lines.join('\r\n'))<4096){
      const extra=(await this.#readBatch([record],next,limit-lines.length,deadline))[0];
      if(!extra||extra.denied||extra.totalLines!==totalLines||extra.lineTruncated)
        throw failure('EVIDENCE_READ_UNAVAILABLE');
      lines=lines.concat(extra.lines);
    }
    return {lines,totalLines,offset,lineTruncated:false,truncated:offset+lines.length-1<totalLines};
  }

  // For a named document only, find a useful first extract without sending the scan
  // to the model. Reuse the verified page in this call. No body survives the request.
  async #focus(record,limit,deadline){
    const terms=this.#pages.terms;
    let start=1, score=-1, selected;
    for(let batch=0;batch<2;batch++){
      const [page]=await this.#readBatch([record],start,LIMITS.readLines,deadline);
      if(!page||page.denied||page.outOfRange||!page.lines.length){
        if(!selected)return page;
        break;
      }
      const point=focalPoint(page.lines,terms);
      if(point.score>score){
        let pos=Math.min(Math.max(0,point.best-Math.floor(limit/2)),Math.max(0,page.lines.length-limit));
        // Keep the strongest match inside the visible page even for long lines.
        while(pos<point.best&&Buffer.byteLength(JSON.stringify(page.lines.slice(pos,point.best+1)))>3800)pos++;
        const lines=page.lines.slice(pos,pos+limit);
        const offset=start+pos;
        selected={...page,offset,lines,truncated:offset+lines.length-1<page.totalLines};
        score=point.score;
      }
      start+=page.lines.length;
      if(start>page.totalLines||score>=5||performance.now()+100>=deadline)break;
    }
    if(selected)await this.#validateCurrent(record);
    return selected;
  }

  async #read({ id, offset, limit = LIMITS.readLines }) {
    this.#check();
    const record = typeof id === 'string' ? this.#published.get(id) : undefined;
    if (!record) throw failure('EVIDENCE_UNKNOWN_ID');
    const pages=this.#pages;
    const autoFocus=offset===undefined && pages?.mode==='key' && this.#grant.documentCount>0 &&
      !record.window && !pages.seen(id) && pages.terms.length>0;
    if (offset===undefined) offset=record.window?.start??1;
    if (record.window) {
      if(offset<record.window.start || offset>record.window.end) throw failure('EVIDENCE_DENIED');
      limit=Math.min(limit,record.window.end-offset+1);
    }
    if (!integer(offset) || !integer(limit)) throw failure('EVIDENCE_RANGE');
    limit=Math.min(limit,LIMITS.readLines);
    if(!Number.isSafeInteger(offset+limit-1))throw failure('EVIDENCE_RANGE');
    if(pages){
      const gap=pages.skip(id,offset,limit,record.window?.start);
      if(gap.alreadyRead){
        await this.#validateCurrent(record);
        // A line-bound grant must never disclose the parent file length.
        if(record.window)delete gap.totalLines;
        return this.#charge({...gap,nextAction:gap.nextOffset===null?
          'All authorized lines already provided. Use prior pages to answer now.':
          'Do not repeat. Continue at nextOffset or answer with the evidence already provided.'});
      }
      offset=gap.offset;
      limit=Math.min(gap.limit,pages.remainingLines,pages.mode==='key'?KEY_PAGE:LIMITS.readLines);
      if(!limit||pages.remainingBytes<=0)throw failure('EVIDENCE_BUDGET_EXCEEDED');
    }
    const deadline=performance.now()+LIMITS.searchMs;
    const buffered=pages?.mode==='full'&&!record.window;
    const page=buffered?await this.#documentPage(record,offset,limit,deadline):
      autoFocus?await this.#focus(record,limit,deadline):
      (await this.#readBatch([record],offset,limit,deadline))[0];
    if(autoFocus&&page?.offset)offset=page.offset;
    this.#check();
    if (!page) throw failure('EVIDENCE_READ_UNAVAILABLE');
    if (page.denied) throw failure('EVIDENCE_DENIED');
    if (page.totalLines === 0) throw failure('EVIDENCE_EMPTY');
    if (page.outOfRange || offset > page.totalLines) throw failure('EVIDENCE_RANGE');

    const output = [];
    let bodyBytes=0;
    let wireBytes = Buffer.byteLength(JSON.stringify(resultItem(record)), 'utf8') + 512;
    for (const line of page.lines) {
      wireBytes += Buffer.byteLength(JSON.stringify(line), 'utf8') + 2;
      const size=Buffer.byteLength(line,'utf8')+2;
      if (wireBytes > LIMITS.readBytes || (pages&&bodyBytes+size>pages.remainingBytes))break;
      // Larger responses may be spooled by the CLI, hiding lines from its model.
      if(pages && (bodyBytes+size>4096 || wireBytes>5120))break;
      bodyBytes+=size;
      output.push(line);
    }
    if(output.length===0)throw failure(pages?.mode==='key'&&pages.remainingBytes<4096?'EVIDENCE_BUDGET_EXCEEDED':'EVIDENCE_PAGE_LIMIT');
    const text = output.join('\r\n') + '\r\n';
    const endLine = offset + output.length - 1;
    const receipt = {
      ...resultItem(record), receiptId: randomUUID(), startLine: offset, endLine,
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      ...(page.lineTruncated ? { lineTruncated: true } : {}),
    };
    const plan=pages?.prepare(id,offset,endLine,Math.min(page.totalLines,record.window?.end??Infinity));
    const nextOffset=plan ? (pages.remainingLines===output.length||pages.remainingBytes===bodyBytes?null:plan.nextOffset) :
      endLine < Math.min(page.totalLines,record.window?.end??Infinity) ? endLine + 1 : null;
    // Keep navigation before the potentially long text, including in compact tool previews.
    const result = this.#charge({
      ...(pages?{nextOffset,
        nextAction:pages.mode==='full'?(nextOffset===null?
          'Last page. Answer now if all documents are finished. Append AGY_PAGES= with every visible pageEnd, comma separated.':
          'Remember pageEnd. Use the same id and offset=nextOffset. Omit limit.'):
          'Use this excerpt if sufficient. Only search for specific missing evidence.'}:{}),
      ...receipt, offset, text, bytes: Buffer.byteLength(text, 'utf8'), totalLines: record.window?undefined:page.totalLines,
      truncated: endLine < page.totalLines || page.truncated, lineTruncated:page.lineTruncated,
      ...(pages?.mode==='key'?{excerpt:true,remainingLines:pages.remainingLines-output.length,
        remainingBytes:pages.remainingBytes-bodyBytes}:{}),
      ...(!pages?{nextOffset}:{}),
      ...(plan?.mark?{pageEnd:plan.mark}:{}),
    });
    if(buffered && !page.lineTruncated && output.length<page.lines.length && nextOffset===endLine+1){
      this.#tail={id,offset:nextOffset,totalLines:page.totalLines,lines:page.lines.slice(output.length)};
      this.#tailTimer=setTimeout(()=>this.#dropTail(),20000);
      this.#tailTimer.unref();
    }
    if(plan)pages.commit(id,plan,receipt,bodyBytes);
    this.#receipts.push(receipt);
    return result;
  }
}
