import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { editionVersion, features } from './edition.mjs';
import { preferences, readPreferences, roleChoice } from './settings.mjs';
import { personalTextTypes, readPersonal } from './personal-reader.mjs';
import { createPersonalProbe, directoryVersion, fileMeta, fileVersion, localPath, nativeCheck,
  personalFailure, relativeTo, safeRelative } from './personal-paths.mjs';

export const personalStateDirectory = path.dirname(preferences);
export const isPersonalWorkspaceRef = value => typeof value === 'string' && /^ws-[0-9a-f]{32}$/u.test(value);
const taskRef = /^task-[0-9a-f]{32}$/u;
const ruleRef = /^rule-[0-9a-f]{32}$/u;
const imageRef = /^image-[0-9a-f]{32}$/u;
const requestId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u;
const roles = new Set(['advisor', 'explorer', 'tester', 'librarian', 'fixer', 'developer']);
const extensionSet = new Set(personalTextTypes);
const imageTypes = new Set(['.png', '.jpg', '.jpeg']);
const blockedWriteDirectory = /^(?:includes?|public|exports?|interfaces?|sdk|api|3rd(?:party)?|third[-_]?party|vendors?|node_modules|agents|build|dist|bin|obj|x64|win64-release|(?:(?:release|debug)(?:[_-].*)?)|credentials?|secrets?|devices?|hardware|drivers?|motion|calibration|controllers?|config|generated)$/iu;
const blockedWriteName = /(?:^|[._ -])(?:credentials?|secrets?|private[-_ ]?keys?|passwords?|tokens?|licen[cs]e|config|settings|calibration|devices?|hardware|drivers?|motion|controllers?|exports?|public)(?:[._ -]|$)|(?:Device|Hardware|Motion|Controller|Calibration|Credential|Secret|Password|PrivateKey)|^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._ -]|$)|^CMakeLists\.txt$/iu;
const writeTypes = new Set('.c .cc .cpp .cxx .h .hh .hpp .hxx .inl .inc .ipp .cs .ts .js .mjs .cjs .tsx .jsx .go .rs .java .py'.split(' '));
const minute = 60_000;
const day = 24 * 60 * minute;
const recordLimit = 64 * 1024;
const editionCapabilities = Object.freeze({ rules: !editionVersion.startsWith('0.1.'),
  images: features.images, developer: features.developer });

const id = prefix => prefix + randomBytes(16).toString('hex');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const extension = name => path.extname(name).toLowerCase();
const fail = code => { throw personalFailure(code); };
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function knownFields(object, fields) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(key => !fields.includes(key))) fail('INVALID_ARGUMENTS');
}

function list(values, max, predicate, min = 0) {
  if (!Array.isArray(values) || values.length < min || values.length > max ||
      !values.every(predicate) || new Set(values.map(String).map(value => value.toLowerCase())).size !== values.length) {
    fail('INVALID_ARGUMENTS');
  }
  return [...values];
}

function absoluteWithin(root, relative) {
  return relative === '.' ? root : path.join(root, ...relative.split('/'));
}

function relativeWithin(base, subdir) {
  return base === '.' || subdir === base || subdir.startsWith(base + '/');
}

function privateTree(name) {
  return name.split('/').every(part => !blockedWriteDirectory.test(part) && !blockedWriteName.test(part));
}

function absoluteRelated(a, b) {
  const relative = path.relative(a, b);
  const other = path.relative(b, a);
  return !relative || [relative, other].some(value => !path.isAbsolute(value) && value !== '..' && !value.startsWith('..' + path.sep));
}

function ordinaryWorkspace(root, directory) {
  const broad = [homedir(), tmpdir(), process.env.SystemRoot, process.env.ProgramFiles, process.env.ProgramData].filter(Boolean);
  if (!localPath(root) || root.length === 3 || !safeRelative(root.slice(3).replaceAll('\\', '/')) ||
      absoluteRelated(root, directory) || broad.some(base => {
        const relative = path.relative(root, base);
        return !relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
      }) || [process.env.SystemRoot, process.env.ProgramFiles, process.env.ProgramData].filter(Boolean)
        .some(base => absoluteRelated(base, root))) fail('PATH_DENIED');
  return directoryVersion(fileMeta(root, true));
}

function missing(filename) {
  try { lstatSync(filename); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

function loadRecord(filename) {
  const before = fileMeta(filename);
  if (before.size < 2n || before.size > BigInt(recordLimit)) fail();
  const bytes = readFileSync(filename);
  const key = fileVersion(before);
  if (BigInt(bytes.length) !== before.size || fileVersion(fileMeta(filename)) !== key) fail();
  return { key: key + ':' + hash(bytes), data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
}

function assertNative(items) {
  if (items.length && !nativeCheck(items).every(value => value === 'ok')) fail('PATH_DENIED');
}

function ensureDirectory(directory) {
  if (missing(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) fail('PATH_DENIED');
    ensureDirectory(parent);
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  fileMeta(directory, true);
  assertNative([{ path: directory, kind: 'directory' }]);
}

function storeRecord(filename, data) {
  const directory = path.dirname(filename);
  const before = directoryVersion(fileMeta(directory, true));
  const bytes = Buffer.from(JSON.stringify(data));
  if (bytes.length > recordLimit) fail('INVALID_ARGUMENTS');
  writeFileSync(filename, bytes, { flag: 'wx', mode: 0o600, flush: true });
  const stored = loadRecord(filename);
  if (!stored.key.endsWith(':' + hash(bytes)) || directoryVersion(fileMeta(directory, true)) !== before) fail('AUTH_REVOKED');
  return stored.key;
}

function requireTty(input, output) {
  if (input?.isTTY !== true || output?.isTTY !== true) fail('TRUSTED_TERMINAL_REQUIRED');
}

async function approve(terminal, phrase, details) {
  requireTty(terminal?.input, terminal?.output);
  if (typeof terminal.confirm !== 'function' || await terminal.confirm(phrase, details) !== true) fail('APPROVAL_DECLINED');
}

function purposeFor(role) {
  return role === 'advisor' ? 'consult' : 'execute';
}

// Role grants cover the supported Gemini family. Exact model and effort are pinned by each task.
function ruleBinding(role,choice) {
  if(role==='developer'||!choice.model.startsWith('gemini-'))return {choice};
  return {provider:'google-antigravity',family:'gemini'};
}
function modelPermitted(rule,choice) {
  if(rule.choice)return same(rule.choice,choice);
  return rule.provider==='google-antigravity'&&rule.family==='gemini'&&rule.role!=='developer'&&
    typeof choice?.model==='string'&&choice.model.startsWith('gemini-');
}
function normalizedChoice(choice) {
  if (typeof choice?.model !== 'string' || !choice.model || typeof choice.effort !== 'string' || !choice.effort) fail();
  return { model: choice.model, effort: choice.effort };
}

function expiry(amount, max, issuedAt, units) {
  if (!Number.isInteger(amount) || amount < 1 || amount > max) fail('INVALID_ARGUMENTS');
  return issuedAt + amount * units;
}

function validateExpiry(data, now, cap) {
  if (!Number.isSafeInteger(data.issuedAt) || !Number.isSafeInteger(data.expiresAt) || data.issuedAt > now ||
      data.expiresAt <= data.issuedAt || data.expiresAt - data.issuedAt > cap) fail();
  if (data.expiresAt <= now) fail('AUTH_EXPIRED');
}

function deniedBy(excludes, name) {
  const lower = name.toLowerCase();
  return excludes.some(entry => {
    const pattern = entry.toLowerCase();
    return pattern.includes('/') ? relativeWithin(pattern, lower) : lower.split('/').includes(pattern);
  });
}

function limitedWindows(value, allowsEntry, required) {
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length > 12 || !value.length) fail('INVALID_ARGUMENTS');
  const result = [];
  for (const item of value) {
    knownFields(item, ['path', 'start', 'end']);
    if (!allowsEntry(item.path, 'file') || !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) ||
        item.start < 1 || item.end < item.start || item.end - item.start >= 500 || result.some(previous =>
          previous.path.toLowerCase() === item.path.toLowerCase() &&
          (previous.path !== item.path || (item.start <= previous.end && item.end >= previous.start)))) fail('INVALID_ARGUMENTS');
    result.push({ path: item.path, start: item.start, end: item.end });
  }
  return result;
}

function scopeFor(project, spec, rule) {
  const { role, module } = spec;
  const rootRef = spec.root ?? rule?.root ?? '.';
  const extensions = list(spec.extensions ?? rule?.extensions ?? personalTextTypes, 64, value => extensionSet.has(value), 1);
  const exclude = list(spec.exclude ?? [], 32, safeRelative);
  const excludes = [...new Set([...(rule?.exclude ?? []), ...exclude])];
  if ((rootRef !== '.' && !safeRelative(rootRef)) || deniedBy(excludes, rootRef) ||
      (rule && (!relativeWithin(rule.root, rootRef) || extensions.some(value => !rule.extensions.includes(value))))) fail();

  const root = absoluteWithin(project.root, rootRef);
  const projectRelative = name => rootRef === '.' ? name : rootRef + '/' + name;
  const allowsName = name => safeRelative(name) && !deniedBy(excludes, projectRelative(name));
  const allowsEntry = (name, kind) => allowsName(name) && (kind === 'directory' ||
    (kind === 'file' && extensions.includes(extension(name))));

  let writeSet, createSet, moduleRoot;
  if (role === 'developer') {
    if (!rule || !safeRelative(module) || !relativeWithin(rootRef, module) || !rule.modules.includes(module) ||
        deniedBy(excludes, module) || !privateTree(module)) fail();
    moduleRoot = absoluteWithin(project.root, module);
    const validWrite = name => allowsEntry(name, 'file') && relativeWithin(module, projectRelative(name)) &&
      projectRelative(name) !== module && privateTree(path.posix.dirname(projectRelative(name))) &&
      !blockedWriteName.test(path.posix.basename(name)) && writeTypes.has(extension(name));
    writeSet = list(spec.writeSet, 64, validWrite, 1);
    createSet = list(spec.createSet ?? [], 32, name => writeSet.includes(name));
  } else if (role === 'fixer') {
    if (module !== undefined || spec.createSet !== undefined) fail('INVALID_ARGUMENTS');
    writeSet = list(spec.writeSet, 3, name => allowsEntry(name, 'file'), 1);
  } else if ([module, spec.writeSet, spec.createSet].some(value => value !== undefined)) fail('INVALID_ARGUMENTS');

  const windows = limitedWindows(spec.windows, allowsEntry, role === 'fixer' || (!rule && purposeFor(role) === 'execute'));
  if ((role === 'fixer' && writeSet.some(name => !windows.some(window => window.path === name))) ||
      (moduleRoot && windows)) fail('INVALID_ARGUMENTS');
  // Pin every selected file. A previous client must reject the scoped task
  // schema, so rolling back cannot accidentally grant access to its parent.
  if (spec.documents !== undefined && (role !== 'advisor' || windows !== undefined)) fail('INVALID_ARGUMENTS');
  const documents = spec.documents === undefined ? undefined :
    list(spec.documents, 16, name => allowsEntry(name, 'file'), 1);
  const windowPaths = documents ?? [...new Set((windows ?? []).map(window => window.path))];
  const files = Object.fromEntries(windowPaths.map(name => [name, fileVersion(fileMeta(absoluteWithin(root, name)))]));
  const scopeIdentity = {
    root: directoryVersion(fileMeta(root, true)),
    ...(moduleRoot ? { module: directoryVersion(fileMeta(moduleRoot, true)) } : {}), files,
  };

  return { root, rootRef, moduleRoot, allowsName, extensions, exclude, windows, documents, writeSet, createSet, scopeIdentity,
    allowsEntry(name, kind) {
      return allowsEntry(name, kind) && ((!windows && !documents) || windowPaths.some(file =>
        kind === 'directory' ? file.startsWith(name + '/') : file === name));
    },
    nativePaths: [{ path: root, kind: 'directory' }, ...(moduleRoot ? [{ path: moduleRoot, kind: 'directory' }] : []),
      ...windowPaths.map(name => ({ path: absoluteWithin(root, name), kind: 'file' }))],
  };
}

export function createPersonalStore({ directory = personalStateDirectory, now = Date.now, capabilities = editionCapabilities,
  choiceFor = role => {
    const profile = readPreferences(path.join(directory, 'preferences.json'));
    if (role === 'developer' && !profile.enabledRoles?.includes(role)) fail('DEVELOPER_DISABLED');
    return roleChoice(profile, role);
  } } = {}) {
  if (!localPath(directory) || directory.length === 3) fail();
  const base = path.join(directory, 'personal-workspaces');
  const location = ref => {
    if (!isPersonalWorkspaceRef(ref)) fail();
    return path.join(base, ref);
  };
  const file = (ref, name, suffix = '.json') => path.join(location(ref), name + suffix);
  const load = (ref, name) => loadRecord(file(ref, name));
  const hasMarker = (ref, name, suffix) => !missing(file(ref, name, suffix));
  const requireFeature = name => { if (capabilities[name] !== true) fail('FEATURE_DISABLED'); };
  const requireRole = role => { if (role === 'developer') requireFeature(role); };

  function loadProject(ref) {
    const found = load(ref, 'project');
    const data = found.data;
    if (data.schema !== 1 || data.workspaceRef !== ref || data.unprotected !== true || hasMarker(ref, 'project', '.revoked') ||
        ordinaryWorkspace(data.root, directory) !== data.identity) fail('AUTH_REVOKED');
    return found;
  }

  async function register(root, terminal) {
    requireTty(terminal?.input, terminal?.output);
    const identity = ordinaryWorkspace(root, directory);
    assertNative([{ path: root, kind: 'directory' }]);
    await approve(terminal, 'REGISTER UNPROTECTED', { root,
      confirmation: 'This is an ordinary unprotected local directory. I am authorized to share approved contents with Antigravity.' });
    if (ordinaryWorkspace(root, directory) !== identity) fail('AUTH_REVOKED');
    const workspaceRef = id('ws-');
    const target = location(workspaceRef);
    ensureDirectory(target);
    assertNative([{ path: target, kind: 'directory' }, { path: root, kind: 'directory' }]);
    storeRecord(file(workspaceRef, 'project'), { schema: 1, workspaceRef, root, identity, unprotected: true });
    return { workspaceRef };
  }

  function ruleScope(project, spec) {
    if (!roles.has(spec.role) || spec.role === 'fixer') fail('INVALID_ARGUMENTS');
    const root = spec.root ?? '.';
    const exclude = list(spec.exclude ?? [], 32, safeRelative);
    const extensions = list(spec.extensions ?? personalTextTypes, 64, value => extensionSet.has(value), 1);
    if ((root !== '.' && !safeRelative(root)) || deniedBy(exclude, root)) fail();
    const modules = spec.role === 'developer' ? list(spec.modules, 12, module => safeRelative(module) &&
      relativeWithin(root, module) && !deniedBy(exclude, module) && privateTree(module), 1) : [];
    if (spec.role !== 'developer' && spec.modules !== undefined && !same(spec.modules, [])) fail('INVALID_ARGUMENTS');
    const paths = [...new Set([root, ...modules])].map(value => absoluteWithin(project.root, value));
    const identities = paths.map(filename => directoryVersion(fileMeta(filename, true)));
    return { root, exclude, extensions, modules, identities, paths };
  }

  function loadRule(workspaceRef, ref, project) {
    requireFeature('rules');
    if (!matches(ruleRef, ref)) fail();
    const found = load(workspaceRef, ref);
    const data = found.data;
    requireRole(data.role);
    if (data.schema !== 1 || data.workspaceRef !== workspaceRef || data.ruleRef !== ref || data.projectKey !== project.key ||
        hasMarker(workspaceRef, ref, '.revoked')) fail('AUTH_REVOKED');
    validateExpiry(data, now(), 90 * day);
    const rule = ruleScope(project.data, data);
    if (!same(rule.identities, data.identities)) fail('AUTH_REVOKED');
    return { ...found, rule };
  }

  async function trust(spec, terminal) {
    requireTty(terminal?.input, terminal?.output);
    requireFeature('rules');
    knownFields(spec, ['workspaceRef', 'role', 'root', 'extensions', 'exclude', 'modules', 'days']);
    requireRole(spec.role);
    const project = loadProject(spec.workspaceRef);
    const rule = ruleScope(project.data, spec);
    const nativePaths = rule.paths.map(filename => ({ path: filename, kind: 'directory' }));
    assertNative(nativePaths);
    const issuedAt = now();
    const expiresAt = expiry(spec.days ?? 30, 90, issuedAt, day);
    const choice = normalizedChoice(choiceFor(spec.role));
    await approve(terminal, 'TRUST ROLE', { ...spec, root: absoluteWithin(project.data.root, rule.root),
      modules: rule.modules, extensions: rule.extensions, exclude: rule.exclude, ...ruleBinding(spec.role,choice), expiresAt });
    if (loadProject(spec.workspaceRef).key !== project.key || !same(ruleScope(project.data, spec).identities, rule.identities) ||
        !same(normalizedChoice(choiceFor(spec.role)), choice)) fail('AUTH_REVOKED');
    assertNative([...nativePaths, { path: location(spec.workspaceRef), kind: 'directory' }]);
    const reference = id('rule-');
    storeRecord(file(spec.workspaceRef, reference), { schema: 1, projectKey: project.key, role: spec.role, ...ruleBinding(spec.role,choice),
      workspaceRef: spec.workspaceRef, ruleRef: reference, root: rule.root, extensions: rule.extensions,
      exclude: rule.exclude, modules: rule.modules, identities: rule.identities, issuedAt, expiresAt });
    return { workspaceRef: spec.workspaceRef, ruleRef: reference, expiresAt };
  }

  async function issue(spec, terminal) {
    requireTty(terminal?.input, terminal?.output);
    knownFields(spec, ['workspaceRef', 'requestId', 'role', 'ruleRef', 'root', 'extensions', 'exclude', 'module',
      'windows', 'documents', 'writeSet', 'createSet', 'minutes']);
    if (!roles.has(spec.role) || !matches(requestId, spec.requestId) || (spec.role === 'fixer' && spec.ruleRef !== undefined)) fail();
    requireRole(spec.role);
    const project = loadProject(spec.workspaceRef);
    const rule = spec.ruleRef === undefined ? undefined : loadRule(spec.workspaceRef, spec.ruleRef, project);
    const choice = normalizedChoice(choiceFor(spec.role));
    if (rule && (rule.data.role !== spec.role || !modelPermitted(rule.data, choice))) fail('GRANT_MODEL_MISMATCH');
    const scope = scopeFor(project.data, spec, rule?.rule);
    assertNative(scope.nativePaths);
    const issuedAt = now();
    const expiresAt = Math.min(expiry(spec.minutes ?? 30, 60, issuedAt, minute), rule?.data.expiresAt ?? Infinity);
    const purpose = purposeFor(spec.role);
    await approve(terminal, 'ISSUE TASK', { ...spec, root: scope.root, module: scope.moduleRoot, extensions: scope.extensions,
      exclude: [...(rule?.rule.exclude ?? []), ...scope.exclude], purpose, choice, expiresAt });
    if (now() >= expiresAt || loadProject(spec.workspaceRef).key !== project.key ||
        (rule && loadRule(spec.workspaceRef, spec.ruleRef, project).key !== rule.key) ||
        !same(scopeFor(project.data, spec, rule?.rule).scopeIdentity, scope.scopeIdentity) ||
        !same(normalizedChoice(choiceFor(spec.role)), choice)) fail('AUTH_REVOKED');
    assertNative([...scope.nativePaths, { path: location(spec.workspaceRef), kind: 'directory' }]);
    const scopeRef = id('task-');
    storeRecord(file(spec.workspaceRef, scopeRef), { schema: scope.documents ? 2 : 1, projectKey: project.key, workspaceRef: spec.workspaceRef,
      scopeRef, requestId: spec.requestId, role: spec.role, purpose, choice, ruleRef: spec.ruleRef, ruleKey: rule?.key,
      root: scope.rootRef, module: spec.module, extensions: scope.extensions, exclude: scope.exclude,
      windows: scope.windows, documents: scope.documents, writeSet: scope.writeSet, createSet: scope.createSet, identity: scope.scopeIdentity,
      issuedAt, expiresAt });
    return { workspaceRef: spec.workspaceRef, scopeRef, requestId: spec.requestId, purpose, role: spec.role, expiresAt };
  }

  function loadTask(workspaceRef, scopeRef, { allowUsed = false } = {}) {
    if (!matches(taskRef, scopeRef)) fail();
    const project = loadProject(workspaceRef);
    const found = load(workspaceRef, scopeRef);
    const data = found.data;
    requireRole(data.role);
    if (data.schema !== (data.documents === undefined ? 1 : 2) ||
        (data.schema === 2 && (data.role !== 'advisor' || !Array.isArray(data.documents) || !data.documents.length)) ||
        data.workspaceRef !== workspaceRef || data.scopeRef !== scopeRef ||
        data.projectKey !== project.key || !roles.has(data.role) || purposeFor(data.role) !== data.purpose ||
        !matches(requestId, data.requestId) || hasMarker(workspaceRef, scopeRef, '.revoked')) fail('AUTH_REVOKED');
    validateExpiry(data, now(), 60 * minute);
    if (!allowUsed && hasMarker(workspaceRef, scopeRef, '.used')) fail('SCOPE_ALREADY_USED');
    const rule = data.ruleRef === undefined ? undefined : loadRule(workspaceRef, data.ruleRef, project);
    if (rule && (rule.key !== data.ruleKey || rule.data.role !== data.role || data.expiresAt > rule.data.expiresAt ||
        !modelPermitted(rule.data, data.choice))) fail('AUTH_REVOKED');
    return { ...found, project, rule };
  }

  async function approveImage(spec, terminal) {
    requireTty(terminal?.input, terminal?.output);
    requireFeature('images');
    knownFields(spec, ['workspaceRef', 'scopeRef', 'path']);
    const task = loadTask(spec.workspaceRef, spec.scopeRef);
    const scope = scopeFor(task.project.data, task.data, task.rule?.rule);
    if (!scope.allowsName(spec.path) || !imageTypes.has(extension(spec.path))) fail('ATTACHMENT_NOT_AUTHORIZED');
    const filename = absoluteWithin(scope.root, spec.path);
    const identity = fileVersion(fileMeta(filename));
    assertNative([{ path: filename, kind: 'file' }]);
    const { hashApprovedImage } = await import('./images.mjs');
    const sha256 = await hashApprovedImage(filename);
    await approve(terminal, 'APPROVE IMAGE', { path: filename, requestId: task.data.requestId, sha256,
      confirmation: 'I opened and reviewed the complete image and approve sharing its visible contents with Antigravity for this task.' });
    if (loadTask(spec.workspaceRef, spec.scopeRef).key !== task.key || await hashApprovedImage(filename) !== sha256 ||
        fileVersion(fileMeta(filename)) !== identity) fail('AUTH_REVOKED');
    const attachmentRef = id('image-');
    assertNative([{ path: location(spec.workspaceRef), kind: 'directory' }, { path: filename, kind: 'file' }]);
    storeRecord(file(spec.workspaceRef, attachmentRef), { schema: 1, taskKey: task.key,
      attachmentRef, path: spec.path, sha256, identity, manualReview: true });
    return { attachmentRef, scopeRef: spec.scopeRef };
  }

  function acquire(args, choice) {
    if (!args || ['root', 'module', 'directory', 'path', 'windows', 'documents', 'documentCount', 'extensions', 'exclude', 'createSet'].some(name =>
      Object.hasOwn(args, name))) fail();
    const { workspaceRef, scopeRef } = args;
    const task = loadTask(workspaceRef, scopeRef);
    const data = task.data;
    const role = args.role ?? 'advisor';
    if (args.requestId !== data.requestId || role !== data.role || args.purpose !== data.purpose ||
        ((role === 'fixer' || args.writeSet !== undefined) && !same(args.writeSet, data.writeSet))) fail('GRANT_PURPOSE_MISMATCH');
    if (!same(normalizedChoice(choice ?? choiceFor(role)), data.choice)) fail('GRANT_MODEL_MISMATCH');
    const scope = scopeFor(task.project.data, data, task.rule?.rule);
    if (!same(scope.scopeIdentity, data.identity)) fail('AUTH_REVOKED');
    const refs = list(args.attachmentRefs ?? [], 8, ref => matches(imageRef, ref));
    if (refs.length) requireFeature('images');
    const attachments = new Map();
    for (const ref of refs) {
      try {
        const image = load(workspaceRef, ref);
        const item = image.data;
        if (item.schema !== 1 || item.taskKey !== task.key || item.attachmentRef !== ref || item.manualReview !== true ||
            !matches(/^[a-f0-9]{64}$/u, item.sha256) || !scope.allowsName(item.path) || !imageTypes.has(extension(item.path)) ||
            hasMarker(workspaceRef, ref, '.revoked')) fail();
        const filename = absoluteWithin(scope.root, item.path);
        if (fileVersion(fileMeta(filename)) !== item.identity) fail();
        attachments.set(ref, { ...image, filename });
      } catch { fail('ATTACHMENT_NOT_AUTHORIZED'); }
    }

    let claimed;
    const probe = createPersonalProbe();
    function check(taskId) {
      try {
        const current = loadTask(workspaceRef, scopeRef, { allowUsed: Boolean(claimed) });
        if (current.key !== task.key || !same(scopeFor(task.project.data, data, task.rule?.rule).scopeIdentity, scope.scopeIdentity)) {
          fail('AUTH_REVOKED');
        }
        if (claimed && loadRecord(file(workspaceRef, scopeRef, '.used')).key !== claimed.key) fail('AUTH_REVOKED');
        if (taskId !== undefined && taskId !== claimed?.taskId) fail();
        for (const [ref, image] of attachments) {
          if (load(workspaceRef, ref).key !== image.key || hasMarker(workspaceRef, ref, '.revoked') ||
              fileVersion(fileMeta(image.filename)) !== image.data.identity) fail('AUTH_REVOKED');
        }
      } catch (error) {
        if (['AUTH_EXPIRED', 'AUTH_REVOKED', 'SCOPE_ALREADY_USED', 'SCOPE_DENIED'].includes(error.code)) throw error;
        fail('AUTH_REVOKED');
      }
    }

    const records = ['project', scopeRef, ...(data.ruleRef ? [data.ruleRef] : []), ...refs];
    assertNative([...scope.nativePaths, { path: location(workspaceRef), kind: 'directory' },
      ...records.map(ref => ({ path: file(workspaceRef, ref), kind: 'file' })),
      ...[...attachments.values()].map(image => ({ path: image.filename, kind: 'file' }))]);
    check();
    return Object.freeze({ workspaceRef, scopeRef, requestId: data.requestId, role, purpose: data.purpose, rawAccess: true,
      documentCount: scope.documents?.length ?? 0,
      root: scope.root, expiresAt: data.expiresAt, extensions: Object.freeze(scope.extensions), exclude: Object.freeze([]),
      windows: scope.windows && Object.freeze(scope.windows.map(item => Object.freeze(item))),
      writeSet: scope.writeSet && Object.freeze(scope.writeSet), createSet: scope.createSet && Object.freeze(scope.createSet),
      moduleRoot: scope.moduleRoot, allowsEntry: scope.allowsEntry, allowsPath: name => scope.writeSet?.includes(name) === true,
      check,
      claim(taskId) {
        if (claimed || !matches(requestId, taskId)) fail('SCOPE_ALREADY_USED');
        check();
        try { claimed = { taskId, key: storeRecord(file(workspaceRef, scopeRef, '.used'), { taskId }) }; }
        catch (error) { fail(error.code === 'EEXIST' ? 'SCOPE_ALREADY_USED' : 'AUTH_REVOKED'); }
        check(taskId);
      },
      async verifyPaths(files, signal) {
        check();
        if (!Array.isArray(files) || !files.length || files.some(filename => !localPath(filename) ||
          !scope.allowsEntry(relativeTo(scope.root, filename), 'file'))) fail('PATH_DENIED');
        const verified = await probe.query(files.map(filename => ({ path: filename, kind: 'file' })), signal);
        check();
        return verified.map(value => value === 'ok');
      },
      drainPaths: () => probe.drain(),
      async readPersonal(files, { offset = 1, limit = 200, signal } = {}) {
        check();
        if (!claimed || !Array.isArray(files) || files.some(filename => {
          const name = localPath(filename) ? relativeTo(scope.root, filename) : undefined;
          return !scope.allowsEntry(name, 'file') || (scope.windows && !scope.windows.some(item =>
            item.path === name && offset >= item.start && offset + limit - 1 <= item.end));
        })) fail('PATH_DENIED');
        const result = await readPersonal(files, { offset, limit, signal, probe });
        check();
        return result;
      },
      resolveAttachment(ref) {
        check();
        const image = attachments.get(ref);
        if (!image) fail('ATTACHMENT_NOT_AUTHORIZED');
        return { path: image.filename, sha256: image.data.sha256, manualReview: true };
      },
    });
  }

  function authorizeWorkflow(args, { input = process.stdin, output = process.stdout, choice } = {}) {
    requireTty(input, output);
    if (args?.role !== 'developer' || args.purpose !== 'execute') fail('GRANT_PURPOSE_MISMATCH');
    return acquire(args, choice);
  }

  function inspect(workspaceRef, ref) {
    if (ref === undefined) return loadProject(workspaceRef).data;
    if (matches(taskRef, ref)) return loadTask(workspaceRef, ref, { allowUsed: true }).data;
    return loadRule(workspaceRef, ref, loadProject(workspaceRef)).data;
  }

  async function revoke(workspaceRef, ref, terminal) {
    requireTty(terminal?.input, terminal?.output);
    const name = ref ?? 'project';
    if (name !== 'project' && ![taskRef, ruleRef, imageRef].some(pattern => matches(pattern, name))) fail();
    const before = load(workspaceRef, name);
    await approve(terminal, 'REVOKE ACCESS', { workspaceRef, ref: name });
    assertNative([{ path: location(workspaceRef), kind: 'directory' }]);
    if (load(workspaceRef, name).key !== before.key) fail('AUTH_REVOKED');
    try { storeRecord(file(workspaceRef, name, '.revoked'), { revokedAt: now() }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return { workspaceRef, ref: name, revoked: true };
  }

  return Object.freeze({ register, trust, issue, approveImage, inspect, revoke, acquire, authorizeWorkflow });
}

export function acquirePersonal(args, directory = personalStateDirectory, choice) {
  try { return createPersonalStore({ directory }).acquire(args, choice); }
  catch (error) {
    if (['AUTH_EXPIRED', 'AUTH_REVOKED', 'SCOPE_ALREADY_USED', 'GRANT_PURPOSE_MISMATCH', 'GRANT_MODEL_MISMATCH', 'FEATURE_DISABLED',
      'ATTACHMENT_NOT_AUTHORIZED'].includes(error.code)) throw error;
    fail();
  }
}

export function authorizeWorkflow(args, { directory = personalStateDirectory, ...terminal } = {}) {
  return createPersonalStore({ directory }).authorizeWorkflow(args, terminal);
}
