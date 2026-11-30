import { spawnSync } from "node:child_process";
import process from "node:process";

import {
  AuthorityExpansionError,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
  ROLE_POLICY_TABLE,
  UnresolvedModelSlugError,
  hasStudioApiKey,
  isStudioSupportedRole,
  realAgyRefusalUnderNodeTest,
  redactStudioKey,
  resolveProvider,
  resolveSlug,
  resolveStudioRoute,
} from "../core/model-router.mjs";
import {
  InvalidResponseFormatError,
  QUOTA_EXHAUSTED_RE,
  isStrictlyReadOnlyRole,
  loadNativeRoleBody,
  normalizeStudioUsage,
  parseResponseEnvelope,
  parseResponsePacket,
} from "../../scripts/runner.mjs";
import { invokeStudio } from "../../scripts/studio-runner.mjs";

export function createDeadlineTimeoutError(label) {
  const err = new Error(`${label} timed out: wall-clock deadline exceeded`);
  err.code = "ETIMEDOUT";
  err.error = "TIMEOUT";
  return err;
}

export function safeStudioModelForRole(role, routeOpts) {
  try {
    return resolveStudioRoute(role, routeOpts).model;
  } catch {
    return null;
  }
}

export function isEligiblePreSpawnStudioFallbackError(err, normalizedRole) {
  if (err instanceof AuthorityExpansionError) return false;
  if (!(err instanceof UnresolvedModelSlugError)) return false;
  if (
    err.reason === "EXCLUDED_MODEL" ||
    err.reason === "INVALID_OVERRIDE" ||
    err.reason === "AGY_REFUSED_UNDER_NODE_TEST"
  ) {
    return false;
  }
  return (
    isStudioSupportedRole(normalizedRole) &&
    Object.prototype.hasOwnProperty.call(ROLE_POLICY_TABLE, normalizedRole)
  );
}

export function attachStateAwareHandoff(err, role, { hasStudioKey, studioModel }) {
  const studioSupported = isStudioSupportedRole(role);
  const effectiveHasKey = studioSupported && Boolean(hasStudioKey);
  err.requires_state_aware_handoff = true;
  err.fallback_provider = effectiveHasKey ? PROVIDER_STUDIO : null;
  if (effectiveHasKey && studioModel) {
    err.fallback_studio_model = studioModel;
  }
  err.handoff_hint = !studioSupported
    ? `Role "${role}" requires isolated desktop/MCP execution and is not supported on ${PROVIDER_STUDIO}. Wait for AGY quota reset or use AGY legacy fallback before resuming.`
    : effectiveHasKey
      ? `Role "${role}" cannot be blindly replayed on ${PROVIDER_STUDIO} after AGY quota exhaustion. Inspect workspace/ledger state and explicitly resume with --provider ${PROVIDER_STUDIO}${studioModel ? ` (model: ${studioModel})` : ""} if safe.`
      : `Role "${role}" cannot be blindly replayed after AGY quota exhaustion. Inspect workspace/ledger state and configure GOOGLE_AI_STUDIO_API_KEY (or wait for AGY quota reset) before resuming.`;
  return err;
}

/**
 * Shared native specialist invocation for direct workers (Bobcat, Jaguar, Puma)
 * and cross-caller Strix Halo review, used by both `SteamrollerController` and
 * `scripts/ntg-vnext.mjs`.
 */
export function invokeNativeSpecialist(role, slice, opts = {}) {
  const {
    agyPath: explicitAgyPath,
    cwd = process.cwd(),
    installedModels,
    escalate = false,
    provider,
    studioFallback = false,
    apiKey,
    fetchImpl,
    env: customEnv,
    enableTools,
    maxToolTurns,
    studioModel,
    modelOverride,
    roleBodyDir,
    commandTimeoutMs,
    guardTimeoutMs,
    shellSafetyGuardPath,
    zenShellGuardPath,
    pythonBin,
    delegateHandler,
    delegationChain,
    maxDelegationDepth,
  } = opts;

  const normalizedRole =
    typeof role === "string" && role.trim().toLowerCase() === "strix_halo"
      ? "strix-halo"
      : String(role || "").trim().toLowerCase();

  const startTime = Date.now();
  const hasExplicitTimeout = typeof opts.timeout === "number" && Number.isFinite(opts.timeout);
  const hasExplicitDeadline =
    typeof opts.deadlineMs === "number" && Number.isFinite(opts.deadlineMs);
  const timeout = hasExplicitTimeout
    ? opts.timeout
    : hasExplicitDeadline
      ? Math.max(0, opts.deadlineMs - startTime)
      : 600000;
  const deadlineMs = hasExplicitDeadline
    ? hasExplicitTimeout
      ? Math.min(opts.deadlineMs, startTime + opts.timeout)
      : opts.deadlineMs
    : startTime + timeout;
  const remainingMs = () => deadlineMs - Date.now();

  const effectiveEnv =
    customEnv && typeof customEnv === "object" ? { ...process.env, ...customEnv } : process.env;
  const redactOpts = { apiKey, env: effectiveEnv };
  const redact = (text) => redactStudioKey(text, redactOpts);
  const resolvedProvider = resolveProvider({ provider, env: effectiveEnv });
  const studioFallbackEnabled = resolvedProvider === PROVIDER_AUTO || studioFallback === true;

  const shouldEscalate =
    normalizedRole === "strix-halo"
      ? Boolean(
          escalate ||
            slice?.escalate ||
            slice?.high_risk ||
            (typeof slice?.review_attempt === "number" && slice.review_attempt >= 2) ||
            slice?.previous_verdict === "REVISE"
        )
      : Boolean(escalate);

  const instruction =
    normalizedRole === "strix-halo"
      ? "Review the candidate deliverable against the acceptance criteria and return only a bare JSON " +
        "Halo review packet with caller, candidate_id_or_run_id, reviewed_diff_digest, " +
        "acceptance_criteria_digest, plan_version, evidence_basis, verdict (ACCEPT, REVISE, or ESCALATE), and findings. Request:\n" +
        JSON.stringify(slice)
      : ["jaguar", "puma"].includes(normalizedRole)
        ? `Execute only the bounded ${normalizedRole} assignment and return only a bare JSON ` +
          `result packet (status: READY|BLOCKED|REROUTE_REQUIRED, ${normalizedRole === "jaguar" ? "facts" : "changes_made"}). Assignment:\n` +
          JSON.stringify(slice)
        : `Execute only the bounded ${normalizedRole} assignment and return only a bare JSON ` +
          "result packet (including status, changes_made or facts, and verification_evidence). Assignment:\n" +
          JSON.stringify(slice);

  const invokeSpecialistViaStudio = async (fallbackMeta = null) => {
    if (remainingMs() <= 0) {
      throw createDeadlineTimeoutError(normalizedRole);
    }
    const studioRoute = resolveStudioRoute(normalizedRole, {
      ...opts,
      studioModel,
      modelOverride,
      escalate: shouldEscalate,
      env: effectiveEnv,
      apiKey,
    });
    const res = await invokeStudio(
      normalizedRole,
      { task: instruction },
      {
        model: studioRoute.model,
        enableTools: enableTools ?? true,
        cwd,
        ...(hasExplicitTimeout ? { timeout: opts.timeout } : {}),
        deadlineMs,
        env: effectiveEnv,
        apiKey,
        fetchImpl,
        maxToolTurns,
        roleBodyDir,
        commandTimeoutMs,
        guardTimeoutMs,
        shellSafetyGuardPath,
        zenShellGuardPath,
        pythonBin,
        delegateHandler,
        delegationChain,
        maxDelegationDepth,
      }
    );
    if (!res.ok) {
      const err = new Error(
        redact(
          `${normalizedRole} studio invocation failed: ${res.error}${res.message ? `: ${res.message}` : ""}`
        )
      );
      err.error = res.error;
      err.provider = PROVIDER_STUDIO;
      err.invocationOutput = {
        ...res,
        slug: studioRoute.model,
        provider: PROVIDER_STUDIO,
        ...(res.message ? { message: redact(res.message) } : {}),
      };
      throw err;
    }
    const parsed = parseResponsePacket({ ok: true, response: res.response });
    if (!parsed.ok) {
      throw new InvalidResponseFormatError(normalizedRole, redact(parsed.error));
    }
    const packet = { ...parsed.packet };
    delete packet.usage;
    const normalizedUsage = normalizeStudioUsage(res.usage);
    if (normalizedUsage !== undefined) packet.usage = normalizedUsage;
    packet.duration_ms = Math.max(0, Date.now() - startTime);
    packet.slug = studioRoute.model;
    packet.provider = PROVIDER_STUDIO;
    if (fallbackMeta) {
      Object.assign(packet, fallbackMeta);
    }
    return packet;
  };

  if (resolvedProvider === PROVIDER_STUDIO) {
    return invokeSpecialistViaStudio();
  }

  if (installedModels === undefined) {
    const refusal = realAgyRefusalUnderNodeTest(explicitAgyPath);
    if (refusal) {
      throw new Error(refusal.message);
    }
  }

  let slug;
  try {
    const discoveryRem = remainingMs();
    if (discoveryRem <= 0) {
      throw createDeadlineTimeoutError(normalizedRole);
    }
    if (
      resolvedProvider === PROVIDER_AGY &&
      typeof opts.slug === "string" &&
      opts.slug.trim()
    ) {
      slug = opts.slug.trim();
    } else {
      slug = resolveSlug(normalizedRole, {
        ...opts,
        ...(explicitAgyPath ? { agyPath: explicitAgyPath } : { agyPath: undefined }),
        installedModels,
        timeout: Math.max(1, discoveryRem),
        ...(shouldEscalate ? { escalate: true } : {}),
      });
    }
  } catch (err) {
    if (
      resolvedProvider === PROVIDER_AUTO &&
      isEligiblePreSpawnStudioFallbackError(err, normalizedRole) &&
      hasStudioApiKey(redactOpts)
    ) {
      if (remainingMs() <= 0) {
        throw createDeadlineTimeoutError(normalizedRole);
      }
      return invokeSpecialistViaStudio({
        fallback_from: PROVIDER_AGY,
        fallback_reason: err.reason || err.error || "UNRESOLVED_MODEL_SLUG",
      });
    }
    throw err;
  }

  const refusal = realAgyRefusalUnderNodeTest(explicitAgyPath);
  if (refusal) {
    throw new Error(refusal.message);
  }
  const agyBin = explicitAgyPath || process.env.AGY_PATH || "agy";
  const prompt = `${loadNativeRoleBody(normalizedRole, { roleBodyDir, env: effectiveEnv })}\n\n${instruction}`;
  const args = [
    "--model",
    slug,
    "--output-format",
    "json",
    "--dangerously-skip-permissions",
    "-p",
    prompt,
  ];
  const env = { ...effectiveEnv, NTG_ACTIVE_ROLE: normalizedRole };
  if (process.env.NTG_LIVE_TESTS !== "1") env.SKIP_LIVE_TESTS = "1";
  const spawnRem = remainingMs();
  if (spawnRem <= 0) {
    throw createDeadlineTimeoutError(normalizedRole);
  }
  const r = spawnSync(agyBin, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: Math.max(1, spawnRem),
    killSignal: "SIGKILL",
    maxBuffer: 20 * 1024 * 1024,
  });
  const duration_ms = Math.max(0, Date.now() - startTime);
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const combinedOutput = `${r.stderr || ""}\n${r.stdout || ""}`;
    if (studioFallbackEnabled && QUOTA_EXHAUSTED_RE.test(combinedOutput)) {
      const hasStudioKey = hasStudioApiKey(redactOpts);
      if (isStrictlyReadOnlyRole(normalizedRole) && modelOverride == null && hasStudioKey) {
        if (remainingMs() <= 0) {
          throw createDeadlineTimeoutError(normalizedRole);
        }
        return invokeSpecialistViaStudio({
          fallback_from: PROVIDER_AGY,
          fallback_from_slug: slug,
          fallback_reason: "RESOURCE_EXHAUSTED",
        });
      }
      if (!isStrictlyReadOnlyRole(normalizedRole)) {
        const studioModelCandidate = hasStudioKey
          ? safeStudioModelForRole(normalizedRole, {
              studioModel,
              modelOverride,
              env: effectiveEnv,
              apiKey,
            })
          : null;
        const err = new Error(
          `${normalizedRole} invocation exited ${r.status}: ${redact(r.stderr || "").slice(-500)}`
        );
        throw attachStateAwareHandoff(err, normalizedRole, {
          hasStudioKey,
          studioModel: studioModelCandidate,
        });
      }
    }
    throw new Error(
      `${normalizedRole} invocation exited ${r.status}: ${redact(r.stderr || "").slice(-500)}`
    );
  }
  const envelope = parseResponseEnvelope(r.stdout, { role: normalizedRole, slug });
  if (!envelope.ok) {
    const err = new Error(
      redact(
        `${normalizedRole} envelope rejected: ${envelope.error}${envelope.finished_reason ? ` (${envelope.finished_reason})` : ""}`
      )
    );
    err.invocationOutput = {
      ok: false,
      error: envelope.error,
      slug,
      finished_reason: envelope.finished_reason,
    };
    if (studioFallbackEnabled && QUOTA_EXHAUSTED_RE.test(r.stdout || "")) {
      const hasStudioKey = hasStudioApiKey(redactOpts);
      if (isStrictlyReadOnlyRole(normalizedRole) && modelOverride == null && hasStudioKey) {
        if (remainingMs() <= 0) {
          throw createDeadlineTimeoutError(normalizedRole);
        }
        return invokeSpecialistViaStudio({
          fallback_from: PROVIDER_AGY,
          fallback_from_slug: slug,
          fallback_reason: "RESOURCE_EXHAUSTED",
        });
      }
      if (!isStrictlyReadOnlyRole(normalizedRole)) {
        const studioModelCandidate = hasStudioKey
          ? safeStudioModelForRole(normalizedRole, {
              studioModel,
              modelOverride,
              env: effectiveEnv,
              apiKey,
            })
          : null;
        throw attachStateAwareHandoff(err, normalizedRole, {
          hasStudioKey,
          studioModel: studioModelCandidate,
        });
      }
    }
    throw err;
  }
  const parsed = parseResponsePacket(envelope);
  if (!parsed.ok) {
    throw new InvalidResponseFormatError(normalizedRole, redact(parsed.error));
  }
  const packet = { ...parsed.packet };
  delete packet.usage;
  if (envelope.usage !== undefined) packet.usage = envelope.usage;
  packet.duration_ms = duration_ms;
  packet.slug = slug;
  return packet;
}
