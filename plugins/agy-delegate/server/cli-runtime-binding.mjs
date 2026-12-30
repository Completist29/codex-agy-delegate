import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
function local(){
  const p=join(homedir(),'.codex','agy-delegate','options.json');
  try{
    const s=lstatSync(p);
    if(!s.isFile()||s.nlink!==1||s.size>8192||realpathSync.native(p).toLowerCase()!==p.toLowerCase())return '';
    const v=JSON.parse(readFileSync(p,'utf8')).cliPath;
    return typeof v==='string'?v:'';
  }catch{return ''}
}
export const cliPath=process.env.AGY_CLI_PATH??local();
export const cliPathSource=!cliPath?'unconfigured':process.env.AGY_CLI_PATH?'local_environment':'user_setting';
export const legacyFixture=null;
