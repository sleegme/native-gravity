import process from "node:process";
import { composeBoundedPrompt, loadNativeRoleBody } from "./runner.mjs";
import { publicTransport, publicRoleError } from "../src/runtime/role-result.mjs";
import {
  STUDIO_UNSUPPORTED_ROLES,
  isStudioSupportedRole,
  normalizeRoleName,
  bobcatAccess,
  resolveStudioRoute,
} from "../src/core/model-router.mjs";
import {
  redactStudioKey,
  resolveStudioApiKey,
} from "../src/core/studio-config.mjs";
import {
  executeStudioToolCall,
  getAllowedDelegationTargets,
  getGeminiToolsForRole,
  redactStructuredValue,
} from "../src/core/studio-tool-adapter.mjs";

/**
 * Direct Google AI Studio execution lane (issue #2 / NTG 2.2+ Studio tool loop).
 *
 * A/B or fallback the same Gemini family through two execution profiles:
 *   model ── agy (Antigravity harness, invokeTransport)
 *         └─ google-ai-studio (direct generateContent REST call)
 *
 * Supports:
 * - Single-turn generation (default, backward-compatible with existing callers).
 * - Bounded multi-turn function-calling loops (`opts.enableTools: true`) where
 *   Gemini `functionDeclarations` and every `functionCall` dispatch route strictly
 *   through NTG's `ROLE_AUTHORITY_TABLE` and universal Python pre-tool guards
 *   (`hooks/shell-safety-guard.py` + `hooks/zen-shell-guard.py` for `zen`).
 *
 * Credentials: GOOGLE_AI_STUDIO_API_KEY or GOOGLE_API_KEY env var (or opts.apiKey).
 * The key is sent only as the ?key= query parameter to Google; it is redacted
 * (raw and URL-encoded) from all results, errors, tool outputs, and audit records.
 */

export const STUDIO_PROVIDER = "google-ai-studio";
export const STUDIO_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_MAX_TOOL_TURNS = 8;

const NATIVE_STUDIO_ROLES = new Set(["zen", "strix-halo", "bobcat", "jaguar", "puma"]);
const FORBIDDEN_PACKET_KEYS = ["messages", "conversation", "history", "transcript"];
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

function composeStudioPrompt(role, packet, opts = {}) {
  const normalized = normalizeRoleName(role);
  if (!NATIVE_STUDIO_ROLES.has(normalized)) {
    return composeBoundedPrompt(role, packet, opts);
  }

  if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
    const err = new Error("Handoff packet must be a non-null object");
    err.error = "INVALID_HANDOFF_PACKET";
    throw err;
  }

  for (const forbidden of FORBIDDEN_PACKET_KEYS) {
    if (forbidden in packet && packet[forbidden] !== undefined) {
      const err = new Error(
        `Forbidden conversational state field in handoff packet: "${forbidden}". Raw conversational state is prohibited.`
      );
      err.error = "INVALID_HANDOFF_PACKET";
      throw err;
    }
  }

  const task =
    typeof packet.task === "string"
      ? packet.task.trim()
      : typeof packet.objective === "string"
        ? packet.objective.trim()
        : "";
  if (!task) {
    const err = new Error("Handoff packet requires a non-empty 'task' or 'objective' string");
    err.error = "INVALID_HANDOFF_PACKET";
    throw err;
  }

  const sections = [
    `## Role\n${normalized}`,
    `## Role Body\n${loadNativeRoleBody(normalized, opts)}`,
    `## Task\n${task}`,
  ];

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

  const extraEntries = Object.entries(packet).filter(
    ([key, val]) => !HANDLED_PACKET_KEYS.has(key) && val !== undefined
  );
  if (extraEntries.length > 0) {
    sections.push(`## Handoff Packet\n${JSON.stringify(Object.fromEntries(extraEntries), null, 2)}`);
  }

  return sections.join("\n\n");
}

export class StudioApiKeyMissingError extends Error {
  constructor() {
    super("GOOGLE_AI_STUDIO_API_KEY or GOOGLE_API_KEY is required for the google-ai-studio lane");
    this.name = "StudioApiKeyMissingError";
    this.code = "STUDIO_API_KEY_MISSING";
  }
}

export class StudioHttpError extends Error {
  constructor(status, statusText) {
    super(`Google AI Studio request failed: ${status} ${statusText}`);
    this.name = "StudioHttpError";
    this.code = "STUDIO_HTTP_ERROR";
    this.status = status;
  }
}

function redactText(text, redactOpts) {
  if (typeof text !== "string") return text;
  let out = redactStudioKey(text, redactOpts);
  if (redactOpts?.env) {
    out = redactStudioKey(out, { apiKey: redactOpts.apiKey });
  }
  return out;
}

function extractText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part) => part && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function extractFunctionCalls(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return [];
  return parts
    .filter((part) => part && part.functionCall && typeof part.functionCall === "object")
    .map((part) => part.functionCall);
}

async function raceWithRemainingBudget(promise, remainingMsFn, label) {
  const rem = remainingMsFn();
  if (rem <= 0) {
    const err = new Error(`Wall-clock timeout budget exceeded ${label}.`);
    err.name = "TimeoutError";
    throw err;
  }
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Wall-clock timeout budget exceeded ${label}.`);
          err.name = "TimeoutError";
          reject(err);
        }, Math.max(1, rem));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function sumOptionalTokenField(prev, next) {
  const hasPrev = typeof prev === "number";
  const hasNext = typeof next === "number";
  if (hasPrev && hasNext) return prev + next;
  if (hasPrev) return prev;
  if (hasNext) return next;
  return undefined;
}

function accumulateUsage(current, usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== "object") {
    return current;
  }
  if (!current) {
    return {
      promptTokenCount: usageMetadata.promptTokenCount,
      candidatesTokenCount: usageMetadata.candidatesTokenCount,
      totalTokenCount: usageMetadata.totalTokenCount,
    };
  }
  return {
    promptTokenCount: sumOptionalTokenField(
      current.promptTokenCount,
      usageMetadata.promptTokenCount
    ),
    candidatesTokenCount: sumOptionalTokenField(
      current.candidatesTokenCount,
      usageMetadata.candidatesTokenCount
    ),
    totalTokenCount: sumOptionalTokenField(
      current.totalTokenCount,
      usageMetadata.totalTokenCount
    ),
  };
}

/**
 * Invoke a Gemini model through the direct AI Studio API.
 *
 * @param {string} role      NTG role whose bounded prompt & tool authority contract applies
 * @param {object} packet    handoff packet (same shape as invoke())
 * @param {object} [opts]
 * @param {string} [opts.model]        Gemini model id, e.g. "gemini-2.5-flash"
 * @param {number} [opts.timeout]      AbortSignal timeout ms (default 90000)
 * @param {object} [opts.generationConfig]  e.g. {temperature, maxOutputTokens}
 * @param {object} [opts.thinkingConfig]    e.g. {thinkingBudget} where exposed
 * @param {boolean} [opts.enableTools] enable bounded multi-turn function-calling loop
 * @param {number} [opts.maxToolTurns] max tool-execution rounds when enableTools is true (default 8)
 * @param {string} [opts.cwd]          workspace directory for Studio workspace tools
 * @param {object} [opts.env]          optional env object override (for tests / key resolution)
 * @param {Function} [opts.fetchImpl]  injectable fetch for tests
 * @param {string} [opts.apiKey]       override; env vars are the normal source
 * @returns result with provider metadata: {ok, response, error?, role, model,
 *          provider, attempts, turns?, toolCalls?, usage?} — same envelope conventions as invoke().
 */
export async function invokeStudio(role, packet, opts = {}) {
  try {
    return publicTransport(normalizeRoleName(role), await requestStudio(role, packet, opts), opts);
  } catch (error) {
    throw publicRoleError(error, opts);
  }
}

async function requestStudio(role, packet, opts) {
  const access = bobcatAccess(opts.bobcatAccess);
  const apiKey = resolveStudioApiKey({ apiKey: opts.apiKey, env: opts.env });
  const model = opts.model;
  const redactOpts = { apiKey, env: opts.env };

  const normalizedRoleEarly = normalizeRoleName(role);
  if (STUDIO_UNSUPPORTED_ROLES.includes(normalizedRoleEarly) && !isStudioSupportedRole(normalizedRoleEarly)) {
    return {
      ok: false,
      error: "STUDIO_ROLE_UNSUPPORTED",
      role,
      model,
      provider: STUDIO_PROVIDER,
      message: `Role "${normalizedRoleEarly}" requires isolated desktop/MCP execution (private HOME + cu MCP) and is not supported on the google-ai-studio provider.`,
    };
  }

  if (!apiKey) {
    return {
      ok: false,
      error: "STUDIO_API_KEY_MISSING",
      role,
      model,
      provider: STUDIO_PROVIDER,
      message: new StudioApiKeyMissingError().message,
    };
  }
  if (typeof model !== "string" || !model.trim()) {
    return {
      ok: false,
      error: "STUDIO_MODEL_REQUIRED",
      role,
      model,
      provider: STUDIO_PROVIDER,
      message:
        "invokeStudio requires an explicit opts.model — this lane does not resolve AGY slugs",
    };
  }

  const enableTools = opts.enableTools === true;
  let maxToolTurns = DEFAULT_MAX_TOOL_TURNS;
  let tools;

  if (enableTools) {
    if (opts.maxToolTurns !== undefined) {
      if (
        typeof opts.maxToolTurns !== "number" ||
        !Number.isInteger(opts.maxToolTurns) ||
        opts.maxToolTurns < 1
      ) {
        return {
          ok: false,
          error: "INVALID_MAX_TOOL_TURNS",
          role,
          model,
          provider: STUDIO_PROVIDER,
          message: "opts.maxToolTurns must be a positive integer (>= 1).",
        };
      }
      maxToolTurns = opts.maxToolTurns;
    }

    try {
      tools = getGeminiToolsForRole(role, { bobcatAccess: access });
    } catch (err) {
      return {
        ok: false,
        error: err?.error || "UNKNOWN_ROLE",
        role,
        model,
        provider: STUDIO_PROVIDER,
        message: redactText(err?.message ?? String(err), redactOpts),
      };
    }
  }

  let prompt;
  try {
    prompt = composeStudioPrompt(role, packet, opts);
  } catch (err) {
    return {
      ok: false,
      error: err.error || "INVALID_HANDOFF_PACKET",
      role,
      model,
      provider: STUDIO_PROVIDER,
      message: redactText(err.message, redactOpts),
    };
  }

  if (
    !opts.fetchImpl &&
    process.env.NODE_TEST_CONTEXT &&
    process.env.NTG_LIVE_TESTS !== "1"
  ) {
    return {
      ok: false,
      error: "LIVE_STUDIO_REFUSED_IN_TEST",
      role,
      model,
      provider: STUDIO_PROVIDER,
      message:
        "Refusing live Google AI Studio network request under node --test without opts.fetchImpl or NTG_LIVE_TESTS=1.",
    };
  }

  let generationConfig;
  if (opts.generationConfig && typeof opts.generationConfig === "object") {
    generationConfig = { ...opts.generationConfig };
  }
  if (opts.thinkingConfig && typeof opts.thinkingConfig === "object") {
    generationConfig = {
      ...(generationConfig || {}),
      thinkingConfig: opts.thinkingConfig,
    };
  }

  const startMs = Date.now();
  const hasExplicitTimeout = typeof opts.timeout === "number" && Number.isFinite(opts.timeout);
  const hasExplicitDeadline = typeof opts.deadlineMs === "number" && Number.isFinite(opts.deadlineMs);
  const timeout = hasExplicitTimeout
    ? opts.timeout
    : hasExplicitDeadline
      ? Math.max(0, opts.deadlineMs - startMs)
      : 90000;
  const deadline = hasExplicitDeadline
    ? hasExplicitTimeout
      ? Math.min(opts.deadlineMs, startMs + opts.timeout)
      : opts.deadlineMs
    : startMs + timeout;
  const remainingMs = () => deadline - Date.now();

  const normalizedRole = normalizeRoleName(role);
  const delegationChain =
    Array.isArray(opts.delegationChain) && opts.delegationChain.length > 0
      ? opts.delegationChain.map((s) => normalizeRoleName(s)).filter(Boolean)
      : [normalizedRole];

  let effectiveDelegateHandler = opts.delegateHandler;
  if (
    enableTools &&
    typeof effectiveDelegateHandler !== "function" &&
    getAllowedDelegationTargets(normalizedRole).length > 0
  ) {
    effectiveDelegateHandler = async ({
      targetRole,
      packet: childPacket,
      escalate,
      cwd: childCwd,
      deadlineMs: childDeadlineMs,
      delegationChain: nextChain,
      maxDelegationDepth: nextMaxDepth,
      env: childEnv,
    }) => {
      const childRoute = resolveStudioRoute(targetRole, {
        env: childEnv ?? opts.env,
        cwd: childCwd ?? opts.cwd,
        apiKey,
        escalate,
      });
      return invokeStudio(targetRole, childPacket, {
        model: childRoute.model,
        enableTools: true,
        cwd: childCwd ?? opts.cwd,
        env: childEnv ?? opts.env,
        apiKey,
        fetchImpl: opts.fetchImpl,
        deadlineMs: childDeadlineMs ?? deadline,
        maxToolTurns: opts.maxToolTurns,
        commandTimeoutMs: opts.commandTimeoutMs,
        guardTimeoutMs: opts.guardTimeoutMs,
        shellSafetyGuardPath: opts.shellSafetyGuardPath,
        zenShellGuardPath: opts.zenShellGuardPath,
        pythonBin: opts.pythonBin,
        roleBodyDir: opts.roleBodyDir,
        delegationChain: nextChain,
        maxDelegationDepth: nextMaxDepth ?? opts.maxDelegationDepth,
        maxReadBytes: opts.maxReadBytes,
        maxOutputChars: opts.maxOutputChars,
        maxDirEntries: opts.maxDirEntries,
        generationConfig: opts.generationConfig,
        thinkingConfig: opts.thinkingConfig,
      });
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${STUDIO_API_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = [{ role: "user", parts: [{ text: prompt }] }];
  let attempts = 0;
  let turns = 0;
  let toolTurnsExecuted = 0;
  let usage = undefined;
  const toolCalls = [];

  while (true) {
    attempts += 1;
    turns += 1;

    const fetchRemaining = remainingMs();
    if (fetchRemaining <= 0) {
      return {
        ok: false,
        error: "TIMEOUT",
        role,
        model,
        provider: STUDIO_PROVIDER,
        timeout,
        attempts,
        ...(enableTools ? { turns, toolCalls } : {}),
        ...(usage ? { usage } : {}),
        message: "Wall-clock timeout budget exceeded before model request.",
      };
    }

    const body = { contents };
    if (generationConfig) {
      body.generationConfig = generationConfig;
    }
    if (enableTools && tools) {
      body.tools = tools;
    }

    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1, fetchRemaining)),
      });
    } catch (err) {
      const timeoutHit = err?.name === "TimeoutError" || err?.name === "AbortError";
      return {
        ok: false,
        error: timeoutHit ? "TIMEOUT" : "STUDIO_REQUEST_ERROR",
        role,
        model,
        provider: STUDIO_PROVIDER,
        timeout,
        attempts,
        ...(enableTools ? { turns, toolCalls } : {}),
        ...(usage ? { usage } : {}),
        message: redactText(String(err?.message ?? err), redactOpts),
      };
    }

    const meta = {
      role,
      model,
      provider: STUDIO_PROVIDER,
      attempts,
      ...(enableTools ? { turns, toolCalls } : {}),
    };

    if (!res.ok) {
      let detail = "";
      try {
        detail = redactText(
          String(
            await raceWithRemainingBudget(
              res.text(),
              remainingMs,
              "reading HTTP error response"
            )
          ),
          redactOpts
        ).slice(0, 1024);
      } catch (err) {
        if (err?.name === "TimeoutError" || err?.name === "AbortError" || remainingMs() <= 0) {
          return {
            ok: false,
            error: "TIMEOUT",
            ...meta,
            timeout,
            ...(usage ? { usage } : {}),
            message: redactText(
              String(err?.message ?? "Wall-clock timeout budget exceeded reading HTTP error response."),
              redactOpts
            ),
          };
        }
        /* unreadable body */
      }
      return {
        ok: false,
        error: "STUDIO_HTTP_ERROR",
        ...meta,
        status: res.status,
        ...(usage ? { usage } : {}),
        message: redactText(
          `${res.status} ${res.statusText}${detail ? `: ${detail}` : ""}`,
          redactOpts
        ),
      };
    }

    let payload;
    try {
      payload = await raceWithRemainingBudget(
        res.json(),
        remainingMs,
        "reading JSON response body"
      );
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError" || remainingMs() <= 0) {
        return {
          ok: false,
          error: "TIMEOUT",
          ...meta,
          timeout,
          ...(usage ? { usage } : {}),
          message: redactText(
            String(err?.message ?? "Wall-clock timeout budget exceeded reading response body."),
            redactOpts
          ),
        };
      }
      return {
        ok: false,
        error: "INVALID_RESPONSE_FORMAT",
        ...meta,
        ...(usage ? { usage } : {}),
        message: "AI Studio response was not JSON",
      };
    }

    usage = accumulateUsage(usage, payload?.usageMetadata);

    if (enableTools) {
      const functionCalls = extractFunctionCalls(payload);
      if (functionCalls.length > 0) {
        if (toolTurnsExecuted >= maxToolTurns) {
          return {
            ok: false,
            error: "MAX_TOOL_TURNS_EXCEEDED",
            ...meta,
            maxToolTurns,
            ...(usage ? { usage } : {}),
            message: `Tool loop exceeded maxToolTurns (${maxToolTurns}) without a final text response.`,
          };
        }

        const candidateParts = payload?.candidates?.[0]?.content?.parts;
        contents.push({
          role: "model",
          parts: Array.isArray(candidateParts)
            ? candidateParts
            : functionCalls.map((fc) => ({ functionCall: fc })),
        });

        const responseParts = [];
        for (const fc of functionCalls) {
          const toolRemaining = remainingMs();
          if (toolRemaining <= 0) {
            return {
              ok: false,
              error: "TIMEOUT",
              ...meta,
              timeout,
              ...(usage ? { usage } : {}),
              message: "Wall-clock timeout budget exceeded during tool execution.",
            };
          }

          const fcName = typeof fc?.name === "string" ? fc.name : "";
          const rawResult = await executeStudioToolCall(role, fc, {
            bobcatAccess: access,
            cwd: opts.cwd,
            env: opts.env,
            apiKey,
            deadlineMs: deadline,
            commandTimeoutMs:
              typeof opts.commandTimeoutMs === "number" && opts.commandTimeoutMs > 0
                ? Math.min(opts.commandTimeoutMs, Math.max(1, toolRemaining))
                : undefined,
            guardTimeoutMs:
              typeof opts.guardTimeoutMs === "number" && opts.guardTimeoutMs > 0
                ? Math.min(opts.guardTimeoutMs, Math.max(1, toolRemaining))
                : undefined,
            shellSafetyGuardPath: opts.shellSafetyGuardPath,
            zenShellGuardPath: opts.zenShellGuardPath,
            pythonBin: opts.pythonBin,
            delegateHandler: effectiveDelegateHandler,
            delegationChain,
            maxDelegationDepth: opts.maxDelegationDepth,
            maxReadBytes: opts.maxReadBytes,
            maxOutputChars: opts.maxOutputChars,
            maxDirEntries: opts.maxDirEntries,
          });
          const redactedResult = redactStructuredValue(rawResult, redactOpts);

          toolCalls.push({
            turn: turns,
            name: redactText(fcName || "unknown", redactOpts),
            ok: Boolean(redactedResult?.ok),
            denied: Boolean(redactedResult?.denied),
            ...(redactedResult?.target_role ? { target_role: redactedResult.target_role } : {}),
            ...(redactedResult?.error ? { error: redactedResult.error } : {}),
            ...(redactedResult?.guard ? { guard: redactedResult.guard } : {}),
            ...(redactedResult?.reason ? { reason: redactedResult.reason } : {}),
          });

          responseParts.push({
            functionResponse: {
              name: redactText(fcName || "unknown", redactOpts),
              response: redactedResult,
            },
          });
        }

        contents.push({
          role: "user",
          parts: responseParts,
        });

        toolTurnsExecuted += 1;
        continue;
      }
    }

    const text = extractText(payload);
    if (!text.trim()) {
      const reason = payload?.candidates?.[0]?.finishReason;
      return {
        ok: false,
        error: "EMPTY_RESPONSE",
        ...meta,
        ...(usage ? { usage } : {}),
        ...(reason ? { finishReason: reason } : {}),
      };
    }

    return {
      ok: true,
      response: text,
      ...meta,
      ...(usage ? { usage } : {}),
    };
  }
}
