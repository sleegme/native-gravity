import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getRoleAuthority, normalizeRoleName, ROLE_AUTHORITY_TABLE, ROLE_POLICY_TABLE } from "../core/model-router.mjs";
import { buildLayer1Calibration } from "./model-calibration.mjs";

export const HALO_CALLERS = ROLE_AUTHORITY_TABLE["strix-halo"].allowedCallers;
export const HALO_VERDICTS = Object.freeze(["ACCEPT", "REVISE", "ESCALATE"]);
export const HYDROGEN_POLICY_FAMILY = "Gemini 4 Hydrogen";
export const HYDROGEN_LOCAL_SKILL_NAME = "agent-lib-snaps";

const HYDROGEN_LOCAL_SKILL_REL_URL = "../../.agents/skills/agent-lib-snaps/SKILL.md";
const FRONTMATTER_BLOCK = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)?/;

export const ROLE_DIRECTIVE_TABLE = Object.freeze({
  steamroller: Object.freeze({
    role: "steamroller",
    summary: "Interactive AGY orchestrator and LedgerKernel owner.",
    boundaries: Object.freeze([
      "Classify work into Track L (HALO_LIGHTWEIGHT), Track S, or Track M (ZEN_DURABLE).",
      "Manage dynamic model capability routing without expanding any role's authority.",
      "Only LedgerKernel, LightweightLog, and v1-compat mutate protected state/config paths.",
    ]),
  }),
  piledriver: Object.freeze({
    role: "piledriver",
    summary: "READ_ONLY bounded architect, milestone planner, and Tactical/Material replan advisor.",
    boundaries: Object.freeze([
      "Advisory only: never implement, delegate or adopt plans.",
    ]),
  }),
  bulldozer: Object.freeze({
    role: "bulldozer",
    summary: "Legacy ledger execution coordinator and recovery lead only.",
    boundaries: Object.freeze([
      "Coordinate Jaguar, Puma, Bobcat, and Strix Halo within the assigned milestone scope.",
      "General run_command access is governed across shell and file tools by hooks/shell-safety-guard.py.",
      "Never mutate .ntg/ledger.json, .ntg/ledger.json.lock, .ntg/lightweight-runs.jsonl, hooks.json, hooks/*.py, or plugin.json.",
      "Never invoke Zen or claim global project completion.",
    ]),
  }),
  bobcat: Object.freeze({
    role: "bobcat",
    summary: "Substantive implementation and local verification worker (Hydrogen Medium).",
    boundaries: Object.freeze([
      "Implement substantive feature code, API/stateful logic, bug fixes, and unit tests within scope.",
      "Implement and repair one milestone without delegation; the controller obtains Halo and final Zen review.",
      "Never mutate protected ledger, hook, or plugin paths.",
    ]),
  }),
  "strix-halo": Object.freeze({
    role: "strix-halo",
    summary: "READ_ONLY cross-caller implementation reviewer and quality advisor (Neon Medium, High when needed).",
    boundaries: Object.freeze([
      "Accept ReviewRequest from Steamroller (or legacy Bulldozer) only.",
      "Return ACCEPT | REVISE | ESCALATE. Echo candidate_id_or_run_id, reviewed_diff_digest, acceptance_criteria_digest and plan_version exactly. In evidence_basis report your own non-empty observations, not a copy of the submitted evidence.",
      "READ_ONLY: no edits, tests or delegation.",
    ]),
  }),
  jaguar: Object.freeze({
    role: "jaguar",
    summary: "READ_ONLY lightweight codebase scout (Gemini 4 Hydrogen Low).",
    boundaries: Object.freeze([
      "Locate symbols, definitions, and factual file ranges under Lightweight Worker Harness.",
      "Emit REROUTE_REQUIRED if deep cross-cutting reasoning beyond Hydrogen Low is needed.",
    ]),
  }),
  puma: Object.freeze({
    role: "puma",
    summary: "Separate lightweight mechanical, formatting, and config worker (Gemini 4 Hydrogen Low).",
    boundaries: Object.freeze([
      "Perform bounded mechanical, formatting, or config text edits only (no shell, no delegation).",
      "Emit REROUTE_REQUIRED to Bobcat if substantive code, state, API, or test logic is needed.",
    ]),
  }),
  zen: Object.freeze({
    role: "zen",
    summary: "Independent non-mutating summative verifier (Sonnet 5.5 High / Carbon High fallback).",
    boundaries: Object.freeze([
      "Enforced non-mutating across shell and file tools via NTG_ACTIVE_ROLE=zen.",
      "Return GO or NO-GO with criterion-linked OBSERVED evidence.",
    ]),
  }),
  instinct: Object.freeze({
    role: "instinct",
    summary: "READ_ONLY autonomous alternate-framing advisor (Opus 5.5 Low).",
    boundaries: Object.freeze([
      "Provide competing hypotheses and discriminating tests; never implement or adopt plans.",
    ]),
  }),
  navi: Object.freeze({
    role: "navi",
    summary: "Isolated Linux desktop observation and bounded GUI leaf (Neon Medium experimental, Carbon Medium fallback).",
    boundaries: Object.freeze([
      "Private per-process HOME with cu MCP only; return NEEDS_CONFIRMATION before external/irreversible actions.",
    ]),
  }),
});

export function requireHaloCaller(caller) {
  const normalizedCaller = normalizeRoleName(caller);
  if (!HALO_CALLERS.includes(normalizedCaller)) {
    throw new Error(
      `Invalid Strix Halo caller '${caller}': must be one of ${HALO_CALLERS.join(", ")}`
    );
  }
  return normalizedCaller;
}

/**
 * Builds and validates a unified caller-aware Strix Halo ReviewRequest.
 */
export function buildHaloReviewRequest({
  caller,
  candidate_id_or_run_id,
  reviewed_diff_digest,
  acceptance_criteria_digest,
  plan_version,
  evidence_basis,
  track = "M",
  acceptance_criteria = [],
  context_digest = null,
  escalate = false,
  high_risk = false,
  review_attempt = null,
  previous_verdict = null,
}) {
  const normalizedCaller = requireHaloCaller(caller);
  // plan_version 0 is valid; only absent/empty values are missing. Keep the
  // prior truthiness behavior for every other type.
  if (!candidate_id_or_run_id || !reviewed_diff_digest || !acceptance_criteria_digest ||
      (!plan_version && plan_version !== 0)) {
    throw new Error(
      "Halo ReviewRequest requires candidate_id_or_run_id, reviewed_diff_digest, acceptance_criteria_digest, and plan_version"
    );
  }
  return Object.freeze({
    caller: normalizedCaller,
    track,
    candidate_id_or_run_id,
    reviewed_diff_digest,
    acceptance_criteria_digest,
    plan_version,
    evidence_basis: evidence_basis ?? [],
    acceptance_criteria: [...acceptance_criteria],
    context_digest,
    ...(escalate ? { escalate: true } : {}),
    ...(high_risk ? { high_risk: true } : {}),
    ...(typeof review_attempt === "number" ? { review_attempt } : {}),
    ...(previous_verdict ? { previous_verdict } : {}),
  });
}

function isHydrogenPolicyFamily(policy) {
  return policy?.family === HYDROGEN_POLICY_FAMILY;
}

function readLocalSkillBody(skillPath) {
  try {
    const raw = readFileSync(skillPath, "utf8");
    const body = raw.replace(FRONTMATTER_BLOCK, "").trim();
    return body || null;
  } catch {
    return null;
  }
}

/**
 * Composes Layer 1 + Layer 2 + optional Layer 3 digest into a structured harness envelope,
 * attaching local skills scoped by the role's resolved policy family.
 */
export function composeModelAwareHarness({
  role,
  bobcatAccess,
  modelSlug,
  contextDigest = null,
  track = null,
  localSkillPath = null,
}) {
  const normalized = normalizeRoleName(role);
  const authority = ROLE_AUTHORITY_TABLE[normalized] && getRoleAuthority(normalized, { bobcatAccess });
  const directive = ROLE_DIRECTIVE_TABLE[normalized];
  if (!authority || !directive) {
    throw new Error(`Unknown harness role '${role}'`);
  }
  const policy = ROLE_POLICY_TABLE[normalized];
  const { measuredSection, ...layer1 } = buildLayer1Calibration(
    modelSlug || policy?.family || authority.harnessTier
  );

  const promptSections = [
    ...(measuredSection ? [measuredSection] : []),
    ...(authority.searchOnly ? ["Use read_file or run_command for file inspection only (ls, cat, head, tail, wc, grep, rg, git ls-files, git diff HEAD, git show, git log, git status, git blame, git grep). No tests, writes, scripts or delegation."] : []),
    ...(normalized === "bobcat" && !authority.canRunCommand
      ? [`${authority.readOnly ? "Read only, no edits." : "Mechanical edits only."} No shell or delegation. Return REROUTE_REQUIRED if insufficient.`]
      : []),
    `## Model Calibration (${layer1.family})\n${layer1.directives.map((d) => `- ${d}`).join("\n")}`,
    `## Role Directives (${normalized})\n${authority.readOnly && normalized === "bobcat" ? "Read-only discovery only." : [directive.summary, ...directive.boundaries].join("\n")}`,
  ];

  if (isHydrogenPolicyFamily(policy)) {
    const skillPath =
      localSkillPath ?? fileURLToPath(new URL(HYDROGEN_LOCAL_SKILL_REL_URL, import.meta.url));
    const skillBody = readLocalSkillBody(skillPath);
    if (skillBody) {
      promptSections.push(`## Local skill: ${HYDROGEN_LOCAL_SKILL_NAME}\n\n${skillBody}`);
    }
  }

  const prompt = promptSections.join("\n\n");

  return Object.freeze({
    layer1,
    layer2: Object.freeze({
      role: normalized,
      summary: directive.summary,
      boundaries: directive.boundaries,
      authority,
      ...(track ? { track } : {}),
    }),
    layer3: contextDigest ?? null,
    prompt,
  });
}
