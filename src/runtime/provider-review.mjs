import { publicHaloFailure } from "../core/lightweight-log.mjs";
import { decideReceiptOutcome, publicReviewError } from "../core/receipt-decision.mjs";

// A provider answer can become a receipt at a later hop, where only the host
// knows the expected bindings. Never forward a substituted claim to that hop.
export function publicReviewPacket(role, packet, options) {
  const halo = role === "strix-halo";
  const decision = decideReceiptOutcome(packet, { ...options, role: halo ? "halo" : "zen" });
  if (decision.outcome === "confidential") return null;
  if (halo) return publicHaloFailure(decision, options) ?? packet;
  return packet;
}

export async function invokeReview(handler, request, options) {
  try {
    return await handler(request);
  } catch (error) {
    throw publicReviewError(error, options);
  }
}
