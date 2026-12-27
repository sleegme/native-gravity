import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AuthorityExpansionError,
  EXCLUDED_DEFAULT_MODELS,
  ModelRouter,
  PROVIDER_AGY,
  PROVIDER_AUTO,
  PROVIDER_STUDIO,
  PROVIDERS,
  ROLE_AUTHORITY_TABLE,
  ROLE_POLICY_TABLE,
  STUDIO_ROLE_DEFAULT_MODELS,
  STUDIO_ROLE_LIST,
  StudioConfigError,
  UnknownProviderError,
  UnresolvedModelSlugError,
  VALID_PROVIDERS,
  clearModelCatalogCache,
  getRoleAuthority,
  listInstalledModels,
  normalizeProvider,
  resolveProvider,
  resolveRouteForProvider,
  resolveSlug,
  resolveStudioRoute,
} from "../src/core/model-router.mjs";

const NTG2_CATALOG = [
  { slug: "gemini-4-neon-low", description: "Gemini 4 Neon (Low)" },
  { slug: "gemini-4-neon-medium", description: "Gemini 4 Neon (Medium)" },
  { slug: "gemini-4-neon-high", description: "Gemini 4 Neon (High)" },
  { slug: "gemini-4-neon-xhigh", description: "Gemini 4 Neon (XHigh)" },
  { slug: "gemini-4-carbon-low", description: "Gemini 4 Carbon (Low)" },
  { slug: "gemini-4-carbon-medium", description: "Gemini 4 Carbon (Medium)" },
  { slug: "gemini-4-carbon-high", description: "Gemini 4 Carbon (High)" },
  { slug: "gemini-4-hydrogen-low", description: "Gemini 4 Hydrogen (Low)" },
  { slug: "gemini-4-hydrogen-medium", description: "Gemini 4 Hydrogen (Medium)" },
  { slug: "gemini-4-hydrogen-high", description: "Gemini 4 Hydrogen (High)" },
  { slug: "gemini-4-hydrogen-xhigh", description: "Gemini 4 Hydrogen (XHigh)" },
  { slug: "claude-opus-5-5-low", description: "Claude Opus 5.5 (Low)" },
  { slug: "claude-opus-5-5-high", description: "Claude Opus 5.5 (High)" },
  { slug: "claude-sonnet-5-5-high", description: "Claude Sonnet 5.5 (High)" },
  { slug: "gemini-pro-orchestrator-neon", description: "Orchestrator (Neon)" },
  { slug: "gemini-pro-orchestrator-g1-pro", description: "Orchestrator (Argon)" },
];

test("ModelRouter resolves all NTG v2.2.0 role slots accurately and retires Excavator", () => {
  assert.equal(ROLE_POLICY_TABLE.excavator, undefined);

  assert.equal(resolveSlug("steamroller", { installedModels: NTG2_CATALOG }), "gemini-4-neon-medium");
  assert.equal(resolveSlug("piledriver", { installedModels: NTG2_CATALOG }), "gemini-4-carbon-high");
  assert.equal(resolveSlug("bulldozer", { installedModels: NTG2_CATALOG }), "gemini-4-neon-high");
  assert.equal(resolveSlug("bulldozer", { installedModels: NTG2_CATALOG, escalate: true }), "gemini-4-neon-xhigh");
  assert.equal(resolveSlug("strix-halo", { installedModels: NTG2_CATALOG }), "gemini-4-neon-medium");
  assert.equal(resolveSlug("strix_halo", { installedModels: NTG2_CATALOG }), "gemini-4-neon-medium");
  assert.equal(resolveSlug("strix-halo", { installedModels: NTG2_CATALOG, escalate: true }), "gemini-4-neon-high");
  assert.equal(resolveSlug("bobcat", { installedModels: NTG2_CATALOG }), "gemini-4-hydrogen-medium");
  assert.equal(resolveSlug("jaguar", { installedModels: NTG2_CATALOG }), "gemini-4-hydrogen-low");
  assert.equal(resolveSlug("puma", { installedModels: NTG2_CATALOG }), "gemini-4-hydrogen-low");
  assert.equal(resolveSlug("zen", { installedModels: NTG2_CATALOG }), "claude-sonnet-5-5-high");
  assert.equal(resolveSlug("zen", { installedModels: NTG2_CATALOG, quotaFallback: true }), "gemini-4-carbon-high");
  assert.equal(resolveSlug("instinct", { installedModels: NTG2_CATALOG }), "claude-opus-5-5-low");
  assert.equal(resolveSlug("instinct", { installedModels: NTG2_CATALOG, escalate: true }), "claude-opus-5-5-high");
  assert.equal(resolveSlug("navi", { installedModels: NTG2_CATALOG }), "gemini-4-neon-medium");
  assert.equal(resolveSlug("navi", { installedModels: NTG2_CATALOG, legacyFallback: true }), "gemini-4-carbon-medium");
  assert.equal(
    resolveSlug("navi", { installedModels: NTG2_CATALOG, env: { NTG_NAVI_EXPERIMENTAL_NEON: "0" } }),
    "gemini-4-carbon-medium"
  );
  assert.equal(
    resolveSlug("navi", { installedModels: NTG2_CATALOG, env: { NTG_NAVI_EXPERIMENTAL_NEON: "carbon" } }),
    "gemini-4-carbon-medium"
  );

  // Jaguar retains its immutable READ_ONLY tool contract on Hydrogen Low
  assert.equal(ROLE_AUTHORITY_TABLE.jaguar.readOnly, true);
  assert.equal(ROLE_AUTHORITY_TABLE.jaguar.canMutateProjectFiles, false);
  assert.equal(ROLE_AUTHORITY_TABLE.jaguar.canRunCommand, false);
  assert.deepEqual(ROLE_AUTHORITY_TABLE.jaguar.allowedDelegations, []);

  const router = new ModelRouter({ installedModels: NTG2_CATALOG });
  assert.equal(router.resolve("navi").experimental, true);
  assert.equal(router.resolve("navi", { legacyFallback: true }).experimental, false);
});

test("Steamroller and Piledriver priority chains resolve accurately and exclude AGY Orchestrator slugs", () => {
  // Steamroller prefers Neon Medium over Gemini 4 Carbon Medium (no duplicate Carbon/Argon entry)
  assert.equal(ROLE_POLICY_TABLE.steamroller.priorityCandidates.length, 2);
  assert.equal(resolveSlug("steamroller", { installedModels: NTG2_CATALOG }), "gemini-4-neon-medium");
  const withoutNeon = NTG2_CATALOG.filter((m) => !m.slug.includes("neon"));
  assert.equal(resolveSlug("steamroller", { installedModels: withoutNeon }), "gemini-4-carbon-medium");

  // Piledriver targets Gemini 4 Carbon High with no duplicate entry
  assert.equal(ROLE_POLICY_TABLE.piledriver.priorityCandidates.length, 1);
  assert.equal(resolveSlug("piledriver", { installedModels: NTG2_CATALOG }), "gemini-4-carbon-high");

  // Even if only AGY Orchestrator slugs are available, default routing must exclude them and fail closed.
  assert.ok(EXCLUDED_DEFAULT_MODELS.includes("gemini-pro-orchestrator-g1-pro"));
  assert.ok(EXCLUDED_DEFAULT_MODELS.includes("gemini-pro-orchestrator-neon"));
  assert.throws(
    () => resolveSlug("steamroller", {
      installedModels: [
        { slug: "gemini-pro-orchestrator-g1-pro", description: "Orchestrator (Argon)" },
        { slug: "gemini-pro-orchestrator-neon", description: "Orchestrator (Neon)" },
      ],
    }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "NOT_FOUND"
  );
  assert.throws(
    () => resolveSlug("steamroller", {
      installedModels: NTG2_CATALOG,
      modelOverride: "gemini-pro-orchestrator-g1-pro",
    }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "EXCLUDED_MODEL"
  );
  assert.throws(
    () => resolveSlug("steamroller", {
      installedModels: NTG2_CATALOG,
      modelOverride: "gemini-pro-orchestrator-neon",
    }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "EXCLUDED_MODEL"
  );
});

test("Dynamic model overrides validate fail-closed and strictly decouple capability from role authority", () => {
  const router = new ModelRouter({ installedModels: NTG2_CATALOG });

  const upgradedJaguar = router.resolve("jaguar", { modelOverride: "gemini-4-hydrogen-medium" });
  assert.equal(upgradedJaguar.slug, "gemini-4-hydrogen-medium");
  assert.equal(upgradedJaguar.overridden, true);
  assert.equal(upgradedJaguar.authority.readOnly, true);
  assert.equal(upgradedJaguar.authority.canMutateProjectFiles, false);
  assert.equal(upgradedJaguar.authority.canRunCommand, false);
  assert.deepEqual(upgradedJaguar.authority, ROLE_AUTHORITY_TABLE.jaguar);

  const upgradedPuma = router.resolve("puma", {
    modelOverride: { family: "Gemini 4 Hydrogen", effort: "Medium" },
  });
  assert.equal(upgradedPuma.slug, "gemini-4-hydrogen-medium");
  assert.equal(upgradedPuma.authority.canRunCommand, false);
  assert.equal(upgradedPuma.authority.canWriteLedger, false);

  // Unknown override slug fails closed
  assert.throws(
    () => router.resolve("bobcat", { modelOverride: "unreleased-helix-xhigh" }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "NOT_FOUND"
  );

  // Attempting to expand role authority via model override fails closed
  assert.throws(
    () => router.resolve("jaguar", {
      modelOverride: { slug: "gemini-4-hydrogen-xhigh", permissions: ["run_command", "write_to_file"] },
    }),
    AuthorityExpansionError
  );
  assert.throws(
    () => router.resolve("bobcat", {
      modelOverride: "gemini-4-hydrogen-xhigh",
      expandDelegation: true,
    }),
    AuthorityExpansionError
  );
  assert.throws(
    () => router.resolve("strix-halo", {
      modelOverride: "claude-opus-5-5-high",
      bypassVerification: true,
    }),
    AuthorityExpansionError
  );
  assert.equal(getRoleAuthority("strix-halo").readOnly, true);
  assert.deepEqual(getRoleAuthority("strix-halo").allowedCallers, ["steamroller", "bulldozer"]);
  assert.deepEqual(getRoleAuthority("bobcat").allowedDelegations, []);
});

test("listInstalledModels caches agy models at session scope (#230)", (t) => {
  clearModelCatalogCache();
  t.after(() => clearModelCatalogCache());

  const dir = mkdtempSync(join(tmpdir(), "ntg-router-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agyPath = join(dir, "agy");
  const counterFile = join(dir, "count.txt");
  writeFileSync(counterFile, "");
  writeFileSync(
    agyPath,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counterFile)}, "probe\\n");
process.stdout.write(${JSON.stringify(
      NTG2_CATALOG.map((m) => `${m.slug}\t${m.description}`).join("\n") + "\n"
    )});
`,
    { mode: 0o755 }
  );
  chmodSync(agyPath, 0o755);

  const first = listInstalledModels({ agyPath });
  const second = listInstalledModels({ agyPath });
  const slug1 = resolveSlug("bulldozer", { agyPath });
  const slug2 = resolveSlug("bobcat", { agyPath });
  const slug3 = resolveSlug("strix-halo", { agyPath });

  assert.equal(first.length, NTG2_CATALOG.length);
  assert.deepEqual(second, first);
  assert.equal(slug1, "gemini-4-neon-high");
  assert.equal(slug2, "gemini-4-hydrogen-medium");
  assert.equal(slug3, "gemini-4-neon-medium");

  const calls = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(calls.length, 1, `expected agy models to run once per session, ran ${calls.length} times`);

  // Explicit refreshCache re-probes once
  listInstalledModels({ agyPath, refreshCache: true });
  const callsAfterRefresh = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(callsAfterRefresh.length, 2);
});

test("ModelRouter re-exports provider constants and resolves Studio routes with strict authority decoupling", () => {
  const SECRET = "AIza+router/secret=key&999";

  assert.equal(PROVIDER_AGY, "agy");
  assert.equal(PROVIDER_STUDIO, "google-ai-studio");
  assert.equal(PROVIDER_AUTO, "auto");
  assert.deepEqual(PROVIDERS, { AGY: "agy", STUDIO: "google-ai-studio", AUTO: "auto" });
  assert.deepEqual(VALID_PROVIDERS, ["agy", "google-ai-studio", "auto"]);
  assert.equal(normalizeProvider("Google-AI-Studio"), "google-ai-studio");
  assert.throws(() => normalizeProvider("invalid-provider"), UnknownProviderError);
  assert.equal(resolveProvider({ env: { NTG_PROVIDER: "auto" } }), "auto");

  const router = new ModelRouter({
    installedModels: NTG2_CATALOG,
    env: { GOOGLE_AI_STUDIO_API_KEY: SECRET },
    disableConfigFile: true,
  });

  assert.equal(router.resolveProvider(), "agy");
  assert.equal(router.resolveProvider({ provider: "google-ai-studio" }), "google-ai-studio");

  // Every role resolves cleanly on Studio with strict ROLE_AUTHORITY_TABLE identity (===)
  for (const role of STUDIO_ROLE_LIST) {
    const route = router.resolveStudio(role);
    assert.ok(Object.isFrozen(route));
    assert.equal(route.role, role);
    assert.equal(route.provider, PROVIDER_STUDIO);
    assert.equal(route.model, STUDIO_ROLE_DEFAULT_MODELS[role]);
    assert.equal(route.slug, STUDIO_ROLE_DEFAULT_MODELS[role]);
    assert.equal(route.source, "default");
    assert.equal(route.overridden, false);
    assert.equal(route.credentialConfigured, true);
    assert.equal(route.credentialSource, "GOOGLE_AI_STUDIO_API_KEY");
    assert.equal(route.authority, ROLE_AUTHORITY_TABLE[role]);
    assert.equal(JSON.stringify(route).includes(SECRET), false);
  }

  // Role alias & modelOverride shapes
  const haloRoute = resolveStudioRoute("strix_halo", {
    modelOverride: { model: "gemini-2.5-flash" },
    apiKey: SECRET,
    env: {},
    disableConfigFile: true,
  });
  assert.equal(haloRoute.role, "strix-halo");
  assert.equal(haloRoute.model, "gemini-2.5-flash");
  assert.equal(haloRoute.slug, "gemini-2.5-flash");
  assert.equal(haloRoute.overridden, true);
  assert.equal(haloRoute.credentialConfigured, true);
  assert.equal(haloRoute.credentialSource, "explicit");
  assert.equal(haloRoute.authority, ROLE_AUTHORITY_TABLE["strix-halo"]);
  assert.equal(JSON.stringify(haloRoute).includes(SECRET), false);

  const slugOverrideRoute = resolveStudioRoute("bobcat", {
    modelOverride: { slug: "gemini-2.5-pro" },
    env: {},
    disableConfigFile: true,
  });
  assert.equal(slugOverrideRoute.model, "gemini-2.5-pro");
  assert.equal(slugOverrideRoute.credentialConfigured, false);
  assert.equal(slugOverrideRoute.credentialSource, null);

  // Unknown role and invalid modelOverride fail closed (and never leak keys in message or properties)
  const encodedSecret = encodeURIComponent(SECRET);
  assert.throws(
    () => resolveStudioRoute(`excavator-${SECRET}`, { apiKey: SECRET, env: {}, disableConfigFile: true }),
    (err) =>
      err instanceof UnresolvedModelSlugError &&
      !err.message.includes(SECRET) &&
      !String(err.role).includes(SECRET) &&
      !JSON.stringify(err).includes(SECRET)
  );
  assert.throws(
    () => resolveRouteForProvider(`badrole-${encodedSecret}`, { provider: "auto", apiKey: SECRET, env: {}, disableConfigFile: true }),
    (err) =>
      err instanceof UnresolvedModelSlugError &&
      !err.message.includes(encodedSecret) &&
      !String(err.role).includes(encodedSecret) &&
      !JSON.stringify(err).includes(encodedSecret)
  );
  for (const badOverride of [
    "",
    "   ",
    123,
    [],
    {},
    { family: "Gemini 4", effort: "High" },
    { model: "   ", slug: "gemini-2.5-pro" },
    { model: 123, slug: "gemini-2.5-pro" },
    { model: "", slug: "gemini-2.5-pro" },
    { slug: "   " },
  ]) {
    assert.throws(
      () => resolveStudioRoute("bobcat", { modelOverride: badOverride, apiKey: SECRET, env: {}, disableConfigFile: true }),
      (err) =>
        err instanceof UnresolvedModelSlugError &&
        err.reason === "INVALID_OVERRIDE" &&
        !err.message.includes(SECRET) &&
        !JSON.stringify(err).includes(SECRET)
    );
  }
  assert.throws(
    () => resolveStudioRoute("bobcat", { modelOverride: "bad model", apiKey: SECRET, env: {}, disableConfigFile: true }),
    (err) =>
      err instanceof StudioConfigError &&
      err.reason === "INVALID_MODEL" &&
      !err.message.includes(SECRET) &&
      !JSON.stringify(err).includes(SECRET)
  );
});

test("resolveForProvider handles agy, google-ai-studio, and auto fallback fail-closed", () => {
  const SECRET = "AIza+auto/fallback=key&777";
  const router = new ModelRouter({ installedModels: NTG2_CATALOG, disableConfigFile: true });

  // Explicit 'agy'
  const agyRoute = router.resolveForProvider("bobcat", { provider: "agy", env: {} });
  assert.ok(Object.isFrozen(agyRoute));
  assert.equal(agyRoute.provider, PROVIDER_AGY);
  assert.equal(agyRoute.requestedProvider, PROVIDER_AGY);
  assert.equal(agyRoute.slug, "gemini-4-hydrogen-medium");
  assert.equal(agyRoute.model, "gemini-4-hydrogen-medium");
  assert.equal(agyRoute.authority, ROLE_AUTHORITY_TABLE.bobcat);

  // Explicit 'google-ai-studio'
  const studioRoute = router.resolveForProvider("jaguar", {
    provider: "google-ai-studio",
    apiKey: SECRET,
    env: {},
  });
  assert.equal(studioRoute.provider, PROVIDER_STUDIO);
  assert.equal(studioRoute.requestedProvider, PROVIDER_STUDIO);
  assert.equal(studioRoute.model, "gemini-2.5-flash-lite");
  assert.equal(studioRoute.authority, ROLE_AUTHORITY_TABLE.jaguar);
  assert.equal(JSON.stringify(studioRoute).includes(SECRET), false);

  // 'auto' primary succeeds on AGY
  const autoPrimary = router.resolveForProvider("bobcat", {
    provider: "auto",
    apiKey: SECRET,
    env: {},
  });
  assert.equal(autoPrimary.provider, PROVIDER_AGY);
  assert.equal(autoPrimary.requestedProvider, PROVIDER_AUTO);
  assert.equal(autoPrimary.slug, "gemini-4-hydrogen-medium");
  assert.equal(autoPrimary.studioFallbackConfigured, true);
  assert.equal(autoPrimary.authority, ROLE_AUTHORITY_TABLE.bobcat);
  assert.equal(JSON.stringify(autoPrimary).includes(SECRET), false);

  // 'auto' falls back to Studio when AGY catalog misses the role and Studio key is present
  const autoNotFoundFallback = resolveRouteForProvider("bobcat", {
    provider: "auto",
    installedModels: [],
    apiKey: SECRET,
    env: {},
    disableConfigFile: true,
  });
  assert.equal(autoNotFoundFallback.provider, PROVIDER_STUDIO);
  assert.equal(autoNotFoundFallback.requestedProvider, PROVIDER_AUTO);
  assert.equal(autoNotFoundFallback.fallbackFrom, PROVIDER_AGY);
  assert.equal(autoNotFoundFallback.model, "gemini-2.5-flash");
  assert.equal(autoNotFoundFallback.authority, ROLE_AUTHORITY_TABLE.bobcat);
  assert.equal(JSON.stringify(autoNotFoundFallback).includes(SECRET), false);

  // 'auto' falls back to Studio when AGY discovery fails and Studio key is present
  const autoDiscoveryFallback = resolveRouteForProvider("zen", {
    provider: "auto",
    discoverModels: () => {
      throw new Error("agy binary missing");
    },
    env: { GOOGLE_API_KEY: SECRET },
    disableConfigFile: true,
  });
  assert.equal(autoDiscoveryFallback.provider, PROVIDER_STUDIO);
  assert.equal(autoDiscoveryFallback.requestedProvider, PROVIDER_AUTO);
  assert.equal(autoDiscoveryFallback.fallbackFrom, PROVIDER_AGY);
  assert.equal(autoDiscoveryFallback.model, "gemini-2.5-pro");
  assert.equal(autoDiscoveryFallback.authority, ROLE_AUTHORITY_TABLE.zen);
  assert.equal(JSON.stringify(autoDiscoveryFallback).includes(SECRET), false);

  // 'auto' fails closed when NO Studio key is configured
  assert.throws(
    () =>
      resolveRouteForProvider("bobcat", {
        provider: "auto",
        installedModels: [],
        env: {},
        disableConfigFile: true,
      }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "NOT_FOUND"
  );

  // 'auto' NEVER falls back on EXCLUDED_MODEL, INVALID_OVERRIDE, or unknown role even with Studio key
  assert.throws(
    () =>
      router.resolveForProvider("steamroller", {
        provider: "auto",
        modelOverride: "gemini-pro-orchestrator-neon",
        apiKey: SECRET,
        env: {},
      }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "EXCLUDED_MODEL"
  );
  assert.throws(
    () =>
      router.resolveForProvider("bobcat", {
        provider: "auto",
        modelOverride: "",
        apiKey: SECRET,
        env: {},
      }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "INVALID_OVERRIDE"
  );
  assert.throws(
    () =>
      router.resolveForProvider("excavator", {
        provider: "auto",
        apiKey: SECRET,
        env: {},
      }),
    UnresolvedModelSlugError
  );
  assert.throws(
    () => router.resolveForProvider("bobcat", { provider: "openai", apiKey: SECRET, env: {} }),
    UnknownProviderError
  );

  // 'navi' requires isolated desktop/MCP execution and fails closed on Studio and auto pre-spawn fallback
  assert.throws(
    () => resolveStudioRoute("navi", { apiKey: SECRET, env: {}, disableConfigFile: true }),
    (err) => err instanceof UnresolvedModelSlugError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  assert.throws(
    () => router.resolveStudio("navi", { apiKey: SECRET, env: {}, disableConfigFile: true }),
    (err) => err instanceof UnresolvedModelSlugError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  assert.throws(
    () =>
      resolveRouteForProvider("navi", {
        provider: "google-ai-studio",
        apiKey: SECRET,
        env: {},
        disableConfigFile: true,
      }),
    (err) => err instanceof UnresolvedModelSlugError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  assert.throws(
    () =>
      resolveRouteForProvider("navi", {
        provider: "auto",
        installedModels: [],
        apiKey: SECRET,
        env: {},
        disableConfigFile: true,
      }),
    (err) => err instanceof UnresolvedModelSlugError && err.reason === "NOT_FOUND"
  );
  const naviAgyAuto = resolveRouteForProvider("navi", {
    provider: "auto",
    installedModels: NTG2_CATALOG,
    apiKey: SECRET,
    env: {},
    disableConfigFile: true,
  });
  assert.equal(naviAgyAuto.provider, "agy");
  assert.equal(naviAgyAuto.studioFallbackConfigured, false);
});

test("AuthorityExpansionError is strictly enforced under google-ai-studio and auto providers", () => {
  const SECRET = "AIza+auth/secret=123";
  const router = new ModelRouter({
    installedModels: [],
    apiKey: SECRET,
    env: {},
    disableConfigFile: true,
  });

  const expansionCases = [
    { expandTools: true },
    { expandMutation: true },
    { expandDelegation: true },
    { bypassVerification: true },
    { modelOverride: { model: "gemini-2.5-pro", permissions: ["run_command"] } },
    { modelOverride: { slug: "gemini-2.5-pro", tools: ["write_file"] } },
    { modelOverride: { model: "gemini-2.5-pro", allowedDelegations: ["zen"] } },
    { modelOverride: { model: "gemini-2.5-pro", canWriteLedger: true } },
    { modelOverride: { model: "gemini-2.5-pro", bypassVerification: true } },
    { modelOverride: { model: "gemini-2.5-pro", expandAuthority: true } },
  ];

  for (const provider of [PROVIDER_STUDIO, PROVIDER_AUTO]) {
    for (const extraOpts of expansionCases) {
      assert.throws(
        () => router.resolveForProvider("jaguar", { provider, ...extraOpts }),
        (err) =>
          err instanceof AuthorityExpansionError &&
          err.ok === false &&
          err.error === "AUTHORITY_EXPANSION_DENIED" &&
          !err.message.includes(SECRET) &&
          !JSON.stringify(err).includes(SECRET)
      );
    }
  }

  for (const extraOpts of expansionCases) {
    assert.throws(
      () => router.resolveStudio("strix-halo", extraOpts),
      (err) => err instanceof AuthorityExpansionError && !JSON.stringify(err).includes(SECRET)
    );
  }

  // Every role's authority remains strictly identical (===) on auto fallback as well
  for (const role of STUDIO_ROLE_LIST) {
    const route = router.resolveForProvider(role, { provider: PROVIDER_AUTO });
    assert.equal(route.provider, PROVIDER_STUDIO);
    assert.equal(route.fallbackFrom, PROVIDER_AGY);
    assert.equal(route.authority, ROLE_AUTHORITY_TABLE[role]);
    assert.equal(JSON.stringify(route).includes(SECRET), false);
  }
});
