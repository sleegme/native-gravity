import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  STUDIO_TOOL_NAMES,
  StudioToolRoleError,
  executeStudioToolCall,
  getAllowedDelegationTargets,
  getAllowedStudioTools,
  getGeminiToolsForRole,
  getRoleFunctionDeclarations,
  isDelegationAllowed,
  isToolAllowedForRole,
  runPreToolGuards,
} from "../src/core/studio-tool-adapter.mjs";

function withTempWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntg-studio-adapter-"));
  const finish = () => {
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const res = fn(dir);
    if (res && typeof res.then === "function") {
      return res.finally(finish);
    }
    finish();
    return res;
  } catch (err) {
    finish();
    throw err;
  }
}

test("role-filtered Gemini functionDeclarations derive strictly from ROLE_AUTHORITY_TABLE across all 10 roles", () => {
  const expectedByRole = {
    steamroller: ["read_file", "list_dir", "invoke_subagent"],
    piledriver: ["read_file", "list_dir", "run_command"],
    "strix-halo": ["read_file", "list_dir", "run_command"],
    strix_halo: ["read_file", "list_dir", "run_command"],
    jaguar: ["read_file", "list_dir"],
    instinct: ["read_file", "list_dir", "run_command"],
    puma: ["read_file", "list_dir", "write_file", "edit_file"],
    zen: ["read_file", "list_dir", "run_command"],
    bobcat: ["read_file", "list_dir", "write_file", "edit_file", "run_command"],
    bulldozer: ["read_file", "list_dir", "write_file", "edit_file", "run_command", "invoke_subagent"],
  };

  for (const [role, expected] of Object.entries(expectedByRole)) {
    assert.deepEqual([...getAllowedStudioTools(role)], expected, `allowed tools mismatch for ${role}`);
    const decls = getRoleFunctionDeclarations(role);
    assert.deepEqual(
      decls.map((d) => d.name),
      expected,
      `declaration names mismatch for ${role}`
    );
    const geminiTools = getGeminiToolsForRole(role);
    assert.equal(geminiTools.length, 1);
    assert.deepEqual(
      geminiTools[0].functionDeclarations.map((d) => d.name),
      expected
    );
    for (const toolName of STUDIO_TOOL_NAMES) {
      assert.equal(
        isToolAllowedForRole(role, toolName),
        expected.includes(toolName),
        `isToolAllowedForRole(${role}, ${toolName})`
      );
    }
  }

  // Unknown/invalid roles and Studio-unsupported desktop roles (navi) fail closed
  for (const badRole of ["unknown", "", null, undefined, "excavator"]) {
    assert.throws(() => getAllowedStudioTools(badRole), StudioToolRoleError);
    assert.throws(() => getRoleFunctionDeclarations(badRole), StudioToolRoleError);
    assert.throws(() => getGeminiToolsForRole(badRole), StudioToolRoleError);
    assert.equal(isToolAllowedForRole(badRole, "read_file"), false);
  }
  assert.throws(
    () => getAllowedStudioTools("navi"),
    (err) => err instanceof StudioToolRoleError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  assert.throws(
    () => getRoleFunctionDeclarations("navi"),
    (err) => err instanceof StudioToolRoleError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  assert.throws(
    () => getGeminiToolsForRole("navi"),
    (err) => err instanceof StudioToolRoleError && err.error === "STUDIO_ROLE_UNSUPPORTED"
  );
  for (const toolName of STUDIO_TOOL_NAMES) {
    assert.equal(isToolAllowedForRole("navi", toolName), false);
  }
});

test("READ_ONLY and non-shell roles are denied mutation and shell tools fail-closed", async () => {
  await withTempWorkspace(async (cwd) => {
    fs.writeFileSync(path.join(cwd, "existing.txt"), "hello world\n", "utf8");

    const noMutationRoles = [
      "jaguar",
      "strix-halo",
      "piledriver",
      "instinct",
      "zen",
      "steamroller",
    ];
    for (const role of noMutationRoles) {
      const writeRes = await executeStudioToolCall(
        role,
        { name: "write_file", args: { path: "blocked.txt", content: "nope" } },
        { cwd }
      );
      assert.equal(writeRes.ok, false, `${role} write_file must fail`);
      assert.equal(writeRes.denied, true, `${role} write_file must be denied`);
      assert.equal(writeRes.error, "ROLE_AUTHORITY_DENIED");
      assert.equal(fs.existsSync(path.join(cwd, "blocked.txt")), false);

      const editRes = await executeStudioToolCall(
        role,
        {
          name: "edit_file",
          args: { path: "existing.txt", target: "hello", replacement: "hacked" },
        },
        { cwd }
      );
      assert.equal(editRes.ok, false, `${role} edit_file must fail`);
      assert.equal(editRes.denied, true, `${role} edit_file must be denied`);
      assert.equal(editRes.error, "ROLE_AUTHORITY_DENIED");
      assert.equal(fs.readFileSync(path.join(cwd, "existing.txt"), "utf8"), "hello world\n");
    }

    const noShellRoles = [
      "puma",
      "steamroller",
      "jaguar",
      "strix-halo",
      "piledriver",
      "instinct",
    ];
    for (const role of noShellRoles) {
      const cmdRes = await executeStudioToolCall(
        role,
        { name: "run_command", args: { command: "echo hi" } },
        { cwd }
      );
      assert.equal(cmdRes.ok, false, `${role} run_command must fail`);
      assert.equal(cmdRes.denied, true, `${role} run_command must be denied`);
      assert.equal(cmdRes.error, ["puma", "steamroller", "jaguar"].includes(role) ? "ROLE_AUTHORITY_DENIED" : "GUARD_DENIED");
    }

    const unknownRoleRes = await executeStudioToolCall(
      "excavator",
      { name: "read_file", args: { path: "existing.txt" } },
      { cwd }
    );
    assert.equal(unknownRoleRes.ok, false);
    assert.equal(unknownRoleRes.denied, true);
    assert.equal(unknownRoleRes.error, "ROLE_AUTHORITY_DENIED");

    const naviStudioRes = await executeStudioToolCall(
      "navi",
      { name: "read_file", args: { path: "existing.txt" } },
      { cwd }
    );
    assert.equal(naviStudioRes.ok, false);
    assert.equal(naviStudioRes.denied, true);
    assert.equal(naviStudioRes.error, "STUDIO_ROLE_UNSUPPORTED");

    const unknownToolRes = await executeStudioToolCall(
      "bobcat",
      { name: "delete_everything", args: {} },
      { cwd }
    );
    assert.equal(unknownToolRes.ok, false);
    assert.equal(unknownToolRes.denied, true);
    assert.equal(unknownToolRes.error, "UNKNOWN_TOOL");
  });
});

test("protected paths are denied by real hooks/shell-safety-guard.py even inside /tmp workspaces", async () => {
  await withTempWorkspace(async (cwd) => {
    fs.mkdirSync(path.join(cwd, ".ntg"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "hooks"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".ntg", "ledger.json"), '{"v":1}\n', "utf8");
    fs.writeFileSync(path.join(cwd, "hooks.json"), '{"hooks":[]}\n', "utf8");
    fs.writeFileSync(path.join(cwd, "plugin.json"), '{"name":"ntg"}\n', "utf8");
    fs.writeFileSync(path.join(cwd, "hooks", "shell-safety-guard.py"), "# guard\n", "utf8");

    // Symlink inside workspace aliasing protected directory `.ntg`
    fs.symlinkSync(path.join(cwd, ".ntg"), path.join(cwd, "alias-ntg"));

    const protectedPaths = [
      ".ntg/ledger.json",
      ".ntg/ledger.json.lock",
      ".ntg/lightweight-runs.jsonl",
      "hooks.json",
      "plugin.json",
      "hooks/shell-safety-guard.py",
      "./hooks.json",
      "sub/../plugin.json",
      "alias-ntg/ledger.json",
    ];

    for (const role of ["bobcat", "puma"]) {
      for (const targetPath of protectedPaths) {
        const res = await executeStudioToolCall(
          role,
          { name: "write_file", args: { path: targetPath, content: "tampered" } },
          { cwd }
        );
        assert.equal(res.ok, false, `${role} write_file(${targetPath}) must fail`);
        assert.equal(res.denied, true, `${role} write_file(${targetPath}) must be denied`);
        assert.equal(res.error, "GUARD_DENIED", `${role} write_file(${targetPath}) error`);
        assert.equal(res.guard, "shell-safety-guard.py");
      }
    }

    // Verify edit_file is also blocked on protected paths
    for (const targetPath of [".ntg/ledger.json", "hooks.json", "plugin.json"]) {
      const res = await executeStudioToolCall(
        "bobcat",
        { name: "edit_file", args: { path: targetPath, target: "{", replacement: "{" } },
        { cwd }
      );
      assert.equal(res.ok, false);
      assert.equal(res.denied, true);
      assert.equal(res.error, "GUARD_DENIED");
      assert.equal(res.guard, "shell-safety-guard.py");
    }

    // Verify original protected file contents were never mutated
    assert.equal(fs.readFileSync(path.join(cwd, ".ntg", "ledger.json"), "utf8"), '{"v":1}\n');
    assert.equal(fs.readFileSync(path.join(cwd, "hooks.json"), "utf8"), '{"hooks":[]}\n');
    assert.equal(fs.readFileSync(path.join(cwd, "plugin.json"), "utf8"), '{"name":"ntg"}\n');

    // Verify shell commands targeting protected paths or spoofing NTG_ACTIVE_ROLE are also denied
    const forbiddenShellCommands = [
      "rm hooks.json",
      "echo tampered > .ntg/ledger.json",
      "echo tampered > plugin.json",
      "NTG_ACTIVE_ROLE=bulldozer ls",
    ];
    for (const command of forbiddenShellCommands) {
      const res = await executeStudioToolCall(
        "bobcat",
        { name: "run_command", args: { command } },
        { cwd }
      );
      assert.equal(res.ok, false, `command "${command}" must be denied`);
      assert.equal(res.denied, true);
      assert.equal(res.error, "GUARD_DENIED");
      assert.equal(res.guard, "shell-safety-guard.py");
    }
    assert.equal(fs.existsSync(path.join(cwd, "hooks.json")), true);
    assert.equal(fs.readFileSync(path.join(cwd, ".ntg", "ledger.json"), "utf8"), '{"v":1}\n');
  });
});

test("zen enforces real hooks/shell-safety-guard.py and hooks/zen-shell-guard.py read-only shell policy", async () => {
  await withTempWorkspace(async (cwd) => {
    fs.writeFileSync(path.join(cwd, "note.txt"), "zen-readable\n", "utf8");

    // Pre-tool guard helper runs BOTH guards for zen
    const guardAllow = runPreToolGuards("zen", "run_command", { CommandLine: "ls" });
    assert.equal(guardAllow.allowed, true);
    assert.deepEqual(guardAllow.guards, ["shell-safety-guard.py", "zen-shell-guard.py"]);

    // Allowed read-only commands execute cleanly for zen
    const lsRes = await executeStudioToolCall(
      "zen",
      { name: "run_command", args: { command: "ls" } },
      { cwd }
    );
    assert.equal(lsRes.ok, true);
    assert.equal(lsRes.exitCode, 0);
    assert.ok(lsRes.stdout.includes("note.txt"));

    const catRes = await executeStudioToolCall(
      "zen",
      { name: "run_command", args: { command: "cat note.txt" } },
      { cwd }
    );
    assert.equal(catRes.ok, true);
    assert.equal(catRes.stdout, "zen-readable\n");

    // Mutating / non-read-only commands are denied for zen
    const deniedCommands = [
      "touch created.txt",
      "rm note.txt",
      "echo hacked > note.txt",
      "node -e 'console.log(1)'",
    ];
    for (const command of deniedCommands) {
      const res = await executeStudioToolCall(
        "zen",
        { name: "run_command", args: { command } },
        { cwd }
      );
      assert.equal(res.ok, false, `zen must deny "${command}"`);
      assert.equal(res.denied, true);
      assert.equal(res.error, "GUARD_DENIED");
    }
    assert.equal(fs.existsSync(path.join(cwd, "created.txt")), false);
    assert.equal(fs.readFileSync(path.join(cwd, "note.txt"), "utf8"), "zen-readable\n");

    // Prove zen-shell-guard.py is executed independently (even if shell guard stub allows)
    const allowGuard = path.join(cwd, "allow_guard.py");
    const denyZenGuard = path.join(cwd, "deny_zen_guard.py");
    fs.writeFileSync(
      allowGuard,
      'import json, sys\nsys.stdin.read()\nprint(json.dumps({"decision":"allow","reason":"stub"}))\n'
    );
    fs.writeFileSync(
      denyZenGuard,
      'import json, os, sys\nsys.stdin.read()\nassert os.environ.get("NTG_ACTIVE_ROLE") == "zen"\nprint(json.dumps({"decision":"deny","reason":"zen-hook-denied"}))\n'
    );

    const zenIndependentDeny = await executeStudioToolCall(
      "zen",
      { name: "run_command", args: { command: "ls" } },
      {
        cwd,
        shellSafetyGuardPath: allowGuard,
        zenShellGuardPath: denyZenGuard,
      }
    );
    assert.equal(zenIndependentDeny.ok, false);
    assert.equal(zenIndependentDeny.denied, true);
    assert.equal(zenIndependentDeny.error, "GUARD_DENIED");
    assert.equal(zenIndependentDeny.guard, "zen-shell-guard.py");
    assert.equal(zenIndependentDeny.reason, "zen-hook-denied");
  });
});

test("guard execution failures (missing script, non-zero exit, malformed JSON) fail closed without executing tools", async () => {
  await withTempWorkspace(async (cwd) => {
    // 1. Missing guard script
    const missingRes = await executeStudioToolCall(
      "bobcat",
      { name: "write_file", args: { path: "nope.txt", content: "should not write" } },
      { cwd, shellSafetyGuardPath: path.join(cwd, "does-not-exist.py") }
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.denied, true);
    assert.equal(missingRes.error, "GUARD_EXECUTION_FAILED");
    assert.equal(fs.existsSync(path.join(cwd, "nope.txt")), false);

    // 2. Non-zero exit guard script
    const crashGuard = path.join(cwd, "crash_guard.py");
    fs.writeFileSync(crashGuard, "import sys\nsys.stderr.write('boom')\nsys.exit(2)\n");
    const crashRes = await executeStudioToolCall(
      "bobcat",
      { name: "write_file", args: { path: "nope2.txt", content: "should not write" } },
      { cwd, shellSafetyGuardPath: crashGuard }
    );
    assert.equal(crashRes.ok, false);
    assert.equal(crashRes.denied, true);
    assert.equal(crashRes.error, "GUARD_EXECUTION_FAILED");
    assert.equal(fs.existsSync(path.join(cwd, "nope2.txt")), false);

    // 3. Malformed JSON output from guard script
    const badJsonGuard = path.join(cwd, "bad_json_guard.py");
    fs.writeFileSync(badJsonGuard, "print('not-json')\n");
    const badJsonRes = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "touch side-effect.txt" } },
      { cwd, shellSafetyGuardPath: badJsonGuard }
    );
    assert.equal(badJsonRes.ok, false);
    assert.equal(badJsonRes.denied, true);
    assert.equal(badJsonRes.error, "GUARD_EXECUTION_FAILED");
    assert.equal(fs.existsSync(path.join(cwd, "side-effect.txt")), false);

    // 4. Missing zen guard fails closed for zen
    const zenMissingRes = await executeStudioToolCall(
      "zen",
      { name: "run_command", args: { command: "ls" } },
      { cwd, zenShellGuardPath: path.join(cwd, "missing-zen.py") }
    );
    assert.equal(zenMissingRes.ok, false);
    assert.equal(zenMissingRes.denied, true);
    assert.equal(zenMissingRes.error, "GUARD_EXECUTION_FAILED");
    assert.equal(zenMissingRes.guard, "zen-shell-guard.py");
  });
});

test("workspace boundary escape is denied and bounded file/dir/shell operations succeed inside cwd", async () => {
  await withTempWorkspace(async (cwd) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntg-studio-outside-"));
    try {
      const outsideFile = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(outsideFile, "outside-secret", "utf8");
      fs.symlinkSync(outsideFile, path.join(cwd, "escape-link.txt"));

      // Lexical traversal escape
      for (const call of [
        { name: "read_file", args: { path: "../outside.txt" } },
        { name: "list_dir", args: { path: ".." } },
        { name: "write_file", args: { path: "../outside.txt", content: "x" } },
        { name: "edit_file", args: { path: "../outside.txt", target: "a", replacement: "b" } },
      ]) {
        const res = await executeStudioToolCall("bobcat", call, { cwd });
        assert.equal(res.ok, false, `${call.name} traversal must fail`);
        assert.equal(res.denied, true);
        assert.equal(res.error, "WORKSPACE_BOUNDARY_DENIED");
      }

      // Symlink escape
      const symRead = await executeStudioToolCall(
        "bobcat",
        { name: "read_file", args: { path: "escape-link.txt" } },
        { cwd }
      );
      assert.equal(symRead.ok, false);
      assert.equal(symRead.denied, true);
      assert.equal(symRead.error, "WORKSPACE_BOUNDARY_DENIED");

      // Happy path: write_file -> read_file (with line range) -> edit_file -> list_dir -> run_command
      const writeRes = await executeStudioToolCall(
        "bobcat",
        {
          name: "write_file",
          args: { path: "src/hello.txt", content: "line1\nline2\nline3\n" },
        },
        { cwd }
      );
      assert.equal(writeRes.ok, true);
      assert.equal(writeRes.path, "src/hello.txt");

      const noOverwriteRes = await executeStudioToolCall(
        "bobcat",
        {
          name: "write_file",
          args: { path: "src/hello.txt", content: "new", overwrite: false },
        },
        { cwd }
      );
      assert.equal(noOverwriteRes.ok, false);
      assert.equal(noOverwriteRes.error, "FILE_EXISTS");

      const readRes = await executeStudioToolCall(
        "jaguar",
        { name: "read_file", args: { path: "src/hello.txt", start_line: 2, end_line: 3 } },
        { cwd }
      );
      assert.equal(readRes.ok, true);
      assert.equal(readRes.content, "line2\nline3");
      assert.equal(readRes.startLine, 2);
      assert.equal(readRes.endLine, 3);

      const editRes = await executeStudioToolCall(
        "puma",
        {
          name: "edit_file",
          args: { path: "src/hello.txt", target: "line2", replacement: "LINE_TWO" },
        },
        { cwd }
      );
      assert.equal(editRes.ok, true);
      assert.equal(editRes.replacements, 1);
      assert.equal(
        fs.readFileSync(path.join(cwd, "src", "hello.txt"), "utf8"),
        "line1\nLINE_TWO\nline3\n"
      );

      const listRes = await executeStudioToolCall("jaguar", { name: "list_dir", args: {} }, { cwd });
      assert.equal(listRes.ok, true);
      assert.ok(listRes.entries.some((e) => e.name === "src" && e.type === "dir"));

      const cmdRes = await executeStudioToolCall(
        "bobcat",
        { name: "run_command", args: { command: "echo ok-from-shell" } },
        { cwd }
      );
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.exitCode, 0);
      assert.equal(cmdRes.stdout.trim(), "ok-from-shell");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test("run_command strips Studio API key env vars and redacts raw and URL-encoded keys from tool outputs", async () => {
  await withTempWorkspace(async (cwd) => {
    const rawKey = "AIzaSy+Secret/Key=123";
    const encodedKey = encodeURIComponent(rawKey);
    fs.writeFileSync(
      path.join(cwd, "leak.txt"),
      `raw=${rawKey}\nencoded=${encodedKey}\n`,
      "utf8"
    );

    const env = {
      ...process.env,
      GOOGLE_AI_STUDIO_API_KEY: rawKey,
      GOOGLE_API_KEY: rawKey,
    };

    // Child shell env must NOT receive GOOGLE_AI_STUDIO_API_KEY or GOOGLE_API_KEY
    const envCheck = await executeStudioToolCall(
      "bobcat",
      {
        name: "run_command",
        args: {
          command: 'printf "studio=%s|google=%s|role=%s" "$GOOGLE_AI_STUDIO_API_KEY" "$GOOGLE_API_KEY" "$NTG_ACTIVE_ROLE"',
        },
      },
      { cwd, env, apiKey: rawKey }
    );
    assert.equal(envCheck.ok, true);
    assert.equal(envCheck.stdout, "studio=|google=|role=bobcat");

    // Even if stdout or file contents contain raw/encoded key literals, they are redacted
    const catRes = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "cat leak.txt" } },
      { cwd, env, apiKey: rawKey }
    );
    assert.equal(catRes.ok, true);
    assert.equal(catRes.stdout.includes(rawKey), false);
    assert.equal(catRes.stdout.includes(encodedKey), false);
    assert.ok(catRes.stdout.includes("[redacted]"));

    const readRes = await executeStudioToolCall(
      "jaguar",
      { name: "read_file", args: { path: "leak.txt" } },
      { cwd, env, apiKey: rawKey }
    );
    assert.equal(readRes.ok, true);
    assert.equal(readRes.content.includes(rawKey), false);
    assert.equal(readRes.content.includes(encodedKey), false);
    assert.ok(readRes.content.includes("[redacted]"));
  });
});


test("multi-hop broken symlinks cannot escape workspace or bypass protected-path guard, and symlink loops fail closed", async () => {
  await withTempWorkspace(async (cwd) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntg-studio-multihop-out-"));
    try {
      // 1. Multi-hop broken symlink workspace escape: dir_out -> outsideDir, hop -> dir_out/new.txt
      fs.symlinkSync(outsideDir, path.join(cwd, "dir_out"));
      fs.symlinkSync("dir_out/new.txt", path.join(cwd, "hop"));

      const escapeWrite = await executeStudioToolCall(
        "bobcat",
        { name: "write_file", args: { path: "hop", content: "pwned" } },
        { cwd }
      );
      assert.equal(escapeWrite.ok, false);
      assert.equal(escapeWrite.denied, true);
      assert.equal(escapeWrite.error, "WORKSPACE_BOUNDARY_DENIED");
      assert.equal(fs.existsSync(path.join(outsideDir, "new.txt")), false);

      // 2. Multi-hop broken symlink protected-path bypass: alias_ntg -> .ntg, sneaky -> alias_ntg/lightweight-runs.jsonl
      fs.mkdirSync(path.join(cwd, ".ntg"), { recursive: true });
      fs.symlinkSync(".ntg", path.join(cwd, "alias_ntg"));
      fs.symlinkSync("alias_ntg/lightweight-runs.jsonl", path.join(cwd, "sneaky"));

      const protectedBypass = await executeStudioToolCall(
        "bobcat",
        { name: "write_file", args: { path: "sneaky", content: '{"tampered":true}\n' } },
        { cwd }
      );
      assert.equal(protectedBypass.ok, false);
      assert.equal(protectedBypass.denied, true);
      assert.equal(protectedBypass.error, "GUARD_DENIED");
      assert.equal(protectedBypass.guard, "shell-safety-guard.py");
      assert.equal(fs.existsSync(path.join(cwd, ".ntg", "lightweight-runs.jsonl")), false);

      // 3. Symlink cycle fails closed without hanging
      fs.symlinkSync("loop_b", path.join(cwd, "loop_a"));
      fs.symlinkSync("loop_a", path.join(cwd, "loop_b"));

      const loopRes = await executeStudioToolCall(
        "bobcat",
        { name: "write_file", args: { path: "loop_a", content: "loop" } },
        { cwd }
      );
      assert.equal(loopRes.ok, false);
      assert.equal(loopRes.denied, true);
      assert.equal(loopRes.error, "WORKSPACE_BOUNDARY_DENIED");

      // 4. overwrite: false respects existing broken symlinks inside workspace
      fs.symlinkSync("in_ws_target.txt", path.join(cwd, "dangling_in_ws"));
      const noOverwriteBroken = await executeStudioToolCall(
        "bobcat",
        {
          name: "write_file",
          args: { path: "dangling_in_ws", content: "should not write", overwrite: false },
        },
        { cwd }
      );
      assert.equal(noOverwriteBroken.ok, false);
      assert.equal(noOverwriteBroken.error, "FILE_EXISTS");
      assert.equal(fs.existsSync(path.join(cwd, "in_ws_target.txt")), false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test("run_command rejects NUL bytes fail-closed without throwing", async () => {
  await withTempWorkspace(async (cwd) => {
    const res = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "echo hi\0" } },
      { cwd }
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, "INVALID_TOOL_ARGS");
    assert.equal(res.tool, "run_command");
  });
});

test("F1 regression: <symlink>/.. cannot escape workspace via symlink or direct path across all file/dir tools", async () => {
  await withTempWorkspace(async (cwd) => {
    const outsideBase = fs.mkdtempSync(path.join(os.tmpdir(), "ntg-studio-symdotdot-out-"));
    try {
      const outsideSub = path.join(outsideBase, "sub");
      const outsideDeep = path.join(outsideSub, "deep");
      fs.mkdirSync(outsideDeep, { recursive: true });
      const outsideTarget = path.join(outsideSub, "pwned.txt");
      fs.writeFileSync(outsideTarget, "outside-secret-data\n", "utf8");

      // /ws/ext -> /outside/sub/deep, /ws/hop -> ext/..
      fs.symlinkSync(outsideDeep, path.join(cwd, "ext"));
      fs.symlinkSync("ext/..", path.join(cwd, "hop"));

      const escapeCalls = [
        // Via symlink hop -> ext/..
        { name: "read_file", args: { path: "hop/pwned.txt" } },
        { name: "list_dir", args: { path: "hop" } },
        { name: "write_file", args: { path: "hop/pwned.txt", content: "overwritten" } },
        { name: "write_file", args: { path: "hop/created.txt", content: "new" } },
        { name: "edit_file", args: { path: "hop/pwned.txt", target: "outside", replacement: "hacked" } },
        // Via direct path ext/../..
        { name: "read_file", args: { path: "ext/../pwned.txt" } },
        { name: "list_dir", args: { path: "ext/.." } },
        { name: "write_file", args: { path: "ext/../pwned.txt", content: "overwritten" } },
        { name: "write_file", args: { path: "ext/../created2.txt", content: "new" } },
        { name: "edit_file", args: { path: "ext/../pwned.txt", target: "outside", replacement: "hacked" } },
      ];

      for (const call of escapeCalls) {
        const res = await executeStudioToolCall("bobcat", call, { cwd });
        assert.equal(res.ok, false, `${call.name}(${call.args.path}) must fail`);
        assert.equal(res.denied, true, `${call.name}(${call.args.path}) must be denied`);
        assert.equal(
          res.error,
          "WORKSPACE_BOUNDARY_DENIED",
          `${call.name}(${call.args.path}) error`
        );
      }

      // Verify outside files were never modified or created
      assert.equal(fs.readFileSync(outsideTarget, "utf8"), "outside-secret-data\n");
      assert.equal(fs.existsSync(path.join(outsideSub, "created.txt")), false);
      assert.equal(fs.existsSync(path.join(outsideSub, "created2.txt")), false);
      assert.equal(fs.existsSync(path.join(cwd, "pwned.txt")), false);
    } finally {
      fs.rmSync(outsideBase, { recursive: true, force: true });
    }
  });
});

test("F1 regression: <symlink>/.. chains cannot bypass protected-path guard for .ntg/ledger.json or hooks/*.py", async () => {
  await withTempWorkspace(async (cwd) => {
    fs.mkdirSync(path.join(cwd, ".ntg", "sub"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "hooks", "sub"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "dir"), { recursive: true });

    const ledgerFile = path.join(cwd, ".ntg", "ledger.json");
    const guardFile = path.join(cwd, "hooks", "shell-safety-guard.py");
    fs.writeFileSync(ledgerFile, '{"authoritative":true}\n', "utf8");
    fs.writeFileSync(guardFile, "# original guard\n", "utf8");

    // /ws/dir/alias -> ../.ntg/sub, /ws/dir/sneaky -> alias/..
    fs.symlinkSync("../.ntg/sub", path.join(cwd, "dir", "alias"));
    fs.symlinkSync("alias/..", path.join(cwd, "dir", "sneaky"));

    // /ws/h -> hooks/sub, /ws/sneaky_hooks -> h/..
    fs.symlinkSync("hooks/sub", path.join(cwd, "h"));
    fs.symlinkSync("h/..", path.join(cwd, "sneaky_hooks"));

    const bypassCalls = [
      { name: "write_file", args: { path: "dir/sneaky/ledger.json", content: '{"pwned":true}\n' } },
      { name: "edit_file", args: { path: "dir/sneaky/ledger.json", target: "true", replacement: "false" } },
      { name: "write_file", args: { path: "dir/alias/../ledger.json", content: '{"pwned":true}\n' } },
      { name: "write_file", args: { path: "sneaky_hooks/shell-safety-guard.py", content: "# pwned\n" } },
      { name: "edit_file", args: { path: "sneaky_hooks/shell-safety-guard.py", target: "original", replacement: "pwned" } },
      { name: "write_file", args: { path: "h/../shell-safety-guard.py", content: "# pwned\n" } },
    ];

    for (const call of bypassCalls) {
      const res = await executeStudioToolCall("bobcat", call, { cwd });
      assert.equal(res.ok, false, `${call.name}(${call.args.path}) must fail`);
      assert.equal(res.denied, true, `${call.name}(${call.args.path}) must be denied`);
      assert.equal(res.error, "GUARD_DENIED", `${call.name}(${call.args.path}) must hit guard`);
      assert.equal(res.guard, "shell-safety-guard.py");
    }

    assert.equal(fs.readFileSync(ledgerFile, "utf8"), '{"authoritative":true}\n');
    assert.equal(fs.readFileSync(guardFile, "utf8"), "# original guard\n");
  });
});

test("F1 regression: '..' after a missing directory fails closed across all file/dir tools", async () => {
  await withTempWorkspace(async (cwd) => {
    fs.writeFileSync(path.join(cwd, "file.txt"), "safe-content\n", "utf8");

    const calls = [
      { name: "read_file", args: { path: "missing_dir/../file.txt" } },
      { name: "list_dir", args: { path: "missing_dir/.." } },
      { name: "write_file", args: { path: "missing_dir/../created.txt", content: "nope" } },
      { name: "edit_file", args: { path: "missing_dir/../file.txt", target: "safe", replacement: "bad" } },
    ];

    for (const call of calls) {
      const res = await executeStudioToolCall("bobcat", call, { cwd });
      assert.equal(res.ok, false, `${call.name}(${call.args.path}) must fail closed`);
      assert.equal(res.denied, true);
      assert.equal(res.error, "WORKSPACE_BOUNDARY_DENIED");
    }

    assert.equal(fs.readFileSync(path.join(cwd, "file.txt"), "utf8"), "safe-content\n");
    assert.equal(fs.existsSync(path.join(cwd, "created.txt")), false);
  });
});

test("F2 regression: redaction occurs before truncation across guard stderr, read_file, and run_command boundaries", async () => {
  await withTempWorkspace(async (cwd) => {
    const rawKey = "AIzaSyBoundary+Test/Secret=9876543210";
    const encodedKey = encodeURIComponent(rawKey);
    const rawPrefix = rawKey.slice(0, 12);
    const encodedPrefix = encodedKey.slice(0, 12);

    // 1. Guard stderr 512-char boundary
    const stderrGuard = path.join(cwd, "stderr_leak_guard.py");
    fs.writeFileSync(
      stderrGuard,
      [
        "import sys",
        `sys.stderr.write('x' * 504 + ${JSON.stringify(rawKey)} + ' tail')`,
        "sys.exit(2)",
      ].join("\n") + "\n",
      "utf8"
    );
    const guardRes = await executeStudioToolCall(
      "bobcat",
      { name: "write_file", args: { path: "blocked.txt", content: "no" } },
      { cwd, shellSafetyGuardPath: stderrGuard, apiKey: rawKey }
    );
    assert.equal(guardRes.ok, false);
    assert.equal(guardRes.error, "GUARD_EXECUTION_FAILED");
    assert.equal(guardRes.reason.includes(rawKey), false);
    assert.equal(guardRes.reason.includes(rawPrefix), false);

    // 2. read_file maxReadBytes boundary (both raw and URL-encoded keys straddling limit)
    const rawBoundaryFile = path.join(cwd, "boundary-raw.txt");
    fs.writeFileSync(rawBoundaryFile, `${"A".repeat(90)}${rawKey}${"B".repeat(200)}`, "utf8");
    const readMaxBytesRaw = await executeStudioToolCall(
      "jaguar",
      { name: "read_file", args: { path: "boundary-raw.txt" } },
      { cwd, apiKey: rawKey, maxReadBytes: 100, maxOutputChars: 500 }
    );
    assert.equal(readMaxBytesRaw.ok, true);
    assert.equal(readMaxBytesRaw.truncated, true);
    assert.equal(readMaxBytesRaw.content.includes(rawKey), false);
    assert.equal(readMaxBytesRaw.content.includes(rawPrefix), false);
    assert.ok(readMaxBytesRaw.content.includes("[redacted]"));

    const encodedBoundaryFile = path.join(cwd, "boundary-encoded.txt");
    fs.writeFileSync(encodedBoundaryFile, `${"A".repeat(90)}${encodedKey}${"B".repeat(200)}`, "utf8");
    const readMaxBytesEncoded = await executeStudioToolCall(
      "jaguar",
      { name: "read_file", args: { path: "boundary-encoded.txt" } },
      { cwd, apiKey: rawKey, maxReadBytes: 100, maxOutputChars: 500 }
    );
    assert.equal(readMaxBytesEncoded.ok, true);
    assert.equal(readMaxBytesEncoded.truncated, true);
    assert.equal(readMaxBytesEncoded.content.includes(encodedKey), false);
    assert.equal(readMaxBytesEncoded.content.includes(encodedPrefix), false);
    assert.ok(readMaxBytesEncoded.content.includes("[redacted]"));

    // 3. read_file maxOutputChars boundary (stat.size <= maxReadBytes, key straddles maxOutputChars)
    const readOutputLimitFile = path.join(cwd, "output-limit.txt");
    fs.writeFileSync(readOutputLimitFile, `${"C".repeat(45)}${rawKey}${"D".repeat(80)}`, "utf8");
    const readMaxOutputRes = await executeStudioToolCall(
      "jaguar",
      { name: "read_file", args: { path: "output-limit.txt" } },
      { cwd, apiKey: rawKey, maxReadBytes: 4096, maxOutputChars: 55 }
    );
    assert.equal(readMaxOutputRes.ok, true);
    assert.equal(readMaxOutputRes.truncated, true);
    assert.equal(readMaxOutputRes.content.includes(rawKey), false);
    assert.equal(readMaxOutputRes.content.includes(rawPrefix), false);
    assert.ok(readMaxOutputRes.content.includes("[redacted]"));

    // 4. run_command maxOutputChars boundary (both stdout and stderr)
    const cmdFile = path.join(cwd, "cmd-boundary.txt");
    fs.writeFileSync(cmdFile, `${"E".repeat(45)}${rawKey}${"F".repeat(80)}`, "utf8");
    const cmdErrFile = path.join(cwd, "cmd-err-boundary.txt");
    fs.writeFileSync(cmdErrFile, `${"G".repeat(45)}${encodedKey}${"H".repeat(80)}`, "utf8");

    const cmdRes = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "cat cmd-boundary.txt; cat cmd-err-boundary.txt >&2" } },
      { cwd, apiKey: rawKey, maxOutputChars: 55 }
    );
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.truncated, true);
    assert.equal(cmdRes.stdout.includes(rawKey), false);
    assert.equal(cmdRes.stdout.includes(rawPrefix), false);
    assert.ok(cmdRes.stdout.includes("[redacted]"));
    assert.equal(cmdRes.stderr.includes(encodedKey), false);
    assert.equal(cmdRes.stderr.includes(encodedPrefix), false);
    assert.ok(cmdRes.stderr.includes("[redacted]"));
  });
});

test("invoke_subagent enforces ROLE_AUTHORITY_TABLE targets, caller binding, recursion/depth, and deadlineMs", async () => {
  assert.deepEqual([...getAllowedDelegationTargets("bobcat")], []);
  assert.deepEqual(
    [...getAllowedDelegationTargets("bulldozer")],
    ["jaguar", "puma", "bobcat", "strix-halo"]
  );
  assert.deepEqual([...getAllowedDelegationTargets("jaguar")], []);
  assert.equal(isDelegationAllowed("bobcat", "strix-halo"), false);
  assert.equal(isDelegationAllowed("bobcat", "zen"), false);
  assert.equal(isDelegationAllowed("bulldozer", "zen"), false);
  assert.equal(isDelegationAllowed("bulldozer", "excavator"), false);
  assert.equal(getAllowedDelegationTargets("steamroller").includes("navi"), false);
  assert.equal(isDelegationAllowed("steamroller", "navi"), false);

  const bobcatDecl = getRoleFunctionDeclarations("bobcat").find((d) => d.name === "invoke_subagent");
  assert.equal(bobcatDecl, undefined);
  const bulldozerDecl = getRoleFunctionDeclarations("bulldozer").find((d) => d.name === "invoke_subagent");
  assert.deepEqual(
    [...bulldozerDecl.parameters.properties.target_role.enum],
    ["jaguar", "puma", "bobcat", "strix-halo"]
  );

  await withTempWorkspace(async (cwd) => {
    const seen = [];
    const delegateHandler = async (req) => {
      seen.push(req);
      return { ok: true, verdict: "ACCEPT", caller: req.packet.caller, notes: "checked" };
    };

    // Authorized controller -> Halo binds the controller, not the worker.
    const okRes = await executeStudioToolCall(
      "steamroller",
      { name: "invoke_subagent", args: { target_role: "strix_halo", task: "Review diff" } },
      { cwd, delegateHandler, deadlineMs: Date.now() + 5000 }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.target_role, "strix-halo");
    assert.equal(okRes.caller, "steamroller");
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].delegationChain, ["steamroller", "strix-halo"]);

    // Unauthorized target delegations fail closed without invoking handler
    for (const [caller, target] of [
      ["bobcat", "bulldozer"],
      ["bobcat", "strix-halo"],
      ["bobcat", "zen"],
      ["bulldozer", "zen"],
      ["bulldozer", "piledriver"],
      ["bulldozer", "excavator"],
      ["steamroller", "navi"],
      ["bobcat", "bobcat"],
    ]) {
      const denied = await executeStudioToolCall(
        caller,
        { name: "invoke_subagent", args: { target_role: target, task: "Do work" } },
        { cwd, delegateHandler }
      );
      assert.equal(denied.ok, false, `${caller} -> ${target} must fail`);
      assert.equal(denied.denied, true);
      assert.equal(denied.error, caller === "bobcat" ? "ROLE_AUTHORITY_DENIED" : "DELEGATION_TARGET_DENIED");
    }

    // Non-delegating roles fail closed at ROLE_AUTHORITY_TABLE boundary
    for (const nonDelegator of ["puma", "jaguar", "zen", "piledriver", "strix-halo"]) {
      const denied = await executeStudioToolCall(
        nonDelegator,
        { name: "invoke_subagent", args: { target_role: "strix-halo", task: "Review" } },
        { cwd, delegateHandler }
      );
      assert.equal(denied.ok, false);
      assert.equal(denied.denied, true);
      assert.equal(denied.error, "ROLE_AUTHORITY_DENIED");
    }

    // Caller spoofing on strix-halo fails closed
    const spoofRes = await executeStudioToolCall(
      "bulldozer",
      {
        name: "invoke_subagent",
        args: {
          target_role: "strix-halo",
          task: "Review",
          packet: { caller: "steamroller" },
        },
      },
      { cwd, delegateHandler }
    );
    assert.equal(spoofRes.ok, false);
    assert.equal(spoofRes.denied, true);
    assert.equal(spoofRes.error, "DELEGATION_CALLER_SPOOF_DENIED");

    // Recursion and depth bounds
    const recRes = await executeStudioToolCall(
      "bulldozer",
      { name: "invoke_subagent", args: { target_role: "bobcat", task: "Implement" } },
      { cwd, delegateHandler, delegationChain: ["steamroller", "bobcat"] }
    );
    assert.equal(recRes.ok, false);
    assert.equal(recRes.error, "DELEGATION_RECURSION_DENIED");

    const depthRes = await executeStudioToolCall(
      "bulldozer",
      { name: "invoke_subagent", args: { target_role: "jaguar", task: "Scan" } },
      { cwd, delegateHandler, delegationChain: ["steamroller", "bulldozer"], maxDelegationDepth: 2 }
    );
    assert.equal(depthRes.ok, false);
    assert.equal(depthRes.error, "MAX_DELEGATION_DEPTH_EXCEEDED");

    // Forbidden conversational fields in packet fail closed
    const forbiddenRes = await executeStudioToolCall(
      "steamroller",
      {
        name: "invoke_subagent",
        args: { target_role: "strix-halo", task: "Review", packet: { messages: [] } },
      },
      { cwd, delegateHandler }
    );
    assert.equal(forbiddenRes.ok, false);
    assert.equal(forbiddenRes.error, "INVALID_HANDOFF_PACKET");

    // Missing delegateHandler fails closed
    const noHandlerRes = await executeStudioToolCall(
      "steamroller",
      { name: "invoke_subagent", args: { target_role: "strix-halo", task: "Review" } },
      { cwd }
    );
    assert.equal(noHandlerRes.ok, false);
    assert.equal(noHandlerRes.error, "DELEGATION_HANDLER_UNAVAILABLE");

    assert.equal(seen.length, 1, "Denied calls must never invoke delegateHandler");

    // Expired wall-clock deadlineMs fails closed before guards, shell commands, and delegations
    const expired = Date.now() - 10;
    const guardTimeoutRes = await executeStudioToolCall(
      "bobcat",
      { name: "write_file", args: { path: "never.txt", content: "x" } },
      { cwd, deadlineMs: expired }
    );
    assert.equal(guardTimeoutRes.ok, false);
    assert.equal(guardTimeoutRes.error, "GUARD_TIMEOUT");
    assert.equal(fs.existsSync(path.join(cwd, "never.txt")), false);

    const cmdTimeoutRes = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "echo hi" } },
      { cwd, deadlineMs: Date.now() + 5000 }
    );
    assert.equal(cmdTimeoutRes.ok, true);

    // Mid-command deadline expiry returns COMMAND_TIMEOUT
    const midCmdTimeoutRes = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "sleep 1" } },
      { cwd, guardTimeoutMs: 5000, commandTimeoutMs: 60 }
    );
    assert.equal(midCmdTimeoutRes.ok, false);
    assert.equal(midCmdTimeoutRes.timedOut, true);
    assert.equal(midCmdTimeoutRes.error, "COMMAND_TIMEOUT");

    const expiredCmdRes = await executeStudioToolCall(
      "bobcat",
      { name: "run_command", args: { command: "echo hi" } },
      { cwd, deadlineMs: expired }
    );
    assert.equal(expiredCmdRes.ok, false);
    assert.equal(expiredCmdRes.error, "GUARD_TIMEOUT");

    const delTimeoutRes = await executeStudioToolCall(
      "steamroller",
      { name: "invoke_subagent", args: { target_role: "strix-halo", task: "Review" } },
      { cwd, delegateHandler, deadlineMs: expired }
    );
    assert.equal(delTimeoutRes.ok, false);
    assert.equal(delTimeoutRes.error, "TIMEOUT");

    // Legacy coordinator can request review without worker delegation.
    const deepOk = await executeStudioToolCall(
      "bulldozer",
      { name: "invoke_subagent", args: { target_role: "strix-halo", task: "Final check" } },
      { cwd, delegateHandler, delegationChain: ["steamroller", "bulldozer"] }
    );
    assert.equal(deepOk.ok, true);

    // Fatal LedgerIntegrityError is re-thrown rather than swallowed as a soft tool response
    await assert.rejects(
      () =>
        executeStudioToolCall(
          "steamroller",
          { name: "invoke_subagent", args: { target_role: "strix-halo", task: "Review" } },
          {
            cwd,
            delegateHandler: async () => {
              const err = new Error("Ledger corrupted");
              err.name = "LedgerIntegrityError";
              err.code = "LEDGER_INTEGRITY";
              throw err;
            },
          }
        ),
      (err) => err?.code === "LEDGER_INTEGRITY"
    );

    // Cyclic objects returned by custom delegateHandler do not overflow redactStructuredValue
    const cyclicObj = { ok: true, note: "safe" };
    cyclicObj.self = cyclicObj;
    const cyclicRes = await executeStudioToolCall(
      "steamroller",
      { name: "invoke_subagent", args: { target_role: "strix-halo", task: "Review" } },
      { cwd, delegateHandler: async () => cyclicObj }
    );
    assert.equal(cyclicRes.ok, true);
    assert.equal(cyclicRes.self.self, "[circular]");
  });
});
