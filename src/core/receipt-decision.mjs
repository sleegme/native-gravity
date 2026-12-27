import { isDeepStrictEqual } from "node:util";
import { isFailedChildStatus } from "./child-status.mjs";
import { LedgerIntegrityError } from "./lock-manager.mjs";
import { hasStudioApiKey } from "./studio-config.mjs";
import { redactStructuredValue } from "./studio-tool-adapter.mjs";
import { redactDiagnosticValue } from "../../scripts/telemetry.mjs";

const roles = {
  halo: { label: "Halo review", success: "ACCEPT", negative: ["REVISE", "ESCALATE"] },
  zen: { label: "Zen verdict", success: "GO", negative: ["NO-GO"] },
};
const fields = [
  "caller", "milestone_id", "plan_version", "candidate_id_or_run_id", "reviewed_diff_digest",
  "acceptance_criteria_digest", "result_ref", "delivered_tree_digest", "run_id",
];
const aliases = { milestoneId: "milestone_id", planVersion: "plan_version", resultRef: "result_ref" };
const bindingKeys = [...fields, ...Object.keys(aliases)];
const acceptedMaps = ["accepted_results", "accepted_files"];
const finalFields = new Set([
  ...bindingKeys, ...acceptedMaps, "verdict", "verification_evidence",
  "repair_needs", "repair_milestones", "findings", "reason", "timestamp", "is_stale",
  "response", "packet", "ok", "status", "usage", "slug", "duration_ms", "provider",
  "fallback_from", "fallback_reason", "fallback_from_slug",
]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Provider framing is never an alternate source of a verdict or binding.
export function isReceiptTransport(value) {
  return isObject(value) && Object.hasOwn(value, "response") &&
    (value.status === "SUCCESS" || (value.status === undefined && value.ok === true)) &&
    value.ok !== false && value.is_stale !== true &&
    !["verdict", "packet", "evidence_basis", "verification_evidence", ...bindingKeys, ...acceptedMaps]
      .some(key => Object.hasOwn(value, key));
}

function decode(input) {
  if (typeof input !== "string") return input;
  try { return JSON.parse(input); } catch { return null; }
}

// Only the root transport may supply authority. Descendants are inspected for
// vetoes, not recursively unwrapped into a replacement receipt. Bound work as
// well as depth: a DAG can have exponentially many paths without a cycle.
function inspect(root) {
  const nodes = [];
  const seen = new WeakSet();
  let malformed = false;
  let limit;
  function visit(value, depth) {
    if (!isObject(value)) { malformed = true; return; }
    if (depth > 64 || nodes.length >= 256) { limit = "excessive nested response"; return; }
    if (seen.has(value)) { limit = "circular nested response"; return; }
    seen.add(value);
    nodes.push(value);
    for (const key of ["response", "packet"]) {
      if (Object.hasOwn(value, key)) visit(decode(value[key]), depth + 1);
    }
    seen.delete(value);
  }
  visit(root, 0);
  return { nodes, malformed, limit };
}

// Scan the wire object AND decoded JSON descendants. Compare strings, not
// whole copies: repeated references in a callback need not be cycles.
export function confidential(value, options) {
  if (!hasStudioApiKey(options) && !hasStudioApiKey()) return false;
  let changed = false;
  redactDiagnosticValue(value, text => {
    changed ||= redactStructuredValue(text, options) !== text;
    return text;
  });
  return changed;
}

// A callback can reject before there is a packet to inspect. Keep clean
// errors (including retry and integrity signals) intact. Do not attach a
// confidential original as cause: Node prints it in uncaught diagnostics.
export function confidentialError(error, options) {
  const details = [error];
  const seen = new Set();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    details.push(current.name, current.message, current.stack, current.cause);
  }
  return confidential(details, options);
}

export function publicReviewError(error, options) {
  if (!confidentialError(error, options)) return error;
  if (error instanceof LedgerIntegrityError) return new LedgerIntegrityError("Ledger integrity violation during review");
  return new Error("Review refused: confidential callback error");
}

// `valid` means a recordable verdict, not success. In particular a current
// REVISE may be recorded but can never authorize progress.
export function decideReceiptOutcome(value, options = {}) {
  const { role = "halo", expected = {}, handler = false, deferEchoBinding = false } = options;
  const { label, success, negative } = roles[role];
  const transport = isReceiptTransport(value);
  // Older runner adapters repeat the verdict beside transport accounting.
  // Only an exact echo with no binding or flags can use the inner receipt.
  let echoed;
  if (role === "halo" && value?.ok === true && value.verdict === success) {
    const { verdict, ...envelope } = value;
    if (isReceiptTransport(envelope)) {
      const decoded = decode(envelope.response);
      if (decoded?.verdict === verdict) echoed = decoded;
    }
  }
  const adapter = handler && isObject(value) && Object.keys(value).length === 1 &&
    Object.hasOwn(value, "packet");
  const receipt = transport ? decode(value.response) : adapter ? value.packet : echoed ?? value;
  const { nodes, malformed, limit } = inspect(receipt);
  const verdict = receipt?.verdict;
  const nested = nodes.slice(1);
  const disagreement = nested.find(node => node.verdict !== undefined && node.verdict !== verdict);
  const conflict = Boolean(disagreement || nested.some(node =>
    node.status !== undefined && !isReceiptTransport(node) && node.status !== receipt.status));
  const result = (outcome, reason, extra) => ({
    receipt, packet: receipt, verdict, outcome, reason, valid: false, failedStatus: null,
    conflict, echoed: Boolean(echoed), unwrapped: transport || Boolean(echoed) || adapter, ...extra,
  });
  const failed = nodes.find(node => isFailedChildStatus(node.status));
  // Only a confirmed Halo failure or incomplete inspection may leave as a
  // diagnostic copy. Never quote or bind a substituted claim, even on error.
  if ((role !== "halo" || (!limit && !failed)) && confidential([value, ...nodes], options)) {
    return result("confidential", `${label} refused: confidential review data`, {
      receipt: null, packet: null, verdict: undefined,
    });
  }
  if (limit) return result("uninspected", limit, { conflict: true, failedStatus: "NEEDS_INSPECTION" });
  if (failed) {
    return result("failed_status", `${label} child status '${failed.status}' is a failed review`, {
      failedStatus: failed.status, packet: failed,
    });
  }
  if (nodes.some(node => node.is_stale === true)) {
    return result("stale", `${label} is marked STALE`, { conflict: nested.some(node => node.is_stale === true) || conflict });
  }
  const rejected = negative.includes(verdict);
  if (nodes.some(node => node.ok === false) && !(role === "halo" && rejected)) {
    return result("ok_false", `${label} is marked failed`, { conflict: conflict || receipt.ok !== false });
  }
  if (malformed) {
    const reason = role === "zen" && !isObject(receipt) ? "zen packet has no explicit GO or NO-GO verdict"
      : `${label} contains an invalid response or packet`;
    return result("transport_error", reason, {
      transportError: "INVALID_RESPONSE_FORMAT", conflict: true,
    });
  }
  if (verdict !== success && !rejected) {
    const reason = Object.hasOwn(receipt, "packet") ? `${label} requires a verdict; packet-only input is not a receipt`
      : role === "zen" ? "zen packet has no explicit GO or NO-GO verdict"
      : `Invalid Halo verdict '${verdict}'`;
    return result("invalid", reason);
  }
  if (echoed && !deferEchoBinding) {
    if (!receipt.milestone_id || !expected.reviewed_diff_digest || !expected.acceptance_criteria_digest ||
        (expected.track !== "L" && !expected.delivered_tree_digest)) {
      return result("invalid", "Halo echo requires a milestone_id and host digests");
    }
    if (expected.track === "L" && !isDeepStrictEqual(receipt.evidence_basis, expected.evidence_basis)) {
      return result("mismatch", "Halo echo evidence_basis changed after review (STALE)");
    }
  }

  // Compare every supplied identity, including aliases, before a caller can
  // fill an omitted identity or replace model observations with host evidence.
  const binding = role === "zen" ? { caller: "steamroller", ...expected } : expected;
  const final = role === "zen" && (expected.milestone_id === "@final" ||
    nodes.some(node => (node.milestone_id ?? node.milestoneId) === "@final"));
  // Host expectations and model claims have different lifetimes. Carry the
  // latter through every adapter, even when this hop lacks the host value.
  const claims = {};
  if (final) {
    const all = transport ? [value, ...nodes] : nodes;
    const unknown = all.flatMap(node => Object.keys(node).filter(key => !finalFields.has(key)));
    if (unknown.length) {
      return result("invalid", `Unknown final gate field(s): ${unknown.map(key => `'${key}'`).join(", ")}`);
    }
  }
  for (const node of nodes) {
    for (const field of acceptedMaps) {
      if (!Object.hasOwn(node, field)) continue;
      if (!final || !isObject(node[field]) ||
          (Object.hasOwn(binding, field) && !isDeepStrictEqual(node[field], binding[field])) ||
          (Object.hasOwn(claims, field) && !isDeepStrictEqual(node[field], claims[field]))) {
        return result("mismatch", `${label} '${field}' conflicts with accepted work`, { conflict: true, mismatch: field });
      }
      claims[field] = node[field];
    }
    // The outer evidence is checked against the host at admission. A fresh
    // answer has observations instead; neither kind may contradict itself.
    if (role === "halo" && node !== receipt && Object.hasOwn(node, "evidence_basis") &&
        !isDeepStrictEqual(node.evidence_basis, receipt.evidence_basis)) {
      return result("mismatch", "Halo review evidence_basis changed after review (STALE)",
        { conflict: true, mismatch: "evidence_basis" });
    }
    for (const key of bindingKeys) {
      if (!Object.hasOwn(node, key)) continue;
      const field = aliases[key] ?? key;
      const claimed = Object.hasOwn(claims, field);
      const current = claimed ? claims[field] : binding[field];
      if ((claimed || current != null) && node[key] !== current) {
        return result("mismatch", `${label} '${field}' (${node[key]}) does not match current '${current}' (STALE)`,
          { conflict: conflict || node !== receipt, mismatch: field });
      }
      claims[field] = node[key];
    }
  }
  if (conflict && !rejected) {
    return result("conflict", `${label} '${verdict}' carries a conflicting nested response`, {
      verdict: negative.includes(disagreement?.verdict) ? disagreement.verdict : undefined,
    });
  }
  const { response: _response, packet: _packet, ...packet } = receipt;
  return result(rejected ? "verdict" : "accept",
    rejected ? `${label} is '${verdict}', not '${success}'` : undefined, { valid: true, packet: { ...packet, ...claims } });
}

export function zenReceipt(value, ErrorClass = Error, StaleError = ErrorClass, expected = {}, { apiKey, env } = {}) {
  const decision = decideReceiptOutcome(value, { role: "zen", expected, apiKey, env });
  if (!decision.valid) {
    const Failure = decision.outcome === "stale" ? StaleError : ErrorClass;
    throw new Failure(decision.reason);
  }
  return decision.packet;
}
