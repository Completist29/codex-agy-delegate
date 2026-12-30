// This file is selected by the local release build. It never accepts adapter paths from a workspace.
import { readFileSync,lstatSync,realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
export const editionVersion='0.2.1';
export const personal=true;
export const workspaceSpec={type:'string',pattern:'^(?:Discussion|ws-[0-9a-f]{32})$'};
export const externalOwners=Object.freeze(['native']);
export const excludedTrees=/(?:^|\/)(?:build|cache|vendor|out|dist|logs?|coverage|target|__pycache__|artifacts|bin)(?:\/|$)/i;
export const internalNames=/(?!)/;
export const readerErrors=Object.freeze({denied:'PATH_DENIED',range:'OFFSET_OUT_OF_RANGE',reap:'REAP_UNCONFIRMED'});
export const defaultReader=async()=>{throw Object.assign(new Error('READER_REQUIRED'),{code:'READER_REQUIRED'})};
export const loadTaskAccess=async()=>(await import('./personal-access.mjs')).acquirePersonal;
export const loadLegacyAccess=async()=>{throw Object.assign(new Error('SCOPE_DENIED'),{code:'SCOPE_DENIED'})};
export const loadDeveloper=async()=>{throw new Error('FEATURE_DISABLED')};
export const developerPrompt=loadDeveloper;
export const resolveHost=async()=>({});
const optional=!editionVersion.startsWith('0.1.');
const preview=editionVersion.startsWith('0.3.');
const prefs=join(homedir(),'.codex','agy-delegate','options.json');
let options={};
try{const s=lstatSync(prefs);if(!s.isFile()||s.nlink!==1||s.size>8192||realpathSync.native(prefs).toLowerCase()!==prefs.toLowerCase())throw Error();const v=JSON.parse(readFileSync(prefs,'utf8'));if(v && typeof v==='object' && !Array.isArray(v)) options=v;}catch{}
export const features=Object.freeze({raw:true,auto:optional && options.auto===true,
  history:optional && options.history===true,quota:optional && (options.quota===true||options.auto===true||preview&&options.developer===true),
  background:optional && options.background===true && options.quota===true,developer:preview && options.developer===true,
  images:optional && options.images===true});
