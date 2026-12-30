// 每项任务只记录模型与操作类别，限于当前隔离目录。
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const events = ['PreToolUse','PostInvocation','SessionStart'];
const maxLog = 64 * 1024;
const decoder = new TextDecoder('utf-8',{fatal:true});
const deny = {decision:'deny',reason:'P3_DENIED'};
const sameEntry = (a,b) => a.dev === b.dev && a.ino === b.ino;

function plainFile(path) {
  const stat = lstatSync(path,{bigint:true});
  if (!stat.isFile() || stat.ino === 0n || stat.nlink !== 1n ||
      realpathSync.native(path).toLowerCase() !== path.toLowerCase()) throw new Error('OBSERVATION_INVALID');
  return stat;
}

function readText(fd, limit) {
  const buffer = Buffer.alloc(Math.min(limit+1,64*1024));
  const chunks = [];
  let size = 0;
  for (;;) {
    const bytes = readSync(fd,buffer,0,Math.min(buffer.length,limit+1-size),null);
    if (!bytes) return decoder.decode(Buffer.concat(chunks,size));
    size += bytes;
    if (size > limit) throw new Error('OBSERVATION_INVALID');
    chunks.push(Buffer.from(buffer.subarray(0,bytes)));
  }
}

function readLocal(path,limit,optional = false) {
  let start;
  try { start = plainFile(path); }
  catch (err) {
    if (optional && err.code === 'ENOENT') return '';
    throw err;
  }
  if (start.size > BigInt(limit)) throw new Error('OBSERVATION_INVALID');
  const file = openSync(path,'r');
  try {
    if (!sameEntry(start,fstatSync(file,{bigint:true}))) throw new Error('OBSERVATION_INVALID');
    const data = readText(file,limit);
    if (!sameEntry(start,plainFile(path))) throw new Error('OBSERVATION_INVALID');
    return data;
  } finally { closeSync(file); }
}

export function readObservation(run) {
  try {
    const text = readLocal(join(run,'observation.jsonl'),maxLog,true);
    if (text && !text.endsWith('\n')) throw new Error();
    return text.split(/\r?\n/).filter(Boolean).map(line=>{
      const item = JSON.parse(line);
      if (!events.includes(item?.event) || typeof item.model !== 'string' || typeof item.category !== 'string') throw new Error();
      return item;
    });
  } catch {
    throw Object.assign(new Error('OBSERVATION_INVALID'),{code:'OBSERVATION_INVALID'});
  }
}

function appendObservation(run,row) {
  const path = join(run,'observation.jsonl');
  const original = plainFile(path);
  const line = JSON.stringify(row) + '\n';
  if (original.size + BigInt(Buffer.byteLength(line)) > BigInt(maxLog)) throw new Error();
  const file = openSync(path,'a');
  try {
    if (!sameEntry(original,fstatSync(file,{bigint:true}))) throw new Error();
    writeFileSync(file,line);
  } finally { closeSync(file); }
}

function agrees(args,names,value,required) {
  const entries = names.filter(name=>Object.hasOwn(args,name));
  return (!required || entries.length > 0) && entries.every(name=>args[name]===value);
}

function observe() {
  const folder = process.cwd();
  const run = dirname(dirname(folder));
  if (basename(folder) !== '.agents' || basename(dirname(folder)) !== 'workspace' ||
      !/^agy-p3-[a-zA-Z0-9]{6}$/.test(basename(run)) ||
      realpathSync.native(folder).toLowerCase() !== folder.toLowerCase()) return deny;
  const data = JSON.parse(readText(0,32*1024*1024));
  const event = data.hookEventName;
  if (!events.includes(event)) return deny;
  const expected = readLocal(join(run,'expected-model.txt'),256);
  const model = data.modelName === expected ? expected : 'other';
  let category = 'none';
  let decision = {};
  if (event === 'PreToolUse') {
    decision = deny;
    const tool = data.toolCall ?? {};
    const args = tool.args ?? {};
    const named = /^mcp_+p3review_+workspace$/.test(tool.name);
    const ok = (named || tool.name === 'call_mcp_tool') &&
      agrees(args,['serverName','server_name','ServerName'],'p3review',!named) &&
      agrees(args,['toolName','tool_name','ToolName'],'workspace',!named);
    category = ok ? 'workspace' : ['read_file','write_file','edit_file','run_command','call_mcp_tool'].includes(tool.name)
      ? tool.name : 'other';
    if (ok && model !== 'other') decision = {decision:'allow'};
  }
  appendObservation(run,{event,model,category});
  return decision;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let decision;
  try { decision = observe(); } catch { decision = deny; }
  process.stdout.write(JSON.stringify(decision));
}
