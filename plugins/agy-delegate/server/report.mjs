import { failure, roles, skipReasons } from './policy.mjs';
import { routePolicies } from './metrics.mjs';
import { models } from './settings.mjs';

import { externalOwners } from './edition.mjs';
const owners = ['antigravity', ...externalOwners];
const purposes = ['consult', 'execute', 'edit'];
const triggers = ['auto', 'explicit'];
const recommendations = ['antigravity', 'standard', 'none', 'claimed'];
const statuses = ['completed', 'failed', 'cancelled', 'expired', 'unconfirmed', 'released', 'rejected'];
const types = ['preview', 'claim', 'sent', 'finish', 'skip'];
const routingRecommendations = ['antigravity', 'standard', 'none'];
const rollouts = ['legacy', 'shadow', 'dynamic'];
const grades = ['A', 'B', 'C', 'D'];
const modelIds = models.flatMap(model => [
  model.value, ...model.efforts.map(effort => model.value + '-' + effort.value),
]);
const quotaSegmentLimit = 8;
const codexResetToleranceMs = 2_000;

const isAmount = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const isKnown = (values, value) => values.includes(value);
const count = (rows, predicate) => rows.reduce((total, row) => total + Number(predicate(row)), 0);
const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const byKey = (keys, get) => Object.fromEntries(keys.map(key => [key, get(key)]));
const roundOf = event => Number.isSafeInteger(event.round) && event.round > 0 ? event.round : 1;

function group(rows, keyFor) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function metric(rows, get) {
  const values = rows.map(get).filter(isAmount);
  const total = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  return { observed: values.length, total, mean: values.length ? total / values.length : null };
}

function observation(rows, field) {
  const reported = rows.filter(row => typeof row?.[field] === 'boolean');
  const yes = count(reported, row => row[field]);
  return {
    reported: reported.length,
    yes: reported.length ? yes : null,
    rate: ratio(yes, reported.length),
  };
}

function latestFeedback(rows, to, syntheticIds) {
  const revisions = new Map();
  for (const row of rows) {
    if (!isId(row?.requestId) || !isTime(row.at) || row.at >= to ||
        syntheticIds.has(row.requestId) || !isKnown(grades, row.grade)) continue;
    if (!revisions.has(row.requestId) || row.at >= revisions.get(row.requestId).at) {
      revisions.set(row.requestId, row);
    }
  }
  return revisions;
}

function roundsFor(events) {
  const stageEvents = events.filter(row => row.type === 'sent' || row.type === 'finish');
  const ownerRounds = group(stageEvents, row => JSON.stringify([row.owner, roundOf(row)]));
  const rounds = [];
  for (const ownerRound of ownerRounds.values()) {
    const ids = new Set(ownerRound.map(row => row.taskId).filter(isId));
    const defaultId = ids.size === 1 ? ids.values().next().value : undefined;
    for (const attempt of group(ownerRound, row => isId(row.taskId) ? row.taskId : defaultId).values()) {
      const sent = attempt.find(row => row.type === 'sent');
      const finish = attempt.findLast(row => row.type === 'finish' && isKnown(statuses, row.status) &&
        (!sent || row.at >= sent.at));
      if (sent || finish) rounds.push({ sent, finish });
    }
  }
  return rounds.sort((a, b) => (a.sent ?? a.finish).at - (b.sent ?? b.finish).at);
}

function summarizeRequest(events, feedback, from) {
  const preview = events.find(row => row.type === 'preview' && row.at >= from);
  const firstPreview = events.find(row => row.type === 'preview' &&
    row.recommended !== 'claimed' && isKnown(recommendations, row.recommended)) ?? preview;
  const claim = events.findLast(row => row.type === 'claim');
  const rounds = roundsFor(events);
  const sentRounds = rounds.filter(round => round.sent);
  const first = sentRounds[0];
  const last = sentRounds.at(-1);
  const unsentFinish = rounds.filter(round => !round.sent).map(round => round.finish)
    .sort((a, b) => a.at - b.at).at(-1);
  const finish = last ? last.finish : unsentFinish;
  const status = finish?.status === 'completed' && !last ? null : finish?.status ?? null;
  const attribution = [last?.sent, finish, claim, firstPreview];
  const classify = (field, allowed) =>
    attribution.find(row => isKnown(allowed, row?.[field]))?.[field] ?? 'unknown';
  const firstFinishObserved = first?.finish?.at >= from && first.finish.status !== 'released';
  return {
    preview: Boolean(preview),
    recommendation: firstPreview?.recommended,
    claimed: events.some(row => row.type === 'claim' && row.at >= from),
    submitted: sentRounds.some(round => round.sent.at >= from),
    closed: finish?.at >= from,
    status: finish?.at >= from ? status : null,
    pending: Boolean(last && !last.finish),
    reportedWithoutSend: !last && finish?.at >= from && finish.status === 'completed',
    firstFinishObserved,
    firstRoundCompleted: firstFinishObserved && first.finish.status === 'completed',
    feedback: first?.finish && feedback?.at >= first.finish.at ? feedback : undefined,
    owner: classify('owner', owners),
    role: classify('role', roles),
    trigger: classify('trigger', triggers),
    purpose: classify('purpose', purposes),
    model: [finish, last?.sent].find(row => isKnown(modelIds, row?.model))?.model ?? 'unknown',
    hasSendEvidence: Boolean(last),
    guard: finish?.at >= from ? finish.guard : undefined,
    guardReason: finish?.at >= from ? finish.guardReason : undefined,
    editMode:finish?.editMode,warmed:finish?.warmed,warmLeadMs:finish?.warmLeadMs,
    prepareMs:finish?.prepareMs,replyMs:finish?.replyMs,submitMs:finish?.submitMs,spanMs:finish?.spanMs,
    errorCode: finish?.at >= from ? finish.errorCode : undefined,
    firstRoundMs: firstFinishObserved ? first.finish.elapsedMs : undefined,
    elapsedMs: last?.finish?.at >= from ? last.finish.at - first.sent.at : undefined,
    // Per-request totals require a measurement for every submitted round.
    usage: byKey(['tokens', 'inputChars', 'outputChars'], key => {
      if (!sentRounds.length || !last.finish || last.finish.at < from) return null;
      const values = sentRounds.map(round => round.finish?.[key] ?? round.sent[key]);
      return values.every(isAmount) ? values.reduce((sum, value) => sum + value, 0) : null;
    }),
  };
}

function lifecycle(rows) {
  const seen = key => count(rows, row => row[key] === true);
  const terminal = byKey(statuses, status => count(rows, row => row.status === status));
  return {
    requests: rows.length,
    previewed: seen('preview'),
    claimed: seen('claimed'),
    submitted: seen('submitted'),
    closed: seen('closed'),
    ...terminal,
    pending: seen('pending'),
    completedWithoutSendEvidence: seen('reportedWithoutSend'),
  };
}

function quality(rows) {
  const eligible = rows.filter(row => row.firstFinishObserved);
  const reported = eligible.map(row => row.feedback).filter(Boolean);
  const gradeCounts = byKey(grades, grade => reported.length ? count(reported, row => row.grade === grade) : null);
  const usable = reported.length ? gradeCounts.A + gradeCounts.B : null;
  return {
    eligible: eligible.length,
    firstRoundCompleted: eligible.length ? count(eligible, row => row.firstRoundCompleted) : null,
    reported: reported.length,
    coverage: ratio(reported.length, eligible.length),
    grades: gradeCounts,
    usableRateAmongReviewed: ratio(usable, reported.length),
    criticalErrors: observation(reported, 'criticalError'),
    scopeViolations: observation(reported, 'scopeViolation'),
    duplicateDispatch: observation(reported, 'duplicate'),
    takeover: observation(reported, 'takeover'),
  };
}

const feedbackCostFields = ['reviewMs', 'reviewTokens', 'reworkCount', 'reworkMs', 'reworkTokens'];

function costs(rows) {
  const eligible = rows.filter(row => row.firstFinishObserved || row.closed && row.elapsedMs !== undefined);
  const reported = eligible.map(row => row.feedback).filter(Boolean);
  return {
    eligible: eligible.length,
    ...byKey(feedbackCostFields, key => metric(reported, row => row[key])),
    elapsedMs: metric(eligible, row => row.elapsedMs),
    firstRoundMs: metric(eligible, row => row.firstRoundMs),
    usage: byKey(['tokens', 'inputChars', 'outputChars'], key => metric(eligible, row => row.usage[key])),
  };
}

function summarizeRouting(events, feedback, from) {
  const preview = events.find(row => row.type === 'preview' && row.purpose === 'execute' &&
    row.trigger === 'auto' && isKnown(routingRecommendations, row.recommended));
  if (!preview || preview.at < from) return null;

  const subsequent = events.filter(row => row.at >= preview.at && (row.purpose === 'execute' || row.purpose == null));
  const request = summarizeRequest(subsequent, feedback, preview.at);
  const selection = subsequent.findLast(row => row.type === 'claim' && isKnown(owners, row.owner))?.owner;
  const actualOwner = subsequent.findLast(row => row.type === 'sent' && isKnown(owners, row.owner))?.owner;
  const destination = actualOwner ?? selection;
  const rerouted = destination && (preview.recommended === 'antigravity' && destination !== 'antigravity' ||
    preview.recommended === 'standard' && destination === 'antigravity');
  const skip = !request.hasSendEvidence && subsequent.findLast(row => row.type === 'skip' &&
    isKnown(skipReasons, row.skipReason));
  return {
    ...request, preview,
    role: isKnown(roles, preview.role) ? preview.role : 'unknown',
    selection, actualOwner, rerouted: Boolean(rerouted),
    skipRecorded: Boolean(skip),
    notSentReason: request.hasSendEvidence ? null : skip?.skipReason ?? 'unknown',
  };
}

function routingReport(rows) {
  const summarize = rows => ({
    previewed: rows.length,
    recommendations: byKey(routingRecommendations, recommendation =>
      count(rows, row => row.preview.recommended === recommendation)),
    claimed: count(rows, row => row.claimed),
    rerouted: count(rows, row => row.rerouted),
    sent: count(rows, row => row.hasSendEvidence),
    completed: count(rows, row => row.status === 'completed'),
    adoption: observation(rows.filter(row => row.firstFinishObserved).map(row => row.feedback), 'adopted'),
  });
  const shadow = rows.filter(row => isKnown(routingRecommendations, row.preview.shadowRecommended));
  const validShare = share => Number.isInteger(share) && share >= 0 && share <= 100 ? share : null;
  const byOwner = (key, stage) => byKey([...owners, 'unknown'], owner =>
    count(rows, row => row[stage] && (row[key] ?? 'unknown') === owner));
  return {
    ...summarize(rows),
    claimedBy: byOwner('selection', 'claimed'),
    sentBy: byOwner('actualOwner', 'hasSendEvidence'),
    notSent: count(rows, row => !row.hasSendEvidence),
    skipReceipts: count(rows, row => row.skipRecorded),
    notSentReasons: byKey(skipReasons, reason => count(rows, row => row.notSentReason === reason)),
    rollout: byKey(rollouts, rollout => count(rows, row => (row.preview.rollout ?? 'legacy') === rollout)),
    policy: byKey([...routePolicies, 'unknown'], policy => count(rows, row => {
      const observed = isKnown(routePolicies, row.preview.policy) ? row.preview.policy : 'unknown';
      return observed === policy;
    })),
    sharePercent: metric(rows, row => validShare(row.preview.share)),
    shadow: {
      previewed: shadow.length,
      recommendations: byKey(routingRecommendations, recommendation =>
        count(shadow, row => row.preview.shadowRecommended === recommendation)),
      changedRecommendation: count(shadow, row => row.preview.shadowRecommended !== row.preview.recommended),
      policy: byKey(routePolicies, policy => count(shadow, row => row.preview.shadowPolicy === policy)),
      sharePercent: metric(shadow, row => validShare(row.preview.shadowShare)),
    },
    actualCost: costs(rows),
    byRole: byKey([...roles, 'unknown'], role => summarize(rows.filter(row => row.role === role))),
  };
}

function pairedEditObservations(editFeedback, requests, key) {
  // Each source request contributes one paired comparison, even after repeated edits.
  const observed = editFeedback.slice().sort((a, b) => b.at - a.at)
    .filter(row => requests.get(row.parentRequestId)?.purpose !== 'edit' &&
      isAmount(row[key]) && isAmount(requests.get(row.parentRequestId)?.feedback?.[key]));
  const pairs = [...group(observed, row => row.parentRequestId).values()].map(rows => rows[0]);
  if (!pairs.length) return { observed: 0, meanParentMinusEdit: null };
  const delta = pairs.reduce((sum, edit) => sum + requests.get(edit.parentRequestId).feedback[key] - edit[key], 0);
  return { observed: pairs.length, meanParentMinusEdit: delta / pairs.length };
}

function reasonCounts(rows,key) {
  const counts=new Map();
  for(const row of rows){
    const value=row[key];
    if(typeof value==='string'&&/^[a-zA-Z_]{2,64}$/.test(value))counts.set(value,(counts.get(value)??0)+1);
  }
  return Object.fromEntries([...counts].sort((a,b)=>b[1]-a[1]).slice(0,24));
}
function durations(rows,key){
  const values=rows.map(r=>r[key]).filter(isAmount).sort((a,b)=>a-b);
  const middle=Math.floor(values.length/2);
  return {...metric(rows,r=>r[key]),median:values.length?(values[middle]+values[Math.floor((values.length-1)/2)])/2:null};
}
function editBreakdown(rows){
  return {count:rows.length,guardPassed:count(rows,r=>r.guard==='pass'),
    adopted:observation(rows.map(r=>r.feedback).filter(Boolean),'adopted'),
    prepareMs:metric(rows,r=>r.prepareMs),replyMs:metric(rows,r=>r.replyMs),
    submitMs:durations(rows,'submitMs'),spanMs:durations(rows,'spanMs'),
    tokens:metric(rows,r=>r.usage.tokens),warmLeadMs:metric(rows.filter(r=>r.warmed),r=>r.warmLeadMs)};
}
function edits(rows, requests) {
  const closed = rows.filter(row => row.closed);
  const reported = closed.map(row => row.feedback).filter(Boolean);
  const guardObserved = closed.filter(row => row.guard === 'pass' || row.guard === 'fallback');
  const paired = closed.filter(row => row.usage.inputChars > 0 && isAmount(row.usage.outputChars));
  const candidateReduction = paired.map(row => 1 - row.usage.outputChars / row.usage.inputChars);
  const deliveredReduction = paired.flatMap((row, index) => row.guard === 'pass' ? [candidateReduction[index]] :
    row.guard === 'fallback' ? [0] : []);
  const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  return {
    ...lifecycle(rows),
    guardObserved: guardObserved.length,
    guardReasons:reasonCounts(guardObserved,'guardReason'),
    byEffort:byKey(['medium','high'],e=>editBreakdown(closed.filter(r=>r.model==='gemini-4-neon-'+e))),
    byMode:byKey(['layout','rewrite'],m=>editBreakdown(closed.filter(r=>r.editMode===m))),
    prewarmed:editBreakdown(closed.filter(r=>r.warmed===true)),
    cold:editBreakdown(closed.filter(r=>r.warmed===false)),
    guardPassed: guardObserved.length ? count(guardObserved, row => row.guard === 'pass') : null,
    guardFallback: guardObserved.length ? count(guardObserved, row => row.guard === 'fallback') : null,
    guardRejectedOutput: guardObserved.length ? count(guardObserved, row => row.guard === 'fallback' &&
      row.status === 'completed') : null,
    adoption: observation(reported, 'adopted'),
    readingMs: metric(reported, row => row.readingMs),
    clarifications: metric(reported, row => row.clarifications),
    elapsedMs: metric(closed, row => row.elapsedMs),
    usage: byKey(['inputChars', 'outputChars', 'tokens'], key => metric(closed, row => row.usage[key])),
    compression: {
      candidateObserved: candidateReduction.length,
      meanCandidateReduction: mean(candidateReduction),
      deliveredObserved: deliveredReduction.length,
      meanDeliveredReduction: mean(deliveredReduction),
    },
    parentComparisons: byKey(['readingMs', 'clarifications'], key => pairedEditObservations(reported, requests, key)),
  };
}

function quotaPoint(sample, name) {
  const window = sample[name];
  const remainingPercent = window?.remainingPercent;
  const resetAt = window?.resetAt;
  return {
    at: sample.observedAt,
    remainingPercent: isAmount(remainingPercent) && remainingPercent <= 100 ? remainingPercent : null,
    resetAt: isTime(resetAt) ? resetAt : null,
  };
}

function validQuotaPoint(point) {
  return point?.remainingPercent != null && point.resetAt != null && point.resetAt > point.at;
}

function quotaBoundary(previous, point, firstResetAt, earliestResetAt, toleranceMs) {
  if (point.remainingPercent === null) return 'unavailable';
  if (point.resetAt === null) return 'unknown_reset';
  if (point.resetAt <= point.at) return 'stale_reset';
  if (!previous) return 'initial';
  if (!validQuotaPoint(previous)) return 'after_gap';
  if (point.at >= earliestResetAt) {
    return point.at >= previous.resetAt && point.resetAt - previous.resetAt > toleranceMs
      ? 'reset_crossed' : 'reset_boundary_uncertain';
  }
  if (Math.abs(firstResetAt - point.resetAt) > toleranceMs ||
      Math.abs(previous.resetAt - point.resetAt) > toleranceMs) return 'reset_changed';
  return point.remainingPercent > previous.remainingPercent ? 'remaining_increased' : null;
}

function quotaWindow(samples, name, toleranceMs) {
  const points = [...group(samples, row => row.observedAt).values()].map(rows => {
    const first = quotaPoint(rows[0], name);
    const conflict = rows.some(row => {
      const point = quotaPoint(row, name);
      return (point.remainingPercent !== first.remainingPercent || point.resetAt !== first.resetAt);
    });
    return conflict ? { ...first, remainingPercent: null, resetAt: null } : first;
  }).sort((a, b) => a.at - b.at);

  const segments = [];
  let previous;
  let earliestResetAt;
  let lastValid;
  let validReadings = 0;
  let comparisons = 0;
  let maxObservationGapMs = null;
  for (const point of points) {
    if (validQuotaPoint(point)) {
      validReadings += 1;
      if (lastValid) maxObservationGapMs = Math.max(maxObservationGapMs ?? 0, point.at - lastValid.at);
      lastValid = point;
    }
    const boundary = quotaBoundary(previous, point, segments.at(-1)?.resetAt, earliestResetAt, toleranceMs);
    if (boundary) {
      earliestResetAt = point.resetAt;
      segments.push({
        reason: boundary, resetAt: point.resetAt, from: point.at, to: point.at,
        readings: 1, startRemainingPercent: point.remainingPercent,
        endRemainingPercent: point.remainingPercent, decreasePoints: null,
      });
    } else {
      const segment = segments.at(-1);
      earliestResetAt = Math.min(earliestResetAt, point.resetAt);
      segment.to = point.at;
      segment.readings += 1;
      segment.endRemainingPercent = point.remainingPercent;
      segment.decreasePoints = segment.startRemainingPercent - point.remainingPercent;
      comparisons += 1;
    }
    previous = point;
  }
  return {
    readings: points.length,
    validReadings,
    maxObservationGapMs,
    comparisons,
    latest: points.at(-1) ?? null,
    omittedSegments: Math.max(0, segments.length - quotaSegmentLimit),
    segments: segments.slice(-quotaSegmentLimit),
  };
}

function heliumReport(rows) {
  const helium = rows.filter(row => row.purpose === 'execute' && row.owner === 'antigravity' &&
    row.hasSendEvidence && (row.model === 'gemini-helium' || row.model.startsWith('gemini-helium-')));
  const grouped = group(helium, row => row.role);
  return {
    ...lifecycle(helium),
    quality: quality(helium),
    cost: costs(helium),
    byRole: byKey([...roles, 'unknown'], role => {
      const rows = grouped.get(role) ?? [];
      const { submitted, completed, failed } = lifecycle(rows);
      const { eligible, reported, coverage, grades } = quality(rows);
      const { reviewMs, reworkMs, elapsedMs } = costs(rows);
      return { submitted, completed, failed, eligible, reported, coverage, grades, reviewMs, reworkMs, elapsedMs };
    }),
  };
}

export function buildReport({ events = [], feedback = [], samples = [] } = {}, { from, to } = {}) {
  if (!isTime(from) || !isTime(to) || from >= to) throw failure('INVALID_REPORT_RANGE');
  const syntheticIds = new Set([...events, ...feedback].filter(row => row?.synthetic === true).map(row => row.requestId));
  const validEvents = events.filter(row => isId(row?.requestId) && isTime(row.at) && row.at < to &&
    isKnown(types, row.type) && !syntheticIds.has(row.requestId)).sort((a, b) => a.at - b.at);
  const revisions = latestFeedback(feedback, to, syntheticIds);
  const requests = new Map();
  const active = [];
  const automatic = [];
  for (const [id, history] of group(validEvents, row => row.requestId)) {
    const feedback = revisions.get(id);
    const routing = summarizeRouting(history, feedback, from);
    if (routing) automatic.push(routing);
    const lifecycleEvents = history.filter(row => row.type !== 'skip');
    if (!lifecycleEvents.length) continue;
    const request = summarizeRequest(lifecycleEvents, feedback, from);
    requests.set(id, request);
    if (lifecycleEvents.at(-1).at >= from) active.push(request);
  }
  const groups = (field, labels, summarize) => {
    const rows = group(active, row => row[field]);
    return byKey([...labels, 'unknown'], key => summarize(rows.get(key) ?? []));
  };
  const inRangeSamples = samples.filter(row => row && row.synthetic !== true &&
    isTime(row.observedAt) && row.observedAt >= from && row.observedAt < to);
  return {
    version: 1,
    interval: { from, to },
    traffic: {
      ...lifecycle(active),
      failureReasons:reasonCounts(active,'errorCode'),
      recommendations: byKey(recommendations, key => count(active, row => row.preview && row.recommendation === key)),
      byOwner: groups('owner', owners, lifecycle),
      byRole: groups('role', roles, lifecycle),
      byTrigger: groups('trigger', triggers, lifecycle),
      byPurpose: groups('purpose', purposes, lifecycle),
      byModel: groups('model', modelIds, rows => ({
        submitted: count(rows, row => row.submitted),
        completed: count(rows, row => row.status === 'completed'),
      })),
    },
    quality: {
      ...quality(active),
      byOwner: groups('owner', owners, quality),
      byRole: groups('role', roles, rows => {
        const { eligible, reported, coverage, grades } = quality(rows);
        return { eligible, reported, coverage, grades };
      }),
    },
    cost: { ...costs(active), byOwner: groups('owner', owners, costs) },
    helium: heliumReport(active),
    routing: routingReport(automatic),
    edit: edits(active.filter(row => row.purpose === 'edit'), requests),
    quota: byKey(['codex', 'gemini'], provider => {
      const observed = inRangeSamples.filter(row => row.provider === provider);
      const tolerance = provider === 'codex' ? codexResetToleranceMs : 0;
      return byKey(['weekly', 'fiveHour'], name => quotaWindow(observed, name, tolerance));
    }),
    limitations: [
      '区间含起点、不含终点。流量中的发送和结案分别按阶段时间统计。',
      '自动执行按区间内首次预判分组，计入截止前有回执的阶段。未见发送回执也未记录原因时计入未知。',
      '首轮反馈取截止前的最后一次修订。早于保留期的记录可能缺失，成本只汇总已提供的观测值。',
      '额度为账号窗口内的观测变化，含其他活动且受采样间隔影响。编辑配对差值仅为描述性观测。',
    ],
  };
}
