// Single source of truth for child-reported failure statuses. Kept free of
// imports so the core ledger/log modules and the runtime adapters can share it
// without creating a circular dependency.
export const FAILED_CHILD_STATUSES = new Set([
  "BLOCKED",
  "NEEDS_INSPECTION",
  "NEEDS_DEEP",
  "REROUTE_REQUIRED",
  "FAILED",
  "ERROR",
  "COMPLETED",
  "INVALID_WORKER_RESULT",
  "NO-GO",
  "CANCELLED",
  "CANCELED",
]);

// A child may report its own failure inside an otherwise valid receipt. That
// is not a successful assist/finish result, even though transport and
// registration checks passed.
export function isFailedChildStatus(status) {
  if (typeof status !== "string" || !status.trim()) return false;
  const normalized = status.trim().toUpperCase();
  if (normalized === "DONE" || normalized === "READY") return false;
  return FAILED_CHILD_STATUSES.has(normalized) || normalized.startsWith("PLANNING_");
}

