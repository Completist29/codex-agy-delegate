// 默认值仅由受信的本机设置面板写入。工作区和 MCP 参数均不得指定模型。
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { lstatSync, readFileSync, realpathSync, writeFileSync, mkdirSync, renameSync, unlinkSync, closeSync, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { failure, NEON, roles } from './policy.mjs';

export const defaults = Object.freeze({model:NEON,effort:'high'});
export const executeDefaults = Object.freeze({model:'gemini-helium',effort:'medium'});
export const defaultLanguage = 'zh-CN';
export function validateLanguage(value) {
  if (value !== defaultLanguage && value !== 'en') throw failure('INVALID_LANGUAGE');
  return value;
}
// Errors in presentation settings must not authorize any operation.
export function currentLanguage(path=preferences) {
  try { return readPreferences(path).language; } catch { return defaultLanguage; }
}
export const profileDefaults = Object.freeze({
  language:defaultLanguage,
  choice:defaults,executeChoice:executeDefaults,autoExecute:false,quotaRouting:true,reservePercent:20,
});
export const preferences = join(homedir(),'.codex','agy-delegate','preferences.json');
const strengths = {low:'Low',medium:'Medium',high:'High',xhigh:'Extra'};
const define = (value,name,extra) => Object.freeze({value,name,efforts:Object.freeze(
  Object.entries(strengths).filter(([key])=>key!=='xhigh'||extra).map(([value,name])=>Object.freeze({value,name})))});
// 1.6.4 session/new + session/set_config_option 实测的直选组合。排除自动路由和 Orchestrator。
export const models = Object.freeze([
  define(NEON,'Gemini Neon',true),
  define('gemini-4-carbon','Gemini Carbon',false),
  define('gemini-helium','Gemini Helium',true),
  define('gemini-4-hydrogen','Gemini Hydrogen',true),
  define('claude-opus-5-5','Claude Opus 5.5',false),
  define('claude-sonnet-5-5','Claude Sonnet 5.5',false),
]);
export const customizableRoles = Object.freeze(['advisor','explorer','librarian','tester']);
export const roleModels = Object.freeze(models.filter(model=>model.value.startsWith('gemini-')));

export function validateChoice(value) {
  const found=models.find(m=>m.value===value?.model);
  if (!found || !found.efforts.some(e=>e.value===value.effort)) throw failure('INVALID_MODEL_SETTING');
  return Object.freeze({model:value.model,effort:value.effort});
}
function validateRoleChoice(role,value) {
  if (!customizableRoles.includes(role)) throw failure('INVALID_MODEL_SETTING');
  const choice=validateChoice(value);
  if (!roleModels.some(model=>model.value===choice.model)) throw failure('INVALID_MODEL_SETTING');
  return choice;
}

function validateRoleChoices(input) {
  if (input===null || typeof input!=='object' ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(input)))
    throw failure('INVALID_MODEL_SETTING');
  return Object.freeze(Object.fromEntries(Object.entries(input).map(
    ([role,choice])=>[role,validateRoleChoice(role,choice)],
  )));
}

// Editor uses the original consultation baseline. Its caller applies the Neon/public brief gates.
export function roleChoice(profile,role) {
  if (customizableRoles.includes(role) && profile.roleChoices && Object.hasOwn(profile.roleChoices,role))
    return validateRoleChoice(role,profile.roleChoices[role]);
  return validateChoice(role==='advisor'||role==='editor'?profile.choice:profile.executeChoice);
}

export function expectedName(value) {
  const {model,effort}=validateChoice(value);
  return model+'-'+effort;
}
export function displayChoice(value) {
  const choice=validateChoice(value);
  return models.find(m=>m.value===choice.model).name+' · '+strengths[choice.effort];
}

function verifyLocation(path) {
  if (resolve(path)!==path || path.startsWith('\\\\')) throw failure('SETTINGS_LOCATION');
  let dir=dirname(path);
  for (;;) {
    const entry=lstatSync(dir,{throwIfNoEntry:false});
    if (entry && (entry.isSymbolicLink() || !entry.isDirectory() ||
        realpathSync.native(dir).toLowerCase()!==dir.toLowerCase())) throw failure('SETTINGS_LOCATION');
    if (dirname(dir)===dir) break;
    dir=dirname(dir);
  }
  const info=lstatSync(path,{throwIfNoEntry:false});
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink!==1 || info.size>4096)) throw failure('SETTINGS_LOCATION');
  return !!info;
}

function validateProfile(input) {
  const choice=validateChoice(input?.choice);
  const executeChoice=validateChoice(input.executeChoice);
  const {autoExecute,quotaRouting,reservePercent}=input;
  if (typeof autoExecute!=='boolean' || typeof quotaRouting!=='boolean' ||
      !Number.isInteger(reservePercent) || reservePercent<10 || reservePercent>40)
    throw failure('INVALID_MODEL_SETTING');
  // v2 的原有字段保持不变。未显式选择时，原有配置不携带任何新增权限。
  const language=validateLanguage(input.language===undefined?defaultLanguage:input.language);
  const next={choice,executeChoice,autoExecute,quotaRouting,reservePercent,language};
  const {rollout='legacy',enabledRoles=[]}=input;
  if (!['legacy','shadow','dynamic'].includes(rollout) || !Array.isArray(enabledRoles) ||
      new Set(enabledRoles).size!==enabledRoles.length || !enabledRoles.every(r=>roles.includes(r)) ||
      (enabledRoles.includes('developer') && (executeChoice.model!==executeDefaults.model ||
        executeChoice.effort!==executeDefaults.effort))) throw failure('INVALID_MODEL_SETTING');
  if(rollout!=='legacy'||enabledRoles.length)Object.assign(next,{rollout,enabledRoles:[...enabledRoles]});
  if (Object.hasOwn(input,'roleChoices')) {
    const roleChoices=validateRoleChoices(input.roleChoices);
    if (Object.keys(roleChoices).length) next.roleChoices=roleChoices;
  }
  return next;
}

export function readPreferences(path=preferences) {
  if (!verifyLocation(path)) return {...profileDefaults,revision:null};
  try {
    const value=JSON.parse(readFileSync(path,'utf8'));
    if (typeof value.revision!=='string' || !/^[a-f0-9-]{36}$/.test(value.revision))
      throw failure('INVALID_MODEL_SETTING');
    if (value.version===1) return {...profileDefaults,choice:validateChoice(value),revision:value.revision};
    if (value.version===2) return {...validateProfile({...value,choice:value}),revision:value.revision};
    throw failure('INVALID_MODEL_SETTING');
  } catch { throw failure('INVALID_MODEL_SETTING'); }
}

export function savePreferences(input,revision,path=preferences) {
  return writePreferences({choice:validateChoice(input)},revision,path);
}

export function saveProfile(input,revision,path=preferences) {
  // Older panels omit the added fields. An explicit empty map resets the role overrides.
  const {choice,executeChoice,autoExecute,quotaRouting,reservePercent}=input;
  const changes={choice,executeChoice,autoExecute,quotaRouting,reservePercent};
  for (const key of ['rollout','enabledRoles','roleChoices','language']) {
    if (Object.hasOwn(input,key)) changes[key]=input[key];
  }
  return writePreferences(changes,revision,path);
}

// 并行打开的窗口不得覆盖更晚保存的选择。原子替换之前再次检查版本。
function writePreferences(changes,revision,path) {
  verifyLocation(path);
  mkdirSync(dirname(path),{recursive:true});
  verifyLocation(path);
  const temp=path+'.'+randomUUID()+'.tmp', lock=path+'.lock';
  let handle,created=false;
  try {
    try {handle=openSync(lock,'wx',0o600);} catch {throw failure('SETTINGS_BUSY');}
    const current=readPreferences(path);
    if (current.revision!==revision) throw failure('SETTINGS_CONFLICT');
    const profile=validateProfile({...current,...changes});
    const {choice,executeChoice,autoExecute,quotaRouting,reservePercent}=profile;
    const next={version:2,...choice,executeChoice,autoExecute,quotaRouting,reservePercent,language:profile.language,revision:randomUUID()};
    if(profile.rollout)Object.assign(next,{rollout:profile.rollout,enabledRoles:profile.enabledRoles});
    if(profile.roleChoices)next.roleChoices=profile.roleChoices;
    const output=openSync(temp,'wx',0o600);
    created=true;
    try { writeFileSync(output,JSON.stringify(next,null,2).replaceAll('\n','\r\n')+'\r\n'); }
    finally { closeSync(output); }
    if (readPreferences(path).revision!==revision) throw failure('SETTINGS_CONFLICT');
    renameSync(temp,path);
    created=false;
    const saved=readPreferences(path);
    if (saved.revision!==next.revision) throw failure('SETTINGS_CONFLICT');
    return saved;
  } finally {
    try {
      if (created) unlinkSync(temp);
    } finally {
      if (handle!==undefined) {
        try { closeSync(handle); }
        finally { unlinkSync(lock); }
      }
    }
  }
}
