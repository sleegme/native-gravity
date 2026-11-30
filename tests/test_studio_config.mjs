import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ROLE_AUTHORITY_TABLE,
  ROLE_POLICY_TABLE,
} from "../src/core/model-router.mjs";
import {
  DEFAULT_STUDIO_CONFIG_RELATIVE_PATH,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
  PROVIDERS,
  STUDIO_API_KEY_ENV_VARS,
  STUDIO_ENV_VARS,
  STUDIO_ROLE_DEFAULT_MODELS,
  STUDIO_ROLE_LIST,
  STUDIO_UNSUPPORTED_ROLES,
  StudioConfigError,
  UnknownProviderError,
  VALID_PROVIDERS,
  getStudioCredentialStatus,
  hasStudioApiKey,
  isStudioSupportedRole,
  loadStudioModelConfig,
  normalizeProvider,
  parseStudioModelsJson,
  redactStudioKey,
  resolveAllStudioModels,
  resolveProvider,
  resolveStudioApiKey,
  resolveStudioModel,
  roleToStudioEnvVar,
} from "../src/core/studio-config.mjs";

test("studio-config.mjs has zero dependency on model-router.mjs (acyclic graph)", () => {
  const src = readFileSync(new URL("../src/core/studio-config.mjs", import.meta.url), "utf8");
  assert.equal(src.includes("model-router"), false);
});

test("Provider constants and normalizeProvider / resolveProvider validate fail-closed", () => {
  assert.equal(PROVIDER_AGY, "agy");
  assert.equal(PROVIDER_STUDIO, "google-ai-studio");
  assert.equal(PROVIDER_AUTO, "auto");
  assert.deepEqual(PROVIDERS, { AGY: "agy", STUDIO: "google-ai-studio", AUTO: "auto" });
  assert.deepEqual(VALID_PROVIDERS, ["agy", "google-ai-studio", "auto"]);
  assert.ok(Object.isFrozen(PROVIDERS));
  assert.ok(Object.isFrozen(VALID_PROVIDERS));
  assert.deepEqual(STUDIO_API_KEY_ENV_VARS, ["GOOGLE_AI_STUDIO_API_KEY", "GOOGLE_API_KEY"]);
  assert.equal(DEFAULT_STUDIO_CONFIG_RELATIVE_PATH, ".ntg/studio-models.json");
  assert.equal(STUDIO_ENV_VARS.PROVIDER, "NTG_PROVIDER");

  // Normalization & defaults
  assert.equal(normalizeProvider(undefined), "agy");
  assert.equal(normalizeProvider(null), "agy");
  assert.equal(normalizeProvider(undefined, { defaultProvider: "auto" }), "auto");
  assert.equal(normalizeProvider("  AGY  "), "agy");
  assert.equal(normalizeProvider("Google-AI-Studio"), "google-ai-studio");
  assert.equal(normalizeProvider("  AuTo "), "auto");

  // Required & fail-closed unknown/empty/non-string inputs
  for (const bad of ["", "   ", "openai", "studio", "vertex", "google", 123, {}, []]) {
    assert.throws(
      () => normalizeProvider(bad),
      (err) =>
        err instanceof UnknownProviderError &&
        err.ok === false &&
        err.error === "UNKNOWN_PROVIDER" &&
        err.provider === bad &&
        err.validProviders === VALID_PROVIDERS
    );
  }
  assert.throws(
    () => normalizeProvider(undefined, { required: true }),
    (err) => err instanceof UnknownProviderError && err.error === "UNKNOWN_PROVIDER"
  );
  assert.throws(
    () => normalizeProvider(null, { required: true }),
    (err) => err instanceof UnknownProviderError && err.error === "UNKNOWN_PROVIDER"
  );
  assert.throws(
    () => normalizeProvider(undefined, { defaultProvider: "bogus" }),
    UnknownProviderError
  );

  // resolveProvider precedence: explicit > env.NTG_PROVIDER > defaultProvider > agy
  assert.equal(resolveProvider({ env: {} }), "agy");
  assert.equal(resolveProvider({ env: {}, defaultProvider: "auto" }), "auto");
  assert.equal(resolveProvider({ env: { NTG_PROVIDER: "" }, defaultProvider: "auto" }), "auto");
  assert.equal(resolveProvider({ env: { NTG_PROVIDER: "google-ai-studio" } }), "google-ai-studio");
  assert.equal(
    resolveProvider({ provider: "auto", env: { NTG_PROVIDER: "google-ai-studio" } }),
    "auto"
  );

  // Explicit empty string or whitespace-only / unknown env value fails closed
  assert.throws(() => resolveProvider({ provider: "", env: { NTG_PROVIDER: "agy" } }), UnknownProviderError);
  assert.throws(() => resolveProvider({ provider: "   ", env: {} }), UnknownProviderError);
  assert.throws(() => resolveProvider({ env: { NTG_PROVIDER: "   " } }), UnknownProviderError);
  assert.throws(() => resolveProvider({ env: { NTG_PROVIDER: "studio" } }), UnknownProviderError);
});

test("Credential resolution precedence, non-leaking status, and raw/URL-encoded key redaction", () => {
  const KEY_EXPLICIT = "AIza+explicit/key=123&foo";
  const KEY_STUDIO_ENV = "AIza+studio/env=456&bar";
  const KEY_GOOGLE_ENV = "AIza+google/env=789&baz";

  // Precedence: explicit > GOOGLE_AI_STUDIO_API_KEY > GOOGLE_API_KEY > null
  assert.equal(
    resolveStudioApiKey({
      apiKey: `  ${KEY_EXPLICIT}  `,
      env: { GOOGLE_AI_STUDIO_API_KEY: KEY_STUDIO_ENV, GOOGLE_API_KEY: KEY_GOOGLE_ENV },
    }),
    KEY_EXPLICIT
  );
  assert.equal(
    resolveStudioApiKey({
      apiKey: "   ",
      env: { GOOGLE_AI_STUDIO_API_KEY: KEY_STUDIO_ENV, GOOGLE_API_KEY: KEY_GOOGLE_ENV },
    }),
    KEY_STUDIO_ENV
  );
  assert.equal(
    resolveStudioApiKey({
      env: { GOOGLE_AI_STUDIO_API_KEY: "", GOOGLE_API_KEY: ` ${KEY_GOOGLE_ENV} ` },
    }),
    KEY_GOOGLE_ENV
  );
  assert.equal(resolveStudioApiKey({ env: {} }), null);

  // hasStudioApiKey
  assert.equal(hasStudioApiKey({ env: {} }), false);
  assert.equal(hasStudioApiKey({ env: { GOOGLE_API_KEY: KEY_GOOGLE_ENV } }), true);
  assert.equal(hasStudioApiKey({ apiKey: KEY_EXPLICIT, env: {} }), true);

  // getStudioCredentialStatus never exposes raw key
  const sExplicit = getStudioCredentialStatus({ apiKey: KEY_EXPLICIT, env: {} });
  assert.deepEqual(sExplicit, { configured: true, source: "explicit" });
  assert.ok(Object.isFrozen(sExplicit));
  assert.equal(JSON.stringify(sExplicit).includes(KEY_EXPLICIT), false);

  const sPrimaryEnv = getStudioCredentialStatus({
    env: { GOOGLE_AI_STUDIO_API_KEY: KEY_STUDIO_ENV, GOOGLE_API_KEY: KEY_GOOGLE_ENV },
  });
  assert.deepEqual(sPrimaryEnv, { configured: true, source: "GOOGLE_AI_STUDIO_API_KEY" });
  assert.equal(JSON.stringify(sPrimaryEnv).includes(KEY_STUDIO_ENV), false);

  const sFallbackEnv = getStudioCredentialStatus({ env: { GOOGLE_API_KEY: KEY_GOOGLE_ENV } });
  assert.deepEqual(sFallbackEnv, { configured: true, source: "GOOGLE_API_KEY" });
  assert.equal(JSON.stringify(sFallbackEnv).includes(KEY_GOOGLE_ENV), false);

  const sNone = getStudioCredentialStatus({ env: {} });
  assert.deepEqual(sNone, { configured: false, source: null });

  // redactStudioKey handles raw and encodeURIComponent forms
  const encoded = encodeURIComponent(KEY_EXPLICIT);
  assert.notEqual(encoded, KEY_EXPLICIT);
  const sample = `raw=${KEY_EXPLICIT} url=https://example.test?key=${encoded}&ok=1`;
  const redactedStr = redactStudioKey(sample, KEY_EXPLICIT);
  assert.equal(redactedStr.includes(KEY_EXPLICIT), false);
  assert.equal(redactedStr.includes(encoded), false);
  assert.equal(redactedStr, "raw=[redacted] url=https://example.test?key=[redacted]&ok=1");

  const envSample = `a=${KEY_STUDIO_ENV} b=${encodeURIComponent(KEY_GOOGLE_ENV)}`;
  const redactedEnv = redactStudioKey(envSample, {
    env: { GOOGLE_AI_STUDIO_API_KEY: KEY_STUDIO_ENV, GOOGLE_API_KEY: KEY_GOOGLE_ENV },
  });
  assert.equal(redactedEnv, "a=[redacted] b=[redacted]");

  // Non-string inputs returned unchanged
  assert.equal(redactStudioKey(null, KEY_EXPLICIT), null);
  assert.equal(redactStudioKey(42, KEY_EXPLICIT), 42);
  const obj = { ok: true };
  assert.equal(redactStudioKey(obj, KEY_EXPLICIT), obj);

  // Whitespace-only API keys must NEVER corrupt spaces or %20 in text
  assert.equal(redactStudioKey("hello   world %20 ok", "   "), "hello   world %20 ok");
  assert.equal(
    redactStudioKey("hello world   end", { apiKey: " ", env: { GOOGLE_API_KEY: "   " } }),
    "hello world   end"
  );

  // Thrown errors (message AND serialized properties like source / provider) never leak API keys
  assert.throws(
    () => parseStudioModelsJson(`not-json-${KEY_EXPLICIT}`, `src?key=${encodeURIComponent(KEY_EXPLICIT)}`, {
      apiKey: KEY_EXPLICIT,
      env: {},
    }),
    (err) => {
      const serialized = JSON.stringify(err);
      return (
        err instanceof StudioConfigError &&
        !err.message.includes(KEY_EXPLICIT) &&
        !err.message.includes(encoded) &&
        err.message.includes("[redacted]") &&
        !String(err.source).includes(KEY_EXPLICIT) &&
        !String(err.source).includes(encoded) &&
        !serialized.includes(KEY_EXPLICIT) &&
        !serialized.includes(encoded)
      );
    }
  );

  assert.throws(
    () =>
      loadStudioModelConfig({
        configPath: `/nonexistent/path/${KEY_EXPLICIT}/${encoded}.json`,
        apiKey: KEY_EXPLICIT,
        env: {},
      }),
    (err) => {
      const serialized = JSON.stringify(err);
      return (
        err instanceof StudioConfigError &&
        err.reason === "CONFIG_NOT_FOUND" &&
        !err.message.includes(KEY_EXPLICIT) &&
        !err.message.includes(encoded) &&
        !String(err.source).includes(KEY_EXPLICIT) &&
        !String(err.source).includes(encoded) &&
        !serialized.includes(KEY_EXPLICIT) &&
        !serialized.includes(encoded)
      );
    }
  );

  assert.throws(
    () => resolveProvider({ provider: `bad-${KEY_EXPLICIT}-${encoded}`, apiKey: KEY_EXPLICIT, env: {} }),
    (err) => {
      const serialized = JSON.stringify(err);
      return (
        err instanceof UnknownProviderError &&
        !err.message.includes(KEY_EXPLICIT) &&
        !err.message.includes(encoded) &&
        !String(err.provider).includes(KEY_EXPLICIT) &&
        !String(err.provider).includes(encoded) &&
        !serialized.includes(KEY_EXPLICIT) &&
        !serialized.includes(encoded)
      );
    }
  );
});

test("STUDIO_ROLE_DEFAULT_MODELS covers all 10 NTG roles matching ModelRouter tables and excludes excavator", () => {
  const studioRoles = [...STUDIO_ROLE_LIST].sort();
  const policyRoles = Object.keys(ROLE_POLICY_TABLE)
    .filter((r) => !STUDIO_UNSUPPORTED_ROLES.includes(r))
    .sort();
  const authorityRoles = Object.keys(ROLE_AUTHORITY_TABLE)
    .filter((r) => !STUDIO_UNSUPPORTED_ROLES.includes(r))
    .sort();

  assert.equal(STUDIO_ROLE_LIST.length, 9);
  assert.deepEqual(STUDIO_UNSUPPORTED_ROLES, ["navi"]);
  assert.deepEqual(studioRoles, policyRoles);
  assert.deepEqual(studioRoles, authorityRoles);
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.excavator, undefined);
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.navi, undefined);
  assert.equal(isStudioSupportedRole("navi"), false);
  assert.equal(isStudioSupportedRole("bobcat"), true);

  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.steamroller, "gemini-2.5-pro");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.piledriver, "gemini-2.5-pro");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.bulldozer, "gemini-2.5-pro");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS["strix-halo"], "gemini-2.5-pro");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.bobcat, "gemini-2.5-flash");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.jaguar, "gemini-2.5-flash-lite");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.puma, "gemini-2.5-flash-lite");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.zen, "gemini-2.5-pro");
  assert.equal(STUDIO_ROLE_DEFAULT_MODELS.instinct, "gemini-2.5-pro");

  // Navi requires isolated desktop/MCP execution and fails closed on Studio config
  assert.throws(
    () => resolveStudioModel("navi", { env: {}, disableConfigFile: true }),
    (err) => err instanceof StudioConfigError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  assert.throws(
    () => parseStudioModelsJson(JSON.stringify({ navi: "gemini-2.5-flash" })),
    (err) => err instanceof StudioConfigError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );

  // Role normalization & env var conversion
  assert.equal(roleToStudioEnvVar("strix_halo"), "NTG_STUDIO_MODEL_STRIX_HALO");
  assert.equal(roleToStudioEnvVar("STRIX-HALO"), "NTG_STUDIO_MODEL_STRIX_HALO");
  assert.equal(roleToStudioEnvVar("  BobCat "), "NTG_STUDIO_MODEL_BOBCAT");

  for (const badRole of ["excavator", "unknown", "", "toString", "constructor", null, 123]) {
    assert.throws(
      () => roleToStudioEnvVar(badRole),
      (err) => err instanceof StudioConfigError && err.reason === "UNKNOWN_ROLE"
    );
    assert.throws(
      () => resolveStudioModel(badRole, { env: {}, disableConfigFile: true }),
      (err) => err instanceof StudioConfigError && err.reason === "UNKNOWN_ROLE"
    );
  }
});

test("resolveStudioModel follows exact 8-level deterministic precedence chain", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ntg-studio-prec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".ntg"), { recursive: true });

  const defaultConfigPath = join(dir, ".ntg", "studio-models.json");
  writeFileSync(
    defaultConfigPath,
    JSON.stringify({
      models: {
        bobcat: "model-from-config-role",
        strix_halo: "model-from-config-halo",
      },
      default: "model-from-config-default",
    })
  );

  // 1. Explicit override wins over everything
  const r1a = resolveStudioModel("bobcat", {
    cwd: dir,
    studioModel: "model-explicit-studio",
    model: "model-explicit-generic",
    modelOverride: "model-explicit-override",
    env: {
      NTG_STUDIO_MODEL_BOBCAT: "model-env-role",
      NTG_STUDIO_MODELS_JSON: JSON.stringify({ bobcat: "model-env-json-role", default: "model-env-json-default" }),
      NTG_STUDIO_MODEL: "model-env-global",
    },
  });
  assert.equal(r1a.model, "model-explicit-studio");
  assert.equal(r1a.source, "explicit");
  assert.equal(r1a.provider, PROVIDER_STUDIO);
  assert.ok(Object.isFrozen(r1a));

  const r1b = resolveStudioModel("bobcat", {
    cwd: dir,
    model: "model-explicit-generic",
    env: { NTG_STUDIO_MODEL_BOBCAT: "model-env-role" },
  });
  assert.equal(r1b.model, "model-explicit-generic");
  assert.equal(r1b.source, "explicit");

  const r1c = resolveStudioModel("bobcat", {
    cwd: dir,
    modelOverride: { model: "model-override-obj" },
    env: { NTG_STUDIO_MODEL_BOBCAT: "model-env-role" },
  });
  assert.equal(r1c.model, "model-override-obj");
  assert.equal(r1c.source, "explicit");

  const r1d = resolveStudioModel("bobcat", {
    cwd: dir,
    modelOverride: { slug: "model-override-slug" },
    env: { NTG_STUDIO_MODEL_BOBCAT: "model-env-role" },
  });
  assert.equal(r1d.model, "model-override-slug");
  assert.equal(r1d.source, "explicit");

  // 2. Per-role env var NTG_STUDIO_MODEL_<ROLE> wins over JSON/global/config
  const r2 = resolveStudioModel("strix_halo", {
    cwd: dir,
    env: {
      NTG_STUDIO_MODEL_STRIX_HALO: "model-env-halo",
      NTG_STUDIO_MODELS_JSON: JSON.stringify({ "strix-halo": "model-env-json-halo", default: "model-env-json-default" }),
      NTG_STUDIO_MODEL: "model-env-global",
    },
  });
  assert.equal(r2.role, "strix-halo");
  assert.equal(r2.model, "model-env-halo");
  assert.equal(r2.source, "env:NTG_STUDIO_MODEL_STRIX_HALO");

  // 3. Per-role entry in NTG_STUDIO_MODELS_JSON wins over global NTG_STUDIO_MODEL
  const r3 = resolveStudioModel("bobcat", {
    cwd: dir,
    env: {
      NTG_STUDIO_MODELS_JSON: JSON.stringify({ bobcat: "model-env-json-role", "*": "model-env-json-star" }),
      NTG_STUDIO_MODEL: "model-env-global",
    },
  });
  assert.equal(r3.model, "model-env-json-role");
  assert.equal(r3.source, "env:NTG_STUDIO_MODELS_JSON");

  // 4. Global NTG_STUDIO_MODEL wins over NTG_STUDIO_MODELS_JSON default and config file
  const r4 = resolveStudioModel("jaguar", {
    cwd: dir,
    env: {
      NTG_STUDIO_MODELS_JSON: JSON.stringify({ bobcat: "model-env-json-role", default: "model-env-json-default" }),
      NTG_STUDIO_MODEL: "model-env-global",
    },
  });
  assert.equal(r4.model, "model-env-global");
  assert.equal(r4.source, "env:NTG_STUDIO_MODEL");

  // 5. Default ("default" / "*") in NTG_STUDIO_MODELS_JSON wins over config file
  const r5 = resolveStudioModel("bobcat", {
    cwd: dir,
    env: {
      NTG_STUDIO_MODELS_JSON: JSON.stringify({ "*": "model-env-json-star" }),
    },
  });
  assert.equal(r5.model, "model-env-json-star");
  assert.equal(r5.source, "env:NTG_STUDIO_MODELS_JSON:default");

  // 6. Per-role entry in config file wins over config default and built-in default
  const r6 = resolveStudioModel("bobcat", { cwd: dir, env: {} });
  assert.equal(r6.model, "model-from-config-role");
  assert.equal(r6.source, "config-file");
  assert.equal(r6.configPath, defaultConfigPath);

  const r6Halo = resolveStudioModel("strix-halo", { cwd: dir, env: {} });
  assert.equal(r6Halo.model, "model-from-config-halo");
  assert.equal(r6Halo.source, "config-file");

  // 7. Default entry in config file wins over built-in default
  const r7 = resolveStudioModel("jaguar", { cwd: dir, env: {} });
  assert.equal(r7.model, "model-from-config-default");
  assert.equal(r7.source, "config-file:default");
  assert.equal(r7.configPath, defaultConfigPath);

  // 8. Built-in default when no overrides / no config file
  const r8 = resolveStudioModel("jaguar", { cwd: dir, env: {}, disableConfigFile: true });
  assert.equal(r8.model, "gemini-2.5-flash-lite");
  assert.equal(r8.source, "default");
  assert.equal(r8.configPath, undefined);

  // resolveAllStudioModels matches all 10 roles consistently
  const all = resolveAllStudioModels({ cwd: dir, env: {} });
  assert.ok(Object.isFrozen(all));
  assert.deepEqual(Object.keys(all).sort(), [...STUDIO_ROLE_LIST].sort());
  assert.equal(all.bobcat.model, "model-from-config-role");
  assert.equal(all.jaguar.model, "model-from-config-default");
});

test("Config file loading, custom paths, and fail-closed validation on malformed inputs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ntg-studio-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing default .ntg/studio-models.json succeeds cleanly
  const missingDefault = loadStudioModelConfig({ cwd: dir, env: {} });
  assert.equal(missingDefault.found, false);
  assert.deepEqual(missingDefault.models, {});
  assert.equal(missingDefault.defaultModel, null);
  assert.ok(Object.isFrozen(missingDefault));

  // Built-in defaults used when default config file is absent
  const defaultResolved = resolveStudioModel("bobcat", { cwd: dir, env: {} });
  assert.equal(defaultResolved.model, "gemini-2.5-flash");
  assert.equal(defaultResolved.source, "default");

  // Custom opts.configPath and NTG_STUDIO_CONFIG_PATH work
  const customA = join(dir, "custom-a.json");
  const customB = join(dir, "custom-b.json");
  writeFileSync(customA, JSON.stringify({ bobcat: "gemini-custom-a", "*": "gemini-star-a" }));
  writeFileSync(customB, JSON.stringify({ models: { bobcat: "gemini-custom-b" } }));

  const loadedEnv = loadStudioModelConfig({ cwd: dir, env: { NTG_STUDIO_CONFIG_PATH: customA } });
  assert.equal(loadedEnv.found, true);
  assert.equal(loadedEnv.models.bobcat, "gemini-custom-a");
  assert.equal(loadedEnv.defaultModel, "gemini-star-a");

  // opts.configPath takes precedence over NTG_STUDIO_CONFIG_PATH
  const resolvedOpt = resolveStudioModel("bobcat", {
    cwd: dir,
    configPath: customB,
    env: { NTG_STUDIO_CONFIG_PATH: customA },
  });
  assert.equal(resolvedOpt.model, "gemini-custom-b");
  assert.equal(resolvedOpt.source, "config-file");
  assert.equal(resolvedOpt.configPath, customB);

  // Missing explicit configPath fails closed (CONFIG_NOT_FOUND), even when explicit model is supplied
  assert.throws(
    () => loadStudioModelConfig({ cwd: dir, configPath: join(dir, "does-not-exist.json"), env: {} }),
    (err) => err instanceof StudioConfigError && err.reason === "CONFIG_NOT_FOUND"
  );
  assert.throws(
    () =>
      resolveStudioModel("bobcat", {
        cwd: dir,
        studioModel: "gemini-2.5-pro",
        env: { NTG_STUDIO_CONFIG_PATH: join(dir, "missing-env.json") },
      }),
    (err) => err instanceof StudioConfigError && err.reason === "CONFIG_NOT_FOUND"
  );

  // Malformed JSON, unknown roles, invalid model IDs, duplicates fail closed
  const badJsonPath = join(dir, "bad.json");
  writeFileSync(badJsonPath, "{not valid json");
  assert.throws(
    () => loadStudioModelConfig({ cwd: dir, configPath: badJsonPath, env: {} }),
    (err) => err instanceof StudioConfigError && err.reason === "INVALID_JSON"
  );

  const badCases = [
    ["{bad", "INVALID_JSON"],
    ["[]", "INVALID_STRUCTURE"],
    ["null", "INVALID_STRUCTURE"],
    [JSON.stringify({ models: [] }), "INVALID_STRUCTURE"],
    [JSON.stringify({ excavator: "gemini-2.5-pro" }), "UNKNOWN_ROLE"],
    [JSON.stringify({ models: { bobcatt: "gemini-2.5-pro" } }), "UNKNOWN_ROLE"],
    [JSON.stringify({ models: { models: { bobcat: "gemini-2.5-pro" } } }), "UNKNOWN_ROLE"],
    [JSON.stringify({ bobcat: "" }), "INVALID_MODEL"],
    [JSON.stringify({ bobcat: "   " }), "INVALID_MODEL"],
    [JSON.stringify({ bobcat: "gemini 2.5 pro" }), "INVALID_MODEL"],
    [JSON.stringify({ bobcat: "gemini-2.5-pro\n" }), "INVALID_MODEL"],
    [JSON.stringify({ bobcat: 42 }), "INVALID_MODEL"],
    [JSON.stringify({ "strix-halo": "a", strix_halo: "b" }), "DUPLICATE_ROLE"],
    [JSON.stringify({ default: "a", "*": "b" }), "CONFLICTING_DEFAULT"],
  ];

  for (const [raw, expectedReason] of badCases) {
    assert.throws(
      () => parseStudioModelsJson(raw),
      (err) =>
        err instanceof StudioConfigError &&
        err.ok === false &&
        err.error === "INVALID_STUDIO_CONFIG" &&
        err.reason === expectedReason,
      `Expected StudioConfigError(${expectedReason}) for ${raw}`
    );
    assert.throws(
      () => resolveStudioModel("bobcat", { env: { NTG_STUDIO_MODELS_JSON: raw }, disableConfigFile: true }),
      (err) => err instanceof StudioConfigError && err.reason === expectedReason
    );
  }

  // Invalid per-role / global env model values fail closed
  assert.throws(
    () => resolveStudioModel("bobcat", { env: { NTG_STUDIO_MODEL_BOBCAT: "bad model" }, disableConfigFile: true }),
    (err) => err instanceof StudioConfigError && err.reason === "INVALID_MODEL"
  );
  assert.throws(
    () => resolveStudioModel("bobcat", { env: { NTG_STUDIO_MODEL: "   " }, disableConfigFile: true }),
    (err) => err instanceof StudioConfigError && err.reason === "INVALID_MODEL"
  );
});
