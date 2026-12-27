import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";

import {
  AuthoritativeLedger,
  InvalidTransitionError,
  MAX_REPAIR_ATTEMPTS,
  StaleVerdictError,
  computeDeliveredTreeDigest,
  deepClone,
  deepFreeze,
  isEvidenceEmpty,
  normalizeCandidateArtifactRef,
  validateZenVerdictPacket,
  verifyCandidateIntegrity,
} from "../core/ledger-kernel.mjs";
import { LedgerIntegrityError, acquireLedgerLock, verifyLedgerIntegrity, verifyLedgerOwnership } from "../core/lock-manager.mjs";
import {
  bindHaloAnswer,
  publicHaloFailure,
  redactReview,
  LightweightLog,
  LightweightLogError,
  validateHaloReviewBinding,
} from "../core/lightweight-log.mjs";
import {
  AuthorityExpansionError,
  ModelRouter,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
  ROLE_POLICY_TABLE,
  UnresolvedModelSlugError,
  getRoleAuthority,
  matchesPolicy,
  bobcatAccess,
  workerAssignment,
  normalizeProvider,
  normalizeRoleName,
  realAgyRefusalUnderNodeTest,
  redactStudioKey,
  resolveProvider,
  resolveRouteForProvider,
} from "../core/model-router.mjs";
import {
  analyzeWorkSemantics,
  buildContextDigest,
  buildHaloReviewRequest,
  composeModelAwareHarness,
  evaluateLightweightSuitability,
  describeLightweightCorrection,
  validateLightweightResult,
} from "../harness/index.mjs";
import {
  buildScopeMap,
  checkCoverageTable,
  checkTestIntegrity,
  directWorkspaceDigest,
  isPathInScope,
  runCoverageProbes,
  scopeChanges,
  snapshotScope,
  snapshotTestIntegrity,
} from "../../scripts/coverage.mjs";
import {
  InvalidHandoffPacketError,
  InvalidResponseFormatError,
  invoke,
  parseResponsePacket,
} from "../../scripts/runner.mjs";
import {
  projectFailureRecord,
  projectFailureTelemetry,
  redactTelemetryValue,
} from "../../scripts/telemetry.mjs";
import { invokeNativeSpecialist } from "./native-specialist.mjs";
import { isFailedChildStatus } from "../core/child-status.mjs";
import { decideReceiptOutcome, isReceiptTransport, zenReceipt } from "../core/receipt-decision.mjs";
import { invokeReview } from "./provider-review.mjs";
import { invokeRoleResult, publicRolePacket } from "./role-result.mjs";
import { runVerifyCommands } from "./host-verification.mjs";
import {
  officialCall,
  readOfficialResult,
  configuredOfficialRoles,
  officialRoleEnabled,
} from "./official-subagent.mjs";
import {
  InitialPlanningRequiredError,
  PILEDRIVER_MODES,
  TrackRunner,
  computeAdvisoryDigest,
  computePlanningInputDigest,
  evaluateInitialPlanningNeed,
  hasBlockingProse,
  inspectPlanningAdvisory,
  normalizePiledriverMode,
  resolveSupervisorPlanningDecision,
  validatePiledriverAdvisory,
} from "./track-runner.mjs";

export {
  InitialPlanningRequiredError,
  PILEDRIVER_MODES,
  computeAdvisoryDigest,
  computePlanningInputDigest,
  evaluateInitialPlanningNeed,
  hasBlockingProse,
  inspectPlanningAdvisory,
  normalizePiledriverMode,
  resolveSupervisorPlanningDecision,
  validatePiledriverAdvisory,
};

const NEEDS_ALT_MIN_ATTEMPTS = 3;
const MAX_HANDOFF_CORRECTIONS = 2;
const MAX_PACKET_CORRECTIONS = 1;

export const SALVAGEABLE_ERRORS = Object.freeze([
  "TURN_ENDED_EARLY",
  "MODEL_ERROR",
  "EXECUTION_FAILED",
  "TIMEOUT",
  "BACKGROUND_TASK_PENDING",
  "TOOL_PERMISSION_DENIED",
]);

export const SALVAGE_TIMEOUT_MS = 600_000;
export const SALVAGE_MAX_CALLS = 25;

const SALVAGE_INSTRUCTION =
  "The previous session for this milestone ended early (transport failure) " +
  "after producing changes. You are in packet-only salvage mode: do not dispatch any worker and do not " +
  "edit any file — both are denied by the supervisor. Using only the milestone contract, the salvage " +
  "change summary and the verify results below, return the complete result JSON packet for the " +
  "already-completed work. Do not run commands; the host fingerprints the files. Anything " +
  "you cannot attest from this material goes to unresolved_unknowns as UNKNOWN. Do not invoke Zen, " +
  "write the ledger or claim global completion.";

export const STRIX_FLAG_ENV = "NTG_STRIX";

/** True when the Strix Halo advisor gate is enabled for this run. */
export function advisorGateEnabled(env = process.env, { track = null } = {}) {
  const normalizedTrack = String(track ?? "").trim().toUpperCase();
  if (normalizedTrack === "M" || normalizedTrack === "L") return true;
  const raw = String(env?.[STRIX_FLAG_ENV] ?? "").trim().toLowerCase();
  if (["0", "off", "false"].includes(raw)) return false;
  return true;
}

export { MAX_REPAIR_ATTEMPTS };

function failureClassOf(milestoneId, entry) {
  return `${milestoneId}:${entry?.status ?? "unknown"}:${entry?.evidence?.failed_step?.tool ?? "unknown"}`;
}

function failureSignatureOf(entry) {
  return `sha256:${createHash("sha256").update(JSON.stringify(entry?.evidence ?? null)).digest("hex")}`;
}

export function zenNoGoSignature(record) {
  return failureSignatureOf({
    evidence: {
      verification_evidence: record?.verification_evidence ?? null,
      repair_needs: record?.repair_needs ?? null,
    },
  });
}

export function decideRepairAction({
  noGoRecords = [],
  repairsUsed = 0,
  maxRepairs = MAX_REPAIR_ATTEMPTS,
} = {}) {
  if (!Number.isInteger(repairsUsed) || repairsUsed < 0) {
    throw new TypeError("repairsUsed must be a non-negative integer");
  }
  if (repairsUsed >= maxRepairs) {
    return {
      action: "ASK_USER",
      reason: `repair budget of ${maxRepairs} exhausted`,
      repeatedSignature: false,
    };
  }
  if (repairsUsed === 0) {
    return {
      action: "REPAIR",
      reason: "first automatic repair after NO-GO",
      repeatedSignature: false,
    };
  }
  const latest = noGoRecords.at(-1);
  const previous = noGoRecords.at(-2);
  const repeatedSignature =
    Boolean(latest && previous) && zenNoGoSignature(latest) === zenNoGoSignature(previous);
  return repeatedSignature
    ? {
        action: "ASK_USER",
        reason: "the NO-GO signature repeated: the repair produced no new evidence",
        repeatedSignature: true,
      }
    : {
        action: "REPAIR",
        reason: "the new NO-GO signature differs: one more repair is allowed",
        repeatedSignature: false,
      };
}

export function repairStopQuestion(
  milestoneId,
  { repairsUsed = 0, repeatedSignature = false } = {}
) {
  const why = repeatedSignature
    ? "수리 뒤에도 젠이 같은 이유로 계속 불합격을 주었습니다"
    : `자동 수리 ${repairsUsed}번으로는 해결되지 않았습니다`;
  return (
    `마일스톤 '${milestoneId}'이(가) ${why}. 어떻게 할까요? ` +
    "1) 계획을 고쳐 다시 시도(replan)  2) 젠의 지적(repair_needs)을 직접 확인한 뒤 처리  3) 이 작업을 중단"
  );
}

const REPAIR_INSTRUCTION_BASE =
  "The Zen reviewer returned NO-GO for this milestone's delivered candidate. " +
  "Perform a targeted repair using the packet's repair findings: fix the named defects " +
  "without re-executing completed work, and keep every change inside bounded_scope. " +
  "Return your own JSON result packet; the host fingerprints the files. " +
  "Anything you cannot attest goes to unresolved_unknowns as UNKNOWN. ";

function declaredChangePaths(changesMade) {
  const entries = Array.isArray(changesMade) ? changesMade : [changesMade];
  const paths = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (!/\s/.test(entry) && (entry.includes("/") || /\.[A-Za-z0-9]+$/.test(entry))) {
        paths.push(entry);
      }
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const path = entry.file ?? entry.path ?? entry.filename;
      if (typeof path === "string" && path.trim()) paths.push(path);
    }
  }
  return paths;
}

/**
 * Single source of truth for NEEDS_ALT stagnation detection across status
 * reporting and autonomous Instinct recovery (#234).
 */
export function recommendNeedsAlt(evidence, verificationHistory = []) {
  const byClass = new Map();
  const add = (failure_class, milestoneId, entry) => {
    if (!byClass.has(failure_class)) byClass.set(failure_class, []);
    byClass.get(failure_class).push({ milestoneId, entry });
  };
  for (const [milestoneId, value] of Object.entries(evidence ?? {})) {
    if (!value || typeof value !== "object" || !Array.isArray(value.failure_evidence)) continue;
    for (const entry of value.failure_evidence) {
      add(failureClassOf(milestoneId, entry), milestoneId, entry);
    }
  }
  for (const record of Array.isArray(verificationHistory) ? verificationHistory : []) {
    if (record?.verdict !== "NO-GO" || record.is_stale || typeof record.milestone_id !== "string") {
      continue;
    }
    add(`${record.milestone_id}:NO-GO:zen`, record.milestone_id, {
      status: "NO-GO",
      timestamp: record.timestamp ?? null,
      evidence: {
        verification_evidence: record.verification_evidence ?? null,
        repair_needs: record.repair_needs ?? null,
      },
    });
  }
  const summaries = [];
  for (const [failure_class, attempts] of byClass) {
    const signatures = attempts.map(({ entry }) => failureSignatureOf(entry));
    const latest = signatures[signatures.length - 1];
    const latest_attempt_new_evidence = !signatures.slice(0, -1).includes(latest);
    const last = attempts[attempts.length - 1];
    summaries.push({
      failure_class,
      failure_signature: latest,
      milestone_id: last.milestoneId,
      status: last.entry?.status ?? null,
      tool: last.entry?.evidence?.failed_step?.tool ?? null,
      attempt_count: attempts.length,
      latest_attempt_new_evidence,
      needs_alt_recommended: attempts.length >= NEEDS_ALT_MIN_ATTEMPTS && !latest_attempt_new_evidence,
      attempts: attempts.map(({ milestoneId, entry }) => projectFailureRecord(entry, milestoneId)),
    });
  }
  return summaries;
}

function selectAltTarget(summaries, milestoneId) {
  const scoped = (milestoneId ? summaries.filter((s) => s.milestone_id === milestoneId) : summaries)
    .slice()
    .sort((a, b) =>
      String(a.attempts.at(-1)?.timestamp ?? "").localeCompare(
        String(b.attempts.at(-1)?.timestamp ?? "")
      )
    );
  const recommended = scoped.filter((s) => s.needs_alt_recommended);
  return recommended[recommended.length - 1] ?? scoped[scoped.length - 1] ?? null;
}

/**
 * Interactive AGY Steamroller Runtime Control Plane (NTG 2.0):
 * - Top-level orchestration owner for Track L, S, and M execution (#234)
 * - Semantic capability/effect routing for Jaguar / Puma / Bobcat / Bulldozer (#235)
 * - Capability-only dynamic model routing strictly decoupled from role permissions
 * - Cross-caller Strix Halo quality gate & unified fail-closed Zen verification (#232, #233)
 * - Bounded recovery via Bulldozer (Hydrogen XHigh) + on-demand Instinct (NEEDS_ALT)
 */
export class SteamrollerController {
  #ledger = null;
  #track = null;
  #provider = undefined;
  #invokeRole;
  #invokeSpecialist;
  #invokeHalo;
  #invokeZen;
  #nativeProvider;
  #invokePlanner;
  #reviewPlanningAdvice;
  #planningDecision;
  #requirePlanningDecision;
  #piledriverMode;
  #runnerOptions;
  #explicitCwd = false;
  #busy = false;
  #releaseLock = undefined;
  #closed = false;
  #pendingHaloReviews = new Map();

  constructor({
    ledger = null,
    ledgerPath = null,
    lightweightLog = null,
    lightweightLogPath = null,
    modelRouter = null,
    trackRunner = null,
    plan = undefined,
    track = null,
    provider = undefined,
    invokeRole = null,
    invokePlanner = null,
    reviewPlanningAdvice = null,
    planningDecision = null,
    requirePlanningDecision = false,
    invokeSpecialist = null,
    invokeHalo = null,
    invokeZen = null,
    nativeProvider = false,
    piledriverMode = undefined,
    requireInitialPlanning = undefined,
    runnerOptions = {},
    handleSignals = true,
    acquireLock = false,
    spine = null,
    cwd = null,
  } = {}) {
    if (track !== null && track !== undefined) {
      const normalizedTrack = String(track).trim().toUpperCase();
      if (!["S", "M"].includes(normalizedTrack)) {
        throw new Error(`MinimalSpine supports durable tracks S or M only, got '${track}'`);
      }
      this.#track = normalizedTrack;
    }

    const baseRunnerOptions =
      runnerOptions && typeof runnerOptions === "object" ? { ...runnerOptions } : {};
    const rawExplicitProvider =
      provider !== undefined && provider !== null
        ? provider
        : baseRunnerOptions.provider !== undefined && baseRunnerOptions.provider !== null
          ? baseRunnerOptions.provider
          : undefined;
    this.#provider =
      rawExplicitProvider !== undefined
        ? normalizeProvider(rawExplicitProvider, { required: true, env: baseRunnerOptions.env })
        : undefined;
    this.#runnerOptions = {
      ...baseRunnerOptions,
      ...(this.#provider !== undefined ? { provider: this.#provider } : {}),
    };

    this.ledgerPath = ledgerPath ?? null;
    const resolvedLogPath =
      lightweightLogPath ??
      (ledgerPath
        ? join(dirname(resolve(ledgerPath)), "lightweight-runs.jsonl")
        : ".ntg/lightweight-runs.jsonl");
    this.lightweightLog = lightweightLog ?? new LightweightLog(resolvedLogPath);
    this.modelRouter = modelRouter ?? new ModelRouter(this.#runnerOptions);
    this.#invokeRole = invokeRole;
    this.#invokePlanner = invokePlanner;
    this.#reviewPlanningAdvice = reviewPlanningAdvice;
    this.#planningDecision = planningDecision;
    this.#requirePlanningDecision = Boolean(requirePlanningDecision);
    this.#invokeSpecialist = invokeSpecialist;
    this.#invokeHalo = invokeHalo;
    this.#invokeZen = invokeZen;
    this.#nativeProvider = Boolean(nativeProvider);
    this.#piledriverMode = normalizePiledriverMode(piledriverMode, {
      requireInitialPlanning,
      defaultMode: "auto",
    });
    this.#explicitCwd = Boolean(cwd ?? this.#runnerOptions.coverageCwd);
    this.cwd = cwd ?? this.#runnerOptions.coverageCwd ?? process.cwd();
    this.spine = spine ?? this;

    this.trackRunner =
      trackRunner ??
      new TrackRunner({
        ledger: null,
        ledgerPath: this.ledgerPath,
        saveOwnedLedger: ledger => {
          if (ledger !== this.#ledger) throw new StaleVerdictError("Ledger ownership changed");
          this.#saveLedger();
        },
        lightweightLog: this.lightweightLog,
        invokePlanner: (req) => this.#invokeInitialPiledriver(req),
        invokeWorker:
          invokeSpecialist
            ? (role, pkt, opts) =>
                pkt?.provider !== undefined || opts !== undefined
                  ? invokeSpecialist(role, pkt, {
                      ...(pkt?.provider !== undefined ? { provider: pkt.provider } : {}),
                      ...(opts || {}),
                    })
                  : invokeSpecialist(role, pkt)
            : invokeRole
              ? (role, pkt, opts) =>
                  invokeRole(role, pkt, {
                    ...this.#runnerOptions,
                    ...(pkt?.provider !== undefined ? { provider: pkt.provider } : {}),
                    ...(opts || {}),
                  })
              : (role, pkt, opts = {}) =>
                  invoke(role, pkt, {
                    ...this.#runnerOptions,
                    ...(pkt?.provider !== undefined ? { provider: pkt.provider } : {}),
                    ...opts,
                  }),
        invokeHalo: (req) => this.#invokeHaloGate(req),
        invokeZen: this.#invokeZen,
        piledriverMode: this.#piledriverMode,
        provider: this.#provider,
        runnerOptions: this.#runnerOptions,
        cwd: this.cwd,
      });

    if (ledger) {
      this.ledger = ledger;
    }

    if (acquireLock || plan !== undefined) {
      this.openLedger({ ledgerPath: this.ledgerPath, plan, track: this.#track, handleSignals });
    }
  }

  get provider() {
    return resolveProvider({
      provider: this.#provider ?? this.#runnerOptions?.provider,
      env: this.#runnerOptions?.env,
    });
  }

  /**
   * Resolves a role route across providers ('agy' | 'google-ai-studio' | 'auto')
   * while preserving strict Capability vs. Authority Decoupling.
   */
  resolveRouteForProvider(role, opts = {}) {
    const normalized = normalizeRoleName(role);
    const forbiddenFields = [
      "canMutateProjectFiles",
      "canRunCommand",
      "allowedDelegations",
      "canInvokeZen",
      "canWriteLedger",
      "readOnly",
      "bypassSafetyGuard",
      "skipZen",
    ];
    for (const field of forbiddenFields) {
      if (field in opts && opts[field] !== undefined) {
        throw new AuthorityExpansionError(
          normalized,
          `Dynamic model routing cannot alter immutable authority field '${field}'`,
          { field }
        );
      }
    }
    return this.modelRouter.resolveForProvider(normalized, {
      ...this.#runnerOptions,
      ...opts,
    });
  }

  get ledger() {
    return this.#ledger;
  }

  set ledger(value) {
    this.#ledger = value ?? null;
    if (this.trackRunner) {
      this.trackRunner.ledger = this.#ledger;
    }
  }

  get state() {
    if (!this.#ledger) {
      throw new Error("Controller ledger is not open");
    }
    return deepFreeze(deepClone(this.#ledger.getState()));
  }

  /**
   * Acquires the ledger lock and initializes or loads the authoritative ledger
   * for durable Track S/M execution or supervisor state commands (#234).
   */
  openLedger({ ledgerPath = this.ledgerPath, plan = undefined, track = this.#track, handleSignals = true } = {}) {
    if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
      throw new TypeError("A supervisor-owned ledgerPath is required");
    }
    if (this.#releaseLock) {
      return this;
    }
    if (track !== null && track !== undefined) {
      const normalized = String(track).trim().toUpperCase();
      if (!["S", "M"].includes(normalized)) {
        throw new Error(`MinimalSpine supports durable tracks S or M only, got '${track}'`);
      }
      this.#track = normalized;
    }
    this.ledgerPath = ledgerPath;
    this.trackRunner.ledgerPath = ledgerPath;
    this.#closed = false;
    this.#releaseLock = acquireLedgerLock(ledgerPath, { handleSignals, createDirectory: plan !== undefined });
    try {
      if (plan !== undefined) {
        if (existsSync(ledgerPath)) throw new Error("Refusing to replace an existing ledger");
        const effectivePlan = this.#track ? { ...plan, track: this.#track } : plan;
        this.ledger = new AuthoritativeLedger(effectivePlan);
        this.#saveLedger({ initial: true });
      } else {
        this.ledger = AuthoritativeLedger.load(ledgerPath);
        if (this.#track && this.ledger.track !== this.#track) {
          this.ledger.track = this.#track;
          this.ledger.assurance_badge = "ZEN_DURABLE";
          this.#saveLedger();
        } else if (!this.#track && this.ledger.track) {
          this.#track = this.ledger.track;
        }
      }
    } catch (error) {
      this.close();
      throw error;
    }
    this.spine = this;
    return this;
  }

  /** Explicitly end ownership before another supervisor resumes this ledger. */
  close() {
    if (this.#busy) throw new Error("Cannot close during an active invocation");
    this.#releaseLock?.();
    this.#releaseLock = undefined;
    this.#closed = true;
  }

  #open() {
    if (this.#closed || (!this.#releaseLock && !this.#ledger)) {
      throw new Error("Spine is closed");
    }
    if (this.ledgerPath && !this.#releaseLock) {
      throw new Error("Spine is closed");
    }
  }

  #idle() {
    this.#open();
    if (this.#busy || this.state.current_milestone !== null) {
      throw new Error("Execution or review is already active");
    }
  }

  /**
   * Binds an external ledger or controller target while keeping TrackRunner synced.
   */
  bindSpine(spine) {
    this.spine = spine;
    if (spine?.ledger) {
      this.ledger = spine.ledger;
    }
    if (this.ledgerPath) {
      this.trackRunner.ledgerPath = this.ledgerPath;
    }
    return this;
  }

  setTrack(track) {
    this.#idle();
    if (track === null || track === undefined) return this.#track;
    const normalized = String(track).trim().toUpperCase();
    if (!["S", "M"].includes(normalized)) {
      throw new Error(`MinimalSpine supports durable tracks S or M only, got '${track}'`);
    }
    this.#track = normalized;
    this.#ledger.track = normalized;
    this.#ledger.assurance_badge = "ZEN_DURABLE";
    this.#saveLedger();
    return normalized;
  }

  #verifyOwnership(initial = false) {
    this.#open();
    if (!this.ledgerPath) return;
    const verify = initial ? verifyLedgerOwnership : verifyLedgerIntegrity;
    verify(this.ledgerPath, { expectedToken: this.#releaseLock.ownerToken });
  }

  #saveLedger({ initial = false, owner = this.#releaseLock } = {}) {
    if (owner !== this.#releaseLock) throw new StaleVerdictError("Ledger ownership ended before save");
    if (this.ledgerPath && this.#ledger) {
      this.#verifyOwnership(initial);
      this.#ledger.save(this.ledgerPath);
    }
  }

  #resolveScopeCwd(boundedScope) {
    if (this.#explicitCwd) {
      return this.cwd;
    }
    const scope = Array.isArray(boundedScope) ? boundedScope : [];
    const hasScopedFiles = (candidateCwd) =>
      Object.keys(snapshotScope(scope, { cwd: candidateCwd }).files).length > 0;
    if (scope.length > 0 && hasScopedFiles(this.cwd)) {
      return this.cwd;
    }
    if (this.ledgerPath) {
      const ledgerDir = dirname(resolve(this.ledgerPath));
      if (scope.length > 0 && hasScopedFiles(ledgerDir)) {
        return ledgerDir;
      }
      if (basename(ledgerDir) === ".ntg") {
        const parentDir = dirname(ledgerDir);
        if (scope.length > 0 && hasScopedFiles(parentDir)) {
          return parentDir;
        }
      }
    }
    return this.cwd;
  }

  /**
   * Autonomously classifies incoming work into Track L, S, or M by semantic
   * capability, effect scope, and risk rather than isolated lexical triggers (#235).
   */
  classifyTrack({
    task = "",
    targetFiles = [],
    milestoneCount = 1,
    highRisk = false,
    requiresMutation = undefined,
    requiresShell = false,
    requiresSubstantiveCode = false,
    isMechanicalEdit = undefined,
    crossFileDependency = false,
    requiresCoordinator = false,
    riskClass = null,
    trackOverride = null,
  } = {}) {
    if (trackOverride !== null && trackOverride !== undefined) {
      const normalized = String(trackOverride).trim().toUpperCase();
      if (!["L", "S", "M"].includes(normalized)) {
        throw new Error(`Invalid track '${trackOverride}': expected L, S, or M`);
      }
      return {
        track: normalized,
        assurance_badge: normalized === "L" ? "HALO_LIGHTWEIGHT" : "ZEN_DURABLE",
        auto_classified: false,
        reason: "explicit_override",
      };
    }

    const semantics = analyzeWorkSemantics({
      task,
      targetFiles,
      milestoneCount,
      requiresMutation,
      requiresShell,
      requiresSubstantiveCode,
      isMechanicalEdit,
      crossFileDependency,
      requiresCoordinator,
      highRisk,
      riskClass,
    });

    const reason =
      milestoneCount > 1
        ? "multi-milestone scope"
        : semantics.needsCoordinator
          ? "cross-cutting or coordinator-grade task"
          : semantics.recommendedTrack === "S"
            ? semantics.highRisk
              ? "high-risk verification requirement"
              : "substantive stateful or multi-file implementation scope"
            : semantics.isReadOnlyDiscovery
              ? "read-only factual discovery"
              : "bounded low-risk mechanical or single-step change";

    return {
      track: semantics.recommendedTrack,
      assurance_badge: semantics.recommendedTrack === "L" ? "HALO_LIGHTWEIGHT" : "ZEN_DURABLE",
      auto_classified: true,
      reason,
      semantics,
    };
  }

  /**
   * Resolves a role's model slug without ever permitting role authority expansion.
   */
  resolveRoleModel(role, options = {}) {
    const normalized = normalizeRoleName(role);
    const forbiddenFields = [
      "canMutateProjectFiles",
      "canRunCommand",
      "allowedDelegations",
      "canInvokeZen",
      "canWriteLedger",
      "readOnly",
      "bypassSafetyGuard",
      "skipZen",
    ];
    for (const field of forbiddenFields) {
      if (field in options && options[field] !== undefined) {
        throw new AuthorityExpansionError(
          normalized,
          `Dynamic model routing cannot alter immutable authority field '${field}'`,
          { field }
        );
      }
    }
    return this.modelRouter.resolve(normalized, options);
  }

  /**
   * Selects direct/lightweight worker (Jaguar/Puma/Bobcat) or Bulldozer (Neon High / XHigh)
   * by semantic work kind and required capability rather than lexical/file-count heuristics (#235).
   */
  selectWorkerRoute({
    track = "S",
    bobcatAccess: requestedAccess,
    task = "",
    targetFiles = [],
    preferredRole = null,
    requiresMutation = undefined,
    requiresShell = false,
    requiresSubstantiveCode = false,
    isMechanicalEdit = undefined,
    crossFileDependency = false,
    requiresCoordinator = false,
    highRisk = false,
    riskClass = null,
    recoveryMode = false,
    escalateBulldozer = false,
    modelOverrides = {},
    resolveModel = true,
    provider = undefined,
  } = {}) {
    const effectiveProvider =
      provider !== undefined && provider !== null
        ? normalizeProvider(provider, { required: true, env: this.#runnerOptions?.env })
        : this.provider;
    const legacy = this.#ledger && !this.#ledger.execution_policy;
    const pick = (role, extra = {}) => {
      if (!legacy && role === "bulldozer") {
        role = "bobcat";
        extra.reason = recoveryMode ? "Bounded Bobcat repair" : "Single-worker Bobcat implementation";
      }
      const shouldEscalate = Boolean(extra.escalated);
      const assignment = workerAssignment(role, legacy);
      role = assignment.role;
      const access = role === "bobcat"
        ? bobcatAccess(assignment.bobcatAccess, extra.semantics?.bobcatAccess, requestedAccess)
        : undefined;
      let slug = null;
      let routeProvider = effectiveProvider;
      let fallbackFrom = null;
      let fallbackReason = null;
      if (resolveModel) {
        try {
          if (effectiveProvider === PROVIDER_STUDIO || effectiveProvider === PROVIDER_AUTO) {
            const route = this.resolveRouteForProvider(role, {
              provider: effectiveProvider,
              bobcatAccess: access,
              modelOverride: modelOverrides?.[role],
              ...(shouldEscalate ? { escalate: true } : {}),
            });
            slug = route.slug;
            routeProvider = route.provider;
            fallbackFrom = route.fallback_from ?? null;
            fallbackReason = route.fallback_reason ?? null;
          } else {
            const route = this.resolveRoleModel(role, {
              bobcatAccess: access,
              modelOverride: modelOverrides?.[role],
              ...(shouldEscalate ? { escalate: true } : {}),
            });
            slug = route.slug;
            routeProvider = route.provider ?? PROVIDER_AGY;
          }
        } catch (error) {
          if (
            resolveModel === "best_effort" &&
            !(error instanceof AuthorityExpansionError) &&
            (error instanceof UnresolvedModelSlugError ||
              /Unresolved model slug|Failed to list installed models|refusing to spawn/i.test(
                String(error?.message ?? error)
              ))
          ) {
            slug = null;
          } else {
            throw error;
          }
        }
      }
      return {
        role,
        slug,
        provider: routeProvider,
        ...(fallbackFrom ? { fallback_from: fallbackFrom } : {}),
        ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        authority: getRoleAuthority(role, { bobcatAccess: access }),
        ...(access ? { bobcatAccess: access } : {}),
        reroutedFrom: null,
        signal: null,
        reason: null,
        ...extra,
      };
    };

    const semantics = analyzeWorkSemantics({
      task,
      targetFiles,
      milestoneCount: 1,
      legacy,
      requiresMutation,
      requiresShell,
      requiresSubstantiveCode,
      isMechanicalEdit,
      crossFileDependency,
      requiresCoordinator,
      recoveryMode: legacy && recoveryMode,
      highRisk,
      riskClass,
    });

    const preference = normalizeRoleName(preferredRole);
    if (!legacy && ["jaguar", "puma"].includes(preference)) return pick(preference, { semantics });
    if (!legacy && (recoveryMode || String(track).toUpperCase() === "M")) {
      return pick("bobcat", {
        semantics, escalated: Boolean(recoveryMode && (highRisk || escalateBulldozer)),
      });
    }
    if (
      recoveryMode ||
      (String(track).toUpperCase() === "M" &&
        (!preferredRole ||
          targetFiles.length > 2 ||
          semantics.needsCoordinator ||
          requiresCoordinator ||
          crossFileDependency))
    ) {
      const escalated = Boolean(escalateBulldozer || (recoveryMode && highRisk));
      return pick("bulldozer", {
        semantics,
        escalated,
        reason: recoveryMode
          ? escalated
            ? "Bulldozer (Neon XHigh) leads escalated high-risk failure recovery"
            : "Bulldozer (Neon High) leads primary failure recovery"
          : escalated
            ? "Track M milestone complexity escalates to Bulldozer (Neon XHigh)"
            : "Track M milestone complexity routes to Bulldozer (Neon High)",
      });
    }

    if (preferredRole) {
      const normalizedPref = normalizeRoleName(preferredRole);
      if (["jaguar", "puma"].includes(normalizedPref)) {
        const suitability = evaluateLightweightSuitability({
          legacy,
          role: normalizedPref,
          task,
          targetFiles,
          requiresMutation,
          requiresShell,
          requiresSubstantiveCode,
          isMechanicalEdit,
          crossFileDependency,
          requiresCoordinator,
          highRisk,
          riskClass,
        });
        if (!suitability.suitable && suitability.rerouteTo) {
          return pick(suitability.rerouteTo, {
            reroutedFrom: normalizedPref,
            signal: "REROUTE_REQUIRED",
            reason: suitability.reason,
            semantics,
          });
        }
      }
      if (!["jaguar", "puma", "bobcat", "bulldozer"].includes(normalizedPref)) {
        throw new InvalidTransitionError(`Invalid worker role '${normalizedPref}'`);
      }
      return pick(normalizedPref, { semantics });
    }

    return pick(semantics.recommendedRole, {
      semantics,
      reason:
        semantics.isReadOnlyDiscovery
          ? "Read-only factual discovery"
          : semantics.isMechanical
            ? "Mechanical edit without shell"
            : semantics.recommendedRole === "bulldozer"
              ? "Cross-cutting or coordinator-grade work routes to Bulldozer"
              : "Substantive code/state/test implementation routes to Bobcat",
    });
  }

  /**
   * Requests a cross-caller Strix Halo quality review on behalf of Steamroller,
   * Bulldozer, or Bobcat and optionally records it in LedgerKernel.
   */
  async requestHaloReview(options = {}) {
    if (this.#closed) throw new StaleVerdictError("Controller is closed");
    // Injected ledgers have no openLedger lifetime. Take a scoped lease, and
    // never adopt a stale snapshot merely because its old owner has left.
    if (!this.#ledger || !this.ledgerPath || this.#releaseLock) return this.#requestHaloReview(options);
    const release = acquireLedgerLock(this.ledgerPath, { handleSignals: false, createDirectory: false });
    this.#releaseLock = release;
    try {
      if (JSON.stringify(this.#ledger) !== JSON.stringify(AuthoritativeLedger.load(this.ledgerPath))) {
        throw new StaleVerdictError("Injected ledger no longer matches the owned snapshot");
      }
      return await this.#requestHaloReview(options);
    } finally {
      if (this.#releaseLock === release) {
        release();
        this.#releaseLock = undefined;
      }
    }
  }

  async #requestHaloReview({
    caller = "steamroller",
    track = "M",
    milestoneId = null,
    result_ref,
    resultRef = result_ref,
    candidate_id_or_run_id,
    reviewed_diff_digest,
    acceptance_criteria_digest,
    plan_version,
    evidence_basis = [],
    acceptance_criteria = [],
    context_digest = null,
    invokeHalo = null,
  } = {}) {
    if (this.#ledger?.execution_policy && caller !== "steamroller") {
      throw new InvalidTransitionError("Only Steamroller may request Halo");
    }
    const request = buildHaloReviewRequest({
      caller,
      candidate_id_or_run_id,
      reviewed_diff_digest,
      acceptance_criteria_digest,
      plan_version,
      evidence_basis: deepClone(evidence_basis),
      track,
      acceptance_criteria,
      context_digest,
    });
    const haloOpts = {
      ...this.#runnerOptions,
      ...(this.#provider !== undefined ? { provider: this.#provider } : {}),
    };
    const handler =
      invokeHalo ??
      (this.#invokeHalo
        ? (req) => this.#invokeHalo(req, haloOpts)
        : this.#invokeSpecialist
          ? (req) =>
              this.#invokeSpecialist("strix-halo", req, {
                ...haloOpts,
                caller: req.caller,
              })
          : this.#invokeRole
            ? (req) =>
                this.#invokeRole(
                  "strix-halo",
                  {
                    task:
                      "Review the candidate diff and acceptance criteria and return a bare JSON Halo review packet with verdict ACCEPT, REVISE, or ESCALATE. Echo candidate_id_or_run_id, reviewed_diff_digest, acceptance_criteria_digest and plan_version exactly. In evidence_basis report your own non-empty observations, not a copy of the submitted evidence.\n" +
                      JSON.stringify(req),
                    ...req,
                  },
                  { ...haloOpts, caller: req.caller }
                )
            : null);
    if (typeof handler !== "function") {
      throw new Error("No Strix Halo handler available");
    }
    const durable = this.ledger && milestoneId && String(track).toUpperCase() !== "L";
    const invocation = durable ? this.ledger.haloInvocation(milestoneId, request, resultRef) : null;
    const owner = this.#releaseLock;
    const ledger = this.#ledger;
    if (ledger) this.#verifyOwnership();
    const response = await invokeReview(handler, deepClone(request), haloOpts);
    if (this.#closed || owner !== this.#releaseLock || ledger !== this.#ledger) {
      const { failedStatus } = decideReceiptOutcome(response, { handler: true });
      throw new StaleVerdictError(this.#redactText(`Stale Halo reply${failedStatus ? ` (${failedStatus})` : ""}: ownership ended`));
    }
    if (ledger) this.#verifyOwnership();
    let review;
    try {
      review = bindHaloAnswer(response, {
        ...request, milestone_id: milestoneId ?? candidate_id_or_run_id,
        run_id: milestoneId ?? candidate_id_or_run_id,
        result_ref: invocation?.result_ref ?? resultRef,
        delivered_tree_digest: invocation?.candidate.delivered_tree_digest,
      }, { ...this.#runnerOptions, handler: true });
    } catch (error) {
      if (error instanceof LightweightLogError) {
        const status = error.failedStatus ?? error.rejection ??
          (error.outcome === "stale" ? "STALE" : "INVALID_REVIEW");
        this.#recordHaloReviewFailure(invocation, status, error.message, error.outcome === "failed_status");
      }
      throw error;
    }
    const check = validateHaloReviewBinding(review, { ...request, evidence_basis });
    if (!check.valid) throw new StaleVerdictError(check.reason);
    if (durable) {
      if (!invocation || !this.ledger.isCurrentHaloInvocation(invocation)) {
        throw new StaleVerdictError("Halo request does not match the active candidate invocation");
      }
      const record = this.ledger.recordHaloReview({
        milestone_id: milestoneId,
        caller: request.caller,
        ...review,
      }, { resultRef: invocation?.result_ref ?? resultRef });
      if (record.verdict !== "ACCEPT") {
        // A non-ACCEPT verdict is a completed review outcome, but it must not
        // leave the candidate active for a later acceptMilestone.
        this.#recordHaloReviewFailure(
          invocation,
          record.verdict,
          `Halo review verdict is '${record.verdict}', not 'ACCEPT'`
        );
      }
      return record;
    }
    return review;
  }

  #recordHaloReviewFailure(invocation, status, reason, childFailed = false) {
    if (!invocation) return;
    this.#verifyOwnership();
    this.ledger.recordHaloFailure(invocation, status, {
      classification: "OBSERVED", error: this.#redactText(String(reason)), child_status: status,
    }, childFailed);
    this.#saveLedger();
  }

  /**
   * Runs bounded milestone recovery via Bulldozer (Neon High, escalating to Neon XHigh
   * on repeated stagnation or explicit request) + on-demand Instinct (Claude Opus 5.5 Low),
   * unified with recommendNeedsAlt and bounded by LedgerKernel's hard safety cap (#234).
   */
  async recoverMilestone({
    milestoneId,
    failureReason = "",
    invokeBulldozer = null,
    invokeBobcat = null,
    invokeInstinct = null,
    triggerInstinct = false,
    escalateInstinct = false,
    escalateBulldozer = false,
    previousSignatures = [],
    evidence = [],
  } = {}) {
    if (!this.ledger) {
      throw new Error("SteamrollerController.recoverMilestone requires a LedgerKernel instance");
    }
    const attemptInfo = this.ledger.recordRecoveryAttempt(milestoneId);
    this.#saveLedger();

    const altSummaries = recommendNeedsAlt(this.ledger.evidence, this.ledger._verification_history);
    const matchingAlt = altSummaries.find((s) => s.milestone_id === milestoneId);
    const repeatedStagnation =
      attemptInfo.attempt >= 2 ||
      Boolean(matchingAlt?.needs_alt_recommended) ||
      (Array.isArray(previousSignatures) && previousSignatures.length >= 2) ||
      /stagnat|repeated|same[- ]class/i.test(String(failureReason));
    const shouldEscalateBulldozer = Boolean(escalateBulldozer || repeatedStagnation);
    const resolveRecoveryRoute = (role, routeOpts) =>
      this.provider === PROVIDER_STUDIO || this.provider === PROVIDER_AUTO
        ? this.resolveRouteForProvider(role, routeOpts)
        : this.resolveRoleModel(role, routeOpts);
    const recoveryProviderOpt = this.#provider !== undefined ? { provider: this.#provider } : {};
    const worker = this.ledger.execution_policy ? "bobcat" : "bulldozer";
    const route = resolveRecoveryRoute(worker, { escalate: shouldEscalateBulldozer });
    const shouldInvokeInstinct = Boolean(triggerInstinct || repeatedStagnation);

    let instinctAdvice = null;
    let instinctRoute = null;
    const instinctFn =
      invokeInstinct ??
      (this.#invokeRole
        ? (packet, opts) =>
            this.#invokeRole("instinct", packet, { ...this.#runnerOptions, ...opts })
        : null);

    if (shouldInvokeInstinct && typeof instinctFn === "function") {
      instinctRoute = resolveRecoveryRoute("instinct", { escalate: escalateInstinct });
      instinctAdvice = await invokeRoleResult(() => instinctFn(
        {
          milestone_id: milestoneId,
          failure_reason: failureReason,
          attempt: attemptInfo.attempt,
          evidence,
        },
        { ...recoveryProviderOpt, slug: instinctRoute.slug }
      ), this.#runnerOptions);
      this.ledger.recordAltAdvice({
        milestone_id: milestoneId,
        task: failureReason,
        needs_alt: {
          attempt: attemptInfo.attempt,
          failure_reason: failureReason,
          failure_class: matchingAlt?.failure_class ?? null,
          failure_signature: matchingAlt?.failure_signature ?? null,
        },
        advice: instinctAdvice,
      });
    }

    this.#saveLedger();
    const workerFn =
      (worker === "bobcat" ? invokeBobcat : invokeBulldozer) ??
      (this.#invokeRole
        ? (packet, opts) =>
            this.#invokeRole(worker, packet, { ...this.#runnerOptions, ...opts })
        : null);
    if (typeof workerFn !== "function") {
      throw new Error(`Missing ${worker} recovery handler`);
    }

    const workerResult = await invokeRoleResult(() => workerFn(
      {
        ...this.ledger.buildMilestoneHandoffPacket(milestoneId),
        milestone_id: milestoneId,
        mode: "RECOVERY",
        attempt: attemptInfo.attempt,
        max_recovery_retries: attemptInfo.max_recovery_retries,
        failure_reason: failureReason,
        instinct_advice: instinctAdvice,
        evidence,
      },
      { ...recoveryProviderOpt, slug: route.slug, timeout: this.#runnerOptions.timeout ?? 3_600_000 }
    ), this.#runnerOptions);

    return {
      milestone_id: milestoneId,
      recovery_lead: worker,
      [`${worker}_slug`]: this.#redactText(route.slug),
      attempt: attemptInfo.attempt,
      max_recovery_retries: attemptInfo.max_recovery_retries,
      instinct_invoked: Boolean(instinctAdvice !== null),
      instinct_slug: this.#redactText(instinctRoute?.slug ?? null),
      instinct_advice: instinctAdvice,
      [`${worker}_result`]: workerResult,
    };
  }

  /**
   * Executes a tactical replan via LedgerKernel (preserving goal/invariants while
   * bumping plan_version and marking prior Zen GO / Halo verdicts STALE).
   */
  tacticalReplan(newPlanData) {
    if (!this.ledger) {
      throw new Error("SteamrollerController.tacticalReplan requires a LedgerKernel instance");
    }
    if (this.#releaseLock) {
      this.#idle();
    }
    const transition = this.ledger.tacticalReplan(newPlanData);
    this.#saveLedger();
    return transition;
  }

  /**
   * Executes a Track L lightweight task through Steamroller semantic routing and TrackRunner.
   */
  async runTrackL(options = {}) {
    if (this.#closed || this.#busy) throw new InvalidTransitionError("Controller is closed or busy");
    this.#busy = true;
    try {
      return await this.#runTrackL(options);
    } finally {
      this.#busy = false;
    }
  }

  async #runTrackL(options) {
    const activeProvider =
      options.provider !== undefined && options.provider !== null
        ? normalizeProvider(options.provider, { required: true, env: this.#runnerOptions?.env })
        : this.provider;
    const hasExplicitModels = Boolean(this.modelRouter?.defaultOpts?.installedModels);
    const blockedByTestRefusal =
      activeProvider !== PROVIDER_STUDIO &&
      !hasExplicitModels &&
      Boolean(realAgyRefusalUnderNodeTest(this.modelRouter?.defaultOpts?.agyPath));
    const route = this.selectWorkerRoute({
      track: "L",
      task: options.task || options.goal || "",
      targetFiles: options.boundedScope || [],
      preferredRole: options.workerRole || null,
      bobcatAccess: options.bobcatAccess,
      requiresMutation: options.requiresMutation,
      requiresShell: Boolean(options.requiresShell),
      requiresSubstantiveCode: Boolean(options.requiresSubstantiveCode),
      isMechanicalEdit: options.isMechanicalEdit,
      crossFileDependency: Boolean(options.crossFileDependency),
      requiresCoordinator: Boolean(options.requiresCoordinator),
      highRisk: Boolean(options.highRiskEscalation ?? options.highRisk),
      riskClass: options.riskClass ?? null,
      resolveModel: !blockedByTestRefusal,
      provider: activeProvider,
    });
    const effectivePiledriverMode = normalizePiledriverMode(options.piledriverMode, {
      requireInitialPlanning: options.requireInitialPlanning,
      defaultMode: this.#piledriverMode,
    });
    const explicitProviderForward =
      options.provider !== undefined && options.provider !== null
        ? { provider: activeProvider }
        : this.#provider !== undefined
          ? { provider: this.#provider }
          : {};
    return this.trackRunner.runTrackL({
      ...options,
      ...explicitProviderForward,
      piledriverMode: effectivePiledriverMode,
      reviewPlanningAdvice: options.reviewPlanningAdvice ?? this.#reviewPlanningAdvice,
      planningDecision: options.planningDecision ?? this.#planningDecision,
      requirePlanningDecision:
        options.requirePlanningDecision !== undefined
          ? Boolean(options.requirePlanningDecision)
          : this.#requirePlanningDecision,
      workerRole: route.role,
      bobcatAccess: route.bobcatAccess,
      modelSlug: route.slug,
    });
  }

  async #step(failedStep, thunk) {
    try {
      return await thunk();
    } catch (error) {
      if (error && typeof error === "object" && error.failedStep === undefined) {
        error.failedStep = failedStep;
      }
      throw error;
    }
  }

  #redactReview(value) {
    return redactReview(value, this.#runnerOptions);
  }

  #redactText(text, extraOpts = {}) {
    return redactStudioKey(text, {
      apiKey: extraOpts.apiKey ?? this.#runnerOptions?.apiKey,
      env: extraOpts.env ?? this.#runnerOptions?.env,
    });
  }

  #transportCommand(role, slug, provider = PROVIDER_AGY) {
    if (provider === PROVIDER_STUDIO) {
      return `google-ai-studio --model ${slug ?? "<unresolved>"} --role ${role}`;
    }
    const parts = ["agy", "--model", slug ?? "<unresolved>", "--output-format", "json"];
    if (role === "navi") parts.push("--dangerously-skip-permissions");
    if (role === "bulldozer") parts.push("--dangerously-skip-permissions");
    parts.push("--print", "(prompt withheld)");
    return parts.join(" ");
  }

  async #exact(role, instruction, contract, invokeOptions = {}) {
    const roleInvoker = this.#invokeRole ?? invoke;
    const dispatch = () => this.#step(
      { tool: "runner.invoke", args: { role } },
      () =>
        roleInvoker(
          role,
          {
            task: instruction + "\n" + JSON.stringify(contract),
          },
          {
            ...this.#runnerOptions,
            ...invokeOptions,
            ...(role === "bulldozer" && !this.#ledger.execution_policy
              ? { invokeSpecialist: (r, s, o) => this.invokeSpecialist(r, s, o) } : {}),
          }
        )
    );
    if (role === "strix-halo") return dispatch();
    const options = this.#mergeNativeSpecialistOptions(invokeOptions);
    const output = await invokeRoleResult(dispatch, options);
    if (!output?.ok) {
      const error = new Error(
        this.#redactText(`${role} invocation failed: ${JSON.stringify(output)}`, invokeOptions)
      );
      error.failedStep = {
        tool: "runner.invoke",
        args: { role, slug: output?.slug ?? null, error: output?.error ?? null },
        command: this.#transportCommand(role, output?.slug, output?.provider),
      };
      error.invocationOutput = output;
      throw error;
    }
    const parsed = parseResponsePacket(output);
    if (!parsed.ok) {
      const error = new Error(
        this.#redactText(`${role} invocation failed: ${JSON.stringify(parsed)}`, invokeOptions)
      );
      error.failedStep = {
        tool: "runner.invoke",
        args: { role, slug: parsed?.slug ?? null, error: parsed?.error ?? null },
      };
      error.invocationOutput = parsed;
      throw error;
    }
    return publicRolePacket(parsed.packet, options);
  }

  /**
   * Bounded specialist routing under an active milestone:
   * - Jaguar (retrieval), Puma (mechanical), Bobcat (implementation), Strix Halo (formative review).
   */
  async invokeSpecialist(roleOrOpts, maybeSlice, maybeOptions = {}) {
    this.#open();
    let role;
    let slice;
    let options;
    if (
      typeof roleOrOpts === "object" &&
      roleOrOpts !== null &&
      !Array.isArray(roleOrOpts) &&
      maybeSlice === undefined
    ) {
      role = roleOrOpts.role;
      slice = roleOrOpts.slice ?? roleOrOpts.packet ?? roleOrOpts.task ?? {};
      options = roleOrOpts;
    } else {
      role = roleOrOpts;
      slice = maybeSlice ?? {};
      options = maybeOptions ?? {};
    }
    const caller = typeof options === "string" ? options :
      (options?.caller ?? (this.#ledger.execution_policy ? "steamroller" : "bulldozer"));

    const activeMilestoneId = this.state.current_milestone;
    if (activeMilestoneId === null) {
      throw new Error("Specialist invocation requires an active milestone");
    }

    const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
    const normalizedCaller = typeof caller === "string" ? caller.trim().toLowerCase() : "";
    const assignment = workerAssignment(normalizedRole, !this.#ledger.execution_policy);
    const targetRole = assignment.role;
    if (targetRole === "bobcat") {
      options = {
        ...(typeof options === "string" ? { caller: options } : options),
        bobcatAccess: bobcatAccess(options?.bobcatAccess, assignment.bobcatAccess),
      };
    }
    const callerRole = normalizedCaller === "strix_halo" ? "strix-halo" : normalizedCaller;

    const SPECIALIST_ROLES = ["jaguar", "puma", "bobcat", "strix-halo"];
    if (!SPECIALIST_ROLES.includes(targetRole)) {
      throw new TypeError(`Unknown or disallowed specialist role: "${role}"`);
    }

    if (["jaguar", "puma", "bobcat", "strix-halo", "excavator"].includes(callerRole)) {
      throw new Error(
        `Specialist "${callerRole}" has no delegation authority and cannot invoke subagents`
      );
    } else if (callerRole !== "steamroller" && (callerRole !== "bulldozer" || this.#ledger.execution_policy)) {
      throw new Error(`Caller "${caller}" is not authorized to invoke specialists under a milestone`);
    }

    if (typeof slice === "string") {
      slice = { task: slice };
    } else if (typeof slice !== "object" || slice === null || Array.isArray(slice)) {
      throw new TypeError("Specialist slice must be an object or task string");
    }

    const FORBIDDEN_KEYS = [
      "ledger",
      "ledgerPath",
      "save",
      "declareGlobalCompletion",
      "completed_milestones",
      "verdict",
      "zen_verdict",
      "result_ref",
    ];
    for (const key of FORBIDDEN_KEYS) {
      if (key in slice && slice[key] !== undefined) {
        throw new Error(
          `Specialists cannot receive ledger or global authority: "${key}" is prohibited`
        );
      }
    }

    const activeMilestone = this.state.milestones.find((m) => m.id === activeMilestoneId);
    const milestoneSlice = activeMilestone
      ? {
          milestone_id: activeMilestone.id,
          plan_version: this.state.plan_version,
          objective: activeMilestone.objective,
          bounded_scope: activeMilestone.bounded_scope,
          non_goals: activeMilestone.non_goals,
          acceptance_criteria: activeMilestone.acceptance_criteria,
          constraints: this.state.constraints,
        }
      : {
          milestone_id: activeMilestoneId,
          plan_version: this.state.plan_version,
        };

    const matchingHarness =
      slice.harness && slice.harness?.layer2?.role === targetRole
        ? slice.harness
        : composeModelAwareHarness({
            role: targetRole,
            bobcatAccess: options?.bobcatAccess,
            track: this.#track ?? this.#ledger.track ?? "S",
          });

    const packet = deepFreeze(
      deepClone({
        ...milestoneSlice,
        ...slice,
        milestone_id: activeMilestoneId,
        plan_version: this.state.plan_version,
        harness: matchingHarness,
      })
    );

    const directMilestone = Boolean(options?.directMilestoneExecution);
    const failedStep = directMilestone
      ? { tool: "runner.invoke", args: { role: targetRole } }
      : {
          tool: "invoke_subagent",
          args: { role: targetRole, caller: callerRole, slice_keys: Object.keys(packet).sort() },
        };

    return this.#step(failedStep, async () => {
      const credentials = this.#mergeNativeSpecialistOptions(options);
      const dispatch = (requestSlice) => {
        if (this.#invokeSpecialist) {
          return this.#invokeSpecialist(targetRole, requestSlice, options);
        } else if (this.#invokeRole && this.#invokeRole !== invoke) {
          return this.#invokeRole(targetRole, requestSlice, {
            ...this.#runnerOptions,
            ...options,
          });
        } else {
          return this.#nativeSpecialistGate(targetRole, requestSlice, options);
        }
      };
      const requestPacket = async (requestSlice) => {
        let result = targetRole === "strix-halo" ? await invokeReview(dispatch, requestSlice, credentials)
          : await invokeRoleResult(() => dispatch(requestSlice), credentials);
        if (typeof result === "string") {
          result = { ok: true, response: result };
        }
        if (!result || typeof result !== "object") {
          return result;
        }
        // A review must reach binding intact. Only an undecided transport
        // failure belongs to this invocation layer.
        if (targetRole === "strix-halo") {
          if (isReceiptTransport(result) && typeof result.response === "string") {
            const parsed = parseResponsePacket({ ok: true, response: result.response });
            if (!parsed.ok) throw new InvalidResponseFormatError(targetRole, parsed.error);
            result = { ...result, response: parsed.packet };
          }
          // A legacy coordinator may invoke the specialist before delivery.
          // Its pending record is bound by verifyTrackSMCandidate at handoff.
          const { apiKey, env } = credentials;
          const decision = decideReceiptOutcome(result, { expected: packet, deferEchoBinding: true, apiKey, env });
          if (decision.outcome === "confidential") throw new InvalidResponseFormatError(targetRole, "CONFIDENTIAL_REVIEW");
          const failure = publicHaloFailure(decision, { apiKey, env });
          if (failure) return deepFreeze(failure);
          if (decision.echoed && this.#ledger?.execution_policy) return deepFreeze(deepClone(result));
          if (decision.outcome !== "ok_false" || result.verdict !== undefined || result.ok !== false) {
            // Bare specialist calls can also return a non-review status.
            const decoded = decision.valid || (decision.unwrapped && decision.receipt?.status &&
              !Object.hasOwn(decision.receipt, "response") && !Object.hasOwn(decision.receipt, "packet"));
            return deepFreeze(deepClone(decoded ? decision.packet : result));
          }
        }
        if (result.ok === false && !isFailedChildStatus(result.status)) {
          const error = new Error(
            this.#redactText(`${targetRole} invocation failed: ${JSON.stringify(result)}`, options)
          );
          if (directMilestone) {
            error.failedStep = {
              tool: "runner.invoke",
              args: { role: targetRole, slug: result?.slug ?? null, error: result?.error ?? null },
              command: this.#transportCommand(targetRole, result?.slug, result?.provider),
            };
            error.invocationOutput = result;
          }
          throw error;
        }
        if (isReceiptTransport(result)) {
          const parsed = typeof result.response === "string" ? parseResponsePacket({ ok: true, response: result.response })
            : { ok: true, packet: result.response };
          if (!parsed.ok) throw new InvalidResponseFormatError(targetRole, parsed.error);
          result = publicRolePacket(parsed.packet, credentials);
        }
        return deepFreeze(deepClone(result));
      };

      const profile = slice.salvage ? null : ["read_only", "read_only_no_shell"].includes(options?.bobcatAccess) ? "jaguar"
        : options?.bobcatAccess === "no_shell" ? "puma" : targetRole;
      const lightweightCheck = (resultPacket) =>
        ["jaguar", "puma"].includes(profile) &&
        resultPacket &&
        typeof resultPacket === "object" &&
        ("facts" in resultPacket ||
          "changes_made" in resultPacket ||
          resultPacket.status === "REROUTE_REQUIRED")
          ? validateLightweightResult(profile, resultPacket)
          : { valid: true };

      // A malformed Jaguar / Puma packet is re-asked once with a precise correction
      // instead of failing the run; only a second invalid packet is a failure.
      let parsedPacket = await requestPacket(packet);
      const packetCorrections = [];
      let check = lightweightCheck(parsedPacket);
      while (!check.valid) {
        if (packetCorrections.length >= MAX_PACKET_CORRECTIONS) {
          // The one correction was spent and the packet is still invalid: fail as before.
          const error = new InvalidResponseFormatError(targetRole, check.reason);
          error.attempts = packetCorrections.length + 1;
          error.packet_corrections = packetCorrections;
          throw error;
        }
        packetCorrections.push({
          attempt: packetCorrections.length + 1,
          role: targetRole,
          reason: check.reason,
          field: check.field,
          packet: deepClone(parsedPacket),
        });
        parsedPacket = await requestPacket(
          deepFreeze(
            deepClone({
              ...packet,
              task:
          `${describeLightweightCorrection(profile, check)}\n` +
                (typeof packet.task === "string" ? packet.task : String(packet.objective ?? "")),
              invalid_result: {
                role: targetRole,
                reason: check.reason,
                field: check.field,
                allowed: check.allowed,
                packet: deepClone(parsedPacket),
              },
            })
          )
        );
        check = lightweightCheck(parsedPacket);
      }
      if (packetCorrections.length > 0 && parsedPacket && typeof parsedPacket === "object") {
        parsedPacket = deepFreeze({ ...parsedPacket, packet_corrections: packetCorrections });
      }
      if (
        targetRole === "strix-halo" &&
        activeMilestoneId &&
        ["ACCEPT", "REVISE", "ESCALATE"].includes(parsedPacket?.verdict)
      ) {
        // Record pending Halo receipt unhydrated so fail-closed validation rejects incomplete receipts (#232).
        this.#pendingHaloReviews.set(activeMilestoneId, { caller: callerRole, ...parsedPacket });
      }
      return parsedPacket;
    });
  }

  #shouldEscalateHalo(req, options = {}) {
    return Boolean(
      options?.escalate ||
      req?.escalate ||
      req?.high_risk ||
      (typeof req?.review_attempt === "number" && req.review_attempt >= 2) ||
      req?.previous_verdict === "REVISE"
    );
  }

  async #invokeHaloGate(req) {
    const escalate = this.#shouldEscalateHalo(req);
    const providerOpt = req?.provider !== undefined ? { provider: req.provider } : {};
    if (typeof this.#invokeHalo === "function") {
      return await this.#invokeHalo(req, { escalate, ...providerOpt });
    }
    if (typeof this.#invokeSpecialist === "function") {
      if (this.#ledger && this.state.current_milestone !== null) {
        return await this.invokeStrixHalo(req, {
          caller: req.caller ?? "steamroller",
          escalate,
          ...providerOpt,
        });
      }
      return await this.#invokeSpecialist("strix-halo", req, {
        caller: req.caller ?? "steamroller",
        escalate,
        ...providerOpt,
      });
    }
    const roleInvoker = this.#invokeRole ?? invoke;
    if (roleInvoker !== invoke) {
      return await this.#exact(
        "strix-halo",
        "Review the candidate diff and acceptance criteria and return a JSON Halo review packet with verdict ACCEPT, REVISE, or ESCALATE. Echo candidate_id_or_run_id, reviewed_diff_digest, acceptance_criteria_digest and plan_version exactly. In evidence_basis report your own non-empty observations, not a copy of the submitted evidence.",
        req,
        providerOpt
      );
    }
    return this.#nativeHaloGate(req, { escalate, ...providerOpt });
  }

  #effectiveNativeEnv(options = {}) {
    if (!this.#runnerOptions?.env && !options?.env) return process.env;
    return {
      ...process.env,
      ...(this.#runnerOptions?.env || {}),
      ...(options?.env || {}),
    };
  }

  #mergeNativeSpecialistOptions(options = {}) {
    const effectiveEnv = this.#effectiveNativeEnv(options);
    const merged = {
      ...this.#runnerOptions,
      ...options,
      cwd: options.cwd ?? this.cwd,
      env: effectiveEnv,
    };
    if (options.deadlineMs !== undefined && options.timeout === undefined) {
      delete merged.timeout;
    }
    const effectiveProvider = options.provider ?? this.#provider ?? this.#runnerOptions.provider;
    if (effectiveProvider !== undefined) {
      merged.provider = effectiveProvider;
    }
    return merged;
  }

  #nativeHaloGate(req, options = {}) {
    const escalate = this.#shouldEscalateHalo(req, options);
    return invokeNativeSpecialist(
      "strix-halo",
      req,
      this.#mergeNativeSpecialistOptions({ ...options, escalate })
    );
  }

  #nativeSpecialistGate(targetRole, slice, options = {}) {
    const escalate =
      targetRole === "strix-halo"
        ? this.#shouldEscalateHalo(slice, options)
        : Boolean(options.escalate);
    return invokeNativeSpecialist(
      targetRole,
      slice,
      this.#mergeNativeSpecialistOptions({ ...options, escalate })
    );
  }

  async invokeJaguar(slice, options = {}) {
    return this.invokeSpecialist("jaguar", slice, options);
  }

  async invokePuma(slice, options = {}) {
    return this.invokeSpecialist("puma", slice, options);
  }

  async invokeBobcat(slice, options = {}) {
    return this.invokeSpecialist("bobcat", slice, options);
  }

  async invokeStrixHalo(slice, options = {}) {
    const caller = typeof options === "string" ? options : (options?.caller ?? "steamroller");
    return this.invokeSpecialist(
      "strix-halo",
      slice,
      typeof options === "object" ? { ...options, caller } : { caller }
    );
  }

  /**
   * Builds the tier-B replanning context exposed to Piledriver / Instinct (#114).
   */
  buildReplanContext() {
    const state = this.state;
    const verification_summary = {};
    for (const [key, record] of Object.entries(state.verification ?? {})) {
      if (!record || typeof record !== "object") continue;
      verification_summary[key] = {
        verdict: record.verdict ?? null,
        plan_version: record.plan_version ?? null,
        result_ref: record.result_ref ?? null,
        is_stale: record.is_stale ?? null,
        repair_needs: record.repair_needs ?? null,
        timestamp: record.timestamp ?? null,
      };
    }
    return deepFreeze(
      deepClone(
        redactTelemetryValue({
          telemetry_tier: "B",
          goal: state.goal,
          constraints: state.constraints,
          plan_version: state.plan_version,
          milestones: state.milestones,
          current_milestone: state.current_milestone,
          completed_milestones: state.completed_milestones,
          decision_invariants: state.decision_invariants,
          blockers: state.blockers,
          next_action: state.next_action,
          failure_telemetry: projectFailureTelemetry(state.evidence),
          verification_summary,
        })
      )
    );
  }

  /** Steamroller-only desktop leaf; no ledger mutation or automatic replay. */
  async requestDesktop(task) {
    this.#idle();
    if (typeof task !== "string" || !task.trim()) throw new TypeError("Desktop task required");
    this.#busy = true;
    try {
      const result = await this.#exact(
        "navi",
        "Perform only the bounded desktop task and return your JSON result. " +
          "Return NEEDS_CONFIRMATION with the exact intended_action before any " +
          "irreversible or external effect; do not perform that action.",
        { task: task.trim(), constraints: this.state.constraints }
      );
      if (
        !["OBSERVED", "DONE", "BLOCKED", "NEEDS_CONFIRMATION"].includes(result.status) ||
        (result.status === "NEEDS_CONFIRMATION" &&
          (typeof result.intended_action !== "string" || !result.intended_action.trim()))
      ) {
        throw new InvalidResponseFormatError("navi");
      }
      return result;
    } finally {
      this.#busy = false;
    }
  }

  /** A planning response is advice; only explicit supervisor adoption changes state. */
  async requestPlan(task) {
    this.#idle();
    if (typeof task !== "string" || !task.trim()) throw new TypeError("Planning task required");
    this.#busy = true;
    try {
      return await this.#exact(
        "piledriver",
        "Return a bounded advisory plan as JSON. Do not implement, delegate workers, " +
          "write ledger state, or claim completion. Use read_file or run_command for file inspection only (ls, cat, head, tail, wc, grep, rg, git ls-files, git diff HEAD, git show, git log, git status, git blame, git grep). No tests, writes, scripts or delegation.",
        { task, replan_context: this.buildReplanContext() }
      );
    } finally {
      this.#busy = false;
    }
  }

  /**
   * NEEDS_ALT: invokes Instinct with a bounded packet derived from durable
   * failure history and records the returned framing as advisory evidence.
   */
  async requestAltFraming(task, options = {}) {
    this.#open();
    if (typeof task !== "string" || !task.trim()) {
      throw new TypeError("Alternate-framing task required");
    }
    const milestoneId = options.milestone ?? null;
    if (milestoneId !== null && !this.state.milestones.some((m) => m.id === milestoneId)) {
      throw new TypeError(`Unknown milestone for NEEDS_ALT context: "${milestoneId}"`);
    }
    const session = this.#ledger.direct_sessions.at(-1);
    if (this.#usesOfficialZen(session) && session.plan_version === this.#ledger.plan_version &&
        session.status !== "ABANDONED" && (!milestoneId || milestoneId === session.milestone_id)) {
      return deepFreeze(deepClone(session.instinct));
    }
    this.#idle();
    const target = selectAltTarget(
      recommendNeedsAlt(this.state.evidence, this.state._verification_history),
      milestoneId
    );
    const contract = {
      task: task.trim(),
      needs_alt: {
        milestone_id: milestoneId,
        failure_class: target?.failure_class ?? "unknown",
        failure_signature: target?.failure_signature ?? "unknown",
        current_hypothesis:
          typeof options.current_hypothesis === "string" && options.current_hypothesis.trim()
            ? options.current_hypothesis.trim()
            : "UNKNOWN",
        attempt_count: target?.attempt_count ?? 0,
        evidence: target?.attempts ?? [],
      },
      replan_context: this.buildReplanContext(),
    };
    this.#busy = true;
    try {
      const advice = await this.#exact(
        "instinct",
        "Return a bounded alternate-framing advisory as JSON: current framing, why it " +
          "may be wrong, materially different hypotheses (each with evidence basis " +
          "OBSERVED/INFERRED/UNKNOWN and a discriminating test), recommendation and " +
          "unknowns. Advisory only: do not implement, delegate workers, write ledger " +
          "state, adopt a plan or claim a verdict. Use read_file or run_command for file inspection only (ls, cat, head, tail, wc, grep, rg, git ls-files, git diff HEAD, git show, git log, git status, git blame, git grep). No tests, writes, scripts or delegation.",
        contract,
        { escalate: options.escalate === true }
      );
      this.#ledger.recordAltAdvice({
        milestone_id: milestoneId,
        task: task.trim(),
        needs_alt: contract.needs_alt,
        advice,
      });
      this.#saveLedger();
      return deepFreeze(deepClone(advice));
    } finally {
      this.#busy = false;
    }
  }

  async #invokeInitialPiledriver(req) {
    const providerOpt = req?.provider !== undefined ? { provider: req.provider } : {};
    if (typeof this.#invokePlanner === "function") {
      return invokeRoleResult(() => this.#invokePlanner(req, providerOpt), this.#runnerOptions);
    }
    return await this.#exact(
      "piledriver",
      "Return a bounded advisory plan/risk/dependency assessment as JSON for this task. " +
        "Do not implement, delegate workers, write ledger state, or claim completion. " +
        "Use read_file or run_command for file inspection only (ls, cat, head, tail, wc, grep, rg, git ls-files, git diff HEAD, git show, git log, git status, git blame, git grep). No tests, writes, scripts or delegation. Steamroller alone adopts plans.",
      req,
      providerOpt
    );
  }

  async #evaluatePlanningDecision(
    record,
    {
      reviewPlanningAdvice = null,
      planningDecision = null,
      requirePlanningDecision = undefined,
      milestoneId = null,
    } = {}
  ) {
    const planVersion = this.#ledger.plan_version;
    const advisoryDigest =
      record?.advisory_digest ||
      computeAdvisoryDigest(record?.advice, { planVersion });
    const decisionResult = await resolveSupervisorPlanningDecision({
      record,
      credentials: this.#runnerOptions,
      advisoryDigest,
      reviewPlanningAdvice: reviewPlanningAdvice ?? this.#reviewPlanningAdvice,
      planningDecision: planningDecision ?? this.#planningDecision,
      requirePlanningDecision:
        requirePlanningDecision !== undefined
          ? Boolean(requirePlanningDecision)
          : this.#requirePlanningDecision,
      context: {
        plan_version: planVersion,
        milestone_id: milestoneId,
      },
    });
    const prevDecision = record?.supervisor_decision;
    const decisionChanged =
      !prevDecision ||
      prevDecision.advisory_digest !== advisoryDigest ||
      prevDecision.decision !== decisionResult.decision ||
      (prevDecision.notes ?? null) !== (decisionResult.notes ?? null);
    if (
      !decisionResult.awaiting_decision &&
      decisionResult.source === "interactive_steamroller" &&
      decisionChanged
    ) {
      this.#ledger.recordInitialPlanningDecision(planVersion, decisionResult);
      this.#saveLedger();
    }
    return decisionResult;
  }

  /**
   * Evaluates and executes the selective initial Piledriver planning/advisory
   * pass once per plan_version before durable milestone execution.
   * Persists a non-authoritative (`adopted: false`) marker (`COMPLETED` or
   * `SKIPPED`) with explicit `invoked`, `decision_reason`, and `decision_signals`
   * in `ledger.evidence.initial_planning[plan_version]`: `COMPLETED` passes are
   * cached for the same `plan_version`, while `SKIPPED` passes are re-evaluated
   * against current runtime signals so newly emerging risk/ambiguity/recovery/
   * cross-file signals monotonically promote `SKIPPED -> COMPLETED` on the same
   * `plan_version`. Tactical/material replans (new `plan_version`) always
   * re-evaluate freshly.
   */
  async ensureInitialPlanningPass({
    task = null,
    force = false,
    piledriverMode = undefined,
    requireInitialPlanning = undefined,
    track = null,
    targetFiles = null,
    highRisk = false,
    riskClass = null,
    ambiguous = false,
    requiresMutation = undefined,
    requiresShell = undefined,
    requiresSubstantiveCode = undefined,
    isMechanicalEdit = undefined,
    crossFileDependency = undefined,
    requiresCoordinator = undefined,
    recoveryMode = false,
    reviewPlanningAdvice = null,
    planningDecision = null,
    requirePlanningDecision = undefined,
    milestoneId = null,
  } = {}) {
    this.#open();
    const planVersion = this.#ledger.plan_version;
    const effectiveMode = normalizePiledriverMode(piledriverMode, {
      requireInitialPlanning,
      defaultMode: this.#piledriverMode,
    });

    const existing =
      !force && this.#ledger.hasInitialPlanningPass(planVersion)
        ? this.#ledger.getInitialPlanningPass(planVersion)
        : null;

    if (existing?.status === "COMPLETED") {
      const supervisor_decision = await this.#evaluatePlanningDecision(existing, {
        reviewPlanningAdvice,
        planningDecision,
        requirePlanningDecision,
        milestoneId,
      });
      const latestRecord = this.#ledger.getInitialPlanningPass(planVersion) ?? existing;
      return {
        skipped: true,
        invoked: false,
        reason: "ALREADY_COMPLETED_FOR_PLAN_VERSION",
        decision_reason: latestRecord?.decision_reason ?? null,
        decision_signals: latestRecord?.decision_signals ?? null,
        record: latestRecord,
        supervisor_decision,
      };
    }

    const milestoneDef = milestoneId
      ? this.#ledger.milestones.find((m) => m.id === milestoneId) ?? null
      : null;
    const planningTask =
      (typeof task === "string" && task.trim()) ||
      this.#ledger.goal ||
      milestoneDef?.objective ||
      "Initial bounded planning advisory pass";
    const resolvedFiles =
      Array.isArray(targetFiles) && targetFiles.length > 0
        ? targetFiles
        : Array.isArray(milestoneDef?.bounded_scope) && milestoneDef.bounded_scope.length > 0
          ? milestoneDef.bounded_scope
          : this.#ledger.milestones.flatMap((m) =>
              Array.isArray(m?.bounded_scope) ? m.bounded_scope : []
            );
    const resolvedTrack =
      track ??
      this.#track ??
      this.#ledger.track ??
      (this.#ledger.milestones.length > 1 ? "M" : "S");

    const evaluation = evaluateInitialPlanningNeed({
      mode: effectiveMode,
      track: resolvedTrack,
      task: planningTask,
      goal: this.#ledger.goal || "",
      milestones: this.#ledger.milestones,
      targetFiles: resolvedFiles,
      highRisk: Boolean(highRisk),
      riskClass,
      ambiguous: Boolean(ambiguous),
      requiresMutation,
      requiresShell: Boolean(requiresShell ?? milestoneDef?.requires_shell),
      requiresSubstantiveCode: Boolean(
        requiresSubstantiveCode ?? milestoneDef?.requires_substantive_code
      ),
      isMechanicalEdit: isMechanicalEdit ?? milestoneDef?.is_mechanical_edit,
      crossFileDependency: Boolean(crossFileDependency ?? milestoneDef?.cross_file_dependency),
      requiresCoordinator: Boolean(requiresCoordinator ?? milestoneDef?.requires_coordinator),
      recoveryMode: Boolean(recoveryMode),
    });

    if (!force && !evaluation.invoke) {
      if (existing?.status === "SKIPPED") {
        return {
          skipped: true,
          invoked: false,
          reason: "ALREADY_SKIPPED_FOR_PLAN_VERSION",
          decision_reason: existing.decision_reason ?? evaluation.decision_reason ?? null,
          decision_signals: existing.decision_signals ?? evaluation.decision_signals ?? null,
          record: existing,
          supervisor_decision: null,
        };
      }
      const record = this.#ledger.recordInitialPlanningPass({
        plan_version: planVersion,
        status: "SKIPPED",
        invoked: false,
        task: planningTask,
        mode: evaluation.mode,
        decision_reason: evaluation.decision_reason,
        decision_signals: evaluation.decision_signals,
      });
      this.#saveLedger();
      return {
        skipped: true,
        invoked: false,
        reason: "SELECTIVE_PLANNING_SKIPPED",
        decision_reason: evaluation.decision_reason,
        decision_signals: evaluation.decision_signals,
        record,
        supervisor_decision: null,
      };
    }

    let advice;
    try {
      advice = await this.#invokeInitialPiledriver({
        task: planningTask,
        plan_version: planVersion,
        replan_context: this.buildReplanContext(),
      });
    } catch (error) {
      if (error instanceof InitialPlanningRequiredError) throw error;
      throw new InitialPlanningRequiredError(
        this.#redactText(
          `Initial Piledriver planning pass failed for plan_version '${planVersion}': ${error?.message ?? error}`
        ),
        { cause: error, plan_version: planVersion }
      );
    }

    validatePiledriverAdvisory(advice, { plan_version: planVersion });
    const advisoryDigest = computeAdvisoryDigest(advice, { planVersion });

    const record = this.#ledger.recordInitialPlanningPass({
      plan_version: planVersion,
      status: "COMPLETED",
      invoked: true,
      slug: advice?.slug ?? null,
      task: planningTask,
      advice,
      advisory_digest: advisoryDigest,
      mode: evaluation.mode,
      decision_reason: evaluation.invoke ? evaluation.decision_reason : "forced_initial_planning",
      decision_signals: evaluation.decision_signals,
    });
    this.#saveLedger();
    const supervisor_decision = await this.#evaluatePlanningDecision(record, {
      reviewPlanningAdvice,
      planningDecision,
      requirePlanningDecision,
      milestoneId,
    });
    const latestRecord = this.#ledger.getInitialPlanningPass(planVersion) ?? record;
    return {
      skipped: false,
      invoked: true,
      decision_reason: latestRecord?.decision_reason ?? record.decision_reason,
      decision_signals: latestRecord?.decision_signals ?? record.decision_signals,
      record: latestRecord,
      supervisor_decision,
    };
  }

  /**
   * Executes a durable Track S or Track M milestone directly under SteamrollerController (#234).
   * DONE is an explicit pre-review candidate status; only independent Zen GO promotes completion.
   */
  #workspace() {
    if (this.#ledger.direct_sessions.some(session => session.plan_version === this.#ledger.plan_version)) {
      return this.cwd;
    }
    return this.#resolveScopeCwd(this.#ledger.milestones.flatMap(m => m.bounded_scope));
  }

  #directRisk(id) {
    const milestone = this.#ledger.milestones.find(m => m.id === id);
    if (!milestone) throw new InvalidTransitionError("Expected an approved milestone");
    // Classify this milestone, not the size or dependency count of the whole project.
    const { decision_signals: risk } = evaluateInitialPlanningNeed({
      task: milestone.objective || milestone.title,
      targetFiles: milestone.bounded_scope,
      highRisk: milestone.high_risk,
      requiresShell: milestone.requires_shell,
      requiresSubstantiveCode: milestone.requires_substantive_code,
      crossFileDependency: milestone.cross_file_dependency,
      requiresCoordinator: milestone.requires_coordinator,
      isMechanicalEdit: milestone.is_mechanical_edit,
    });
    return risk.high_risk || risk.architectural || risk.needs_coordinator;
  }

  #workspaceBinding(scope) {
    const cwd = realpathSync(this.cwd);
    return {
      workspace: createHash("sha256").update(cwd).digest("hex"),
      outside: directWorkspaceDigest(scope, { cwd, ledgerPath: this.ledgerPath }),
    };
  }

  beginDirect(id = this.#ledger.nextMilestone(), { escalate = false, onCliAvailable } = {}) {
    this.#idle();
    if (!this.#releaseLock) throw new InvalidTransitionError("Direct work needs a locked ledger");
    const risk = this.#directRisk(id);
    const scope = this.#ledger.milestones.find(m => m.id === id).bounded_scope;
    const baseline = this.#ledger.directSession(id)?.baseline ?? {
      ...this.#workspaceBinding(scope),
      ...(this.#ledger.integrated ? {
        outside_plan: this.#workspaceBinding(this.#ledger.milestones.flatMap(m => m.bounded_scope)).outside,
      } : {}),
      scope: snapshotScope(scope, { cwd: this.cwd }),
      tests: snapshotTestIntegrity(scope, { cwd: this.cwd }),
    };
    const contract = this.#ledger.beginDirect(id, baseline, risk || escalate, this.cwd);
    const session = this.#ledger.directSession(id);
    const env = this.#effectiveNativeEnv();
    const { agyPath, installedModels } = this.#runnerOptions;
    const agy = agyPath || env.AGY_PATH;
    const eligible = this.provider === PROVIDER_AGY && configuredOfficialRoles(env)?.length !== 0;
    if (eligible && this.#ledger.agy_cli_available === null && !realAgyRefusalUnderNodeTest(agy)) {
      // Programmatic callers can inject a role-only executable together with
      // a resolved Zen catalog. It accepts prompts, not CLI discovery flags.
      // The public CLI (PATH or AGY_PATH) always uses the version probe.
      const suppliedZen = agyPath && !env.AGY_PATH && existsSync(agyPath) &&
        Array.isArray(installedModels) && installedModels.some(model => matchesPolicy(ROLE_POLICY_TABLE.zen, model));
      if (suppliedZen) this.#ledger.agy_cli_available = true;
      else {
        const probe = spawnSync(agy || "agy", ["--version"], {
          cwd: this.cwd, env, timeout: 5000, killSignal: "SIGKILL", encoding: "utf8",
        });
        this.#ledger.agy_cli_available = !probe.error && probe.status === 0;
        if (!agy && this.#ledger.agy_cli_available) onCliAvailable?.(probe);
      }
    }
    if (eligible && typeof this.#ledger.agy_cli_available === "boolean") {
      session.agy_cli_available = this.#ledger.agy_cli_available;
      if (!session.agy_cli_available) {
        session.instinct = { status: "SKIPPED", reason: "agy-cli-unavailable" };
      }
    }
    this.#saveLedger();
    return {
      ...contract, author: "current_conversation", status: "BEGUN",
      halo_required: this.#ledger.directSession(id).halo_required,
      coverage_sites: runCoverageProbes(contract.coverage, { cwd: this.cwd }),
    };
  }

  #checkDirectWorkspace(contract, baseline) {
    const binding = this.#workspaceBinding(contract.bounded_scope);
    if (baseline.workspace === binding.workspace) {
      if (baseline.outside === binding.outside) return;
      if (baseline.outside_plan && this.#ledger.checkRepairSiblings(contract.milestone_id, this.cwd) &&
          baseline.outside_plan === this.#workspaceBinding(this.#ledger.milestones.flatMap(m => m.bounded_scope)).outside) {
        return;
      }
    }
    throw new InvalidTransitionError("Workspace changed outside approved bounded_scope; restore the files or approve a revised plan");
  }

  async submitDirect(packet, { milestoneId = this.#ledger.current_milestone, escalate = false } = {}) {
    this.#open();
    if (this.#busy || !this.#releaseLock) throw new InvalidTransitionError("Direct submit requires exclusive ownership");
    const session = this.#ledger.prepareDirectSubmission(milestoneId, this.#directRisk(milestoneId) || escalate);
    if (session.assistant && !session.assistant.used) {
      throw new InvalidTransitionError("Finish the pending assistant request before submitting");
    }
    this.#saveLedger(); // A raised risk requirement survives even a rejected packet.
    const allowed = new Set(["milestone_id", "plan_version", "status", "changes_made",
      "verification_evidence", "unresolved_unknowns", "scope_deviations", "coverage_table"]);
    if (!packet || typeof packet !== "object" || Array.isArray(packet) ||
        Object.keys(packet).some(key => !allowed.has(key)) ||
        (packet.milestone_id !== undefined && packet.milestone_id !== milestoneId) ||
        (packet.plan_version !== undefined && packet.plan_version !== session.plan_version) ||
        (packet.status !== undefined && packet.status !== "DONE") ||
        (packet.scope_deviations !== undefined &&
          (!Array.isArray(packet.scope_deviations) || packet.scope_deviations.length))) {
      throw new InvalidHandoffPacketError("Invalid direct submission fields, scope or identity");
    }
    const contract = this.#ledger.buildMilestoneHandoffPacket(milestoneId);
    const { baseline, halo_required: requireHalo } = session;
    this.#checkDirectWorkspace(contract, baseline);
    const scope = contract.bounded_scope;
    const cwd = this.cwd;
    const current = snapshotScope(scope, { cwd });
    const delta = scopeChanges(baseline.scope, current);
    const files = [...new Set([
      ...delta.changed, ...delta.added, ...this.#ledger.repairChanges(milestoneId, current),
    ])].sort();
    if (!Array.isArray(packet.changes_made) ||
        JSON.stringify([...packet.changes_made].sort()) !== JSON.stringify(files)) {
      throw new InvalidHandoffPacketError("List all changes since the first begin in changes_made; restore the files or approve a revised plan");
    }
    const candidate = publicRolePacket({
      ...deepClone(packet), milestone_id: milestoneId, plan_version: session.plan_version,
      changes_made: files, status: "DONE", author: session.author,
      unresolved_unknowns: packet.unresolved_unknowns ?? [], scope_deviations: [],
      candidate_artifact_ref: computeDeliveredTreeDigest(scope, { cwd }),
    }, this.#runnerOptions);
    contract.coverage_sites = runCoverageProbes(contract.coverage, { cwd });
    const check = this.#runCheck(candidate, {
      contract, coverageProbes: contract.coverage, coverageCwd: cwd, testBaseline: baseline.tests,
    });
    verifyLedgerIntegrity(this.ledgerPath, { milestoneId });
    this.#checkDirectWorkspace(contract, baseline);
    if (check.failures.length) {
      throw new InvalidHandoffPacketError(`${check.failures.join("; ")}; restore the files or approve a revised plan`);
    }
    if (candidate.candidate_artifact_ref !== check.treeDigest) {
      throw new StaleVerdictError("Approved checks changed the submitted files");
    }
    return this.#finishDirect(candidate, {
      contract, coverageCwd: cwd, requireHalo, direct: true,
      track: this.#ledger.integrated ? "M" : this.#ledger.track ?? "S",
      treeDigest: check.treeDigest, verifyResults: check.verifyResults,
    });
  }

  #official(role, packet) {
    // Without a CLI there is no `agy models` catalog. Only supply the
    // direct roles' known models; the transcript must confirm the exact slug.
    const offline = this.#ledger.directSession()?.agy_cli_available === false;
    return officialCall(role, packet, {
      env: this.#effectiveNativeEnv(), cwd: this.cwd,
      route: () => this.resolveRouteForProvider(role, {
        provider: this.provider,
        ...(offline && !this.#runnerOptions.installedModels ? {
          installedModels: ["gemini-4-hydrogen-medium", "gemini-4-neon-medium", "gemini-4-carbon-high"],
        } : {}),
      }),
    });
  }

  // Official children are the default for interactive AGY direct sessions.
  // An explicit NTG_SUBAGENTS value is an opt-in list (empty means opt out),
  // and explicit non-AGY provider routing stays on its native provider.
  #officialAllowed(role) {
    if (this.provider !== PROVIDER_AGY) return false;
    return officialRoleEnabled(role, this.#effectiveNativeEnv());
  }

  #nativeOfficialReason(role) {
    if (this.provider !== PROVIDER_AGY) {
      return `official subagents require the agy provider (current: ${this.provider})`;
    }
    // For the three official AGY roles an unset NTG_SUBAGENTS always takes the
    // official path; reaching here with the agy provider means the role was
    // explicitly excluded (or is not an official role).
    return `${role} not enabled for official subagents`;
  }

  #officialFailure(role, reason, extra = {}) {
    return {
      role,
      status: "BLOCKED",
      verified: false,
      adopted: false,
      reason: this.#redactText(`Official ${role} subagent unavailable: ${reason || "unknown reason"}`),
      ...extra,
    };
  }

  async directAssistant(role, { task, conversationId, requestId } = {}) {
    this.#open();
    if (this.#busy || !this.#releaseLock || !["bobcat", "piledriver"].includes(role)) {
      throw new InvalidTransitionError("Expected a direct worker or planning request");
    }
    const session = this.#ledger.prepareDirectSubmission(this.#ledger.current_milestone, false);
    const contract = this.#ledger.buildMilestoneHandoffPacket(session.milestone_id);
    this.#checkDirectWorkspace(contract, session.baseline);
    const env = this.#effectiveNativeEnv();
    const before = computeDeliveredTreeDigest(contract.bounded_scope, { cwd: this.cwd });
    let ticket = session.assistant;
    let reason;
    if (requestId) {
      if (!ticket || ticket.used || ticket.id !== requestId || ticket.call?.TypeName !== role) {
        throw new InvalidTransitionError("Unknown or consumed assistant request");
      }
      task = ticket.task;
      try {
        if (!conversationId) throw new Error("Official subagent conversation is required");
        const result = await readOfficialResult(ticket, conversationId, env, this.cwd, this.#runnerOptions.stopWaitMs, this.#runnerOptions.apiKey);
        if (!result) return { role, status: "WAITING_FOR_STOP", request_id: requestId,
          conversation_id: conversationId, retryable: true, adopted: false };
        if (role === "piledriver" && ticket.before !== computeDeliveredTreeDigest(contract.bounded_scope, { cwd: this.cwd })) {
          throw new Error("Planning changed files");
        }
        ticket.used = true;
        ticket.via = "invoke_subagent";
        ticket.conversation_id = conversationId;
        ticket.refused_calls = result.refused_calls;
        this.#saveLedger();
        const childStatus = result.packet?.status;
        if (isFailedChildStatus(childStatus)) {
          const reason = this.#redactText(
            typeof result.packet?.reason === "string" && result.packet.reason.trim()
              ? result.packet.reason
              : `Official ${role} child reported status '${childStatus}'`
          );
          return {
            role,
            via: ticket.via,
            status: childStatus,
            reason,
            ...(Array.isArray(result.packet?.blockers)
              ? { blockers: result.packet.blockers }
              : {}),
            packet: result.packet,
            refused_calls: result.refused_calls,
            verified: false,
            adopted: false,
          };
        }
        return { role, via: ticket.via, ...result, adopted: false };
      } catch (error) {
        // A failed official receipt is never replayed through native agy --print.
        reason = this.#redactText(error.message);
        ticket.used = true;
        ticket.reason = reason;
        this.#saveLedger();
        return { role, status: "NEEDS_INSPECTION", reason, verified: false, adopted: false };
      }
    }
    if (!task?.trim() || conversationId || (ticket && !ticket.used)) {
      throw new InvalidTransitionError("Provide a task and finish any previous assistant request");
    }
    if (this.#officialAllowed(role)) {
      ticket = this.#official(role, { task, contract });
      if (ticket.call) {
        session.assistant = { ...ticket, task, before };
        this.#saveLedger();
        return { role, request_id: ticket.id, invoke_subagent: ticket.call, adopted: false };
      }
      const failure = this.#officialFailure(role, ticket.reason);
      session.assistant = {
        role, via: "invoke_subagent", reason: failure.reason, used: true, failed: true,
      };
      this.#saveLedger();
      return failure;
    }
    reason = this.#nativeOfficialReason(role);
    session.assistant = { role, via: this.provider, reason, used: true };
    this.#saveLedger();
    const packet = role === "bobcat"
      ? await this.invokeBobcat({ task, ...contract }, { timeout: 3_600_000 })
      : await this.#exact("piledriver", "Return read-only planning advice as JSON. Do not implement.", { task, contract });
    const childStatus = packet?.status;
    if (isFailedChildStatus(childStatus)) {
      const failureReason = this.#redactText(
        typeof packet?.reason === "string" && packet.reason.trim()
          ? packet.reason
          : `${role} reported status '${childStatus}'`
      );
      return {
        role,
        via: this.provider,
        status: childStatus,
        reason: failureReason,
        ...(Array.isArray(packet?.blockers) ? { blockers: packet.blockers } : {}),
        packet,
        verified: false,
        adopted: false,
      };
    }
    return { role, via: this.provider, reason, packet, adopted: false };
  }

  async #finishDirect(candidate, options) {
    const milestoneId = options.contract.milestone_id;
    const session = this.#ledger.directSession(milestoneId);
    this.#busy = true;
    let result;
    try {
      result = await this.#registerAndReview(candidate, options);
    } catch (error) {
      if (error instanceof LedgerIntegrityError || session.status === "BEGUN") throw error;
      if (this.#ledger.current_milestone === milestoneId) {
        this.#ledger.recordBlockedOrFailure({
          milestoneId, status: error.haloReview?.verdict ?? error.rejection ??
            (error.outcome === "stale" ? "STALE" : "INVOCATION_FAILURE"),
          evidence: { classification: "OBSERVED", error: this.#redactText(String(error)) },
        });
        this.#saveLedger();
      }
      if (!error.haloReview) throw error;
      return { status: error.haloReview.verdict, halo_review: error.haloReview,
        halo_route: session.halo_route, verified: false };
    } finally {
      this.#busy = false;
    }
    if (result.status === "HALO_REVIEW_NEEDED") return result;
    if (session.halo_route) result = { ...result, halo_route: session.halo_route };
    if (this.#ledger.integrated && !this.#ledger.nextMilestone()) {
      return { ...result, ...await this.#reviewIntegrated() };
    }
    return result;
  }

  async finishHalo(reviewId, conversationId) {
    this.#open();
    if (this.#busy || !this.#releaseLock) throw new InvalidTransitionError("Halo requires exclusive ledger ownership");
    const owner = this.#releaseLock;
    const ledger = this.#ledger;
    this.#verifyOwnership();
    const { session, ticket, candidate, contract, treeDigest, invocation } =
      ledger.pendingDirectHalo(reviewId, this.cwd);
    // Recovery may run while Stop is pending, even without a lease change.
    // Check both identities before consuming the ticket or recording evidence.
    const revalidate = failedStatus => {
      if (this.#closed || owner !== this.#releaseLock || ledger !== this.#ledger ||
          !ledger.isCurrentHaloInvocation(invocation) || session.halo_ticket !== ticket || ticket.used) {
        throw new StaleVerdictError(`Stale official Halo reply${failedStatus ? ` (${failedStatus})` : ""}`);
      }
      this.#verifyOwnership();
      ledger.pendingDirectHalo(reviewId, this.cwd);
      this.#checkDirectWorkspace(contract, session.baseline);
    };
    this.#checkDirectWorkspace(contract, session.baseline);
    const env = this.#effectiveNativeEnv();
    let receipt = null;
    if (!ticket.call) {
      throw new InvalidTransitionError("Official Halo ticket unavailable");
    }
    if (!conversationId) {
      const failure = this.#officialFailure("strix-halo", "missing --conversation-id", {
        review_id: reviewId,
      });
      const failureStatus = failure.status ?? "BLOCKED";
      session.halo_route = { via: "invoke_subagent", reason: failure.reason, failed: true };
      ticket.used = true;
      this.#ledger.recordBlockedOrFailure({
        milestoneId: session.milestone_id,
        invocation,
        status: failureStatus,
        evidence: {
          classification: "OBSERVED",
          error: failure.reason,
          child_status: failureStatus,
        },
      });
      ledger.releaseFailedHalo(session.milestone_id, { resultRef: invocation.result_ref, session });
      this.#saveLedger({ owner });
      return { ...failure, halo_route: session.halo_route };
    }
    let result;
    try {
      result = await readOfficialResult(ticket, conversationId, env, this.cwd, this.#runnerOptions.stopWaitMs, this.#runnerOptions.apiKey);
    } catch (error) {
      revalidate(error.failedStatus);
      // Official receipt failures never fall through to native agy --print.
      const reason = this.#redactReview(error.message);
      const blockers = Array.isArray(error.haloReview?.blockers)
        ? { blockers: this.#redactReview(error.haloReview.blockers) } : {};
      const failedStatus = typeof error?.failedStatus === "string" ? error.failedStatus : null;
      const status = failedStatus ?? "NEEDS_INSPECTION";
      const refusedCalls = Array.isArray(error?.refused_calls) ? this.#redactReview(error.refused_calls) : null;
      const refusal = refusedCalls
        ? {
            refused_calls: refusedCalls,
            conversation_id: error.conversation_id ?? conversationId,
            model: error.model ?? ticket.slug,
            ...(refusedCalls.length ? { step: refusedCalls.at(-1).step_index } : {}),
          }
        : {};
      session.halo_route = {
        via: "invoke_subagent",
        ...refusal,
        failed: true,
        reason,
      };
      ticket.used = true;
      // Transcript/issuance failures end an official attempt. A decoded but
      // stale or mismatched review is not a failed child invocation.
      const identityRefusal = error.decodedHalo && (error.outcome === "mismatch" || !error.outcome);
      const evidenceStatus = identityRefusal ? "INVALID_REVIEW" : status;
      this.#ledger.recordBlockedOrFailure({
        milestoneId: session.milestone_id,
        invocation,
        status: evidenceStatus,
        evidence: {
          classification: "OBSERVED",
          error: reason,
          child_status: evidenceStatus,
          ...blockers,
          ...refusal,
        },
      });
      if (!error.decodedHalo || error.outcome === "failed_status") {
        ledger.releaseFailedHalo(session.milestone_id, { resultRef: invocation.result_ref, session });
      }
      this.#saveLedger({ owner });
      return {
        status,
        reason,
        verified: false,
        review_id: reviewId,
        ...blockers,
        halo_route: session.halo_route,
      };
    }
    revalidate();
    if (!result) return { status: "WAITING_FOR_STOP", review_id: reviewId,
      conversation_id: conversationId, retryable: true, verified: false };
    receipt = result.packet;
    session.halo_route = { via: "invoke_subagent", conversation_id: conversationId,
      model: ticket.slug, refused_calls: result.refused_calls };
    ticket.used = true;
    this.#saveLedger({ owner });
    return this.#finishDirect(candidate.payload, {
      contract, coverageCwd: this.cwd, treeDigest, verifyResults: ticket.verifyResults,
      track: this.#ledger.integrated ? "M" : "S", requireHalo: true, direct: true,
      resumed: { result_ref: candidate.result_ref, candidate_record: candidate }, receipt,
    });
  }

  #usesOfficialZen(session) {
    return this.provider === PROVIDER_AGY && session?.agy_cli_available === false;
  }

  #issueZen(session, request) {
    if (session.zen_ticket && !session.zen_ticket.used) {
      throw new InvalidTransitionError("Finish the outstanding official Zen review first");
    }
    const ticket = officialCall("zen", request, {
      env: this.#effectiveNativeEnv(), cwd: this.cwd, cliUnavailable: true,
    });
    session.zen_route = {
      transport: "official-subagent", reason: "agy-cli-unavailable", model: "gemini-4-carbon-high",
    };
    if (!ticket.call) return this.#failZen(session, "BLOCKED", ticket.reason);
    session.zen_ticket = {
      ...ticket, result_ref: request.result_ref, baseline: this.#workspaceBinding(request.contract.bounded_scope),
    };
    this.#ledger.next_action = "Awaiting official Zen review";
    this.#saveLedger();
    return { role: "zen", status: "ZEN_REVIEW_NEEDED", verified: false, result_ref: request.result_ref,
      review_id: ticket.id, invoke_subagent: ticket.call };
  }

  #failZen(session, status, error) {
    const reason = this.#redactReview(String(error));
    if (session.zen_ticket) session.zen_ticket.used = true;
    Object.assign(session.zen_route, { failed: true, status, error: reason });
    if (!this.#ledger.integrated) {
      this.#ledger.recordBlockedOrFailure({ milestoneId: session.milestone_id, status,
        evidence: { classification: "OBSERVED", role: "zen", error: reason } });
    }
    this.#ledger.next_action = "Official Zen review failed; inspect before retrying review";
    this.#saveLedger();
    return { role: "zen", status, reason, verified: false };
  }

  async finishZen(reviewId, conversationId) {
    this.#open();
    const ledger = this.#ledger;
    const session = ledger.direct_sessions.at(-1);
    const ticket = session?.zen_ticket;
    if (this.#busy || !this.#releaseLock || !this.#usesOfficialZen(session) ||
        session.plan_version !== ledger.plan_version || !ticket || ticket.used ||
        ticket.id !== reviewId || ticket.call?.TypeName !== "zen" || ticket.slug !== "gemini-4-carbon-high") {
      throw new InvalidTransitionError("Missing, mismatched or consumed Zen review ID");
    }
    const validate = () => {
      this.#verifyOwnership();
      if (ledger.integrated) {
        const request = ledger.finalGateRequest(this.cwd);
        if (ledger.final_gate || request.result_ref !== ticket.result_ref) {
          throw new StaleVerdictError("Integrated Zen review changed");
        }
        this.#checkDirectWorkspace(request.contract, ticket.baseline);
        return request;
      }
      const id = session.milestone_id;
      if (ledger.activeDirectInvocation() !== session || ledger.pending_review?.result_ref !== ticket.result_ref ||
          session.result_ref !== ticket.result_ref) throw new StaleVerdictError("Zen candidate changed");
      const candidate = ledger.evidence[id].candidates.at(-1);
      const contract = ledger.buildMilestoneHandoffPacket(id);
      this.#checkDirectWorkspace(contract, session.baseline);
      verifyCandidateIntegrity(candidate, ticket.result_ref, {
        expectedMilestone: id, expectedPlanVersion: ledger.plan_version,
        expectedTreeDigest: computeDeliveredTreeDigest(contract.bounded_scope, { cwd: this.cwd }),
      });
      return { contract, delivered_tree_digest: candidate.delivered_tree_digest };
    };
    validate();
    if (!conversationId) return this.#failZen(session, "BLOCKED", "Missing --conversation-id");
    this.#busy = true;
    try {
      const result = await readOfficialResult(ticket, conversationId, this.#effectiveNativeEnv(), this.cwd,
        this.#runnerOptions.stopWaitMs, this.#runnerOptions.apiKey);
      const request = validate();
      if (!result) return { status: "WAITING_FOR_STOP", review_id: reviewId,
        conversation_id: conversationId, retryable: true, verified: false };
      const verdict = result.packet;
      if (ledger.integrated) ledger.recordFinalGate(verdict, this.cwd);
      else this.#applyZenVerdict(request.contract, ticket.result_ref, verdict, {
        candidateTreeDigest: request.delivered_tree_digest, expectedTreeDigest: request.delivered_tree_digest,
      });
      ticket.used = true;
      Object.assign(session.zen_route, { conversation_id: conversationId, refused_calls: result.refused_calls });
      this.#saveLedger();
      return { status: "REVIEWED", result_ref: ticket.result_ref, verdict, verified: verdict.verdict === "GO" };
    } catch (error) {
      if (ticket.used || error instanceof LedgerIntegrityError) throw error;
      validate();
      return this.#failZen(session, error.failedStatus === "BLOCKED" ? "BLOCKED" : "NEEDS_INSPECTION", error.message);
    } finally {
      this.#busy = false;
    }
  }

  async #reviewIntegrated() {
    this.#idle();
    const cwd = this.#workspace();
    const request = this.#ledger.finalGateRequest(cwd);
    if (this.#ledger.final_gate) throw new InvalidTransitionError("Final gate already decided");
    const session = this.#ledger.direct_sessions.at(-1);
    if (request.milestone_reviews && this.#usesOfficialZen(session) &&
        session.plan_version === request.plan_version && session.result_ref === request.accepted_results[session.milestone_id]) {
      return this.#issueZen(session, request);
    }
    const direct = request.milestone_reviews && this.#workspaceBinding(request.contract.bounded_scope);
    this.#busy = true;
    try {
      const response = zenReceipt(await invokeReview(this.#invokeZen, request, this.#runnerOptions), InvalidTransitionError, StaleVerdictError,
        { milestone_id: request.milestone_id }, this.#runnerOptions);
      if (direct) this.#checkDirectWorkspace(request.contract, direct);
      const verdict = this.#ledger.recordFinalGate(response, cwd);
      this.#saveLedger();
      return { status: "REVIEWED", result_ref: request.result_ref, verdict, verified: verdict.verdict === "GO" };
    } finally {
      this.#busy = false;
    }
  }

  async runMilestone(milestoneId, options = {}) {
    this.#idle();
    const ledger = this.#ledger;
    if (!ledger.execution_policy) return this.#executeMilestone(milestoneId, options);
    let result;
    for (;;) {
      const direct = ledger.directSession(milestoneId);
      if (direct?.status === "ABANDONED") {
        const contract = ledger.buildMilestoneHandoffPacket(milestoneId);
        this.#checkDirectWorkspace(contract, direct.baseline);
        if (!checkTestIntegrity(contract.bounded_scope, direct.baseline.tests, { cwd: this.cwd }).ok) {
          throw new InvalidTransitionError("Abandoned work failed test integrity; restore the files or approve a revised plan");
        }
      }
      if ((direct && (direct.status !== "ABANDONED" || direct.failed_halo)) ||
          (ledger.repair_queue.length && ledger.direct_sessions.some(session =>
            session.plan_version === ledger.plan_version && session.status === "SUBMITTED"))) {
        if (result?.verdict?.verdict === "NO-GO") return result;
        throw new InvalidTransitionError("Direct author must handle submission or repair; use begin, submit or review");
      }
      if (ledger.integrated && !ledger.nextMilestone()) {
        if (ledger.final_gate) {
          throw new InvalidTransitionError("Final gate decided; repair targets or replan required");
        }
        result = { ...result, ...await this.#reviewIntegrated() };
      } else if (ledger.pending_review && ledger.pending_review.milestone_id === milestoneId) {
        result = await this.reviewCandidate(milestoneId);
      } else {
        let instinctAdvice;
        const failures = (Object.hasOwn(ledger.evidence, milestoneId)
      ? ledger.evidence[milestoneId]?.failure_evidence
      : null) ?? [];
        if (ledger.repair_attempted.includes(milestoneId)) {
          return {
            status: "BLOCKED", verified: false,
            question: `Repair of '${milestoneId}' was already attempted this round. Inspect the result and replan?`,
          };
        }
        if (ledger.repair_queue.length && !ledger.repair_attempted.length) {
          const records = ledger._verification_history.filter(v =>
            v.plan_version === ledger.plan_version && v.verdict === "NO-GO");
          const decision = decideRepairAction({ noGoRecords: records, repairsUsed: ledger.repairs_used });
          const repeated = records.length > 1 &&
            records.at(-1).repair_needs.trim() === records.at(-2).repair_needs.trim();
          if (decision.action !== "REPAIR" || repeated) {
            return {
              ...result, status: "BLOCKED", verified: false,
              question: repairStopQuestion(milestoneId, {
                repairsUsed: ledger.repairs_used, repeatedSignature: repeated || decision.repeatedSignature,
              }),
            };
          }
          if (records.length > 1) {
            instinctAdvice = await this.requestAltFraming(records.at(-1).repair_needs, { milestone: milestoneId });
          }
        } else if (!ledger.repair_queue.length && failures.length >= 2) {
          instinctAdvice = await this.requestAltFraming("Repeated milestone failure", { milestone: milestoneId });
        }
        result = await this.#executeMilestone(milestoneId, { ...options, instinctAdvice });
        if (result.status === "HALO_ACCEPTED" && ledger.repair_queue.length) {
          milestoneId = ledger.nextMilestone();
          continue;
        }
        if (result.status === "HALO_ACCEPTED" && !ledger.nextMilestone()) continue;
      }
      if (result.verdict?.verdict !== "NO-GO") return result;
      milestoneId = ledger.nextMilestone();
      if (!milestoneId) return { ...result, question: "Which milestone needs repair? Replan before continuing." };
    }
  }

  async #executeMilestone(milestoneId, options) {
    this.#idle();
    const milestoneDef = this.#ledger.milestones.find((m) => m.id === milestoneId) ?? null;
    const classification = this.classifyTrack({
      task: milestoneDef?.objective || this.#ledger.goal || "",
      targetFiles: Array.isArray(milestoneDef?.bounded_scope) ? milestoneDef.bounded_scope : [],
      milestoneCount: this.#ledger.milestones.length,
      highRisk: Boolean(options.highRisk),
      riskClass: options.riskClass ?? null,
      requiresMutation: options.requiresMutation,
      requiresShell: Boolean(options.requiresShell ?? milestoneDef?.requires_shell),
      requiresSubstantiveCode: Boolean(
        options.requiresSubstantiveCode ?? milestoneDef?.requires_substantive_code
      ),
      isMechanicalEdit: options.isMechanicalEdit ?? milestoneDef?.is_mechanical_edit,
      crossFileDependency: Boolean(
        options.crossFileDependency ?? milestoneDef?.cross_file_dependency
      ),
      requiresCoordinator: Boolean(
        options.requiresCoordinator || milestoneDef?.requires_coordinator
      ),
      trackOverride: options.track ?? this.#track ?? this.#ledger.track ?? null,
    });
    const effectiveTrack = this.#ledger.integrated ? "M" : classification.track === "L" ? "S" : classification.track;

    const planningOutcome = await this.ensureInitialPlanningPass({
      task: this.#ledger.goal || milestoneDef?.objective || milestoneId,
      piledriverMode: options.piledriverMode,
      requireInitialPlanning: options.requireInitialPlanning,
      track: effectiveTrack,
      targetFiles: Array.isArray(milestoneDef?.bounded_scope) ? milestoneDef.bounded_scope : [],
      highRisk: Boolean(options.highRisk),
      riskClass: options.riskClass ?? null,
      ambiguous: Boolean(options.ambiguous),
      requiresMutation: options.requiresMutation,
      requiresShell: Boolean(options.requiresShell ?? milestoneDef?.requires_shell),
      requiresSubstantiveCode: Boolean(
        options.requiresSubstantiveCode ?? milestoneDef?.requires_substantive_code
      ),
      isMechanicalEdit: options.isMechanicalEdit ?? milestoneDef?.is_mechanical_edit,
      crossFileDependency: Boolean(
        options.crossFileDependency ?? milestoneDef?.cross_file_dependency
      ),
      requiresCoordinator: Boolean(
        options.requiresCoordinator || milestoneDef?.requires_coordinator
      ),
      recoveryMode: Boolean(options.recoveryMode),
      reviewPlanningAdvice: options.reviewPlanningAdvice ?? null,
      planningDecision: options.planningDecision ?? null,
      requirePlanningDecision: options.requirePlanningDecision,
      milestoneId,
    });
    if (planningOutcome?.supervisor_decision?.awaiting_decision) {
      const digest = planningOutcome.supervisor_decision.advisory_digest;
      return {
        status: "AWAITING_PLANNING_DECISION",
        verified: false,
        milestone_id: milestoneId,
        plan_version: this.#ledger.plan_version,
        advisory_digest: digest,
        planning_pass: planningOutcome.record,
        safety_gate: planningOutcome.supervisor_decision.safety_gate,
        supervisor_decision: planningOutcome.supervisor_decision,
        required_action: `Review planning_pass.advice as Steamroller and re-run with --planning-decision <PROCEED|REPLAN_REQUIRED|REJECT> --planning-decision-digest ${digest}`,
      };
    }
    const decision = planningOutcome?.supervisor_decision?.decision;
    if (decision === "REPLAN_REQUIRED" || decision === "REPLAN" || decision === "REJECT") {
      return {
        status: "NEEDS_REPLAN",
        verified: false,
        milestone_id: milestoneId,
        plan_version: this.#ledger.plan_version,
        advisory_digest: planningOutcome.supervisor_decision.advisory_digest,
        planning_pass: planningOutcome.record,
        supervisor_decision: planningOutcome.supervisor_decision,
      };
    }

    let contract = this.#ledger.delegate(milestoneId, { cwd: this.#workspace() });
    if (this.#ledger.repair_queue.length) contract.repair = this.#ledger.startRepair(milestoneId);
    if (options.instinctAdvice) contract.instinct_advice = options.instinctAdvice;
    if (planningOutcome?.record?.status === "COMPLETED" && planningOutcome?.record?.advice) {
      contract.planning_advisory = planningOutcome.record.advice;
    }
    let coverageCwd = this.#resolveScopeCwd(contract.bounded_scope);
    const requireHalo = effectiveTrack === "M" || Boolean(options.requireHalo || contract.repair);
    const coverageProbes = Array.isArray(contract.coverage) ? contract.coverage : [];
    const resolveExecutionRoute = (activeContract, attemptNum) => {
      const hasRelevantFailure = Array.isArray(activeContract.relevant_evidence)
        ? activeContract.relevant_evidence.some(
            (ev) =>
              (Array.isArray(ev?.failure_evidence) && ev.failure_evidence.length > 0) ||
              Boolean(ev?.repair_needs)
          )
        : false;
      const ledgerNoGo =
        this.#ledger.verification?.[milestoneId]?.verdict === "NO-GO" &&
        !this.#ledger.verification?.[milestoneId]?.is_stale;
      const hasPriorFailure =
        attemptNum > 0 ||
        Boolean(options.recoveryMode) ||
        Boolean(activeContract.repair) ||
        ledgerNoGo ||
        hasRelevantFailure;
      const hasExplicitModels = Boolean(this.modelRouter?.defaultOpts?.installedModels);
      const blockedByTestRefusal =
        this.provider !== PROVIDER_STUDIO &&
        !hasExplicitModels &&
        Boolean(realAgyRefusalUnderNodeTest(this.modelRouter?.defaultOpts?.agyPath));
      return this.selectWorkerRoute({
        track: effectiveTrack,
        task: activeContract.objective || milestoneDef?.title || this.#ledger.goal || "",
        targetFiles: activeContract.bounded_scope ?? [],
        preferredRole: this.#ledger.execution_policy && ["jaguar", "puma"].includes(normalizeRoleName(milestoneDef?.worker_role))
          ? milestoneDef.worker_role : options.workerRole ?? milestoneDef?.worker_role ?? null,
        requiresMutation: milestoneDef?.requires_mutation === false ? false : options.requiresMutation,
        requiresShell: Boolean(options.requiresShell ?? milestoneDef?.requires_shell),
        requiresSubstantiveCode: Boolean(
          options.requiresSubstantiveCode ?? milestoneDef?.requires_substantive_code
        ),
        isMechanicalEdit: options.isMechanicalEdit ?? milestoneDef?.is_mechanical_edit,
        crossFileDependency: Boolean(
          options.crossFileDependency ?? milestoneDef?.cross_file_dependency
        ),
        requiresCoordinator: Boolean(
          options.requiresCoordinator ||
            milestoneDef?.requires_coordinator ||
            coverageProbes.length > 0
        ),
        highRisk: Boolean(options.highRisk),
        riskClass: options.riskClass ?? null,
        recoveryMode: hasPriorFailure,
        escalateBulldozer: Boolean(options.escalateBulldozer),
        resolveModel: blockedByTestRefusal ? false : "best_effort",
      });
    };
    const enrichPacket = (packet) => {
      packet.scope_map = buildScopeMap(packet.bounded_scope, { cwd: coverageCwd });
      packet.coverage_sites = runCoverageProbes(coverageProbes, { cwd: coverageCwd });
      packet.context_digest = buildContextDigest({
        boundedScope: packet.bounded_scope,
        cwd: coverageCwd,
        acceptanceCriteria: packet.acceptance_criteria,
      });
      return packet;
    };
    const initialRoute = resolveExecutionRoute(contract, 0);
    enrichPacket(contract);
    let scopeBefore = snapshotScope(contract.bounded_scope, { cwd: coverageCwd });
    let testBaseline = this.#ledger.directSession(milestoneId)?.baseline.tests ??
      snapshotTestIntegrity(contract.bounded_scope, { cwd: coverageCwd });
    this.#saveLedger();
    this.#busy = true;
    try {
      const instruction =
        "Execute only this milestone. Delegate bounded work to specialists by kind: " +
        "Jaguar for read-only factual retrieval, Puma for low-risk writing and " +
        "mechanical text/config edits, Bobcat for bounded implementation and repair, " +
        "and Strix Halo when formative implementation review is needed. " +
        "Return architectural questions as NEEDS_DEEP through Steamroller. " +
        (advisorGateEnabled(process.env, { track: effectiveTrack })
          ? "For Bobcat, set ADVISOR_GATE REQUIRED for substantive work or NONE only " +
            "for low-risk mechanical work; Bulldozer or Steamroller may invoke Strix Halo when required. "
          : "The Strix Halo advisor gate is disabled for this run: do not require or wait for " +
            "an advisor verdict; check implementation work through your own verification and " +
            "the coverage table instead. ") +
        (effectiveTrack === "M"
          ? "Track M policy is active: a fresh bound Strix Halo ACCEPT review is mandatory before Zen summative verification. "
          : "") +
        "Puma and Jaguar have no subagents and Puma has no advisor ceremony. " +
        "If a required specialist is unavailable, return BLOCKED, not a gate waiver. " +
        "Inspect specialist results and actual evidence yourself. Worker READY and " +
        "Strix ACCEPT are not DONE. Return your own JSON result packet with " +
        "milestone_id, plan_version, explicit status DONE|BLOCKED|NEEDS_DEEP, " +
        "changes_made, verification_evidence, unresolved_unknowns, scope_deviations, " +
        "blockers and escalation_needs as applicable. The host fingerprints the files." +
        (coverageProbes.length
          ? " The packet's coverage_sites were enumerated by code: your DONE packet must carry the " +
            "merged coverage_table with exactly one row per site (site as file:line, disposition " +
            "COVERED or NOT_APPLICABLE); a missing row fails the candidate before Zen review. "
          : "") +
        " Do not invoke Zen, supply Zen authority, write the ledger, or claim global completion.";
      const repairInstruction =
        REPAIR_INSTRUCTION_BASE +
        (coverageProbes.length
          ? "The repaired packet must carry the merged coverage_table with exactly one row per " +
            "site in coverage_sites, computed against the final tree. "
          : "") +
        "Do not invoke Zen, write the ledger or claim global completion.";
      const correctionInstruction =
        "Correct only the invalid result packet for this milestone using the existing " +
        "delivered artifacts and evidence. Do not re-execute completed work. " +
        "Return the complete corrected JSON packet; the host fingerprints the files. " +
        (coverageProbes.length
          ? "The corrected packet must carry a complete coverage_table: exactly one row per " +
            "site in coverage_sites (coverage_id and site as file:line must match, disposition " +
            "COVERED or NOT_APPLICABLE), computed against the final tree. "
          : "") +
        "Do not invoke Zen, write the ledger or claim global completion.";
      let salvageUsed = false;

      const invokeCoordinator = async (instructionText, contractArg, routeOptions = {}) => {
        const coordInvokeOpts = {
          ...(routeOptions?.escalated ? { escalate: true } : {}),
        };
        const { harness: _ignoredHarness, ...baseContract } = contractArg ?? {};
        const coordPayload = {
          ...baseContract,
          harness: composeModelAwareHarness({
            role: "bulldozer",
            modelSlug: routeOptions?.slug,
            track: effectiveTrack,
            contextDigest: baseContract.context_digest ?? contract.context_digest ?? null,
          }),
        };
        return withSalvage("Bulldozer",
          () => this.#exact("bulldozer", instructionText, coordPayload, coordInvokeOpts),
          salvage => this.#exact("bulldozer", SALVAGE_INSTRUCTION,
            { ...coordPayload, salvage }, { ...coordInvokeOpts, timeout: SALVAGE_TIMEOUT_MS }));
      };
      const withSalvage = async (worker, execute, recoverReport) => {
        try {
          return await execute();
        } catch (error) {
          if (error?.requires_state_aware_handoff || error?.invocationOutput?.requires_state_aware_handoff) throw error;
          const output = error?.invocationOutput ?? (error.code === "ETIMEDOUT" ? { error: "TIMEOUT" } : null);
          if (salvageUsed || !output || !SALVAGEABLE_ERRORS.includes(output.error)) throw error;
          const salvageCwd = this.#resolveScopeCwd(contract.bounded_scope);
          const changes = scopeChanges(
            scopeBefore,
            snapshotScope(contract.bounded_scope, { cwd: salvageCwd })
          );
          if (!changes.changed.length && !changes.added.length) throw error;
          salvageUsed = true;
          const salvage = {
            reason: output.error ?? "unknown",
            original_error: this.#redactText(String(error?.message ?? error)).slice(0, 2000),
            changed_files: changes.changed,
            added_files: changes.added,
            verify_results: runVerifyCommands(contract.verify, salvageCwd, this.#runnerOptions),
          };
          try {
            const before = computeDeliveredTreeDigest(contract.bounded_scope, { cwd: salvageCwd });
            const packet = await recoverReport(salvage);
            if (before !== computeDeliveredTreeDigest(contract.bounded_scope, { cwd: salvageCwd })) {
              throw new Error("Report recovery modified the delivered work");
            }
            return packet;
          } catch (salvageError) {
            if (salvageError instanceof LedgerIntegrityError) throw salvageError;
            const redactedSalvageError = this.#redactText(
              String(salvageError?.message ?? salvageError)
            );
            const blockers = [
              `${worker} transport failure and salvage both failed: ` + redactedSalvageError,
            ];
            this.#ledger.recordBlockedOrFailure({
              milestoneId,
              status: "BLOCKED",
              blockers,
              evidence: {
                classification: "OBSERVED",
                salvage,
                salvage_failure: redactedSalvageError,
              },
            });
            this.#saveLedger();
            const blocked = new Error(blockers[0]);
            blocked.coordinatorBlocked = blockers;
            throw blocked;
          }
        }
      };

      const normalizeDirectWorkerCandidate = (workerResult, executedRole, activeContract, access) => {
        const discovery = executedRole === "jaguar" || ["read_only", "read_only_no_shell"].includes(access);
        if (!workerResult || typeof workerResult !== "object" || Array.isArray(workerResult)) {
          return workerResult;
        }
        if (this.#ledger.execution_policy) {
          if ("halo_review" in workerResult || ("delegations" in workerResult &&
              (!Array.isArray(workerResult.delegations) || workerResult.delegations.length))) {
            throw new InvalidHandoffPacketError("Workers cannot delegate or submit Halo receipts");
          }
          if (workerResult.status === "DONE") {
            return { ...deepClone(workerResult), worker_role: executedRole };
          }
          if (executedRole === "bobcat" && workerResult.status === "REROUTE_REQUIRED") {
            return {
              milestone_id: milestoneId, plan_version: contract.plan_version, status: "BLOCKED",
              blockers: ["Scope exceeds one worker. Split the milestone and approve a revised plan?"],
            };
          }
        }
        if ("verdict" in workerResult || "zen_verdict" in workerResult || "result_ref" in workerResult) {
          return workerResult;
        }
        if (workerResult.status === "BLOCKED" || workerResult.status === "NEEDS_DEEP") {
          return {
            milestone_id: activeContract.milestone_id,
            plan_version: activeContract.plan_version,
            ...workerResult,
            worker_role: executedRole,
          };
        }
        if (
          workerResult.status !== "READY" &&
          !(discovery && workerResult.status === "SUCCESS")
        ) {
          return workerResult;
        }
        let inspectedArtifactDigest = null;
        let inspectedArtifactBytes = null;
        if (typeof workerResult.artifact === "string" && existsSync(workerResult.artifact)) {
          const artifactBytes = readFileSync(workerResult.artifact);
          inspectedArtifactBytes = artifactBytes.length;
          inspectedArtifactDigest = `sha256:${createHash("sha256")
            .update(artifactBytes)
            .digest("hex")}`;
        }
        const liveCwd = this.#resolveScopeCwd(activeContract.bounded_scope);
        const scopeAfter = snapshotScope(activeContract.bounded_scope, { cwd: liveCwd });
        const changes = scopeChanges(scopeBefore, scopeAfter);
        const currentTreeDigest = computeDeliveredTreeDigest(activeContract.bounded_scope, {
          cwd: liveCwd,
        });
        const changesMade =
          workerResult.changes_made !== undefined
            ? workerResult.changes_made
            : discovery
              ? []
              : Array.isArray(activeContract.bounded_scope) && activeContract.bounded_scope.length > 0
                ? [...activeContract.bounded_scope]
                : typeof workerResult.artifact === "string"
                  ? [basename(workerResult.artifact)]
                  : [];
        const unresolvedUnknowns = Array.isArray(workerResult.unresolved_unknowns)
          ? [...workerResult.unresolved_unknowns]
          : typeof workerResult.unresolved_unknowns === "string" &&
              workerResult.unresolved_unknowns.trim()
            ? [workerResult.unresolved_unknowns]
            : [];
        let verificationEvidence;
        if (!isEvidenceEmpty(workerResult.verification_evidence)) {
          verificationEvidence = deepClone(workerResult.verification_evidence);
        } else {
          const workerProvidedFacts = [
            ...(Array.isArray(workerResult.facts) ? workerResult.facts : []),
            ...(Array.isArray(workerResult.findings) ? workerResult.findings : []),
          ];
          const detailItems = [
            ...workerProvidedFacts,
            ...(Array.isArray(workerResult.edits) ? workerResult.edits : []),
          ];
          const hostFacts = [];
          if (inspectedArtifactDigest !== null) {
            hostFacts.push({
              classification: "OBSERVED",
              source: "host_artifact_inspection",
              artifact: workerResult.artifact,
              artifact_sha256: inspectedArtifactDigest,
              bytes: inspectedArtifactBytes,
            });
          }
          if (changes.changed.length > 0 || changes.added.length > 0) {
            hostFacts.push({
              classification: "OBSERVED",
              source: "host_tree_digest",
              delivered_tree_digest: currentTreeDigest,
              changed_files: changes.changed,
              added_files: changes.added,
            });
          } else if (
            discovery &&
            workerProvidedFacts.length > 0 &&
            Object.keys(scopeAfter.files).length > 0
          ) {
            hostFacts.push({
              classification: "OBSERVED",
              source: "host_tree_digest",
              delivered_tree_digest: currentTreeDigest,
              inspected_files: Object.keys(scopeAfter.files),
            });
          }
          const unknownCriteriaItems = [];
          for (const criterion of Array.isArray(activeContract.acceptance_criteria)
            ? activeContract.acceptance_criteria
            : []) {
            unknownCriteriaItems.push({
              classification: "UNKNOWN",
              criterion,
              reason: "No worker verification_evidence provided for acceptance criterion",
            });
            if (!unresolvedUnknowns.includes(criterion)) {
              unresolvedUnknowns.push(criterion);
            }
          }
          verificationEvidence = [...hostFacts, ...detailItems, ...unknownCriteriaItems];
        }
        return {
          milestone_id: activeContract.milestone_id,
          plan_version: activeContract.plan_version,
          status: "DONE",
          worker_role: executedRole,
          ...(workerResult.redacted_evidence ? { redacted_evidence: true } : {}),
          ...(Array.isArray(workerResult.packet_corrections)
            ? { packet_corrections: deepClone(workerResult.packet_corrections) }
            : {}),
          changes_made: changesMade,
          verification_evidence: verificationEvidence,
          unresolved_unknowns: unresolvedUnknowns,
          scope_deviations: workerResult.scope_deviations ?? [],
          candidate_artifact_ref: workerResult.candidate_artifact_ref,
          artifact_ref: workerResult.artifact_ref,
          ...(workerResult.coverage_table !== undefined
            ? { coverage_table: workerResult.coverage_table }
            : {}),
          ...(workerResult.halo_review !== undefined
            ? { halo_review: workerResult.halo_review }
            : {}),
        };
      };

      const buildDirectWorkerPrefix = (role, activeInvalidHandoff) => {
        if (activeInvalidHandoff) {
          return correctionInstruction;
        }
        if (role === "jaguar") {
          return (
            "Execute only this bounded read-only factual discovery task inside bounded_scope. " +
            "Never mutate files or run write commands. Return a bare JSON result packet " +
            "(status: READY|BLOCKED|REROUTE_REQUIRED, facts, unresolved_unknowns)."
          );
        }
        if (role === "puma") {
          return (
            "Execute only this bounded low-risk mechanical, formatting, doc, or config edit task " +
            "inside bounded_scope. Return a bare JSON result packet " +
            "(status: READY|BLOCKED|REROUTE_REQUIRED, changes_made, verification_evidence)."
          );
        }
        return (contract.repair ? repairInstruction :
          "Execute only this bounded implementation task inside bounded_scope. Verify changes locally. ") +
          "Do not delegate. The controller obtains Halo and Zen. If one worker cannot finish, return BLOCKED. " +
          (coverageProbes.length ? "Include a coverage_table row per coverage_sites entry (coverage_id, site, disposition COVERED or NOT_APPLICABLE). " : "") +
          "Return a bare JSON result packet (READY|BLOCKED) with changes_made and verification_evidence. The host fingerprints the files.";
      };

      const invokeDirectWorker = async (currentRoute, activeContract, activeInvalidHandoff) => {
        let targetRole = currentRoute.role;
        let targetSlug = currentRoute.slug ?? null;
        let workerContract = activeInvalidHandoff
          ? { ...activeContract, invalid_handoff: activeInvalidHandoff }
          : activeContract;

        const callWorker = async (role, slug, pktContract, routeProvider = currentRoute.provider) => {
          const access = currentRoute.bobcatAccess;
          const prefix = buildDirectWorkerPrefix(["read_only", "read_only_no_shell"].includes(access) ? "jaguar" :
            access === "no_shell" ? "puma" : role, activeInvalidHandoff);
          const { harness: _ignoredHarness, ...baseContract } = pktContract ?? {};
          const workerSlice = {
            ...baseContract,
            task: `${prefix}\n${JSON.stringify(baseContract)}`,
            worker_role: role,
            track: effectiveTrack,
            harness: composeModelAwareHarness({
              role,
              bobcatAccess: access,
              modelSlug: slug,
              track: effectiveTrack,
              contextDigest: activeContract.context_digest,
            }),
          };
          const workerOptions = {
            caller: "steamroller",
            directMilestoneExecution: true,
            ...(access ? { bobcatAccess: access } : {}),
            ...(slug && routeProvider === PROVIDER_AGY ? { slug } : {}),
          };
          if (role !== "bobcat" || !this.#ledger.execution_policy) {
            return this.invokeSpecialist(role, workerSlice, workerOptions);
          }
          workerOptions.timeout = this.#runnerOptions.timeout ?? 3_600_000;
          return withSalvage(role,
            () => this.invokeSpecialist(role, workerSlice, workerOptions),
            salvage => this.invokeSpecialist(role, {
              ...workerSlice, salvage, task: `${SALVAGE_INSTRUCTION}\n${JSON.stringify({ ...baseContract, salvage })}`,
            }, { ...workerOptions, bobcatAccess: "read_only",
              timeout: Math.min(workerOptions.timeout, SALVAGE_TIMEOUT_MS), enableTools: false }));
        };

        let workerResult = await callWorker(targetRole, targetSlug, workerContract);
        if (workerResult?.status === "REROUTE_REQUIRED" && targetRole !== "bobcat") {
          const nextRole = String(workerResult.reroute_to || "bobcat").trim().toLowerCase();
          if (!["bobcat", "bulldozer"].includes(nextRole)) {
            throw new InvalidHandoffPacketError(
              `Invalid REROUTE_REQUIRED target '${nextRole}' from '${targetRole}'`
            );
          }
          if (nextRole === "bulldozer" && !this.#ledger.execution_policy) {
            const coordContract = {
              ...workerContract,
              rerouted_from: targetRole,
              reroute_reason: workerResult.reason ?? "REROUTE_REQUIRED",
            };
            const packet = await invokeCoordinator(
              activeInvalidHandoff ? correctionInstruction : instruction,
              coordContract
            );
            return { executedRole: "bulldozer", packet };
          }
          const reroutedContract = {
            ...workerContract,
            rerouted_from: targetRole,
            reroute_reason: workerResult.reason ?? "REROUTE_REQUIRED",
          };
          targetRole = "bobcat";
          const rerouteInfo = this.selectWorkerRoute({
            track: effectiveTrack,
            task: activeContract.objective || milestoneDef?.title || "",
            targetFiles: activeContract.bounded_scope ?? [],
            preferredRole: "bobcat",
            resolveModel: currentRoute.slug ? "best_effort" : false,
          });
          targetSlug = rerouteInfo.slug ?? null;
          workerResult = await callWorker(
            targetRole,
            targetSlug,
            reroutedContract,
            rerouteInfo.provider
          );
        }

        return {
          executedRole: targetRole,
          packet: normalizeDirectWorkerCandidate(workerResult, targetRole, activeContract, currentRoute.bobcatAccess),
        };
      };

      const inRunNoGos = [];
      for (let attempt = 0; ; attempt += 1) {
        this.#pendingHaloReviews.delete(milestoneId);
        const attemptRoute = attempt === 0 ? initialRoute : resolveExecutionRoute(contract, attempt);
        let executedRole = attemptRoute.role;
        const executeInstruction = attempt === 0 ? instruction : repairInstruction;
        let verifyResults = null;
        let treeDigest = null;
        let candidate;
        let invalidHandoff;
        for (let correction = 0; correction <= MAX_HANDOFF_CORRECTIONS; correction += 1) {
          try {
            if (attemptRoute.role === "bulldozer") {
              executedRole = "bulldozer";
              candidate = await invokeCoordinator(
                invalidHandoff ? correctionInstruction : executeInstruction,
                invalidHandoff ? { ...contract, invalid_handoff: invalidHandoff } : contract,
                attemptRoute
              );
            } else {
              const directOut = await invokeDirectWorker(attemptRoute, contract, invalidHandoff);
              executedRole = directOut.executedRole;
              candidate = directOut.packet;
            }
          } catch (error) {
            if (Array.isArray(error?.coordinatorBlocked)) {
              return {
                status: "BLOCKED",
                worker_role: executedRole,
                candidate: null,
                blockers: error.coordinatorBlocked,
                verified: false,
              };
            }
            throw error;
          }
          if (candidate.status !== "DONE") break;
          try {
            const supplied = candidate.candidate_artifact_ref;
            if (supplied === null || (typeof supplied === "string" && !supplied.trim())) {
              candidate = { ...candidate, candidate_artifact_ref: undefined };
            }
            candidate = normalizeCandidateArtifactRef(candidate, {
              errorClass: InvalidHandoffPacketError,
            });
            if (
              candidate.candidate_artifact_ref !== undefined &&
              (typeof candidate.candidate_artifact_ref !== "string" || !candidate.candidate_artifact_ref.trim())
            ) {
              const receivedRef = candidate.candidate_artifact_ref;
              const receivedShape =
                receivedRef === null ? "null" : Array.isArray(receivedRef) ? "array" : typeof receivedRef;
              throw new InvalidHandoffPacketError(
                "Omit candidate_artifact_ref or supply a string; " +
                  `received ${receivedShape}`
              );
            }
            coverageCwd = this.#resolveScopeCwd(contract.bounded_scope);
            // Aliases must agree, but only the host can bind the delivered tree.
            const reportedTree = computeDeliveredTreeDigest(contract.bounded_scope, { cwd: coverageCwd });
            // An existing legacy Halo receipt also binds a separate candidate ID.
            // Never rewrite that ID or substitute it for the measured tree.
            if (this.#ledger.execution_policy || !(candidate.halo_review || this.#pendingHaloReviews.has(milestoneId))) {
              candidate.candidate_artifact_ref = reportedTree;
            } else {
              candidate.candidate_artifact_ref ??= reportedTree;
            }
            const check = this.#runCheck(candidate, {
              contract,
              coverageProbes,
              coverageCwd,
              testBaseline,
            });
            verifyResults = check.verifyResults;
            treeDigest = check.treeDigest;
            if (check.failures.length) {
              throw new InvalidHandoffPacketError(check.failures.join("; "));
            }
            if (reportedTree !== treeDigest) {
              throw new StaleVerdictError("Approved checks changed the worker's delivered files");
            }
            break;
          } catch (error) {
            if (!(error instanceof InvalidHandoffPacketError)) throw error;
            invalidHandoff = {
              error: error.error,
              reason: error.message,
              candidate: deepClone(candidate),
            };
            if (correction === MAX_HANDOFF_CORRECTIONS) {
              const blockers = [
                `Invalid handoff after ${MAX_HANDOFF_CORRECTIONS} corrections: ${error.message}`,
              ];
              this.#ledger.recordBlockedOrFailure({
                milestoneId,
                status: "BLOCKED",
                blockers,
                evidence: {
                  classification: "OBSERVED",
                  ...invalidHandoff,
                  attempts: correction + 1,
                },
              });
              this.#saveLedger();
              return {
                status: "BLOCKED",
                worker_role: executedRole,
                candidate: deepClone(candidate),
                blockers,
                verified: false,
              };
            }
          }
        }

        if (
          candidate.milestone_id !== contract.milestone_id ||
          candidate.plan_version !== contract.plan_version
        ) {
          throw new Error("Candidate does not match the active milestone and plan");
        }
        if ("delegations" in candidate) {
          if (!Array.isArray(candidate.delegations)) {
            throw new InvalidHandoffPacketError("Bulldozer delegations must be an array");
          }
          for (const delegation of candidate.delegations) {
            if (
              !delegation ||
              typeof delegation !== "object" ||
              Array.isArray(delegation) ||
              typeof delegation.role !== "string" ||
              !delegation.role.trim()
            ) {
              throw new InvalidHandoffPacketError("Each Bulldozer delegation must have a non-empty role");
            }
            const role = delegation.role.trim().toLowerCase();
            if (!["jaguar", "puma", "bobcat", "strix-halo"].includes(role)) {
              throw new InvalidHandoffPacketError(
                `Bulldozer cannot delegate to "${role}" within a milestone`
              );
            }
          }
        }
        if (candidate.status === "BLOCKED" || candidate.status === "NEEDS_DEEP") {
          this.#ledger.recordBlockedOrFailure({
            milestoneId,
            status: candidate.status,
            blockers: candidate.blockers,
            escalationNeeds: candidate.escalation_needs,
            evidence: candidate,
          });
          this.#saveLedger();
          return {
            status: candidate.status,
            worker_role: executedRole,
            candidate: deepClone(candidate),
            verified: false,
          };
        }
        if (candidate.status !== "DONE") {
          throw new Error(`Only explicit ${executedRole === "bulldozer" ? "Bulldozer" : executedRole} DONE may enter Zen review`);
        }
        if ("verdict" in candidate || "zen_verdict" in candidate || "result_ref" in candidate) {
          throw new Error(`${executedRole === "bulldozer" ? "Bulldozer" : executedRole} cannot issue result references or Zen authority`);
        }
        const reviewed = await this.#registerAndReview(candidate, {
          contract, coverageCwd, treeDigest, verifyResults, requireHalo, track: effectiveTrack,
          workerRole: executedRole,
        });
        if (reviewed.verified || reviewed.failed_review || this.#ledger.execution_policy) return reviewed;
        const { verdict, result_ref } = reviewed;
        inRunNoGos.push(verdict);
        const decision = decideRepairAction({ noGoRecords: inRunNoGos, repairsUsed: attempt });
        if (decision.action !== "REPAIR") {
          return {
            ...reviewed,
            question: repairStopQuestion(milestoneId, {
              repairsUsed: attempt,
              repeatedSignature: decision.repeatedSignature,
            }),
          };
        }
        contract = enrichPacket(this.#ledger.delegate(milestoneId));
        contract.repair = {
          attempt: attempt + 1,
          repair_needs: verdict.repair_needs,
          ...(Array.isArray(verdict.findings) ? { findings: deepClone(verdict.findings) } : {}),
          verification_evidence: deepClone(verdict.verification_evidence),
          prior_result_ref: result_ref,
        };
        scopeBefore = snapshotScope(contract.bounded_scope, { cwd: coverageCwd });
        testBaseline = snapshotTestIntegrity(contract.bounded_scope, { cwd: coverageCwd });
        this.#saveLedger();
      }
    } catch (error) {
      if (error instanceof LedgerIntegrityError) {
        throw error;
      }
      const errorText = this.#redactText(String(error));
      // A native non-ACCEPT Halo verdict is a review outcome, not an invocation
      // crash. Preserve the verdict at top level and release the active
      // milestone exactly like the direct failed-review path. Programmatic
      // injected providers keep their existing throw contract.
      if (error?.haloReview && !error?.failedStatus && this.#nativeProvider) {
        const status = typeof error.haloReview.verdict === "string"
          ? error.haloReview.verdict
          : "INVOCATION_FAILURE";
        if (this.state.current_milestone === milestoneId) {
          this.#ledger.recordBlockedOrFailure({
            milestoneId,
            status,
            evidence: {
              classification: "OBSERVED",
              error: errorText,
              child_status: status,
            },
          });
          this.#saveLedger();
        }
        return {
          track: effectiveTrack,
          status,
          verified: false,
          halo_review: error.haloReview,
          reason: errorText,
        };
      }
      if (this.state.current_milestone === milestoneId) {
        const evidence = { classification: "OBSERVED", error: errorText };
        const bytes = Buffer.from(errorText, "utf8");
        const MAX_ERROR_BYTES = 8 * 1024;
        if (bytes.length > MAX_ERROR_BYTES) {
          const digest = createHash("sha256").update(bytes).digest("hex");
          const transcriptDir = `${this.ledgerPath}.transcripts`;
          mkdirSync(transcriptDir, { recursive: true });
          evidence.transcript_ref = join(transcriptDir, `${digest}.txt`);
          writeFileSync(evidence.transcript_ref, bytes);
          const marker = `\n[truncated ${bytes.length} bytes; sha256:${digest}]\n`;
          const previewBytes = Math.floor((MAX_ERROR_BYTES - Buffer.byteLength(marker)) / 2) - 3;
          evidence.error =
            bytes.subarray(0, previewBytes).toString("utf8") +
            marker +
            bytes.subarray(-previewBytes).toString("utf8");
          evidence.error_digest = `sha256:${digest}`;
        }
        const attempts = error?.attempts;
        const packetCorrections = Array.isArray(error?.packet_corrections)
          ? deepClone(error.packet_corrections)
          : null;
        this.#ledger.recordBlockedOrFailure({
          milestoneId,
          status: error.rejection ?? (error.outcome === "stale" ? "STALE" : "INVOCATION_FAILURE"),
          evidence: {
            ...evidence,
            ...(error?.failedStep ? { failed_step: error.failedStep } : {}),
            ...(attempts !== undefined ? { attempts } : {}),
            ...(packetCorrections ? { packet_corrections: packetCorrections } : {}),
          },
        });
        this.#saveLedger();
      }
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  async #registerAndReview(candidate, {
    contract, coverageCwd, treeDigest, verifyResults, requireHalo, track, workerRole, direct = false,
    resumed = null, receipt = null,
  }) {
    const { milestone_id: milestoneId, plan_version } = contract;
    const { result_ref, candidate_record } = resumed ?? this.#ledger.receiveCandidate(candidate, {
      apiKey: this.#runnerOptions.apiKey, env: this.#runnerOptions.env,
      cwd: coverageCwd, deliveredTreeDigest: treeDigest, direct,
    });
    this.#saveLedger();
    const pendingHalo = this.#pendingHaloReviews.get(milestoneId) ?? null;
    this.#pendingHaloReviews.delete(milestoneId);
    // Legacy receipts still have to supply all their own binding fields.
    const prior = this.#ledger.execution_policy ? null : candidate.halo_review ?? pendingHalo;
    if (prior && candidate.redacted_evidence) {
      throw new StaleVerdictError("Redacted worker evidence requires a fresh Halo review");
    }
    let review;
    try {
      review = await this.trackRunner.verifyTrackSMCandidate({
        track, milestoneId, candidate: candidate_record, contract, requireHalo,
        haloReview: receipt ?? prior, caller: prior?.caller ?? "steamroller",
        prepareHalo: direct && !resumed ? request => {
        const session = this.#ledger.directSession();
        if (!this.#officialAllowed("strix-halo")) {
          session.halo_route = {
            via: this.provider,
            reason: this.#nativeOfficialReason("strix-halo"),
          };
          this.#saveLedger();
          return null;
        }
        const ticket = this.#official("strix-halo", {
          milestone_id: milestoneId, result_ref, bounded_scope: contract.bounded_scope, request,
        });
        if (!ticket.call) {
          const failure = this.#officialFailure("strix-halo", ticket.reason, { result_ref });
          session.halo_route = { via: "invoke_subagent", reason: failure.reason, failed: true };
          this.#saveLedger();
          return { ...failure, halo_route: session.halo_route };
        }
        session.halo_ticket = { ...ticket, request, result_ref, milestone_id: milestoneId, verifyResults };
        session.halo_status = "PENDING";
        this.#ledger.next_action = "Halo review needed";
        this.#saveLedger();
        return { status: "HALO_REVIEW_NEEDED", verified: false, result_ref,
          review_id: ticket.id, invoke_subagent: ticket.call };
      } : null,
      currentDiffDigest: treeDigest,
      invokeHalo: req => this.#invokeHaloGate(req),
      prepareZen: request => {
        if (direct) {
          this.#checkDirectWorkspace(contract, this.#ledger.directSession().baseline);
          if (treeDigest !== computeDeliveredTreeDigest(contract.bounded_scope, { cwd: coverageCwd })) {
            throw new StaleVerdictError("Direct candidate changed before Zen");
          }
        }
        if (this.#ledger.execution_policy) {
          this.#ledger.stageSingleReview(requireHalo);
          const session = direct && this.#ledger.directSession();
          if (this.#usesOfficialZen(session)) {
            return this.#issueZen(session, { ...request, ...(verifyResults ? { verify_results: verifyResults } : {}) });
          }
          this.#saveLedger();
        }
      },
      invokeZen: async request => {
        if (typeof this.#invokeZen !== "function") {
          throw new TypeError("An independent native Zen invocation is required");
        }
        const packet = deepFreeze(deepClone({
          ...request, ...(verifyResults ? { verify_results: verifyResults } : {}),
        }));
        return deepClone(await this.#step(
          { tool: "zen_review", args: { milestone_id: milestoneId, plan_version, result_ref } },
          () => this.#invokeZen(packet)
        ));
      },
      });
    } catch (error) {
      // R10-2: a failed native/supplied child status is a failed review, not
      // an invocation crash. Stop before acceptance, staging, or Zen while
      // preserving the child's status at the top level.
      if (error?.failedStatus) {
        const failedStatus = error.failedStatus;
        const reason = this.#redactReview(String(error?.message ?? error));
        const review = this.#redactReview(error.haloReview);
        const blockers = Array.isArray(review?.blockers) ? { blockers: review.blockers } : {};
        // R11-2: a failed Halo is a failed review, not an active review that
        // can be resumed. Record the child status as failure evidence and
        // release the milestone/session so a fresh begin works without
        // recover. The baseline and halo_required stay on the session.
        if (this.#ledger.current_milestone === milestoneId) {
          this.#ledger.recordBlockedOrFailure({
            milestoneId,
            status: failedStatus,
            evidence: {
              classification: "OBSERVED",
              error: reason,
              child_status: failedStatus,
              ...blockers,
            },
          });
          if (error.outcome === "failed_status") {
            this.#ledger.releaseFailedHalo(milestoneId, { resultRef: result_ref });
          }
          this.#saveLedger();
        }
        return {
          track,
          result_ref,
          status: failedStatus,
          verified: false,
          failed_review: true,
          halo_status: "FAILED",
          reason,
          ...blockers,
          ...(review ? { halo_review: review } : {}),
        };
      }
      throw error;
    }
    if (review.pending) {
      if (review.pending.role === "zen") return review.pending;
      if (review.pending.status === "BLOCKED") {
        // Official issuance failed before any review. Clear the active
        // milestone so the author can recover with a fresh begin; never
        // dispatch native Halo/Zen for this official attempt.
        this.#ledger.recordBlockedOrFailure({
          milestoneId,
          status: "BLOCKED",
          evidence: {
            classification: "OBSERVED",
            error: review.pending.reason ?? "Official Halo unavailable",
          },
        });
        this.#ledger.releaseFailedHalo(milestoneId, { resultRef: result_ref });
        this.#saveLedger();
      }
      return review.pending;
    }
    if (direct) this.#checkDirectWorkspace(contract, this.#ledger.directSession().baseline);
    const result = {
      track, result_ref, halo_status: review.halo_status, halo_review: review.halo_review,
      ...(direct ? { author: "current_conversation" } : { worker_role: workerRole }),
    };
    if (this.#ledger.integrated) {
      this.#ledger.acceptMilestone({ cwd: direct ? coverageCwd : this.#workspace() });
      this.#saveLedger();
      return { ...result, status: review.halo_review ? "HALO_ACCEPTED" : "STAGED", verified: false };
    }
    const verdict = deepClone(review.zen_verdict);
    this.#applyZenVerdict(contract, result_ref, verdict, {
      candidateTreeDigest: candidate_record.delivered_tree_digest ?? treeDigest ?? null,
      expectedTreeDigest: computeDeliveredTreeDigest(contract.bounded_scope, { cwd: coverageCwd }),
    });
    this.#saveLedger();
    return { ...result, status: "DONE", verdict, verified: verdict.verdict === "GO" };
  }

  #runCheck(candidate, { contract, coverageProbes, coverageCwd, testBaseline }) {
    const failures = [];
    const outOfScope = declaredChangePaths(candidate.changes_made).filter(
      (path) => !isPathInScope(path, contract.bounded_scope)
    );
    if (outOfScope.length) {
      failures.push(
        `changes_made declares paths outside bounded_scope: ${JSON.stringify([...new Set(outOfScope)])}`
      );
    }
    if (coverageProbes.length) {
      const hits = runCoverageProbes(coverageProbes, { cwd: coverageCwd });
      const check = checkCoverageTable(hits, candidate.coverage_table);
      if (!check.ok) {
        failures.push(
          `Coverage table incomplete: missing rows for sites ${JSON.stringify(check.missing.map((h) => h.site))}` +
            (check.invalid.length
              ? `; invalid rows ${JSON.stringify(check.invalid.map(() => "row"))}`
              : "")
        );
      }
    }
    const integrity = checkTestIntegrity(contract.bounded_scope, testBaseline, { cwd: coverageCwd });
    if (integrity.deleted_files.length) {
      failures.push(`test files deleted: ${JSON.stringify(integrity.deleted_files)}`);
    }
    if (integrity.new_markers.length) {
      failures.push(
        `test suppressions added: ${JSON.stringify(
          integrity.new_markers.map((marker) => `${marker.file}: ${marker.text}`)
        )}`
      );
    }
    let verifyResults = null;
    if (Array.isArray(contract.verify) && contract.verify.length) {
      verifyResults = runVerifyCommands(contract.verify, coverageCwd, this.#runnerOptions);
      const failed = verifyResults.filter((result) => result.exit_code !== 0);
      if (failed.length) {
        failures.push(
          `verify commands failed: ${failed
            .map(
              (result) =>
                `${result.command} (exit ${result.exit_code}) ${(result.tail ?? "").slice(-120)}`
            )
            .join("; ")}`
        );
      } else if ((candidate.worker_role || candidate.author) &&
          candidate.worker_role !== "bulldozer" && Array.isArray(candidate.verification_evidence)) {
        for (const res of verifyResults) {
          if (res.redacted_evidence) candidate.redacted_evidence = true;
          candidate.verification_evidence.push({
            classification: "OBSERVED",
            source: "host_verify_command",
            command: res.command,
            exit_code: res.exit_code,
            tail: res.tail,
          });
        }
      }
    }
    if ((candidate.worker_role || candidate.author) && candidate.worker_role !== "bulldozer") {
      const evidenceItems = Array.isArray(candidate.verification_evidence)
        ? candidate.verification_evidence
        : [candidate.verification_evidence];
      const hasNonUnknownEvidence =
        !isEvidenceEmpty(candidate.verification_evidence) &&
        evidenceItems.some(
          (item) =>
            item !== null &&
            item !== undefined &&
            (typeof item === "string" ? Boolean(item.trim()) : item.classification !== "UNKNOWN")
        );
      if (!hasNonUnknownEvidence) {
        failures.push(
          "Direct worker READY handoff is missing verification_evidence and no host-observed artifact, bounded-tree diff, or verify command result was produced"
        );
      }
    }
    const treeDigest = `sha256:${createHash("sha256")
      .update(JSON.stringify(snapshotScope(contract.bounded_scope, { cwd: coverageCwd }).files))
      .digest("hex")}`;
    return { failures, verifyResults, treeDigest };
  }

  #applyZenVerdict(contract, resultRef, verdict, opts = {}) {
    validateZenVerdictPacket(verdict, {
      expectedMilestone: contract.milestone_id,
      expectedPlanVersion: contract.plan_version,
      expectedResultRef: resultRef,
      expectedCriteria: contract.acceptance_criteria ?? [],
      candidateTreeDigest: opts.candidateTreeDigest ?? null,
      expectedTreeDigest: opts.expectedTreeDigest ?? null,
      errorClass: Error,
      noGoErrorClass: InvalidHandoffPacketError,
    });
    if (verdict.verdict === "GO") {
      this.#ledger.recordZenGo(verdict, {
        expectedTreeDigest: opts.expectedTreeDigest ?? opts.candidateTreeDigest,
      });
    } else {
      this.#ledger.recordZenNoGo(verdict);
    }
  }

  async reviewCandidate(milestoneId = null) {
    this.#idle();
    if (this.#ledger.integrated) return this.#reviewIntegrated();
    let targetId = milestoneId;
    if (targetId === null) {
      const state = this.state;
      let selected = null;
      for (const m of state.milestones) {
        if (state.completed_milestones.includes(m.id)) continue;
        const candidates = state.evidence?.[m.id]?.candidates;
        if (!Array.isArray(candidates) || candidates.length === 0) continue;
        const last = candidates[candidates.length - 1];
        if (!last || typeof last !== "object" || last.plan_version !== state.plan_version) continue;
        if (!selected || String(last.timestamp ?? "") > String(selected.timestamp ?? "")) {
          selected = { id: m.id, timestamp: last.timestamp };
        }
      }
      targetId = selected?.id ?? null;
    }
    const targetMilestone =
      targetId !== null ? this.#ledger.milestones.find((m) => m.id === targetId) ?? null : null;
    const coverageCwd = targetMilestone
      ? this.#resolveScopeCwd(targetMilestone.bounded_scope ?? [])
      : this.cwd;
    const liveTreeDigest = targetMilestone
      ? computeDeliveredTreeDigest(targetMilestone.bounded_scope ?? [], { cwd: coverageCwd })
      : null;
    const pending = this.#ledger.pending_review;
    const direct = this.#ledger.directSession(targetId);
    if (this.#ledger.execution_policy) {
      const candidate = (Object.hasOwn(this.#ledger.evidence, targetId)
      ? this.#ledger.evidence[targetId]?.candidates?.at(-1)
      : null) ?? null;
      if (!pending || pending.milestone_id !== targetId || pending.result_ref !== candidate?.result_ref) {
        throw new InvalidTransitionError("No persisted candidate awaiting Zen review");
      }
      if (this.#ledger.directHaloPolicy(targetId, candidate) !== null) {
        this.#checkDirectWorkspace(targetMilestone, direct.baseline);
      }
      if (pending.requireHalo && !this.#ledger.isHaloReviewFresh(targetId, {
        candidate_id_or_run_id: candidate.candidate_artifact_ref,
        reviewed_diff_digest: liveTreeDigest,
        evidence_basis: candidate.verification_evidence,
      }).fresh) {
        throw new StaleVerdictError("Pending review lacks fresh Halo ACCEPT");
      }
    }

    let opened;
    try {
      opened = this.#ledger.reopenLastCandidateReview(milestoneId, {
        cwd: coverageCwd,
        expectedTreeDigest: liveTreeDigest,
      });
    } catch (error) {
      if (error instanceof StaleVerdictError) {
        this.#saveLedger();
      }
      throw error;
    }
    this.#saveLedger();
    this.#busy = true;
    try {
      const zenFn = this.#invokeZen;
      if (typeof zenFn !== "function") {
        throw new TypeError("An independent native Zen invocation is required");
      }
      const request = deepFreeze(
        deepClone({
          milestone_id: opened.milestone_id,
          plan_version: opened.plan_version,
          result_ref: opened.result_ref,
          contract: opened.contract,
          candidate: opened.candidate_record,
          ...(opened.candidate_record?.delivered_tree_digest
            ? { delivered_tree_digest: opened.candidate_record.delivered_tree_digest }
            : liveTreeDigest
              ? { delivered_tree_digest: liveTreeDigest }
              : {}),
        })
      );
      if (this.#usesOfficialZen(direct) && direct.result_ref === opened.result_ref) {
        return this.#issueZen(direct, request);
      }
      const verdict = zenReceipt(
        await this.#step(
          {
            tool: "zen_review",
            args: {
              milestone_id: opened.milestone_id,
              plan_version: opened.plan_version,
              result_ref: opened.result_ref,
              gate_only_retry: true,
            },
          },
          () => invokeReview(zenFn, request, this.#runnerOptions)
        ), Error, Error, {}, this.#runnerOptions
      );
      const postZenTreeDigest = computeDeliveredTreeDigest(
        opened.contract.bounded_scope ?? [],
        { cwd: coverageCwd }
      );
      if (direct?.result_ref === opened.result_ref) this.#checkDirectWorkspace(opened.contract, direct.baseline);
      this.#applyZenVerdict(opened.contract, opened.result_ref, verdict, {
        candidateTreeDigest: opened.candidate_record?.delivered_tree_digest ?? null,
        expectedTreeDigest: postZenTreeDigest,
      });
      this.#saveLedger();
      return {
        status: "REVIEWED",
        result_ref: opened.result_ref,
        verdict,
        verified: verdict.verdict === "GO",
      };
    } catch (error) {
      if (error instanceof LedgerIntegrityError) {
        throw error;
      }
      if (this.state.current_milestone === opened.milestone_id) {
        const redactedErr = this.#redactText(String(error));
        this.#ledger.recordBlockedOrFailure({
          milestoneId: opened.milestone_id,
          status: "INVOCATION_FAILURE",
          evidence: error?.failedStep
            ? { classification: "OBSERVED", error: redactedErr, failed_step: error.failedStep }
            : { classification: "OBSERVED", error: redactedErr },
        });
        this.#saveLedger();
      }
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  /** Fresh-context recovery needs observed interruption, not a silent retry. */
  endInterruptedInvocation(evidence) {
    this.#open();
    if (this.#busy) throw new Error("Cannot interrupt a live invocation through resume recovery");
    if (evidence?.classification !== "OBSERVED") {
      throw new Error("Observed interruption evidence required");
    }
    const milestoneId = this.state.current_milestone;
    if (milestoneId === null) throw new Error("No interrupted invocation");
    const ticket = this.#ledger.activeDirectInvocation()?.zen_ticket;
    if (ticket) ticket.used = true;
    // A matching failed child ends its invocation in the same transition.
    // Never charge a still-active invocation from historical rows: even a
    // later timestamp and identical result_ref can belong to a prior session.
    this.#ledger.recordBlockedOrFailure({ milestoneId, status: "INVOCATION_FAILURE", evidence });
    this.#saveLedger();
  }

  adoptTacticalReplan(plan) {
    this.#idle();
    this.#ledger.tacticalReplan(plan);
    this.#saveLedger();
    return this.state;
  }

  adoptReplan(plan) {
    this.#idle();
    this.#ledger.materialReplan(plan);
    this.#saveLedger();
    return this.state;
  }

  resolveBlocker(id, evidence) {
    this.#idle();
    if (evidence?.classification !== "OBSERVED") {
      throw new Error("Observed resolution evidence required");
    }
    const resolution = this.#ledger.resolveBlocker(id, evidence);
    this.#saveLedger();
    return resolution;
  }

  declareGlobalCompletion() {
    this.#idle();
    return this.#ledger.declareGlobalCompletion({ cwd: this.#workspace() });
  }
}

/**
 * Legacy 1.x compatibility wrapper preserving constructor validation and lock
 * semantics on top of Season 2 `SteamrollerController` (#234).
 */
export class MinimalSpine extends SteamrollerController {
  constructor(options = {}) {
    if (typeof options?.ledgerPath !== "string" || !options.ledgerPath.trim()) {
      throw new TypeError("A supervisor-owned ledgerPath is required");
    }
    if (typeof options?.invokeZen !== "function") {
      throw new TypeError("An independent native Zen invocation is required");
    }
    const controller = options.controller;
    super({
      ...options,
      invokeRole: options.invokeRole ?? invoke,
      trackRunner: options.trackRunner ?? controller?.trackRunner ?? null,
      modelRouter: options.modelRouter ?? controller?.modelRouter ?? null,
      lightweightLog: options.lightweightLog ?? controller?.lightweightLog ?? null,
      acquireLock: true,
    });
    if (controller && typeof controller.bindSpine === "function") {
      controller.bindSpine(this);
    }
  }
}

export const SteamrollerSpine = MinimalSpine;
