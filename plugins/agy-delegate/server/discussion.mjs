import { failure } from './policy.mjs';
import { internalNames } from './edition.mjs';
import { classifyIntent } from './route.mjs';

// 仅允许可公开的抽象摘要。过滤器是额外拦截，不能代替宿主判断资料范围。
const privateMarkers = /(?:[a-z]:[\\/]|\\\\|(?:https?|ftp|file):\/\/|\/(?:home|etc|users|mnt|var)\/|\b[\w.-]+\.(?:cpp|hpp|h|inl|sln|vcxproj|ini|pem|pfx|key|env|log|json|xml|png|jpe?g)\b|[\w.-]+@[\w.-]+\.\w+|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:password|api[-_ ]?key|secret|token|密码|密钥|口令)\s*[:=：]|bearer\s+\S+|BEGIN [\w ]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{10,}|[a-zA-Z0-9+/=_-]{48,}|\x60{3}|#include)/iu;
export function checkBrief(args) {
  if (args.attachmentRefs?.length) throw failure('ATTACHMENT_NOT_AUTHORIZED');
  const text=[args.question,...(args.constraints??[])].join('\n').normalize('NFKC');
  if (text.length>1800 || text.split('\n').length>12 || privateMarkers.test(text) || internalNames.test(text)) throw failure('PUBLIC_BRIEF_REQUIRED');
  const route=classifyIntent(args.question);
  if (route.reason==='user_skipped') throw failure('USER_SKIPPED');
  if (args.purpose!=='execute' && args.purpose!=='edit' && args.trigger==='auto' && !args.scene && !route.scenes.length) throw failure('DESIGN_SCENE_REQUIRED');
}

export function discussionScope(args) {
  if (args.workspaceRef!=='Discussion' || args.scopeRef!=='public-brief') throw failure('SCOPE_DENIED');
  checkBrief(args);
  let revoked=false;
  const grant=Object.freeze({
    discussion:true,
    check(){ if (revoked) throw failure('AUTH_REVOKED'); },
    resolveAttachment(){ throw failure('ATTACHMENT_NOT_AUTHORIZED'); },
  });
  const evidence={
    revoke(){ revoked=true; },
    invoke(){ throw failure('EVIDENCE_CLOSED'); },
    stats(){ return {calls:0,bytes:0,revoked}; },
    citations(){ return []; },
  };
  return {grant,evidence};
}
