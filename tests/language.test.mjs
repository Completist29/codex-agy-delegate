import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readPreferences, saveProfile, savePreferences, defaults, currentLanguage } from '../plugins/agy-delegate/server/settings.mjs';
import { runPanel } from '../plugins/agy-delegate/server/settings-ui.mjs';
import { tools, liveTools } from '../plugins/agy-delegate/server/policy.mjs';
import { toolCatalog, reportNotes } from '../plugins/agy-delegate/server/tool-text.mjs';
import { messages } from '../plugins/agy-delegate/server/messages.mjs';

const plugin=fileURLToPath(new URL('../plugins/agy-delegate/',import.meta.url));
const panel=join(plugin,'runtime','Settings.ps1');
function fixture(t){
  const dir=mkdtempSync(join(realpathSync.native(tmpdir()),'agy-locale-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const folder=join(dir,'.codex','agy-delegate');
  mkdirSync(folder,{recursive:true});
  return {dir,path:join(folder,'preferences.json')};
}
function run(dir,name,...args){
  const env={...process.env,HOME:dir,USERPROFILE:dir,CODEX_HOME:join(dir,'.codex'),AGY_CLI_PATH:''};
  return spawnSync(process.execPath,[join(plugin,'server',name+'.mjs'),...args],{cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:15000});
}

test('Old preferences default to Chinese. Save, cancel and stale sessions preserve role choices',t=>{
  const {path}=fixture(t);
  assert.equal(readPreferences(path).language,'zh-CN');
  writeFileSync(path, JSON.stringify({version:1,...defaults,revision:randomUUID()}));
  assert.equal(readPreferences(path).language,'zh-CN');
  const custom={...readPreferences(path),rollout:'dynamic',enabledRoles:['tester'],reservePercent:27,
    roleChoices:{tester:{model:'gemini-4-neon',effort:'medium'}}};
  saveProfile(custom,custom.revision,path);
  const v2=JSON.parse(readFileSync(path,'utf8')); delete v2.language;
  writeFileSync(path,JSON.stringify(v2));
  const old=readPreferences(path);
  assert.equal(old.language,'zh-CN');
  const next=saveProfile({...old,language:'en'},old.revision,path);
  assert.deepEqual(next,{...old,language:'en',revision:next.revision});
  assert.equal(savePreferences(defaults,next.revision,path).language,'en');
  const before=readFileSync(path);
  runPanel({path,dialog:()=>({action:'cancel',language:'zh-CN'})});
  assert.throws(()=>saveProfile(old,old.revision,path),{code:'SETTINGS_CONFLICT'});
  for(const language of ['EN','fr',null,42,{}])
    assert.throws(()=>saveProfile({...next,language},readPreferences(path).revision,path),{code:'INVALID_LANGUAGE'});
  assert.deepEqual(readFileSync(path),before);
  writeFileSync(path,JSON.stringify({...v2,language:'bogus'}));
  assert.equal(currentLanguage(path),'zh-CN');
  assert.throws(()=>readPreferences(path),{code:'INVALID_MODEL_SETTING'});
});

test('Localized tool help keeps every protocol identifier, parameter and approval phrase',()=>{
  for(const [src,offline] of [[tools,true],[liveTools,false]]){
    const en=toolCatalog(src,offline,'en'),zh=toolCatalog(src,offline,'zh-CN');
    assert.deepEqual(en.map(({description,...t})=>t),zh.map(({description,...t})=>t));
    for(let i=0;i<src.length;i++){
      assert.match(zh[i].description,/\p{Script=Han}/u);
      assert.doesNotMatch(en[i].description,/\p{Script=Han}|undefined/u);
      assert.ok(en[i].description.length>18);
    }
  }
  assert.equal(reportNotes.length,4);
  const en=messages('en'),zh=messages('zh-CN');
  assert.deepEqual(Object.keys(en),Object.keys(zh));
  for(const key in en){assert.ok(en[key]&&zh[key]);assert.doesNotMatch(en[key],/\p{Script=Han}/u);assert.match(zh[key],/\p{Script=Han}/u)}
  for(const phrase of ['ISSUE TASK','TRUST ROLE','REGISTER UNPROTECTED','APPROVE IMAGE','REVOKE ACCESS'])
    assert.ok(zh[phrase]&&en[phrase]);
  const ui=JSON.parse(readFileSync(join(plugin,'runtime','PanelStrings.json'),'utf8'));
  for(const pair of Object.values(ui)){
    assert.equal(pair.length,2);assert.match(pair[0],/\p{Script=Han}/u);assert.doesNotMatch(pair[1],/\p{Script=Han}/u);
  }
});

test('CLI diagnostics, setup and approval errors follow saved locale in fresh processes',t=>{
  const {path,dir}=fixture(t);
  for(const language of ['zh-CN','en']){
    if(language==='en')saveProfile({...readPreferences(path),language},null,path);
    const doctor=run(dir,'cli-runtime','--doctor');
    assert.equal(doctor.status,0,doctor.stderr);
    const result=JSON.parse(doctor.stdout);
    assert.equal(result.language,language);
    assert.ok(result.message.length>0);
    assert.equal(/\p{Script=Han}/u.test(result.message),language==='zh-CN');
    if(process.platform==='win32')assert.equal(result.cliDigest,'CLI_NOT_CONFIGURED');
    assert.equal(JSON.parse(run(dir,'options','list').stdout).language,language);
    const setup=run(dir,'options','unknown');
    assert.equal(setup.status,1);assert.equal(setup.stderr.trim(),messages(language).settingsError);
    const personal=run(dir,'personal-cli');
    assert.equal(personal.status,1);assert.equal(personal.stderr.split(/\r?\n/)[0],'INVALID_ARGUMENTS');
    assert.ok(personal.stderr.includes(messages(language).INVALID_ARGUMENTS));
  }
});

test('WPF language switch, independent provider confirmations, reset, cancel and reopen',
  {skip:process.platform!=='win32',timeout:65000},t=>{
    const {path}=fixture(t);
    for(const language of ['zh-CN','en']){
      const before=readPreferences(path);
      assert.equal(before.language,language);
      const result=runPanel({path,dialog:opts=>{
        const child=spawnSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
          ['-NoProfile','-NonInteractive','-STA','-File',panel,'-SelfTest'],
          {input:JSON.stringify(opts)+'\n',encoding:'utf8',windowsHide:true,timeout:30000});
        assert.equal(child.status,0,child.stderr);
        const state=JSON.parse(child.stdout);
        assert.equal(state.selfTest,'pass');assert.equal(state.roleTest,'pass');
        assert.equal(state.defaultSave.language,'zh-CN');
        assert.equal(state.cancel.action,'cancel');
        return state.languageSave;
      }});
      assert.ok(result.saved);
      const after=readPreferences(path);
      assert.deepEqual(after,{...before,revision:after.revision,language:language==='en'?'zh-CN':'en'});
    }
});
