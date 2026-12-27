import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { snapshotScope } from '../../scripts/coverage.mjs';
import { decideReceiptOutcome } from './receipt-decision.mjs';
import { redactStructuredValue } from './studio-tool-adapter.mjs';
import { redactTelemetryValue } from '../../scripts/telemetry.mjs';
import { requireHaloCaller } from '../harness/role-directives.mjs';

export class LightweightLogError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'LightweightLogError';
    this.code = 'LIGHTWEIGHT_LOG_ERROR';
    Object.assign(this, details);
  }
}

export function canonicalString(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalString).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalString(value[k])).join(',') + '}';
}

/**
 * Computes a deterministic SHA-256 digest for a bounded file scope or diff payload.
 */
export function computeDiffDigest(scopeOrPayload, { cwd, requireFiles = false } = {}) {
  if (Array.isArray(scopeOrPayload)) {
    // Unlike a planned scope, worker-reported paths must each bind a delivered file.
    if (requireFiles) {
      const root = realpathSync(cwd ?? process.cwd());
      if (!scopeOrPayload.length || !scopeOrPayload.every(path => {
        if (typeof path !== 'string' || !path.trim() || path.includes('\0') || isAbsolute(path) ||
            path.includes('\\') || path.split('/').includes('..')) return false;
        const file = resolve(root, path);
        try {
          return statSync(file, { throwIfNoEntry: false })?.isFile() === true &&
            realpathSync(file) === file;
        } catch {
          // Access denial is an incomplete fingerprint, not proof of absence.
          return false;
        }
      })) return null;
    }
    const snap = snapshotScope(scopeOrPayload, { cwd });
    // A scoped file that exists but cannot be read must not collapse into the
    // same digest as a missing/deleted file or an empty scope.
    if (snap.unreadable?.length) return null;
    if (requireFiles && !scopeOrPayload.every(path => Object.hasOwn(snap.files, path.replace(/^\.\//, '')))) return null;
    return `sha256:${createHash('sha256').update(canonicalString(snap.files), 'utf8').digest('hex')}`;
  }
  return `sha256:${createHash('sha256').update(canonicalString(scopeOrPayload ?? null), 'utf8').digest('hex')}`;
}

/**
 * Computes a deterministic SHA-256 digest over normalized acceptance criteria.
 */
export function computeAcceptanceDigest(acceptanceCriteria) {
  const list = Array.isArray(acceptanceCriteria)
    ? acceptanceCriteria.map(c => (typeof c === 'string' ? c.trim() : c))
    : acceptanceCriteria ? [String(acceptanceCriteria).trim()] : [];
  return `sha256:${createHash('sha256').update(canonicalString(list), 'utf8').digest('hex')}`;
}

/**
 * Validates that a Halo review is fresh and bound to the exact deliverable,
 * acceptance criteria, plan_version, and evidence basis.
 */
export function validateHaloReviewBinding(review, expected = {}) {
  if (!review || typeof review !== 'object' || Array.isArray(review)) {
    return { valid: false, reason: 'Halo review record must be an object' };
  }
  const decision = decideReceiptOutcome(review, { expected });
  if (!decision.valid) {
    return { valid: false, reason: decision.reason, failed_status: decision.failedStatus, conflict: decision.conflict };
  }
  const receipt = decision.packet;
  for (const field of [
    'candidate_id_or_run_id',
    'reviewed_diff_digest',
    'acceptance_criteria_digest',
    'plan_version',
  ]) {
    if (receipt[field] === undefined || receipt[field] === null || String(receipt[field]).trim() === '') {
      return { valid: false, reason: `Halo review missing required binding field '${field}'` };
    }
  }
  const hasEvidence =
    (typeof receipt.evidence_basis === 'string' && receipt.evidence_basis.trim() !== '') ||
    (Array.isArray(receipt.evidence_basis) && receipt.evidence_basis.length > 0) ||
    (receipt.evidence_basis && typeof receipt.evidence_basis === 'object' && Object.keys(receipt.evidence_basis).length > 0);
  if (!hasEvidence) {
    return { valid: false, reason: 'Halo review missing non-empty evidence_basis' };
  }
  if (expected.evidence_basis !== undefined && expected.evidence_basis !== null) {
    if (canonicalString(receipt.evidence_basis) !== canonicalString(expected.evidence_basis)) {
      return { valid: false, reason: 'Halo review evidence_basis changed after review (STALE)' };
    }
  }
  return { valid: true, receipt };
}

// Mask diagnostic copies only. The decision must inspect the original bindings.
export function redactReview(value, options) {
  return redactTelemetryValue(redactStructuredValue(value, options));
}

function haloRefusal(decision, options) {
  return new LightweightLogError(redactReview(decision.reason, options), {
    failedStatus: redactReview(decision.failedStatus, options),
    ...(decision.outcome === 'failed_status' ? { haloReview: redactReview(decision.packet, options) } : {}),
    response_conflict: decision.conflict,
    mismatch: decision.mismatch,
    rejection: decision.outcome === 'conflict' ? decision.verdict : undefined,
    outcome: decision.outcome,
  });
}

// Public adapters also feed the next gate. A cycle marker or a substitution
// inside serialized JSON must never turn an inspection refusal into a charge.
export function publicHaloFailure(decision, options) {
  if (decision.outcome !== 'failed_status' && decision.outcome !== 'uninspected') return null;
  const copy = redactReview(decision.packet, options);
  if (decideReceiptOutcome(copy).outcome !== decision.outcome) throw haloRefusal(decision, options);
  return copy;
}

export function requireHaloReceipt(answer, options = {}) {
  const decision = decideReceiptOutcome(answer, options);
  if (!decision.valid) throw haloRefusal(decision, options);
  return decision.packet;
}

// Only fresh model answers cross this boundary. A stored receipt already has
// its host binding and must never be rebound to newer candidate evidence.
export function bindHaloAnswer(answer, request, { handler = false, apiKey, env } = {}) {
  const receipt = requireHaloReceipt(answer, { expected: request, handler, apiKey, env });
  const check = validateHaloReviewBinding(receipt);
  if (!check.valid) {
    throw new LightweightLogError(check.reason);
  }
  return {
    ...receipt,
    reviewer_observations: structuredClone(receipt.evidence_basis),
    evidence_basis: structuredClone(request.evidence_basis),
  };
}

/**
 * Sole authoritative internal writer for Track L lightweight execution & Halo
 * receipt log (`.ntg/lightweight-runs.jsonl`), cleanly separated from Track S/M
 * durable ledger (`.ntg/ledger.json`).
 */
export class LightweightLog {
  constructor(logPath = '.ntg/lightweight-runs.jsonl') {
    if (typeof logPath !== 'string' || !logPath.trim()) {
      throw new LightweightLogError('LightweightLog requires a non-empty logPath');
    }
    this.logPath = resolve(logPath);
  }

  /**
   * Validates and appends a Track L run record to `.ntg/lightweight-runs.jsonl`.
   */
  recordRun(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new LightweightLogError('Lightweight run entry must be an object');
    }
    const runId = entry.run_id ?? entry.candidate_id_or_run_id;
    if (typeof runId !== 'string' || !runId.trim()) {
      throw new LightweightLogError('Lightweight run entry requires a non-empty run_id');
    }
    if (entry.track !== undefined && entry.track !== 'L') {
      throw new LightweightLogError(`LightweightLog accepts only Track L records, got '${entry.track}'`);
    }
    const isEscalatedZenGo = Boolean(
      entry.escalated_to_ledger &&
      typeof entry.escalated_to_ledger === 'object' &&
      entry.escalated_to_ledger.escalated === true &&
      entry.escalated_to_ledger.zen_verdict === 'GO' &&
      entry.escalated_to_ledger.verified === true
    );
    const expectedBadge = isEscalatedZenGo ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT';
    if (entry.assurance_badge !== undefined && entry.assurance_badge !== expectedBadge) {
      throw new LightweightLogError(
        `LightweightLog requires assurance_badge '${expectedBadge}', got '${entry.assurance_badge}'`
      );
    }

    const status = entry.status || 'COMPLETED';
    const planVersion = entry.plan_version ?? 'v1';
    let haloReceipt = entry.halo_review;

    if (status === 'COMPLETED') {
      if (!entry.reviewed_diff_digest || !entry.acceptance_criteria_digest) {
        throw new LightweightLogError('Track L completion requires both host digests');
      }
      const expected = {
        track: 'L',
        caller: requireHaloCaller(entry.caller ?? 'steamroller'),
        milestone_id: runId,
        run_id: runId,
        result_ref: entry.escalated_to_ledger?.result_ref ?? entry.result_ref,
        delivered_tree_digest: entry.delivered_tree_digest,
        candidate_id_or_run_id: runId,
        reviewed_diff_digest: entry.reviewed_diff_digest,
        acceptance_criteria_digest: entry.acceptance_criteria_digest,
        plan_version: planVersion,
        evidence_basis: entry.evidence_basis ?? entry.worker_result?.verification_evidence,
      };
      const binding = validateHaloReviewBinding(entry.halo_review, expected);
      if (!binding.valid) {
        throw new LightweightLogError(`Track L completion requires fresh bound Halo ACCEPT: ${binding.reason}`);
      }
      haloReceipt = binding.receipt;
      requireHaloCaller(haloReceipt.caller ?? expected.caller);
      if (haloReceipt.verdict !== 'ACCEPT') {
        throw new LightweightLogError(
          `Track L completion requires Halo verdict 'ACCEPT', got '${haloReceipt.verdict}'`
        );
      }
    }

    const record = Object.freeze({
      run_id: runId,
      track: 'L',
      ...(status === 'COMPLETED' ? { assurance_badge: expectedBadge } : {}),
      ...(entry.worker_result ? { worker_result: structuredClone(entry.worker_result) } : {}),
      ...(entry.details ? { details: structuredClone(entry.details) } : {}),
      status,
      plan_version: planVersion,
      goal: typeof entry.goal === 'string' ? entry.goal : '',
      caller: entry.caller || 'steamroller',
      worker_role: entry.worker_role || null,
      reviewed_diff_digest: entry.reviewed_diff_digest ?? null,
      acceptance_criteria_digest: entry.acceptance_criteria_digest ?? null,
      ...(entry.planning_input_digest !== undefined ? { planning_input_digest: entry.planning_input_digest ?? null } : {}),
      halo_review: haloReceipt ? structuredClone(haloReceipt) : null,
      ...(entry.planning_pass ? { planning_pass: structuredClone(entry.planning_pass) } : {}),
      ...(entry.supervisor_decision ? { supervisor_decision: structuredClone(entry.supervisor_decision) } : {}),
      escalated_to_ledger: entry.escalated_to_ledger ?? null,
      timestamp: entry.timestamp || new Date().toISOString(),
    });

    const dir = dirname(this.logPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    appendFileSync(this.logPath, JSON.stringify(record) + '\n', 'utf8');
    return record;
  }

  /**
   * Reads all recorded Track L entries from disk.
   */
  readAll() {
    if (!existsSync(this.logPath)) return [];
    const text = readFileSync(this.logPath, 'utf8');
    const records = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      records.push(JSON.parse(trimmed));
    }
    return records;
  }

  // Status is observational. Keep the authoritative planning reader strict,
  // but don't let an interrupted append obscure the last complete run.
  latestRun(ledgerPath) {
    let text;
    try {
      text = readFileSync(this.logPath, 'utf8');
    } catch (error) {
      return error.code === 'ENOENT' ? {} : { warning: 'Cannot read lightweight run log.' };
    }
    let warning;
    for (const line of text.trimEnd().split(/\r?\n/).reverse()) {
      if (!line.trim()) continue;
      let run;
      try { run = JSON.parse(line); } catch { /* report invalid records below */ }
      if (run?.track !== 'L' || typeof run.status !== 'string' || typeof run.run_id !== 'string') {
        warning = 'Malformed lightweight run log entry; showing the last readable run if available.';
        continue;
      }
      if (run.status.startsWith('PLANNING_')) continue;
      if (run.details?.ledger && run.details.ledger !== basename(ledgerPath)) continue;
      return { run, warning };
    }
    return { warning };
  }

  getByRunId(runId) {
    const all = this.readAll();
    for (let i = all.length - 1; i >= 0; i -= 1) {
      if (all[i]?.run_id === runId) return all[i];
    }
    return null;
  }

  /**
   * Appends a standalone Track L Piledriver planning receipt BEFORE worker
   * execution (`status: 'PLANNING_COMPLETED'` or `'PLANNING_SKIPPED'`, never
   * marking execution complete). Ensures worker failures or Halo REVISE
   * retries do not re-run Piledriver for the same
   * `(runId, planVersion, planningInputDigest)`.
   */
  recordPlanningPass({
    run_id,
    plan_version = 1,
    goal = '',
    caller = 'steamroller',
    planning_pass,
    planning_input_digest = null,
    acceptance_criteria_digest = null,
    supervisor_decision = null,
  }) {
    if (!planning_pass || typeof planning_pass !== 'object' || Array.isArray(planning_pass)) {
      throw new LightweightLogError('recordPlanningPass requires a COMPLETED or SKIPPED planning_pass object');
    }
    const passStatus =
      typeof planning_pass.status === 'string' ? planning_pass.status.trim().toUpperCase() : '';
    if (passStatus !== 'COMPLETED' && passStatus !== 'SKIPPED') {
      throw new LightweightLogError('recordPlanningPass requires a COMPLETED or SKIPPED planning_pass object');
    }
    const expectedInvoked = passStatus === 'COMPLETED';
    if (
      planning_pass.invoked !== undefined &&
      (typeof planning_pass.invoked !== 'boolean' || planning_pass.invoked !== expectedInvoked)
    ) {
      throw new LightweightLogError(
        `recordPlanningPass invoked (${String(planning_pass.invoked)}) mismatches status '${passStatus}'`
      );
    }
    if (
      planning_pass.decision_reason !== undefined &&
      (typeof planning_pass.decision_reason !== 'string' || !planning_pass.decision_reason.trim())
    ) {
      throw new LightweightLogError('recordPlanningPass decision_reason must be a non-empty string');
    }
    if (
      planning_pass.decision_signals !== undefined &&
      (planning_pass.decision_signals === null ||
        typeof planning_pass.decision_signals !== 'object' ||
        Array.isArray(planning_pass.decision_signals))
    ) {
      throw new LightweightLogError('recordPlanningPass decision_signals must be an object');
    }
    const normalizedPass = {
      ...planning_pass,
      status: passStatus,
      invoked: expectedInvoked,
      adopted: false,
      ...(passStatus === 'SKIPPED'
        ? { slug: null, advice: null, advisory_digest: null }
        : {}),
      decision_reason:
        typeof planning_pass.decision_reason === 'string'
          ? planning_pass.decision_reason.trim()
          : passStatus === 'SKIPPED'
            ? 'bounded_clear_track_l_task'
            : 'initial_planning_completed',
      decision_signals:
        planning_pass.decision_signals
          ? structuredClone(planning_pass.decision_signals)
          : {},
    };
    return this.recordRun({
      run_id,
      track: 'L',
      status: passStatus === 'SKIPPED' ? 'PLANNING_SKIPPED' : 'PLANNING_COMPLETED',
      plan_version,
      goal,
      caller,
      acceptance_criteria_digest,
      planning_input_digest: planning_input_digest ?? normalizedPass.planning_input_digest ?? null,
      planning_pass: normalizedPass,
      ...(supervisor_decision ? { supervisor_decision } : {}),
    });
  }

  /**
   * Appends Steamroller's bounded supervisory decision for an already-persisted
   * Track L Piledriver planning pass so retries/resumes do not re-prompt.
   */
  recordPlanningDecision({
    run_id,
    plan_version = 1,
    goal = '',
    caller = 'steamroller',
    planning_pass,
    planning_input_digest = null,
    acceptance_criteria_digest = null,
    supervisor_decision,
  }) {
    if (!planning_pass || typeof planning_pass !== 'object' || planning_pass.status !== 'COMPLETED') {
      throw new LightweightLogError('recordPlanningDecision requires a COMPLETED planning_pass object');
    }
    if (!supervisor_decision || typeof supervisor_decision !== 'object') {
      throw new LightweightLogError('recordPlanningDecision requires a supervisor_decision object');
    }
    const mergedPass = {
      ...planning_pass,
      adopted: false,
      supervisor_decision: {
        ...supervisor_decision,
        adopted: false,
        timestamp: supervisor_decision.timestamp || new Date().toISOString(),
      },
    };
    return this.recordRun({
      run_id,
      track: 'L',
      status: 'PLANNING_DECISION_RECORDED',
      plan_version,
      goal,
      caller,
      acceptance_criteria_digest,
      planning_input_digest: planning_input_digest ?? mergedPass.planning_input_digest ?? null,
      planning_pass: mergedPass,
      supervisor_decision: mergedPass.supervisor_decision,
    });
  }

  getPlanningPass(runId, planVersion = 1, { planningInputDigest = null } = {}) {
    const all = this.readAll();
    const pv = String(planVersion);
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const rec = all[i];
      const passStatus = rec?.planning_pass?.status;
      if (
        rec?.run_id === runId &&
        String(rec?.plan_version) === pv &&
        (passStatus === 'COMPLETED' || passStatus === 'SKIPPED')
      ) {
        if (planningInputDigest) {
          const recDigest = rec.planning_input_digest ?? rec.planning_pass?.planning_input_digest ?? null;
          if (recDigest && recDigest !== planningInputDigest) {
            continue;
          }
          if (!recDigest) {
            continue;
          }
        }
        return rec.planning_pass;
      }
    }
    return null;
  }

  /**
   * Returns true if a non-authoritative Piledriver planning pass has already
   * been persisted for `(runId, planVersion, planningInputDigest)` so
   * resumes/retries do not rerun it while changed planning inputs do.
   */
  hasPlanningPass(runId, planVersion = 1, options = {}) {
    return this.getPlanningPass(runId, planVersion, options) !== null;
  }
}
