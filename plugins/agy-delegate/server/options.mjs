import { currentLanguage } from './settings.mjs';
import { messages } from './messages.mjs';
import {join,dirname,isAbsolute,delimiter} from 'node:path';
import {homedir} from 'node:os';
import {existsSync,lstatSync,realpathSync,mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {editionVersion,features} from './edition.mjs';

const language=currentLanguage(),labels=messages(language);
const home=homedir(),dir=join(home,'.codex','agy-delegate'),file=join(dir,'options.json');
const supported=editionVersion.startsWith('0.1.')?[]:['auto','quota','history','images','background',...(editionVersion.startsWith('0.3.')?['developer']:[])];
const read=()=>{
  if(!existsSync(file))return '';
  const stat=lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.size>8192||realpathSync.native(file).toLowerCase()!==file.toLowerCase())throw Error();
  return readFileSync(file,'utf8');
};
const match=async path=>{
  process.env.AGY_CLI_PATH=path;
  const {runtimeDoctor}=await import('./cli-runtime.mjs');
  const result=await runtimeDoctor();
  if(result.cliDigest!=='verified'||result.observer!=='available'||result.temporaryRoot!=='available')throw Error();
};
async function run(){
  const [action='list',arg,...rest]=process.argv.slice(2);
  if(action==='list'){console.log(JSON.stringify({editionVersion,language,features,supported},null,2));return}
  if(action==='find'){
    const seen=new Set();
    for(const folder of (process.env.Path??'').split(delimiter)){
      if(!/^[a-z]:\\/i.test(folder)||folder.toLowerCase()===process.cwd().toLowerCase())continue;
      const candidate=join(folder,'agy.exe');
      if(existsSync(candidate)&&!seen.has(candidate)){seen.add(candidate);console.log(JSON.stringify(candidate))}
    }
    if(!seen.size)console.log(labels.noCli);
    return;
  }
  if(!process.stdin.isTTY||!process.stdout.isTTY||rest.length)throw Error();
  for(const d of [home,dirname(dir),dir]){
    if(!existsSync(d))mkdirSync(d,{mode:0o700});
    if(!lstatSync(d).isDirectory()||realpathSync.native(d).toLowerCase()!==d.toLowerCase())throw Error();
  }
  const previous=read(),opts=JSON.parse(previous||'{}');
  if(!opts||Array.isArray(opts)||typeof opts!=='object')throw Error();
  if(action==='cli'&&arg&&isAbsolute(arg)){
    await match(arg);
    opts.cliPath=arg;
  }else if(['enable','disable'].includes(action)&&supported.includes(arg)){
    opts[arg]=action==='enable';
    if(opts.background&&!opts.quota)throw Error();
  }else throw Error();
  console.log(JSON.stringify(opts,null,2));
  const ui=createInterface({input:process.stdin,output:process.stdout});
  try{
    if(await ui.question(labels.apply+' ',{signal:AbortSignal.timeout(120000)})!=='SAVE')throw Error();
  }finally{ui.close()}
  const temp=join(dir,randomUUID()+'.tmp');
  writeFileSync(temp,JSON.stringify(opts)+'\r\n',{mode:0o600,flag:'wx'});
  try{if(read()!==previous)throw Error();renameSync(temp,file)}finally{if(existsSync(temp))unlinkSync(temp)}
  console.log(labels.applied);
}
run().catch(()=>{console.error(labels.settingsError);process.exitCode=1});
