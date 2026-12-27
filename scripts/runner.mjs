import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import { withNaviHome } from "./navi.mjs";
import {
  AuthorityExpansionError,
  EXCLUDED_DEFAULT_MODELS,
  ModelRouter,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
  ROLE_AUTHORITY_TABLE,
  ROLE_POLICY_TABLE,
  STUDIO_UNSUPPORTED_ROLES,
  StudioConfigError,
  UnknownProviderError,
  UnresolvedModelSlugError,
  VALID_PROVIDERS,
  assertNoAuthorityExpansion,
  bobcatAccess,
  clearModelCatalogCache,
  getRoleAuthority,
  getStudioCredentialStatus,
  hasStudioApiKey,
  isStudioSupportedRole,
  listInstalledModels,
  matchesPolicy,
  normalizeProvider,
  normalizeRoleName,
  parseInstalledModels,
  realAgyRefusalUnderNodeTest,
  redactStudioKey,
  resolveNextPriorityCandidate,
  resolvePriorityCandidateSlugs,
  resolveProvider,
  resolveRouteForProvider,
  resolveSlug as resolveRouterSlug,
  resolveStudioModel,
  resolveStudioRoute,
  validateDynamicOverride,
} from "../src/core/model-router.mjs";
import { invokeStudio } from "./studio-runner.mjs";
import { isReceiptTransport } from "../src/core/receipt-decision.mjs";
import { invokeProvider, publicTransport } from "../src/runtime/role-result.mjs";
import { redactStructuredValue } from "../src/core/studio-tool-adapter.mjs";

// Explicitly bounded to the runner roles; native specialists stay native.
const ROLE_BODY_ROLES = Object.freeze(["steamroller", "piledriver", "bulldozer", "instinct", "navi"]);
// Zen is not runner-supervised: ntg-vnext invokes it natively, outside the
// supervisor's role packets.
const NATIVE_ROLE_BODY_ROLES = Object.freeze(["zen", "strix-halo", "bobcat", "jaguar", "puma"]);
const RUNNER_DIR = dirname(fileURLToPath(import.meta.url));

/** Leading AGY frontmatter block of a role file (its metadata, not prompt text). */
const FRONTMATTER_BLOCK = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)?/;

export {
  AuthorityExpansionError,
  EXCLUDED_DEFAULT_MODELS,
  ModelRouter,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
  ROLE_AUTHORITY_TABLE,
  ROLE_POLICY_TABLE,
  STUDIO_UNSUPPORTED_ROLES,
  StudioConfigError,
  UnknownProviderError,
  UnresolvedModelSlugError,
  VALID_PROVIDERS,
  assertNoAuthorityExpansion,
  clearModelCatalogCache,
  getRoleAuthority,
  getStudioCredentialStatus,
  hasStudioApiKey,
  isStudioSupportedRole,
  listInstalledModels,
  matchesPolicy,
  normalizeProvider,
  parseInstalledModels,
  realAgyRefusalUnderNodeTest,
  redactStudioKey,
  resolveProvider,
  resolveRouteForProvider,
  resolveStudioModel,
  resolveStudioRoute,
  validateDynamicOverride,
};

/**
 * Returns true ONLY for strictly read-only, side-effect-free, at most search-only,
 * non-ledger-writing, undelegating, non-desktop-leaf roles (`piledriver`,
 * `strix-halo`, `jaguar`, `instinct`). Only these roles are eligible for
 * transparent runtime quota failover; effectful or delegating roles
 * (`bulldozer`, `steamroller`, `bobcat`, `puma`, `zen`, `navi`) must never
 * be blindly replayed across providers.
 */
export function isStrictlyReadOnlyRole(role, opts = {}) {
  const normalized = normalizeRoleName(role);
  const authority = ROLE_AUTHORITY_TABLE[normalized] && getRoleAuthority(normalized, opts);
  return Boolean(
    authority &&
    authority.readOnly === true &&
    !authority.canMutateProjectFiles &&
    (!authority.canRunCommand || authority.searchOnly === true) &&
    !authority.canWriteLedger &&
    Array.isArray(authority.allowedDelegations) &&
    authority.allowedDelegations.length === 0 &&
    authority.harnessTier !== "desktop-leaf"
  );
}

/**
 * Normalizes Google AI Studio `usageMetadata` to preserve Gemini fields
 * (`promptTokenCount`, `candidatesTokenCount`, `totalTokenCount`) while adding
 * canonical ledger rollup fields (`input_tokens`, `output_tokens`, `total_tokens`).
 */
export function normalizeStudioUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const normalized = { ...usage };
  if (
    typeof usage.promptTokenCount === "number" &&
    Number.isFinite(usage.promptTokenCount) &&
    normalized.input_tokens === undefined
  ) {
    normalized.input_tokens = usage.promptTokenCount;
  }
  if (
    typeof usage.candidatesTokenCount === "number" &&
    Number.isFinite(usage.candidatesTokenCount) &&
    normalized.output_tokens === undefined
  ) {
    normalized.output_tokens = usage.candidatesTokenCount;
  }
  if (
    typeof usage.totalTokenCount === "number" &&
    Number.isFinite(usage.totalTokenCount) &&
    normalized.total_tokens === undefined
  ) {
    normalized.total_tokens = usage.totalTokenCount;
  }
  return normalized;
}

/**
 * @deprecated Hard-coded slug lookup table is removed as the primary lookup.
 * Model slugs are resolved at runtime against installed AGY surface via ROLE_POLICY_TABLE.
 */
export const ROLE_MODEL_TABLE = Object.freeze({});

// =============================================================================
// Stage 0 Argon quota circuit breaker (NTG subagent redesign 2026-11-08, §4)
// =============================================================================

/** Provider-agnostic exhausted-quota marker (Carbon/Argon reports "Individual quota reached…"). */
export const QUOTA_EXHAUSTED_RE = /RESOURCE_EXHAUSTED|Individual quota reached/i;
const RESETS_IN_RE = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i;

/** True for slugs of the scarce per-user Gemini 4 Carbon (formerly Argon) pool. */
export function isArgonSlug(slug) {
  return /argon|carbon/i.test(String(slug ?? ""));
}

/**
 * Parses an agy "Resets in 152h49m19s" suffix into seconds, or null.
 *
 * @param {string} text - Combined stderr/stdout of the failing invocation
 * @returns {number | null}
 */
export function parseQuotaResetSeconds(text) {
  const match = RESETS_IN_RE.exec(String(text ?? ""));
  if (!match) return null;
  const [, h, m, s] = match;
  if (h === undefined && m === undefined && s === undefined) return null;
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

/** Plain-Korean duration, e.g. "2일 3시간", "2시간 30분", "45초". */
export function formatDurationKo(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "알 수 없는 시간";
  if (seconds < 60) return `${Math.round(seconds)}초`;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts = [];
  if (days) parts.push(`${days}일`);
  if (hours) parts.push(`${hours}시간`);
  if (minutes) parts.push(`${minutes}분`);
  if (parts.length === 0) parts.push('1시간 미만');
  return parts.join(" ");
}

/** Run-scoped breaker state; one process (one `ntg-vnext` invocation). */
const argonBreaker = { tripped: false, seat: null, slug: null, reset_seconds: null, tripped_at: null };

export function argonQuotaBreakerState() {
  return { ...argonBreaker };
}

/** Test seam: restores the pristine breaker between cases. */
export function resetArgonQuotaBreaker() {
  Object.assign(argonBreaker, { tripped: false, seat: null, slug: null, reset_seconds: null, tripped_at: null });
}

/** The one plain status line printed when the breaker trips (§4 mechanics). */
export function argonQuotaNotice(state) {
  const reset = state?.reset_seconds != null
    ? `복구까지 약 ${formatDurationKo(state.reset_seconds)} 남음`
    : "복구 시점을 agy가 알려주지 않았습니다";
  return `ntg: 고급 모델(Carbon) 한도 소진 — ${state?.seat ?? "carbon"} 호출이 막혔습니다(${reset}). 이 실행에서는 Carbon 모델을 더 시도하지 않습니다.`;
}

/**
 * Marks the Carbon/Argon scarce pool unavailable for the rest of this run. Only
 * the first trip prints the plain notice; later seats are refused without a call.
 *
 * @param {{ seat?: string, slug?: string, text?: string }} parts
 * @returns {object} Final breaker state
 */
export function tripArgonQuotaBreaker({ seat, slug, text } = {}) {
  if (!argonBreaker.tripped) {
    argonBreaker.tripped = true;
    argonBreaker.seat = seat ?? slug ?? "carbon";
    argonBreaker.slug = slug ?? null;
    argonBreaker.reset_seconds = parseQuotaResetSeconds(text);
    argonBreaker.tripped_at = new Date().toISOString();
    process.stderr.write(`${argonQuotaNotice(argonQuotaBreakerState())}\n`);
  }
  return argonQuotaBreakerState();
}

/** True when the breaker already refuses this (Carbon/Argon) slug without a call. */
export function argonBreakerBlocksSlug(slug) {
  return argonBreaker.tripped && isArgonSlug(slug);
}

export class InvalidHandoffPacketError extends Error {
  constructor(message, details = {}) {
    super(message || "Invalid handoff packet");
    this.name = "InvalidHandoffPacketError";
    this.ok = false;
    this.error = "INVALID_HANDOFF_PACKET";
    if (details && typeof details === "object") {
      Object.assign(this, details);
    }
  }
}

export class InvalidResponseFormatError extends Error {
  constructor(role, error = "INVALID_RESPONSE_FORMAT") {
    super(`${role} invocation failed: ${error}`);
    this.name = "InvalidResponseFormatError";
    this.ok = false;
    this.error = error;
    this.role = role;
  }
}

export class RoleBodyError extends Error {
  constructor(role, error, message) {
    super(message);
    this.name = "RoleBodyError";
    this.ok = false;
    this.error = error;
    this.role = role;
  }
}

/**
 * Reads and validates one shipped role file as Markdown, without interpreting
 * AGY frontmatter. Directory precedence: roleBodyDir, opts.env.NTG_ROLE_BODY_DIR,
 * process env, then ../agents relative to this module. Relative overrides also
 * use RUNNER_DIR, never the invocation cwd. Missing/invalid files never fall
 * back to defaults.
 */
function readRoleBody(role, opts = {}) {
  try {
    const directory = opts.roleBodyDir ?? opts.env?.NTG_ROLE_BODY_DIR ??
      process.env.NTG_ROLE_BODY_DIR ?? "../agents";
    if (typeof directory !== "string" || !directory.trim()) {
      throw new Error("Role body directory must be a non-empty path string");
    }
    const path = resolve(RUNNER_DIR, directory, `${role}.md`);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    if (!body.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) {
      throw new Error("Role body must contain non-empty UTF-8 Markdown without non-text control characters");
    }
    return body.trim();
  } catch (err) {
    throw new RoleBodyError(
      role,
      err.code === "ENOENT" ? "ROLE_BODY_MISSING" : "ROLE_BODY_INVALID",
      `Cannot load role body for "${role}": ${err.message}`
    );
  }
}

function normalizedRole(role) {
  return normalizeRoleName(role);
}

function loadRoleBody(role, opts) {
  const normalized = normalizedRole(role);
  if (!ROLE_BODY_ROLES.includes(normalized)) {
    throw new UnresolvedModelSlugError(role, `Unknown runner role: "${role}".`);
  }
  return readRoleBody(normalized, opts);
}

/**
 * Loads a natively invoked role body (Zen) for a prompt the runner does not
 * compose. The AGY frontmatter block is stripped: the body is prepended to a
 * native invocation, not a runner packet, and frontmatter keys are not prompt
 * text. Directory precedence and fail-closed validation match loadRoleBody.
 *
 * @param {string} role - Native role name
 * @param {object} [opts] - roleBodyDir / env options (see readRoleBody)
 * @returns {string} Role body without frontmatter
 */
export function loadNativeRoleBody(role, opts = {}) {
  const normalized = normalizedRole(role);
  if (!NATIVE_ROLE_BODY_ROLES.includes(normalized)) {
    throw new UnresolvedModelSlugError(role, `Unknown native role: "${role}".`);
  }
  return readRoleBody(normalized, opts).replace(FRONTMATTER_BLOCK, "").trim();
}

/**
 * Resolves a role name to its exact AGY model slug via NTG 2.0 ModelRouter,
 * preserving Windows Navi private-home model discovery.
 */
export function resolveSlug(role, opts = {}) {
  const normalized = normalizedRole(role);
  if (normalized === "navi" && process.platform === "win32" && !opts.installedModels && !opts.discoverModels) {
    return resolveRouterSlug(role, {
      ...opts,
      discoverModels: (innerOpts) =>
        withNaviHome(innerOpts, (env, prefix, windows) =>
          listInstalledModels({
            ...innerOpts,
            env,
            agyPath: windows.agyPath,
            naviSpawn: windows.spawn,
          })
        ),
    });
  }
  return resolveRouterSlug(role, opts);
}

/**
 * Composes a deterministic bounded prompt from the role body and handoff packet.
 * Enforces packet contract and strictly forbids raw conversational state.
 *
 * @param {string} role - Role name
 * @param {object} packet - Structured handoff packet
 * @param {object} [opts] - roleBodyDir / env options (see loadRoleBody)
 * @returns {string} Deterministically formatted bounded prompt
 */
export function composeBoundedPrompt(role, packet, opts = {}) {
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
    throw new InvalidHandoffPacketError("Handoff packet must be a non-null object");
  }

  const FORBIDDEN_KEYS = ["messages", "conversation", "history", "transcript"];
  for (const forbidden of FORBIDDEN_KEYS) {
    if (forbidden in packet && packet[forbidden] !== undefined) {
      throw new InvalidHandoffPacketError(
        `Forbidden conversational state field in handoff packet: "${forbidden}". Raw conversational state is prohibited.`
      );
    }
  }

  const roleName = typeof role === "string" ? role.trim() : String(role || "");
  const task =
    typeof packet.task === "string"
      ? packet.task.trim()
      : typeof packet.objective === "string"
      ? packet.objective.trim()
      : "";
  if (!task) {
    throw new InvalidHandoffPacketError(
      "Handoff packet requires a non-empty 'task' or 'objective' string"
    );
  }

  const sections = [];

  if (roleName) {
    sections.push(`## Role\n${roleName}`);
  }

  sections.push(`## Role Body\n${loadRoleBody(role, opts)}`);
  sections.push(`## Task\n${task}`);

  const contextFiles = packet.contextFiles ?? packet.context_files;
  if (contextFiles) {
    if (Array.isArray(contextFiles) && contextFiles.length > 0) {
      sections.push(`## Context Files\n${contextFiles.map((f) => `- ${f}`).join("\n")}`);
    } else if (typeof contextFiles === "string" && contextFiles.trim()) {
      sections.push(`## Context Files\n${contextFiles.trim()}`);
    }
  }

  const evidence = packet.evidence;
  if (evidence) {
    if (Array.isArray(evidence) && evidence.length > 0) {
      sections.push(`## Evidence\n${evidence.map((e) => `- ${e}`).join("\n")}`);
    } else if (typeof evidence === "string" && evidence.trim()) {
      sections.push(`## Evidence\n${evidence.trim()}`);
    } else if (typeof evidence === "object" && Object.keys(evidence).length > 0) {
      sections.push(`## Evidence\n${JSON.stringify(evidence, null, 2)}`);
    }
  }

  const constraints = packet.constraints;
  if (constraints) {
    if (Array.isArray(constraints) && constraints.length > 0) {
      sections.push(`## Constraints\n${constraints.map((c) => `- ${c}`).join("\n")}`);
    } else if (typeof constraints === "string" && constraints.trim()) {
      sections.push(`## Constraints\n${constraints.trim()}`);
    }
  }

  const expectedOutput = packet.expectedOutput ?? packet.expected_output;
  if (expectedOutput) {
    if (Array.isArray(expectedOutput) && expectedOutput.length > 0) {
      sections.push(`## Expected Output\n${expectedOutput.map((o) => `- ${o}`).join("\n")}`);
    } else if (typeof expectedOutput === "string" && expectedOutput.trim()) {
      sections.push(`## Expected Output\n${expectedOutput.trim()}`);
    }
  }

  const HANDLED_PACKET_KEYS = new Set([
    "task",
    "objective",
    "contextFiles",
    "context_files",
    "evidence",
    "constraints",
    "expectedOutput",
    "expected_output",
  ]);
  const extraEntries = Object.entries(packet).filter(
    ([key, val]) => !HANDLED_PACKET_KEYS.has(key) && val !== undefined
  );
  if (extraEntries.length > 0) {
    sections.push(`## Handoff Packet\n${JSON.stringify(Object.fromEntries(extraEntries), null, 2)}`);
  }

  return sections.join("\n\n");
}

/**
 * Validates and parses the JSON response envelope from an AGY execution.
 * Only SUCCESS with valid string response and no explicit tool denials succeeds.
 * A finished_reason of print_timeout, interrupted or error means the turn ended
 * early (#203); such envelopes fail typed as TURN_ENDED_EARLY regardless of status.
 * Denials return TOOL_PERMISSION_DENIED; other invalid envelopes return
 * structured INVALID_OUTPUT or MODEL_ERROR failure.
 *
 * @param {string} stdout - Raw stdout from agy
 * @param {object} [meta] - Context metadata (role, slug)
 * @returns {object} Structured result
 */
export function parseResponseEnvelope(stdout, meta = {}) {
  const role = meta.role;
  const slug = meta.slug;

  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch (parseErr) {
    return {
      ok: false,
      error: "INVALID_OUTPUT",
      ...(role ? { role } : {}),
      ...(slug ? { slug } : {}),
      message: `Failed to parse JSON response: ${parseErr.message}`,
      raw: stdout,
      usage: undefined,
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: "INVALID_OUTPUT",
      ...(role ? { role } : {}),
      ...(slug ? { slug } : {}),
      message: "JSON response is not a valid object envelope",
      raw: parsed,
      usage: undefined,
    };
  }

  const usage = parsed.usage !== null && typeof parsed.usage === "object" ? parsed.usage : undefined;

  // AGY 1.4.11+ sets finished_reason only when the turn ended early. A
  // truncated turn is not a valid response even when status says SUCCESS (#203).
  const EARLY_TERMINATION_REASONS = ["print_timeout", "interrupted", "error"];
  const finishedReason = parsed.finished_reason;
  if (typeof finishedReason === "string" && EARLY_TERMINATION_REASONS.includes(finishedReason)) {
    return {
      ok: false,
      error: "TURN_ENDED_EARLY",
      ...(role ? { role } : {}),
      ...(slug ? { slug } : {}),
      finished_reason: finishedReason,
      message: `Turn ended early with finished_reason "${finishedReason}"`,
      usage,
      details: parsed,
    };
  }

  if (parsed.status === "ERROR") {
    return {
      ok: false,
      error: "MODEL_ERROR",
      ...(role ? { role } : {}),
      ...(slug ? { slug } : {}),
      usage,
      details: parsed,
    };
  }

  if (parsed.status === "SUCCESS") {
    if (Array.isArray(parsed.denied_actions) && parsed.denied_actions.length > 0) {
      return {
        ok: false,
        error: "TOOL_PERMISSION_DENIED",
        ...(role ? { role } : {}),
        ...(slug ? { slug } : {}),
        denied_actions: parsed.denied_actions,
        usage,
        details: parsed,
      };
    }

    if (typeof parsed.response !== "string" ||
        (["zen", "strix-halo"].includes(role) && !isReceiptTransport(parsed))) {
      return {
        ok: false,
        error: "INVALID_OUTPUT",
        ...(role ? { role } : {}),
        ...(slug ? { slug } : {}),
        message: "Missing or invalid 'response' field in SUCCESS envelope",
        usage,
        details: parsed,
      };
    }

    return {
      ok: true,
      ...(role ? { role } : {}),
      ...(slug ? { slug } : {}),
      response: parsed.response,
      duration: parsed.duration_seconds,
      usage,
      raw: parsed,
    };
  }

  return {
    ok: false,
    error: "INVALID_OUTPUT",
    ...(role ? { role } : {}),
    ...(slug ? { slug } : {}),
    message: `Unexpected response status: "${parsed.status}"`,
    usage,
    details: parsed,
  };
}

/**
 * Validates the inner response when a caller requires a JSON object packet.
 * Generic text responses remain supported by the envelope/transport boundary.
 * Only narration/fences around one object may be removed, plus the trailing
 * packet behind an AGY subagent relay preamble. Role-specific schema and
 * authority checks remain at the spine/ledger boundary, after extraction.
 * response and raw are never rewritten: they retain the original provenance.
 */
export function parseResponsePacket(result, { strictObject = false } = {}) {
  if (!result.ok) return result;
  if (!result.response.trim()) return { ...result, ok: false, error: "EMPTY_RESPONSE" };
  let packet;
  let relayPreambleStripped = false;
  // A relay marker selects relay-tail semantics exclusively: narration
  // extraction must not bypass them, so there is no narrated fallback here.
  if (strictObject) {
    // Official children must supply only the final object, not a narrated
    // response, quoted relay, or a selection of possible packets.
    const lines = result.response.trim().split(/\r?\n/);
    while (lines.length) {
      const line = lines.at(-1).trim();
      if (line && !isFileLinkFooter(line)) break;
      lines.pop();
    }
    const text = lines.join("\n").trimEnd();
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    try {
      packet = JSON.parse(fenced ? fenced[1] : text);
    } catch {
      return { ...result, ok: false, error: "INVALID_RESPONSE_FORMAT",
        ...strictPacketContext(fenced ? fenced[1] : text) };
    }
  } else if (SUBAGENT_RELAY_MARKER.test(result.response)) {
    packet = extractRelayTailObject(result.response);
    if (packet === undefined) {
      return { ...result, ok: false, error: "INVALID_RESPONSE_FORMAT" };
    }
    relayPreambleStripped = true;
  } else {
    try {
      packet = JSON.parse(result.response);
    } catch {
      packet = extractNarratedObject(result.response);
      if (packet === undefined) {
        return { ...result, ok: false, error: "INVALID_RESPONSE_FORMAT" };
      }
    }
  }
  if (packet === null || typeof packet !== "object" || Array.isArray(packet)) {
    return { ...result, ok: false, error: "INVALID_RESPONSE_FORMAT" };
  }
  return {
    ...result,
    packet,
    ...(relayPreambleStripped ? { relayPreambleStripped: true } : {}),
  };
}

function isFileLinkFooter(line) {
  const link = /^\[[^\[\]]+\]\((file:\/\/[^\s()<>]+)\)$/i.exec(line);
  if (!link || /%(?![0-9a-f]{2})/i.test(link[1])) return false;
  try {
    return new URL(link[1]).protocol === "file:";
  } catch {
    return false;
  }
}

// Diagnostics only. Never use an extracted fragment to accept a packet.
function strictPacketContext(text) {
  const start = text.search(/```|\{/);
  if (start > 0 && text.slice(0, start).trim()) {
    return { side: "before", extra: text.slice(0, start).trim() };
  }
  if (start < 0) return {};
  if (text.startsWith("```", start)) {
    const end = text.indexOf("\n```", start + 3);
    return end < 0 ? {} : { side: "after", extra: text.slice(end + 4).trim() };
  }
  let depth = 0, quoted = false;
  for (let i = start; i < text.length; i++) {
    if (quoted && text[i] === "\\") { i++; continue; }
    if (text[i] === '"') quoted = !quoted;
    if (quoted) continue;
    if (text[i] === "{") depth++;
    if (text[i] === "}" && --depth === 0) return { side: "after", extra: text.slice(i + 1).trim() };
  }
  return {};
}

/** One object surrounded by narration/fences, or undefined when ambiguous. */
function extractNarratedObject(response) {
  if (typeof response !== "string") return undefined;

  // Split into lines preserving line endings so masked length matches response length exactly.
  const lines = response.split(/(?<=\r\n|[\n\r\u2028\u2029])/);
  const maskedLines = [];

  for (const line of lines) {
    const lineContent = line.replace(/[\r\n\u2028\u2029]+$/, "");
    const isFenceLine = /^[ \t]*(?:```|~~~)/.test(lineContent);

    if (isFenceLine) {
      // The only accepted fence lines around candidate are /^[ \t]*```(?:json)?[ \t]*$/
      if (!/^[ \t]*```(?:json)?[ \t]*$/.test(lineContent)) {
        return undefined;
      }
      maskedLines.push(line);
      continue;
    }

    // Empty code spans like `` must cause rejection
    if (/``/.test(lineContent)) {
      return undefined;
    }

    // Check for unmatched backticks or multi-line backticks on any line
    const strippedCode = lineContent.replace(/`([^`\r\n\u2028\u2029]+)`/g, (m) => " ".repeat(m.length));
    if (strippedCode.includes("`")) {
      return undefined;
    }

    // Mask all matched single-line code spans to same-length spaces
    const maskedLine = line.replace(/`([^`\r\n\u2028\u2029]+)`/g, (m) => " ".repeat(m.length));
    maskedLines.push(maskedLine);
  }

  const masked = maskedLines.join("");
  const start = masked.indexOf("{");
  const end = masked.lastIndexOf("}");
  if (start === -1 || end < start) return undefined;

  // Candidate line boundary check:
  // The line containing start must have nothing but whitespace before {
  const lastNewlineBeforeStart = Math.max(
    response.lastIndexOf("\n", start),
    response.lastIndexOf("\r", start),
    response.lastIndexOf("\u2028", start),
    response.lastIndexOf("\u2029", start)
  );
  if (response.slice(lastNewlineBeforeStart + 1, start).trim() !== "") {
    return undefined;
  }

  // The line containing end must have nothing but whitespace after }
  let nextNewlineAfterEnd = response.length;
  for (let i = end + 1; i < response.length; i++) {
    const ch = response[i];
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      nextNewlineAfterEnd = i;
      break;
    }
  }
  if (response.slice(end + 1, nextNewlineAfterEnd).trim() !== "") {
    return undefined;
  }

  // Candidate parse:
  let packet;
  try {
    packet = JSON.parse(response.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (packet === null || typeof packet !== "object" || Array.isArray(packet)) {
    return undefined;
  }

  // Narration lines check:
  // For each line in response outside the candidate packet (lines before start and lines after end),
  // ignoring fence lines and empty lines:
  const beforeText = response.slice(0, lastNewlineBeforeStart + 1);
  const afterText = response.slice(nextNewlineAfterEnd);

  const narrationLines = [
    ...beforeText.split(/(?:\r\n|[\n\r\u2028\u2029])/),
    ...afterText.split(/(?:\r\n|[\n\r\u2028\u2029])/),
  ];

  for (const line of narrationLines) {
    const t = line.trim();
    if (t === "") continue;
    if (/^[ \t]*```(?:json)?[ \t]*$/.test(t)) continue;

    try {
      JSON.parse(t);
      return undefined;
    } catch {
      // not standalone JSON
    }

    if (t.startsWith("{") || t.startsWith("[") || t === "]" || t === "}") {
      return undefined;
    }

    if (/^(?:null|true|false)(?:\s*[,;]|\s*$)/.test(t)) {
      return undefined;
    }
  }

  return packet;
}

/** AGY relay header, e.g. "Subagent `<uuid>` has sent the following message:". */
const SUBAGENT_RELAY_MARKER = /^Subagent `[0-9a-fA-F-]{8,}` has sent the following message:\s*$/m;

/**
 * The trailing packet behind a relayed subagent message, or undefined.
 * Only consulted after the two strict paths failed and only when the relay
 * marker is present, so ordinary narration gains no slack. Everything before
 * the trailing object is preamble and is discarded; response and raw keep the
 * original provenance for the caller.
 */
function extractRelayTailObject(response) {
  if (!SUBAGENT_RELAY_MARKER.test(response)) return undefined;
  // The packet must be the tail: at most one closing fence may follow it.
  let text = response.trim();
  if (text.endsWith("```")) text = text.slice(0, -3).trimEnd();
  if (!text.endsWith("}")) return undefined;
  // Candidates open a line (optionally after opening fences (``` or ~~~) or relay
  // headers). Scan first to last, and accept only a slice that parses to one
  // plain object through the final brace; ambiguous tails keep the strict failure.
  // Anchor on \n only: a /m ^ also matches after U+2028/U+2029, which JSON
  // strings may contain raw, so a candidate could sit inside an open string.
  for (const match of text.matchAll(/(?:^|\n)[ \t]*\{/g)) {
    const start = match.index + match[0].length - 1;
    // A candidate nested inside an unfinished outer value ("[\n{...}",
    // "{\"k\":\n{...}", "[\"]\",\n{...}") is not a tail packet. In JSON a nested
    // value can follow only '[', ',' or ':' (plus whitespace), so a candidate
    // after one of those, or after '{', is skipped. This is a local token rule:
    // it needs no bracket or quote tracking in the free-form preamble.
    if (mayContinueJsonValue(text.slice(0, start))) continue;
    let value;
    try {
      value = JSON.parse(text.slice(start));
    } catch {
      continue;
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
  }
  return undefined;
}

/**
 * True when a value starting right after `before` could be a nested element
 * of an unfinished JSON container: the last non-whitespace character is one
 * of [ , : {. Opening fences (``` or ~~~) and relay headers directly before
 * the candidate are looked through, so fences or headers cannot hide such a
 * character.
 */
function mayContinueJsonValue(before) {
  // Look through trailing whitespace (\s covers \r, NBSP, BOM and line
  // separators), fence lines with any info string, and relay header lines.
  // The last character is checked before every strip (except a header's own
  // prose ':'), and every logical line inside a stripped fence segment is
  // checked too, so stripping can never hide a preceding '[', ',', ':' or '{'.
  // A fence may start after \n, \r, U+2028 or U+2029; its tail runs to the end
  // like #158's, so this strips at least what #158 stripped and checks more.
  const fenceLine = /(?:^|[\n\r\u2028\u2029])[^\S\n\r\u2028\u2029]*(?:```|~~~)[^\n]*$/u;
  // Headers keep the #158 boundary (LF line start only): exempting a header's
  // ':' after CR/U+2028/U+2029 would accept inputs #158 rejected.
  const headerLine = /(?:^|\n)[^\S\n]*Subagent `[0-9a-fA-F-]{8,}` has sent the following message:$/u;
  const continues = text => /[[,:{]$/u.test(text.trimEnd());
  let rest = before.trimEnd();
  for (;;) {
    const isHeader = headerLine.test(rest);
    if (!isHeader && continues(rest)) return true;
    if (isHeader) {
      rest = rest.replace(headerLine, "").trimEnd();
      continue;
    }
    const fence = rest.match(fenceLine);
    if (!fence) return false;
    if (fence[0].split(/[\n\r\u2028\u2029]/u).some(continues)) return true;
    rest = rest.slice(0, fence.index).trimEnd();
  }
}

/**
 * Low-level transport helper that executes the `agy` process directly with raw prompt,
 * handling timeout, recursion protection, and envelope parsing.
 *
 * Supports both signatures:
 * - invokeTransport({ slug, prompt, ...opts })
 * - invokeTransport(slug, prompt, opts)
 *
 * @param {string|object} slugOrOpts
 * @param {string} [maybePrompt]
 * @param {object} [maybeOpts]
 * @returns {object} Structured result
 */
export function invokeTransport(slugOrOpts, maybePrompt, maybeOpts) {
  const startTime = Date.now();
  let slug;
  let prompt;
  let opts;

  if (typeof slugOrOpts === "object" && slugOrOpts !== null) {
    opts = slugOrOpts;
    slug = opts.slug;
    prompt = opts.prompt;
  } else {
    slug = slugOrOpts;
    prompt = maybePrompt;
    opts = maybeOpts || {};
  }

  const request = { ...opts, slug, prompt };
  const result = invokeProvider(() => runTransport(request, startTime), opts);
  return publicTransport(normalizeRoleName(opts.role), result, opts);
}

function runTransport(request, startTime) {
  let result;
  if (typeof request.role !== "string" || request.role.trim().toLowerCase() !== "navi") {
    result = invokeAgyTransport(request);
  } else {
    try {
      result = withNaviHome(request, (env, prefix, windows) => invokeAgyTransport({
        ...request, env,
        ...(windows ? { agyPath: windows.agyPath, naviSpawn: windows.spawn } : {}),
      }, prefix));
    } catch (error) {
      result = {
        ok: false, error: "NAVI_SETUP_ERROR", role: "navi",
        code: error.code || "NAVI_SETUP_FAILED",
        ...(error.variable ? { variable: error.variable } : {}),
        usage: undefined,
      };
    }
  }

  return {
    ...result,
    duration_ms: Math.max(0, Date.now() - startTime),
    usage: result.usage,
  };
}

function usageFromStdout(stdout) {
  const text = (stdout || "").toString();
  if (!text.trim()) return undefined;
  try {
    const parsed = JSON.parse(text.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.usage !== null && typeof parsed.usage === "object") {
      return parsed.usage;
    }
  } catch {}
  return undefined;
}

/** Token-count fields the accounting layer understands. */
const NAVI_USAGE_FIELDS = [
  "input_tokens", "output_tokens", "total_tokens", "prompt_tokens", "completion_tokens",
];

/**
 * Navi failure results cross a sanitized boundary, so usage is projected onto
 * known numeric token-count fields. Arrays, strings, nested objects and
 * arbitrary diagnostic fields never leave the runner (Refs #164 gate review).
 */
function sanitizeNaviUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const sanitized = {};
  for (const field of NAVI_USAGE_FIELDS) {
    const value = usage[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      sanitized[field] = value;
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function invokeAgyTransport(opts, prefix = []) {
  const { slug, prompt } = opts;
  const role = opts.role;
  const timeout = typeof opts.timeout === "number" ? opts.timeout : 90000;
  const outputFormat = opts.outputFormat || "json";
  const agyPath = opts.agyPath || process.env.AGY_PATH || "agy";

  // Stage 0 test hygiene: never launch the ambient agy binary from inside
  // `node --test` unless the run explicitly opted in or names an executable.
  const refusal = realAgyRefusalUnderNodeTest(opts.agyPath);
  if (refusal) {
    return {
      ok: false,
      error: refusal.error,
      ...(role ? { role } : {}),
      slug,
      message: refusal.message,
    };
  }

  // Stage 0 circuit breaker: once Argon quota is exhausted, later Argon
  // seats fail fast without another provider call (§4).
  if (argonBreakerBlocksSlug(slug)) {
    const state = argonQuotaBreakerState();
    return {
      ok: false,
      error: "ARGON_QUOTA_EXHAUSTED",
      ...(role ? { role } : {}),
      slug,
      seat: state.seat,
      resets_in_seconds: state.reset_seconds,
      skipped: true,
    };
  }


  // Recursion protection
  const chainRaw = process.env.NTG_RUNNER_CHAIN;
  if (role && chainRaw) {
    const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : String(role);
    const parts = chainRaw.split(":").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (parts.includes(normalizedRole)) {
      return {
        ok: false,
        error: "RECURSION_DETECTED",
        role,
        chain: chainRaw,
      };
    }
  }

  const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
  const nextChain = role ? (chainRaw ? `${chainRaw}:${role}` : role) : chainRaw;
  const childEnv = {
    ...process.env,
    ...(opts.env || {}),
    // Stage 0: every role-run test suite skips live model tests; a worker
    // running `node --test` inside its role must not spend real agy quota.
    ...(process.env.NTG_LIVE_TESTS === "1" ? {} : { SKIP_LIVE_TESTS: "1" }),
    ...(nextChain ? { NTG_RUNNER_CHAIN: nextChain } : {}),
    ...(normalizedRole ? { NTG_ACTIVE_ROLE: normalizedRole } : {}),
    NTG_BOBCAT_ACCESS: bobcatAccess(opts.bobcatAccess),
  };

  // Exact-model roles use their composed body. Navi's MCP registration lives
  // only in its per-process HOME; no native --agent selection is needed.
  const args = [
    "--model",
    slug,
    "--output-format",
    outputFormat,
  ];

  // Bulldozer holds general run_command access under hooks/shell-safety-guard.py.
  // Navi has its own scoped contract. Must precede --print.
  if (normalizedRole === "navi") {
    args.push("--dangerously-skip-permissions");
  }
  if (normalizedRole === "bulldozer") {
    args.push("--dangerously-skip-permissions");
  }
  if (normalizedRole === "navi" && process.platform === "win32" && opts.effort) {
    args.push("--effort", opts.effort);
  }
  args.push("--print", prompt);

  // Linux caps a single argv element at MAX_ARG_STRLEN (128 KiB); oversize
  // prompts would otherwise surface as an E2BIG SPAWN_ERROR that looks like
  // a broken agy install. Fail with a typed error before spawning (Refs #91).
  const promptBytes = Buffer.byteLength(typeof prompt === "string" ? prompt : String(prompt), "utf8");
  const MAX_ARG_STRLEN = 128 * 1024;
  if (promptBytes > MAX_ARG_STRLEN) {
    return {
      ok: false,
      error: "PROMPT_TOO_LARGE",
      ...(role ? { role } : {}),
      slug,
      promptBytes,
      limit: MAX_ARG_STRLEN,
    };
  }

  let result;
  try {
    result = (opts.naviSpawn || spawnSync)(prefix.length ? "bwrap" : agyPath, prefix.length ? [...prefix, agyPath, ...args] : args, {
      timeout,
      killSignal: "SIGKILL",
      detached: process.platform !== "win32",
      env: childEnv,
      cwd: opts.cwd || process.cwd(),
      encoding: "utf-8",
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (err) {
    return {
      ok: false,
      error: "SPAWN_ERROR",
      ...(role ? { role } : {}),
      slug,
      message: err.message,
    };
  }

  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      // POSIX detached children lead their own group; kill remaining descendants.
      if (process.platform !== "win32" && result.pid) {
        try {
          process.kill(-result.pid, "SIGKILL");
        } catch (err) {
          if (err.code !== "ESRCH") throw err;
        }
      }
      if (normalizedRole === "navi") {
        // Navi's private root holds the MCP registration and credential path,
        // so its raw streams never leave the runner (Refs #156 gate review).
        return {
          ok: false,
          error: "TIMEOUT",
          code: "NAVI_TIMEOUT",
          exitStatus: result.status ?? null,
          usage: sanitizeNaviUsage(usageFromStdout(result.stdout)),
        };
      }
      const stderr = (result.stderr || "").toString();
      const bgMatch = stderr.split(/\r?\n|\r/).find((l) => /waiting up to \S+ for \d+ background task\(s\)/.test(l));
      if (bgMatch !== undefined) {
        const line = bgMatch.replace(/[\r\n]+$/, "");
        return {
          ok: false,
          error: "BACKGROUND_TASK_PENDING",
          ...(role ? { role } : {}),
          slug,
          timeout,
          stderr,
          line,
          message: line,
        };
      }
      return {
        ok: false,
        error: "TIMEOUT",
        ...(role ? { role } : {}),
        slug,
        timeout,
        stderr,
      };
    }
    return {
      ok: false,
      error: "SPAWN_ERROR",
      ...(role ? { role } : {}),
      slug,
      message: result.error.message,
    };
  }

  if (result.status !== 0) {
    if (normalizedRole === "navi") {
      // Fixed taxonomy only; raw stderr may carry the private config root,
      // credential paths or provider tokens (Refs #156 gate review). Retained
      // usage is projected to numeric token counts before it leaves this
      // boundary (Refs #164 gate review).
      return {
        ok: false,
        error: "EXECUTION_FAILED",
        code: "NAVI_EXECUTION_FAILED",
        exitStatus: result.status,
        usage: sanitizeNaviUsage(usageFromStdout(result.stdout)),
      };
    }
    const usage = usageFromStdout(result.stdout);
    // Stage 0 circuit breaker: an Argon seat reporting exhausted quota trips
    // the breaker for the rest of this run (§4).
    const combinedOutput = `${result.stderr || ""}\n${result.stdout || ""}`;
    if (isArgonSlug(slug) && QUOTA_EXHAUSTED_RE.test(combinedOutput)) {
      const state = tripArgonQuotaBreaker({ seat: role || slug, slug, text: combinedOutput });
      return {
        ok: false,
        error: "ARGON_QUOTA_EXHAUSTED",
        ...(role ? { role } : {}),
        slug,
        exitCode: result.status,
        resets_in_seconds: state.reset_seconds,
        stderr: (result.stderr || "").toString(),
        usage,
      };
    }
    return {
      ok: false,
      error: "EXECUTION_FAILED",
      ...(role ? { role } : {}),
      slug,
      exitCode: result.status,
      stderr: (result.stderr || "").toString(),
      usage,
    };
  }

  const stdout = (result.stdout || "").toString();

  if (outputFormat === "json") {
    return parseResponseEnvelope(stdout, { role, slug });
  }

  return {
    ok: true,
    ...(role ? { role } : {}),
    slug,
    response: stdout,
  };
}

function safeResolveStudioModel(role, routeOpts) {
  try {
    return resolveStudioRoute(role, routeOpts).model;
  } catch {
    return null;
  }
}

async function executeStudioInvocation({
  role,
  packet,
  options,
  effectiveEnv,
  redactOpts,
  startTime,
  timeout,
  deadlineMs,
  fallbackMeta = null,
  priorAttempts = 0,
}) {
  const redact = (text) => redactStudioKey(text, redactOpts);
  let studioRoute;
  try {
    studioRoute = resolveStudioRoute(role, {
      ...options,
      env: effectiveEnv,
    });
  } catch (err) {
    return {
      ok: false,
      error: err?.error || "UNRESOLVED_MODEL_SLUG",
      role,
      provider: PROVIDER_STUDIO,
      message: redact(err?.message ?? String(err)),
      ...(err?.matches ? { matches: err.matches } : {}),
      ...(err?.reason ? { reason: err.reason } : {}),
      ...(fallbackMeta || {}),
      ...(priorAttempts > 0 ? { attempts: priorAttempts } : {}),
      duration_ms: Math.max(0, Date.now() - startTime),
      usage: undefined,
    };
  }

  let studioRes;
  try {
    studioRes = await invokeStudio(role, packet, {
      model: studioRoute.model,
      enableTools: options.enableTools ?? true,
      bobcatAccess: options.bobcatAccess,
      timeout,
      ...(typeof deadlineMs === "number" ? { deadlineMs } : {}),
      cwd: options.cwd,
      env: effectiveEnv,
      apiKey: options.apiKey,
      fetchImpl: options.fetchImpl,
      roleBodyDir: options.roleBodyDir,
      maxToolTurns: options.maxToolTurns,
      commandTimeoutMs: options.commandTimeoutMs,
      guardTimeoutMs: options.guardTimeoutMs,
      shellSafetyGuardPath: options.shellSafetyGuardPath,
      zenShellGuardPath: options.zenShellGuardPath,
      pythonBin: options.pythonBin,
      delegateHandler: options.delegateHandler,
      delegationChain: options.delegationChain,
      maxDelegationDepth: options.maxDelegationDepth,
      maxReadBytes: options.maxReadBytes,
      maxOutputChars: options.maxOutputChars,
      maxDirEntries: options.maxDirEntries,
      generationConfig: options.generationConfig,
      thinkingConfig: options.thinkingConfig,
    });
  } catch (err) {
    if (err?.code === "LEDGER_INTEGRITY" || err?.name === "LedgerIntegrityError") {
      throw err;
    }
    return {
      ok: false,
      error: err?.error || "STUDIO_REQUEST_ERROR",
      role,
      provider: PROVIDER_STUDIO,
      model: studioRoute.model,
      slug: studioRoute.model,
      message: redact(err?.message ?? String(err)),
      ...(err?.details !== undefined ? { details: err.details } : {}),
      ...(fallbackMeta || {}),
      attempts: priorAttempts + 1,
      duration_ms: Math.max(0, Date.now() - startTime),
      usage: undefined,
    };
  }

  const normalizedUsage = normalizeStudioUsage(studioRes?.usage);
  return {
    ...studioRes,
    role,
    provider: PROVIDER_STUDIO,
    model: studioRoute.model,
    slug: studioRoute.model,
    ...(fallbackMeta || {}),
    attempts: priorAttempts + (typeof studioRes?.attempts === "number" ? studioRes.attempts : 1),
    duration_ms: Math.max(0, Date.now() - startTime),
    usage: normalizedUsage,
  };
}

/**
 * Contract-level runner that validates and resolves provider/slug via role policy,
 * validates the handoff packet, loads the role body, composes a bounded prompt,
 * and executes via AGY (`invokeTransport`, synchronous) or Google AI Studio
 * (`invokeStudio`, Promise).
 *
 * @param {string} role - Target role (e.g. 'piledriver', 'bulldozer', 'steamroller')
 * @param {object} packet - Structured handoff packet ({ task, ... })
 * @param {object} [opts] - Invocation options, including provider / roleBodyDir / env overrides
 * @returns {object|Promise<object>} Structured result (sync for AGY, Promise when Studio executes)
 */
export function invoke(role, packet, opts = {}) {
  // Quota, retry and handoff policy must inspect the original attempt.
  const result = invokeProvider(() => dispatch(role, packet, opts), opts);
  if (result instanceof Promise) return result.then(value => redactStructuredValue(value, opts));
  return publicTransport(normalizeRoleName(role), result, opts);
}

function dispatch(role, packet, opts) {
  const startTime = Date.now();
  const options = opts || {};
  bobcatAccess(options.bobcatAccess);
  if ([options.caller, process.env.NTG_ACTIVE_ROLE].some(caller => normalizeRoleName(caller) === "bobcat")) {
    return { ok: false, error: "DELEGATION_TARGET_DENIED", role };
  }
  if (options.outputFormat && options.outputFormat !== "json") {
    return {
      ok: false,
      error: "INVALID_OUTPUT_FORMAT",
      role,
      message:
        "invoke() requires JSON output format; envelope validation cannot be bypassed. Use invokeTransport() if text format is needed.",
      duration_ms: Math.max(0, Date.now() - startTime),
      usage: undefined,
    };
  }

  const effectiveEnv =
    options.env && typeof options.env === "object"
      ? { ...process.env, ...options.env }
      : process.env;
  const redactOpts = { apiKey: options.apiKey, env: effectiveEnv };
  const redact = (text) => redactStudioKey(text, redactOpts);

  let provider;
  try {
    provider = resolveProvider({ provider: options.provider, env: effectiveEnv });
  } catch (err) {
    return {
      ok: false,
      error: err?.error || "UNKNOWN_PROVIDER",
      role,
      message: redact(err?.message ?? String(err)),
      duration_ms: Math.max(0, Date.now() - startTime),
      usage: undefined,
    };
  }

  // Recursion protection early check
  const normalizedRole = normalizeRoleName(role);
  const chainRaw = process.env.NTG_RUNNER_CHAIN;
  if (chainRaw) {
    const parts = chainRaw.split(":").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (parts.includes(normalizedRole)) {
      return {
        ok: false,
        error: "RECURSION_DETECTED",
        role,
        chain: chainRaw,
        duration_ms: Math.max(0, Date.now() - startTime),
        usage: undefined,
      };
    }
  }

  // One wall-clock budget (the original timeout / deadlineMs) is shared by all attempts.
  const hasExplicitTimeout = typeof options.timeout === "number" && Number.isFinite(options.timeout);
  const hasExplicitDeadline = typeof options.deadlineMs === "number" && Number.isFinite(options.deadlineMs);
  const totalTimeout = hasExplicitTimeout
    ? options.timeout
    : hasExplicitDeadline
      ? Math.max(0, options.deadlineMs - startTime)
      : 90000;
  const deadline = hasExplicitDeadline
    ? hasExplicitTimeout
      ? Math.min(options.deadlineMs, startTime + options.timeout)
      : options.deadlineMs
    : startTime + totalTimeout;
  const remainingMs = () => deadline - Date.now();
  const makeDeadlineTimeout = (targetProvider, targetSlug = null, attemptsCount = 0) => ({
    ok: false,
    error: "TIMEOUT",
    role,
    provider: targetProvider,
    ...(targetSlug ? { slug: targetSlug } : {}),
    timeout: totalTimeout,
    attempts: attemptsCount,
    duration_ms: Math.max(0, Date.now() - startTime),
    usage: undefined,
    message: "Wall-clock timeout budget exceeded.",
  });

  // Explicit Google AI Studio provider path (returns Promise via invokeStudio).
  if (provider === PROVIDER_STUDIO) {
    return executeStudioInvocation({
      role,
      packet,
      options,
      effectiveEnv,
      redactOpts,
      startTime,
      timeout: totalTimeout,
      deadlineMs: deadline,
    });
  }

  const studioFallbackEnabled = provider === PROVIDER_AUTO || options.studioFallback === true;
  const agyRouteOpts = options.env ? { ...options, env: effectiveEnv } : options;

  // Slug resolution (AGY primary)
  let slug;
  try {
    const discoveryRem = remainingMs();
    if (discoveryRem <= 0) {
      return makeDeadlineTimeout(PROVIDER_AGY, null, 0);
    }
    slug = resolveSlug(role, { ...agyRouteOpts, timeout: Math.max(1, discoveryRem) });
  } catch (err) {
    if (err instanceof AuthorityExpansionError) {
      return {
        ok: false,
        error: err.error || "AUTHORITY_EXPANSION_DENIED",
        role,
        provider: PROVIDER_AGY,
        message: redact(err.message),
        duration_ms: Math.max(0, Date.now() - startTime),
        usage: undefined,
      };
    }
    if (
      remainingMs() <= 0 &&
      err instanceof UnresolvedModelSlugError &&
      err.reason !== "EXCLUDED_MODEL" &&
      err.reason !== "INVALID_OVERRIDE" &&
      err.reason !== "AGY_REFUSED_UNDER_NODE_TEST"
    ) {
      return makeDeadlineTimeout(PROVIDER_AGY, null, 0);
    }
    if (
      provider === PROVIDER_AUTO &&
      err instanceof UnresolvedModelSlugError &&
      err.reason !== "EXCLUDED_MODEL" &&
      err.reason !== "INVALID_OVERRIDE" &&
      err.reason !== "AGY_REFUSED_UNDER_NODE_TEST" &&
      Object.prototype.hasOwnProperty.call(ROLE_POLICY_TABLE, normalizedRole) &&
      isStudioSupportedRole(normalizedRole) &&
      hasStudioApiKey(redactOpts) &&
      remainingMs() > 0
    ) {
      return executeStudioInvocation({
        role,
        packet,
        options,
        effectiveEnv,
        redactOpts,
        startTime,
        timeout: Math.max(1, remainingMs()),
        deadlineMs: deadline,
        fallbackMeta: {
          fallback_from: PROVIDER_AGY,
          fallback_reason: err.reason || err.error || "UNRESOLVED_MODEL_SLUG",
        },
      });
    }
    return {
      ok: false,
      error: err.error || "UNRESOLVED_MODEL_SLUG",
      role,
      provider: PROVIDER_AGY,
      message: redact(err.message),
      ...(err.matches ? { matches: err.matches } : {}),
      duration_ms: Math.max(0, Date.now() - startTime),
      usage: undefined,
    };
  }

  // Packet validation & bounded prompt composition
  let prompt;
  try {
    prompt = composeBoundedPrompt(role, packet, options);
  } catch (err) {
    return {
      ok: false,
      error: err.error || "INVALID_HANDOFF_PACKET",
      role,
      provider: PROVIDER_AGY,
      message: redact(err.message),
      duration_ms: Math.max(0, Date.now() - startTime),
      usage: undefined,
    };
  }

  const run = (targetSlug) => {
    const rem = remainingMs();
    if (rem <= 0) {
      return makeDeadlineTimeout(PROVIDER_AGY, targetSlug, 0);
    }
    return runTransport({
      ...options,
      timeout: Math.max(1, rem),
      slug: targetSlug,
      prompt,
      role,
      outputFormat: "json",
    }, Date.now());
  };

  // Transparent runtime quota failover is restricted strictly to truly READ_ONLY,
  // non-mutating, non-ledger-writing, undelegating, non-desktop-leaf roles
  // (`piledriver`, `strix-halo`, `jaguar`, `instinct`). Roles with mutation,
  // shell, ledger-write, desktop, or delegation authority (`bulldozer`, `steamroller`,
  // `bobcat`, `puma`, `zen`, `navi`) can produce side effects before a transport
  // quota failure and are NEVER transparently replayed; instead they fail closed
  // with a state-aware handoff hint so the supervisor can explicitly resume from
  // durable state.
  const isStrictlyReadOnlySideEffectFree = isStrictlyReadOnlyRole(normalizedRole, options);
  const hasPriorityPolicy = Boolean(
    Array.isArray(ROLE_POLICY_TABLE[normalizedRole]?.priorityCandidates) &&
    ROLE_POLICY_TABLE[normalizedRole].priorityCandidates.length > 1
  );
  const canTransparentQuotaFailover =
    isStrictlyReadOnlySideEffectFree &&
    hasPriorityPolicy &&
    options.modelOverride == null &&
    !options.escalate &&
    !options.quotaFallback;

  const isQuotaFailure = (res) => {
    if (!res || res.ok) return false;
    if (res.error === "ARGON_QUOTA_EXHAUSTED") return true;
    let detailsText = "";
    if (res.details !== undefined) {
      try {
        detailsText = JSON.stringify(res.details);
      } catch {}
    }
    const combined = `${res.stderr ?? ""}\n${res.message ?? ""}\n${res.stdout ?? ""}\n${detailsText}`;
    return QUOTA_EXHAUSTED_RE.test(combined);
  };

  let activeSlug = slug;
  let failoverFrom = null;
  let stateAwareHandoff = null;
  const triedSlugs = [activeSlug];
  let attempt = run(activeSlug);
  let attempts = 1;

  if (canTransparentQuotaFailover && isQuotaFailure(attempt)) {
    while (remainingMs() > 0) {
      let next;
      try {
        next = resolveNextPriorityCandidate(role, triedSlugs, {
          ...agyRouteOpts,
          timeout: Math.max(1, remainingMs()),
          shouldSkipSlug: (candidateSlug) => argonBreakerBlocksSlug(candidateSlug),
        });
      } catch {
        break;
      }
      if (!next?.slug) break;
      if (remainingMs() <= 0) break;
      if (!failoverFrom) failoverFrom = activeSlug;
      activeSlug = next.slug;
      triedSlugs.push(activeSlug);
      attempt = run(activeSlug);
      attempts++;
      if (!isQuotaFailure(attempt)) break;
    }
  }

  // Safe AGY -> Google AI Studio quota failover (when provider === 'auto' or studioFallback === true).
  if (isQuotaFailure(attempt)) {
    if (
      studioFallbackEnabled &&
      isStrictlyReadOnlySideEffectFree &&
      options.modelOverride == null &&
      hasStudioApiKey(redactOpts) &&
      Date.now() < deadline
    ) {
      return executeStudioInvocation({
        role,
        packet,
        options,
        effectiveEnv,
        redactOpts,
        startTime,
        timeout: Math.max(1, deadline - Date.now()),
        deadlineMs: deadline,
        priorAttempts: attempts,
        fallbackMeta: {
          fallback_from: PROVIDER_AGY,
          fallback_from_slug: activeSlug,
          fallback_reason: attempt.error || "RESOURCE_EXHAUSTED",
        },
      });
    }

    if (!isStrictlyReadOnlySideEffectFree) {
      let next = null;
      if (
        hasPriorityPolicy &&
        options.modelOverride == null &&
        !options.escalate &&
        !options.quotaFallback &&
        remainingMs() > 0
      ) {
        try {
          next = resolveNextPriorityCandidate(role, triedSlugs, {
            ...agyRouteOpts,
            timeout: Math.max(1, remainingMs()),
            shouldSkipSlug: (candidateSlug) => argonBreakerBlocksSlug(candidateSlug),
          });
        } catch {
          next = null;
        }
      }

      if (studioFallbackEnabled) {
        const studioSupported = isStudioSupportedRole(normalizedRole);
        const hasStudioKey = studioSupported && hasStudioApiKey(redactOpts);
        const studioModelCandidate = hasStudioKey
          ? safeResolveStudioModel(role, { ...options, env: effectiveEnv })
          : null;
        stateAwareHandoff = {
          requires_state_aware_handoff: true,
          fallback_candidate: next?.slug ?? studioModelCandidate ?? null,
          fallback_provider: hasStudioKey ? PROVIDER_STUDIO : null,
          ...(studioModelCandidate ? { fallback_studio_model: studioModelCandidate } : {}),
          handoff_hint: !studioSupported
            ? `Role "${normalizedRole}" requires isolated desktop/MCP execution and is not supported on ${PROVIDER_STUDIO}. Wait for AGY quota reset or use AGY legacy fallback before resuming.`
            : hasStudioKey
              ? `Role "${normalizedRole}" is effectful or delegating and cannot be blindly replayed on ${PROVIDER_STUDIO} after AGY quota exhaustion. Inspect workspace/ledger state and explicitly resume with --provider ${PROVIDER_STUDIO}${studioModelCandidate ? ` (model: ${studioModelCandidate})` : ""} if safe.`
              : `Role "${normalizedRole}" is effectful or delegating and cannot be blindly replayed after AGY quota exhaustion. Inspect workspace/ledger state and configure GOOGLE_AI_STUDIO_API_KEY (or wait for AGY quota reset) before resuming.`,
        };
      } else if (
        hasPriorityPolicy &&
        options.modelOverride == null &&
        !options.escalate &&
        !options.quotaFallback
      ) {
        // Do NOT replay an effectful/delegating role (e.g. Steamroller); surface the
        // next unblocked candidate for state-aware supervisor handoff/recovery.
        stateAwareHandoff = {
          requires_state_aware_handoff: true,
          fallback_candidate: next?.slug ?? null,
        };
      }
    }
  }

  // Retry boundedly only when SUCCESS has an empty response and no explicit
  // denied_actions, and ONLY for strictly read-only, non-delegating,
  // non-ledger-writing roles (e.g. Piledriver, Instinct). Effectful or
  // delegating roles (Bulldozer, Navi, Steamroller) are never transparently
  // replayed because they may have produced effects before returning empty.
  const MAX_EMPTY_RETRIES = 3;
  const retryable = isStrictlyReadOnlySideEffectFree;
  while (retryable && attempts <= MAX_EMPTY_RETRIES && Date.now() < deadline
    && attempt.ok && (attempt.response || "").trim() === "") {
    attempt = run(activeSlug);
    attempts++;
  }
  const totalDurationMs = Math.max(0, Date.now() - startTime);
  if (attempt.ok && (attempt.response || "").trim() === "") {
    return {
      ok: false,
      error: "EMPTY_RESPONSE",
      role,
      provider: PROVIDER_AGY,
      slug: activeSlug,
      ...(failoverFrom ? { fallback_from: failoverFrom } : {}),
      attempts,
      duration_ms: totalDurationMs,
      usage: attempt.usage,
    };
  }
  return {
    ...attempt,
    provider: PROVIDER_AGY,
    ...(failoverFrom ? { fallback_from: failoverFrom } : {}),
    ...(stateAwareHandoff ? stateAwareHandoff : {}),
    attempts,
    duration_ms: totalDurationMs,
    usage: attempt.usage,
  };
}

// CLI execution support
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliArgs = process.argv.slice(2);
  let provider;
  const positional = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === "--provider") {
      if (i + 1 >= cliArgs.length) {
        console.error(`Error: --provider requires a value (${VALID_PROVIDERS.join(", ")})`);
        process.exit(1);
      }
      provider = cliArgs[i + 1];
      i += 1;
    } else if (arg.startsWith("--provider=")) {
      provider = arg.slice("--provider=".length);
    } else {
      positional.push(arg);
    }
  }
  const [role, ...promptParts] = positional;
  if (!role || promptParts.length === 0) {
    console.error("Usage: node scripts/runner.mjs [--provider <agy|google-ai-studio|auto>] <role> <prompt>");
    process.exit(1);
  }

  const prompt = promptParts.join(" ");
  const res = await invoke(role, { task: prompt }, provider !== undefined ? { provider } : {});
  if (res.ok) {
    if (typeof res.response === "string") {
      process.stdout.write(res.response);
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
    process.exitCode = 0;
  } else {
    console.error(JSON.stringify(res, null, 2));
    process.exitCode = 1;
  }
}
