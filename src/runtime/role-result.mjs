import { parseResponsePacket } from "../../scripts/runner.mjs";
import { isFailedChildStatus } from "../core/child-status.mjs";
import { redactReview } from "../core/lightweight-log.mjs";
import { LedgerIntegrityError } from "../core/lock-manager.mjs";
import { confidential, confidentialError, isReceiptTransport } from "../core/receipt-decision.mjs";
import { hasStudioApiKey } from "../core/studio-config.mjs";
import { redactStructuredValue } from "../core/studio-tool-adapter.mjs";
import { publicReviewPacket } from "./provider-review.mjs";
import { hasBlockingProse } from "./planning-prose.mjs";

// Only descriptive fields may be substituted. In particular a changed path,
// binding, delegation, coverage table or embedded receipt must never reach
// validation as a different claim.
const feedback = new Set([
  "reason", "message", "note", "notes", "summary", "recommendation", "advice", "risks",
  "details", "diagnostics", "output", "observations", "hypotheses", "unknowns",
  "defects", "plan_defects", "blocking_risks", "blockers", "escalation_needs",
  "unresolved_unknowns", "scope_deviations", "findings", "facts", "edits",
  "verification_evidence", "usage", "slug", "model", "provider", "fallback_from",
  "fallback_from_slug", "fallback_reason", "duration_ms", "raw", "stderr", "stdout",
]);

export class ConfidentialResultError extends Error {
  constructor() {
    super("Role result refused: confidential claim");
    this.code = "CONFIDENTIAL_RESULT";
  }
}

export function publicRolePacket(packet, options) {
  if (isFailedChildStatus(packet?.status)) {
    const failure = redactReview(packet, options);
    if (!isFailedChildStatus(failure.status) || ["milestone_id", "plan_version", "reroute_to"]
      .some(key => failure[key] !== packet[key])) throw new ConfidentialResultError();
    return failure;
  }
  if (!confidential(packet, options)) return packet;
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
    throw new ConfidentialResultError();
  }
  const result = { ...packet };
  for (const [key, value] of Object.entries(packet)) {
    if (confidential(key, options)) throw new ConfidentialResultError();
    if (!confidential(value, options)) continue;
    if (!feedback.has(key)) throw new ConfidentialResultError();
    // READY normalization also promotes findings and edits to evidence.
    if (["verification_evidence", "facts", "findings", "edits"].includes(key)) {
      for (const row of [value].flat()) {
        if (confidential([row?.criterion, row?.classification], options)) throw new ConfidentialResultError();
      }
      // Fresh reviewers see the safe evidence. A prior receipt cannot be
      // rebound to a literal "[redacted]" in place of the original evidence.
      result.redacted_evidence = true;
    }
    if ((key === "recommendation" || key === "summary") && hasBlockingProse(value)) {
      // These are inspected for blocking prose. Substitution must not hide
      // a veto and implicitly permit automatic execution.
      result.recommend_replan = true;
    }
    result[key] = redactStructuredValue(value, options);
  }
  return result;
}

// Keep clean wire bytes (including narration). Never edit a serialized
// packet before parsing: that can change which fields or paths are valid.
function publicRoleText(text, options) {
  if (!hasStudioApiKey(options) && !hasStudioApiKey()) return text;
  const parsed = parseResponsePacket({ ok: true, response: text });
  if (!parsed.ok) {
    const masked = redactStructuredValue(text, options);
    if (masked !== text && parseResponsePacket({ ok: true, response: masked }).ok) {
      throw new ConfidentialResultError();
    }
    return masked;
  }
  const packet = publicRolePacket(parsed.packet, options);
  return packet === parsed.packet && !confidential(text, options) ? text : JSON.stringify(packet);
}

export function publicTransport(role, result, options) {
  if (!result.ok || typeof result.response !== "string") return redactStructuredValue(result, options);
  const { response, raw, ...metadata } = result;
  const safe = redactStructuredValue(metadata, options);
  const review = role === "zen" || role === "strix-halo";
  try {
    if (review) {
      const parsed = parseResponsePacket({ ok: true, response });
      const packet = parsed.ok && publicReviewPacket(role, parsed.packet, options);
      if (packet && packet !== parsed.packet) safe.response = JSON.stringify(packet);
      else if (confidential(response, options) || (parsed.ok && !packet)) throw new ConfidentialResultError();
      else safe.response = response;
    } else {
      safe.response = publicRoleText(response, options);
    }
    if (raw) safe.raw = { ...redactStructuredValue(raw, options), response: safe.response };
    return safe;
  } catch (error) {
    if (!(error instanceof ConfidentialResultError)) throw error;
    return { ...safe, ok: false, error: review ? "CONFIDENTIAL_REVIEW" : error.code,
      message: review ? "Review refused: confidential provider response." : error.message };
  }
}

export function publicRoleError(error, options) {
  if (!confidentialError(error, options)) return error;
  const message = redactStructuredValue(String(error?.message ?? error), options);
  const safe = error instanceof LedgerIntegrityError ? new LedgerIntegrityError(message) : new Error(message);
  // Keep transport classification, salvage and no-replay signals, not the
  // original stack, cause or spawn arguments (which can include the prompt).
  for (const key of ["name", "code", "error", "provider", "invocationOutput", "failedStep",
    "requires_state_aware_handoff", "fallback_provider", "fallback_studio_model", "handoff_hint"]) {
    if (error?.[key] !== undefined) safe[key] = redactStructuredValue(error[key], options);
  }
  return safe;
}

// AGY dispatch is synchronous; Studio dispatch returns a promise. Preserve
// that public distinction and handle a rejected provider at either boundary.
export function invokeProvider(dispatch, options) {
  try {
    const result = dispatch();
    return result instanceof Promise ? result.catch(error => { throw publicRoleError(error, options); }) : result;
  } catch (error) {
    throw publicRoleError(error, options);
  }
}

export function publicRoleResult(result, options) {
  if (typeof result === "string") return publicRoleText(result, options);
  if (result?.ok === false && !isFailedChildStatus(result.status)) return redactStructuredValue(result, options);
  const workerEnvelope = result?.ok === true && Object.hasOwn(result, "response") &&
    !Object.hasOwn(result, "status") && !Object.hasOwn(result, "verdict");
  if (!workerEnvelope && !isReceiptTransport(result)) return publicRolePacket(result, options);
  const { response, ...metadata } = result;
  return { ...publicRolePacket(metadata, options), response: typeof response === "string"
    ? publicRoleText(response, options) : publicRolePacket(response, options) };
}

export async function invokeRoleResult(invoke, options) {
  try {
    return publicRoleResult(await invoke(), options);
  } catch (error) {
    throw publicRoleError(error, options);
  }
}
