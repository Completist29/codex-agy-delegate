// 已知 CLI 1.6.4 只解析 Gemini 模型组，不把余额或其他提供方的百分数混入。
export function parseGemini(text,observedAt=Date.now()) {
  const group=text.split(/quota/i).slice(1).join(' ').split(/Gemini/i)[1]?.split(/Claude|GPT|Third.party/i)[0]??'';
  const value={weekly:null,fiveHour:null,observedAt,source:'acp:/usage'};
  for(const [field,label] of [['weekly','weekly'],['fiveHour','(?:five|5)[ -]hours?']]){
    const hits=[...group.matchAll(new RegExp('(?:^|\\n)[\\s*-]*'+label+'\\s+limit\\s+remaining:\\s*(\\d{1,3})%([^\\r\\n]*)','ig'))];
    if(hits.length!==1||Number(hits[0][1])>100)continue;
    const stamp=hits[0][2].match(/resets\s+(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d)(?:\s+([A-Za-z0-9:+-]+))?/i);
    let resetAt=null;
    if(stamp) {
      const zone=stamp[3]??'';
      const suffix=/^(?:UTC|GMT|Z)$/i.test(zone)?'Z':/^[+-]\d\d:?\d\d$/.test(zone)?zone:
        (!zone || zone==='Local' || zone==='CST'&&new Date(observedAt).getTimezoneOffset()===-480)?'':null;
      const parsed=suffix===null?NaN:Date.parse(stamp[1]+'T'+stamp[2]+':00'+suffix);
      if(Number.isFinite(parsed)) resetAt=parsed;
    }
    value[field]={remainingPercent:Number(hits[0][1]),resetAt};
  }
  return value;
}
export const FRESH_MS=10*60*1000;
export function fresh(snapshot,now=Date.now()) {
  if (!snapshot || !Number.isFinite(snapshot.observedAt) || snapshot.observedAt>now ||
      now-snapshot.observedAt>=FRESH_MS) return false;
  return [snapshot.weekly,snapshot.fiveHour].every(w=>w&&Number.isInteger(w.remainingPercent)&&
    w.remainingPercent>=0&&w.remainingPercent<=100&&Number.isFinite(w.resetAt)&&w.resetAt>now);
}
