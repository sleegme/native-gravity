import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { redactTelemetryValue } from "../../scripts/telemetry.mjs";
import { isPathInScope, scopeChanges, snapshotScope, validateCoverage } from "../../scripts/coverage.mjs";
import { acquireLedgerLock, recoverStaleLock, verifyLedgerIntegrity } from "./lock-manager.mjs";
import { computeAcceptanceDigest, validateHaloReviewBinding } from "./lightweight-log.mjs";
import { confidential, decideReceiptOutcome, zenReceipt } from "./receipt-decision.mjs";

/**
 * Structured error classes for authoritative ledger transitions and invariant enforcement.
 */
export class InvalidTransitionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "InvalidTransitionError";
    this.code = "INVALID_TRANSITION";
    Object.assign(this, details);
  }
}

export class StaleVerdictError extends InvalidTransitionError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = "StaleVerdictError";
    this.code = "STALE_VERDICT";
  }
}

export class MismatchedResultRefError extends InvalidTransitionError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = "MismatchedResultRefError";
    this.code = "MISMATCHED_RESULT_REF";
  }
}

export class UncoveredCriteriaError extends InvalidTransitionError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = "UncoveredCriteriaError";
    this.code = "UNCOVERED_CRITERIA";
  }
}

export class InvariantViolationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "InvariantViolationError";
    this.code = "INVARIANT_VIOLATION";
    Object.assign(this, details);
  }
}

export class RefRebindingError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "RefRebindingError";
    this.code = "REF_REBINDING";
    Object.assign(this, details);
  }
}

export class BlockerNotFoundError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "BlockerNotFoundError";
    this.code = "BLOCKER_NOT_FOUND";
    Object.assign(this, details);
  }
}

export const DEFAULT_MAX_RECOVERY_RETRIES = 3;
export const MAX_REPAIR_ATTEMPTS = 2;
const EXECUTION_POLICY = "bobcat-final-gate-v1";
const LIGHTWEIGHT_ESCALATIONS = "independent-lightweight-escalations-v1";
export const HALO_ALLOWED_CALLERS = Object.freeze(["steamroller", "bulldozer"]);
export const INITIAL_PLANNING_STATUSES = Object.freeze(["COMPLETED", "SKIPPED"]);

export function deepFreeze(obj) {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  Object.freeze(obj);
  for (const key of Object.getOwnPropertyNames(obj)) {
    const val = obj[key];
    if (val !== null && typeof val === "object" && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

export function deepClone(obj) {
  if (typeof structuredClone === "function") {
    return structuredClone(obj);
  }
  return JSON.parse(JSON.stringify(obj));
}

// Milestone ids become keys of plain ledger objects. Names inherited from
// Object.prototype (constructor, toString, ...) and the legacy __proto__
// setter must never be mistaken for own ledger entries.
export const RESERVED_MILESTONE_IDS = Object.freeze(["__proto__", "prototype", "constructor"]);

export function isReservedMilestoneId(id) {
  return typeof id === "string" && RESERVED_MILESTONE_IDS.includes(id);
}

function hasOwn(target, key) {
  return target !== null && typeof target === "object" && Object.hasOwn(target, key);
}

function own(target, key) {
  return hasOwn(target, key) ? target[key] : undefined;
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return value;
}

export function canonicalJson(obj) {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

/**
 * Code-computed delivered working-tree digest over bounded_scope (#201 A3).
 */
export function computeDeliveredTreeDigest(boundedScope, { cwd } = {}) {
  const snap = snapshotScope(Array.isArray(boundedScope) ? boundedScope : [], { cwd });
  return snapshotDigest(snap);
}

function snapshotDigest(snap) {
  if (snap.unreadable?.length) {
    throw new StaleVerdictError(
      `Cannot fingerprint unreadable in-scope file(s): ${snap.unreadable.join(", ")}`
    );
  }
  return `sha256:${createHash("sha256").update(JSON.stringify(snap.files)).digest("hex")}`;
}

export function normalizeCandidateArtifactRef(candidatePacket, { errorClass = InvariantViolationError } = {}) {
  if (!candidatePacket || typeof candidatePacket !== "object" || Array.isArray(candidatePacket)) {
    throw new errorClass("Candidate packet must be an object");
  }

  const hasCand = candidatePacket.candidate_artifact_ref !== undefined;
  const hasArt = candidatePacket.artifact_ref !== undefined;

  if (hasCand && hasArt && candidatePacket.candidate_artifact_ref !== candidatePacket.artifact_ref) {
    throw new errorClass(
      `Conflicting candidate artifact references: candidate_artifact_ref '${candidatePacket.candidate_artifact_ref}' vs artifact_ref '${candidatePacket.artifact_ref}'`
    );
  }

  const clone = { ...candidatePacket };
  delete clone.artifact_ref;

  const effectiveRef = hasCand ? candidatePacket.candidate_artifact_ref : candidatePacket.artifact_ref;
  if (effectiveRef !== undefined) {
    clone.candidate_artifact_ref = effectiveRef;
  } else {
    delete clone.candidate_artifact_ref;
  }

  return clone;
}

export function generateResultRef(candidatePacket) {
  const clone = normalizeCandidateArtifactRef(candidatePacket);
  delete clone.result_ref;
  delete clone.resultRef;
  const artifactRef = clone.candidate_artifact_ref ?? "";
  const canonical = canonicalJson(clone) + "::" + String(artifactRef);
  const hash = createHash("sha256").update(canonical, "utf-8").digest("hex");
  return `ref-sha256-${hash}`;
}

export function isEvidenceEmpty(evidence) {
  if (evidence === undefined || evidence === null) {
    return true;
  }
  if (typeof evidence === "string") {
    return !evidence.trim();
  }
  if (Array.isArray(evidence)) {
    if (evidence.length === 0) {
      return true;
    }
    return evidence.every((item) => {
      if (item === undefined || item === null) return true;
      if (typeof item === "string") return !item.trim();
      return false;
    });
  }
  return true;
}

export function uncoveredAcceptanceCriteria(acceptanceCriteria, verificationEvidence) {
  const criteria = Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [];
  if (criteria.length === 0) return [];
  const items = Array.isArray(verificationEvidence)
    ? verificationEvidence
    : verificationEvidence === undefined || verificationEvidence === null
      ? []
      : [verificationEvidence];
  const covered = new Set(
    items
      .filter(item => item && typeof item === "object"
        && item.classification === "OBSERVED"
        && typeof item.criterion === "string"
        && item.criterion.trim()
        && typeof item.result === "string"
        && item.result.trim())
      .map(item => item.criterion.trim())
  );
  return criteria.filter(
    criterion => !covered.has(typeof criterion === "string" ? criterion.trim() : criterion)
  );
}

export function validateCandidateSemantics(packet, opts = {}) {
  const ErrorClass = opts.errorClass || InvariantViolationError;

  if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
    throw new ErrorClass("Candidate packet must be an object");
  }

  const milestoneId = packet.milestone_id ?? packet.milestoneId;
  if (typeof milestoneId !== "string" || !milestoneId.trim()) {
    throw new ErrorClass("Candidate milestone_id must be a non-empty string");
  }
  if (
    opts.expectedMilestone !== undefined &&
    opts.expectedMilestone !== null &&
    milestoneId !== opts.expectedMilestone
  ) {
    const label = opts.milestoneLabel || "expected";
    throw new ErrorClass(
      `Candidate milestone_id '${milestoneId}' does not match ${label} milestone '${opts.expectedMilestone}'`
    );
  }

  const planVersion = packet.plan_version ?? packet.planVersion;
  if (planVersion === undefined || planVersion === null || planVersion === "") {
    throw new ErrorClass("Candidate plan_version must be present");
  }
  if (
    opts.expectedPlanVersion !== undefined &&
    opts.expectedPlanVersion !== null &&
    planVersion !== opts.expectedPlanVersion
  ) {
    const label = opts.planVersionLabel || "expected";
    throw new ErrorClass(
      `Candidate plan_version '${planVersion}' does not match ${label} plan_version '${opts.expectedPlanVersion}'`
    );
  }

  if (packet.status !== "DONE") {
    throw new ErrorClass(
      `Candidate packet status must be 'DONE' to enter candidate review path, got '${packet.status}'`
    );
  }

  const changesMade = packet.changes_made;
  if (
    changesMade === undefined ||
    changesMade === null ||
    (!Array.isArray(changesMade) && typeof changesMade !== "string")
  ) {
    throw new ErrorClass("Candidate changes_made must be provided as an Array or string");
  }

  if (isEvidenceEmpty(packet.verification_evidence)) {
    throw new ErrorClass("Candidate verification_evidence must be provided and cannot be empty");
  }

  const unknowns = packet.unresolved_unknowns;
  if (
    unknowns === undefined ||
    unknowns === null ||
    (!Array.isArray(unknowns) && typeof unknowns !== "string")
  ) {
    throw new ErrorClass("Candidate unresolved_unknowns must be provided as an Array or string");
  }

  const deviations = packet.scope_deviations;
  if (
    deviations === undefined ||
    deviations === null ||
    (!Array.isArray(deviations) && typeof deviations !== "string")
  ) {
    throw new ErrorClass("Candidate scope_deviations must be provided as an Array or string");
  }

  normalizeCandidateArtifactRef(packet, { errorClass: ErrorClass });

  return true;
}

function zenIdentity(id, criteria, candidate, lightweight = false, halo = null) {
  return {
    run_id: id,
    candidate_id_or_run_id: lightweight ? id : candidate?.candidate_artifact_ref ?? candidate?.result_ref,
    reviewed_diff_digest: lightweight ? halo?.reviewed_diff_digest : candidate?.delivered_tree_digest,
    acceptance_criteria_digest: computeAcceptanceDigest(criteria),
    delivered_tree_digest: candidate?.delivered_tree_digest,
  };
}

export function validateZenGoSemantics(verRecord, opts = {}) {
  const ErrorClass = opts.errorClass || InvariantViolationError;

  if (!verRecord || typeof verRecord !== "object" || Array.isArray(verRecord)) {
    throw new ErrorClass("Zen GO verification record must be an object");
  }

  if (verRecord.verdict !== "GO") {
    throw new ErrorClass(`Zen GO verification record verdict must be 'GO', got '${verRecord.verdict}'`);
  }

  if (verRecord.is_stale) {
    throw new ErrorClass("Zen GO verification record cannot be stale");
  }
  const record = zenReceipt(verRecord, ErrorClass, ErrorClass, opts.identity);
  if (verRecord.details?.verdict !== undefined &&
      zenReceipt(verRecord.details, ErrorClass, ErrorClass, { ...opts.identity, ...record }).verdict !== "GO") {
    throw new ErrorClass("Zen GO verification details contradict the recorded verdict");
  }

  const milestoneId = verRecord.milestone_id ?? verRecord.milestoneId;
  if (typeof milestoneId !== "string" || !milestoneId.trim()) {
    throw new ErrorClass("Zen GO verification milestone_id must be a non-empty string");
  }
  if (
    opts.expectedMilestone !== undefined &&
    opts.expectedMilestone !== null &&
    milestoneId !== opts.expectedMilestone
  ) {
    throw new ErrorClass(
      `Zen GO verification milestone_id '${milestoneId}' does not match expected milestone '${opts.expectedMilestone}'`
    );
  }

  const planVersion = verRecord.plan_version ?? verRecord.planVersion;
  if (planVersion === undefined || planVersion === null || planVersion === "") {
    throw new ErrorClass("Zen GO verification plan_version must be present");
  }
  if (
    opts.expectedPlanVersion !== undefined &&
    opts.expectedPlanVersion !== null &&
    planVersion !== opts.expectedPlanVersion
  ) {
    throw new ErrorClass(
      `Zen GO verification plan_version '${planVersion}' does not match expected plan_version '${opts.expectedPlanVersion}'`
    );
  }

  const resultRef = verRecord.result_ref ?? verRecord.resultRef;
  if (!resultRef || typeof resultRef !== "string" || !resultRef.trim()) {
    throw new ErrorClass("Zen GO verification result_ref must be a non-empty string");
  }
  if (
    opts.expectedResultRef !== undefined &&
    opts.expectedResultRef !== null &&
    resultRef !== opts.expectedResultRef
  ) {
    throw new ErrorClass(
      `Zen GO verification result_ref '${resultRef}' does not match expected candidate result_ref '${opts.expectedResultRef}'`
    );
  }

  if (isEvidenceEmpty(verRecord.verification_evidence)) {
    throw new ErrorClass("Zen GO verification verification_evidence must be provided and cannot be empty");
  }

  if (Array.isArray(opts.expectedCriteria)) {
    const uncovered = uncoveredAcceptanceCriteria(opts.expectedCriteria, verRecord.verification_evidence);
    if (uncovered.length) {
      throw new ErrorClass(
        `Zen GO verification must cover every acceptance criterion with OBSERVED evidence naming the criterion and a non-empty result; uncovered: ${JSON.stringify(uncovered)}`
      );
    }
  }

  return true;
}

/**
 * Single authoritative runtime Zen verdict validator shared by LedgerKernel,
 * TrackRunner, and SteamrollerController (#233).
 */
export function validateZenVerdictPacket(verdict, opts = {}) {
  const ErrorClass = opts.errorClass || InvalidTransitionError;
  const StaleErrorClass = opts.staleErrorClass || ErrorClass;
  const MismatchErrorClass = opts.mismatchErrorClass || ErrorClass;
  const NoGoErrorClass = opts.noGoErrorClass || ErrorClass;
  const requireObservedItems = opts.requireObservedItems !== false;
  const requireRepairNeedsForNoGo = opts.requireRepairNeedsForNoGo !== false;

  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    throw new ErrorClass("Verdict packet must be an object");
  }

  verdict = zenReceipt(verdict, ErrorClass, StaleErrorClass);

  const milestoneId = verdict.milestone_id ?? verdict.milestoneId;
  if (typeof milestoneId !== "string" || !milestoneId.trim()) {
    throw new ErrorClass(
      opts.expectedMilestone !== undefined && opts.expectedMilestone !== null
        ? "Zen verdict does not match the current candidate binding"
        : "Zen verdict milestone_id must be a non-empty string"
    );
  }
  if (
    opts.expectedMilestone !== undefined &&
    opts.expectedMilestone !== null &&
    milestoneId !== opts.expectedMilestone
  ) {
    throw new ErrorClass(
      `Zen verdict does not match the current candidate binding: milestone_id '${milestoneId}' != '${opts.expectedMilestone}'`
    );
  }

  const planVersion = verdict.plan_version ?? verdict.planVersion;
  if (planVersion === undefined || planVersion === null || planVersion === "") {
    throw new ErrorClass(
      opts.expectedPlanVersion !== undefined && opts.expectedPlanVersion !== null
        ? "Zen verdict does not match the current candidate binding"
        : "Zen verdict plan_version must be present"
    );
  }
  if (
    opts.expectedPlanVersion !== undefined &&
    opts.expectedPlanVersion !== null &&
    planVersion !== opts.expectedPlanVersion
  ) {
    throw new StaleErrorClass(
      `Zen verdict does not match the current candidate binding: plan_version '${planVersion}' != '${opts.expectedPlanVersion}'`
    );
  }

  if (typeof opts.beforeResultRefCheck === "function") {
    opts.beforeResultRefCheck();
  }

  const resultRef = verdict.result_ref ?? verdict.resultRef;
  if (typeof resultRef !== "string" || !resultRef.trim()) {
    throw new ErrorClass(
      opts.expectedResultRef !== undefined && opts.expectedResultRef !== null
        ? "Zen verdict does not match the current candidate binding"
        : "Zen verdict result_ref must be a non-empty string"
    );
  }
  if (
    opts.expectedResultRef !== undefined &&
    opts.expectedResultRef !== null &&
    resultRef !== opts.expectedResultRef
  ) {
    throw new MismatchErrorClass(
      `Zen verdict does not match the current candidate binding: result_ref '${resultRef}' != '${opts.expectedResultRef}'`
    );
  }

  if (verdict.verdict !== "GO" && verdict.verdict !== "NO-GO") {
    throw new ErrorClass("Zen must return an observed GO or NO-GO");
  }
  if (opts.expectedVerdict && verdict.verdict !== opts.expectedVerdict) {
    throw new ErrorClass(
      `Expected Zen verdict '${opts.expectedVerdict}', got '${verdict.verdict}'`
    );
  }

  const verdictTreeDigest = verdict.delivered_tree_digest ?? null;
  if (
    opts.candidateTreeDigest &&
    opts.expectedTreeDigest &&
    opts.candidateTreeDigest !== opts.expectedTreeDigest
  ) {
    throw new ErrorClass(
      `Zen GO delivered_tree_digest '${opts.expectedTreeDigest}' does not match candidate digest '${opts.candidateTreeDigest}'`
    );
  }
  if (
    opts.candidateTreeDigest &&
    verdictTreeDigest !== null &&
    opts.candidateTreeDigest !== verdictTreeDigest
  ) {
    throw new ErrorClass(
      `Zen GO delivered_tree_digest '${verdictTreeDigest}' does not match candidate digest '${opts.candidateTreeDigest}'`
    );
  }
  if (
    opts.expectedTreeDigest &&
    verdictTreeDigest !== null &&
    opts.expectedTreeDigest !== verdictTreeDigest
  ) {
    throw new ErrorClass(
      `Zen GO delivered_tree_digest '${verdictTreeDigest}' does not match candidate digest '${opts.expectedTreeDigest}'`
    );
  }

  if (
    !Array.isArray(verdict.verification_evidence) ||
    verdict.verification_evidence.length === 0 ||
    isEvidenceEmpty(verdict.verification_evidence)
  ) {
    throw new ErrorClass("Zen must supply directly observed verification evidence");
  }

  if (requireObservedItems) {
    const unobserved = verdict.verification_evidence.filter((item) => item?.classification !== "OBSERVED");
    if (unobserved.length > 0) {
      const named = unobserved.map(
        (item) => `${item?.classification ?? "UNCLASSIFIED"}: ${item?.criterion ?? "unnamed criterion"}`
      );
      throw new ErrorClass(
        `Zen must supply directly observed verification evidence; not observed: ${named.join("; ")}`
      );
    }
  }

  if (verdict.verdict === "GO") {
    const uncovered = uncoveredAcceptanceCriteria(opts.expectedCriteria ?? [], verdict.verification_evidence);
    if (uncovered.length > 0) {
      throw new UncoveredCriteriaError(
        `Zen GO must cover every acceptance criterion with OBSERVED evidence naming the criterion and a non-empty result; uncovered: ${JSON.stringify(uncovered)}`,
        { uncovered }
      );
    }
  }

  if (
    requireRepairNeedsForNoGo &&
    verdict.verdict === "NO-GO" &&
    (typeof verdict.repair_needs !== "string" || !verdict.repair_needs.trim())
  ) {
    throw new NoGoErrorClass("Zen NO-GO must supply non-empty repair_needs");
  }

  return true;
}

export function verifyCandidateIntegrity(candidate, expectedRef = null, opts = {}) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new InvariantViolationError("Candidate record must be an object");
  }
  const storedRef = candidate.result_ref || candidate.resultRef;
  if (!storedRef || typeof storedRef !== "string" || !storedRef.trim()) {
    throw new InvariantViolationError("Candidate record missing valid result_ref");
  }
  if (expectedRef && storedRef !== expectedRef) {
    throw new InvariantViolationError(
      `Candidate result_ref '${storedRef}' does not match expected result_ref '${expectedRef}'`
    );
  }

  if (!candidate.payload || typeof candidate.payload !== "object" || Array.isArray(candidate.payload)) {
    throw new InvariantViolationError("Candidate record missing valid payload object");
  }

  const payload = candidate.payload;

  validateCandidateSemantics(candidate, {
    expectedMilestone: opts.expectedMilestone,
    expectedPlanVersion: opts.expectedPlanVersion,
    errorClass: InvariantViolationError,
  });

  validateCandidateSemantics(payload, {
    expectedMilestone: opts.expectedMilestone,
    expectedPlanVersion: opts.expectedPlanVersion,
    errorClass: InvariantViolationError,
  });

  if (!candidate.status || typeof candidate.status !== "string") {
    throw new InvariantViolationError("Candidate record status must be a non-empty string");
  }
  if (candidate.status !== payload.status) {
    throw new InvariantViolationError(
      `Candidate record status '${candidate.status}' does not match payload status '${payload.status}' (tampering detected)`
    );
  }

  const candMilestone = candidate.milestone_id ?? candidate.milestoneId;
  const payloadMilestone = payload.milestone_id ?? payload.milestoneId;
  if (!candMilestone || typeof candMilestone !== "string") {
    throw new InvariantViolationError("Candidate record missing milestone_id");
  }
  if (candMilestone !== payloadMilestone) {
    throw new InvariantViolationError(
      `Candidate record milestone_id '${candMilestone}' does not match payload milestone_id '${payloadMilestone}' (tampering detected)`
    );
  }

  const candVersion = candidate.plan_version ?? candidate.planVersion;
  const payloadVersion = payload.plan_version ?? payload.planVersion;
  if (candVersion === undefined || candVersion === null) {
    throw new InvariantViolationError("Candidate record missing plan_version");
  }
  if (candVersion !== payloadVersion) {
    throw new InvariantViolationError(
      `Candidate record plan_version '${candVersion}' does not match payload plan_version '${payloadVersion}' (tampering detected)`
    );
  }

  if (candidate.changes_made === undefined || candidate.changes_made === null) {
    throw new InvariantViolationError("Candidate record missing changes_made");
  }
  if (payload.changes_made === undefined || payload.changes_made === null) {
    throw new InvariantViolationError("Candidate payload missing changes_made");
  }
  const normCandChanges = Array.isArray(candidate.changes_made) ? candidate.changes_made : [candidate.changes_made];
  const normPayloadChanges = Array.isArray(payload.changes_made) ? payload.changes_made : [payload.changes_made];
  if (canonicalJson(normCandChanges) !== canonicalJson(normPayloadChanges)) {
    throw new InvariantViolationError(
      "Candidate record changes_made does not match payload changes_made (tampering detected)"
    );
  }

  if (candidate.verification_evidence === undefined || candidate.verification_evidence === null) {
    throw new InvariantViolationError("Candidate record missing verification_evidence");
  }
  if (payload.verification_evidence === undefined || payload.verification_evidence === null) {
    throw new InvariantViolationError("Candidate payload missing verification_evidence");
  }
  const normCandEv = Array.isArray(candidate.verification_evidence)
    ? candidate.verification_evidence
    : [candidate.verification_evidence];
  const normPayloadEv = Array.isArray(payload.verification_evidence)
    ? payload.verification_evidence
    : [payload.verification_evidence];
  if (canonicalJson(normCandEv) !== canonicalJson(normPayloadEv)) {
    throw new InvariantViolationError(
      "Candidate record verification_evidence does not match payload verification_evidence (tampering detected)"
    );
  }

  if (candidate.unresolved_unknowns === undefined || candidate.unresolved_unknowns === null) {
    throw new InvariantViolationError("Candidate record missing unresolved_unknowns");
  }
  if (payload.unresolved_unknowns === undefined || payload.unresolved_unknowns === null) {
    throw new InvariantViolationError("Candidate payload missing unresolved_unknowns");
  }
  const normCandUnknowns = Array.isArray(candidate.unresolved_unknowns)
    ? candidate.unresolved_unknowns
    : [candidate.unresolved_unknowns];
  const normPayloadUnknowns = Array.isArray(payload.unresolved_unknowns)
    ? payload.unresolved_unknowns
    : [payload.unresolved_unknowns];
  if (canonicalJson(normCandUnknowns) !== canonicalJson(normPayloadUnknowns)) {
    throw new InvariantViolationError(
      "Candidate record unresolved_unknowns does not match payload unresolved_unknowns (tampering detected)"
    );
  }

  if (candidate.scope_deviations === undefined || candidate.scope_deviations === null) {
    throw new InvariantViolationError("Candidate record missing scope_deviations");
  }
  if (payload.scope_deviations === undefined || payload.scope_deviations === null) {
    throw new InvariantViolationError("Candidate payload missing scope_deviations");
  }
  const normCandDeviations = Array.isArray(candidate.scope_deviations)
    ? candidate.scope_deviations
    : [candidate.scope_deviations];
  const normPayloadDeviations = Array.isArray(payload.scope_deviations)
    ? payload.scope_deviations
    : [payload.scope_deviations];
  if (canonicalJson(normCandDeviations) !== canonicalJson(normPayloadDeviations)) {
    throw new InvariantViolationError(
      "Candidate record scope_deviations does not match payload scope_deviations (tampering detected)"
    );
  }

  if (
    candidate.candidate_artifact_ref !== undefined &&
    candidate.artifact_ref !== undefined &&
    candidate.candidate_artifact_ref !== candidate.artifact_ref
  ) {
    throw new InvariantViolationError(
      `Candidate record conflicting artifact references: '${candidate.candidate_artifact_ref}' vs '${candidate.artifact_ref}'`
    );
  }

  if (
    payload.candidate_artifact_ref !== undefined &&
    payload.artifact_ref !== undefined &&
    payload.candidate_artifact_ref !== payload.artifact_ref
  ) {
    throw new InvariantViolationError(
      `Candidate payload conflicting artifact references: '${payload.candidate_artifact_ref}' vs '${payload.artifact_ref}'`
    );
  }

  const recordArtifactRef = candidate.candidate_artifact_ref ?? candidate.artifact_ref;
  const payloadArtifactRef = payload.candidate_artifact_ref ?? payload.artifact_ref;
  const normRecordRef = recordArtifactRef !== undefined ? recordArtifactRef : null;
  const normPayloadRef = payloadArtifactRef !== undefined ? payloadArtifactRef : null;

  if (normRecordRef !== normPayloadRef) {
    throw new InvariantViolationError(
      `Candidate artifact binding mismatch: record '${recordArtifactRef}' vs payload '${payloadArtifactRef}' (tampering detected)`
    );
  }

  // #201 A3: verify code-computed delivered_tree_digest consistency when present
  if ((candidate.delivered_tree_digest ?? null) !== (payload.delivered_tree_digest ?? null)) {
    throw new InvariantViolationError(
      `Candidate delivered_tree_digest mismatch: record '${candidate.delivered_tree_digest}' vs payload '${payload.delivered_tree_digest}' (tampering detected)`
    );
  }
  if (opts.expectedTreeDigest && candidate.delivered_tree_digest !== opts.expectedTreeDigest) {
    throw new InvariantViolationError(
      `Candidate delivered_tree_digest '${candidate.delivered_tree_digest}' does not match expected tree digest '${opts.expectedTreeDigest}'`
    );
  }

  const recomputedRef = generateResultRef(payload);
  if (recomputedRef !== storedRef) {
    throw new InvariantViolationError(
      `Candidate result_ref integrity check failed: stored '${storedRef}', recomputed '${recomputedRef}' (tampered candidate payload or artifact binding)`
    );
  }

  if (expectedRef && recomputedRef !== expectedRef) {
    throw new InvariantViolationError(
      `Candidate result_ref integrity check failed: expected '${expectedRef}', recomputed '${recomputedRef}'`
    );
  }

  return recomputedRef;
}

export function incrementPlanVersion(current) {
  if (typeof current === "number") {
    return current + 1;
  }
  const str = String(current || "v0").trim();
  const match = str.match(/^([a-zA-Z]*)(\d+)$/);
  if (match) {
    const prefix = match[1];
    const num = parseInt(match[2], 10);
    return `${prefix}${num + 1}`;
  }
  return `${str}.1`;
}

export function parseVersion(v) {
  if (typeof v === "number" && Number.isFinite(v)) {
    return { prefix: "", num: v };
  }
  const str = String(v ?? "").trim();
  const match = str.match(/^([a-zA-Z]*)(\d+)$/);
  if (match) {
    return { prefix: match[1], num: parseInt(match[2], 10) };
  }
  return null;
}

export function validatePlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw new InvariantViolationError("Plan must be a non-null object");
  }
  if (!plan.goal || typeof plan.goal !== "string" || !plan.goal.trim()) {
    throw new InvariantViolationError("Plan must include a non-empty 'goal' string");
  }
  if (!Array.isArray(plan.milestones) || plan.milestones.length === 0) {
    throw new InvariantViolationError("Plan must include a non-empty 'milestones' array");
  }

  const seenIds = new Set();
  for (const m of plan.milestones) {
    if (!m || typeof m !== "object") {
      throw new InvariantViolationError("Milestone entry must be an object");
    }
    if (!m.id || typeof m.id !== "string" || !m.id.trim()) {
      throw new InvariantViolationError("Milestone must have a non-empty string 'id'");
    }
    if (isReservedMilestoneId(m.id)) {
      throw new InvariantViolationError(
        `Milestone id '${m.id}' is reserved and cannot be used as a ledger key`
      );
    }
    if (seenIds.has(m.id)) {
      throw new InvariantViolationError(`Duplicate milestone ID '${m.id}' in plan`);
    }
    seenIds.add(m.id);
  }

  for (const m of plan.milestones) {
    if (m.dependencies) {
      if (!Array.isArray(m.dependencies)) {
        throw new InvariantViolationError(`Milestone '${m.id}' dependencies must be an array`);
      }
      for (const dep of m.dependencies) {
        if (!seenIds.has(dep)) {
          throw new InvariantViolationError(
            `Milestone '${m.id}' references non-existent dependency '${dep}'`
          );
        }
        if (dep === m.id) {
          throw new InvariantViolationError(`Milestone '${m.id}' cannot depend on itself`);
        }
      }
    }
  }

  validateCoverage(plan, InvariantViolationError);

  const milestoneMap = new Map(plan.milestones.map((m) => [m.id, m.dependencies || []]));
  const visited = new Set();
  const inStack = new Set();

  function dfs(id) {
    visited.add(id);
    inStack.add(id);
    const deps = milestoneMap.get(id) || [];
    for (const dep of deps) {
      if (!visited.has(dep)) {
        if (dfs(dep)) return true;
      } else if (inStack.has(dep)) {
        return true;
      }
    }
    inStack.delete(id);
    return false;
  }

  for (const m of plan.milestones) {
    if (!visited.has(m.id)) {
      if (dfs(m.id)) {
        throw new InvariantViolationError("Milestone graph contains circular dependencies");
      }
    }
  }
}

function normalizeMilestones(milestones, plan = {}) {
  return milestones.map((m) => ({
    ...([plan, m].some(item => item.high_risk || item.highRisk || item.requires_halo || item.halo_required ||
      item.requireHalo || item.destructive || item.irreversible ||
      [item.risk_class, item.riskClass, item.risk].some(value =>
        ["high", "critical"].includes(String(value).trim().toLowerCase()))) ? { high_risk: true } : {}),
    id: m.id,
    title: m.title || m.id,
    objective: m.objective || "",
    acceptance_criteria: Array.isArray(m.acceptance_criteria)
      ? [...m.acceptance_criteria]
      : m.acceptance_criteria
      ? [m.acceptance_criteria]
      : [],
    non_goals: Array.isArray(m.non_goals)
      ? [...m.non_goals]
      : m.non_goals
      ? [m.non_goals]
      : [],
    dependencies: Array.isArray(m.dependencies) ? [...m.dependencies] : [],
    bounded_scope: Array.isArray(m.bounded_scope)
      ? [...m.bounded_scope]
      : m.bounded_scope
      ? [m.bounded_scope]
      : [],
    // Track L escalation without a plan: the worker's report set this scope.
    ...(m.reported_scope === true ? { reported_scope: true } : {}),
    coverage: Array.isArray(m.coverage) ? deepClone(m.coverage) : [],
    verify: Array.isArray(m.verify) ? [...m.verify] : [],
    ...(m.worker_role !== undefined ? { worker_role: m.worker_role } : {}),
    ...(m.requires_shell !== undefined ? { requires_shell: Boolean(m.requires_shell) } : {}),
    ...(m.requires_mutation !== undefined ? { requires_mutation: Boolean(m.requires_mutation) } : {}),
    ...(m.requires_substantive_code !== undefined
      ? { requires_substantive_code: Boolean(m.requires_substantive_code) }
      : {}),
    ...(m.is_mechanical_edit !== undefined
      ? { is_mechanical_edit: Boolean(m.is_mechanical_edit) }
      : {}),
    ...(m.cross_file_dependency !== undefined
      ? { cross_file_dependency: Boolean(m.cross_file_dependency) }
      : {}),
    ...(m.requires_coordinator !== undefined
      ? { requires_coordinator: Boolean(m.requires_coordinator) }
      : {}),
  }));
}

/**
 * NTG 2.0 Thin Authoritative LedgerKernel (with 1.x AuthoritativeLedger alias).
 * Only LedgerKernel mutates `.ntg/ledger.json` via internal host-process Node FS APIs.
 */
export class LedgerKernel {
  execution_policy = null;
  accepted_results = {};
  accepted_files = {};
  final_gate = null;
  repair_queue = [];
  repair_attempted = [];
  repairs_used = 0;
  pending_review = null;
  direct_sessions = [];

  get integrated() {
    return this.execution_policy === EXECUTION_POLICY && this.milestones.length > 1;
  }

  constructor(initialPlan = null, { lightweightEscalation = false } = {}) {
    this.goal = "";
    this.constraints = [];
    this.plan_version = "v1";
    this.milestones = [];
    this.current_milestone = null;
    this.completed_milestones = [];
    this.evidence = {};
    this.verification = {};
    this.blockers = [];
    this.next_action = "";
    this.decision_invariants = [];
    this.usage = {};
    this.track = null;
    this.assurance_badge = null;
    this.halo_reviews = {};
    this.recovery_attempts = {};
    this.max_recovery_retries = DEFAULT_MAX_RECOVERY_RETRIES;

    this._initialized = false;
    this._active_candidates = {};
    this._known_candidates_by_ref = {};
    this._verification_history = [];
    this._halo_review_history = [];

    if (initialPlan) {
      this.init(initialPlan);
      if (lightweightEscalation) this.execution_policy = LIGHTWEIGHT_ESCALATIONS;
    }
  }

  static acquireLock = acquireLedgerLock;
  static verifyIntegrity = verifyLedgerIntegrity;
  static recoverStaleLock = recoverStaleLock;

  get lightweightEscalation() {
    return this.execution_policy === LIGHTWEIGHT_ESCALATIONS;
  }

  init(initialPlan) {
    if (this._initialized) {
      throw new InvalidTransitionError(
        "Ledger is already initialized. Re-initialization is prohibited; use materialReplan to adopt plan revisions."
      );
    }
    validatePlan(initialPlan);
    this.execution_policy = EXECUTION_POLICY;
    // null: new ledger awaiting its first eligible begin. Absence on older
    // ledgers is deliberate: never discover a new transport on resume.
    this.agy_cli_available = null;

    this.goal = String(initialPlan.goal || "").trim();
    this.constraints = Array.isArray(initialPlan.constraints) ? [...initialPlan.constraints] : [];
    this.plan_version = initialPlan.plan_version !== undefined ? initialPlan.plan_version : "v1";
    this.milestones = normalizeMilestones(initialPlan.milestones, initialPlan);
    this.current_milestone = null;
    this.completed_milestones = [];
    this.evidence = initialPlan.evidence ? { ...initialPlan.evidence } : {};
    this.verification = {};
    this.blockers = [];
    this.decision_invariants = Array.isArray(initialPlan.decision_invariants)
      ? [...initialPlan.decision_invariants]
      : [];
    this.usage = {};
    this.track = initialPlan.track ? String(initialPlan.track).toUpperCase() : null;
    if (this.track === "L") {
      throw new InvariantViolationError(
        "Track L runs belong in LightweightLog (.ntg/lightweight-runs.jsonl), not Track S/M LedgerKernel"
      );
    }
    this.assurance_badge = this.track ? "ZEN_DURABLE" : null;
    this.halo_reviews = {};
    this.recovery_attempts = {};
    this.max_recovery_retries =
      Number.isInteger(initialPlan.max_recovery_retries) && initialPlan.max_recovery_retries > 0
        ? initialPlan.max_recovery_retries
        : DEFAULT_MAX_RECOVERY_RETRIES;

    this._active_candidates = {};
    this._known_candidates_by_ref = {};
    this._verification_history = [];
    this._halo_review_history = [];

    const firstMilestone = this.milestones.find((m) => !m.dependencies || m.dependencies.length === 0);
    this.next_action = firstMilestone
      ? `Ready to delegate initial milestone: ${firstMilestone.id}`
      : "Ready to delegate milestone";

    this._initialized = true;
    return this;
  }

  /**
   * Appends one milestone with the same validation as plan initialization.
   * Callers must not bypass validatePlan by mutating `milestones` directly.
   */
  appendMilestone(milestone) {
    if (!milestone || typeof milestone !== "object" || Array.isArray(milestone)) {
      throw new InvariantViolationError("Milestone entry must be an object");
    }
    if (isReservedMilestoneId(milestone.id)) {
      throw new InvariantViolationError(
        `Milestone id '${milestone.id}' is reserved and cannot be used as a ledger key`
      );
    }
    // R11-4: validate the raw entry with the same rules init uses, then
    // normalize. Normalizing first silently turned invalid verify/coverage/
    // dependencies into empty arrays and let a check-free milestone complete.
    validatePlan({
      goal: this.goal || "Ledger",
      milestones: [...this.milestones, milestone],
    });
    const normalized = normalizeMilestones([milestone], this)[0];
    this.milestones.push(normalized);
    return normalized;
  }

  nextMilestone() {
    const done = this.integrated ? Object.keys(this.accepted_results) : this.completed_milestones;
    return this.repair_queue[0] ?? this.milestones.find(m =>
      !done.includes(m.id) && (m.dependencies ?? []).every(id => done.includes(id)))?.id ?? null;
  }

  directSession(id = this.current_milestone) {
    return this.direct_sessions.findLast(session =>
      session.milestone_id === id && session.plan_version === this.plan_version);
  }

  // The direct invocation currently under review, if any. An unattended
  // candidate or an older ABANDONED/BEGUN session is not the active direct
  // invocation and must not be charged with its failure.
  activeDirectInvocation(id = this.current_milestone) {
    const session = this.directSession(id);
    const candidate = own(this._active_candidates, id);
    if (!session || session.status !== "SUBMITTED" || !candidate) return null;
    if (session.result_ref !== candidate.result_ref) return null;
    if (candidate.payload?.author !== "current_conversation") return null;
    return session;
  }

  haloInvocation(id, request, resultRef) {
    const milestone = this.milestones.find(m => m.id === id);
    if (!milestone || computeAcceptanceDigest(milestone.acceptance_criteria) !== request.acceptance_criteria_digest ||
        (request.acceptance_criteria.length &&
          computeAcceptanceDigest(request.acceptance_criteria) !== request.acceptance_criteria_digest)) return null;
    const candidates = own(this.evidence, id)?.candidates;
    const candidate = candidates?.findLast(candidate =>
      candidate.milestone_id === id && candidate.plan_version === request.plan_version &&
      (resultRef === undefined || candidate.result_ref === resultRef) &&
      (candidate.candidate_artifact_ref ?? candidate.result_ref) === request.candidate_id_or_run_id &&
      candidate.delivered_tree_digest === request.reviewed_diff_digest &&
      canonicalJson(candidate.verification_evidence) === canonicalJson(request.evidence_basis));
    if (!candidate) return null;
    // Reload reconstructs history and active records separately. Resolve once
    // at dispatch, then compare object identity, not the deterministic hash.
    const active = own(this._active_candidates, id);
    const current = candidate === candidates.at(-1) && active?.result_ref === candidate.result_ref;
    return {
      candidate, active: current ? active : null, session: current ? this.activeDirectInvocation(id) : null,
      result_ref: resultRef ?? candidate.result_ref, candidate_index: candidates.indexOf(candidate),
    };
  }

  isCurrentHaloInvocation(invocation) {
    const id = invocation.candidate.milestone_id;
    return Boolean(invocation.active && this.current_milestone === id &&
      invocation.active.result_ref === invocation.result_ref &&
      invocation.candidate.result_ref === invocation.result_ref &&
      own(this.evidence, id)?.candidates?.at(-1) === invocation.candidate &&
      own(this._active_candidates, id) === invocation.active && this.activeDirectInvocation(id) === invocation.session);
  }

  recordHaloFailure(invocation, status, evidence, childFailed) {
    const { candidate, result_ref: resultRef, candidate_index, session } = invocation;
    const id = candidate.milestone_id;
    const history = own(this.evidence, id);
    if (history?.candidates?.[candidate_index] !== candidate || candidate.result_ref !== resultRef) {
      throw new InvalidTransitionError("Unknown Halo invocation");
    }
    const failure = { ...evidence, result_ref: resultRef, child_failed: childFailed, candidate_index,
      ...(session ? { direct_session_index: this.direct_sessions.indexOf(session) } : {}) };
    if (!this.isCurrentHaloInvocation(invocation)) {
      // A late reply belongs in history but cannot end a different invocation.
      (history.failure_evidence ??= []).push({
        status, evidence: redactTelemetryValue(failure), escalation_needs: null, timestamp: new Date().toISOString(),
      });
      return;
    }
    this.recordBlockedOrFailure({ milestoneId: id, status, evidence: failure, invocation });
    if (session && childFailed) this.releaseFailedHalo(id, { resultRef, session });
  }

  #directContract(id) {
    return canonicalJson({
      goal: this.goal, constraints: this.constraints, decision_invariants: this.decision_invariants,
      milestone: this.milestones.find(m => m.id === id),
    });
  }

  beginDirect(id, baseline, requireHalo, cwd) {
    if (this.execution_policy !== EXECUTION_POLICY || this.pending_review || id !== this.nextMilestone()) {
      throw new InvalidTransitionError("Direct work requires the next milestone of a new durable ledger");
    }
    const previous = this.directSession(id);
    if (previous && previous.contract !== this.#directContract(id)) {
      throw new InvalidTransitionError("Direct contract changed; restore the files or approve a revised plan");
    }
    const contract = this.delegate(id, { cwd });
    this.direct_sessions.push({
      author: "current_conversation", milestone_id: id, plan_version: this.plan_version,
      status: "BEGUN", started_at: new Date().toISOString(),
      halo_required: Boolean(requireHalo || previous?.halo_required ||
        this.milestones.find(m => m.id === id).high_risk),
      contract: this.#directContract(id), baseline: previous ? previous.baseline : baseline,
    });
    this.next_action = `Awaiting direct submission for '${id}'`;
    return contract;
  }

  prepareDirectSubmission(id, raiseRisk) {
    const session = this.directSession(id);
    if (this.execution_policy !== EXECUTION_POLICY || id !== this.current_milestone ||
        session?.status !== "BEGUN" || session.contract !== this.#directContract(id) ||
        !session.baseline?.scope?.files || !session.baseline?.tests?.files ||
        typeof session.halo_required !== "boolean") {
      throw new InvalidTransitionError("No matching direct begin under this plan and milestone");
    }
    if (raiseRisk) session.halo_required = true;
    return session;
  }

  directHaloPolicy(id, candidate) {
    const session = this.directSession(id);
    if (!session || session.status !== "SUBMITTED" || session.result_ref !== candidate?.result_ref) {
      if (candidate?.payload?.author === "current_conversation") {
        throw new InvalidTransitionError("Missing author and risk binding for direct candidate");
      }
      return null;
    }
    if (candidate.is_stale || session.contract !== this.#directContract(id) || session.author !== candidate.payload.author ||
        typeof session.halo_required !== "boolean" || session.halo_required !== candidate.payload.halo_required) {
      throw new StaleVerdictError("Direct submission policy changed");
    }
    return session.halo_required;
  }

  pendingDirectHalo(reviewId, cwd) {
    const id = this.current_milestone;
    const session = this.directSession(id);
    const ticket = session?.halo_ticket;
    const candidate = own(this._active_candidates, id);
    if (this.execution_policy !== EXECUTION_POLICY || !ticket || ticket.used ||
        ticket.id !== reviewId || ticket.milestone_id !== id || ticket.call?.TypeName !== "strix-halo" ||
        ticket.result_ref !== session.result_ref || !candidate || !this.directHaloPolicy(id, candidate)) {
      throw new InvalidTransitionError("Missing, mismatched or already consumed Halo review ID");
    }
    if (canonicalJson(ticket.request.evidence_basis) !== canonicalJson(candidate.verification_evidence)) {
      throw new StaleVerdictError("Halo review evidence_basis changed after request (STALE)");
    }
    verifyCandidateIntegrity(candidate, ticket.result_ref, {
      expectedMilestone: id, expectedPlanVersion: this.plan_version,
    });
    const contract = this.buildMilestoneHandoffPacket(id);
    const treeDigest = computeDeliveredTreeDigest(contract.bounded_scope, { cwd });
    if (treeDigest !== candidate.delivered_tree_digest || treeDigest !== ticket.request.reviewed_diff_digest ||
        ticket.request.plan_version !== this.plan_version) {
      throw new StaleVerdictError("Files or plan changed after Halo request");
    }
    const invocation = this.haloInvocation(id, ticket.request, ticket.result_ref);
    if (!invocation || invocation.session !== session || !this.isCurrentHaloInvocation(invocation)) {
      throw new StaleVerdictError("Halo ticket no longer identifies the active direct invocation");
    }
    return { session, ticket, candidate, contract, treeDigest, invocation };
  }

  startRepair(id) {
    const firstInRound = this.repair_attempted.length === 0;
    if (this.repair_queue[0] !== id || this.current_milestone !== id ||
        this.repair_attempted.includes(id) || (firstInRound && this.repairs_used >= MAX_REPAIR_ATTEMPTS)) {
      throw new InvalidTransitionError("Unexpected or exhausted automatic repair");
    }
    const rejection = this.integrated ? this.final_gate : own(this.verification, id);
    if (rejection?.verdict !== "NO-GO" || rejection.plan_version !== this.plan_version) {
      throw new InvalidTransitionError("Repair requires current rejection");
    }
    // Reserve the target before dispatch. Only a fresh rejection opens another round.
    if (firstInRound) this.repairs_used++;
    this.repair_attempted.push(id);
    return {
      attempt: this.repairs_used,
      repair_needs: rejection.repair_needs,
      findings: rejection.findings ?? rejection.details?.findings ?? [],
      verification_evidence: rejection.verification_evidence,
      prior_result_ref: rejection.result_ref,
    };
  }

  #requireHalo(id, candidate) {
    const halo = this.isHaloReviewFresh(id, {
      result_ref: candidate.result_ref,
      delivered_tree_digest: candidate.delivered_tree_digest,
      candidate_id_or_run_id: candidate.candidate_artifact_ref ?? candidate.result_ref,
      reviewed_diff_digest: candidate.delivered_tree_digest,
      evidence_basis: candidate.verification_evidence,
    });
    if (!halo.fresh || halo.review.caller !== "steamroller" ||
        halo.review.milestone_id !== id || candidate.is_stale) {
      throw new StaleVerdictError(`Missing fresh Halo ACCEPT for '${id}'`);
    }
  }

  stageSingleReview(requireHalo) {
    const id = this.current_milestone;
    const candidate = own(this._active_candidates, id);
    if (this.integrated || !candidate) throw new InvalidTransitionError("Missing single candidate");
    const direct = this.directHaloPolicy(id, candidate);
    requireHalo = requireHalo || direct === true;
    if (requireHalo) this.#requireHalo(id, candidate);
    if (direct !== null) this.directSession(id).halo_status = requireHalo ? "ACCEPTED" : "OMITTED";
    this.pending_review = { milestone_id: id, result_ref: candidate.result_ref, requireHalo };
  }

  // A queue entry authorizes future edits, not pre-dispatch drift. A prior
  // delivery in this rejection round is the only newer baseline for a retry.
  #repairBaseline(id) {
    if (!this.integrated || this.repair_queue[0] !== id) return null;
    const candidate = own(this.evidence, id)?.candidates?.at(-1);
    const delivery = candidate?.repair_delivery;
    if (delivery && delivery.round === this._verification_history.length) {
      verifyCandidateIntegrity(candidate, candidate.result_ref, {
        expectedMilestone: id, expectedPlanVersion: this.plan_version,
        expectedTreeDigest: snapshotDigest(delivery),
      });
      return delivery.files;
    }
    const scope = this.milestones.find(m => m.id === id).bounded_scope;
    return Object.fromEntries(Object.entries(this.accepted_files).filter(([path]) => isPathInScope(path, scope)));
  }

  repairChanges(id, snapshot) {
    const files = this.#repairBaseline(id);
    if (!files) return [];
    const { changed, added } = scopeChanges({ files }, snapshot);
    return [...changed, ...added];
  }

  // A Halo receipt certifies the historical candidate, not the final product.
  // Later milestones can legitimately edit overlapping files within their own scope.
  #checkAccepted(cwd, editing = null, baseline = this.accepted_files) {
    const scope = [];
    const candidates = [];
    for (const m of this.milestones) {
      if (!Object.hasOwn(this.accepted_results, m.id)) {
        if (this.repair_queue.includes(m.id)) scope.push(...m.bounded_scope);
        continue;
      }
      const ref = this.accepted_results[m.id];
      const candidate = own(this.evidence, m.id)?.candidates?.at(-1);
      const expected = { expectedMilestone: m.id, expectedPlanVersion: this.plan_version };
      verifyCandidateIntegrity(candidate, ref, expected);
      verifyCandidateIntegrity(own(this.evidence, ref), ref, expected);
      if (this.directHaloPolicy(m.id, candidate) !== false) this.#requireHalo(m.id, candidate);
      scope.push(...m.bounded_scope);
      candidates.push(candidate);
    }
    const current = cwd ? snapshotScope(scope, { cwd }) : null;
    // An accepted deletion must not hide a path that has since become
    // unreadable: an incomplete current fingerprint is not proof that the
    // accepted tree is unchanged. Refuse it here so final-gate validation
    // and global completion (including after reload) fail like the
    // standalone delivered-tree digest does.
    if (current?.unreadable?.length) {
      throw new StaleVerdictError(
        `Cannot fingerprint unreadable in-scope file(s): ${current.unreadable.join(", ")}`
      );
    }
    const live = current ? current.files : null;
    if (live) {
      for (const path of new Set([...Object.keys(live), ...Object.keys(baseline)])) {
        const liveDigest = hasOwn(live, path) ? live[path] : undefined;
        const acceptedDigest = hasOwn(baseline, path) ? baseline[path] : undefined;
        if (liveDigest !== acceptedDigest && !(editing && isPathInScope(path, editing))) {
          throw new StaleVerdictError(`Accepted file '${path}' changed outside the active scope; restore the files or approve a revised plan`);
        }
      }
    }
    return { candidates, live };
  }

  checkRepairSiblings(id, cwd) {
    // Only the integrated NO-GO queue has a complete snapshot of all plan
    // scopes, including the other queued repairs and any intervening stages.
    if (!this.integrated || this.repair_queue[0] !== id ||
        !this.milestones.every(m => this.repair_queue.includes(m.id) ||
          Object.hasOwn(this.accepted_results, m.id))) return false;
    this.#checkAccepted(cwd, this.milestones.find(m => m.id === id).bounded_scope);
    return true;
  }

  acceptMilestone({ cwd = process.cwd() } = {}) {
    const id = this.current_milestone;
    const candidate = own(this._active_candidates, id);
    if (!this.integrated || !candidate || id !== this.nextMilestone()) {
      throw new InvalidTransitionError("Expected the next active milestone candidate");
    }
    const scope = this.milestones.find(m => m.id === id).bounded_scope;
    if (candidate.delivered_tree_digest !== computeDeliveredTreeDigest(scope, { cwd })) {
      throw new StaleVerdictError("Candidate changed during Halo review");
    }
    setOwn(this.accepted_results, id, candidate.result_ref);
    try {
      this.accepted_files = this.#checkAccepted(cwd, scope).live;
    } catch (err) {
      delete this.accepted_results[id];
      throw err;
    }
    const direct = this.directHaloPolicy(id, candidate);
    if (direct !== null) this.directSession(id).halo_status = direct ? "ACCEPTED" : "OMITTED";
    delete this._active_candidates[id];
    this.current_milestone = null;
    if (this.repair_queue[0] === id) {
      this.repair_queue.shift();
      if (!this.repair_queue.length) {
        this.repair_attempted = [];
        this.final_gate = null;
      }
    }
    this.next_action = this.nextMilestone()
      ? `Staged '${id}'; ready for '${this.nextMilestone()}'`
      : "All milestones staged; awaiting integrated Zen review";
  }

  finalGateRequest(cwd = process.cwd()) {
    if (!this.integrated || this.current_milestone !== null || this.nextMilestone() ||
        this.blockers.length || this.repair_queue.length) {
      throw new InvalidTransitionError("Integrated review requires all milestones staged and no blockers");
    }
    const { candidates } = this.#checkAccepted(cwd);
    if (candidates.length !== this.milestones.length) {
      throw new InvalidTransitionError("Missing milestone acceptance");
    }
    const contract = {
      goal: this.goal, constraints: this.constraints, decision_invariants: this.decision_invariants,
      milestones: this.milestones,
      bounded_scope: [...new Set(this.milestones.flatMap(m => m.bounded_scope))],
      acceptance_criteria: this.milestones.flatMap(m =>
        m.acceptance_criteria.map(criterion => `[${m.id}] ${criterion}`)),
    };
    const binding = {
      milestone_id: "@final", plan_version: this.plan_version, contract,
      accepted_results: this.accepted_results,
      ...(candidates.some(candidate => candidate.payload.author === "current_conversation") ? {
        milestone_reviews: candidates.map(candidate => ({
          milestone_id: candidate.milestone_id,
          author: candidate.payload.author ?? candidate.payload.worker_role,
          halo_status: this.directHaloPolicy(candidate.milestone_id, candidate) === false ? "OMITTED" : "ACCEPTED",
        })),
      } : {}),
      delivered_tree_digest: `sha256:${createHash("sha256").update(canonicalJson(this.accepted_files)).digest("hex")}`,
    };
    return deepFreeze(deepClone({
      ...binding, result_ref: generateResultRef(binding), candidates, halo_reviews: this.halo_reviews,
    }));
  }

  recordFinalGate(verdict, cwd) {
    if (this.final_gate) throw new InvalidTransitionError("Final gate already decided");
    const request = this.finalGateRequest(cwd);
    verdict = this.#validateFinalGate(verdict, request);
    const rejected = verdict.verdict === "NO-GO";
    const targets = rejected ? verdict.repair_milestones ??
      verdict.findings?.map(f => f?.milestone_id).filter(Boolean) ?? [] : [];
    if (!Array.isArray(targets) || targets.some(id => !Object.hasOwn(this.accepted_results, id))) {
      throw new InvalidTransitionError("Invalid final gate repair targets");
    }
    this.final_gate = deepFreeze(deepClone({
      ...verdict, delivered_tree_digest: request.delivered_tree_digest,
      accepted_results: this.accepted_results, timestamp: new Date().toISOString(), is_stale: false,
    }));
    this._verification_history.push(this.final_gate);
    if (rejected) {
      // Keep repair order topological even for numeric IDs or reversed findings.
      const pending = new Set(targets);
      while (pending.size) {
        const next = this.milestones.find(m =>
          pending.has(m.id) && m.dependencies.every(id => !pending.has(id)));
        this.repair_queue.push(next.id);
        pending.delete(next.id);
      }
      for (const id of this.repair_queue) {
        delete this.accepted_results[id];
        if (hasOwn(this.halo_reviews, id)) {
          setOwn(this.halo_reviews, id, { ...this.halo_reviews[id], is_stale: true });
        }
      }
      this.next_action = "Integrated Zen NO-GO: repair or replan required";
    } else {
      this.completed_milestones = this.milestones.map(m => m.id);
      this.next_action = "Integrated Zen GO; ready to declare global completion";
    }
    return this.final_gate;
  }

  #validateFinalGate(verdict, request) {
    verdict = zenReceipt(verdict, InvalidTransitionError, StaleVerdictError, {
      ...zenIdentity(request.milestone_id, request.contract.acceptance_criteria, request),
      milestone_id: request.milestone_id,
      accepted_results: request.accepted_results, accepted_files: this.accepted_files,
    });
    validateZenVerdictPacket(verdict, {
      expectedMilestone: request.milestone_id, expectedPlanVersion: request.plan_version,
      expectedResultRef: request.result_ref, expectedCriteria: request.contract.acceptance_criteria,
      candidateTreeDigest: request.delivered_tree_digest,
    });
    return verdict;
  }

  delegate(milestoneId, { cwd = process.cwd() } = {}) {
    if (!milestoneId || typeof milestoneId !== "string") {
      throw new InvalidTransitionError("milestoneId must be a non-empty string");
    }
    if (this.current_milestone !== null) {
      throw new InvalidTransitionError(
        `Cannot delegate: milestone '${this.current_milestone}' is already active`
      );
    }
    const milestone = this.milestones.find((m) => m.id === milestoneId);
    if (!milestone) {
      throw new InvalidTransitionError(`Milestone '${milestoneId}' not found in current plan`);
    }
    if (this.completed_milestones.includes(milestoneId)) {
      throw new InvalidTransitionError(`Milestone '${milestoneId}' is already completed`);
    }
    if (this.integrated) {
      if (this.nextMilestone() !== milestoneId) {
        throw new InvalidTransitionError(`Milestone '${milestoneId}' is out of order`);
      }
      const repair = this.#repairBaseline(milestoneId);
      // No editing exemption at dispatch. Replace just this target's part of
      // the accepted snapshot, including deletions, with its last delivery.
      const baseline = repair ? {
        ...Object.fromEntries(Object.entries(this.accepted_files)
          .filter(([path]) => !isPathInScope(path, milestone.bounded_scope))),
        ...repair,
      } : this.accepted_files;
      this.#checkAccepted(cwd, null, baseline);
    }
    const dependencies = milestone.dependencies || [];
    const unmet = dependencies.filter((dep) => this.integrated
      ? !Object.hasOwn(this.accepted_results, dep) : !this.completed_milestones.includes(dep));
    if (unmet.length > 0) {
      throw new InvalidTransitionError(
        `Cannot delegate milestone '${milestoneId}': unmet dependencies [${unmet.join(", ")}]`
      );
    }

    this.current_milestone = milestoneId;
    this.next_action = `Executing milestone '${milestoneId}'${this.execution_policy ? "" : " via Bulldozer"}`;
    return this.buildMilestoneHandoffPacket(milestoneId);
  }

  buildMilestoneHandoffPacket(milestoneId) {
    const milestone = this.milestones.find((m) => m.id === milestoneId);
    if (!milestone) {
      throw new InvalidTransitionError(`Milestone '${milestoneId}' not found in current plan`);
    }
    return {
      milestone_id: milestone.id,
      plan_version: this.plan_version,
      objective: milestone.objective,
      bounded_scope: [...milestone.bounded_scope],
      non_goals: [...milestone.non_goals],
      acceptance_criteria: [...milestone.acceptance_criteria],
      coverage: deepClone(milestone.coverage ?? []),
      verify: [...(milestone.verify ?? [])],
      constraints: [...this.constraints],
      relevant_evidence: this.getRelevantEvidence(milestoneId),
      decision_invariants: this.getRelevantDecisionInvariants(milestoneId),
    };
  }

  getRelevantEvidence(milestoneId) {
    const targets = [];
    if (hasOwn(this.evidence, milestoneId)) {
      targets.push({ mId: milestoneId, entry: this.evidence[milestoneId] });
    }
    const milestone = this.milestones.find((m) => m.id === milestoneId);
    if (milestone && milestone.dependencies) {
      for (const dep of milestone.dependencies) {
        if (hasOwn(this.evidence, dep) && !targets.some((t) => t.mId === dep)) {
          targets.push({ mId: dep, entry: this.evidence[dep] });
        }
      }
    }

    const MAX_RELEVANT_FAILURES = 5;

    return targets.map(({ mId, entry }) => {
      if (!entry || typeof entry !== "object") {
        return deepClone(entry);
      }

      const projected = { ...entry };
      projected.full_evidence_ref = `evidence.${mId}`;
      projected.full_record_ref = `evidence.${mId}`;
      projected.ledger_ref = `evidence.${mId}`;

      if (Array.isArray(entry.failure_evidence)) {
        projected.failure_evidence = entry.failure_evidence.slice(-MAX_RELEVANT_FAILURES);
      }

      const repairNeeds = own(this.verification, mId)?.repair_needs ?? entry.repair_needs;
      if (repairNeeds !== undefined && repairNeeds !== null) {
        projected.repair_needs = repairNeeds;
      }

      const latestCandidate =
        entry.active_candidate ||
        (Array.isArray(entry.candidates) && entry.candidates.length > 0
          ? entry.candidates[entry.candidates.length - 1]
          : null);

      const resultRef = latestCandidate?.result_ref || entry.result_ref;
      if (resultRef) {
        projected.result_ref = resultRef;
      }

      const candidateArtifactRef =
        latestCandidate?.candidate_artifact_ref !== undefined
          ? latestCandidate.candidate_artifact_ref
          : latestCandidate?.artifact_ref !== undefined
          ? latestCandidate.artifact_ref
          : entry.candidate_artifact_ref !== undefined
          ? entry.candidate_artifact_ref
          : entry.artifact_ref;
      if (candidateArtifactRef !== undefined) {
        projected.candidate_artifact_ref = candidateArtifactRef;
      }

      const artifactHashes = new Set();
      const addArtifact = (ref) => {
        if (typeof ref === "string" && ref.trim()) {
          artifactHashes.add(ref.trim());
        }
      };

      if (Array.isArray(entry.artifact_hashes)) {
        for (const h of entry.artifact_hashes) addArtifact(h);
      }
      addArtifact(projected.candidate_artifact_ref);
      addArtifact(entry.candidate_artifact_ref);
      addArtifact(entry.artifact_ref);

      if (Array.isArray(entry.candidates)) {
        for (const c of entry.candidates) {
          if (!c || typeof c !== "object") continue;
          addArtifact(c.candidate_artifact_ref);
          addArtifact(c.artifact_ref);
          addArtifact(c.payload?.candidate_artifact_ref);
          addArtifact(c.payload?.artifact_ref);
        }
      }

      if (entry.active_candidate && typeof entry.active_candidate === "object") {
        addArtifact(entry.active_candidate.candidate_artifact_ref);
        addArtifact(entry.active_candidate.artifact_ref);
        addArtifact(entry.active_candidate.payload?.candidate_artifact_ref);
        addArtifact(entry.active_candidate.payload?.artifact_ref);
      }

      if (artifactHashes.size > 0 || latestCandidate || entry.candidates) {
        projected.artifact_hashes = Array.from(artifactHashes);
      }

      if (Array.isArray(entry.candidates)) {
        projected.candidates = entry.candidates.map((c) => {
          if (!c || typeof c !== "object") return c;
          const isLatest =
            latestCandidate &&
            (c === latestCandidate || (c.result_ref && c.result_ref === latestCandidate.result_ref));

          if (!isLatest) {
            const compacted = {
              milestone_id: c.milestone_id,
              plan_version: c.plan_version,
              status: c.status,
              timestamp: c.timestamp,
              result_ref: c.result_ref,
              candidate_artifact_ref:
                c.candidate_artifact_ref !== undefined
                  ? c.candidate_artifact_ref
                  : c.artifact_ref !== undefined
                  ? c.artifact_ref
                  : null,
              full_record_ref: `evidence.${c.result_ref}`,
            };
            if (c.artifact_ref !== undefined) {
              compacted.artifact_ref = c.artifact_ref;
            }
            return compacted;
          }

          const { payload, ...compacted } = c;
          return compacted;
        });
      }

      if (entry.active_candidate && typeof entry.active_candidate === "object") {
        const { payload, ...compacted } = entry.active_candidate;
        projected.active_candidate = compacted;
      }

      if (projected.payload !== undefined) {
        delete projected.payload;
      }

      const targetMilestone = this.milestones.find((m) => m.id === mId);
      const criteria = Array.isArray(targetMilestone?.acceptance_criteria)
        ? targetMilestone.acceptance_criteria
        : [];

      const getCriterionKey = (item) => {
        if (item === null || item === undefined) return null;

        let raw = item;
        if (typeof item === "object") {
          raw =
            item.criterion ??
            item.criterion_id ??
            item.acceptance_criterion ??
            item.id ??
            item.criterion_index ??
            item.index;
          if (raw === undefined || raw === null) {
            return JSON.stringify(item);
          }
        }

        if (typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw.trim()))) {
          const idx = typeof raw === "number" ? raw : parseInt(raw.trim(), 10);
          if (idx >= 0 && idx < criteria.length) {
            return String(criteria[idx]).trim();
          }
          if (idx >= 1 && idx <= criteria.length) {
            return String(criteria[idx - 1]).trim();
          }
          return String(raw).trim();
        }

        if (typeof raw !== "string") {
          return String(raw);
        }

        const trimmed = raw.trim();
        const colonMatch = trimmed.match(/^CRITERION:\s*([^:\n]+)/i);
        if (colonMatch) {
          const rawPrefix = colonMatch[1].trim();
          for (const crit of criteria) {
            if (typeof crit === "string" && crit.trim() === rawPrefix) {
              return crit.trim();
            }
          }
          return rawPrefix;
        }

        for (const crit of criteria) {
          if (typeof crit === "string" && crit.trim() === trimmed) {
            return crit.trim();
          }
        }

        for (const crit of criteria) {
          if (typeof crit === "string") {
            const critTrimmed = crit.trim();
            if (trimmed.startsWith(critTrimmed + ":")) {
              return critTrimmed;
            }
          }
        }

        return trimmed;
      };

      const candidates = [];
      if (Array.isArray(entry.candidates)) {
        for (const cand of entry.candidates) {
          if (cand) candidates.push(cand);
        }
      }
      if (
        entry.active_candidate &&
        typeof entry.active_candidate === "object" &&
        !candidates.some(
          (c) =>
            c === entry.active_candidate ||
            (c.result_ref && c.result_ref === entry.active_candidate.result_ref)
        )
      ) {
        candidates.push(entry.active_candidate);
      }

      const verRecords = [];
      if (Array.isArray(this._verification_history)) {
        for (const v of this._verification_history) {
          if (v && (v.milestone_id === mId || v.milestoneId === mId)) {
            verRecords.push(v);
          }
        }
      }
      const latestVer = this.verification?.[mId];
      if (latestVer && !verRecords.includes(latestVer)) {
        verRecords.push(latestVer);
      }

      const rawEvidenceItems = [];
      if (entry.verification_evidence) {
        const ev = entry.verification_evidence;
        if (Array.isArray(ev)) rawEvidenceItems.push(...ev);
        else rawEvidenceItems.push(ev);
      }

      const attachedVerRecords = new Set();
      for (const cand of candidates) {
        const ev = cand.verification_evidence ?? cand.payload?.verification_evidence;
        if (ev) {
          if (Array.isArray(ev)) rawEvidenceItems.push(...ev);
          else rawEvidenceItems.push(ev);
        }

        for (const v of verRecords) {
          if (v && v.result_ref && cand.result_ref && v.result_ref === cand.result_ref) {
            attachedVerRecords.add(v);
            const vEv = v.verification_evidence;
            if (vEv) {
              if (Array.isArray(vEv)) rawEvidenceItems.push(...vEv);
              else rawEvidenceItems.push(vEv);
            }
          }
        }
      }

      for (const v of verRecords) {
        if (!attachedVerRecords.has(v)) {
          const vEv = v.verification_evidence;
          if (vEv) {
            if (Array.isArray(vEv)) rawEvidenceItems.push(...vEv);
            else rawEvidenceItems.push(vEv);
          }
        }
      }

      const evidenceByCriterion = new Map();
      for (const item of rawEvidenceItems) {
        if (item === undefined || item === null) continue;
        const key = getCriterionKey(item);
        if (key !== null) {
          evidenceByCriterion.set(key, item);
        }
      }

      if (
        rawEvidenceItems.length > 0 ||
        entry.verification_evidence !== undefined ||
        entry.active_candidate ||
        (Array.isArray(entry.candidates) && entry.candidates.length > 0)
      ) {
        projected.verification_evidence = Array.from(evidenceByCriterion.values());
      }

      return deepClone(projected);
    });
  }

  getRelevantDecisionInvariants(milestoneId) {
    if (!Array.isArray(this.decision_invariants)) return [];
    return this.decision_invariants.filter((di) => {
      if (!di.affects_milestones || !Array.isArray(di.affects_milestones)) return true;
      return di.affects_milestones.includes(milestoneId);
    });
  }

  receiveCandidate(candidatePacket, opts = {}) {
    if (!candidatePacket || typeof candidatePacket !== "object" || Array.isArray(candidatePacket)) {
      throw new InvalidTransitionError("Candidate packet must be an object");
    }
    // Callers prepare feedback before review. Never rewrite a packet here:
    // supplied references and receipts may already bind its original bytes.
    if (confidential(candidatePacket, opts)) {
      throw new InvalidTransitionError("Confidential candidate requires fresh evidence");
    }

    if (this.current_milestone === null) {
      throw new InvalidTransitionError("No active milestone to receive candidate for");
    }

    validateCandidateSemantics(candidatePacket, {
      expectedMilestone: this.current_milestone,
      expectedPlanVersion: this.plan_version,
      milestoneLabel: "active",
      planVersionLabel: "current",
      errorClass: InvalidTransitionError,
    });

    const clonedPacket = deepClone(normalizeCandidateArtifactRef(candidatePacket));
    const direct = this.directSession();
    if (direct?.status === "BEGUN") {
      if (!opts.direct || !opts.cwd) throw new InvalidTransitionError("Direct work requires submit");
      this.prepareDirectSubmission(this.current_milestone, false);
      clonedPacket.author = direct.author;
      clonedPacket.halo_required = direct.halo_required;
    } else if (opts.direct || candidatePacket.author === "current_conversation") {
      throw new InvalidTransitionError("Direct author requires a matching begin");
    }
    const effectiveArtifactRef = clonedPacket.candidate_artifact_ref;

    // #201 A3: code-computed delivered_tree_digest binding
    let computedTreeDigest = opts.deliveredTreeDigest ?? clonedPacket.delivered_tree_digest;
    const repair = this.integrated && this.repair_queue[0] === this.current_milestone;
    if (repair && !opts.cwd) throw new InvalidTransitionError("Repair delivery requires a workspace");
    let repairDelivery;
    if (opts.cwd) {
      const milestone = this.milestones.find((m) => m.id === this.current_milestone);
      const snapshot = snapshotScope(milestone.bounded_scope, { cwd: opts.cwd });
      const scopeDigest = snapshotDigest(snapshot);
      if (repair) {
        const reported = new Set([clonedPacket.changes_made].flat().map(entry => {
          const path = typeof entry === "string" ? entry : entry?.file ?? entry?.path ?? entry?.filename;
          return typeof path === "string" ? path.replace(/^\.\//, "") : null;
        }));
        const missing = this.repairChanges(milestone.id, snapshot).filter(path => !reported.has(path));
        if (missing.length) {
          throw new InvalidTransitionError(`Unreported repair change(s) missing from changes_made: ${missing.join(", ")}`);
        }
        repairDelivery = { round: this._verification_history.length, files: snapshot.files };
      }
      if (
        opts.deliveredTreeDigest !== undefined &&
        opts.deliveredTreeDigest !== null &&
        opts.deliveredTreeDigest !== scopeDigest
      ) {
        throw new InvalidTransitionError(
          `Supplied deliveredTreeDigest '${opts.deliveredTreeDigest}' does not match code-computed digest '${scopeDigest}'`
        );
      }
      if (
        clonedPacket.delivered_tree_digest !== undefined &&
        clonedPacket.delivered_tree_digest !== scopeDigest
      ) {
        throw new InvalidTransitionError(
          `Candidate delivered_tree_digest '${clonedPacket.delivered_tree_digest}' does not match code-computed digest '${scopeDigest}'`
        );
      }
      computedTreeDigest = scopeDigest;
    }
    if (computedTreeDigest !== undefined && computedTreeDigest !== null) {
      clonedPacket.delivered_tree_digest = computedTreeDigest;
    }

    const computedRef = generateResultRef(clonedPacket);

    const suppliedRef = candidatePacket.result_ref || candidatePacket.resultRef;
    if (suppliedRef && suppliedRef !== computedRef) {
      throw new RefRebindingError(
        `Supplied result_ref '${suppliedRef}' does not match computed deterministic hash '${computedRef}'`
      );
    }

    delete clonedPacket.resultRef;
    clonedPacket.result_ref = computedRef;

    const canonicalPayload = canonicalJson(clonedPacket);
    if (hasOwn(this._known_candidates_by_ref, computedRef)) {
      const existing = this._known_candidates_by_ref[computedRef];
      if (existing.canonicalPayload !== canonicalPayload) {
        throw new RefRebindingError(
          `Ref rebinding error: result_ref '${computedRef}' already registered to different candidate content`
        );
      }
    }

    const payload = deepFreeze(deepClone(clonedPacket));

    const candidateRecord = deepFreeze({
      ...(repairDelivery ? { repair_delivery: repairDelivery } : {}),
      milestone_id: this.current_milestone,
      plan_version: this.plan_version,
      result_ref: computedRef,
      candidate_artifact_ref: effectiveArtifactRef !== undefined ? effectiveArtifactRef : null,
      status: "DONE",
      changes_made: Array.isArray(clonedPacket.changes_made)
        ? deepClone(clonedPacket.changes_made)
        : [clonedPacket.changes_made],
      verification_evidence: Array.isArray(clonedPacket.verification_evidence)
        ? deepClone(clonedPacket.verification_evidence)
        : [clonedPacket.verification_evidence],
      unresolved_unknowns: Array.isArray(clonedPacket.unresolved_unknowns)
        ? deepClone(clonedPacket.unresolved_unknowns)
        : [clonedPacket.unresolved_unknowns],
      scope_deviations: Array.isArray(clonedPacket.scope_deviations)
        ? deepClone(clonedPacket.scope_deviations)
        : [clonedPacket.scope_deviations],
      ...(computedTreeDigest !== undefined && computedTreeDigest !== null
        ? { delivered_tree_digest: computedTreeDigest }
        : {}),
      ...(Array.isArray(clonedPacket.coverage_table)
        ? { coverage_table: deepClone(clonedPacket.coverage_table) }
        : {}),
      timestamp: new Date().toISOString(),
      payload,
    });

    if (!hasOwn(this.evidence, this.current_milestone)) {
      setOwn(this.evidence, this.current_milestone, { candidates: [] });
    } else if (Array.isArray(this.evidence[this.current_milestone])) {
      setOwn(this.evidence, this.current_milestone, {
        records: this.evidence[this.current_milestone],
        candidates: [],
      });
    }

    this.evidence[this.current_milestone].active_candidate = candidateRecord;
    this.evidence[this.current_milestone].candidates =
      this.evidence[this.current_milestone].candidates || [];
    this.evidence[this.current_milestone].candidates.push(candidateRecord);

    setOwn(this.evidence, computedRef, candidateRecord);
    setOwn(this._active_candidates, this.current_milestone, candidateRecord);
    if (opts.direct) {
      direct.status = "SUBMITTED";
      direct.result_ref = computedRef;
      direct.submitted_at = candidateRecord.timestamp;
    }
    setOwn(this._known_candidates_by_ref, computedRef, {
      record: candidateRecord,
      canonicalPayload,
    });

    this.next_action = opts.direct ? `Checking direct submission for '${this.current_milestone}'`
      : this.integrated ? `Awaiting Halo review for '${this.current_milestone}'`
      : `Awaiting Zen review for milestone '${this.current_milestone}' (result_ref: ${computedRef})`;

    return {
      result_ref: computedRef,
      candidate_record: candidateRecord,
    };
  }

  recordBlockedOrFailure(opts = {}) {
    const milestoneId = opts.milestoneId || opts.milestone_id;
    const status = opts.status || "BLOCKED";
    const blockers = opts.blockers;
    const escalationNeeds = opts.escalationNeeds || opts.escalation_needs || null;
    const evidence = opts.evidence;

    if (opts.invocation && !this.isCurrentHaloInvocation(opts.invocation)) {
      throw new StaleVerdictError("Stale Halo failure for a replaced invocation");
    }

    if (this.current_milestone === null) {
      throw new InvalidTransitionError("No active milestone to record blocked or failure for");
    }

    if (milestoneId && milestoneId !== this.current_milestone) {
      throw new InvalidTransitionError(
        `milestoneId '${milestoneId}' does not match active milestone '${this.current_milestone}'`
      );
    }

    const activeMilestone = this.current_milestone;

    if (blockers) {
      const list = Array.isArray(blockers) ? blockers : [blockers];
      for (const b of list) {
        let blockerObj;
        if (typeof b === "string") {
          blockerObj = {
            id: `blocker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            description: b,
            affects_milestone: activeMilestone,
            escalation_path: redactTelemetryValue(escalationNeeds),
            created_at: new Date().toISOString(),
          };
        } else if (typeof b === "object" && b !== null) {
          blockerObj = {
            id: `blocker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            description: b.description || b.message || "Unspecified blocker",
            affects_milestone: activeMilestone,
            escalation_path: redactTelemetryValue(escalationNeeds),
            created_at: new Date().toISOString(),
          };
        }
        if (blockerObj) {
          this.blockers.push(blockerObj);
        }
      }
    }

    if (evidence) {
      if (!hasOwn(this.evidence, activeMilestone)) {
        setOwn(this.evidence, activeMilestone, {});
      }
      if (!this.evidence[activeMilestone].failure_evidence) {
        this.evidence[activeMilestone].failure_evidence = [];
      }
      let redactedEvidence;
      if (evidence && typeof evidence === "object" && !Array.isArray(evidence)
          && Object.prototype.hasOwnProperty.call(evidence, "transcript_ref")) {
        const { transcript_ref: transcriptRef, ...evidenceRest } = evidence;
        redactedEvidence = redactTelemetryValue(evidenceRest);
        redactedEvidence.transcript_ref = transcriptRef;
      } else {
        redactedEvidence = redactTelemetryValue(evidence);
      }
      this.evidence[activeMilestone].failure_evidence.push({
        status,
        evidence: redactedEvidence,
        escalation_needs: redactTelemetryValue(escalationNeeds),
        timestamp: new Date().toISOString(),
      });
    }

    const session = this.directSession(activeMilestone);
    if (session?.status === "BEGUN") session.status = "ABANDONED";
    delete this._active_candidates[activeMilestone];
    this.current_milestone = null;
    this.next_action = `Milestone '${activeMilestone}' ended with status '${status}'. Escalation or repair required.`;

    return {
      milestone_id: activeMilestone,
      status,
      blockers: [...this.blockers],
    };
  }

  /**
   * Release a direct session whose Halo review failed. The session stays
   * ABANDONED for begin/resume, while failed_halo tells the unattended runner
   * that the direct author must handle the retry rather than taking over.
   */
  releaseFailedHalo(milestoneId = this.current_milestone, { resultRef = null, session: dispatched } = {}) {
    const session = this.directSession(milestoneId);
    // Only the direct review invocation that actually failed may be charged.
    // An unattended candidate must never mark an older direct session.
    if (!session || session.status !== "SUBMITTED") return;
    if (dispatched !== undefined && dispatched !== session) return;
    if (resultRef !== null && session.result_ref !== resultRef) return;
    session.status = "ABANDONED";
    session.failed_halo = true;
  }

  /**
   * Tracks orchestration-level milestone recovery retries against LedgerKernel's
   * hard safety cap (separate from per-turn tool/read count limits).
   */
  recordRecoveryAttempt(milestoneId) {
    if (!milestoneId || typeof milestoneId !== "string") {
      throw new InvalidTransitionError("milestoneId must be a non-empty string");
    }
    const count = ((hasOwn(this.recovery_attempts, milestoneId)
      ? this.recovery_attempts[milestoneId]
      : 0) ?? 0) + 1;
    if (count > this.max_recovery_retries) {
      throw new InvariantViolationError(
        `Recovery safety cap (${this.max_recovery_retries}) exceeded for milestone '${milestoneId}'`
      );
    }
    setOwn(this.recovery_attempts, milestoneId, count);
    return { milestone_id: milestoneId, attempt: count, max_recovery_retries: this.max_recovery_retries };
  }

  recordAltAdvice(record = {}) {
    const entry = {
      milestone_id: record.milestone_id ?? null,
      task: redactTelemetryValue(record.task ?? ""),
      needs_alt: redactTelemetryValue(record.needs_alt ?? null),
      advice: redactTelemetryValue(record.advice ?? null),
      adopted: false,
      timestamp: new Date().toISOString(),
    };
    if (!Array.isArray(this.evidence.alt_framing)) {
      this.evidence.alt_framing = [];
    }
    this.evidence.alt_framing.push(entry);
    return entry;
  }

  /**
   * Returns true if the initial Piledriver planning/advisory decision has
   * already been resolved (`COMPLETED` or `SKIPPED`) for `planVersion` (so
   * resumes, retries, and later milestones of the same plan_version do not
   * re-run initial planning).
   */
  hasInitialPlanningPass(planVersion = this.plan_version) {
    const key = String(planVersion ?? "");
    if (!key) return false;
    const status = this.evidence?.initial_planning?.[key]?.status;
    return INITIAL_PLANNING_STATUSES.includes(status);
  }

  getInitialPlanningPass(planVersion = this.plan_version) {
    const key = String(planVersion ?? "");
    if (!key) return null;
    return this.evidence?.initial_planning?.[key] ?? null;
  }

  /**
   * Records a non-authoritative (`adopted: false`) initial Piledriver planning
   * outcome (`COMPLETED` or `SKIPPED`) keyed by `plan_version`, along with
   * explicit `invoked`, `decision_reason`, and `decision_signals`. Never adopts
   * or modifies the active plan.
   */
  recordInitialPlanningPass(record = {}) {
    const planVersion = String(record.plan_version ?? this.plan_version ?? "");
    if (!planVersion) {
      throw new InvalidTransitionError("Initial planning pass requires plan_version");
    }
    const rawStatus =
      record.status === undefined ? "COMPLETED" : String(record.status).trim().toUpperCase();
    if (!INITIAL_PLANNING_STATUSES.includes(rawStatus)) {
      throw new InvalidTransitionError(
        `Initial planning pass status must be one of ${INITIAL_PLANNING_STATUSES.join(", ")}, got '${record.status}'`
      );
    }
    const expectedInvoked = rawStatus === "COMPLETED";
    if (record.invoked !== undefined) {
      if (typeof record.invoked !== "boolean" || record.invoked !== expectedInvoked) {
        throw new InvalidTransitionError(
          `Initial planning pass invoked (${String(record.invoked)}) mismatches status '${rawStatus}'`
        );
      }
    }
    if (
      record.decision_reason !== undefined &&
      (typeof record.decision_reason !== "string" || !record.decision_reason.trim())
    ) {
      throw new InvalidTransitionError(
        "Initial planning pass decision_reason must be a non-empty string"
      );
    }
    const decisionReason = redactTelemetryValue(
      typeof record.decision_reason === "string"
        ? record.decision_reason.trim()
        : rawStatus === "SKIPPED"
          ? "initial_planning_skipped"
          : "initial_planning_completed"
    );
    if (
      record.decision_signals !== undefined &&
      (record.decision_signals === null ||
        typeof record.decision_signals !== "object" ||
        Array.isArray(record.decision_signals))
    ) {
      throw new InvalidTransitionError(
        "Initial planning pass decision_signals must be an object"
      );
    }
    const decisionSignals = redactTelemetryValue(
      record.decision_signals ? deepClone(record.decision_signals) : {}
    );
    const normalizedMode =
      record.mode !== undefined && record.mode !== null && String(record.mode).trim()
        ? redactTelemetryValue(String(record.mode).trim().toLowerCase())
        : undefined;
    const isSkipped = rawStatus === "SKIPPED";
    const entry = {
      role: "piledriver",
      status: rawStatus,
      invoked: expectedInvoked,
      plan_version: planVersion,
      slug: isSkipped ? null : (record.slug ?? null),
      task: redactTelemetryValue(record.task ?? ""),
      advice: isSkipped ? null : redactTelemetryValue(record.advice ?? null),
      advisory_digest: isSkipped ? null : (record.advisory_digest ?? null),
      decision_reason: decisionReason,
      decision_signals: decisionSignals,
      ...(normalizedMode !== undefined ? { mode: normalizedMode } : {}),
      adopted: false,
      timestamp: new Date().toISOString(),
    };
    if (!this.evidence.initial_planning || typeof this.evidence.initial_planning !== "object" || Array.isArray(this.evidence.initial_planning)) {
      this.evidence.initial_planning = {};
    }
    this.evidence.initial_planning[planVersion] = entry;
    return entry;
  }

  /**
   * Records Steamroller's bounded supervisory decision for an already-persisted
   * initial Piledriver planning pass (`plan_version`). Preserves `adopted: false`
   * on the Piledriver advisory and never promotes any milestone.
   */
  recordInitialPlanningDecision(planVersion = this.plan_version, supervisorDecision = null) {
    const key = String(planVersion ?? "");
    if (!key) {
      throw new InvalidTransitionError("Recording planning decision requires plan_version");
    }
    const existing = this.evidence?.initial_planning?.[key];
    if (!existing || existing.status !== "COMPLETED") {
      throw new InvalidTransitionError(
        `Cannot record planning decision before COMPLETED initial planning pass for plan_version '${key}'`
      );
    }
    if (!supervisorDecision || typeof supervisorDecision !== "object") {
      throw new InvalidTransitionError("Planning decision must be an object");
    }
    const updated = {
      ...existing,
      adopted: false,
      supervisor_decision: redactTelemetryValue({
        ...supervisorDecision,
        adopted: false,
        timestamp: supervisorDecision.timestamp || new Date().toISOString(),
      }),
    };
    this.evidence.initial_planning[key] = updated;
    return updated;
  }

  /**
   * Records a bound Strix Halo formative review (`ACCEPT | REVISE | ESCALATE`),
   * strictly separated from `this.verification` (Zen summative verdicts).
   * Halo ACCEPT never promotes a Track S/M milestone or satisfies declareGlobalCompletion.
   */
  recordHaloReview(reviewPacket, { resultRef } = {}) {
    if (!reviewPacket || typeof reviewPacket !== "object" || Array.isArray(reviewPacket)) {
      throw new InvalidTransitionError("Halo review packet must be an object");
    }
    const active = own(this._active_candidates, this.current_milestone);
    if (resultRef !== undefined && resultRef !== active?.result_ref) {
      throw new InvalidTransitionError("Halo request does not match the active candidate");
    }
    const activeMilestone = active && this.milestones.find(m => m.id === active.milestone_id);
    const expected = {
      ...(this.execution_policy ? { caller: "steamroller" } : {}),
      ...(active ? {
        milestone_id: active.milestone_id, run_id: active.milestone_id, result_ref: active.result_ref,
        ...(this.lightweightEscalation ? { candidate_id_or_run_id: active.milestone_id } : {}),
        delivered_tree_digest: active.delivered_tree_digest,
        acceptance_criteria_digest: computeAcceptanceDigest(activeMilestone.acceptance_criteria),
      } : {}),
      ...(active && (this.execution_policy || active.delivered_tree_digest) && !this.lightweightEscalation ? {
        candidate_id_or_run_id: active.candidate_artifact_ref ?? active.result_ref,
        reviewed_diff_digest: active.delivered_tree_digest,
        evidence_basis: active.verification_evidence,
      } : {}),
    };
    const decision = decideReceiptOutcome(reviewPacket, { expected });
    if (!decision.valid) {
      throw new InvalidTransitionError(`Invalid Halo review binding: ${decision.reason}`);
    }
    const receipt = decision.packet;
    if (decision.echoed && !active) {
      throw new InvalidTransitionError("Halo echo requires an active candidate");
    }
    if (active && !receipt.milestone_id) {
      throw new InvalidTransitionError("Active Halo review requires milestone_id");
    }
    const caller = typeof receipt.caller === "string" ? receipt.caller.trim().toLowerCase() : "";
    if (!HALO_ALLOWED_CALLERS.includes(caller) || (this.execution_policy && caller !== "steamroller")) {
      throw new InvalidTransitionError(
        `Strix Halo caller '${receipt.caller}' is not permitted; allowed: ${HALO_ALLOWED_CALLERS.join(", ")}`
      );
    }
    const key = receipt.milestone_id ?? receipt.candidate_id_or_run_id;
    if (!key || typeof key !== "string" || !key.trim()) {
      throw new InvalidTransitionError("Halo review requires milestone_id or candidate_id_or_run_id");
    }
    if (
      receipt.plan_version === undefined ||
      receipt.plan_version === null ||
      String(receipt.plan_version).trim() === ""
    ) {
      throw new InvalidTransitionError(
        "Invalid Halo review binding: Halo review missing required binding field 'plan_version'"
      );
    }
    const planVersion = receipt.plan_version;
    if (planVersion !== this.plan_version) {
      throw new StaleVerdictError(
        `Halo review plan_version '${planVersion}' does not match current ledger plan_version '${this.plan_version}'`
      );
    }

    const milestone = activeMilestone ?? this.milestones.find((m) => m.id === key);
    const expectedCriteriaDigest = expected.acceptance_criteria_digest ??
      (milestone ? computeAcceptanceDigest(milestone.acceptance_criteria) : undefined);

    const bindingCheck = validateHaloReviewBinding(receipt, {
      ...expected,
      plan_version: this.plan_version,
      ...(expectedCriteriaDigest !== undefined
        ? { acceptance_criteria_digest: expectedCriteriaDigest }
        : {}),
    });
    if (!bindingCheck.valid) {
      throw new InvalidTransitionError(`Invalid Halo review binding: ${bindingCheck.reason}`);
    }

    const record = Object.freeze({
      key,
      milestone_id: receipt.milestone_id ?? null,
      ...(hasOwn(receipt, "run_id") ? { run_id: receipt.run_id } : {}),
      ...(hasOwn(receipt, "result_ref") ? { result_ref: receipt.result_ref } : {}),
      ...(hasOwn(receipt, "delivered_tree_digest") ? { delivered_tree_digest: receipt.delivered_tree_digest } : {}),
      caller,
      candidate_id_or_run_id: receipt.candidate_id_or_run_id,
      reviewed_diff_digest: receipt.reviewed_diff_digest,
      acceptance_criteria_digest: receipt.acceptance_criteria_digest,
      plan_version: planVersion,
      evidence_basis: deepClone(receipt.evidence_basis),
      ...(receipt.reviewer_observations !== undefined
        ? { reviewer_observations: deepClone(receipt.reviewer_observations) } : {}),
      verdict: receipt.verdict,
      findings: Array.isArray(receipt.findings) ? deepClone(receipt.findings) : [],
      is_stale: false,
      timestamp: receipt.timestamp || new Date().toISOString(),
    });

    setOwn(this.halo_reviews, key, record);
    this._halo_review_history.push(record);
    return record;
  }

  /**
   * Checks whether a stored Halo review for `key` is still fresh and bound
   * against the current diff digest, criteria digest, plan_version, and evidence basis.
   * Marks stale reviews as `is_stale: true` when drift is observed.
   */
  isHaloReviewFresh(key, currentBinding = {}) {
    const existing = own(this.halo_reviews, key);
    if (!existing) {
      return { fresh: false, reason: `No Halo review recorded for '${key}'` };
    }
    const milestone = this.milestones.find((m) => m.id === key);
    const expected = {
      milestone_id: key,
      run_id: key,
      result_ref: currentBinding.result_ref,
      delivered_tree_digest: currentBinding.delivered_tree_digest,
      candidate_id_or_run_id: currentBinding.candidate_id_or_run_id ?? existing.candidate_id_or_run_id,
      reviewed_diff_digest: currentBinding.reviewed_diff_digest,
      acceptance_criteria_digest:
        currentBinding.acceptance_criteria_digest ??
        (milestone ? computeAcceptanceDigest(milestone.acceptance_criteria) : undefined),
      plan_version: currentBinding.plan_version ?? this.plan_version,
      evidence_basis: currentBinding.evidence_basis,
    };
    const check = validateHaloReviewBinding(existing, expected);
    if (!check.valid) {
      if (!existing.is_stale) {
        setOwn(this.halo_reviews, key, Object.freeze({ ...existing, is_stale: true }));
      }
      return { fresh: false, reason: check.reason, review: this.halo_reviews[key] };
    }
    if (existing.verdict !== "ACCEPT") {
      return { fresh: false, reason: `Halo verdict is '${existing.verdict}', not 'ACCEPT'`, review: existing };
    }
    return { fresh: true, review: existing };
  }

  invalidateStaleHaloReviews(key = null, currentBinding = {}) {
    if (key !== null) {
      return this.isHaloReviewFresh(key, currentBinding);
    }
    for (const k of Object.keys(this.halo_reviews)) {
      if (this.halo_reviews[k]) {
        setOwn(this.halo_reviews, k, Object.freeze({ ...this.halo_reviews[k], is_stale: true }));
      }
    }
    this._halo_review_history = this._halo_review_history.map((r) =>
      Object.freeze({ ...r, is_stale: true })
    );
    return { invalidated: true };
  }

  // A rejected model binding invalidates any earlier authorization. Preserve
  // the stale indication without adding the rejected receipt to review history.
  invalidateHaloBinding(id) {
    if (id !== this.current_milestone || !own(this._active_candidates, id)) return;
    const prior = own(this.halo_reviews, id);
    setOwn(this.halo_reviews, id, Object.freeze({ ...prior, key: id, is_stale: true }));
  }

  #candidateZenReceipt(packet) {
    const id = this.current_milestone;
    const criteria = this.milestones.find(m => m.id === id)?.acceptance_criteria;
    return zenReceipt(packet, InvalidTransitionError, StaleVerdictError,
      zenIdentity(id, criteria, own(this._active_candidates, id), this.lightweightEscalation, own(this.halo_reviews, id)));
  }

  recordZenNoGo(verdictPacket) {
    if (this.integrated) throw new InvalidTransitionError("Use the integrated final gate");
    if (!verdictPacket || typeof verdictPacket !== "object" || Array.isArray(verdictPacket)) {
      throw new InvalidTransitionError("Verdict packet must be an object");
    }

    if (this.current_milestone === null) {
      throw new InvalidTransitionError("No active milestone for Zen verdict");
    }

    verdictPacket = this.#candidateZenReceipt(verdictPacket);
    const milestoneId = verdictPacket.milestone_id ?? verdictPacket.milestoneId;
    if (typeof milestoneId !== "string" || !milestoneId.trim()) {
      throw new InvalidTransitionError("Zen verdict milestone_id must be a non-empty string");
    }
    if (milestoneId !== this.current_milestone) {
      throw new InvalidTransitionError(
        `Zen verdict milestone_id '${milestoneId}' does not match active milestone '${this.current_milestone}'`
      );
    }

    const planVersion = verdictPacket.plan_version ?? verdictPacket.planVersion;
    if (planVersion === undefined || planVersion === null || planVersion === "") {
      throw new InvalidTransitionError("Zen verdict plan_version must be present");
    }
    if (planVersion !== this.plan_version) {
      throw new StaleVerdictError(
        `Zen verdict plan_version '${planVersion}' does not match current ledger plan_version '${this.plan_version}'`
      );
    }

    const activeCandidate = own(this._active_candidates, this.current_milestone);
    if (!activeCandidate) {
      throw new InvalidTransitionError(
        `No active candidate received for milestone '${this.current_milestone}'`
      );
    }

    const resultRef = verdictPacket.result_ref ?? verdictPacket.resultRef;
    if (typeof resultRef !== "string" || !resultRef.trim()) {
      throw new InvalidTransitionError("Zen verdict result_ref must be a non-empty string");
    }
    if (resultRef !== activeCandidate.result_ref) {
      throw new MismatchedResultRefError(
        `Zen verdict result_ref '${resultRef}' does not match active candidate result_ref '${activeCandidate.result_ref}'`
      );
    }

    if (verdictPacket.verdict !== "NO-GO") {
      throw new InvalidTransitionError(
        `recordZenNoGo requires explicit verdict 'NO-GO', got '${verdictPacket.verdict}'`
      );
    }

    if (isEvidenceEmpty(verdictPacket.verification_evidence)) {
      throw new InvalidTransitionError(
        "Zen verdict verification_evidence must be provided and cannot be empty"
      );
    }

    const verificationRecord = Object.freeze({
      milestone_id: milestoneId,
      plan_version: this.plan_version,
      result_ref: resultRef,
      verdict: "NO-GO",
      verification_evidence: Array.isArray(verdictPacket.verification_evidence)
        ? [...verdictPacket.verification_evidence]
        : [verdictPacket.verification_evidence],
      repair_needs: verdictPacket.repair_needs || verdictPacket.reason || null,
      is_stale: false,
      timestamp: new Date().toISOString(),
      details: Object.freeze({ ...verdictPacket }),
    });

    setOwn(this.verification, milestoneId, verificationRecord);
    if (this.execution_policy) {
      this.pending_review = null;
      this.repair_queue = [milestoneId];
      this.repair_attempted = [];
      if (hasOwn(this.halo_reviews, milestoneId)) {
        setOwn(this.halo_reviews, milestoneId, { ...this.halo_reviews[milestoneId], is_stale: true });
      }
    }
    this._verification_history.push(verificationRecord);

    delete this._active_candidates[milestoneId];
    this.current_milestone = null;
    this.next_action = `Zen NO-GO recorded for milestone '${milestoneId}'. Requires repair or replan.`;

    return verificationRecord;
  }

  recordZenGo(verdictPacket, opts = {}) {
    if (this.integrated) throw new InvalidTransitionError("Use the integrated final gate");
    if (!verdictPacket || typeof verdictPacket !== "object" || Array.isArray(verdictPacket)) {
      throw new InvalidTransitionError("Verdict packet must be an object");
    }

    if (this.current_milestone === null) {
      throw new InvalidTransitionError("No active milestone for Zen verdict");
    }

    const activeCandidate = own(this._active_candidates, this.current_milestone);
    const milestone = this.milestones.find((m) => m.id === this.current_milestone);

    verdictPacket = this.#candidateZenReceipt(verdictPacket);
    validateZenVerdictPacket(verdictPacket, {
      expectedMilestone: this.current_milestone,
      expectedPlanVersion: this.plan_version,
      beforeResultRefCheck: () => {
        if (!activeCandidate) {
          throw new InvalidTransitionError(
            `No active candidate received for milestone '${this.current_milestone}'`
          );
        }
      },
      expectedResultRef: activeCandidate?.result_ref,
      expectedVerdict: "GO",
      expectedCriteria: milestone?.acceptance_criteria ?? [],
      candidateTreeDigest: activeCandidate?.delivered_tree_digest,
      expectedTreeDigest: opts.expectedTreeDigest,
      errorClass: InvalidTransitionError,
      staleErrorClass: StaleVerdictError,
      mismatchErrorClass: MismatchedResultRefError,
    });

    const milestoneId = this.current_milestone;
    const resultRef = activeCandidate.result_ref;

    const requireHalo = this.execution_policy && (this.pending_review?.requireHalo ||
      (this.directHaloPolicy(milestoneId, activeCandidate) ?? (this.track === "M" || this.repair_queue.length > 0)));
    if (requireHalo) this.#requireHalo(milestoneId, activeCandidate);
    const verificationRecord = Object.freeze({
      milestone_id: milestoneId,
      plan_version: this.plan_version,
      result_ref: resultRef,
      verdict: "GO",
      ...(requireHalo ? { halo_required: true } : {}),
      verification_evidence: Array.isArray(verdictPacket.verification_evidence)
        ? [...verdictPacket.verification_evidence]
        : [verdictPacket.verification_evidence],
      criteria_coverage_verified: true,
      ...(activeCandidate.delivered_tree_digest
        ? { delivered_tree_digest: activeCandidate.delivered_tree_digest }
        : {}),
      is_stale: false,
      timestamp: new Date().toISOString(),
      details: Object.freeze({ ...verdictPacket }),
    });

    setOwn(this.verification, milestoneId, verificationRecord);
    this.pending_review = null;
    this.repair_queue = [];
    this.repair_attempted = [];
    this._verification_history.push(verificationRecord);

    if (!this.completed_milestones.includes(milestoneId)) {
      this.completed_milestones.push(milestoneId);
    }

    delete this._active_candidates[milestoneId];
    this.current_milestone = null;

    const remaining = this.milestones.filter((m) => !this.completed_milestones.includes(m.id));
    if (remaining.length === 0) {
      this.next_action = `All milestones completed. Ready to declare global completion.`;
    } else {
      this.next_action = `Milestone '${milestoneId}' verified (GO). Ready to delegate next milestone.`;
    }

    return verificationRecord;
  }

  reopenLastCandidateReview(milestoneId = null, opts = {}) {
    if (this.current_milestone !== null) {
      throw new InvalidTransitionError(
        `Cannot reopen review: milestone '${this.current_milestone}' is already active`
      );
    }
    if (milestoneId !== null && !this.milestones.some((m) => m.id === milestoneId)) {
      throw new InvalidTransitionError(`Milestone '${milestoneId}' not found in current plan`);
    }
    const ids = milestoneId !== null ? [milestoneId] : this.milestones.map((m) => m.id);
    let selected = null;
    for (const id of ids) {
      if (this.completed_milestones.includes(id)) continue;
      const candidates = own(this.evidence, id)?.candidates;
      if (!Array.isArray(candidates) || candidates.length === 0) continue;
      const last = candidates[candidates.length - 1];
      if (!last || typeof last !== "object" || last.plan_version !== this.plan_version) continue;
      if (!selected || String(last.timestamp ?? "") > String(selected.candidate.timestamp ?? "")) {
        selected = { id, candidate: last };
      }
    }
    if (!selected) {
      throw new InvalidTransitionError(
        `No persisted candidate awaiting Zen review${milestoneId !== null ? ` for milestone '${milestoneId}'` : ""} under plan_version '${this.plan_version}'`
      );
    }
    const candidate = selected.candidate;
    if (candidate.is_stale === true) {
      throw new StaleVerdictError(
        `Persisted candidate '${candidate.result_ref}' for milestone '${selected.id}' is marked STALE and cannot reopen Zen review`
      );
    }
    verifyCandidateIntegrity(candidate, candidate.result_ref);

    const milestone = this.milestones.find((m) => m.id === selected.id);
    const expectedTreeDigest =
      opts.expectedTreeDigest ??
      (opts.cwd ? computeDeliveredTreeDigest(milestone?.bounded_scope ?? [], { cwd: opts.cwd }) : null);
    if (expectedTreeDigest && (candidate.delivered_tree_digest ?? null) !== expectedTreeDigest) {
      const staleCandidate = deepFreeze({
        ...candidate,
        is_stale: true,
        stale_reason: "delivered_tree_digest_mismatch",
      });
      const candList = own(this.evidence, selected.id)?.candidates;
      if (Array.isArray(candList) && candList.length > 0) {
        const idx = candList.lastIndexOf(candidate);
        if (idx !== -1) candList[idx] = staleCandidate;
      }
      if (candidate.result_ref && hasOwn(this.evidence, candidate.result_ref)) {
        setOwn(this.evidence, candidate.result_ref, staleCandidate);
      }
      if (hasOwn(this.evidence, selected.id) && "active_candidate" in this.evidence[selected.id]) {
        delete this.evidence[selected.id].active_candidate;
      }
      delete this._active_candidates[selected.id];
      this.invalidateStaleHaloReviews(selected.id, { reviewed_diff_digest: expectedTreeDigest });
      this.next_action = `Persisted candidate '${candidate.result_ref}' for milestone '${selected.id}' marked STALE (bounded working tree changed)`;
      throw new StaleVerdictError(
        `Persisted candidate '${candidate.result_ref}' delivered_tree_digest '${candidate.delivered_tree_digest ?? null}' does not match current bounded working-tree digest '${expectedTreeDigest}' (STALE)`
      );
    }

    setOwn(this._active_candidates, selected.id, candidate);
    this.current_milestone = selected.id;
    this.next_action = `Zen review retry opened for milestone '${selected.id}' (result_ref: ${candidate.result_ref})`;
    return {
      milestone_id: selected.id,
      plan_version: this.plan_version,
      result_ref: candidate.result_ref,
      contract: this.buildMilestoneHandoffPacket(selected.id),
      candidate_record: candidate,
    };
  }

  #resolveNextVersion(explicitVer) {
    const oldVersion = this.plan_version;
    if (explicitVer === undefined) {
      return incrementPlanVersion(oldVersion);
    }
    if (typeof explicitVer !== typeof oldVersion) {
      throw new InvalidTransitionError(
        `Replan plan_version type '${typeof explicitVer}' does not match current plan_version type '${typeof oldVersion}'`
      );
    }
    if (typeof oldVersion === "number") {
      if (!Number.isFinite(explicitVer) || !Number.isInteger(explicitVer)) {
        throw new InvalidTransitionError(`Replan plan_version '${explicitVer}' must be an integer`);
      }
      if (explicitVer <= oldVersion) {
        throw new InvalidTransitionError(
          `Replan plan_version '${explicitVer}' must strictly increment current plan_version '${oldVersion}'`
        );
      }
      return explicitVer;
    }
    if (typeof oldVersion === "string") {
      const oldParsed = parseVersion(oldVersion);
      const newParsed = parseVersion(explicitVer);
      if (!oldParsed || !newParsed) {
        throw new InvalidTransitionError(
          `Replan plan_version '${explicitVer}' is not a valid or comparable version format`
        );
      }
      if (oldParsed.prefix !== newParsed.prefix) {
        throw new InvalidTransitionError(
          `Replan plan_version '${explicitVer}' prefix '${newParsed.prefix}' does not match current prefix '${oldParsed.prefix}'`
        );
      }
      if (newParsed.num <= oldParsed.num) {
        throw new InvalidTransitionError(
          `Replan plan_version '${explicitVer}' must strictly increment current plan_version '${oldVersion}'`
        );
      }
      return explicitVer;
    }
    throw new InvalidTransitionError(
      `Current plan_version '${oldVersion}' has unsupported type '${typeof oldVersion}'`
    );
  }

  #invalidatePriorVersionState() {
    if (this.lightweightEscalation) this.execution_policy = EXECUTION_POLICY;
    this.pending_review = null;
    this.accepted_results = {};
    this.accepted_files = {};
    this.final_gate = null;
    this.repair_queue = [];
    this.repair_attempted = [];
    this.repairs_used = 0;
    for (const milestoneId of Object.keys(this.verification)) {
      if (this.verification[milestoneId]) {
        setOwn(this.verification, milestoneId, Object.freeze({
          ...this.verification[milestoneId],
          is_stale: true,
        }));
      }
    }
    this._verification_history = this._verification_history.map((rec) =>
      Object.freeze({
        ...rec,
        is_stale: true,
      })
    );

    this.invalidateStaleHaloReviews(null);

    this.completed_milestones = [];
    this.current_milestone = null;
    this._active_candidates = {};
    this.recovery_attempts = {};

    // #201 A1: separate active candidates from prior plan_version evidence
    for (const key of Object.keys(this.evidence)) {
      const entry = own(this.evidence, key);
      if (entry && typeof entry === "object" && !Array.isArray(entry) && "active_candidate" in entry) {
        delete entry.active_candidate;
      }
    }
  }

  /**
   * Tactical Replan (PO_CONFIRMED): autonomously adopted when execution strategy,
   * scope boundaries, or remaining milestones change without altering user-approved
   * goal or decision invariants. Increments plan_version and marks ALL prior Zen GO
   * verdicts (and prior Halo receipts) STALE for full Zen revalidation.
   */
  tacticalReplan(newPlanData) {
    if (this.current_milestone !== null) {
      throw new InvalidTransitionError(
        `Cannot adopt tactical replan while milestone '${this.current_milestone}' is actively executing or under review`
      );
    }
    if (!newPlanData || typeof newPlanData !== "object") {
      throw new InvariantViolationError("newPlanData must be a non-null object");
    }
    if (!Array.isArray(newPlanData.milestones) || newPlanData.milestones.length === 0) {
      throw new InvariantViolationError("newPlanData must include a non-empty milestones array");
    }
    if (newPlanData.goal !== undefined && String(newPlanData.goal).trim() !== this.goal) {
      throw new InvalidTransitionError(
        "Tactical replan cannot alter user-approved goal; use materialReplan with user approval"
      );
    }
    if (
      newPlanData.decision_invariants !== undefined &&
      canonicalJson(newPlanData.decision_invariants) !== canonicalJson(this.decision_invariants)
    ) {
      throw new InvalidTransitionError(
        "Tactical replan cannot alter decision_invariants; use materialReplan with user approval"
      );
    }

    validatePlan({
      goal: this.goal,
      milestones: newPlanData.milestones,
    });

    this.plan_version = this.#resolveNextVersion(newPlanData.plan_version);
    this.#invalidatePriorVersionState();
    this.milestones = normalizeMilestones(newPlanData.milestones, newPlanData);
    if (newPlanData.constraints) {
      this.constraints = Array.isArray(newPlanData.constraints) ? [...newPlanData.constraints] : [];
    }

    this.next_action = `Tactical replan adopted (version: ${this.plan_version}). All prior Zen GO verdicts marked STALE; full revalidation required.`;
    return this;
  }

  /**
   * Material Replan: changes goal, acceptance criteria, decision invariants, or
   * destructive scope (requires explicit user re-approval). Marks all prior Zen GO
   * verdicts and Halo receipts STALE and clears active/completed milestone state.
   */
  materialReplan(newPlanData) {
    if (this.current_milestone !== null) {
      throw new InvalidTransitionError(
        `Cannot adopt material replan while milestone '${this.current_milestone}' is actively executing or under review`
      );
    }
    if (!newPlanData || typeof newPlanData !== "object") {
      throw new InvariantViolationError("newPlanData must be a non-null object");
    }
    if (!Array.isArray(newPlanData.milestones) || newPlanData.milestones.length === 0) {
      throw new InvariantViolationError("newPlanData must include a non-empty milestones array");
    }

    validatePlan({
      goal: newPlanData.goal || this.goal,
      milestones: newPlanData.milestones,
    });

    this.plan_version = this.#resolveNextVersion(newPlanData.plan_version);
    this.#invalidatePriorVersionState();
    this.milestones = normalizeMilestones(newPlanData.milestones, newPlanData);

    if (newPlanData.decision_invariants) {
      this.decision_invariants = Array.isArray(newPlanData.decision_invariants)
        ? [...newPlanData.decision_invariants]
        : [];
    }
    if (newPlanData.constraints) {
      this.constraints = Array.isArray(newPlanData.constraints)
        ? [...newPlanData.constraints]
        : [];
    }
    if (newPlanData.goal) {
      this.goal = String(newPlanData.goal).trim();
    }

    this.next_action = `Material replan adopted (version: ${this.plan_version}). Retained milestones must pass fresh in dependency order.`;
    return this;
  }

  /**
   * Resolves an active blocker on observed resolution evidence (#201 A7).
   * Removes blocker from blockers, records resolution evidence in evidence.
   * Never promotes a milestone.
   */
  resolveBlocker(blockerId, resolutionEvidence) {
    if (!blockerId || typeof blockerId !== "string") {
      throw new BlockerNotFoundError("blockerId must be a non-empty string");
    }

    const index = this.blockers.findIndex((b) => b.id === blockerId);
    if (index === -1) {
      throw new BlockerNotFoundError(`Blocker '${blockerId}' not found in active blockers`);
    }

    const isEmptyString = typeof resolutionEvidence === "string" && !resolutionEvidence.trim();
    const isEmptyArray = Array.isArray(resolutionEvidence) && resolutionEvidence.length === 0;
    const isObject =
      resolutionEvidence !== null &&
      typeof resolutionEvidence === "object" &&
      !Array.isArray(resolutionEvidence);
    const isInvalidObject =
      isObject &&
      (Object.keys(resolutionEvidence).length === 0 ||
        ("classification" in resolutionEvidence && resolutionEvidence.classification !== "OBSERVED"));

    if (
      resolutionEvidence === undefined ||
      resolutionEvidence === null ||
      isEmptyString ||
      isEmptyArray ||
      isInvalidObject
    ) {
      throw new InvariantViolationError(
        "Observed resolution evidence is strictly required to resolve a blocker"
      );
    }

    const [resolvedBlocker] = this.blockers.splice(index, 1);

    const resolutionRecord = {
      type: "blocker_resolution",
      blocker_id: blockerId,
      blocker: resolvedBlocker,
      resolution_evidence: resolutionEvidence,
      timestamp: new Date().toISOString(),
    };

    if (!this.evidence.resolved_blockers) {
      this.evidence.resolved_blockers = [];
    }
    this.evidence.resolved_blockers.push(resolutionRecord);

    this.next_action = `Blocker '${blockerId}' resolved with observed evidence. Ready for next action.`;
    return resolutionRecord;
  }

  declareGlobalCompletion({ cwd = process.cwd() } = {}) {
    if (this.current_milestone !== null) {
      throw new InvariantViolationError(
        `Cannot declare global completion: milestone '${this.current_milestone}' is still active`
      );
    }

    if (this.blockers.length > 0) {
      throw new InvariantViolationError(
        `Cannot declare global completion: ${this.blockers.length} active blocker(s) remain`
      );
    }

    if (this.milestones.length === 0) {
      throw new InvariantViolationError("Cannot declare global completion: plan contains no milestones");
    }

    if (this.integrated) {
      if (this.final_gate?.verdict !== "GO") {
        throw new InvariantViolationError("Global completion requires integrated Zen GO");
      }
      this.#validateFinalGate(this.final_gate, this.finalGateRequest(cwd));
    }
    for (const milestone of this.milestones) {
      if (!this.completed_milestones.includes(milestone.id)) {
        throw new InvariantViolationError(
          `Cannot declare global completion: milestone '${milestone.id}' is not in completed_milestones`
        );
      }

      if (this.integrated) continue;
      const ver = own(this.verification, milestone.id);
      if (!ver) {
        throw new InvariantViolationError(
          `Cannot declare global completion: milestone '${milestone.id}' lacks a verification record`
        );
      }

      if (ver.verdict !== "GO") {
        throw new InvariantViolationError(
          `Cannot declare global completion: milestone '${milestone.id}' has non-GO verdict '${ver.verdict}'`
        );
      }

      if (ver.is_stale) {
        throw new InvariantViolationError(
          `Cannot declare global completion: milestone '${milestone.id}' has stale verification record`
        );
      }
      validateZenGoSemantics(ver, { expectedMilestone: milestone.id, expectedPlanVersion: this.plan_version,
        identity: zenIdentity(milestone.id, milestone.acceptance_criteria, own(this.evidence, ver.result_ref),
          this.lightweightEscalation, own(this.halo_reviews, milestone.id)) });

      if (ver.plan_version !== this.plan_version) {
        throw new InvariantViolationError(
          `Cannot declare global completion: milestone '${milestone.id}' verification plan_version '${ver.plan_version}' does not match current plan_version '${this.plan_version}'`
        );
      }
      if (this.execution_policy && ver.delivered_tree_digest !==
          computeDeliveredTreeDigest(milestone.bounded_scope, { cwd })) {
        throw new StaleVerdictError("Final Zen GO does not match current files");
      }
      if (this.execution_policy) {
        const candidate = own(this.evidence, ver.result_ref);
        verifyCandidateIntegrity(candidate, ver.result_ref, {
          expectedMilestone: milestone.id, expectedPlanVersion: this.plan_version,
          expectedTreeDigest: ver.delivered_tree_digest,
        });
        const direct = this.directHaloPolicy(milestone.id, candidate);
        if (ver.halo_required || (direct ?? this.track === "M")) {
          this.#requireHalo(milestone.id, candidate);
        }
      }
    }

    this.next_action = `Project execution completed. All milestones verified under plan version ${this.plan_version}.`;

    return {
      completed: true,
      plan_version: this.plan_version,
      completed_milestones: [...this.completed_milestones],
      total_milestones: this.milestones.length,
    };
  }

  recordUsage(milestoneId, entry) {
    if (!milestoneId || typeof milestoneId !== "string" || !milestoneId.trim()) {
      throw new InvariantViolationError("milestoneId must be a non-empty string");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InvariantViolationError("entry must be an object");
    }

    const normalized = {
      role: typeof entry.role === "string" ? entry.role : null,
      slug: typeof entry.slug === "string" ? entry.slug : null,
      duration_ms:
        typeof entry.duration_ms === "number" && Number.isFinite(entry.duration_ms)
          ? entry.duration_ms
          : undefined,
      usage:
        entry.usage !== null && typeof entry.usage === "object" && !Array.isArray(entry.usage)
          ? deepClone(entry.usage)
          : undefined,
      status:
        typeof entry.status === "string"
          ? entry.status
          : entry.status != null
          ? String(entry.status)
          : null,
      source: typeof entry.source === "string" ? entry.source : "runtime",
      verified: entry.verified !== false,
    };

    if (!hasOwn(this.usage, milestoneId)) {
      setOwn(this.usage, milestoneId, []);
    }
    const frozen = deepFreeze(normalized);
    this.usage[milestoneId].push(frozen);
    return frozen;
  }

  toJSON() {
    const data = {
      ...(this.direct_sessions.length ? { direct_sessions: this.direct_sessions } : {}),
      ...(this.execution_policy ? {
        execution_policy: this.execution_policy,
        ...(this.agy_cli_available !== undefined ? { agy_cli_available: this.agy_cli_available } : {}),
        accepted_results: this.accepted_results,
        accepted_files: this.accepted_files,
        final_gate: this.final_gate,
        repair_queue: this.repair_queue,
        repair_attempted: this.repair_attempted,
        repairs_used: this.repairs_used,
        pending_review: this.pending_review,
      } : {}),
      goal: this.goal,
      constraints: this.constraints,
      plan_version: this.plan_version,
      milestones: this.milestones,
      current_milestone: this.current_milestone,
      completed_milestones: this.completed_milestones,
      evidence: this.evidence,
      verification: this.verification,
      blockers: this.blockers,
      next_action: this.next_action,
      decision_invariants: this.decision_invariants,
      _initialized: this._initialized,
      _active_candidates: this._active_candidates,
      _known_candidates_by_ref: this._known_candidates_by_ref,
      _verification_history: this._verification_history,
    };
    if (this.usage && Object.keys(this.usage).length > 0) {
      data.usage = this.usage;
    }
    if (this.track) {
      data.track = this.track;
    }
    if (this.assurance_badge) {
      data.assurance_badge = this.assurance_badge;
    }
    if (this.halo_reviews && Object.keys(this.halo_reviews).length > 0) {
      data.halo_reviews = this.halo_reviews;
    }
    if (this._halo_review_history && this._halo_review_history.length > 0) {
      data._halo_review_history = this._halo_review_history;
    }
    if (this.recovery_attempts && Object.keys(this.recovery_attempts).length > 0) {
      data.recovery_attempts = this.recovery_attempts;
    }
    if (this.max_recovery_retries !== DEFAULT_MAX_RECOVERY_RETRIES) {
      data.max_recovery_retries = this.max_recovery_retries;
    }
    return data;
  }

  getState() {
    return this.toJSON();
  }

  save(filePath) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("filePath must be a non-empty string");
    }
    // Defence in depth: a caller may have mutated `milestones` directly.
    // Never persist a reserved id that would make the ledger unloadable.
    for (const milestone of this.milestones) {
      if (isReservedMilestoneId(milestone?.id)) {
        throw new InvariantViolationError(
          `Milestone id '${milestone.id}' is reserved and cannot be used as a ledger key`
        );
      }
    }
    const resolved = resolve(filePath);
    LedgerKernel._instancesByPath.set(resolved, this);
    const dir = dirname(resolved);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempFile = join(dir, `.ledger-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    const jsonStr = JSON.stringify(this.toJSON(), null, 2);
    writeFileSync(tempFile, jsonStr, "utf-8");
    renameSync(tempFile, resolved);
  }

  static fromJSON(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new InvariantViolationError("Ledger state data must be an object");
    }

    if (typeof data.goal !== "string") {
      throw new InvariantViolationError("Ledger state invalid: 'goal' must be a string");
    }
    if (!Array.isArray(data.constraints)) {
      throw new InvariantViolationError("Ledger state invalid: 'constraints' must be an array");
    }
    if (data.plan_version === undefined || data.plan_version === null) {
      throw new InvariantViolationError("Ledger state invalid: 'plan_version' is required");
    }
    if (!Array.isArray(data.milestones)) {
      throw new InvariantViolationError("Ledger state invalid: 'milestones' must be an array");
    }
    if (!Array.isArray(data.completed_milestones)) {
      throw new InvariantViolationError("Ledger state invalid: 'completed_milestones' must be an array");
    }
    if (typeof data.evidence !== "object" || data.evidence === null) {
      throw new InvariantViolationError("Ledger state invalid: 'evidence' must be an object");
    }
    if (typeof data.verification !== "object" || data.verification === null) {
      throw new InvariantViolationError("Ledger state invalid: 'verification' must be an object");
    }
    if (!Array.isArray(data.blockers)) {
      throw new InvariantViolationError("Ledger state invalid: 'blockers' must be an array");
    }
    if (!Array.isArray(data.decision_invariants)) {
      throw new InvariantViolationError("Ledger state invalid: 'decision_invariants' must be an array");
    }
    if (data.usage !== undefined) {
      if (typeof data.usage !== "object" || data.usage === null || Array.isArray(data.usage)) {
        throw new InvariantViolationError("Ledger state invalid: 'usage' must be an object");
      }
    }

    validatePlan({ goal: data.goal, milestones: data.milestones });
    if (data.execution_policy !== undefined &&
        ![EXECUTION_POLICY, LIGHTWEIGHT_ESCALATIONS].includes(data.execution_policy)) {
      throw new InvariantViolationError("Unknown ledger execution policy");
    }

    const milestoneIds = new Set(data.milestones.map((m) => m.id));
    if (data.current_milestone !== null && !milestoneIds.has(data.current_milestone)) {
      throw new InvariantViolationError(
        `Ledger state invalid: active current_milestone '${data.current_milestone}' not in milestones`
      );
    }

    for (const completedId of data.completed_milestones) {
      if (!milestoneIds.has(completedId)) {
        throw new InvariantViolationError(
          `Ledger state invalid: completed milestone '${completedId}' not in milestones`
        );
      }
      if (data.execution_policy === EXECUTION_POLICY && data.milestones.length > 1) continue;
      const ver = own(data.verification, completedId);
      if (!ver || typeof ver !== "object" || Array.isArray(ver)) {
        throw new InvariantViolationError(
          `Ledger state invalid: completed milestone '${completedId}' lacks verification entry`
        );
      }

      const milestoneCriteria =
        data.milestones.find((m) => m.id === completedId)?.acceptance_criteria ?? [];
      validateZenGoSemantics(ver, {
        identity: zenIdentity(completedId, milestoneCriteria, data.evidence?.[ver.result_ref ?? ver.resultRef],
          data.execution_policy === LIGHTWEIGHT_ESCALATIONS, data.halo_reviews?.[completedId]),
        expectedMilestone: completedId,
        expectedPlanVersion: data.plan_version,
        expectedCriteria: ver.criteria_coverage_verified === true ? milestoneCriteria : undefined,
        errorClass: InvariantViolationError,
      });

      const verResultRef = ver.result_ref ?? ver.resultRef;

      let candidate = null;
      if (data.evidence && typeof data.evidence === "object") {
        if (hasOwn(data.evidence, verResultRef)) {
          candidate = data.evidence[verResultRef];
        } else if (
          hasOwn(data.evidence, completedId) &&
          Array.isArray(data.evidence[completedId].candidates)
        ) {
          candidate = data.evidence[completedId].candidates.find(
            (c) => c && (c.result_ref === verResultRef || c.resultRef === verResultRef)
          );
        }
      }

      if (!candidate) {
        throw new InvariantViolationError(
          `Ledger state invalid: completed milestone '${completedId}' verification references dangling result_ref '${verResultRef}' not found in evidence`
        );
      }

      const candMilestoneId = candidate.milestone_id || candidate.milestoneId;
      const candPlanVersion = candidate.plan_version ?? candidate.planVersion;
      const candResultRef = candidate.result_ref || candidate.resultRef;

      if (candMilestoneId !== completedId) {
        throw new InvariantViolationError(
          `Ledger state invalid: candidate milestone_id '${candMilestoneId}' does not match completed milestone '${completedId}'`
        );
      }
      if (candPlanVersion !== data.plan_version) {
        throw new InvariantViolationError(
          `Ledger state invalid: candidate plan_version '${candPlanVersion}' does not match ledger plan_version '${data.plan_version}'`
        );
      }
      if (candResultRef !== verResultRef) {
        throw new InvariantViolationError(
          `Ledger state invalid: candidate result_ref '${candResultRef}' does not match verification result_ref '${verResultRef}'`
        );
      }

      verifyCandidateIntegrity(candidate, verResultRef, {
        expectedMilestone: completedId,
        expectedPlanVersion: data.plan_version,
      });
      deepFreeze(candidate);

      if (
        data.evidence &&
        hasOwn(data.evidence, completedId) &&
        Array.isArray(data.evidence[completedId].candidates)
      ) {
        for (const c of data.evidence[completedId].candidates) {
          if (c && (c.result_ref === verResultRef || c.resultRef === verResultRef)) {
            verifyCandidateIntegrity(c, verResultRef, {
              expectedMilestone: completedId,
              expectedPlanVersion: data.plan_version,
            });
            deepFreeze(c);
          }
        }
      }

      if (
        data.evidence &&
        hasOwn(data.evidence, completedId) &&
        data.evidence[completedId].active_candidate
      ) {
        const evActive = data.evidence[completedId].active_candidate;
        if (evActive && (evActive.result_ref === verResultRef || evActive.resultRef === verResultRef)) {
          verifyCandidateIntegrity(evActive, verResultRef, {
            expectedMilestone: completedId,
            expectedPlanVersion: data.plan_version,
          });
          deepFreeze(evActive);
        }
      }
    }

    if (data.current_milestone !== null) {
      const activeCandidates = [];
      if (hasOwn(data._active_candidates, data.current_milestone)) {
        activeCandidates.push(data._active_candidates[data.current_milestone]);
      }
      if (
        data.evidence &&
        hasOwn(data.evidence, data.current_milestone) &&
        data.evidence[data.current_milestone].active_candidate
      ) {
        const evActive = data.evidence[data.current_milestone].active_candidate;
        if (!activeCandidates.includes(evActive)) {
          activeCandidates.push(evActive);
        }
      }
      for (const activeCand of activeCandidates) {
        verifyCandidateIntegrity(activeCand, null, {
          expectedMilestone: data.current_milestone,
          expectedPlanVersion: data.plan_version,
        });
        deepFreeze(activeCand);
      }
    }

    const ledger = new LedgerKernel();
    // Unmarked ledgers predate the integrated gate. Never infer policy from track or progress.
    if (data.execution_policy) {
      ledger.execution_policy = data.execution_policy;
      ledger.accepted_results = { ...data.accepted_results };
      ledger.accepted_files = { ...data.accepted_files };
      ledger.final_gate = data.final_gate ?? null;
      ledger.repair_queue = [...(data.repair_queue ?? [])];
      ledger.repair_attempted = [...(data.repair_attempted ?? [])];
      ledger.repairs_used = data.repairs_used ?? 0;
      ledger.pending_review = data.pending_review ?? null;
      ledger.direct_sessions = deepClone(data.direct_sessions ?? []);
      if (data.agy_cli_available === null || typeof data.agy_cli_available === "boolean") {
        ledger.agy_cli_available = data.agy_cli_available;
      } else {
        const prior = ledger.direct_sessions.findLast(session => typeof session.agy_cli_available === "boolean");
        if (prior) ledger.agy_cli_available = prior.agy_cli_available;
      }
    }
    ledger._initialized = true;
    ledger.goal = data.goal;
    ledger.constraints = [...data.constraints];
    ledger.plan_version = data.plan_version;
    ledger.milestones = data.milestones.map((m) => ({ ...m }));
    ledger.current_milestone = data.current_milestone;
    ledger.completed_milestones = [...data.completed_milestones];
    ledger.evidence = { ...data.evidence };
    ledger.verification = { ...data.verification };
    ledger.blockers = data.blockers.map((b) => ({ ...b }));
    ledger.next_action = data.next_action || "";
    ledger.decision_invariants = deepClone(data.decision_invariants);
    ledger.usage = data.usage ? deepClone(data.usage) : {};
    ledger.track = data.track ?? null;
    ledger.assurance_badge = data.assurance_badge ?? null;
    ledger.halo_reviews = data.halo_reviews ? deepClone(data.halo_reviews) : {};
    ledger.recovery_attempts = data.recovery_attempts ? deepClone(data.recovery_attempts) : {};
    ledger.max_recovery_retries =
      Number.isInteger(data.max_recovery_retries) && data.max_recovery_retries > 0
        ? data.max_recovery_retries
        : DEFAULT_MAX_RECOVERY_RETRIES;

    ledger._active_candidates = data._active_candidates ? { ...data._active_candidates } : {};
    ledger._known_candidates_by_ref = data._known_candidates_by_ref
      ? { ...data._known_candidates_by_ref }
      : {};
    ledger._verification_history = Array.isArray(data._verification_history)
      ? [...data._verification_history]
      : [];
    ledger._halo_review_history = Array.isArray(data._halo_review_history)
      ? [...data._halo_review_history]
      : [];
    if (ledger.integrated) {
      if (ledger.completed_milestones.length || ledger.final_gate?.verdict === "GO") {
        if (ledger.final_gate?.verdict !== "GO" ||
            !ledger.milestones.every(m => ledger.completed_milestones.includes(m.id))) {
          throw new InvariantViolationError("Partial completion or missing integrated GO");
        }
        // Validate persisted bindings here; live files are checked under the workspace lock.
        ledger.#validateFinalGate(ledger.final_gate, ledger.finalGateRequest(null));
      } else {
        ledger.#checkAccepted(null);
      }
    }

    return ledger;
  }

  static _instancesByPath = new Map();

  static getInstance(filePath) {
    if (!filePath || typeof filePath !== "string") return null;
    return LedgerKernel._instancesByPath.get(resolve(filePath)) || null;
  }

  static load(filePath) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("filePath must be a non-empty string");
    }
    const resolved = resolve(filePath);
    const content = readFileSync(resolved, "utf-8");
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new InvariantViolationError(`Failed to parse ledger JSON: ${err.message}`);
    }
    const ledger = LedgerKernel.fromJSON(parsed);
    LedgerKernel._instancesByPath.set(resolved, ledger);
    return ledger;
  }
}

export const AuthoritativeLedger = LedgerKernel;

function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function computeUsageRollup(stateOrUsage) {
  if (!stateOrUsage || typeof stateOrUsage !== "object" || Array.isArray(stateOrUsage)) {
    return null;
  }
  let usage;
  if ("usage" in stateOrUsage) {
    usage = stateOrUsage.usage;
  } else if ("milestones" in stateOrUsage || "plan_version" in stateOrUsage || "goal" in stateOrUsage) {
    return null;
  } else {
    usage = stateOrUsage;
  }

  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return null;
  }

  const result = {};
  let hasEntries = false;

  for (const [milestoneId, entries] of Object.entries(usage)) {
    if (!Array.isArray(entries) || entries.length === 0) {
      continue;
    }
    const roles = {};
    const declaredRoles = {};
    let declaredEntries = 0;
    let milestoneDurationMs = 0;
    let milestoneTokens = 0;
    let milestoneHasValidEntries = false;

    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const role = entry.role || "unknown";
      if (entry.verified === false || entry.source === "declared") {
        declaredEntries += 1;
        if (!declaredRoles[role]) declaredRoles[role] = { entries: 0 };
        declaredRoles[role].entries += 1;
        continue;
      }
      milestoneHasValidEntries = true;
      const durationMs = typeof entry.duration_ms === "number" && !isNaN(entry.duration_ms) ? entry.duration_ms : 0;
      let tokens = 0;
      if (entry.usage && typeof entry.usage === "object" && !Array.isArray(entry.usage)) {
        const total = tokenCount(entry.usage.total_tokens);
        if (total !== undefined) {
          tokens = total;
        } else {
          const input = tokenCount(entry.usage.input_tokens) ?? tokenCount(entry.usage.prompt_tokens);
          const output = tokenCount(entry.usage.output_tokens) ?? tokenCount(entry.usage.completion_tokens);
          tokens = (input ?? 0) + (output ?? 0);
        }
      }

      milestoneDurationMs += durationMs;
      milestoneTokens += tokens;

      if (!roles[role]) {
        roles[role] = { duration_ms: 0, total_duration_ms: 0, total_tokens: 0 };
      }
      roles[role].duration_ms += durationMs;
      roles[role].total_duration_ms += durationMs;
      roles[role].total_tokens += tokens;
    }

    if (!milestoneHasValidEntries && declaredEntries === 0) {
      continue;
    }

    hasEntries = true;
    const summary = {};
    if (milestoneHasValidEntries) {
      summary.roles = roles;
      summary.by_role = roles;
      summary.total_duration_ms = milestoneDurationMs;
      summary.duration_ms = milestoneDurationMs;
      summary.total_tokens = milestoneTokens;
      summary.total = {
        duration_ms: milestoneDurationMs,
        total_duration_ms: milestoneDurationMs,
        total_tokens: milestoneTokens,
      };
    }
    if (declaredEntries > 0) {
      summary.declared_unverified = { entries: declaredEntries, roles: declaredRoles };
    }
    result[milestoneId] = summary;
  }

  return hasEntries ? result : null;
}
