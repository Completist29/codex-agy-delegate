import { layoutReasons } from './layout.mjs';
import { createHash } from 'node:crypto';
import { failure, limits, roles, skipReasons } from './policy.mjs';
import { FRESH_MS } from './quota.mjs';
import { models } from './settings.mjs';

const dayMs = 86_400_000;
const retainMs = 45 * dayMs;
const requestPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
import { externalOwners } from './edition.mjs';
const owners = ['antigravity', ...externalOwners];
const modelIds = new Set(models.flatMap(model => [
  model.value, ...model.efforts.map(effort => model.value + '-' + effort.value),
]));
const errorCodes = new Set([
  'CREDENTIAL_BLOCKED','ATTACHMENT_REVIEW_UNAVAILABLE','ATTACHMENT_REVIEW_REQUIRED','GRANT_MODEL_MISMATCH','FEATURE_DISABLED',
  'ACP_TIMEOUT', 'AGENT_UNAVAILABLE', 'AUTH_EXPIRED', 'AUTH_REVOKED', 'BINARY_CHANGED',
  'CAPACITY_REACHED', 'CLEANUP_UNCONFIRMED', 'CLOSED', 'REAP_UNCONFIRMED',
  'EFFORT_UNAVAILABLE', 'EFFORT_UNVERIFIED', 'EVIDENCE_DENIED', 'EVIDENCE_READ_TIMEOUT',
  'EVIDENCE_WORKSPACE_CHANGED', 'EXECUTION_NOT_ELIGIBLE', 'EXECUTOR_BUSY', 'EXPIRED',
  'GRANT_MODEL_MISMATCH', 'GRANT_PURPOSE_MISMATCH', 'INTERNAL_ERROR', 'INVALID_EXECUTION',
  'MISSING_EXECUTION_EVIDENCE', 'MODEL_MISMATCH', 'MODEL_UNVERIFIED', 'PROPOSAL_ABORTED',
  'PROPOSAL_AUTH_REVOKED', 'PROPOSAL_BASELINE_CHANGED', 'PROPOSAL_INVALID_FORMAT',
  'PROPOSAL_OLD_LINES_MISMATCH', 'PROPOSAL_SCOPE_DENIED', 'QUEUE_FULL', 'QUOTA',
  'QUOTA_OR_POLICY_CHANGED', 'QUOTA_UNCONFIRMED', 'REQUEST_ALREADY_CLAIMED',
  'ROUTE_CHANGED', 'ROUTE_NOT_ADMITTED', 'RUNTIME_UNSUPPORTED', 'SCOPE_ALREADY_USED',
  'SCOPE_DENIED', 'SESSION_LIMIT', 'SESSION_UNAVAILABLE', 'SESSION_UNVERIFIED',
  'TOOL_UNVERIFIED', 'UNVERIFIED_EVIDENCE', 'USER_CANCELLED', 'USER_SKIPPED', 'VERSION_CHANGED',
]);

const enumOf = (...values) => value => values.includes(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const boolean = value => typeof value === 'boolean';
const types = enumOf('preview', 'claim', 'sent', 'finish', 'skip');
export const routePolicies = ['manual', 'manual_only', 'request_id_required', 'consultation_or_executor_busy',
  'gemini_unknown', 'reserve', 'role_not_enabled', 'limited_to_readonly_batches', 'limited',
  'balanced', 'weekly_pacing', 'codex_pressure', 'near_reset', 'gemini_surplus', 'conserve',
  'named_model_mismatch'];
const share = value => count(value) && value <= 100;
const autoPreview = `request = ? AND kind = 'preview'
  AND json_extract(payload, '$.purpose') = 'execute' AND json_extract(payload, '$.trigger') = 'auto'
  AND json_extract(payload, '$.recommended') IN ('antigravity', 'standard', 'none')`;
const grades = enumOf('A', 'B', 'C', 'D');
const eventFields = {
  owner: enumOf(...owners),
  purpose: enumOf('consult', 'execute', 'edit'),
  role: enumOf(...roles),
  trigger: enumOf('auto', 'explicit'),
  recommended: enumOf('antigravity', 'standard', 'none', 'claimed'),
  policy: enumOf(...routePolicies),
  share,
  rollout: enumOf('legacy', 'shadow', 'dynamic'),
  shadowRecommended: enumOf('antigravity', 'standard', 'none'),
  shadowPolicy: enumOf(...routePolicies),
  shadowShare: share,
  skipReason: enumOf(...skipReasons),
  model: value => modelIds.has(value),
  status: enumOf('completed', 'failed', 'cancelled', 'expired', 'unconfirmed', 'released', 'rejected'),
  round: value => count(value) && value >= 1 && value <= limits.rounds,
  elapsedMs: count,
  tokens: count,
  inputChars: count,
  outputChars: count,
  editMode:enumOf('layout','rewrite'),warmed:boolean,warmLeadMs:count,prepareMs:count,replyMs:count,
  sourceCount:count,outputCount:count,submitMs:count,spanMs:count,
  guard: enumOf('pass', 'fallback'),
  guardReason: enumOf('quantity_changed','negation_changed','uncertainty_changed','verification_changed',
    'decision_changed','invalid_draft','unsafe_markup','link_changed_or_unsafe','unsupported_code_or_diagram',
    'heuristics_passed','unchanged','check_failed','recommendation_changed','sequence_changed',
    'diagram_relationship_changed','operation_changed',...layoutReasons),
  synthetic: boolean,
};
const feedbackFields = {
  reviewMs: count,
  reviewTokens: count,
  reworkCount: count,
  reworkMs: count,
  reworkTokens: count,
  criticalError: boolean,
  scopeViolation: boolean,
  duplicate: boolean,
  takeover: boolean,
  adopted: boolean,
  clarifications: count,
  readingMs: count,
};

function identity(value) {
  if (typeof value !== 'string' || !requestPattern.test(value)) throw failure('INVALID_ARGUMENTS');
  return createHash('sha256').update(value).digest('hex');
}

function fields(input, validators, previous) {
  const result = {};
  for (const [name, valid] of Object.entries(validators)) {
    const value = Object.hasOwn(input, name) ? input[name] : previous?.[name];
    if (value != null && !valid(value)) throw failure('INVALID_ARGUMENTS');
    result[name] = value ?? null;
  }
  return result;
}

function quotaWindow(value) {
  const percentage = value?.remainingPercent;
  const remainingPercent = Number.isFinite(percentage) && percentage >= 0 && percentage <= 100 ? percentage : null;
  const resetAt = count(value?.resetAt) && value.resetAt > 0 ? value.resetAt : null;
  return remainingPercent === null && resetAt === null ? null : { remainingPercent, resetAt };
}

const decode = rows => rows.map(row => JSON.parse(row.payload));

export class Metrics {
  #ledger;
  #database;
  #lastCleanupDay = -1;

  constructor(ledger) {
    this.#ledger = ledger;
  }

  get #db() {
    const db = this.#ledger.db;
    if (db !== this.#database) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS metric_events (
          seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, request TEXT NOT NULL, task TEXT,
          kind TEXT NOT NULL, owner TEXT, status TEXT, payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS metric_events_at ON metric_events(at);
        CREATE INDEX IF NOT EXISTS metric_events_request ON metric_events(request, seq);
        CREATE TABLE IF NOT EXISTS metric_feedback (
          seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, request TEXT NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS metric_feedback_at ON metric_feedback(at);
        CREATE INDEX IF NOT EXISTS metric_feedback_request ON metric_feedback(request, seq);
        CREATE TABLE IF NOT EXISTS metric_samples (
          seq INTEGER PRIMARY KEY, observed INTEGER NOT NULL, provider TEXT NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS metric_samples_observed ON metric_samples(observed);
        CREATE INDEX IF NOT EXISTS metric_samples_provider ON metric_samples(provider, observed);
      `);
      this.#database = db;
      this.#lastCleanupDay = -1;
    }
    const now = Date.now();
    const cleanupDay = Math.floor(now / dayMs);
    if (cleanupDay !== this.#lastCleanupDay) {
      const cutoff = now - retainMs;
      db.prepare('DELETE FROM metric_events WHERE at < ?').run(cutoff);
      db.prepare('DELETE FROM metric_feedback WHERE at < ?').run(cutoff);
      db.prepare('DELETE FROM metric_samples WHERE observed < ?').run(cutoff);
      this.#lastCleanupDay = cleanupDay;
    }
    return db;
  }

  event(input) {
    if (!types(input?.type)) throw failure('INVALID_ARGUMENTS');
    const requestId = identity(input.requestId);
    const taskId = input.taskId == null ? null : identity(input.taskId);
    const record = {
      type: input.type, at: Date.now(), requestId, taskId, ...fields(input, eventFields),
      errorCode: input.errorCode == null ? null : errorCodes.has(input.errorCode) ? input.errorCode : 'OTHER',
    };
    const isAutoPreview = record.type === 'preview' && record.purpose === 'execute' &&
      record.trigger === 'auto' && ['antigravity', 'standard', 'none'].includes(record.recommended);
    // First auto preview is immutable even if another plugin process handles a retry.
    const statement = this.#db.prepare(`
      INSERT INTO metric_events(at, request, task, kind, owner, status, payload)
      SELECT ?, ?, ?, ?, ?, ?, ? ${isAutoPreview ? `WHERE NOT EXISTS (
        SELECT 1 FROM metric_events WHERE ${autoPreview}
      )` : ''}
    `);
    const args = [record.at, requestId, taskId, record.type, record.owner, record.status, JSON.stringify(record)];
    if (isAutoPreview) args.push(requestId);
    return { recorded: statement.run(...args).changes > 0 };
  }

  firstAutoPreview(rawRequestId) {
    const row = this.#db.prepare(`
      SELECT payload FROM metric_events WHERE ${autoPreview} ORDER BY seq LIMIT 1
    `).get(identity(rawRequestId));
    return row ? JSON.parse(row.payload) : null;
  }

  find(rawRequestId) {
    const row = this.#db.prepare(`
      SELECT payload FROM metric_events WHERE request = ? AND kind IN ('claim', 'sent', 'finish') ORDER BY seq DESC LIMIT 1
    `).get(identity(rawRequestId));
    return row ? JSON.parse(row.payload) : null;
  }

  feedback(input) {
    if (!grades(input?.grade)) throw failure('INVALID_ARGUMENTS');
    const requestId = identity(input.requestId);
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const eligible = db.prepare(`
        SELECT event.status,json_extract(event.payload,'$.guard') AS guard FROM metric_events AS event
        WHERE event.request = ? AND (
          (event.kind = 'finish' AND event.owner IN (${externalOwners.map(()=>'?').join(',')})
            AND event.status IN ('completed','failed','cancelled','unconfirmed')
            AND EXISTS (SELECT 1 FROM metric_events AS sent WHERE sent.request = event.request
              AND sent.owner = event.owner AND sent.kind = 'sent' AND sent.seq < event.seq))
          OR (
            event.kind = 'finish' AND event.owner = 'antigravity'
            AND event.status IN ('completed', 'failed', 'cancelled', 'expired', 'unconfirmed')
            AND EXISTS (
              SELECT 1 FROM metric_events AS sent
              WHERE sent.request = event.request AND sent.task = event.task
                AND sent.owner = event.owner AND sent.kind = 'sent' AND sent.seq < event.seq
            )
          )
        ) ORDER BY event.seq LIMIT 1
      `).get(requestId,...externalOwners);
      if (!eligible) throw failure('FEEDBACK_TARGET_UNKNOWN');
      const row = db.prepare(`
        SELECT payload FROM metric_feedback WHERE request = ? ORDER BY seq DESC LIMIT 1
      `).get(requestId);
      const previous = row ? JSON.parse(row.payload) : null;
      const rawParent = input.parentRequestId;
      const parentRequestId = Object.hasOwn(input, 'parentRequestId')
        ? rawParent == null ? null : identity(rawParent)
        : previous?.parentRequestId ?? null;
      if (parentRequestId === requestId) throw failure('INVALID_ARGUMENTS');
      // Grades describe the first delivery. Rework effort stays in its own fields.
      const record = {
        requestId, grade: input.grade, ...fields(input, feedbackFields, previous), parentRequestId,
      };
      if((eligible.status!=='completed'||eligible.guard==='fallback') &&
          (record.adopted===true||['A','B'].includes(record.grade)))throw failure('FEEDBACK_OUTCOME_CONFLICT');
      const changed = !previous || Object.entries(record).some(([key, value]) => value !== previous[key]);
      if (changed) {
        const at = Date.now();
        db.prepare('INSERT INTO metric_feedback(at, request, payload) VALUES (?, ?, ?)')
          .run(at, requestId, JSON.stringify({ ...record, at }));
      }
      db.exec('COMMIT');
      return { recorded: changed, revised: changed && previous !== null };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  sample(provider, snapshot) {
    if (provider !== 'gemini' && provider !== 'codex') throw failure('INVALID_ARGUMENTS');
    if (snapshot?.synthetic === true) return { recorded: false };
    const observedAt = snapshot?.observedAt ?? Date.now();
    if (!count(observedAt)) throw failure('INVALID_ARGUMENTS');
    if (observedAt < Date.now() - retainMs) return { recorded: false };
    const payload = JSON.stringify({ weekly: quotaWindow(snapshot?.weekly), fiveHour: quotaWindow(snapshot?.fiveHour) });
    const bucketStart = Math.floor(observedAt / FRESH_MS) * FRESH_MS;
    // Keep changes within a bucket and one unchanged observation per bucket for coverage.
    const saved = this.#db.prepare(`
      INSERT INTO metric_samples(observed, provider, payload)
      SELECT ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM metric_samples WHERE provider = ? AND observed = ? AND payload = ?
      )
      AND ? IS NOT (
        SELECT payload FROM metric_samples WHERE provider = ? AND observed BETWEEN ? AND ?
        ORDER BY observed DESC, seq DESC LIMIT 1
      )
    `).run(observedAt, provider, payload, provider, observedAt, payload, payload, provider, bucketStart, observedAt);
    return { recorded: saved.changes > 0 };
  }

  read(from, to) {
    if (!count(from) || !count(to) || from > to) throw failure('INVALID_ARGUMENTS');
    return readMetrics(this.#db,from,to);
  }
}

// 同一组查询也可用于无常驻插件会话的本机只读报告。
export function readMetrics(db,from,to) {
  // A single read snapshot keeps interleaved writers from changing the report halfway through.
  db.exec('BEGIN');
  try {
    const events = decode(db.prepare(`
      SELECT payload FROM metric_events WHERE at >= ? AND at < ? ORDER BY at, seq
    `).all(from, to));
    const feedback = decode(db.prepare(`
      SELECT payload FROM (
        SELECT at, seq, payload, row_number() OVER (PARTITION BY request ORDER BY seq DESC) AS revision
        FROM metric_feedback WHERE at >= ? AND at < ?
      ) WHERE revision = 1 ORDER BY at, seq
    `).all(from, to));
    const samples = db.prepare(`
      SELECT provider, observed AS observedAt, payload FROM metric_samples
      WHERE observed >= ? AND observed < ? ORDER BY observed, seq
    `).all(from, to).map(({ provider, observedAt, payload }) => ({ provider, observedAt, ...JSON.parse(payload) }));
    db.exec('COMMIT');
    return { events, feedback, samples };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
