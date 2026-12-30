const AGENT = String.raw`@?(?:\bagy\b|\bayg\b|\bantigravity\b|\bgemini[ -]+(?:4[ -]+)?neon(?:-high)?\b)`;
const CONSULT = /咨询|请教|讨论|看看|看一下|看一看|看下|评估|评审|评价|审阅|建议|意见|分析|比较|对比|设计|构思|头脑风暴|脑暴|发散|出点子|出.{0,8}(?:方案|技术路线|思路)|怎么|如何|怎样|改进|优化|把关|想想|提个醒|挑挑毛病|\b(?:consult|review|assess|evaluate|advise|weigh in|brainstorm|design|sketch|recommend|second opinion|give feedback)\b/iu;
const EXPLICIT = [
  new RegExp(String.raw`(?:咨询|请教|问问|问一下|征求)\s*${AGENT}|\b(?:consult(?: with)?|talk to|(?:get|seek|request|want)\s+(?:a\s+)?(?:second opinion|advice|feedback)\s+from)\s+${AGENT}`, 'iu'),
  new RegExp(String.raw`(?:向|请|让|找|叫|问|想听听|麻烦|委托|邀请|用|借助|交给|调用)\s*${AGENT}|\b(?:ask|have|get|use|invite|bring in|involve|call on)\s+${AGENT}|^\s*${AGENT}(?:\s*[,，:：]|\s+(?=(?:请|帮我|能否|能不能|麻烦|先|please\b)))`, 'iu'),
];
const SKIP = [
  new RegExp(String.raw`(?:不要|不用|无需|无须|不必|不需要|先不|暂不|先别|别|停止|(?<!不要\s*|别\s*)跳过|关闭|禁用|禁止)\s*(?:(?:再|自动|主动|额外)\s*)?(?:(?:用|使用|找|问|请|叫|让|调|调用|向|征求|咨询|委托|交给)\s*)?${AGENT}`, 'iu'),
  /(?:不要|不用|无需|无须|不必|不需要|先不|暂不|先别|别|停止|跳过|关闭|禁用|禁止)\s*(?:(?:再|使用|开展|进行|触发)\s*)?(?:自动咨询|自动触发|外部咨询|外部模型|委派|调用咨询插件|请外援|外援|(?:调用|使用)?子(?:代理|智能体))|(?:不用|不必|无需|跳过)\s*咨询(?=$|[,，。！？；、\s])|本轮只用你自己|由你独立完成/iu,
  new RegExp(String.raw`(?:\b(?:do not|don['’]t|never|no need to)\s+(?:consult|ask|have|use|invite|involve|call|trigger)\s+|\b(?<!do not\s|don[\u0027\u2019]t\s)(?:skip|omit|disable|without|avoid|no)\s+)${AGENT}`, 'iu'),
  /\b(?:skip|omit|disable|avoid|without|no|no need for)\s+(?:(?:the|any)\s+)?(?:auto(?:matic)?[- ]?(?:consultation|trigger(?:ing)?)|external (?:consultation|advice|model)|delegation)\b/iu,
];

const ADMIN_SUBJECT = new RegExp(String.raw`${AGENT}\s*(?:的\s*)?(?:咨询)?\s*(?:子?插件|CLI|MCP|设置|默认模型|配置|服务|版本|工具|安装包|命令|日志|plugin|setup|settings|logs?)|咨询插件|委派插件|\b(?:consultation|delegation) plugin\b|\bagy_[a-z]+\b`, 'iu');
const ADMIN_ACTION = /配置|安装|部署|卸载|更新|升级|排查|调试|定位|编译|启用|禁用|注册|授权|权限|额度|版本|设置|对接|接入|使用|怎么用|工作原理|使用说明|\b(?:configur\w*|setup|set up|settings|install\w*|uninstall\w*|upgrad\w*|compil\w*|debug\w*|register\w*|permissions?|version|logs?|how to use)\b/iu;
const AGENT_CAPABILITY = new RegExp(String.raw`^\s*(?:(?:can|could|does|is)\s+${AGENT}|${AGENT}\s*(?:能|可以|是否支持))`, 'iu');
const REPORTED = /(?:例子|示例|样例|例句|引文|引用|提示词|原话|命令|文档)\s*(?:写着|里说|内容是|为|如下|是|[:：])|(?:例如|比如)\s*[:：]|\b(?:for example|examples?|sample prompt|quoted text|the (?:docs?|prompt|quote) (?:says?|reads?))\s*[:：,]?/iu;
const FACT_OR_EXECUTION = /^(?:请\s*)?(?:帮我\s*)?(?:什么是|何谓|我想知道|我想查|解释(?:一下)?(?:什么是|术语)|查找|查询|查看|查一下|找出|搜索|定位|列出|复述|转述|翻译|编译|构建|运行|启动|实施|执行|修复|查阅|介绍|按(?:照)?(?:既定|现有|当前|这[个套份]))|(?:是什么意思|是什么含义|是什么\s*$|是什么[.。]|在哪里|在哪[里儿个一]?[?？ ]*$|在什么位置|位于哪里|版本号|是否已经|是否支持|有没有开源)|\b(?:what (?:does|did|is the definition of|is meant by|version|is an?|is the current)|where (?:is|are|do|can)|when (?:is|was|were|did)|how (?:do|can|should) (?:i|we) (?:find|locate|compile|install|run|debug|implement|use))\b|^(?:please\s+)?(?:can you\s+)?(?:find|locate|read|describe|translate|compile|build|run|execute|implement|debug|fix|look up|list the existing)\b/iu;
const DESIGN_ACTION = /讨论|探讨|推敲|推演|商量|聊聊|想一想|想(?:几|两|三|五|一些|一批|点|一组)|帮我想|看看|看一下|选择|取舍|权衡|比选|比较|对比|评估|评审|审视|评价|点评|(?:^|[\s,，:：]|请|帮我|一起|来|想要|如何|怎样|怎么|需要|打算|准备|考虑|想|(?:重新))\s*设计(?!稿|文件|说明|文档|规范|阶段|记录)|重构思路|给.{0,6}(?:选项|建议|意见|方向|思路|点子|灵感)|提.{0,6}(?:建议|意见|方向|思路|点子)|拟定|制定|规划|草拟|构思|头脑风暴|脑暴|发散|改进|改善|优化|调整|打磨|更适合|更协调|更美观|更好看|好不好看|(?:怎么|怎样|如何).{0,8}(?:选|拆|切分|划分|分|做|搭|排|调|改|配)|(?:画|出|给).{0,5}(?:方案|布局|原型|线框|点子)|(?:^\s*|(?:\b(?:please|to|you|we|help (?:me|us))\s+))\b(?:design|plan)\b|\b(?:redesign|brainstorm|ideate|draft|propose|suggest|compare|evaluate|assess|review|sketch|refine|improve|polish|outline|explore|critique|choose|rethink|recommend|map out|come up with|weigh the|what would you change|which .{1,35} (?:works|fits) better)\b/iu;

const SCENES = [
  ['plan', /方案|计划|路线图|实施路线|实现思路|策略|可选路径|实现路径|实施路径|技术路线|取舍|\b(?:plans?|strategy|strategies|roadmaps?|proposals?|approach(?:es)?|alternatives|trade[- ]?offs?|implementation options)\b/iu],
  ['architecture', /架构|模块边界|模块划分|模块拆分|拆分模块|(?:切分|划分).{0,4}模块|拆分服务|服务拆分|分层|组件边界|依赖方向|\b(?:architectur\w*|system design|service boundar\w*|component boundar\w*|module boundar\w*|split into services|layering)\b/iu],
  ['creative', /创意|头脑风暴|脑暴|发散|点子|灵感|脑洞|构思|取名|起名|命名方案|\b(?:brainstorm\w*|ideat\w*|creative concepts?|creative ideas?|naming ideas?|taglines?|slogans?)\b/iu],
  ['frontend', /前端|界面|交互|工具栏|导航栏|落地页|首页|页面|网页|仪表盘|线框图|组件布局|界面原型|用户流程|\b(?:ui|ux|front[- ]?end|interfaces?|dashboards?|landing pages?|web pages?|wireframes?|mockups?|user flows?)\b/iu],
  ['aesthetics', /审美|配色|色板|色彩|字体|字重|留白|视觉(?:风格|层级|层次|一致性|效果|呈现)|好看|美观|品牌调性|观感|质感|排版|\b(?:aesthetic\w*|colou?r palettes?|typography|whitespace|visual (?:style|hierarchy|balance|polish)|look and feel|art direction)\b/iu],
];

function requestText(text, retainRiskCommands) {
  const normalized = text.normalize('NFKC')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ');
  const active = retainRiskCommands ? normalized.replace(/((?:执行|运行|\b(?:run|execute)\b)\s*)`([^`\r\n]+)`/giu,
    (match, verb, command) => RISK_COMMAND.test(command) ? verb + command : match) : normalized;
  return active
    .replace(/`[^`\r\n]*`|"[^"\r\n]*"|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|(?<![\p{L}\p{N}])'[^'\r\n]+'(?![\p{L}\p{N}])/gu, ' ');
}

function requestClauses(text, retainRiskCommands = false) {
  return requestText(text, retainRiskCommands)
    .split(/[。！？!?；;\r\n]+|(?<=\.)\s+|[,，]\s*(?=(?:然后|另外|接着|再|then\b|also\b))/iu)
    .map(clause => clause.split(REPORTED, 1)[0].trim())
    .filter(Boolean);
}

function skipsAdvisor(clause) {
  return SKIP.some(pattern => pattern.test(clause));
}

function isAdministration(clause) {
  return ADMIN_SUBJECT.test(clause) && ADMIN_ACTION.test(clause);
}

function classifyDesign(candidates) {
  const requestsAdvisor = clause => EXPLICIT[0].test(clause) || (EXPLICIT[1].test(clause) && CONSULT.test(clause));
  const designRequests = candidates.filter(clause => !FACT_OR_EXECUTION.test(clause) && !AGENT_CAPABILITY.test(clause) && (DESIGN_ACTION.test(clause) || requestsAdvisor(clause)));
  const scenes = SCENES.filter(([, pattern]) => designRequests.some(clause => pattern.test(clause))).map(([scene]) => scene);

  if (candidates.some(requestsAdvisor)) return { trigger: 'explicit', scenes, reason: 'named_advisor_request' };
  if (scenes.length) return { trigger: 'auto', scenes, reason: 'design_intent' };
  return { trigger: null, scenes: [], reason: 'no_design_intent' };
}

export function classifyIntent(text) {
  if (typeof text !== 'string' || !text.trim()) return { trigger: null, scenes: [], reason: 'empty_request' };
  const clauses = requestClauses(text);
  if (clauses.some(skipsAdvisor)) return { trigger: null, scenes: [], reason: 'user_skipped' };
  return classifyDesign(clauses.filter(clause => !isAdministration(clause)));
}

const HELIUM = String.raw`@?\b(?:gemini[ -]+(?:3[ -]+)?)?helium\b`;
const NEON = String.raw`@?\b(?:gemini[ -]+(?:4[ -]+)?)?neon(?:-high)?\b`;
const OTHER_EXECUTOR = String.raw`@?(?:(?:\bcodex\s*)?原生(?:子(?:智能体|代理)|执行端)?|\b(?:codex[ -]+native|native[ -]+(?:codex|subagents?))\b)`;

const NEGATED_PREFIX = /(?:不|不要|不用|无需|无须|不必|先不|暂不|先别|别|禁止|跳过|do not|don['’]t|never|without|skip)\s*(?:(?:允许|执行|进行|安排|做|再)\s*)?$/iu;

function providerRequest(provider) {
  return new RegExp(String.raw`(?:(?:交给|请(?:让)?|让|使用|用|委托(?:给)?|找|调用|点名|优先(?:用|使用)?)\s*|\b(?:ask|use|have|assign to|delegate to|call|consult)\s+)${provider}|^\s*${provider}(?=\s*[,，:：]|\s*(?:来|请|帮我|先|追踪|梳理|整理|查找|检索|归类|起草|拟定|设计|评审|修改|修复|开发|实现|重构)|\s+(?:please|trace|search|classify|draft|design|review)\b)`, 'giu');
}

function activeMatch(clause, pattern) {
  for (const match of clause.matchAll(pattern)) {
    if (!NEGATED_PREFIX.test(clause.slice(0, match.index))) return true;
  }
  return false;
}

const NAMED_HELIUM = providerRequest(HELIUM);
const NAMED_NEON = providerRequest(NEON);
const NAMED_OTHER = providerRequest(OTHER_EXECUTOR);
const NAMED_AGY = providerRequest(AGENT);
const EXECUTION_CAPABILITY = new RegExp(String.raw`^\s*(?:(?:can|could|does|is)\s+(?:${HELIUM}|${NEON})|(?:${HELIUM}|${NEON})\s*(?:能|可以|是否支持))`, 'iu');
const SKIP_EXECUTION = new RegExp(String.raw`(?:不|不要|不用|无需|无须|不必|先不|暂不|先别|别|(?<!(?:不要|别)\s*)跳过|关闭|禁用|禁止)\s*(?:再\s*)?(?:用|使用|调用)?\s*(?:${HELIUM}|自动(?:执行|派发)|外部执行|外发(?:资料|数据)?|转交外部)|\b(?:(?<!do not\s|don[\u0027\u2019]t\s)skip|disable|avoid|without|do not use|don['’]t use)\s+(?:${HELIUM}|automatic delegation|external execution)`, 'iu');

const RISK_COMMAND = /\b(?:svn\s+(?:commit|update|revert)|git\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f)|rm\s+-[a-z]*r[a-z]*f)\b/iu;
const HIGH_RISK_WORK = new RegExp(String.raw`${RISK_COMMAND.source}|(?:提交|推送|整树更新|全部回滚).{0,8}(?:仓库|工作副本|svn|git)|(?:部署|发布|访问|操作|修改|上线).{0,12}(?:生产|线上|正式环境)|(?:部署上线|上线部署|整树更新|启动\s*实机|实机启动|实机验证|触发运动|控制真实设备)|(?:删除|覆盖|清理).{0,10}(?:未跟踪|用户文件|二进制|母版|数据库|标定数据)|批量(?:删除|迁移).{0,10}(?:文件|目录|数据)|(?:改动|修改|调整).{0,8}(?:AGENTS\.md|全局配置|安全策略|标定数据|设备参数|权限)|\b(?:deploy|publish|write to|operate|reconfigure)\b.{0,32}\b(?:production|live (?:system|hardware)|real hardware)\b`, 'giu');
const FACT_QUESTION = /^(?:请\s*)?(?:什么是|何谓|如何使用|怎么用|我想知道|what (?:is|are|does)\b|how (?:do|does|can)\b|where (?:is|are)\b)|(?:是什么意思|是什么含义|在哪里|有哪些分类|如何分类\s*$)/iu;

const TRACE = /追踪|跟踪|梳理|整理|核对|追溯|串起|厘清|列出|还原|绘制|\b(?:trace|follow|map|check|list|document)\b/iu;
const CALL_CHAIN = /调用链|调用关系|调用路径|依赖链|\b(?:call (?:chain|graph|path)|dependency chain)\b/iu;
const ACROSS_FILES = /跨文件|跨模块|跨多个|多个(?:源码|文件|模块)|从.{1,35}到|全(?:部|链路|路径)|\b(?:cross[- ](?:file|module)|across|end[- ]to[- ]end|from .{1,45} to)\b/iu;
const SEARCH = /查找|查出|找出|查一下|查询|检索|搜索|扫描|收集|搜集|枚举|汇总|列出|定位|\b(?:find|search|scan|locate|collect|enumerate|list)\b/iu;
const BATCH = /批量|全部|所有|逐(?:条|个|一|文件)|多(?:个|份|处|项|个模块)|跨(?:文件|模块)|\b(?:all|every|batch|across|multiple|several)\b/iu;
const SEARCH_OUTPUT = /清单|列表|表格|路径|行号|位置|出处|证据|结果|对照|汇总|\b(?:list|table|report|summari[sz]e|paths?|locations?|line numbers?|citations?|evidence|results?)\b/iu;
const TEST_DESIGN = /设计|拟定|起草|编写|列出|给出|准备|生成|构造|整理|\b(?:design|draft|write|list|prepare|create|propose|organi[sz]e)\b/iu;
const TEST_ARTIFACT = /测试(?:设计|用例|矩阵|方案|计划|步骤|场景|数据)|验收用例|回归用例|\b(?:(?:test|regression) (?:cases?|matrix|plans?|scenarios?|fixtures?)|test design)\b/iu;
const OFFLINE_TEST = /离线|回归|单元|合成|模拟|边界|预期(?:结果|输出)|测试矩阵|\b(?:offline|regression|units?|synthetic|simulat\w*|mock\w*|edge cases?|test matrix)\b/iu;
const CATEGORIZE = /归类|分类(?!器|算法|模型|体系|方法|标签|表|号|标准)|分组|去重|整理.{1,24}(?:清单|表格|索引)|(?:^|\b(?:please|to|then|also|and|(?:can|could) you|help (?:me|us))\s+)\s*(?:categori[sz]e|classify|group|sort|deduplicate|index)\b/iu;
const DOCUMENT = /(?:起草|草拟|拟写|写|编写|撰写|整理(?:成)?).{0,30}(?:文档|手册|说明|指南|交接记录|开发手记|发布说明)|(?:给我|给出|拟一份).{0,16}(?:文档|手册|说明|指南).{0,10}(?:初稿|草案)|\b(?:draft|write|prepare)\b.{0,45}\b(?:documentation|documents?|guides?|manuals?|handovers?|release notes)\b/iu;
const PATCH_PROPOSAL = /(?:修改|改动|修复|补丁)(?:提案|方案|建议|草案)|(?:拟.*|提出|建议|给出).{0,18}(?:补丁|diff)|\b(?:propos(?:e|al for)|draft|suggest)\b.{0,35}\b(?:patch|fix|change|diff)\b/iu;
const LIMITED_PATCH = /小范围|局部|最小|受限|仅限|单文件|一个文件|只.{0,8}(?:函数|文件)|\b(?:small|minimal|localized|limited|single[- ]file|one (?:file|function))\b/iu;

// 识别任务不代表写权限。否定和只读语境跨分句生效，受信宿主再核对任务凭证。
const READ_ONLY = /请勿|勿改|只分析|只评审|只讨论|只读|仅.{0,3}(?:分析|评审|讨论|建议)|不要|不得|别改|不(?:要|能|用|可|允许|会|得)?(?:修改|改动|开发|实现|修复|写入|落盘)|暂不|禁止|先别|无需|如何|是否|怎么|为什么|提案|方案|草案|建议|[?？]|\b(?:read.only|do not|don't|without|review only|how to|proposal)\b/iu;
const MODULE_WORK = /(?:修复|修改|实现|改动|开发|新增|重构).{0,36}(?:模块|组件|源码|源文件|\.cpp\b|\.inl\b)|(?:模块|组件|源码|源文件).{0,24}(?:修复|修改|实现|开发|新增|改动)|\b(?:fix|implement|modify|develop)\b.{0,48}\b(?:module|component|source|cpp)\b/iu;
function executionRole(clause, nextClause, mayWrite) {
  if (FACT_QUESTION.test(clause)) return null;
  if (PATCH_PROPOSAL.test(clause) && LIMITED_PATCH.test(clause)) return 'fixer';
  if (TEST_DESIGN.test(clause) && TEST_ARTIFACT.test(clause) && OFFLINE_TEST.test(clause)) return 'tester';
  if ((TRACE.test(clause) && CALL_CHAIN.test(clause) && ACROSS_FILES.test(clause)) ||
      (SEARCH.test(clause) && BATCH.test(clause) && (SEARCH_OUTPUT.test(clause) || SEARCH_OUTPUT.test(nextClause ?? '')))) return 'explorer';
  if (CATEGORIZE.test(clause) || DOCUMENT.test(clause)) return 'librarian';
  if (mayWrite && MODULE_WORK.test(clause)) return 'developer';
  return null;
}

export function classifyWork(text) {
  const noWork = reason => ({ purpose: null, trigger: null, role: null, scenes: [], reason });
  if (typeof text !== 'string' || !text.trim()) return noWork('empty_request');
  const clauses = requestClauses(text, true);
  if (clauses.some(clause => skipsAdvisor(clause) || SKIP_EXECUTION.test(clause))) return noWork('user_skipped');
  if (clauses.some(clause => activeMatch(clause, NAMED_OTHER))) return noWork('named_other_executor');
  if (clauses.some(clause => activeMatch(clause, HIGH_RISK_WORK))) return noWork('high_risk_work');

  const candidates = clauses.filter(clause => !isAdministration(clause) && !AGENT_CAPABILITY.test(clause) && !EXECUTION_CAPABILITY.test(clause));
  // 点名润色优先于咨询。纯粹的表达偏好由主控本地执行。
  if(candidates.some(clause=>(activeMatch(clause,NAMED_NEON)||activeMatch(clause,NAMED_AGY)) &&
    /润色|精简(?:以下|这段|回复|表述)|改写(?:以下|这段|回复|表述)|优化(?:一下|下)?(?:回复|表述|表达|排版)|图文改写|polish (?:my|the|this) (?:draft|reply)/iu.test(clause))){
    return {purpose:'edit',trigger:'explicit',role:null,scenes:[],reason:'named_editor_request'};
  }
  const mayWrite = !READ_ONLY.test(text) && !clauses.some(c => isAdministration(c));
  const classified = candidates.map((clause, index) => ({ clause, role: executionRole(clause, candidates[index + 1], mayWrite) }));
  const execution = classified.find(({ role, clause }) => role && activeMatch(clause, NAMED_HELIUM)) ?? classified.find(({ role }) => role);
  if(execution?.role==='developer'){
    const consultations=candidates.filter(c=>activeMatch(c,NAMED_NEON));
    if(consultations.length){
      const advisory=classifyDesign(consultations.filter(c=>c!==execution.clause));
      if(advisory.trigger)return {purpose:'consult',role:null,...advisory,trigger:'explicit'};
      return noWork('named_model_mismatch');
    }
    if(classified.some(c=>c!==execution&&(activeMatch(c.clause,NAMED_HELIUM)||activeMatch(c.clause,NAMED_AGY))))
      return noWork('mixed_executor_request');
  }
  const namedHelium = candidates.some(clause => activeMatch(clause, NAMED_HELIUM));
  const explicit = namedHelium || candidates.some(clause => activeMatch(clause, NAMED_AGY));
  const executionWork = () => ({
    purpose: 'execute', trigger: explicit ? 'explicit' : 'auto', role: execution.role, scenes: [],
    reason: explicit ? 'named_executor_request' : 'execution_intent',
  });
  if (namedHelium) return execution ? executionWork() : noWork('unsupported_execution_intent');

  const designClauses = classified.filter(({ role, clause }) => !role || activeMatch(clause, NAMED_NEON)).map(({ clause }) => clause);
  const design = classifyDesign(designClauses);
  if (design.trigger) {
    if (designClauses.some(clause => activeMatch(clause, NAMED_NEON))) {
      return { purpose: 'consult', trigger: 'explicit', role: null, scenes: design.scenes, reason: 'named_advisor_request' };
    }
    return { purpose: 'consult', role: null, ...design };
  }
  return execution ? executionWork() : noWork('no_work_intent');
}

// Only infer depth from the current request. Do not inspect file contents or grant access here.
export function materialIntent(intent,scene) {
  const s=requestClauses(intent??'').join(' ');
  const answer=(mode,reason,explicit=false)=>({mode,reason,explicit});
  if(/(?:只|仅)(?:要|使用|用|发|看|给|提供|传|需要?|依据|基于|允许)?(?:公开|抽象|问题)?(?:摘要|简述)(?!\s*(?:\+|加|和|与)\s*关键)|(?:无需|不必|不用|禁止|不要|别|不)(?:发送|提供|附带|传|读取|读|看|使用)?(?:任何|项目|工程)?原文|\b(?:summary only|only (?:the )?(?:brief|summary)|no (?:files|original text))\b/iu.test(s))
    return answer('summary','summary_requested',true);
  if(/摘要\s*(?:\+|加|和|与|配合)\s*关键|关键(?:段落|行段|原文|片段)|(?:不要|不必|无需|不需要|不用|禁止|不)(?:读取|阅读|读|提供|附带|发送|发|看|通读)?(?:全文|完整原文|全篇)|\b(?:key (?:excerpts?|passages?)|excerpts? only)\b/iu.test(s))
    return answer('key','excerpts_requested',true);
  if(/全文|完整(?:的)?原文|完整(?:阅读|审阅|评审|审查)|通读|全篇|逐(?:条|段|页|行|章)(?:核对|阅读|复核|检查|审查|评审|比对)|(?:阅读|读完|看完|审阅).{0,15}原文|\b(?:full (?:text|document|source)|read (?:the )?(?:whole|entire)|line.by.line)\b/iu.test(s))
    return answer('full','full_requested',true);
  const review=/评审|审查|审阅|复核|查漏|核验.{0,10}(?:方案|文档)|找出.{0,6}(?:遗漏|矛盾)|一致性检查|交叉核对|review|audit/iu.test(s);
  const artifact=/方案|文档|规范|说明书|设计稿|计划|原文|报告|协议|提案|proposal|document|plan|specification/iu.test(s);
  if(review&&artifact)return answer('full','document_review');
  if(/源码|代码|调用链|截图|设计稿|现有|目前的|基于已有|当前项目|原文|日志|约束|架构选型|技术路线|架构取舍|依赖关系|对照|比较.{0,15}架构|screenshot|source code|codebase|existing (?:design|project)/iu.test(s))
    return answer('key','grounded_comparison');
  if(scene==='creative'||/脑暴|发散|创意|从零|初步|头脑风暴|brainstorm|ideat/iu.test(s))
    return answer('summary','early_ideas');
  if(scene==='architecture'||/架构|模块边界|技术选型|architectur/iu.test(s))
    return answer('key','architecture');
  return answer('summary','general_advice');
}
