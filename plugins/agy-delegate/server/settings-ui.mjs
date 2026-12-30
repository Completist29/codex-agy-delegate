import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  customizableRoles, defaults, displayChoice, executeDefaults, models, profileDefaults, roleModels,
  readPreferences, savePreferences, saveProfile, validateChoice, validateLanguage, currentLanguage,
} from './settings.mjs';
import { failure } from './policy.mjs';
import { messages, errorText } from './messages.mjs';

const roleRows = Object.entries({
  advisor:'咨询顾问',explorer:'检索',librarian:'整理',tester:'测试设计',
  fixer:'修改提案',developer:'模块开发',editor:'公开编辑',
}).map(([id,label])=>({id,label,editable:customizableRoles.includes(id)}));

export function runPanel({path,dialog=windowsDialog}={}) {
  const {choice:current,executeChoice,autoExecute,quotaRouting,reservePercent,
    rollout='legacy',enabledRoles=[],roleChoices={},revision,language}=readPreferences(path);
  const response=dialog({
    current,executeChoice,autoExecute,quotaRouting,reservePercent,models,defaults,executeDefaults,rollout,enabledRoles,
    roleRows,roleChoices,roleModels,language,
    automationDefaults:{
      autoExecute:profileDefaults.autoExecute,quotaRouting:profileDefaults.quotaRouting,
      reservePercent:profileDefaults.reservePercent,
    },
  });
  if (response?.action==='cancel') return {saved:false,choice:current};
  if (response?.action!=='save') throw failure('PANEL_INVALID_RESPONSE');
  const next=validateChoice(response);
  const newLanguage=Object.hasOwn(response,'language')?validateLanguage(response.language):language;
  const fullProfile=['executeChoice','autoExecute','quotaRouting','reservePercent','roleChoices']
    .some(field=>Object.hasOwn(response,field));
  if (!fullProfile && Object.hasOwn(response,'language')) throw failure('PANEL_INVALID_RESPONSE');
  if (!fullProfile) return {saved:true,choice:savePreferences(next,revision,path).choice};

  const nextExecute=validateChoice(response.executeChoice);
  const consultNeedsConfirmation=next.model.startsWith('claude-') && next.model!==current.model;
  const executeNeedsConfirmation=nextExecute.model.startsWith('claude-') &&
    (nextExecute.model!==executeChoice.model || (!autoExecute && response.autoExecute===true));
  if ((consultNeedsConfirmation && response.confirmConsultClaude!==true) ||
      (executeNeedsConfirmation && response.confirmExecuteClaude!==true))
    throw failure('PANEL_CONFIRM_CLAUDE');
  const saved=saveProfile({
    choice:next,executeChoice:nextExecute,language:newLanguage,autoExecute:response.autoExecute,
    quotaRouting:response.quotaRouting,reservePercent:response.reservePercent,
    rollout:response.rollout??rollout,enabledRoles:response.enabledRoles??enabledRoles,
    ...(Object.hasOwn(response,'roleChoices') ? {roleChoices:response.roleChoices} : {}),
  },revision,path);
  return {saved:true,choice:saved.choice};
}

function windowsDialog(options) {
  if (process.platform!=='win32') throw failure('PANEL_WINDOWS_REQUIRED');
  const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const panel=fileURLToPath(new URL('../runtime/Settings.ps1',import.meta.url));
  const child=spawnSync(exe,['-NoLogo','-NoProfile','-NonInteractive','-STA','-File',panel],{
    encoding:'utf8',input:JSON.stringify(options)+'\n',windowsHide:true,maxBuffer:65536,
  });
  if (child.error || child.status!==0) throw failure('PANEL_FAILED');
  try { return JSON.parse(child.stdout.trim()); } catch { throw failure('PANEL_INVALID_RESPONSE'); }
}

if (import.meta.main) {
  try {
    if (process.argv.length!==3 || process.argv[2]!=='--open') throw failure('OPEN_PANEL_EXPLICITLY');
    const {saved,choice}=runPanel();
    const labels=messages(currentLanguage());
    console.log((saved?labels.saved:labels.cancelled)+displayChoice(choice));
  } catch(err) {
    console.error(errorText(currentLanguage(),err.code,'PANEL_FAILED'));
    process.exitCode=1;
  }
}
