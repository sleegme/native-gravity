import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/**
 * Provider identifiers supported by NTG 2.2+ ModelRouter and runtime.
 */
export const PROVIDER_AGY = "agy";
export const PROVIDER_STUDIO = "google-ai-studio";
export const PROVIDER_AUTO = "auto";

export const PROVIDERS = Object.freeze({
  AGY: PROVIDER_AGY,
  STUDIO: PROVIDER_STUDIO,
  AUTO: PROVIDER_AUTO,
});

export const VALID_PROVIDERS = Object.freeze([
  PROVIDER_AGY,
  PROVIDER_STUDIO,
  PROVIDER_AUTO,
]);

/**
 * Environment variables consulted for Google AI Studio API keys (in precedence order).
 */
export const STUDIO_API_KEY_ENV_VARS = Object.freeze([
  "GOOGLE_AI_STUDIO_API_KEY",
  "GOOGLE_API_KEY",
]);

/**
 * Default workspace-relative path for optional Google AI Studio model override config.
 */
export const DEFAULT_STUDIO_CONFIG_RELATIVE_PATH = ".ntg/studio-models.json";

/**
 * Canonical environment variable names governing provider & Google AI Studio model routing.
 */
export const STUDIO_ENV_VARS = Object.freeze({
  PROVIDER: "NTG_PROVIDER",
  MODEL: "NTG_STUDIO_MODEL",
  MODELS_JSON: "NTG_STUDIO_MODELS_JSON",
  CONFIG_PATH: "NTG_STUDIO_CONFIG_PATH",
  ROLE_MODEL_PREFIX: "NTG_STUDIO_MODEL_",
});

/**
 * Canonical per-role Google AI Studio default model mapping across all 10 NTG roles.
 * Capability selection only; never alters or expands role authority.
 */
export const STUDIO_ROLE_DEFAULT_MODELS = Object.freeze({
  steamroller: "gemini-2.5-pro",
  piledriver: "gemini-2.5-pro",
  bulldozer: "gemini-2.5-pro",
  "strix-halo": "gemini-2.5-pro",
  bobcat: "gemini-2.5-flash",
  jaguar: "gemini-2.5-flash-lite",
  puma: "gemini-2.5-flash-lite",
  zen: "gemini-2.5-pro",
  instinct: "gemini-2.5-pro",
});

/**
 * NTG roles that require isolated desktop/MCP execution (`cu` MCP + private HOME)
 * and therefore fail closed on the `google-ai-studio` provider until parity exists.
 */
export const STUDIO_UNSUPPORTED_ROLES = Object.freeze(["navi"]);

/**
 * Returns true iff `role` is supported on the `google-ai-studio` provider.
 */
export function isStudioSupportedRole(role) {
  if (typeof role !== "string") return false;
  const trimmed = role.trim().toLowerCase();
  const normalized = trimmed === "strix_halo" ? "strix-halo" : trimmed;
  if (!normalized || STUDIO_UNSUPPORTED_ROLES.includes(normalized)) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(STUDIO_ROLE_DEFAULT_MODELS, normalized);
}

/**
 * Ordered list of all valid NTG roles for Google AI Studio model routing.
 */
export const STUDIO_ROLE_LIST = Object.freeze(Object.keys(STUDIO_ROLE_DEFAULT_MODELS));

export class UnknownProviderError extends Error {
  constructor(provider, message, details = {}) {
    const validList = VALID_PROVIDERS.join(", ");
    super(message || `Unknown provider "${String(provider)}". Expected one of: ${validList}.`);
    if (details && typeof details === "object") {
      Object.assign(this, details);
    }
    this.name = "UnknownProviderError";
    this.ok = false;
    this.error = "UNKNOWN_PROVIDER";
    this.provider = provider;
    this.validProviders = VALID_PROVIDERS;
  }
}

export class StudioConfigError extends Error {
  constructor(message, details = {}) {
    super(message || "Invalid Google AI Studio configuration.");
    if (details && typeof details === "object") {
      Object.assign(this, details);
    }
    this.name = "StudioConfigError";
    this.ok = false;
    this.error = typeof details?.error === "string" ? details.error : "INVALID_STUDIO_CONFIG";
    this.reason = typeof details?.reason === "string" ? details.reason : "INVALID_CONFIG";
    this.source = details?.source ?? null;
  }
}

function getEnv(opts) {
  return opts?.env && typeof opts.env === "object" ? opts.env : process.env;
}

function sanitizeSource(source, opts = {}) {
  return typeof source === "string" ? redactStudioKey(source, opts) : source;
}

function normalizeAndValidateRole(role, source = "role", opts = {}) {
  const safeSource = sanitizeSource(source, opts);
  if (typeof role !== "string") {
    throw new StudioConfigError(
      redactStudioKey(`Unknown NTG role: "${String(role)}".`, opts),
      {
        reason: "UNKNOWN_ROLE",
        source: safeSource,
      }
    );
  }
  const trimmed = role.trim().toLowerCase();
  const normalized = trimmed === "strix_halo" ? "strix-halo" : trimmed;
  if (STUDIO_UNSUPPORTED_ROLES.includes(normalized)) {
    throw new StudioConfigError(
      redactStudioKey(
        `Role "${normalized}" requires isolated desktop/MCP execution (private HOME + cu MCP) and is not supported on the google-ai-studio provider.`,
        opts
      ),
      {
        reason: "STUDIO_ROLE_UNSUPPORTED",
        error: "STUDIO_ROLE_UNSUPPORTED",
        source: safeSource,
      }
    );
  }
  if (!Object.prototype.hasOwnProperty.call(STUDIO_ROLE_DEFAULT_MODELS, normalized)) {
    throw new StudioConfigError(
      redactStudioKey(`Unknown NTG role: "${role}".`, opts),
      {
        reason: "UNKNOWN_ROLE",
        source: safeSource,
      }
    );
  }
  return normalized;
}

function validateStudioModelId(value, source, opts = {}) {
  const safeSource = sanitizeSource(source, opts);
  if (typeof value !== "string") {
    throw new StudioConfigError(
      redactStudioKey(`Invalid Google AI Studio model ID from ${source}: expected non-empty string.`, opts),
      { reason: "INVALID_MODEL", source: safeSource }
    );
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new StudioConfigError(
      redactStudioKey(`Invalid Google AI Studio model ID from ${source}: control characters are not allowed.`, opts),
      { reason: "INVALID_MODEL", source: safeSource }
    );
  }
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new StudioConfigError(
      redactStudioKey(
        `Invalid Google AI Studio model ID "${trimmed}" from ${source}: must be a non-empty string without whitespace.`,
        opts
      ),
      { reason: "INVALID_MODEL", source: safeSource }
    );
  }
  return trimmed;
}

/**
 * Normalizes and validates a provider identifier fail-closed.
 * Valid values: 'agy', 'google-ai-studio', 'auto'.
 */
export function normalizeProvider(provider, opts = {}) {
  if (provider === undefined || provider === null) {
    if (opts?.required) {
      throw new UnknownProviderError(provider, "Provider is required.");
    }
    const fallback =
      opts?.defaultProvider !== undefined && opts?.defaultProvider !== null
        ? opts.defaultProvider
        : PROVIDER_AGY;
    return normalizeProvider(fallback, { ...opts, required: true });
  }
  if (typeof provider !== "string") {
    throw new UnknownProviderError(
      provider,
      `Invalid provider type "${typeof provider}". Expected one of: ${VALID_PROVIDERS.join(", ")}.`
    );
  }
  const normalized = provider.trim().toLowerCase();
  if (!VALID_PROVIDERS.includes(normalized)) {
    const safeProvider = redactStudioKey(provider, opts);
    throw new UnknownProviderError(
      safeProvider,
      redactStudioKey(
        `Unknown provider "${provider}". Expected one of: ${VALID_PROVIDERS.join(", ")}.`,
        opts
      )
    );
  }
  return normalized;
}

/**
 * Resolves the active provider with deterministic precedence:
 *   1. Explicit opts.provider (if !== undefined && !== null; empty/unknown fails closed)
 *   2. env.NTG_PROVIDER (empty "" treated as unset; whitespace-only or unknown fails closed)
 *   3. opts.defaultProvider ?? PROVIDER_AGY
 */
export function resolveProvider(opts = {}) {
  if (opts?.provider !== undefined && opts?.provider !== null) {
    return normalizeProvider(opts.provider, { ...opts, required: true });
  }
  const env = getEnv(opts);
  const envValue = env?.[STUDIO_ENV_VARS.PROVIDER];
  if (envValue !== undefined && envValue !== null) {
    if (typeof envValue !== "string") {
      return normalizeProvider(envValue, { ...opts, required: true });
    }
    if (envValue !== "") {
      return normalizeProvider(envValue, { ...opts, required: true });
    }
  }
  return normalizeProvider(undefined, { ...opts, defaultProvider: opts?.defaultProvider ?? PROVIDER_AGY });
}

/**
 * Resolves the Google AI Studio API key with deterministic precedence:
 *   1. opts.apiKey (non-empty trimmed string)
 *   2. env.GOOGLE_AI_STUDIO_API_KEY
 *   3. env.GOOGLE_API_KEY
 * Returns trimmed key string or null when unconfigured.
 */
export function resolveStudioApiKey(opts = {}) {
  if (typeof opts?.apiKey === "string" && opts.apiKey.trim().length > 0) {
    return opts.apiKey.trim();
  }
  const env = getEnv(opts);
  for (const envVar of STUDIO_API_KEY_ENV_VARS) {
    const candidate = env?.[envVar];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * Returns non-secret credential availability metadata. NEVER includes the raw API key.
 */
export function getStudioCredentialStatus(opts = {}) {
  if (typeof opts?.apiKey === "string" && opts.apiKey.trim().length > 0) {
    return Object.freeze({ configured: true, source: "explicit" });
  }
  const env = getEnv(opts);
  for (const envVar of STUDIO_API_KEY_ENV_VARS) {
    const candidate = env?.[envVar];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return Object.freeze({ configured: true, source: envVar });
    }
  }
  return Object.freeze({ configured: false, source: null });
}

/**
 * Returns true if a Google AI Studio API key is available from opts or env.
 */
export function hasStudioApiKey(opts = {}) {
  return resolveStudioApiKey(opts) !== null;
}

/**
 * Redacts raw and URL-encoded Google AI Studio API keys from text.
 * Accepts either a key string or an options object `{ apiKey, env }`.
 * Non-string inputs are returned unchanged.
 */
export function redactStudioKey(text, optsOrKey = {}) {
  if (typeof text !== "string") {
    return text;
  }

  const candidates = new Set();
  const addKey = (val) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (trimmed.length === 0) return;
    for (const key of val === trimmed ? [val] : [val, trimmed]) {
      candidates.add(key);
      candidates.add(encodeURIComponent(key));
      // Form queries encode spaces as '+' and escape e.g. literal '~'.
      candidates.add(new URLSearchParams({ key }).toString().slice(4));
    }
  };

  if (typeof optsOrKey === "string") {
    addKey(optsOrKey);
  } else {
    if (optsOrKey && typeof optsOrKey === "object") {
      addKey(optsOrKey.apiKey);
    }
    const env = getEnv(optsOrKey);
    for (const envVar of STUDIO_API_KEY_ENV_VARS) {
      addKey(env?.[envVar]);
    }
  }

  const ordered = [...candidates].sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const token of ordered) {
    // Only percent octets are case insensitive, never the key itself.
    if (!token.includes("%")) redacted = redacted.replaceAll(token, "[redacted]");
    else if (redacted.includes("%")) {
      const pattern = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/%[\da-f]{2}/gi, octet => octet.replace(/[a-f]/gi, c => `[${c.toUpperCase()}${c.toLowerCase()}]`));
      redacted = redacted.replace(new RegExp(pattern, "g"), "[redacted]");
    }
  }
  return redacted;
}

/**
 * Converts a valid NTG role name to its per-role Studio model override env var name
 * (e.g. "strix-halo" / "strix_halo" -> "NTG_STUDIO_MODEL_STRIX_HALO").
 */
export function roleToStudioEnvVar(role) {
  const normalized = normalizeAndValidateRole(role, "role");
  return `${STUDIO_ENV_VARS.ROLE_MODEL_PREFIX}${normalized.toUpperCase().replace(/-/g, "_")}`;
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * Parses and validates Google AI Studio model override JSON (from env or config file).
 * Supports flat `{ "<role>": "<model>", "default"?: "<model>", "*"?: "<model>" }`
 * and nested `{ models: { ... }, "default"?: "<model>", "*"?: "<model>" }`.
 * Fails closed with StudioConfigError on malformed JSON, unknown roles, or invalid model IDs.
 */
export function parseStudioModelsJson(rawJson, sourceLabel = STUDIO_ENV_VARS.MODELS_JSON, opts = {}) {
  const safeSource = sanitizeSource(sourceLabel, opts);
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    throw new StudioConfigError(
      redactStudioKey(`Invalid Studio models JSON in ${sourceLabel}: expected non-empty JSON string.`, opts),
      { reason: "INVALID_JSON", source: safeSource }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new StudioConfigError(
      redactStudioKey(`Invalid Studio models JSON in ${sourceLabel}: ${err.message}`, opts),
      { reason: "INVALID_JSON", source: safeSource }
    );
  }

  if (!isPlainObject(parsed)) {
    throw new StudioConfigError(
      redactStudioKey(`Invalid Studio models JSON in ${sourceLabel}: root value must be a JSON object.`, opts),
      { reason: "INVALID_STRUCTURE", source: safeSource }
    );
  }

  const models = {};
  let defaultModel = null;

  const setDefault = (val, keyName) => {
    const validated = validateStudioModelId(val, `${sourceLabel}.${keyName}`, opts);
    if (defaultModel !== null) {
      throw new StudioConfigError(
        redactStudioKey(`Conflicting default model entries in ${sourceLabel}.`, opts),
        { reason: "CONFLICTING_DEFAULT", source: safeSource }
      );
    }
    defaultModel = validated;
  };

  const applyMapEntries = (obj, allowModelsKey) => {
    for (const [rawKey, rawVal] of Object.entries(obj)) {
      if (allowModelsKey && rawKey === "models") {
        if (!isPlainObject(rawVal)) {
          throw new StudioConfigError(
            redactStudioKey(`Invalid "models" field in ${sourceLabel}: expected a JSON object.`, opts),
            { reason: "INVALID_STRUCTURE", source: safeSource }
          );
        }
        applyMapEntries(rawVal, false);
        continue;
      }

      if (rawKey === "default" || rawKey === "*") {
        setDefault(rawVal, rawKey);
        continue;
      }

      const normalizedRole = normalizeAndValidateRole(rawKey, sourceLabel, opts);
      if (Object.prototype.hasOwnProperty.call(models, normalizedRole)) {
        throw new StudioConfigError(
          redactStudioKey(`Duplicate role override "${normalizedRole}" in ${sourceLabel}.`, opts),
          { reason: "DUPLICATE_ROLE", source: safeSource }
        );
      }
      models[normalizedRole] = validateStudioModelId(rawVal, `${sourceLabel}.${rawKey}`, opts);
    }
  };

  applyMapEntries(parsed, true);

  return Object.freeze({
    models: Object.freeze(models),
    defaultModel,
  });
}

function resolveExplicitConfigPath(opts = {}) {
  if (opts?.configPath !== undefined && opts?.configPath !== null) {
    if (typeof opts.configPath !== "string" || !opts.configPath.trim()) {
      throw new StudioConfigError("Explicit configPath must be a non-empty string.", {
        reason: "INVALID_CONFIG_PATH",
        source: "opts.configPath",
      });
    }
    return opts.configPath.trim();
  }
  const env = getEnv(opts);
  const envPath = env?.[STUDIO_ENV_VARS.CONFIG_PATH];
  if (envPath !== undefined && envPath !== null) {
    if (typeof envPath !== "string") {
      throw new StudioConfigError(`${STUDIO_ENV_VARS.CONFIG_PATH} must be a non-empty string.`, {
        reason: "INVALID_CONFIG_PATH",
        source: STUDIO_ENV_VARS.CONFIG_PATH,
      });
    }
    if (envPath !== "") {
      if (!envPath.trim()) {
        throw new StudioConfigError(`${STUDIO_ENV_VARS.CONFIG_PATH} cannot be whitespace-only.`, {
          reason: "INVALID_CONFIG_PATH",
          source: STUDIO_ENV_VARS.CONFIG_PATH,
        });
      }
      return envPath.trim();
    }
  }
  return null;
}

/**
 * Loads and validates the optional Google AI Studio model config file.
 * - Explicit opts.configPath or env.NTG_STUDIO_CONFIG_PATH: fails closed (CONFIG_NOT_FOUND) if absent.
 * - Default .ntg/studio-models.json: optional; returns `{ found: false, ... }` when absent.
 */
export function loadStudioModelConfig(opts = {}) {
  const explicitPath = resolveExplicitConfigPath(opts);
  const cwd = typeof opts?.cwd === "string" && opts.cwd.trim() ? opts.cwd : process.cwd();
  const resolvedPath = explicitPath
    ? path.resolve(cwd, explicitPath)
    : path.resolve(cwd, DEFAULT_STUDIO_CONFIG_RELATIVE_PATH);

  if (!fs.existsSync(resolvedPath)) {
    if (explicitPath) {
      throw new StudioConfigError(
        redactStudioKey(`Studio model config file not found: ${resolvedPath}`, opts),
        { reason: "CONFIG_NOT_FOUND", source: sanitizeSource(resolvedPath, opts) }
      );
    }
    return Object.freeze({
      found: false,
      path: resolvedPath,
      models: Object.freeze({}),
      defaultModel: null,
    });
  }

  let raw;
  try {
    raw = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new StudioConfigError(
      redactStudioKey(`Failed to read Studio model config file ${resolvedPath}: ${err.message}`, opts),
      { reason: "CONFIG_READ_ERROR", source: sanitizeSource(resolvedPath, opts) }
    );
  }

  const parsed = parseStudioModelsJson(raw, resolvedPath, opts);
  return Object.freeze({
    found: true,
    path: resolvedPath,
    models: parsed.models,
    defaultModel: parsed.defaultModel,
  });
}

function extractExplicitStudioModel(opts = {}) {
  if (opts?.studioModel !== undefined && opts?.studioModel !== null) {
    return validateStudioModelId(opts.studioModel, "explicit", opts);
  }
  if (opts?.model !== undefined && opts?.model !== null) {
    return validateStudioModelId(opts.model, "explicit", opts);
  }
  if (opts?.modelOverride !== undefined && opts?.modelOverride !== null) {
    const ov = opts.modelOverride;
    if (typeof ov === "string") {
      return validateStudioModelId(ov, "explicit", opts);
    }
    if (isPlainObject(ov)) {
      if (ov.model !== undefined && ov.model !== null) {
        return validateStudioModelId(ov.model, "explicit", opts);
      }
      if (ov.slug !== undefined && ov.slug !== null) {
        return validateStudioModelId(ov.slug, "explicit", opts);
      }
    }
    throw new StudioConfigError(
      redactStudioKey("Invalid Studio modelOverride: expected non-empty string or { model | slug }.", opts),
      { reason: "INVALID_MODEL", source: "explicit" }
    );
  }
  return null;
}

function readOptionalEnvModel(env, envVarName, opts = {}) {
  const raw = env?.[envVarName];
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  return validateStudioModelId(raw, `env:${envVarName}`, opts);
}

function readOptionalEnvModelsJson(env, opts = {}) {
  const raw = env?.[STUDIO_ENV_VARS.MODELS_JSON];
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  return parseStudioModelsJson(raw, STUDIO_ENV_VARS.MODELS_JSON, opts);
}

function resolveStudioModelInternal(role, opts = {}, preloaded = null) {
  const normalized = normalizeAndValidateRole(role, "role", opts);
  const env = getEnv(opts);

  // Validate explicit config path eagerly when specified (unless config file loading is disabled)
  const disableConfigFile = opts?.disableConfigFile === true;
  const hasExplicitConfig = !disableConfigFile && resolveExplicitConfigPath(opts) !== null;
  let configData = preloaded?.configData ?? null;
  if (hasExplicitConfig && configData === null) {
    configData = loadStudioModelConfig(opts);
    if (preloaded) {
      preloaded.configData = configData;
    }
  }

  // Validate env JSON override eagerly if set so malformed JSON always fails closed
  const envModelsJson =
    preloaded && "envModelsJson" in preloaded
      ? preloaded.envModelsJson
      : readOptionalEnvModelsJson(env, opts);

  // 1. Explicit override (opts.studioModel / opts.model / opts.modelOverride)
  const explicitModel = extractExplicitStudioModel(opts);
  if (explicitModel !== null) {
    return Object.freeze({
      role: normalized,
      provider: PROVIDER_STUDIO,
      model: explicitModel,
      source: "explicit",
    });
  }

  // 2. Per-role env var: NTG_STUDIO_MODEL_<ROLE>
  const roleEnvVar = roleToStudioEnvVar(normalized);
  const roleEnvModel = readOptionalEnvModel(env, roleEnvVar, opts);
  if (roleEnvModel !== null) {
    return Object.freeze({
      role: normalized,
      provider: PROVIDER_STUDIO,
      model: roleEnvModel,
      source: `env:${roleEnvVar}`,
    });
  }

  // 3. Per-role entry in env.NTG_STUDIO_MODELS_JSON
  if (envModelsJson && Object.prototype.hasOwnProperty.call(envModelsJson.models, normalized)) {
    return Object.freeze({
      role: normalized,
      provider: PROVIDER_STUDIO,
      model: envModelsJson.models[normalized],
      source: `env:${STUDIO_ENV_VARS.MODELS_JSON}`,
    });
  }

  // 4. Global env var: env.NTG_STUDIO_MODEL
  const globalEnvModel = readOptionalEnvModel(env, STUDIO_ENV_VARS.MODEL, opts);
  if (globalEnvModel !== null) {
    return Object.freeze({
      role: normalized,
      provider: PROVIDER_STUDIO,
      model: globalEnvModel,
      source: `env:${STUDIO_ENV_VARS.MODEL}`,
    });
  }

  // 5. Default entry in env.NTG_STUDIO_MODELS_JSON
  if (envModelsJson && envModelsJson.defaultModel !== null) {
    return Object.freeze({
      role: normalized,
      provider: PROVIDER_STUDIO,
      model: envModelsJson.defaultModel,
      source: `env:${STUDIO_ENV_VARS.MODELS_JSON}:default`,
    });
  }

  // 6 & 7. Optional config file (.ntg/studio-models.json or custom path)
  if (!disableConfigFile) {
    if (configData === null) {
      configData = loadStudioModelConfig(opts);
      if (preloaded) {
        preloaded.configData = configData;
      }
    }
    if (configData.found) {
      if (Object.prototype.hasOwnProperty.call(configData.models, normalized)) {
        return Object.freeze({
          role: normalized,
          provider: PROVIDER_STUDIO,
          model: configData.models[normalized],
          source: "config-file",
          configPath: configData.path,
        });
      }
      if (configData.defaultModel !== null) {
        return Object.freeze({
          role: normalized,
          provider: PROVIDER_STUDIO,
          model: configData.defaultModel,
          source: "config-file:default",
          configPath: configData.path,
        });
      }
    }
  }

  // 8. Built-in default mapping
  return Object.freeze({
    role: normalized,
    provider: PROVIDER_STUDIO,
    model: normalized === "bobcat" && ["read_only", "no_shell", "read_only_no_shell"].includes(opts.bobcatAccess)
      ? STUDIO_ROLE_DEFAULT_MODELS.jaguar
      : STUDIO_ROLE_DEFAULT_MODELS[normalized],
    source: "default",
  });
}

/**
 * Resolves the Google AI Studio model ID for a given NTG role using deterministic precedence:
 *   1. Explicit opts.studioModel / opts.model / opts.modelOverride
 *   2. env.NTG_STUDIO_MODEL_<ROLE>
 *   3. Per-role entry in env.NTG_STUDIO_MODELS_JSON
 *   4. env.NTG_STUDIO_MODEL
 *   5. Default ("default" / "*") entry in env.NTG_STUDIO_MODELS_JSON
 *   6. Per-role entry in config file
 *   7. Default ("default" / "*") entry in config file
 *   8. Built-in STUDIO_ROLE_DEFAULT_MODELS[role]
 */
export function resolveStudioModel(role, opts = {}) {
  return resolveStudioModelInternal(role, opts);
}

/**
 * Resolves Google AI Studio models for all 10 NTG roles.
 */
export function resolveAllStudioModels(opts = {}) {
  const env = getEnv(opts);
  const envModelsJson = readOptionalEnvModelsJson(env, opts);
  const preloaded = { envModelsJson, configData: null };

  const resolved = {};
  for (const role of STUDIO_ROLE_LIST) {
    resolved[role] = resolveStudioModelInternal(role, opts, preloaded);
  }
  return Object.freeze(resolved);
}
