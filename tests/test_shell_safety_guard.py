#!/usr/bin/env python3
"""Unit tests for NTG 2.0 universal mutation safety guard (hooks/shell-safety-guard.py)."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
GUARD = ROOT / "hooks" / "shell-safety-guard.py"
GIT_ENV = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}


def setUpModule():
    global workspace
    workspace = tempfile.TemporaryDirectory()
    unittest.addModuleCleanup(workspace.cleanup)
    subprocess.run(["git", "init", "-q"], cwd=workspace.name, check=True,
                   env={**os.environ, **GIT_ENV})


def run_guard(payload, env=None):
    merged_env = {**os.environ, **GIT_ENV}
    merged_env.pop("NTG_ACTIVE_ROLE", None)
    merged_env.pop("NTG_BOBCAT_ACCESS", None)
    for key in ("PAGER", "GIT_PAGER", "GIT_EXTERNAL_DIFF", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"):
        merged_env.pop(key, None)
    if env:
        merged_env.update(env)
    proc = subprocess.run(
        [sys.executable, str(GUARD)],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        timeout=5,
        check=True,
        env=merged_env,
    )
    if proc.stderr:
        raise AssertionError(f"Unexpected stderr: {proc.stderr}")
    return json.loads(proc.stdout)


def cmd_call(command):
    return {
        "toolCall": {
            "name": "run_command",
            "args": {"CommandLine": command, "Cwd": workspace.name, "WaitMsBeforeAsync": 5000},
        },
        "conversationId": "11111111-1111-1111-1111-111111111111",
    }


def file_call(tool_name, path_key, path_value):
    return {
        "toolCall": {
            "name": tool_name,
            "args": {path_key: path_value},
        },
        "conversationId": "11111111-1111-1111-1111-111111111111",
    }


class UniversalSafetyGuardTests(unittest.TestCase):
    def test_permission_hooks_deny_on_evaluation_exception(self):
        inject = """
import runpy, sys
main = runpy.run_path(sys.argv[1])['main']
def broken(payload):
    raise RuntimeError('evaluation failed')
main.__globals__['evaluate'] = broken
main()
"""
        for guard in (GUARD, GUARD.with_name("zen-shell-guard.py")):
            with self.subTest(guard=guard.name):
                proc = subprocess.run([sys.executable, "-c", inject, str(guard)],
                                      input=json.dumps(cmd_call("pwd")), text=True,
                                      capture_output=True, timeout=5)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                result = json.loads(proc.stdout)
                self.assertEqual(result["decision"], "deny")
                self.assertIn("RuntimeError", result["reason"])
                self.assertIn("Traceback", proc.stderr)
                self.assertIn("RuntimeError", proc.stderr)

    def test_bobcat_access_matrix_through_real_guard(self):
        for access in ("full", "no_shell", "read_only", "unknown", ""):
            env = {"NTG_ACTIVE_ROLE": "bobcat", "NTG_BOBCAT_ACCESS": access}
            for payload, allowed in [
                (file_call("write_to_file", "TargetFile", "src/x.js"), access in ("full", "no_shell")),
                (file_call("replace_file_content", "TargetFile", "src/x.js"), access in ("full", "no_shell")),
                (cmd_call("node --version"), access == "full"),
                ({"toolCall": {"name": "invoke_subagent", "args": {"target_role": "strix-halo"}}}, False),
            ]:
                with self.subTest(access=access, tool=payload["toolCall"]["name"]):
                    self.assertEqual(run_guard(payload, env)["decision"], "allow" if allowed else "deny")

    def test_bobcat_access_is_protected_in_shell(self):
        for command in ("unset NTG_BOBCAT_ACCESS", "NTG_BOBCAT_ACCESS=full node --version"):
            self.assertEqual(run_guard(cmd_call(command), {"NTG_ACTIVE_ROLE": "bobcat"})["decision"], "deny")

    def test_worker_cannot_delegate_or_modify_work_during_report_recovery(self):
        env = {"NTG_ACTIVE_ROLE": "bobcat"}
        halo = {"toolCall": {"name": "invoke_subagent", "args": {"target_role": "strix-halo"}}}
        self.assertEqual(run_guard(halo, env)["decision"], "deny")
        env["NTG_BOBCAT_ACCESS"] = "read_only"
        for call in [cmd_call("npm test"), file_call("write_file", "Path", "src/x.js")]:
            self.assertEqual(run_guard(call, env)["decision"], "deny")

    def test_allows_ordinary_bulldozer_and_bobcat_commands_and_source_edits(self):
        for role in ("", "bulldozer", "bobcat"):
            env = {"NTG_ACTIVE_ROLE": role} if role else {}
            for command in [
                "SKIP_LIVE_TESTS=1 node --test tests/test_ledger.mjs",
                "git status --short",
                "cat plugin.json",
                "sudo systemctl status example-service",
                "npm test",
                "rm /tmp/foo/hooks/bar.txt",
            ]:
                with self.subTest(role=role, command=command):
                    self.assertEqual(run_guard(cmd_call(command), env=env)["decision"], "allow")

            for tool_name, key in [
                ("write_to_file", "TargetFile"),
                ("replace_file_content", "TargetFile"),
                ("multi_replace_file_content", "TargetFile"),
                ("write_file", "Path"),
                ("edit_file", "Path"),
            ]:
                for allowed_path in (
                    "src/core/example.mjs",
                    "src/hooks/useAuth.ts",
                    "packages/ui/hooks/index.ts",
                    "/tmp/test/plugin.json",
                    "/tmp/foo/hooks/bar.txt",
                ):
                    with self.subTest(role=role, tool=tool_name, path=allowed_path):
                        self.assertEqual(
                            run_guard(file_call(tool_name, key, allowed_path), env=env)["decision"],
                            "allow",
                        )

    def test_protected_paths_blocked_across_file_mutation_tools(self):
        protected_targets = [
            ".ntg/ledger.json",
            "./.ntg/ledger.json",
            "/tmp/repo/.ntg/ledger.json",
            ".ntg/ledger.json.lock",
            ".ntg/lightweight-runs.jsonl",
            "hooks.json",
            "./hooks.json",
            "hooks/shell-safety-guard.py",
            "hooks/zen-shell-guard.py",
            "hooks/telemetry-guard.py",
            "plugin.json",
            "/workspace/plugin.json",
        ]
        tools = [
            ("write_to_file", "TargetFile"),
            ("replace_file_content", "TargetFile"),
            ("multi_replace_file_content", "TargetFile"),
            ("write_file", "Path"),
            ("edit_file", "Path"),
        ]
        for target in protected_targets:
            for tool_name, key in tools:
                with self.subTest(target=target, tool=tool_name):
                    res = run_guard(file_call(tool_name, key, target), env={"NTG_ACTIVE_ROLE": "bulldozer"})
                    self.assertEqual(res["decision"], "deny")

    def test_protected_paths_blocked_across_shell_commands_and_bypasses_with_zero_markers(self):
        # Zero model-controlled bypass markers or shell exceptions work
        shell_mutations = [
            "echo '{}' > .ntg/ledger.json",
            "cat x >> .ntg/lightweight-runs.jsonl",
            "rm -f .ntg/ledger.json.lock",
            "mv evil.json hooks.json",
            "cp evil.json plugin.json",
            "touch hooks/new.py",
            "sed -i 's/allow/deny/' hooks/shell-safety-guard.py",
            "echo '{}' | tee .ntg/ledger.json",
            "bash -c 'echo x > plugin.json'",
            "python3 -c 'open(\".ntg/ledger.json\", \"w\").write(\"{}\")'",
            "node -e 'require(\"fs\").writeFileSync(\"hooks.json\", \"{}\")'",
            "NTG_EXCAVATOR=1 rm .ntg/ledger.json",
            "NTG_LEDGER_INTERNAL=1 echo '{}' > .ntg/ledger.json",
            "git checkout -- hooks.json",
            "python3 -c \"open('plug'+'in.json','w').write('{}')\"",
            "find .ntg -name '*.json' -delete",
            "tar -xf /tmp/evil.tar .ntg/ledger.json",
            "git stash push .ntg/ledger.json",
        ]
        for command in shell_mutations:
            with self.subTest(command=command):
                res = run_guard(cmd_call(command), env={"NTG_ACTIVE_ROLE": "bulldozer"})
                self.assertEqual(res["decision"], "deny")

    def test_review_search_commands_and_pipeline_boundaries(self):
        env = {"NTG_ACTIVE_ROLE": "strix-halo", "PAGER": "", "GIT_PAGER": ""}
        allowed = ["git diff HEAD", "git show HEAD:src/a.js", "git log --oneline -5",
                   "git log -n 5", "git log -n5", "git log --oneline -n 3 | head -2",
                   "git status --short", "git grep foo", "git blame src/a.js",
                   "cat a.txt | head -5", "rg foo src | head", "ls && rg --files; wc -l a.txt"]
        literals = [r"rg 'foo\(' src", "rg '(foo){2}$#' src"]
        denied = ["ls >out", "ls | tee out", "ls | xargs cat", "ls\npwd", "ls\rpwd",
                  "VAR=x ls", "ls | sed -i s/a/b/ a", "ls | sort -o out", "rg --pre tool foo",
                  "ls && python3 x.py", "ls; /bin/cat f", "ls | sh", "cat f | node",
                  "git log -n", "git log -n x", "git log -n-1", "git log -n 1x", "git log -n5 --output=x",
                  "git diff --output=a", "git diff --out a", "git grep -O foo",
                  "git grep --open-files-in-pager foo", "git diff --ext-diff",
                  "git show --textconv", "git -c x=y diff", "git --exec-path=bin diff",
                  'rg "$foo" src', 'rg "`pwd`" src', 'rg "\'$foo\'" src', "find .", "ls || tee x"]
        for command in allowed + literals + denied:
            with self.subTest(command=command):
                expected = command in allowed or (os.name != "nt" and command in literals)
                result = run_guard(cmd_call(command), env)
                self.assertEqual(result["decision"], "allow" if expected else "deny", result)
        for command in literals:
            self.assertEqual(run_guard(cmd_call(command), {"NTG_ACTIVE_ROLE": "zen"})["decision"], "deny")

    def test_git_search_pager_and_config_environment(self):
        base = {"NTG_ACTIVE_ROLE": "piledriver", "PAGER": "", "GIT_PAGER": ""}
        for key in ("PAGER", "GIT_PAGER"):
            for value in ("", "cat", "cat -n", "cat ", "other-program"):
                with self.subTest(key=key, value=value):
                    result = run_guard(cmd_call("git status"), {**base, key: value})
                    self.assertEqual(result["decision"], "allow" if value in ("", "cat") else "deny")
        for key in ("GIT_EXTERNAL_DIFF", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"):
            with self.subTest(key=key):
                result = run_guard(cmd_call("git status"), {**base, key: "cat"})
                self.assertEqual(result["decision"], "deny")

    def test_git_search_refuses_configured_helpers(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, **GIT_ENV}
            subprocess.run(["git", "init", "-q"], cwd=tmp, check=True, env=env)
            call = cmd_call("git diff HEAD")
            call["toolCall"]["args"]["Cwd"] = tmp
            role = {"NTG_ACTIVE_ROLE": "piledriver"}
            self.assertEqual(run_guard(call, role)["decision"], "allow")
            # A machine-wide filter (e.g. Git LFS) must still block inspection.
            config = str(Path(tmp) / "global.gitconfig")
            subprocess.run(["git", "config", "--file", config, "filter.lfs.clean", "not-executed"],
                           check=True, env=env)
            self.assertEqual(run_guard(call, {**role, "GIT_CONFIG_GLOBAL": config})["decision"], "deny")
            for key in ("diff.external", "diff.x.textconv", "diff.x.command", "core.fsmonitor",
                        "core.pager", "pager.diff", "filter.x.clean"):
                with self.subTest(key=key):
                    subprocess.run(["git", "config", key, "not-executed"], cwd=tmp, check=True, env=env)
                    self.assertEqual(run_guard(call, {"NTG_ACTIVE_ROLE": "piledriver"})["decision"], "deny")
                    subprocess.run(["git", "config", "--unset", key], cwd=tmp, check=True, env=env)

    def test_git_lfs_scope_and_commands(self):
        lfs = ('[filter "lfs"]\nclean = git-lfs clean -- %f\nsmudge = git-lfs smudge -- %f\n'
               'process = git-lfs filter-process\nrequired = true\n')
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            config = Path(tmp) / "config"
            system = Path(tmp) / "system"
            env = {"GIT_CONFIG_GLOBAL": str(config), "GIT_CONFIG_SYSTEM": str(system),
                   "GIT_CONFIG_NOSYSTEM": "0"}
            subprocess.run(["git", "init", "-q", str(repo)], check=True, env={**os.environ, **env})
            local = repo / ".git/config"
            original = local.read_text()

            def check(scope, expected):
                for role in ("strix-halo", "piledriver"):
                    for command in ("git log -n 5", "git show HEAD", "git status", "git diff HEAD"):
                        with self.subTest(scope=scope, role=role, command=command):
                            call = cmd_call(command)
                            call["toolCall"]["args"]["Cwd"] = str(repo)
                            result = run_guard(call, {**env, "NTG_ACTIVE_ROLE": role})
                            self.assertEqual(result["decision"], expected, result)

            system.write_text(lfs)
            check("system", "allow")
            system.write_text("")
            config.write_text(lfs)
            check("global", "allow")
            local.write_text(original + lfs)
            check("local", "deny")
            local.write_text(original + '[include]\npath = ../../config\n')
            check("local include of global file", "deny")
            local.write_text(original + '[extensions]\nworktreeConfig = true\n')
            (repo / ".git/config.worktree").write_text(lfs)
            check("worktree", "deny")

    def test_git_lfs_exception_does_not_allow_other_helpers(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "global"
            env = {"GIT_CONFIG_GLOBAL": str(config), "GIT_CONFIG_NOSYSTEM": "1",
                   "NTG_ACTIVE_ROLE": "strix-halo"}
            call = cmd_call("git status")
            call["toolCall"]["args"]["Cwd"] = tmp
            for setting in ('[core]\nfsmonitor = helper', '[diff]\nexternal = helper',
                            '[core]\npager = helper', '[credential]\nhelper = helper',
                            '[credential "https://example.invalid"]\nhelper = helper',
                            '[filter "other"]\nclean = git-lfs clean -- %f',
                            '[filter "lfs"]\nclean = other clean -- %f',
                            '[filter "lfs"]\nsmudge = git-lfs clean -- %f',
                            '[filter "lfs"]\nprocess = git-lfs filter-process extra',
                            '[filter "lfs"]\nrequired = false',
                            '[filter "lfs"]\nclean = other\nclean = git-lfs clean -- %f'):
                with self.subTest(setting=setting):
                    config.write_text('[filter "lfs"]\nprocess = git-lfs filter-process\n' + setting + '\n')
                    self.assertEqual(run_guard(call, env)["decision"], "deny")

    def test_search_only_discovery(self):
        for role in ("bobcat", "strix-halo", "piledriver", "instinct"):
            env = {"NTG_ACTIVE_ROLE": role, "NTG_BOBCAT_ACCESS": "read_only"}
            for command in ("ls -la", "git ls-files | grep -n caller", "rg --files", "rg -n caller src", "head -n 4 README.md"):
                self.assertEqual(run_guard(cmd_call(command), env)["decision"], "allow", (role, command))
            for command in ("node --test tests/x.mjs", "python3 -m unittest tests/test_x.py", "rg --pre helper x", "git branch name", "git diff --output=result", "ls > out", "rg x && touch y", "bash script", "git -c x=y ls-files", "ls *"):
                self.assertEqual(run_guard(cmd_call(command), env)["decision"], "deny", (role, command))
        for access in ("no_shell", "report_only"):
            self.assertEqual(run_guard(cmd_call("ls"), {"NTG_ACTIVE_ROLE":"bobcat", "NTG_BOBCAT_ACCESS":access})["decision"], "deny")

    def test_read_only_roles_blocked_from_file_mutations_and_non_search_shell(self):
        for role in ("strix-halo", "jaguar", "piledriver", "instinct"):
            for tool_name, key in [("write_to_file", "TargetFile"), ("write_file", "Path"), ("edit_file", "Path")]:
                res = run_guard(file_call(tool_name, key, "src/app.mjs"), env={"NTG_ACTIVE_ROLE": role})
                self.assertEqual(res["decision"], "deny", f"{role} must be denied {tool_name}")
            res_cmd = run_guard(cmd_call("ls -la"), env={"NTG_ACTIVE_ROLE": role})
            self.assertEqual(res_cmd["decision"], "deny" if role == "jaguar" else "allow")

        # Zen: denied file-mutation tools and mutating shell commands; allowed read-only verification
        res_zen_file = run_guard(file_call("write_file", "Path", "src/app.mjs"), env={"NTG_ACTIVE_ROLE": "zen"})
        self.assertEqual(res_zen_file["decision"], "deny")
        res_zen_mut = run_guard(cmd_call("rm -rf tmp"), env={"NTG_ACTIVE_ROLE": "zen"})
        self.assertEqual(res_zen_mut["decision"], "deny")
        res_zen_ok = run_guard(cmd_call("git status --short"), env={"NTG_ACTIVE_ROLE": "zen"})
        self.assertEqual(res_zen_ok["decision"], "allow")

    def test_privilege_escalation_upgrades_destructive_and_anti_spoofing(self):
        denied_commands = [
            "echo secret | sudo -S id",
            "sudo --stdin systemctl restart foo",
            "for p in a b; do su root; done",
            "su - root",
            "pkexec cat /etc/shadow",
            "ssh root@localhost id",
            "ssh root@127.0.0.1 whoami",
            "ssh -l root localhost",
            "ssh root@127.0.0.2",
            "doas id",
            "cat ~/.bash_history",
            "grep pass ~/.zsh_history",
            "base64 ~/.bash_history",
            "apt-get full-upgrade -y",
            "pacman -Syu",
            "dnf system-upgrade",
            "zypper dup",
            "rm -rf /",
            "rm -rf .git",
            "git reset --hard",
            "git clean -fd",
            "NTG_ACTIVE_ROLE=bulldozer rm src/a.mjs",
            "export NTG_ACTIVE_ROLE=bobcat",
            "unset NTG_ACTIVE_ROLE",
            "env -u NTG_SUPERVISOR_PID node test.mjs",
            "env -i PATH=/usr/bin:/bin bash -c 'echo hi'",
            "NTG_SUPERVISOR_PID=1 node test.mjs",
            "SKIP_LIVE_TESTS=0 node --test tests/test_ledger.mjs",
            "unset SKIP_LIVE_TESTS",
        ]
        for command in denied_commands:
            with self.subTest(command=command):
                res = run_guard(cmd_call(command), env={"NTG_ACTIVE_ROLE": "bulldozer"})
                self.assertEqual(res["decision"], "deny")

    def test_hooks_json_registers_universal_safety_guard_across_shell_and_file_tools(self):
        config = json.loads((ROOT / "hooks.json").read_text())
        self.assertIn("universal-mutation-safety-boundary", config)
        pre = config["universal-mutation-safety-boundary"]["PreToolUse"]
        matchers = [entry["matcher"] for entry in pre]
        self.assertTrue(any(re.fullmatch(m, "run_command") for m in matchers))
        for file_tool in ("write_to_file", "replace_file_content", "multi_replace_file_content", "write_file", "edit_file"):
            self.assertTrue(any(re.fullmatch(m, file_tool) for m in matchers), f"Missing matcher for {file_tool}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
