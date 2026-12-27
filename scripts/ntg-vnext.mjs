#!/usr/bin/env node
/**
 * ntg-vnext — Season 2 control-plane CLI driven directly by SteamrollerController
 * (`src/runtime/steamroller-controller.mjs`), LedgerKernel, and TrackRunner (#234).
 *
 * Usage:
 *   ntg-vnext init    --ledger L --plan plan.json
 *   ntg-vnext begin   --ledger L [--milestone ID] [--escalate]
 *   ntg-vnext submit  --ledger L --packet PATH [--milestone ID] [--escalate]
 *   ntg-vnext plan    --ledger L --task "..."         (Piledriver advice; not adopted)
 *   ntg-vnext run     --ledger L [--milestone ID] [--all]
 *   ntg-vnext replan  --ledger L --plan plan.json     (material replan adoption)
 *   ntg-vnext recover --ledger L --evidence "..."     (end an observed interrupted invocation)
 *   ntg-vnext alt     --ledger L --task "..." [--milestone ID] [--escalate]
 *                                                 (Instinct NEEDS_ALT advice; not adopted)
 *   ntg-vnext status  --ledger L
 *   ntg-vnext review  --ledger L [--milestone ID]    (gate-only Zen retry of the last candidate)
 *   ntg-vnext navi    --ledger L --task "..."         (bounded desktop leaf)
 *
 * --timeout SECONDS bounds runner invocations and the native Zen review when
 * given. Without it (and without NTG_RUNNER_TIMEOUT_S) each invocation gets
 * its per-role default from ROLE_TIMEOUT_S (Stage 0: Bulldozer 60 min, Zen
 * 20 min, other roles 600 s), so the /ntg path completes long milestones
 * without passing --timeout.
 * Every spawned role env carries SKIP_LIVE_TESTS=1, so role-run test suites
 * never launch live models (NTG_LIVE_TESTS=1 opts back in).
 * When Carbon quota is reported exhausted, a run-scoped circuit breaker stops
 * every later Carbon seat for this process after one plain notice with the
 * reset time; Zen then stops as review-pending (`review` resumes it later).
 *
 * Every invocation is a fresh context: state is reloaded from the ledger, never
 * from conversation. Output is one JSON object on stdout; exit 0 on success,
 * 2 on a NO-GO/BLOCKED/NEEDS_DEEP outcome, 1 on errors.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { SteamrollerController, recommendNeedsAlt } from '../src/runtime/steamroller-controller.mjs';
import { decideReceiptOutcome, publicReviewError, zenReceipt } from '../src/core/receipt-decision.mjs';
import { invokeProvider, publicRoleError } from '../src/runtime/role-result.mjs';
import {
  attachStateAwareHandoff,
  createDeadlineTimeoutError,
  invokeNativeSpecialist,
  isEligiblePreSpawnStudioFallbackError,
  safeStudioModelForRole,
} from '../src/runtime/native-specialist.mjs';
import { TrackRunner, computePlanningInputDigest, normalizePiledriverMode, unwrapPacket } from '../src/runtime/track-runner.mjs';
import { createEventLog, makeEvent } from './events.mjs';
import { AuthoritativeLedger, computeUsageRollup } from './ledger.mjs';
import { countProbeHits, MAX_PROBE_HITS, normalizeBoundedScope } from './coverage.mjs';
import { LedgerLockedError, parseLockFileContent, verifyLedgerIntegrity } from './ledger-lock.mjs';
import {
  AuthorityExpansionError, PROVIDER_AGY, PROVIDER_AUTO, PROVIDER_STUDIO,
  UnresolvedModelSlugError, VALID_PROVIDERS,
  assertNoAuthorityExpansion, invoke, isStudioSupportedRole, loadNativeRoleBody, ModelRouter,
  normalizeProvider, normalizeStudioUsage, parseResponseEnvelope,
  realAgyRefusalUnderNodeTest, redactStudioKey, resolveProvider, resolveSlug,
  resolveStudioRoute, hasStudioApiKey, QUOTA_EXHAUSTED_RE, argonBreakerBlocksSlug,
  argonQuotaBreakerState, tripArgonQuotaBreaker, isArgonSlug, formatDurationKo,
} from './runner.mjs';
import { isDelegationAllowed, redactStructuredValue } from '../src/core/studio-tool-adapter.mjs';
import { isReservedMilestoneId } from '../src/core/ledger-kernel.mjs';
import { redactReview } from '../src/core/lightweight-log.mjs';
import { invokeStudio } from './studio-runner.mjs';
import { createInterface } from 'node:readline';
import { ensureInstalledPluginApplied } from './npm-install.mjs';
import { reportIssueCli } from './report-issue.mjs';


/** Executor provenance markers inherited by every runner/Zen child (#135 B2). */
export const SUPERVISOR_PID_ENV = 'NTG_SUPERVISOR_PID';
export const SUPERVISOR_LEDGER_ENV = 'NTG_SUPERVISOR_LEDGER';
const EXECUTOR_EXIT_WAIT_MS = 10000;
/** Native verification gate: invoked here, never supervised as a runner role. */
const ZEN_ROLE = 'zen';

function isNonEmptyStringArray(value) {
  return Array.isArray(value) && value.length > 0 &&
    value.every(entry => typeof entry === 'string' && entry.trim());
}

function findReservedMilestoneId(plan) {
  const milestones = plan && typeof plan === 'object' && !Array.isArray(plan)
    ? plan.milestones
    : null;
  if (!Array.isArray(milestones)) return null;
  for (const milestone of milestones) {
    if (milestone && typeof milestone === 'object' && !Array.isArray(milestone) &&
        isReservedMilestoneId(milestone.id)) {
      return milestone.id;
    }
  }
  return null;
}

// A supplied plan is allowed to drive enforcement only when the selected
// milestone carries the contract documented in docs/usage.md. A scalar
// bounded_scope is accepted as one entry (never spread into characters).
function milestoneUsabilityProblem(milestone) {
  if (!milestone || typeof milestone !== 'object' || Array.isArray(milestone)) {
    return 'milestone must be an object';
  }
  if (typeof milestone.id !== 'string' || !milestone.id.trim()) {
    return 'milestone id must be a non-empty string';
  }
  if (isReservedMilestoneId(milestone.id)) {
    return `milestone id '${milestone.id}' is reserved and cannot be used as a ledger key`;
  }
  const scope = milestone.bounded_scope;
  const scopeUsable = typeof scope === 'string'
    ? Boolean(scope.trim())
    : isNonEmptyStringArray(scope);
  if (!scopeUsable) {
    return `milestone '${milestone.id}' bounded_scope must be a non-empty string or an array of non-empty strings`;
  }
  if (!isNonEmptyStringArray(milestone.acceptance_criteria)) {
    return `milestone '${milestone.id}' acceptance_criteria must be a non-empty array of non-empty strings`;
  }
  return null;
}

export const DEFAULT_RUNNER_TIMEOUT_S = 600;
/**
 * Stage 0 per-role wall-clock defaults (subagent redesign §2.3), applied when
 * neither --timeout nor NTG_RUNNER_TIMEOUT_S is given: the observed Bulldozer
 * milestone takes 35–44 min and Zen 10–14 min, far beyond the flat 600 s.
 */
export const ROLE_TIMEOUT_S = Object.freeze({
  bulldozer: 3600,
  zen: 1200,
});

/**
 * Stage 1 init-time probe validation (subagent redesign 2026-11-08, §2.4):
 * the structural checks (compile, scope containment) run in validatePlan;
 * the hit-count ceiling needs the filesystem, so `init` enforces it here
 * against the working tree before any ledger is created.
 *
 * @param {object} plan - parsed plan JSON
 * @param {{ cwd?: string }} [opts]
 */
export function validateProbeHitCounts(plan, { cwd = process.cwd() } = {}) {
  for (const milestone of plan?.milestones ?? []) {
    for (const [id, hits] of Object.entries(countProbeHits(milestone.coverage ?? [], { cwd }))) {
      if (hits > MAX_PROBE_HITS) {
        throw new Error(
          `coverage probe '${milestone.id}/${id}' hits ${hits} sites (max ${MAX_PROBE_HITS}); narrow its pattern or paths`);
      }
    }
  }
}

/**
 * Effective invocation timeout: an explicit --timeout / NTG_RUNNER_TIMEOUT_S
 * value (opts.timeoutMs, set only when one was given) wins for every role;
 * otherwise the per-role default, otherwise DEFAULT_RUNNER_TIMEOUT_S.
 */
export function resolveInvocationTimeoutMs(role, opts = {}) {
  if (opts.timeoutMs !== undefined) return opts.timeoutMs;
  const seconds = ROLE_TIMEOUT_S[typeof role === 'string' ? role.trim().toLowerCase() : '']
    ?? DEFAULT_RUNNER_TIMEOUT_S;
  return seconds * 1000;
}

const USAGE = 'usage: ntg-vnext <init|begin|assist|submit|finish-halo|plan|run|replan|tactical-replan|recover|alt|status|review|navi> --ledger PATH [options]';

function parseArgs(argv, env = process.env) {
  const [command, ...rest] = argv;
  const opts = {
    command,
    all: false,
    escalate: false,
    track: null,
    provider: null,
    piledriver: null,
    requirePlanningDecision: false,
    planningDecision: null,
    planningDecisionDigest: null,
    planningDecisionNote: null,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--all') { opts.all = true; continue; }
    if (arg === '--escalate') { opts.escalate = true; continue; }
    if (arg === '--require-planning-decision') { opts.requirePlanningDecision = true; continue; }
    if (arg.startsWith('--provider=')) {
      opts.provider = arg.slice('--provider='.length);
      continue;
    }
    const key = {
      '--ledger': 'ledger',
      '--plan': 'plan',
      '--packet': 'packet',
      '--review-id': 'reviewId',
      '--request-id': 'requestId',
      '--role': 'role',
      '--conversation-id': 'conversationId',
      '--task': 'task',
      '--milestone': 'milestone',
      '--evidence': 'evidence',
      '--timeout': 'timeout',
      '--track': 'track',
      '--provider': 'provider',
      '--piledriver': 'piledriver',
      '--planning-decision': 'planningDecision',
      '--planning-decision-digest': 'planningDecisionDigest',
      '--planning-decision-note': 'planningDecisionNote',
    }[arg];
    if (!key || rest[i + 1] === undefined) throw new Error(`Unknown or incomplete option: ${arg}\n${USAGE}`);
    opts[key] = rest[i + 1];
    i += 1;
  }
  if (!['init', 'begin', 'assist', 'submit', 'finish-halo', 'plan', 'run', 'replan', 'tactical-replan', 'recover', 'alt', 'status', 'review', 'navi'].includes(command)) throw new Error(USAGE);
  if (command !== 'assist' && (opts.role || opts.requestId)) throw new Error('--role and --request-id require assist');
  if (!['finish-halo', 'review'].includes(command) && opts.reviewId) throw new Error('--review-id requires finish-halo or review');
  if (!['assist', 'finish-halo'].includes(command) && !(command === 'review' && opts.reviewId) &&
      opts.conversationId) throw new Error('Unexpected --conversation-id');
  if (command === 'finish-halo' && !opts.reviewId) throw new Error('finish-halo requires --review-id');
  if (['begin', 'submit'].includes(command) && (opts.track || opts.plan || opts.all)) {
    throw new Error('Direct work uses the approved ledger plan and track');
  }
  if (command === 'submit' && !opts.packet) throw new Error('submit requires --packet <path>');
  if (command !== 'submit' && opts.packet) throw new Error('--packet is only for submit');
  if (opts.track !== null) {
    const t = String(opts.track).trim().toUpperCase();
    if (!['L', 'S', 'M'].includes(t)) throw new Error(`--track must be L, S, or M\n${USAGE}`);
    opts.track = t;
  }
  if (opts.provider !== null) {
    try {
      opts.provider = normalizeProvider(opts.provider, { required: true, env });
    } catch (err) {
      throw new Error(
        `--provider must be one of ${VALID_PROVIDERS.join(', ')}: ${redactStudioKey(err.message, { env })}\n${USAGE}`
      );
    }
  }
  if (opts.piledriver !== null) {
    try {
      opts.piledriver = normalizePiledriverMode(opts.piledriver);
    } catch {
      throw new Error(`--piledriver must be auto, always, or never\n${USAGE}`);
    }
  }
  if (!opts.ledger) throw new Error(`--ledger is required\n${USAGE}`);
  // Explicit timeouts keep today's flat semantics for every role; without one,
  // main() applies ROLE_TIMEOUT_S per invocation (Stage 0).
  const explicitSeconds = opts.timeout !== undefined ? opts.timeout : process.env.NTG_RUNNER_TIMEOUT_S;
  const seconds = Number(explicitSeconds ?? DEFAULT_RUNNER_TIMEOUT_S);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`--timeout must be a positive number of seconds\n${USAGE}`);
  opts.timeoutMs = explicitSeconds === undefined ? undefined : Math.round(seconds * 1000);
  return opts;
}

// Usage is observational; never pass this summary back to a gate.
function haloUsage(result, options) {
  const decision = decideReceiptOutcome(typeof result === 'string' ? { ok: true, response: result } : result,
    { apiKey: options.apiKey, env: options.env });
  const status = decision.valid ? (typeof decision.packet.status === 'string' ? decision.packet.status : decision.verdict)
    : decision.failedStatus ?? (decision.outcome === 'stale' ? 'STALE' : 'FAILED');
  return redactStructuredValue({ status, slug: result?.slug, usage: result?.usage }, options);
}

function parseZenPacketText(response, observedUsage, options) {
  let packet;
  try { packet = JSON.parse(response); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // SyntaxError.message may quote a truncated fragment of the review.
    const invalidResponse = new Error('zen response is not a JSON packet');
    const start = response.indexOf('{');
    const end = response.lastIndexOf('}');
    if (start === -1 || end < start) throw invalidResponse;
    // A blank line never ends a code fence. Track the actual outer fence:
    // apparent inner fences are literal content until its matching closer.
    let openFence;
    let containingFence;
    let fenceCount = 0;
    for (const match of response.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
      const rawLine = match[0];
      if (!rawLine) continue;
      const line = rawLine.replace(/(?:\r\n|\r|\n)$/, '');
      const offset = match.index;
      if (offset <= start && start < offset + rawLine.length) containingFence = openFence;
      if (openFence) {
        const closer = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closer && closer[1][0] === openFence.character
            && closer[1].length >= openFence.length) {
          openFence.closeStart = offset;
          openFence.closeEnd = offset + rawLine.length;
          openFence = undefined;
        }
        continue;
      }
      const opener = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
      if (opener && (opener[2][0] !== '`' || !opener[3].includes('`'))) {
        fenceCount += 1;
        openFence = {
          character: opener[2][0], length: opener[2].length,
          start: offset, bodyStart: offset + rawLine.length,
          allowed: opener[1] === '' && opener[2] === '```'
            && /^(?:json)?[ \t]*$/.test(opener[3]),
        };
      }
    }
    if (openFence) throw invalidResponse;
    const before = response.slice(0, start);
    const after = response.slice(end + 1);
    let preamble;
    if (containingFence) {
      if (!containingFence.allowed || fenceCount !== 1
          || containingFence.closeStart === undefined || containingFence.closeStart <= end
          || response.slice(containingFence.bodyStart, start).trim()
          || response.slice(end + 1, containingFence.closeStart).trim()
          || response.slice(containingFence.closeEnd).trim()) {
        throw invalidResponse;
      }
      preamble = response.slice(0, containingFence.start);
    } else if ((start === 0 || /[\r\n]/.test(response[start - 1])) && !after.trim()) {
      preamble = before;
      const paragraph = preamble.replace(/\r\n?|\n/g, '\n').split(/\n[ \t]*\n/).at(-1);
      if (paragraph.split('\n').some(line => line
          && (!/^\p{L}/u.test(line) || /[\u2028\u2029]/u.test(line)))) {
        throw invalidResponse;
      }
    } else {
      throw invalidResponse;
    }
    const narration = preamble.replace(/`[^{}\[\]"`\r\n\u2028\u2029]+`/g, ' ');
    if (/[{}\[\]"`]/.test(narration)
        || /(?:^|\s)(?:null|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s|$)/.test(narration)) {
      throw invalidResponse;
    }
    try { packet = JSON.parse(response.slice(start, end + 1)); } catch { throw invalidResponse; }
  }
  packet = zenReceipt(packet, Error, Error, {}, options);
  // Accounting comes only from the provider envelope; a usage field inside the
  // model-authored packet is not observed provider usage.
  delete packet.usage;
  if (observedUsage !== undefined) {
    packet.usage = redactStructuredValue(observedUsage, options);
  }
  return packet;
}

/**
 * Fail closed (#135 B3): a Zen packet is authority only when the AGY envelope
 * passes the runner's authoritative check (SUCCESS, no denied actions, string
 * response) and the inner packet carries an explicit GO or NO-GO verdict.
 */
export function parseZenEnvelope(stdout, redactOpts = undefined) {
  const options = typeof redactOpts === 'string' ? { apiKey: redactOpts } : redactOpts;
  const envelope = parseResponseEnvelope(stdout, { role: 'zen' });
  if (!envelope.ok) {
    const rawMsg = `zen envelope rejected: ${envelope.error}${envelope.finished_reason ? ` (${envelope.finished_reason})` : ''}${envelope.denied_actions ? ` ${JSON.stringify(envelope.denied_actions)}` : ''}`;
    throw new Error(redactStructuredValue(rawMsg, options));
  }
  return parseZenPacketText(envelope.response, envelope.usage, options);
}

/**
 * Resolves Zen's exact slug from the frozen ROLE_POLICY_TABLE against the
 * installed agy surface. NTG_ZEN_MODEL pins a slug explicitly instead.
 */
export function resolveZenModel({ agyPath: explicitAgyPath, installedModels, ...rest } = {}) {
  assertNoAuthorityExpansion(ZEN_ROLE, rest);
  const pinned =
    rest.env && Object.prototype.hasOwnProperty.call(rest.env, 'NTG_ZEN_MODEL')
      ? rest.env.NTG_ZEN_MODEL
      : process.env.NTG_ZEN_MODEL;
  if (pinned !== undefined && pinned !== '') {
    if (typeof pinned !== 'string' || !pinned.trim()) {
      throw new UnresolvedModelSlugError(
        ZEN_ROLE,
        'NTG_ZEN_MODEL cannot be whitespace-only',
        { reason: 'INVALID_OVERRIDE' }
      );
    }
    return pinned.trim();
  }
  return resolveSlug(ZEN_ROLE, {
    ...rest,
    ...(explicitAgyPath ? { agyPath: explicitAgyPath } : { agyPath: undefined }),
    installedModels,
  });
}

/**
 * Stage 0 (§4): Zen stops as review-pending when the Carbon pool is exhausted
 * (it never degrades to a cheaper model). The persisted candidate stays reviewable;
 * the `review` command re-runs this gate after the pool resets.
 */
export class ZenReviewPendingError extends Error {
  constructor(state = argonQuotaBreakerState()) {
    const reset = state?.reset_seconds != null
      ? `한도는 약 ${formatDurationKo(state.reset_seconds)} 뒤 복구`
      : '복구 시점을 agy가 알려주지 않았습니다';
    super(`젠 검증 보류: 고급 모델(Carbon) 한도 소진(${reset}). 완성된 결과물은 그대로 보관되어 있고, 한도 복구 뒤 review 명령으로 검증만 다시 실행할 수 있습니다.`);
    this.name = 'ZenReviewPendingError';
    this.code = 'ZEN_REVIEW_PENDING';
    this.reset_seconds = state?.reset_seconds ?? null;
  }
}

/**
 * Native, independent Zen review. Zen is model-pinned by policy rather than by
 * `--agent zen`: the agent is not natively selectable, so the shipped role body
 * (frontmatter stripped) is prepended to the prompt and the exact slug comes
 * from the same frozen policy table the runner roles use. NTG_ZEN_MODEL
 * overrides the resolved slug. When the policy model reports exhausted quota,
 * the review retries once on the policy's quotaFallback model; a pinned slug
 * never falls back. When that Carbon fallback pool is also exhausted (or the
 * run-scoped Carbon/Argon breaker is already tripped), the review stops pending
 * instead of degrading to a cheaper model.
 *
 * When provider is 'google-ai-studio', invokes Zen via `invokeStudio` with the
 * guarded tool adapter (`hooks/shell-safety-guard.py` + `hooks/zen-shell-guard.py`)
 * and returns a Promise. When provider is 'agy' (default), executes synchronously.
 */
export function nativeZen(request, opts = {}) {
  return invokeProvider(() => dispatchZen(request, opts), opts);
}

function dispatchZen(request, opts) {
  const {
    agyPath: explicitAgyPath,
    cwd = process.cwd(),
    installedModels,
    provider,
    studioFallback = false,
    apiKey,
    fetchImpl,
    env: customEnv,
    enableTools,
    maxToolTurns,
    studioModel,
    modelOverride,
    roleBodyDir,
    commandTimeoutMs,
    guardTimeoutMs,
    shellSafetyGuardPath,
    zenShellGuardPath,
    pythonBin,
    delegateHandler,
    delegationChain,
    maxDelegationDepth,
  } = opts;
  const startTime = Date.now();
  const hasExplicitTimeout = typeof opts.timeout === 'number' && Number.isFinite(opts.timeout);
  const hasExplicitDeadline = typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs);
  const timeout = hasExplicitTimeout
    ? opts.timeout
    : hasExplicitDeadline
      ? Math.max(0, opts.deadlineMs - startTime)
      : 600000;
  const deadlineMs = hasExplicitDeadline
    ? hasExplicitTimeout
      ? Math.min(opts.deadlineMs, startTime + opts.timeout)
      : opts.deadlineMs
    : startTime + timeout;
  const effectiveEnv =
    customEnv && typeof customEnv === 'object' ? { ...process.env, ...customEnv } : process.env;
  const redactOpts = { apiKey, env: effectiveEnv };
  const redact = (text) => redactStudioKey(text, redactOpts);
  const resolvedProvider = resolveProvider({ provider, env: effectiveEnv });
  const studioFallbackEnabled = resolvedProvider === PROVIDER_AUTO || studioFallback === true;

  const sanitizedZenRequest =
    request && typeof request === 'object' && request.contract && typeof request.contract === 'object' && 'harness' in request.contract
      ? {
          ...request,
          contract: Object.fromEntries(Object.entries(request.contract).filter(([k]) => k !== 'harness')),
        }
      : request;
  const instruction = (request?.candidates
    ? 'Verify the entire final integrated tree against every [milestone] criterion in contract.acceptance_criteria. Check each candidate coverage table. For NO-GO include repair_milestones (IDs of affected milestones; [] if replan required). '
    : 'Independently verify the candidate against its milestone contract. ')
    + 'Return only a bare JSON object with milestone_id, plan_version and result_ref echoed unchanged, '
    + 'verdict (GO or NO-GO), verification_evidence (non-empty array naming each acceptance '
    + 'criterion by its exact text: {"classification": "OBSERVED", "criterion": "exact acceptance '
    + 'criterion text", "result": "..."}) and, for NO-GO, '
    + 'repair_needs (non-empty string). When the request contract carries '
    + 'coverage_sites, check the candidate coverage_table rows against them; '
    + 'still search beyond the table. Request:\n' + JSON.stringify(sanitizedZenRequest);

  const invokeZenViaStudio = async (fallbackMeta = null) => {
    const studioRoute = resolveStudioRoute(ZEN_ROLE, {
      ...opts,
      studioModel,
      modelOverride,
      env: effectiveEnv,
      apiKey,
    });
    const res = await invokeStudio(
      ZEN_ROLE,
      { task: instruction },
      {
        model: studioRoute.model,
        enableTools: enableTools ?? true,
        cwd,
        ...(hasExplicitTimeout ? { timeout: opts.timeout } : {}),
        deadlineMs,
        env: effectiveEnv,
        apiKey,
        fetchImpl,
        maxToolTurns,
        roleBodyDir,
        commandTimeoutMs,
        guardTimeoutMs,
        shellSafetyGuardPath,
        zenShellGuardPath,
        pythonBin,
        delegateHandler,
        delegationChain,
        maxDelegationDepth,
      }
    );
    if (!res.ok) {
      const err = new Error(
        redact(`zen studio invocation failed: ${res.error}${res.message ? `: ${res.message}` : ''}`)
      );
      err.error = res.error;
      err.provider = PROVIDER_STUDIO;
      throw err;
    }
    const packet = parseZenPacketText(res.response, normalizeStudioUsage(res.usage), redactOpts);
    packet.duration_ms = Math.max(0, Date.now() - startTime);
    packet.slug = redact(studioRoute.model);
    packet.provider = PROVIDER_STUDIO;
    if (fallbackMeta) {
      Object.assign(packet, redactStructuredValue(fallbackMeta, redactOpts));
    }
    return packet;
  };

  if (resolvedProvider === PROVIDER_STUDIO) {
    return invokeZenViaStudio();
  }

  const remainingMs = () => deadlineMs - Date.now();
  if (installedModels === undefined) {
    const refusal = realAgyRefusalUnderNodeTest(explicitAgyPath);
    if (refusal) {
      throw new Error(refusal.message);
    }
  }

  let slug;
  try {
    const discoveryRem = remainingMs();
    if (discoveryRem <= 0) {
      throw createDeadlineTimeoutError(ZEN_ROLE);
    }
    slug = resolveZenModel({
      ...opts,
      ...(explicitAgyPath ? { agyPath: explicitAgyPath } : { agyPath: undefined }),
      installedModels,
      timeout: Math.max(1, discoveryRem),
    });
  } catch (err) {
    if (
      resolvedProvider === PROVIDER_AUTO &&
      isEligiblePreSpawnStudioFallbackError(err, ZEN_ROLE) &&
      hasStudioApiKey(redactOpts)
    ) {
      if (remainingMs() <= 0) {
        throw createDeadlineTimeoutError(ZEN_ROLE);
      }
      return invokeZenViaStudio({
        fallback_from: PROVIDER_AGY,
        fallback_reason: err.reason || err.error || 'UNRESOLVED_MODEL_SLUG',
      });
    }
    throw err;
  }
  const spawnRefusal = realAgyRefusalUnderNodeTest(explicitAgyPath);
  if (spawnRefusal) {
    throw new Error(spawnRefusal.message);
  }
  const agyBin = explicitAgyPath || process.env.AGY_PATH || 'agy';
  const prompt = `${loadNativeRoleBody(ZEN_ROLE, { roleBodyDir, env: effectiveEnv })}\n\n${instruction}`;
  const args = [
    '--model', slug,
    '--output-format', 'json', '--dangerously-skip-permissions', '-p', prompt,
  ];
  // Zen is independent of the execution tree; inject NTG_ACTIVE_ROLE=zen (#201 A4)
  // so shell-safety-guard and zen-shell-guard enforce non-mutation across all tools.
  const env = { ...effectiveEnv, NTG_ACTIVE_ROLE: 'zen', NTG_BOBCAT_ACCESS: 'full' };
  // Stage 0: Zen's verification test runs never launch live models either.
  if (process.env.NTG_LIVE_TESTS !== '1') env.SKIP_LIVE_TESTS = '1';
  const spawnZen = () => {
    const rem = remainingMs();
    if (rem <= 0) {
      return { error: createDeadlineTimeoutError(ZEN_ROLE), status: null, stdout: '', stderr: '' };
    }
    return spawnSync(agyBin, args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: Math.max(1, rem),
      killSignal: 'SIGKILL',
      maxBuffer: 20 * 1024 * 1024,
    });
  };
  const buildZenPendingError = () => {
    const err = new ZenReviewPendingError();
    if (studioFallbackEnabled) {
      const hasStudioKey = hasStudioApiKey(redactOpts);
      const studioModelCandidate = hasStudioKey
        ? safeStudioModelForRole(ZEN_ROLE, { studioModel, modelOverride, env: effectiveEnv, apiKey })
        : null;
      attachStateAwareHandoff(err, ZEN_ROLE, { hasStudioKey, studioModel: studioModelCandidate });
    }
    return err;
  };
  let r = spawnZen();
  if (!r.error && r.status !== 0 && QUOTA_EXHAUSTED_RE.test(`${r.stderr}\n${r.stdout}`)) {
    if (effectiveEnv.NTG_ZEN_MODEL) {
      // Pinned slug: never falls back. A pinned Carbon/Argon slug still trips the
      // breaker so later scarce-pool seats in this run fail fast (§4).
      if (isArgonSlug(slug)) {
        tripArgonQuotaBreaker({ seat: ZEN_ROLE, slug, text: `${r.stderr}\n${r.stdout}` });
        throw buildZenPendingError();
      }
    } else {
      const fallbackRem = remainingMs();
      if (fallbackRem <= 0) {
        throw createDeadlineTimeoutError(ZEN_ROLE);
      }
      const fallback = resolveSlug(ZEN_ROLE, {
        ...(explicitAgyPath ? { agyPath: explicitAgyPath } : { agyPath: undefined }),
        installedModels,
        quotaFallback: true,
        timeout: Math.max(1, fallbackRem),
      });
      // Breaker already tripped by an earlier Carbon/Argon seat: no extra failing call.
      if (argonBreakerBlocksSlug(fallback)) throw buildZenPendingError();
      process.stderr.write(redact(`ntg-vnext: zen model ${slug} is out of quota; retrying on ${fallback}\n`));
      slug = fallback;
      args[args.indexOf('--model') + 1] = slug;
      r = spawnZen();
      if (!r.error && r.status !== 0) {
        const fallbackOutput = `${r.stderr}\n${r.stdout}`;
        if (isArgonSlug(fallback) && QUOTA_EXHAUSTED_RE.test(fallbackOutput)) {
          tripArgonQuotaBreaker({ seat: ZEN_ROLE, slug: fallback, text: fallbackOutput });
          throw buildZenPendingError();
        }
      }
    }
  }
  const duration_ms = Math.max(0, Date.now() - startTime);
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = new Error(`zen invocation exited ${r.status}: ${redact(r.stderr || '').slice(-500)}`);
    if (studioFallbackEnabled && QUOTA_EXHAUSTED_RE.test(`${r.stderr || ''}\n${r.stdout || ''}`)) {
      const hasStudioKey = hasStudioApiKey(redactOpts);
      const studioModelCandidate = hasStudioKey
        ? safeStudioModelForRole(ZEN_ROLE, { studioModel, modelOverride, env: effectiveEnv, apiKey })
        : null;
      attachStateAwareHandoff(err, ZEN_ROLE, { hasStudioKey, studioModel: studioModelCandidate });
    }
    throw err;
  }
  let packet;
  try {
    packet = parseZenEnvelope(r.stdout, redactOpts);
  } catch (err) {
    if (
      studioFallbackEnabled &&
      QUOTA_EXHAUSTED_RE.test(r.stdout || '') &&
      /^zen envelope rejected:/i.test(String(err?.message ?? ''))
    ) {
      const hasStudioKey = hasStudioApiKey(redactOpts);
      const studioModelCandidate = hasStudioKey
        ? safeStudioModelForRole(ZEN_ROLE, { studioModel, modelOverride, env: effectiveEnv, apiKey })
        : null;
      attachStateAwareHandoff(err, ZEN_ROLE, { hasStudioKey, studioModel: studioModelCandidate });
    }
    throw err;
  }
  packet.duration_ms = duration_ms;
  packet.slug = redact(slug);
  return packet;
}

/**
 * Native specialist invocation for direct workers (Bobcat, Jaguar, Puma) and
 * cross-caller Strix Halo review when running live without injected test adapters.
 *
 * Executes synchronously on the default 'agy' provider. Returns a Promise when
 * 'google-ai-studio' is selected explicitly or when a strictly read-only specialist
 * (`strix-halo`, `jaguar`) transparently fails over on AGY quota exhaustion.
 */
export function nativeSpecialist(role, slice, opts = {}) {
  return invokeNativeSpecialist(role, slice, opts);
}


/**
 * Specialist workers run inside the Bulldozer AGY process. The candidate's
 * `delegations` array is a model-authored claim, not an observed invocation:
 * it carries no native invocation identity, duration or provider usage. These
 * claims are recorded as declared/unverified telemetry only and never counted
 * as measured accounting (Refs #164 gate review).
 */
function nativeDelegations(candidate, role) {
  if (role !== 'bulldozer' || !candidate || typeof candidate !== 'object'
      || Array.isArray(candidate) || !Array.isArray(candidate.delegations)) {
    return [];
  }
  const allowed = new Set(['jaguar', 'puma', 'bobcat', 'strix-halo']);
  return candidate.delegations.filter(delegation => delegation
    && typeof delegation === 'object' && !Array.isArray(delegation)
    && typeof delegation.role === 'string'
    && allowed.has(delegation.role.trim().toLowerCase()));
}

/**
 * Owner-verified stale-lock recovery for `recover`: a lock left by a killed
 * supervisor is removed only when the PID it records is no longer alive.
 * A live owner (or an unreadable lock) is refused, never overridden.
 */
export function breakStaleLedgerLock(ledgerPath) {
  const path = resolve(ledgerPath);
  if (!existsSync(dirname(path))) return null;
  const lockPath = join(realpathSync(dirname(path)), `${basename(path)}.lock`);
  if (!existsSync(lockPath)) return null;
  const parsedLock = parseLockFileContent(readFileSync(lockPath, 'utf8'));
  const pid = parsedLock.pid;
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`${lockPath} has no owner PID; refusing stale-lock recovery`);
  try {
    process.kill(pid, 0);
    throw new Error(`${lockPath} is held by live process ${pid}; refusing stale-lock recovery`);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  // The dead supervisor's detached executors (agy and its children) can
  // outlive it. Terminate them and observe their exit before the lock and the
  // active milestone are released, so no replacement can overlap (#135 B2).
  const executors = terminateOrphanedExecutors(pid, realLedgerPath(path));
  unlinkSync(lockPath);
  return { lock: lockPath, dead_owner_pid: pid, terminated_executors: executors };
}

function realLedgerPath(path) {
  return join(realpathSync(dirname(path)), basename(path));
}

function processEnviron(pid) {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  } catch {
    return null; // exited, zombie, or not ours
  }
}

function processGroup(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
  } catch {
    return null;
  }
}

/** Blocks until `pid` has terminated (zombie or reaped) or the bound elapses, via pidfd. */
function awaitExit(pid, ms) {
  const r = spawnSync('python3', ['-c', [
    'import os, select, sys',
    'try:',
    '    fd = os.pidfd_open(int(sys.argv[1]))',
    'except ProcessLookupError:',
    '    sys.exit(0)',
    'p = select.poll()',
    'p.register(fd, select.POLLIN)',
    'sys.exit(0 if p.poll(int(sys.argv[2])) else 1)',
  ].join('\n'), String(pid), String(ms)], { encoding: 'utf8', timeout: ms + 5000 });
  return !r.error && r.status === 0;
}

/**
 * Finds every process that inherited this ledger's dead supervisor markers,
 * SIGKILLs it and its process group, and waits for each to terminate.
 * Throws (leaving the lock in place) when termination cannot be observed.
 */
export function terminateOrphanedExecutors(deadPid, ledgerPath) {
  if (!existsSync('/proc/self/environ')) {
    throw new Error('cannot verify executor termination without /proc; refusing stale-lock recovery');
  }
  const want = [`${SUPERVISOR_PID_ENV}=${deadPid}`, `${SUPERVISOR_LEDGER_ENV}=${ledgerPath}`];
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    const env = processEnviron(name);
    if (env && want.every(entry => env.includes(entry))) found.push({ pid: Number(name), pgid: processGroup(name) });
  }
  const kill = (target) => {
    try { process.kill(target, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  for (const { pid, pgid } of found) {
    if (pgid && pgid > 1 && pgid !== process.pid) kill(-pgid);
    kill(pid);
  }
  const survivors = found.filter(({ pid }) => !awaitExit(pid, EXECUTOR_EXIT_WAIT_MS));
  if (survivors.length) {
    throw new Error(`executors ${survivors.map(s => s.pid).join(', ')} of dead supervisor ${deadPid} did not exit; refusing stale-lock recovery`);
  }
  return found.map(({ pid }) => pid);
}

function addLightweightStatus(out, { run, warning }, options) {
  if (warning) out.lightweight_warning = warning;
  if (!run) return;
  const details = run.details ?? run;
  const worker = run.worker_result;
  const review = run.halo_review;
  const missing = 'not recorded';
  const changes = details.changes_made ?? worker?.changes_made;
  const duration = Number.isFinite(details.duration_ms) ? `${details.duration_ms} ms` : missing;
  out.lightweight = redactReview({
    run: `Track L: ${details.task || run.goal || run.run_id} — ${run.status}`,
    worker: `Worker: ${details.worker_model ?? worker?.slug ?? worker?.model ?? missing}; changed: ${
      Array.isArray(changes) ? changes.join(', ') || 'none' : changes ?? missing}`,
    reviewer: `Reviewer: ${details.reviewer_model ?? review?.slug ?? review?.model ?? missing}; verdict: ${
      details.reviewer_verdict ?? review?.verdict ?? missing}`,
    timing: `Started: ${details.started_at ?? missing}; duration: ${duration}`,
  }, options);
  const id = details.milestone_id ?? run.run_id;
  const sameVersion = run.plan_version == null ||
    String(run.plan_version).replace(/^v/, '') === String(out.state.plan_version).replace(/^v/, '');
  if (run.status === 'COMPLETED' && id === out.next_milestone && sameVersion &&
      !out.state.current_milestone && out.state.next_action === `Ready to delegate initial milestone: ${id}`) {
    out.state = { ...out.state, next_action: `Lightweight run finished for ${id}; the ledger holds no delegation.` };
  }
}

export async function main(argv, deps = {}) {
  const opts = parseArgs(argv, deps.env ?? process.env);
  if (opts.command !== 'recover') {
    // Mark every executor this supervisor spawns so a later recover can find
    // and terminate it if this process dies (inherited via the runner's env).
    const path = resolve(opts.ledger);
    process.env[SUPERVISOR_PID_ENV] = String(process.pid);
    process.env[SUPERVISOR_LEDGER_ENV] = existsSync(dirname(path)) ? realLedgerPath(path) : path;
  }
  const staleLock = opts.command === 'recover' ? breakStaleLedgerLock(opts.ledger) : null;
  const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

  // An omitted --plan is intentional planless execution. ANY supplied value
  // that cannot be resolved (blank, missing, unreadable, malformed, or a
  // requested milestone absent from the plan) must be refused before a
  // worker, reviewer, or ledger write can substitute a different scope.
  const planSupplied = opts.plan !== undefined;
  const milestoneSupplied = opts.milestone !== undefined;
  const refuseUnresolvedPlan = reason => {
    const track = opts.track ?? 'L';
    const result = {
      track,
      status: 'BLOCKED',
      verified: false,
      run_id: opts.milestone ?? null,
      blockers: [reason],
    };
    return {
      code: 2,
      out: {
        track,
        status: 'BLOCKED',
        run_id: opts.milestone ?? null,
        blockers: [reason],
        results: [result],
      },
    };
  };
  let resolvedPlanDoc = null;
  let resolvedPlanMilestone = null;
  // R9-2: this check must not depend on --plan. A supplied blank milestone is
  // always a structured refusal, never a runner runId exception.
  if (opts.command === 'run' && milestoneSupplied &&
      (typeof opts.milestone !== 'string' || !opts.milestone.trim())) {
    return refuseUnresolvedPlan(
      'Requested milestone is blank; refusing to substitute the worker\'s scope'
    );
  }
  // R10-1: a planless --milestone becomes a run id and, on escalation, a
  // ledger milestone key. Refuse reserved Object.prototype names before any
  // provider call or ledger write, including resume (run --all).
  if (opts.command === 'run' && milestoneSupplied && isReservedMilestoneId(opts.milestone)) {
    return refuseUnresolvedPlan(
      `Milestone id '${opts.milestone}' is reserved and cannot be used as a ledger key`
    );
  }
  if (opts.command === 'run' && planSupplied) {
    const requestedPlan = typeof opts.plan === 'string' ? opts.plan : '';
    // A whitespace-only argument is a real path when that exact file exists
    // (for example a file literally named "   "). Otherwise it is blank and
    // cannot be allowed to collapse into intentional planless execution.
    const planExists = requestedPlan !== '' && existsSync(requestedPlan);
    if (!requestedPlan.trim() && !planExists) {
      return refuseUnresolvedPlan(
        `Requested plan '${requestedPlan}' is blank; refusing to substitute the worker's scope`
      );
    }
    if (!planExists) {
      return refuseUnresolvedPlan(
        `Requested plan '${requestedPlan}' was not found; refusing to substitute the worker's scope`
      );
    }
    try {
      resolvedPlanDoc = readJson(requestedPlan);
    } catch (error) {
      return refuseUnresolvedPlan(
        `Requested plan '${requestedPlan}' could not be read: ${error?.message ?? error}`
      );
    }
    if (!resolvedPlanDoc || typeof resolvedPlanDoc !== 'object' || Array.isArray(resolvedPlanDoc)) {
      return refuseUnresolvedPlan(
        `Requested plan '${requestedPlan}' does not contain a usable plan`
      );
    }
    const reservedId = findReservedMilestoneId(resolvedPlanDoc);
    if (reservedId) {
      return refuseUnresolvedPlan(
        `Milestone id '${reservedId}' is reserved and cannot be used as a ledger key`
      );
    }
    const milestones = resolvedPlanDoc.milestones;
    if (milestoneSupplied) {
      const requestedMilestone = opts.milestone;
      const found = Array.isArray(milestones)
        ? milestones.find(m => m && typeof m === 'object' && !Array.isArray(m) && m.id === requestedMilestone)
        : null;
      if (!found) {
        return refuseUnresolvedPlan(
          `Milestone '${requestedMilestone}' was not found in requested plan '${requestedPlan}'; refusing to substitute the worker's scope`
        );
      }
      const problem = milestoneUsabilityProblem(found);
      if (problem) {
        return refuseUnresolvedPlan(
          `Milestone '${requestedMilestone}' in requested plan '${requestedPlan}' is not usable: ${problem}`
        );
      }
      resolvedPlanMilestone = found;
    } else {
      if (!Array.isArray(milestones) || milestones.length === 0) {
        return refuseUnresolvedPlan(
          `Requested plan '${requestedPlan}' does not contain a usable milestone plan`
        );
      }
      const first = milestones[0];
      const problem = milestoneUsabilityProblem(first);
      if (problem) {
        return refuseUnresolvedPlan(
          `Requested plan '${requestedPlan}' does not contain a usable first milestone: ${problem}`
        );
      }
      resolvedPlanMilestone = first;
    }
  }

  // Stage 1: init validates the coverage probes against the working tree
  // (per-probe hit ceiling) before any ledger exists, so a noisy probe fails
  // the command instead of shipping a busywork packet to every worker.
  let initialPlan;
  if (opts.command === 'init') {
    initialPlan = readJson(opts.plan);
    const reservedId = findReservedMilestoneId(initialPlan);
    if (reservedId) {
      return refuseUnresolvedPlan(
        `Milestone id '${reservedId}' is reserved and cannot be used as a ledger key`
      );
    }
    validateProbeHitCounts(initialPlan);
    if (opts.track) {
      initialPlan = { ...initialPlan, track: opts.track };
    }
  }

  const getLedger = () => AuthoritativeLedger.getInstance(opts.ledger);
  const effectiveEnv = deps.env ?? process.env;
  const redactVnext = (text, extraOpts = {}) =>
    redactStudioKey(text, {
      apiKey: extraOpts.apiKey ?? deps.runnerOptions?.apiKey,
      env: extraOpts.env ?? effectiveEnv,
    });
  const explicitProvider =
    opts.provider ??
    deps.provider ??
    deps.runnerOptions?.provider ??
    (effectiveEnv.NTG_PROVIDER !== undefined && effectiveEnv.NTG_PROVIDER !== ''
      ? effectiveEnv.NTG_PROVIDER
      : undefined);
  const resolvedProvider = resolveProvider({
    provider: explicitProvider,
    env: effectiveEnv,
  });

  // Stage 0: without an explicit --timeout / NTG_RUNNER_TIMEOUT_S, each role
  // invocation takes its ROLE_TIMEOUT_S default at the call sites below.
  const spineRunnerOptions = {
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    ...deps.runnerOptions,
    ...(explicitProvider !== undefined ? { provider: resolvedProvider } : {}),
    ...(deps.env && !deps.runnerOptions?.env ? { env: deps.env } : {}),
  };
  const roleTimeoutMs = role => resolveInvocationTimeoutMs(role, opts);

  let ledgerOpen = false;
  let controller;
  let hostStudioDelegateHandler = deps.runnerOptions?.delegateHandler;

  // Display-only GUI event stream (#175): one events.jsonl line beside the
  // ledger per runner-dispatched role invocation start/end. Best-effort: an
  // append failure warns and never changes the invocation outcome. The
  // authoritative ledger is untouched by this path.
  const eventLog = deps.eventLog ?? createEventLog({ dir: dirname(resolve(opts.ledger)) });
  const emitEvent = async (fields) => {
    try {
      await eventLog.append(makeEvent(fields));
    } catch (error) {
      console.error(`events.jsonl append failed: ${error?.code || error?.name || 'ERROR'}`);
    }
  };

  const wrappedInvokeRole = async (role, packet, runnerOptions = {}) => {
    const startTime = Date.now();
    let milestoneId = packet?.milestone_id ?? packet?.milestoneId ?? null;
    if (!milestoneId && typeof packet?.task === 'string') {
      try {
        const idx = packet.task.indexOf('{');
        if (idx !== -1) {
          const parsed = JSON.parse(packet.task.slice(idx));
          milestoneId = parsed.milestone_id ?? parsed.milestoneId ?? null;
        }
      } catch {}
    }
    if (!milestoneId && ledgerOpen) {
      milestoneId = controller?.state?.current_milestone ?? null;
    }

    const mergedOptions = { ...spineRunnerOptions, ...(runnerOptions || {}) };
    const callEnv = mergedOptions.env ?? effectiveEnv;
    const callProvider = resolveProvider({
      provider: mergedOptions.provider ?? resolvedProvider,
      env: callEnv,
    });
    const discoveryRem = typeof mergedOptions.deadlineMs === 'number' && Number.isFinite(mergedOptions.deadlineMs)
      ? mergedOptions.deadlineMs - Date.now()
      : null;
    let slug = null;
    try {
      if (callProvider === PROVIDER_STUDIO) {
        slug = resolveStudioRoute(role, { ...mergedOptions, env: callEnv }).model;
      } else if (discoveryRem === null || discoveryRem > 0) {
        slug = resolveSlug(role, {
          ...mergedOptions,
          ...(discoveryRem !== null ? { timeout: Math.max(1, discoveryRem) } : {}),
        });
      }
    } catch {}

    await emitEvent({ role, milestone: milestoneId, event: 'start' });

    const baseInvokeRole = deps.invokeRole ?? invoke;
    const hasCallerDeadlineOnly =
      runnerOptions?.deadlineMs !== undefined &&
      runnerOptions?.timeout === undefined &&
      opts.timeoutMs === undefined;
    const effectiveRunnerOptions =
      mergedOptions.timeout === undefined && !hasCallerDeadlineOnly
        ? { ...mergedOptions, timeout: roleTimeoutMs(role) }
        : mergedOptions;
    let result;
    try {
      result = await baseInvokeRole(role, packet, effectiveRunnerOptions);
    } catch (cause) {
      const error = role === 'strix-halo' ? publicReviewError(cause, mergedOptions) : publicRoleError(cause, mergedOptions);
      // Incident WQ-5: verify the durable ledger survived the invocation
      // before recording anything, so a violation is never saved over.
      if (ledgerOpen) {
        verifyLedgerIntegrity(opts.ledger, {
          role, milestoneId, invocationError: redactVnext(String(error?.message ?? error), mergedOptions),
        });
      }
      const elapsed = Math.max(0, Date.now() - startTime);
      if (milestoneId) {
        const ledger = getLedger();
        if (ledger) {
          try {
            ledger.recordUsage(milestoneId, {
              role,
              slug: redactStructuredValue(slug, mergedOptions),
              duration_ms: elapsed,
              usage: undefined,
              status: error?.code || error?.name || 'ERROR',
            });
            ledger.save(opts.ledger);
          } catch {}
        }
      }
      // Same error-code string the ledger usage entry records for this
      // invocation; emitted before the rethrow so the actor never stays
      // working because the invocation failed.
      await emitEvent({
        role, milestone: milestoneId, event: 'end',
        status: error?.code || error?.name || 'ERROR',
        durationMs: elapsed,
      });
      throw error;
    }

    // Incident WQ-5: the durable ledger must have survived the invocation
    // before its result is accounted and saved.
    if (ledgerOpen) {
      verifyLedgerIntegrity(opts.ledger, { role, milestoneId });
    }

    const elapsed = Math.max(0, Date.now() - startTime);
    const duration_ms = typeof result?.duration_ms === 'number' ? result.duration_ms : elapsed;
    const observed = role === 'strix-halo' ? haloUsage(result, mergedOptions) : redactStructuredValue(result, mergedOptions);
    if (observed?.slug) slug = observed.slug;
    const usage = observed?.usage;
    let status = observed?.status ?? observed?.verdict ?? (observed?.ok === false ? (observed?.error ?? 'FAILED') : 'SUCCESS');

    const parsedResponse = role === 'strix-halo' ? observed : redactStructuredValue(unwrapPacket(result), mergedOptions);
    if (parsedResponse && typeof parsedResponse === 'object') {
      if (typeof parsedResponse.status === 'string') status = parsedResponse.status;
      else if (typeof parsedResponse.verdict === 'string') status = parsedResponse.verdict;
    }

    if (milestoneId) {
      const ledger = getLedger();
      if (ledger) {
        try {
          ledger.recordUsage(milestoneId, {
            role,
            slug: redactStructuredValue(slug, mergedOptions),
            duration_ms,
            usage,
            status: String(status || 'UNKNOWN'),
          });
          for (const delegation of nativeDelegations(parsedResponse, role)) {
            // Claimed status and slug are preserved as attribution; duration
            // and usage stay unknown because no runtime event measured them.
            ledger.recordUsage(milestoneId, {
              role: delegation.role.trim().toLowerCase(),
              slug: typeof delegation.slug === 'string' ? delegation.slug : null,
              duration_ms: undefined,
              usage: undefined,
              status: typeof delegation.status === 'string' ? delegation.status : 'DELEGATED',
              source: 'declared',
              verified: false,
            });
          }
          ledger.save(opts.ledger);
        } catch {}
      }
    }
    // Same status string the ledger usage entry records for this invocation.
    await emitEvent({
      role, milestone: milestoneId, event: 'end',
      status: String(status || 'UNKNOWN'),
      durationMs: duration_ms,
    });
    return result;
  };

  const wrappedInvokeZen = async (request, zenOpts = {}) => {
    const startTime = Date.now();
    const milestoneId = request?.milestone_id ?? request?.run_id ?? (ledgerOpen ? controller?.state?.current_milestone : null) ?? null;
    const zenCallOpts = zenOpts && typeof zenOpts === 'object' && !Array.isArray(zenOpts) ? zenOpts : {};
    const hasCallerDeadlineOnly =
      zenCallOpts.deadlineMs !== undefined &&
      zenCallOpts.timeout === undefined &&
      opts.timeoutMs === undefined;
    const mergedZenOpts = {
      ...(hasCallerDeadlineOnly ? {} : { timeout: roleTimeoutMs(ZEN_ROLE) }),
      ...spineRunnerOptions,
      ...zenCallOpts,
    };
    const callEnv = mergedZenOpts.env ?? effectiveEnv;
    const callProvider = resolveProvider({
      provider: mergedZenOpts.provider ?? resolvedProvider,
      env: callEnv,
    });
    const discoveryRem = typeof mergedZenOpts.deadlineMs === 'number' && Number.isFinite(mergedZenOpts.deadlineMs)
      ? mergedZenOpts.deadlineMs - Date.now()
      : null;
    let slug = null;
    try {
      if (callProvider === PROVIDER_STUDIO) {
        slug = resolveStudioRoute(ZEN_ROLE, { ...mergedZenOpts, env: callEnv }).model;
      } else if (discoveryRem === null || discoveryRem > 0) {
        slug = resolveZenModel({
          ...mergedZenOpts,
          env: callEnv,
          ...(discoveryRem !== null ? { timeout: Math.max(1, discoveryRem) } : {}),
        });
      }
    } catch {}

    await emitEvent({ role: 'zen', milestone: milestoneId, event: 'start' });

    const baseInvokeZen = deps.invokeZen
      ? (req) => deps.invokeZen(req, zenCallOpts)
      : (req) => nativeZen(req, mergedZenOpts);
    let verdict;
    try {
      verdict = zenReceipt(await baseInvokeZen(request), Error, Error, {}, mergedZenOpts);
    } catch (cause) {
      const error = publicReviewError(cause, mergedZenOpts);
      // Incident WQ-5: verify the durable ledger survived the invocation
      // before recording anything, so a violation is never saved over.
      if (ledgerOpen) {
        verifyLedgerIntegrity(opts.ledger, {
          role: 'zen', milestoneId, invocationError: redactVnext(String(error?.message ?? error)),
        });
      }
      const elapsed = Math.max(0, Date.now() - startTime);
      if (milestoneId) {
        const ledger = getLedger();
        if (ledger) {
          try {
            ledger.recordUsage(milestoneId, {
              role: 'zen',
              slug: redactStructuredValue(slug, mergedZenOpts),
              duration_ms: elapsed,
              usage: undefined,
              status: error?.code || error?.name || 'ERROR',
            });
            ledger.save(opts.ledger);
          } catch {}
        }
      }
      // Same error-code string the ledger usage entry records; emitted
      // before the rethrow so a failed review cannot stay active.
      await emitEvent({
        role: 'zen', milestone: milestoneId, event: 'end',
        status: error?.code || error?.name || 'ERROR',
        durationMs: elapsed,
      });
      throw error;
    }

    // Incident WQ-5: the durable ledger must have survived the invocation
    // before its verdict is accounted and saved.
    if (ledgerOpen) {
      verifyLedgerIntegrity(opts.ledger, { role: 'zen', milestoneId });
    }

    const elapsed = Math.max(0, Date.now() - startTime);
    const duration_ms = typeof verdict?.duration_ms === 'number' ? verdict.duration_ms : elapsed;
    const usage = verdict?.usage;
    const status = verdict?.verdict ?? verdict?.status ?? 'UNKNOWN';
    if (verdict?.slug) slug = verdict.slug;

    if (milestoneId) {
      const ledger = getLedger();
      if (ledger) {
        try {
          ledger.recordUsage(milestoneId, {
            role: 'zen',
            slug: redactStructuredValue(slug, mergedZenOpts),
            duration_ms,
            usage,
            status: String(status),
          });
          ledger.save(opts.ledger);
        } catch {}
      }
    }
    // Same verdict string the ledger usage entry records for this review.
    await emitEvent({
      role: 'zen', milestone: milestoneId, event: 'end',
      status: String(status),
      durationMs: duration_ms,
    });
    return verdict;
  };

  const wrappedInvokeSpecialist = async (role, slice, options = {}) => {
    const startTime = Date.now();
    const milestoneId = slice?.milestone_id ?? slice?.milestoneId ?? (ledgerOpen ? controller?.state?.current_milestone : null) ?? null;
    const specialistOptions = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const callEnv = specialistOptions.env ?? spineRunnerOptions.env ?? effectiveEnv;
    const callProvider = resolveProvider({
      provider: specialistOptions.provider ?? spineRunnerOptions.provider ?? resolvedProvider,
      env: callEnv,
    });
    const mergedSpecialistOpts = { ...spineRunnerOptions, ...specialistOptions };
    const discoveryRem = typeof mergedSpecialistOpts.deadlineMs === 'number' && Number.isFinite(mergedSpecialistOpts.deadlineMs)
      ? mergedSpecialistOpts.deadlineMs - Date.now()
      : null;
    let slug = specialistOptions.slug ?? slice?.slug ?? null;
    try {
      if (callProvider === PROVIDER_STUDIO) {
        slug = resolveStudioRoute(role, { ...mergedSpecialistOpts, env: callEnv }).model ?? slug;
      } else if (discoveryRem === null || discoveryRem > 0) {
        slug =
          resolveSlug(role, {
            ...mergedSpecialistOpts,
            ...(discoveryRem !== null ? { timeout: Math.max(1, discoveryRem) } : {}),
          }) ?? slug;
      }
    } catch {}

    await emitEvent({ role, milestone: milestoneId, event: 'start' });

    let result;
    const normalizedRole = typeof role === 'string' && role.trim().toLowerCase() === 'strix_halo'
      ? 'strix-halo'
      : String(role || '').trim().toLowerCase();
    const hasJsonLine = typeof slice?.task === 'string' && /\n\s*\{/.test(slice.task);
    const rolePacket = hasJsonLine
      ? slice
      : {
          ...(slice && typeof slice === 'object' && !Array.isArray(slice) ? slice : { payload: slice }),
          task: `${typeof slice?.task === 'string' && slice.task.trim() ? slice.task.trim() : `Execute ${normalizedRole}`}\n${JSON.stringify(slice ?? {})}`,
        };
    try {
      if (deps.invokeSpecialist) {
        const forwardedOptions = explicitProvider !== undefined && specialistOptions.provider === undefined
          ? { ...specialistOptions, provider: resolvedProvider }
          : specialistOptions;
        result = await deps.invokeSpecialist(role, slice, forwardedOptions);
      } else if (deps.invokeRole) {
        result = await deps.invokeRole(role, rolePacket, { timeout: roleTimeoutMs(role), ...spineRunnerOptions, ...specialistOptions });
      } else if (['strix-halo', 'bobcat', 'jaguar', 'puma'].includes(normalizedRole)) {
        result = await nativeSpecialist(normalizedRole, slice, {
          timeout: roleTimeoutMs(normalizedRole),
          ...spineRunnerOptions,
          ...specialistOptions,
        });
      } else {
        result = await invoke(role, rolePacket, { timeout: roleTimeoutMs(role), ...spineRunnerOptions, ...specialistOptions });
      }
    } catch (cause) {
      const error = normalizedRole === 'strix-halo' ? publicReviewError(cause, mergedSpecialistOpts) : publicRoleError(cause, mergedSpecialistOpts);
      // Incident WQ-5: verify the durable ledger survived the invocation
      // before recording anything, so a violation is never saved over.
      if (ledgerOpen) {
        verifyLedgerIntegrity(opts.ledger, {
          role, milestoneId, invocationError: redactVnext(String(error?.message ?? error), specialistOptions),
        });
      }
      const elapsed = Math.max(0, Date.now() - startTime);
      if (milestoneId) {
        const ledger = getLedger();
        if (ledger) {
          try {
            ledger.recordUsage(milestoneId, {
              role,
              slug: redactStructuredValue(slug, mergedSpecialistOpts),
              duration_ms: elapsed,
              usage: undefined,
              status: error?.code || error?.name || 'ERROR',
            });
            ledger.save(opts.ledger);
          } catch {}
        }
      }
      // Same error-code string the ledger usage entry records for this
      // invocation; emitted before the rethrow so the actor never stays
      // working because the invocation failed.
      await emitEvent({
        role, milestone: milestoneId, event: 'end',
        status: error?.code || error?.name || 'ERROR',
        durationMs: elapsed,
      });
      throw error;
    }

    // Incident WQ-5: the durable ledger must have survived the invocation
    // before its result is accounted and saved.
    if (ledgerOpen) {
      verifyLedgerIntegrity(opts.ledger, { role, milestoneId });
    }

    const elapsed = Math.max(0, Date.now() - startTime);
    const duration_ms = typeof result?.duration_ms === 'number' ? result.duration_ms : elapsed;
    const observed = normalizedRole === 'strix-halo' ? haloUsage(result, mergedSpecialistOpts) : redactStructuredValue(result, mergedSpecialistOpts);
    if (observed?.slug) slug = observed.slug;
    const usage = observed?.usage;
    let status = observed?.status ?? observed?.verdict ?? (observed?.ok === false ? (observed?.error ?? 'FAILED') : 'SUCCESS');

    let parsedResponse = normalizedRole === 'strix-halo' ? observed : unwrapPacket(result);
    if (role !== 'strix-halo' && typeof result === 'string') {
      try { parsedResponse = JSON.parse(result); } catch {}
    }

    if (parsedResponse && typeof parsedResponse === 'object') {
      if (typeof parsedResponse.status === 'string') status = parsedResponse.status;
      else if (typeof parsedResponse.verdict === 'string') status = parsedResponse.verdict;
    }

    if (milestoneId) {
      const ledger = getLedger();
      if (ledger) {
        try {
          ledger.recordUsage(milestoneId, {
            role,
            slug: redactStructuredValue(slug, mergedSpecialistOpts),
            duration_ms,
            usage,
            status: redactStructuredValue(String(status || 'UNKNOWN'), mergedSpecialistOpts),
          });
          ledger.save(opts.ledger);
        } catch {}
      }
    }
    // Same status string the ledger usage entry records for this invocation.
    await emitEvent({
      role, milestone: milestoneId, event: 'end',
      status: redactStructuredValue(String(status || 'UNKNOWN'), mergedSpecialistOpts),
      durationMs: duration_ms,
    });
    return result;
  };

  if (typeof hostStudioDelegateHandler !== 'function') {
    hostStudioDelegateHandler = async ({
      callerRole,
      targetRole,
      task,
      packet: childPacket,
      escalate,
      cwd: childCwd,
      deadlineMs,
      timeoutMs,
      delegationChain,
      maxDelegationDepth,
      env: childEnv,
    }) => {
      if (!isDelegationAllowed(callerRole, targetRole)) {
        const err = new Error(`Role "${callerRole}" is not authorized to delegate to "${targetRole}".`);
        err.error = 'DELEGATION_TARGET_DENIED';
        throw err;
      }
      const remaining = typeof deadlineMs === 'number' && Number.isFinite(deadlineMs)
        ? Math.max(1, deadlineMs - Date.now())
        : timeoutMs;
      const sharedChildOpts = {
        provider: PROVIDER_STUDIO,
        ...(childCwd ? { cwd: childCwd } : {}),
        ...(remaining !== undefined ? { timeout: remaining } : {}),
        ...(typeof deadlineMs === 'number' ? { deadlineMs } : {}),
        ...(escalate ? { escalate: true } : {}),
        ...(Array.isArray(delegationChain) ? { delegationChain } : {}),
        ...(typeof maxDelegationDepth === 'number' ? { maxDelegationDepth } : {}),
        ...(childEnv ? { env: childEnv } : {}),
        delegateHandler: hostStudioDelegateHandler,
      };
      if (targetRole === ZEN_ROLE) {
        return wrappedInvokeZen(
          {
            ...(childPacket && typeof childPacket === 'object' ? childPacket : {}),
            task,
          },
          sharedChildOpts
        );
      }
      if (['strix-halo', 'bobcat', 'jaguar', 'puma'].includes(targetRole)) {
        return wrappedInvokeSpecialist(
          targetRole,
          {
            ...(childPacket && typeof childPacket === 'object' ? childPacket : {}),
            task,
          },
          sharedChildOpts
        );
      }
      return wrappedInvokeRole(
        targetRole,
        {
          ...(childPacket && typeof childPacket === 'object' ? childPacket : {}),
          task,
        },
        sharedChildOpts
      );
    };
    if (spineRunnerOptions.delegateHandler === undefined) {
      spineRunnerOptions.delegateHandler = hostStudioDelegateHandler;
    }
  }

  const resolvedPlanningDecisionValue =
    opts.planningDecision ?? effectiveEnv.NTG_PLANNING_DECISION ?? null;
  const resolvedPlanningDecision = resolvedPlanningDecisionValue
    ? {
        decision: resolvedPlanningDecisionValue,
        digest: opts.planningDecisionDigest ?? effectiveEnv.NTG_PLANNING_DECISION_DIGEST ?? null,
        notes: opts.planningDecisionNote ?? effectiveEnv.NTG_PLANNING_DECISION_NOTE ?? null,
      }
    : (deps.planningDecision ?? null);
  const resolvedRequirePlanningDecision =
    deps.requirePlanningDecision !== undefined
      ? Boolean(deps.requirePlanningDecision)
      : (opts.requirePlanningDecision || effectiveEnv.NTG_REQUIRE_PLANNING_DECISION === '1');
  const rawPiledriverMode =
    opts.piledriver ??
    deps.piledriverMode ??
    (effectiveEnv.NTG_PILEDRIVER_MODE !== undefined && effectiveEnv.NTG_PILEDRIVER_MODE !== ''
      ? effectiveEnv.NTG_PILEDRIVER_MODE
      : undefined);
  const resolvedPiledriverMode = normalizePiledriverMode(rawPiledriverMode, {
    requireInitialPlanning: deps.requireInitialPlanning,
    defaultMode: 'auto',
  });

  const nativeProvider =
    typeof deps.invokeSpecialist !== 'function' &&
    typeof deps.invokeRole !== 'function' &&
    typeof deps.invokeHalo !== 'function';
  controller = new SteamrollerController({
    ledgerPath: opts.ledger,
    lightweightLogPath: deps.lightweightLogPath ?? join(dirname(resolve(opts.ledger)), 'lightweight-runs.jsonl'),
    nativeProvider,
    modelRouter: new ModelRouter({
      ...(deps.runnerOptions ?? {}),
      ...(explicitProvider !== undefined ? { provider: resolvedProvider } : {}),
      ...(deps.env && !deps.runnerOptions?.env ? { env: deps.env } : {}),
    }),
    ...(explicitProvider !== undefined ? { provider: resolvedProvider } : {}),
    invokeRole: wrappedInvokeRole,
    invokeSpecialist: wrappedInvokeSpecialist,
    invokeZen: wrappedInvokeZen,
    ...(typeof deps.reviewPlanningAdvice === 'function' ? { reviewPlanningAdvice: deps.reviewPlanningAdvice } : {}),
    ...(resolvedPlanningDecision ? { planningDecision: resolvedPlanningDecision } : {}),
    requirePlanningDecision: resolvedRequirePlanningDecision,
    piledriverMode: resolvedPiledriverMode,
    runnerOptions: spineRunnerOptions,
    ...(spineRunnerOptions.coverageCwd ? { cwd: spineRunnerOptions.coverageCwd } : {}),
  });

  const isTrackLRun =
    opts.command === 'run' &&
    (opts.track === 'L' ||
      (!existsSync(opts.ledger) &&
        opts.plan === undefined &&
        typeof opts.task === 'string' &&
        opts.task.trim() &&
        controller.classifyTrack({ task: opts.task, trackOverride: opts.track }).track === 'L'));

  if (isTrackLRun) {
    if (existsSync(opts.ledger)) {
      const existing = AuthoritativeLedger.load(opts.ledger);
      if (existing.directSession() || existing.directSession(opts.milestone ?? existing.nextMilestone())?.status === 'SUBMITTED') {
        throw new Error('Cannot run Track L over direct work');
      }
    }
    // The run-level guard above already refused every supplied-but-unresolvable
    // plan and selected the requested/first milestone. An omitted --plan is
    // intentional planless execution.
    const planDoc = planSupplied ? resolvedPlanDoc : null;
    const planMilestone = planSupplied ? resolvedPlanMilestone : null;
    const taskText = opts.task || planMilestone?.objective || planDoc?.goal || 'Lightweight Track L task';
    const goalText = planDoc?.goal || opts.task || '';
    // Normalize once here: a scalar scope is one entry, never a character
    // spread, and the same array is used for packets, digests and ledgers.
    const boundedScope = normalizeBoundedScope(planMilestone?.bounded_scope ?? []);
    const acceptanceCriteria = Array.isArray(planMilestone?.acceptance_criteria)
      ? planMilestone.acceptance_criteria
      : [];
    const planVersion = planDoc?.plan_version ?? 1;
    const planningInputDigest = computePlanningInputDigest({
      task: taskText,
      goal: goalText,
      boundedScope,
      acceptanceCriteria,
      planVersion,
    });
    const stableRunId =
      opts.milestone ??
      `track-l-${createHash('sha256')
        .update(planningInputDigest)
        .digest('hex')
        .slice(0, 12)}`;
    const lResult = await controller.runTrackL({
      runId: stableRunId,
      milestoneId: planMilestone?.id ?? opts.milestone,
      task: taskText,
      goal: goalText,
      workerRole: deps.workerRole ?? null,
      boundedScope,
      acceptanceCriteria,
      planVersion,
      highRiskEscalation: Boolean(opts.escalate),
      piledriverMode: resolvedPiledriverMode,
      ...(explicitProvider !== undefined ? { provider: resolvedProvider } : {}),
      ...(typeof deps.reviewPlanningAdvice === 'function' ? { reviewPlanningAdvice: deps.reviewPlanningAdvice } : {}),
      ...(resolvedPlanningDecision ? { planningDecision: resolvedPlanningDecision } : {}),
      requirePlanningDecision: resolvedRequirePlanningDecision,
    });
    if (
      lResult.status === 'AWAITING_PLANNING_DECISION' ||
      lResult.status === 'NEEDS_REPLAN' ||
      lResult.verified === false
    ) {
      return {
        code: 2,
        out: {
          track: 'L',
          status: lResult.status ?? 'NEEDS_REPLAN',
          run_id: lResult.run_id,
          ...(lResult.advisory_digest ? { advisory_digest: lResult.advisory_digest } : {}),
          planning_pass: lResult.planning_pass ?? null,
          ...(lResult.safety_gate ? { safety_gate: lResult.safety_gate } : {}),
          supervisor_decision: lResult.supervisor_decision ?? null,
          ...(lResult.required_action ? { required_action: lResult.required_action } : {}),
          results: [lResult],
        },
      };
    }
    return {
      code: 0,
      out: {
        track: 'L',
        run_id: lResult.run_id,
        assurance_badge: lResult.assurance_badge,
        results: [lResult],
        record: lResult.record,
      },
    };
  }

  try {
    if (opts.command === 'status') {
      // Saves use atomic rename. Read one snapshot without creating a lock,
      // a directory or a replacement for a live controller's cached ledger.
      const path = resolve(opts.ledger);
      if (existsSync(`${path}.lock`)) throw new LedgerLockedError(`${path}.lock`);
      controller.ledger = AuthoritativeLedger.fromJSON(readJson(path));
    } else {
      controller.openLedger({
        ledgerPath: opts.ledger,
        plan: initialPlan,
        track: opts.command === 'init' ? opts.track : null,
        handleSignals: deps.handleSignals ?? true,
      });
      ledgerOpen = true;
    }
    switch (opts.command) {
      case 'begin': {
        const undecided = controller.ledger.agy_cli_available === null;
        const handoff = controller.beginDirect(opts.milestone, {
          escalate: opts.escalate, onCliAvailable: deps.onCliAvailable,
        });
        const notify = undecided && controller.ledger.agy_cli_available === false;
        return { code: 0, ...(notify ? { notice: 'Install the agy CLI to use Zen with Sonnet 5.5 High.' } : {}),
          out: { ...handoff, state: controller.state } };
      }
      case 'assist': {
        const out = await controller.directAssistant(opts.role, opts);
        const failed = out.verified === false ||
          out.status === 'NEEDS_INSPECTION' || out.status === 'BLOCKED';
        return {
          code: failed ? 2 : 0,
          out,
        };
      }
      case 'finish-halo':
      case 'submit': {
        const result = opts.command === 'finish-halo'
          ? await controller.finishHalo(opts.reviewId, opts.conversationId)
          : await controller.submitDirect(readJson(opts.packet === '-' ? 0 : opts.packet), {
          milestoneId: opts.milestone, escalate: opts.escalate,
        });
        const staged = result.status === 'STAGED' || result.status === 'HALO_ACCEPTED';
        return {
          code: result.verified || staged || ['HALO_REVIEW_NEEDED', 'ZEN_REVIEW_NEEDED', 'WAITING_FOR_STOP'].includes(result.status) ? 0 : 2,
          out: {
            ...result, next_milestone: controller.ledger.nextMilestone(),
            global_completion: result.verified ? controller.declareGlobalCompletion() : null,
            state: controller.state,
          },
        };
      }
      case 'init':
      case 'status': {
        const out = {
          state: controller.state,
          next_milestone: controller.ledger.nextMilestone(),
          needs_alt: recommendNeedsAlt(controller.state.evidence, controller.state._verification_history),
        };
        const rollup = computeUsageRollup(controller.state);
        if (rollup !== null) {
          out.usage = rollup;
        }
        if (opts.command === 'status') {
          addLightweightStatus(out, controller.lightweightLog.latestRun(opts.ledger), spineRunnerOptions);
        }
        return {
          code: 0,
          out,
        };
      }
      case 'navi': {
        if (!opts.task) throw new Error('--task is required');
        const desktop = await controller.requestDesktop(opts.task);
        return {
          code: desktop.status === 'NEEDS_CONFIRMATION' || desktop.status === 'BLOCKED' ? 2 : 0,
          out: { desktop, state: controller.state },
        };
      }
      case 'plan':
        if (!opts.task) throw new Error('--task is required');
        return { code: 0, out: { advisory_plan: await controller.requestPlan(opts.task), adopted: false } };
      case 'alt':
        if (!opts.task) throw new Error('--task is required');
        return {
          code: 0,
          out: {
            advisory_alt: await controller.requestAltFraming(opts.task, {
              milestone: opts.milestone, escalate: opts.escalate,
            }),
            adopted: false,
          },
        };
      case 'tactical-replan': {
        const plan = readJson(opts.plan);
        const reservedId = findReservedMilestoneId(plan);
        if (reservedId) {
          return refuseUnresolvedPlan(
            `Milestone id '${reservedId}' is reserved and cannot be used as a ledger key`
          );
        }
        return { code: 0, out: { state: controller.adoptTacticalReplan(plan) } };
      }
      case 'replan': {
        const plan = readJson(opts.plan);
        const reservedId = findReservedMilestoneId(plan);
        if (reservedId) {
          return refuseUnresolvedPlan(
            `Milestone id '${reservedId}' is reserved and cannot be used as a ledger key`
          );
        }
        return { code: 0, out: { state: controller.adoptReplan(plan) } };
      }
      case 'recover': {
        if (!opts.evidence) throw new Error('--evidence is required');
        // #175: the interrupted invocation's end is observed here, not by its
        // dead supervisor. The ledger records no active role and no duration,
        // so the end line carries null for both; the status mirrors the
        // ledger's INVOCATION_FAILURE record for the same milestone.
        const interruptedMilestone = controller.state.current_milestone;
        controller.endInterruptedInvocation({ classification: 'OBSERVED', detail: opts.evidence, stale_lock: staleLock });
        await emitEvent({ role: null, milestone: interruptedMilestone, event: 'end', status: 'INVOCATION_FAILURE' });
        return { code: 0, out: { stale_lock_removed: staleLock, state: controller.state } };
      }
      case 'review': {
        // Gate-only retry (§4): re-run Zen on the last persisted candidate
        // without re-executing any milestone work.
        const review = opts.reviewId
          ? await controller.finishZen(opts.reviewId, opts.conversationId)
          : await controller.reviewCandidate(opts.milestone ?? null);
        const pending = ['ZEN_REVIEW_NEEDED', 'WAITING_FOR_STOP'].includes(review.status);
        return { code: review.verified || pending ? 0 : 2, out: {
          review,
          ...(opts.reviewId && review.verified ? { global_completion: controller.declareGlobalCompletion() } : {}),
          state: controller.state,
        } };
      }
      case 'run': {
        if (controller.ledger.directSession()) {
          throw new Error('Direct work is active; use submit or recover with observed evidence');
        }
        const classification = controller.classifyTrack({
          task: opts.task || controller.state.goal,
          targetFiles: controller.state.milestones.flatMap(m => m.bounded_scope ?? []),
          milestoneCount: controller.state.milestones.length,
          highRisk: Boolean(opts.escalate),
          trackOverride: opts.track ?? controller.state.track ?? null,
        });
        const effectiveTrack = classification.track === 'L' ? 'S' : classification.track;
        if (opts.track) {
          controller.setTrack(effectiveTrack);
        }
        const results = [];
        let id = opts.milestone ?? controller.ledger.nextMilestone();
        if (!id && controller.ledger.integrated && !controller.state.completed_milestones.length) {
          id = '@final';
        }
        while (id) {
          const result = await controller.runMilestone(id, {
            track: effectiveTrack,
            highRisk: Boolean(opts.escalate),
          });
          results.push({ milestone_id: id, ...result });
          if (!result.verified && result.status !== 'HALO_ACCEPTED') {
            return {
              code: 2,
              out: {
                track: effectiveTrack,
                assurance_badge: 'ZEN_DURABLE',
                status: result.status,
                verified: result.verified,
                halo_status: result.halo_status ?? null,
                ...(result.status === 'AWAITING_PLANNING_DECISION' || result.status === 'NEEDS_REPLAN'
                  ? {
                      status: result.status,
                      advisory_digest: result.advisory_digest ?? null,
                      planning_pass: result.planning_pass ?? null,
                      ...(result.safety_gate ? { safety_gate: result.safety_gate } : {}),
                      supervisor_decision: result.supervisor_decision ?? null,
                      ...(result.required_action ? { required_action: result.required_action } : {}),
                    }
                  : {}),
                results,
                state: controller.state,
              },
            };
          }
          if (!opts.all || opts.milestone) break;
          id = controller.ledger.nextMilestone();
        }
        const remaining = controller.ledger.nextMilestone();
        const completion = remaining === null && controller.state.completed_milestones.length === controller.state.milestones.length
          ? controller.declareGlobalCompletion() : null;
        return {
          code: 0,
          out: {
            track: effectiveTrack,
            assurance_badge: 'ZEN_DURABLE',
            halo_status: results.at(-1)?.halo_status ?? null,
            results,
            global_completion: completion,
            next_milestone: remaining,
            state: controller.state,
          },
        };
      }
      default:
        throw new Error(USAGE);
    }
  } finally {
    ledgerOpen = false;
    controller.close();
  }
}

/** npm bin shims invoke this file through a symlink; compare real paths (#135 B1). */
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export const REPORT_PROMPT_QUESTION = 'Report this problem as an issue? (y/N)';

/**
 * Evaluates whether an issue report prompt should be shown.
 * Prompts only when both stdin and stderr are TTYs, and skips when CI is set
 * or NTG_NO_REPORT_PROMPT=1.
 */
export function shouldPromptForReport({ stdin = process.stdin, stderr = process.stderr, env = process.env } = {}) {
  // Presence check: CI suppresses the prompt even when set to an empty
  // string (#168 B6).
  if ('CI' in env) return false;
  if (env.NTG_NO_REPORT_PROMPT === '1') return false;
  return Boolean(stdin?.isTTY && stderr?.isTTY);
}

/**
 * Top-level CLI execution for ntg-vnext.
 * Runs main(argv, deps), then if the command ended with a problem (rejected
 * promise, or non-zero exit code), prompts interactively or prints the report hint.
 *
 * @param {string[]} argv Command-line arguments without node or script path
 * @param {object} [io={}] Injected I/O, environment, and dependencies for testing
 * @returns {Promise<{ code: number, out?: object, error?: Error }>}
 */
export async function runCli(argv, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const prompt = io.prompt ?? null;
  const reportIssue = io.reportIssue ?? reportIssueCli;
  const deps = io.deps ?? {};

  let result = null;
  let error = null;
  let exitCode = 0;

  try {
    result = await main(argv, deps);
    exitCode = typeof result?.code === 'number' ? result.code : 0;
    if (result?.notice) stderr.write(`${result.notice}\n`);
    if (result?.out !== undefined) {
      stdout.write(JSON.stringify(result.out, null, 2) + '\n');
    }
  } catch (err) {
    error = err;
    exitCode = 1;
    stderr.write(`ntg-vnext: ${redactStudioKey(String(err?.message ?? err), { env })}\n`);
  }

  const isProblem = error !== null || exitCode !== 0;
  if (isProblem) {
    const ledgerIdx = argv.indexOf('--ledger');
    const ledgerPath = (ledgerIdx !== -1 && argv[ledgerIdx + 1]) ? argv[ledgerIdx + 1] : '<path>';

    if (shouldPromptForReport({ stdin, stderr, env })) {
      stderr.write(`${REPORT_PROMPT_QUESTION}\n`);
      let answer = '';
      if (typeof prompt === 'function') {
        answer = await prompt(REPORT_PROMPT_QUESTION);
      } else {
        const rl = createInterface({ input: stdin, output: stderr });
        answer = await new Promise((res) => {
          let settled = false;
          rl.question('', (ans) => {
            settled = true;
            rl.close();
            res(ans);
          });
          rl.once('close', () => {
            if (!settled) res('');
          });
        });
      }

      const normalized = typeof answer === 'string' ? answer.trim().toLowerCase() : '';
      if (normalized === 'y' || normalized === 'yes') {
        try {
          await reportIssue(['--ledger', ledgerPath], {
            stdin,
            stdout,
            stderr,
            env,
            prompt: io.reportPrompt ?? prompt,
            cwd: io.cwd ?? process.cwd(),
            spawn: io.spawn,
          });
        } catch (reportErr) {
          stderr.write(`ntg-report-issue error: ${reportErr?.message ?? reportErr}\n`);
        }
      }
    } else {
      stderr.write(`To report this issue: ntg-report-issue --ledger ${ledgerPath}\n`);
    }
  }

  return { code: exitCode, out: result?.out, error };
}

if (invokedDirectly()) {
  const argv = process.argv.slice(2);
  // Preserve the argument-free registration shortcut. Ledger commands must
  // never run a separate installer probe, even on an unstamped installation.
  if (!argv.length) ensureInstalledPluginApplied();
  runCli(argv, { deps: {
    onCliAvailable: versionProbe => ensureInstalledPluginApplied({ versionProbe }),
  } }).then(({ code }) => {
    process.exitCode = code;
  });
}
