import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { readPersonal } from '../plugins/agy-delegate/server/personal-reader.mjs';

test('personal reader cross-checks Windows files and rejects aliases and non-text',
  { skip: process.platform !== 'win32' }, async t => {
    const parent = realpathSync.native(tmpdir());
    const root = mkdtempSync(path.join(parent, 'agy-personal-reader-'));
    t.after(() => {
      assert.equal(path.dirname(realpathSync.native(root)), parent);
      rmSync(root, { recursive: true });
    });

    const plain = path.join(root, 'ordinary.txt');
    const wide = path.join(root, 'wide.txt');
    const unknown = path.join(root, 'unknown.txt');
    const binary = path.join(root, 'binary.txt');
    const privateName = path.join(root, 'private-key.txt');
    const privateText = path.join(root, 'example.txt');
    const hard = path.join(root, 'linked.txt');
    const original = path.join(root, 'original.txt');
    const target = path.join(root, 'target');
    const junction = path.join(root, 'redirect');
    writeFileSync(plain, 'one\r\n例二\r\nthree\r\n');
    writeFileSync(wide, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('wide\r\ntext', 'utf16le')]));
    writeFileSync(unknown, Buffer.from([0xff, 0xff, 0x81, 0x60]));
    writeFileSync(binary, Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(privateName, 'synthetic named credential');
    writeFileSync(privateText, 'visible introduction\npassword = "synthetic-value-123456"\n');
    writeFileSync(original, 'original\n');
    linkSync(original, hard);
    mkdirSync(target);
    writeFileSync(path.join(target, 'child.txt'), 'ordinary child\n');
    symlinkSync(target, junction, 'junction');

    const pages = await readPersonal([plain, wide, unknown, binary, privateName, privateText, original, hard,
      path.join(junction, 'child.txt'), plain + ':stream'], { offset: 1, limit: 1 });
    assert.deepEqual(pages.slice(0, 2), [
      { offset: 1, lines: ['one'], totalLines: 3, lineTruncated: false, truncated: true },
      { offset: 1, lines: ['wide'], totalLines: 2, lineTruncated: false, truncated: true },
    ]);
    assert.deepEqual(pages.slice(2), Array(8).fill({ error: 'PATH_DENIED' }));
    assert.deepEqual(await readPersonal([plain], { offset: 4, limit: 1 }), [{ error: 'OFFSET_OUT_OF_RANGE' }]);

    const differentView = { query: async () => ['0'.repeat(64)] };
    assert.deepEqual(await readPersonal([plain], { offset: 1, limit: 1, probe: differentView }), [{ error: 'PATH_DENIED' }]);
    const aborted = AbortSignal.abort(new Error('synthetic cancellation'));
    await assert.rejects(readPersonal([plain], { signal: aborted }), /synthetic cancellation/u);
  });
