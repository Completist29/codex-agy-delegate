import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createPersonalStore, isPersonalWorkspaceRef } from '../plugins/agy-delegate/server/personal-access.mjs';

const terminal = { input: { isTTY: true }, output: { isTTY: true }, confirm: async () => true };
const choice = { model: 'fixture-model', effort: 'medium' };
const capabilities = { rules: true, images: true, developer: true };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64');

test('Windows personal tasks bind local confirmation, task scope, and file windows',
  { skip: process.platform !== 'win32', timeout: 120_000 }, async t => {
    const parent = realpathSync.native(tmpdir());
    const scratch = mkdtempSync(path.join(parent, 'agy-personal-access-'));
    t.after(() => {
      assert.equal(path.dirname(realpathSync.native(scratch)), parent);
      rmSync(scratch, { recursive: true });
    });
    const settings = path.join(scratch, 'local-settings');
    const project = path.join(scratch, 'project');
    const code = path.join(project, 'src');
    const moduleRoot = path.join(code, 'module');
    const other = path.join(project, 'other');
    for (const directory of [settings, project, code, moduleRoot, other]) mkdirSync(directory);
    const file = path.join(moduleRoot, 'case.txt');
    writeFileSync(file, 'before\r\nallowed one\r\nallowed two\r\nafter\r\n');
    writeFileSync(path.join(moduleRoot, 'source.mjs'), 'export const tested = true;\n');
    writeFileSync(path.join(other, 'outside.txt'), 'outside a narrowed task\n');
    writeFileSync(path.join(code, 'picture.png'), png);
    let instant = Date.now();
    const store = createPersonalStore({ directory: settings, now: () => instant, choiceFor: () => choice, capabilities });
    await assert.rejects(store.register(project, {}), { code: 'TRUSTED_TERMINAL_REQUIRED' });
    await assert.rejects(store.register(project, { ...terminal, confirm: async () => false }), { code: 'APPROVAL_DECLINED' });
    const { workspaceRef } = await store.register(project, terminal);
    assert.equal(isPersonalWorkspaceRef(workspaceRef), true);
    assert.equal(isPersonalWorkspaceRef(project), false);
    const baseStore = createPersonalStore({ directory: settings, capabilities: {} });
    await assert.rejects(baseStore.trust({ workspaceRef, role: 'explorer' }, terminal), { code: 'FEATURE_DISABLED' });
    await assert.rejects(baseStore.approveImage({ workspaceRef }, terminal), { code: 'FEATURE_DISABLED' });
    await assert.rejects(baseStore.issue({ workspaceRef, role: 'developer', requestId: 'no-preview' }, terminal),
      { code: 'FEATURE_DISABLED' });

    const first = await store.issue({ workspaceRef, requestId: 'test-fixer', role: 'fixer', root: 'src',
      extensions: ['.txt'], writeSet: ['module/case.txt'], windows: [{ path: 'module/case.txt', start: 2, end: 3 }] }, terminal);
    const fixerArgs = { workspaceRef, requestId: first.requestId, role: 'fixer', purpose: 'execute', scopeRef: first.scopeRef,
      writeSet: ['module/case.txt'] };
    assert.throws(() => store.acquire({ ...fixerArgs, root: other }, choice), { code: 'SCOPE_DENIED' });
    assert.throws(() => store.acquire({ ...fixerArgs, role: 'tester' }, choice), { code: 'GRANT_PURPOSE_MISMATCH' });
    assert.throws(() => store.acquire(fixerArgs, { ...choice, effort: 'high' }), { code: 'GRANT_MODEL_MISMATCH' });
    const fixer = store.acquire(fixerArgs, choice);
    assert.equal(fixer.rawAccess, true);
    assert.equal(fixer.allowsEntry('module', 'directory'), true);
    assert.equal(fixer.allowsEntry('other', 'directory'), false);
    await assert.rejects(fixer.readPersonal([file], { offset: 2, limit: 2 }), { code: 'PATH_DENIED' });
    fixer.claim('personal-test-claim');
    t.after(() => fixer.drainPaths());
    const [lines] = await fixer.readPersonal([file], { offset: 2, limit: 2 });
    assert.deepEqual(lines.lines, ['allowed one', 'allowed two']);
    await assert.rejects(fixer.readPersonal([file], { offset: 1, limit: 2 }), { code: 'PATH_DENIED' });
    await assert.rejects(fixer.readPersonal([path.join(other, 'outside.txt')], { offset: 2, limit: 2 }), { code: 'PATH_DENIED' });
    assert.throws(() => store.acquire(fixerArgs, choice), { code: 'SCOPE_ALREADY_USED' });
    writeFileSync(file, 'revised\r\n');
    assert.throws(() => fixer.check(), { code: 'AUTH_REVOKED' });

    const configuredStore = createPersonalStore({ directory: settings, now: () => instant, capabilities });
    const advisor = await configuredStore.issue({ workspaceRef, requestId: 'test-advisor', role: 'advisor', root: 'src',
      extensions: ['.txt'], minutes: 1 }, terminal);
    const advisorArgs = { workspaceRef, requestId: advisor.requestId, purpose: 'consult', scopeRef: advisor.scopeRef };
    assert.throws(() => configuredStore.acquire({ ...advisorArgs, attachmentRefs: ['image-' + '1'.repeat(32)] }),
      { code: 'ATTACHMENT_NOT_AUTHORIZED' });
    await assert.rejects(store.approveImage({ workspaceRef, scopeRef: advisor.scopeRef, path: 'picture.png' },
      { input: { isTTY: false }, output: terminal.output }), { code: 'TRUSTED_TERMINAL_REQUIRED' });
    const image = await store.approveImage({ workspaceRef, scopeRef: advisor.scopeRef, path: 'picture.png' }, terminal);
    const imageGrant = configuredStore.acquire({ ...advisorArgs, attachmentRefs: [image.attachmentRef] });
    assert.equal(imageGrant.resolveAttachment(image.attachmentRef).manualReview, true);
    instant += 60_000;
    assert.throws(() => imageGrant.check(), { code: 'AUTH_EXPIRED' });

    const developerRule = { workspaceRef, role: 'developer', root: 'src', extensions: ['.mjs', '.txt'], modules: ['src/module'] };
    await assert.rejects(store.trust({ ...developerRule, modules: ['src/config'] }, terminal), { code: 'INVALID_ARGUMENTS' });
    await assert.rejects(configuredStore.trust(developerRule, terminal), { code: 'DEVELOPER_DISABLED' });
    const rule = await store.trust(developerRule, terminal);
    await assert.rejects(store.issue({ workspaceRef, role: 'developer', ruleRef: rule.ruleRef, requestId: 'wrong-module',
      module: 'other', writeSet: ['outside.txt'] }, terminal), { code: 'SCOPE_DENIED' });
    await assert.rejects(store.issue({ workspaceRef, role: 'developer', ruleRef: rule.ruleRef, requestId: 'wrong-file-type',
      module: 'src/module', writeSet: ['module/case.txt'] }, terminal), { code: 'INVALID_ARGUMENTS' });
    const development = await store.issue({ workspaceRef, requestId: 'test-development', role: 'developer',
      ruleRef: rule.ruleRef, module: 'src/module', writeSet: ['module/source.mjs', 'module/created.mjs'],
      createSet: ['module/created.mjs'] }, terminal);
    assert.throws(() => store.authorizeWorkflow(development, { input: {}, output: {} }), { code: 'TRUSTED_TERMINAL_REQUIRED' });
    const developer = store.authorizeWorkflow(development, terminal);
    assert.equal(developer.moduleRoot, moduleRoot);
    assert.deepEqual(developer.createSet, ['module/created.mjs']);
    assert.equal(developer.allowsPath('module/other.mjs'), false);
    assert.equal(developer.allowsPath('module/created.mjs'), true);
    await store.revoke(workspaceRef, rule.ruleRef, terminal);
    assert.throws(() => developer.check(), { code: 'AUTH_REVOKED' });
  });
