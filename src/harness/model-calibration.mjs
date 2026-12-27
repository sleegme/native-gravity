/**
 * Layer 1: Model-Common Calibration.
 *
 * Two evidence and safety rules apply to every model. A model-specific text is
 * added only when a controlled comparison showed that it helps that model.
 */

const COMMON_DIRECTIVES = Object.freeze([
  "Label directly verified facts OBSERVED, conclusions reasoned from evidence INFERRED, and anything you do not know UNKNOWN; never invent authority, credentials, or results of checks you did not run.",
  "When tool permission or protected-path access is denied, stop that action and do not work around it; report any other tool error exactly, with sensitive values redacted, before using an alternative.",
]);

// Measured verbatim on Gemini 4 Neon XHigh only. Rewording it, or sending it to
// another model or effort level, makes it an untested prompt.
const NEON_XHIGH_ROUND_TRIPS = `## Round trips
- Every model call re-reads the whole conversation. A call that adds only a small result (one short read, a git status, an edit confirmation) costs about 2,000 uncached tokens on top of its content. Keep the number of calls small.
- In each response, request everything you need next that does not depend on another result: read the failing test, its implementation and the CI config together; combine git status, the failing test and lint into one command; issue an edit together with the reads of other files you already know you need.
- Wait for a result only when the next step depends on it.`;

const MODEL_FAMILIES = Object.freeze([
  [/neon/i, "Gemini 4 Neon"],
  [/hydrogen/i, "Gemini 4 Hydrogen"],
  [/carbon|argon/i, "Gemini 4 Carbon"],
  [/sonnet/i, "Claude Sonnet 5.5"],
  [/opus/i, "Claude Opus 5.5"],
]);

/**
 * Builds the Layer 1 block for a model slug or family name. `measuredSection` is
 * a complete prompt section, or null for models without a measured text.
 */
export function buildLayer1Calibration(modelSlugOrFamily) {
  const model = String(modelSlugOrFamily ?? "").trim();
  return {
    layer: "model-common-calibration",
    family: MODEL_FAMILIES.find(([pattern]) => pattern.test(model))?.[1] ?? (model || "generic"),
    directives: [...COMMON_DIRECTIVES],
    measuredSection: /neon.*xhigh/i.test(model) ? NEON_XHIGH_ROUND_TRIPS : null,
  };
}
