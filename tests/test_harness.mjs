import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ROLE_POLICY_TABLE } from "../src/core/model-router.mjs";
import {
  HALO_CALLERS,
  HYDROGEN_LOCAL_SKILL_NAME,
  HYDROGEN_POLICY_FAMILY,
  LIGHTWEIGHT_MAX_FILES,
  LIGHTWEIGHT_MAX_READ_LINES,
  analyzeWorkSemantics,
  buildContextDigest,
  buildHaloReviewRequest,
  buildLayer1Calibration,
  composeModelAwareHarness,
  evaluateLightweightSuitability,
  readBoundedRange,
  validateLightweightResult,
} from "../src/harness/index.mjs";

test("Layer 1 calibration shares common directives and adds the measured section to Neon XHigh only", () => {
  const common = buildLayer1Calibration("custom-unknown-model");
  assert.equal(common.layer, "model-common-calibration");
  assert.equal(common.family, "custom-unknown-model");
  assert.ok(common.directives.length > 0);

  for (const [model, family] of [
    ["gemini-4-neon-high", "Gemini 4 Neon"],
    ["gemini-4-neon-medium", "Gemini 4 Neon"],
    ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen"],
    ["Gemini 4 Carbon High", "Gemini 4 Carbon"],
    ["claude-sonnet-5-5-high", "Claude Sonnet 5.5"],
    ["claude-opus-5-5-high", "Claude Opus 5.5"],
  ]) {
    const layer1 = buildLayer1Calibration(model);
    assert.equal(layer1.family, family);
    assert.deepEqual(layer1.directives, common.directives);
    assert.equal(layer1.measuredSection, null);
  }

  for (const model of ["gemini-4-neon-xhigh", "Gemini 4 Neon XHigh"]) {
    const layer1 = buildLayer1Calibration(model);
    assert.deepEqual(layer1.directives, common.directives);
    assert.ok(layer1.measuredSection);
  }
});

test("Halo ReviewRequest enforces authorized callers and required digest bindings", () => {
  assert.deepEqual(HALO_CALLERS, ["steamroller", "bulldozer"]);
  for (const caller of HALO_CALLERS) {
    const req = buildHaloReviewRequest({
      caller,
      candidate_id_or_run_id: "cand-1",
      reviewed_diff_digest: "sha256:abc",
      acceptance_criteria_digest: "sha256:def",
      plan_version: 2,
      evidence_basis: ["unit test passed"],
      track: "L",
    });
    assert.equal(req.caller, caller);
    assert.equal(req.plan_version, 2);
  }

  for (const denied of ["bobcat", "jaguar", "puma", "zen", "piledriver", "instinct"]) {
    assert.throws(
      () =>
        buildHaloReviewRequest({
          caller: denied,
          candidate_id_or_run_id: "cand-1",
          reviewed_diff_digest: "sha256:abc",
          acceptance_criteria_digest: "sha256:def",
          plan_version: 1,
        }),
      /Invalid Strix Halo caller/
    );
  }

  assert.throws(
    () =>
      buildHaloReviewRequest({
        caller: "steamroller",
        candidate_id_or_run_id: "cand-1",
        reviewed_diff_digest: "",
        acceptance_criteria_digest: "sha256:def",
        plan_version: 1,
      }),
    /requires candidate_id_or_run_id/
  );
});

test("composeModelAwareHarness binds Layer 1 + Layer 2 + Layer 3 without expanding role authority", () => {
  const envelope = composeModelAwareHarness({
    role: "puma",
    modelSlug: "gemini-4-hydrogen-medium",
    track: "L",
    contextDigest: { delivered_diff_digest: "sha256:123" },
  });
  assert.equal(envelope.layer1.family, "Gemini 4 Hydrogen");
  assert.equal(envelope.layer2.role, "puma");
  assert.equal(envelope.layer2.authority.canRunCommand, false);
  assert.deepEqual(envelope.layer2.authority.allowedDelegations, []);
  assert.equal(envelope.layer2.track, "L");
  assert.deepEqual(envelope.layer3, { delivered_diff_digest: "sha256:123" });

  const { measuredSection } = buildLayer1Calibration("gemini-4-neon-xhigh");
  const xhigh = composeModelAwareHarness({ role: "bulldozer", modelSlug: "gemini-4-neon-xhigh" });
  assert.ok(xhigh.prompt.startsWith(measuredSection));
  const high = composeModelAwareHarness({ role: "bulldozer", modelSlug: "gemini-4-neon-high" });
  assert.ok(!high.prompt.includes(measuredSection));

  const jaguarDefault = composeModelAwareHarness({ role: "jaguar", track: "L" });
  assert.equal(jaguarDefault.layer1.family, "Gemini 4 Hydrogen");

  const bobcatDefault = composeModelAwareHarness({ role: "bobcat", track: "S" });
  assert.equal(bobcatDefault.layer1.family, "Gemini 4 Hydrogen");
});

test("buildContextDigest builds compact scope, symbol, failure, and digest metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "ntg-digest-"));
  try {
    writeFileSync(join(dir, "sample.mjs"), "export function alpha() { return 1; }\nexport const beta = 2;\n");
    const digest = buildContextDigest({
      boundedScope: ["sample.mjs"],
      cwd: dir,
      failureHistory: [{ status: "NO-GO", error: "test assertion failed" }],
      acceptanceCriteria: ["alpha returns 1"],
    });
    assert.equal(digest.scope_map.files.length, 1);
    assert.equal(digest.scope_map.missing.length, 0);
    assert.equal(digest.changed_symbol_ranges.length, 1);
    assert.equal(digest.failure_summary.length, 1);
    assert.equal(digest.failure_summary[0].error, "test assertion failed");
    assert.match(digest.delivered_diff_digest, /^sha256:/);
    assert.match(digest.acceptance_criteria_digest, /^sha256:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lightweight Worker Harness suitability routing, bounded reads, and output validation", () => {
  assert.equal(
    evaluateLightweightSuitability({
      role: "jaguar",
      task: "Find symbol definition in two files",
      targetFiles: ["a.mjs", "b.mjs"],
    }).suitable,
    true
  );

  const jagWrite = evaluateLightweightSuitability({
    role: "jaguar",
    task: "Implement feature X",
    requiresSubstantiveCode: true,
  });
  assert.equal(jagWrite.suitable, false);
  assert.equal(jagWrite.signal, "REROUTE_REQUIRED");
  assert.equal(jagWrite.rerouteTo, "bobcat");

  const pumaCode = evaluateLightweightSuitability({
    role: "puma",
    task: "Add API state machine handler",
    requiresSubstantiveCode: true,
  });
  assert.equal(pumaCode.suitable, false);
  assert.equal(pumaCode.rerouteTo, "bobcat");

  const tooManyFiles = evaluateLightweightSuitability({
    role: "puma",
    task: "Format config headers",
    targetFiles: Array.from({ length: LIGHTWEIGHT_MAX_FILES + 1 }, (_, i) => `f${i}.json`),
  });
  assert.equal(tooManyFiles.suitable, false);
  assert.equal(tooManyFiles.rerouteTo, "bobcat");

  const deepArch = evaluateLightweightSuitability({
    role: "puma",
    task: "Architectural concurrency refactor",
  });
  assert.equal(deepArch.suitable, false);
  assert.equal(deepArch.rerouteTo, "bobcat");

  const dir = mkdtempSync(join(tmpdir(), "ntg-lwh-"));
  try {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
    writeFileSync(join(dir, "long.txt"), lines);
    const slice = readBoundedRange("long.txt", { startLine: 1, endLine: 200, cwd: dir });
    assert.equal(slice.startLine, 1);
    assert.equal(slice.endLine, LIGHTWEIGHT_MAX_READ_LINES);
    assert.equal(slice.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(validateLightweightResult("jaguar", { status: "READY", facts: ["f1"] }).valid, true);
  assert.equal(validateLightweightResult("jaguar", { status: "READY" }).valid, false);
  assert.equal(validateLightweightResult("puma", { status: "READY", changes_made: ["a.json"] }).valid, true);
  assert.equal(validateLightweightResult("puma", { status: "READY" }).valid, false);
  assert.equal(
    validateLightweightResult("puma", { status: "REROUTE_REQUIRED", reroute_to: "bobcat" }).valid,
    true
  );
  assert.equal(
    validateLightweightResult("puma", { status: "REROUTE_REQUIRED", reroute_to: "excavator" }).valid,
    false
  );
});

test("analyzeWorkSemantics routes by capability and effect without lexical filename false-promotions (#235)", () => {
  // 1-file docs typo / config edit -> puma, Track L
  const docsEdit = analyzeWorkSemantics({ task: "Fix typo in README.md", targetFiles: ["README.md"] });
  assert.equal(docsEdit.recommendedRole, "bobcat");
  assert.equal(docsEdit.bobcatAccess, "no_shell");
  assert.equal(docsEdit.recommendedTrack, "L");

  const configEdit = analyzeWorkSemantics({ task: "Update timeout in config.json", targetFiles: ["config.json"] });
  assert.equal(configEdit.recommendedRole, "bobcat");
  assert.equal(configEdit.bobcatAccess, "no_shell");
  assert.equal(configEdit.recommendedTrack, "L");

  // 1-file substantive state/API change -> bobcat, Track S
  const apiChange = analyzeWorkSemantics({
    task: "Add session state transition handler",
    targetFiles: ["src/session.mjs"],
  });
  assert.equal(apiChange.recommendedRole, "bobcat");
  assert.equal(apiChange.recommendedTrack, "S");

  // Read-only locate/inspect -> jaguar, Track L even with non-empty targetFiles
  const inspect = analyzeWorkSemantics({
    task: "Locate all callers of saveLedger",
    targetFiles: ["src/core/ledger-kernel.mjs", "scripts/ntg-vnext.mjs"],
  });
  assert.equal(inspect.recommendedRole, "bobcat");
  assert.equal(inspect.bobcatAccess, "read_only");
  assert.equal(inspect.recommendedTrack, "L");

  // 5-file trivial mechanical rename -> puma, never promoted to Bulldozer by keyword alone
  const rename5 = analyzeWorkSemantics({
    task: "Rename security_flag constant across 5 files mechanically",
    targetFiles: ["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs"],
    isMechanicalEdit: true,
  });
  assert.equal(rename5.recommendedRole, "bobcat");
  assert.equal(rename5.bobcatAccess, "no_shell");
  assert.equal(rename5.recommendedTrack, "L");

  // architecture.md doc edit -> stays lightweight (puma / Track L)
  const archDocEdit = analyzeWorkSemantics({
    task: "Fix formatting and wording in docs/architecture.md",
    targetFiles: ["docs/architecture.md"],
  });
  assert.equal(archDocEdit.recommendedRole, "bobcat");
  assert.equal(archDocEdit.bobcatAccess, "no_shell");
  assert.equal(archDocEdit.recommendedTrack, "L");

  // Genuine cross-cutting migration -> bulldozer / Track M
  const migration = analyzeWorkSemantics({
    task: "Cross-cutting database migration across runtime and ledger storage",
    targetFiles: ["src/db.mjs", "src/runtime.mjs", "src/storage.mjs"],
    crossFileDependency: true,
  });
  assert.equal(migration.recommendedRole, "bobcat");
  assert.equal(migration.recommendedTrack, "M");
});

test("composeModelAwareHarness attaches agent-lib-snaps local skill strictly to Gemini 4 Hydrogen roles", () => {
  const skillFilePath = fileURLToPath(
    new URL("../.agents/skills/agent-lib-snaps/SKILL.md", import.meta.url)
  );
  const expectedSkillBody = readFileSync(skillFilePath, "utf8")
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)?/, "")
    .trim();
  const expectedHeading = `## Local skill: ${HYDROGEN_LOCAL_SKILL_NAME}`;

  for (const role of ["bobcat", "jaguar", "puma"]) {
    assert.equal(ROLE_POLICY_TABLE[role].family, HYDROGEN_POLICY_FAMILY);
    const envelope = composeModelAwareHarness({ role });
    assert.equal(typeof envelope.prompt, "string");
    assert.ok(
      envelope.prompt.includes(expectedHeading),
      `${role} composed harness prompt must include '${expectedHeading}'`
    );
    assert.ok(
      envelope.prompt.includes(expectedSkillBody),
      `${role} composed harness prompt must include the full agent-lib-snaps SKILL.md body`
    );
    assert.ok(
      !envelope.prompt.includes("name: agent-lib-snaps"),
      `${role} composed harness prompt should strip SKILL.md YAML frontmatter`
    );
  }

  for (const role of ["steamroller", "bulldozer", "piledriver", "zen", "navi", "strix-halo", "instinct"]) {
    assert.notEqual(ROLE_POLICY_TABLE[role].family, HYDROGEN_POLICY_FAMILY);
    const envelope = composeModelAwareHarness({ role });
    assert.equal(typeof envelope.prompt, "string");
    assert.ok(
      !envelope.prompt.includes(expectedHeading),
      `${role} composed harness prompt must not include '${expectedHeading}'`
    );
    assert.ok(
      !JSON.stringify(envelope).includes(HYDROGEN_LOCAL_SKILL_NAME),
      `${role} composed harness envelope must not contain '${HYDROGEN_LOCAL_SKILL_NAME}'`
    );
  }
});

test("composeModelAwareHarness omits local skill section silently when SKILL.md is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ntg-missing-skill-"));
  try {
    const missingPath = join(dir, ".agents", "skills", "agent-lib-snaps", "SKILL.md");
    for (const role of ["bobcat", "jaguar", "puma"]) {
      const envelope = composeModelAwareHarness({ role, localSkillPath: missingPath });
      assert.equal(envelope.layer2.role, role);
      assert.equal(typeof envelope.prompt, "string");
      assert.ok(envelope.prompt.includes(`## Role Directives (${role})`));
      assert.ok(
        !envelope.prompt.includes(`## Local skill: ${HYDROGEN_LOCAL_SKILL_NAME}`),
        `${role} must omit local skill section when SKILL.md is missing`
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packed npm tarball layout composes agent-lib-snaps local skill for Hydrogen roles only", async () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const workDir = mkdtempSync(join(tmpdir(), "ntg-packed-skill-"));
  try {
    const packDir = join(workDir, "pack");
    const extractDir = join(workDir, "extract");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(extractDir, { recursive: true });

    const packRes = spawnSync("npm", ["pack", "--pack-destination", packDir], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);

    const tarballs = readdirSync(packDir).filter((f) => f.endsWith(".tgz"));
    assert.equal(tarballs.length, 1, `expected 1 tarball, found ${tarballs.length}`);
    const tarballPath = join(packDir, tarballs[0]);

    const extractRes = spawnSync("tar", ["-xzf", tarballPath, "-C", extractDir], {
      encoding: "utf8",
    });
    assert.equal(extractRes.status, 0, `tar extract failed: ${extractRes.stderr}`);

    const packedRoleDirectives = join(extractDir, "package", "src", "harness", "role-directives.mjs");
    const packedMod = await import(pathToFileURL(packedRoleDirectives).href);
    const expectedHeading = `## Local skill: ${HYDROGEN_LOCAL_SKILL_NAME}`;

    for (const role of ["bobcat", "jaguar", "puma"]) {
      const envelope = packedMod.composeModelAwareHarness({ role });
      assert.ok(
        envelope.prompt.includes(expectedHeading),
        `packed layout: ${role} must include '${expectedHeading}'`
      );
      assert.ok(
        envelope.prompt.includes("git-snap"),
        `packed layout: ${role} must include SKILL.md body`
      );
    }

    for (const role of ["steamroller", "bulldozer", "piledriver", "zen", "navi", "strix-halo"]) {
      const envelope = packedMod.composeModelAwareHarness({ role });
      assert.ok(
        !envelope.prompt.includes(expectedHeading),
        `packed layout: ${role} must not include '${expectedHeading}'`
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
