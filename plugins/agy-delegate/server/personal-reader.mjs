import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { hasCredential } from './credentials.mjs';
import { createPersonalProbe, fileMeta, fileVersion, localPath, safeRelative } from './personal-paths.mjs';

export const personalTextTypes = Object.freeze(('.c .h .cpp .hpp .cc .hh .cxx .hxx .inc .inl .ipp .rc .idl ' +
  '.cs .xaml .qml .ui .js .cjs .mjs .ts .jsx .tsx .vue .css .scss .html .htm .md .rst .txt ' +
  '.py .go .rs .java .kt .swift .rb .php .sql .xml .json .toml .yaml .yml .ps1 ' +
  '.sln .vcxproj .props .targets').split(' '));
const textTypes = new Set(personalTextTypes);
const maxFileBytes = 2 * 1024 * 1024;
const maxLineLength = 4096;
const maxPageBytes = 32 * 1024;

function checkedText(bytes) {
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  if ((utf16le || utf16be) && bytes[2] === 0 && bytes[3] === 0) return undefined;
  const encoding = utf16le ? 'utf-16le' : utf16be ? 'utf-16be' : 'utf-8';
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text) || /^[^\r\n]{65537}/mu.test(text) ||
      /-----BEGIN CERTIFICATE-----/u.test(text) || hasCredential(text)) return undefined;
  return text;
}

async function nodeView(filename, signal) {
  let file;
  try {
    signal?.throwIfAborted();
    const before = fileMeta(filename);
    if (before.size > BigInt(maxFileBytes)) return undefined;
    const key = fileVersion(before);
    file = await open(filename, 'r');
    if (fileVersion(await file.stat({ bigint: true })) !== key) return undefined;
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let received = 0;
    while (received < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, received, bytes.length - received, received);
      if (!bytesRead) break;
      received += bytesRead;
    }
    if (received !== Number(before.size) || fileVersion(await file.stat({ bigint: true })) !== key ||
        fileVersion(fileMeta(filename)) !== key) return undefined;
    return bytes.subarray(0, received);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    await file?.close();
  }
}

function windowFor(text, offset, limit) {
  const source = text === '' ? [] : text.split(/\r\n|\n|\r/u);
  if (source.at(-1) === '') source.pop();
  if (offset > source.length) return { error: 'OFFSET_OUT_OF_RANGE' };
  const lines = [];
  let pageBytes = 0;
  let lineTruncated = false;
  for (const original of source.slice(offset - 1, offset - 1 + limit)) {
    const textLine = original.slice(0, maxLineLength).replace(/[\uD800-\uDBFF]$/u, '');
    const nextBytes = Buffer.byteLength(textLine) + 2;
    if (pageBytes + nextBytes > maxPageBytes) break;
    pageBytes += nextBytes;
    lineTruncated ||= textLine.length !== original.length;
    lines.push(textLine);
  }
  return { offset, lines, totalLines: source.length, lineTruncated,
    truncated: offset - 1 + lines.length < source.length };
}

// Host-only entry. Model-facing services use the grant-bound reader from personal-access.mjs.
export async function readPersonal(files, { offset = 1, limit = 200, signal, probe } = {}) {
  if (!Array.isArray(files) || files.length > 16 || !Number.isSafeInteger(offset) || offset < 1 ||
      !Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('INVALID_READ_WINDOW');
  if (!files.length) return [];
  signal?.throwIfAborted();
  const ownedProbe = !probe;
  probe ??= createPersonalProbe();
  const good = files.map(filename => localPath(filename) && safeRelative(filename.slice(3).replaceAll('\\', '/')) &&
    textTypes.has(path.extname(filename).toLowerCase()));
  const items = files.flatMap((filename, index) => good[index] ? [{ path: filename, kind: 'digest' }] : []);
  let result;
  try {
    if (items.length) {
      // Compare the bytes seen by the pinned Windows handle and the ordinary Node file handle.
      const digests = await probe.query(items, signal);
      let next = 0;
      result = await Promise.all(files.map(async (filename, index) => {
        if (!good[index]) return { error: 'PATH_DENIED' };
        const expected = digests[next++];
        if (!/^[a-f0-9]{64}$/u.test(expected)) return { error: 'PATH_DENIED' };
        const view = await nodeView(filename, signal);
        if (!view || createHash('sha256').update(view).digest('hex') !== expected) return { error: 'PATH_DENIED' };
        try {
          const text = checkedText(view);
          return text === undefined ? { error: 'PATH_DENIED' } : windowFor(text, offset, limit);
        } catch { return { error: 'PATH_DENIED' }; }
      }));
    } else result = files.map(() => ({ error: 'PATH_DENIED' }));
  } catch (error) {
    if (error?.code !== 'REAP_UNCONFIRMED') signal?.throwIfAborted();
    result = files.map(() => ({ error: error?.code === 'REAP_UNCONFIRMED' ? error.code : 'PATH_DENIED' }));
  } finally {
    if (ownedProbe && !await probe.drain()) result = files.map(() => ({ error: 'REAP_UNCONFIRMED' }));
  }
  return result;
}
