import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { allocate, Ledger, Quotas } from '../plugins/agy-delegate/server/dispatch.mjs';
import { Metrics } from '../plugins/agy-delegate/server/metrics.mjs';
import { Monitor } from '../plugins/agy-delegate/server/monitor.mjs';
import { buildReport } from '../plugins/agy-delegate/server/report.mjs';
import { profileDefaults } from '../plugins/agy-delegate/server/settings.mjs';

const time = 2_000_000_400_000;
const hour = 3_600_000;
const dynamic = {
  ...profileDefaults, autoExecute: true, quotaRouting: true, reservePercent: 19, rollout: 'dynamic',
  enabledRoles: ['explorer', 'librarian', 'tester', 'fixer', 'developer'],
};
const window = (remainingPercent, hours) => ({ remainingPercent, resetAt: time + hours * hour });
const quota = (weekly, fiveHour = weekly, options = {}) => ({
  gemini: { observedAt: time, weekly: window(weekly, options.weekHours ?? 48), fiveHour: window(fiveHour, 3) },
  codex: { observedAt: time, weekly: window(7, 48), fiveHour: window(7, 3) },
  dailyUse: options.dailyUse,
});
const choose = (options = {}) => allocate({
  profile: dynamic, requestId: 'route-stable', trigger: 'auto', role: 'tester', quota: quota(100), now: time, ...options,
});

test('dynamic allocation uses the stricter quota window, user reserve and exact tier boundaries', () => {
  for (const [left, share] of [[19, 0], [20, 20], [39, 20], [40, 50], [59, 50], [60, 70], [79, 70], [80, 85], [100, 85]]) {
    assert.equal(choose({ quota: quota(100, left), role: 'explorer' }).share, share);
    assert.equal(choose({ quota: quota(left, 100), role: 'librarian' }).share, share);
  }
  assert.equal(choose({ quota: quota(90, 39), role: 'tester' }).policy, 'limited_to_readonly_batches');
  assert.equal(choose({ quota: quota(90, 44), profile: { ...dynamic, reservePercent: 44 } }).policy, 'reserve');
  assert.equal(choose({ quota: quota(90, 90, { dailyUse: 40 }) }).share, 25);
  assert.equal(choose({ quota: quota(50, 50, { weekHours: 150 }) }).policy, 'weekly_pacing');
  assert.equal(choose({ quota: quota(30, 30, { weekHours: 150 }), role: 'explorer' }).share, 20);
  assert.equal(choose({ quota: quota(75, 75, { weekHours: 6 }) }).share, 70);
  assert.equal(choose({ quota: quota(100), now: time + 600_000 }).policy, 'gemini_unknown');
  assert.equal(choose({ busy: true }).policy, 'consultation_or_executor_busy');
  assert.equal(choose({ requestId: null }).policy, 'request_id_required');
});

test('stable request buckets provide identical actual and shadow outcomes when their policies match', () => {
  const requestId = Array.from({ length: 100 }, (_, i) => 'stable-stable-' + i).find(id => {
    const digest = createHash('sha256').update(id).digest('hex');
    const bucket = parseInt(digest.slice(0, 8), 16) % 100;
    return bucket >= 50 && bucket < 85;
  });
  const opts = { requestId, quota: quota(90, 90) };
  const legacy = choose({ ...opts, profile: { ...dynamic, rollout: 'legacy' } });
  const shadow = choose({ ...opts, profile: { ...dynamic, rollout: 'shadow' } });
  const actual = choose(opts);
  assert.deepEqual(legacy, { recommended: 'standard', policy: 'codex_pressure', share: 50 });
  assert.deepEqual(shadow, { ...legacy, rollout: 'shadow', shadow: {
    recommended: 'antigravity', policy: 'gemini_surplus', share: 85,
  } });
  assert.deepEqual(actual, { ...shadow.shadow, rollout: 'dynamic' });
  assert.deepEqual(choose(opts), actual);
  for (const profile of [
    { ...dynamic, quotaRouting: false },
    { ...dynamic, enabledRoles: undefined },
    { ...dynamic, enabledRoles: [] },
    { ...dynamic, enabledRoles: ['explorer'] },
  ]) {
    assert.equal(choose({ ...opts, profile }).share, 50);
    assert.equal(choose({ ...opts, profile, role: 'developer' }).policy,
      profile.enabledRoles?.includes('developer') ? 'balanced' : 'role_not_enabled');
  }
  assert.equal(choose({ role: 'developer', profile: { ...dynamic, rollout: 'legacy' } }).share, 50);
  assert.equal(choose({ role: 'developer', profile: { ...dynamic, rollout: 'shadow' } }).shadow.share, 85);
  assert.equal(choose({ profile: { ...dynamic, autoExecute: false } }).policy, 'manual_only');
  assert.deepEqual(choose({ trigger: 'explicit', profile: { ...dynamic, autoExecute: false, enabledRoles: [] },
    role: 'developer', quota: null, busy: true }), { recommended: 'antigravity', policy: 'manual', share: 0 });
});

test('snapshot reports active and shadow limits without sampling', t => {
  const ledger = new Ledger();
  t.after(() => ledger.close());
  t.mock.method(Date, 'now', () => time);
  const unsampled = () => { throw new Error('offline fixture must never sample'); };
  const quotas = new Quotas(ledger, unsampled, unsampled);
  ledger.cache('gemini', quota(90).gemini);
  const legacy = quotas.snapshot();
  assert.equal(legacy.geminiFresh, true);
  assert.equal(legacy.pilotLimit, 50);
  assert.equal(legacy.routingPolicy.rollout, 'legacy');
  assert.equal(quotas.snapshot(dynamic).pilotLimit, 85);
  assert.equal(quotas.snapshot({ ...dynamic, enabledRoles: [] }).pilotLimit, 50);
  assert.equal(quotas.snapshot({ ...dynamic, quotaRouting: false }).pilotLimit, 50);
  const shadow = quotas.snapshot({ ...dynamic, rollout: 'shadow' });
  assert.equal(shadow.pilotLimit, 50);
  assert.equal(shadow.routingPolicy.shadowLimit, 85);
});

test('lease renewal requires the active slot and matching claim owner', t => {
  const ledger = new Ledger();
  t.after(() => ledger.close());
  let now = time;
  t.mock.method(Date, 'now', () => now);
  const lost = { code: 'CLAIM_LEASE_LOST' };
  assert.throws(() => ledger.renew('lease-one', 'antigravity'), lost);
  ledger.claim('lease-one', 'antigravity', 'execute');
  ledger.claim('no-slot', 'native');
  assert.throws(() => ledger.renew('no-slot', 'native'), lost);
  now += 8 * 60_000;
  assert.throws(() => ledger.renew('lease-one', 'native'), lost);
  assert.deepEqual(ledger.renew('lease-one', 'antigravity'), { renewed: true, owner: 'antigravity' });
  now += 2 * 60_000;
  assert.equal(ledger.busy(), true);
  assert.throws(() => ledger.claim('lease-two', 'antigravity', 'execute'), { code: 'EXECUTOR_BUSY' });
  now += 8 * 60_000;
  assert.equal(ledger.busy(), false);
  assert.throws(() => ledger.renew('lease-one', 'antigravity'), lost);
  ledger.claim('lease-two', 'antigravity', 'execute');
  ledger.finish('lease-two', 'antigravity');
  assert.throws(() => ledger.renew('lease-two', 'antigravity'), lost);
});

test('records one route and shadow preview and lets skip coexist with receipts from another monitor', t => {
  const ledger = new Ledger();
  t.after(() => ledger.close());
  const monitor = new Monitor(ledger);
  const other = new Monitor(ledger);
  const metrics = new Metrics(ledger);
  let now = time;
  t.mock.method(Date, 'now', () => now);
  const request = { requestId: 'private-fixture-id' };
  const shadow = { recommended: 'antigravity', share: 85, policy: 'gemini_surplus' };
  const first = { purpose: 'execute', role: 'explorer', trigger: 'auto', recommended: 'standard',
    policy: 'balanced', share: 50, rollout: 'shadow', shadow };
  monitor.preview(request, first);
  now += 1;
  other.preview(request, { ...first, recommended: 'antigravity', rollout: 'dynamic', shadow: undefined });
  assert.equal(metrics.read(time, now + 1).events.length, 1);
  assert.equal(metrics.firstAutoPreview(request.requestId).shadowShare, 85);
  assert.equal(metrics.firstAutoPreview(request.requestId).policy, 'balanced');
  assert.throws(() => other.skip({ ...request, reason: 'sensitive raw reason' }), { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => other.skip({ requestId: 'unseen', reason: 'local_execution' }), { code: 'PREVIEW_NOT_FOUND' });
  const action = { ...request, owner: 'native' };
  other.external({ ...action, action: 'claim' }, first);
  const oldOwner = ledger.owner(request.requestId);
  assert.deepEqual(other.skip({ ...request, reason: 'plan_changed', summary: 'sensitive marker' }),
    { recorded: true, skipped: true });
  assert.deepEqual(ledger.owner(request.requestId), oldOwner);
  assert.equal(metrics.find(request.requestId).type, 'claim');
  now += 1;
  other.external({ ...action, action: 'sent' });
  now += 1;
  other.external({ ...action, action: 'finish', status: 'completed', elapsedMs: 20, tokens: 31 });
  now += 1;
  other.feedback({ ...request, grade: 'A', adopted: true, reviewMs: 6 });
  assert.equal(monitor.missed, 0);
  assert.equal(other.missed, 0);
  const raw = metrics.read(time, now + 1);
  assert.doesNotMatch(JSON.stringify(raw), /private-fixture-id|sensitive marker|sensitive raw reason/);
  const { routing } = monitor.report({ from: time, to: now + 1 });
  assert.equal(routing.previewed, 1);
  assert.equal(routing.recommendations.standard, 1);
  assert.equal(routing.shadow.changedRecommendation, 1);
  assert.equal(routing.rerouted, 0);
  assert.equal(routing.sentBy.native, 1);
  assert.equal(routing.completed, 1);
  assert.equal(routing.adoption.yes, 1);
  assert.equal(routing.skipReceipts, 0);
  assert.equal(routing.actualCost.usage.tokens.total, 31);
  assert.equal(routing.actualCost.reviewMs.total, 6);
});

test('separates unknown skip reasons, real reroutes, older previews and synthetic stages', () => {
  const event = (requestId, type, at, more = {}) => ({
    requestId, type, at, purpose: 'execute', trigger: 'auto', role: 'tester', ...more,
  });
  const preview = (id, at, extra) => event(id, 'preview', at, { recommended: 'antigravity', ...extra });
  const events = [
    preview('old', 9),
    event('old', 'skip', 11, { skipReason: 'local_execution' }),
    preview('skip', 11),
    event('skip', 'skip', 12, { skipReason: 'authorization_missing' }),
    preview('unknown', 11),
    event('unknown', 'finish', 12, { owner: 'native', status: 'completed' }),
    preview('chosen', 11),
    event('chosen', 'claim', 12, { owner: 'native' }),
    preview('sent', 11),
    event('sent', 'claim', 12, { owner: 'native' }),
    event('sent', 'sent', 13, { owner: 'native' }),
    event('sent', 'finish', 14, { owner: 'native', status: 'completed', tokens: 18 }),
    preview('explicit', 11, { trigger: 'explicit' }),
    preview('synthetic', 11),
    event('synthetic', 'skip', 12, { skipReason: 'authorization_missing', synthetic: true }),
    preview('future', 20),
  ];
  const feedback = [{ requestId: 'sent', at: 16, grade: 'B', adopted: false, reviewMs: 0 }];
  const result = buildReport({ events, feedback, samples: [
    { provider: 'gemini', observedAt: 11, synthetic: true, weekly: { remainingPercent: 10, resetAt: 80 } },
  ] }, { from: 10, to: 20 });
  const { routing } = result;
  assert.equal(routing.previewed, 4);
  assert.equal(routing.policy.unknown, 4);
  assert.equal(routing.sharePercent.observed, 0);
  assert.equal(routing.claimedBy.native, 2);
  assert.equal(routing.claimedBy.unknown, 0);
  assert.equal(routing.sentBy.native, 1);
  assert.equal(routing.sentBy.unknown, 0);
  assert.equal(routing.rerouted, 2);
  assert.equal(routing.sent, 1);
  assert.equal(routing.completed, 1);
  assert.equal(routing.notSent, 3);
  assert.equal(routing.skipReceipts, 1);
  assert.equal(routing.notSentReasons.authorization_missing, 1);
  assert.equal(routing.notSentReasons.local_execution, 0);
  assert.equal(routing.notSentReasons.unknown, 2);
  assert.deepEqual(routing.adoption, { reported: 1, yes: 0, rate: 0 });
  assert.equal(routing.actualCost.reviewMs.total, 0);
  assert.equal(routing.actualCost.usage.tokens.total, 18);
  assert.equal(result.quota.gemini.weekly.readings, 0);
});
