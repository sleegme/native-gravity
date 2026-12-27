#!/usr/bin/env python3
"""Read AGY PreToolUse JSON from stdin and emit its allow/deny decision.

Enforces Zen's non-mutating verification boundary (#201 A4):
- Active whenever runner-injected `NTG_ACTIVE_ROLE=zen` is set in the
  environment (across BOTH `run_command` and file-mutation tools), OR when
  `NTG_ZEN_VERIFY` is present in the command line.
- Marked or Zen-role shell commands must fit the small read-only verification
  grammar. File-mutation tools are unconditionally denied for `zen`.
"""

import json
import os
import re
import shlex
import subprocess
import sys
import traceback
from typing import Optional

FILE_MUTATION_TOOLS = frozenset({
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_file",
    "edit_file",
})

READ_COMMANDS = {
    "cat", "head", "tail", "wc", "ls", "pwd", "stat", "readlink", "realpath",
    "cmp", "od", "sha256sum", "sha512sum", "true", "false", "test", "[",
}
GIT_READ_COMMANDS = {
    "status", "diff", "log", "show", "ls-files", "ls-tree", "rev-parse",
    "rev-list", "show-ref", "cat-file", "describe", "branch",
}
SEPARATORS = {";", "|", "&&", "||"}
TEST_FILE = re.compile(
    r"(?:[A-Za-z0-9_.-]+/)*tests?/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+\.(?:mjs|js|ts|mts)"
)
TEST_PY_FILE = re.compile(
    r"(?:[A-Za-z0-9_.-]+/)*tests?/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+\.py"
)
SUITE_GLOB = re.compile(r"tests?/\*\.(?:mjs|js|ts|mts)")


def is_named_test_file(path):
    """Named test-directory file only: glob metacharacters cannot stand in for it."""
    if not TEST_FILE.fullmatch(path):
        return False
    return ".." not in path


def is_named_py_test_file(path):
    """Named Python test file under tests/ or test/ only."""
    if not TEST_PY_FILE.fullmatch(path):
        return False
    return ".." not in path


def reads_only_test_files(args):
    """`node --test <path>...` is read-only only over named test files."""
    if len(args) < 2 or args[0] != "--test":
        return False
    return all(is_named_test_file(arg) or SUITE_GLOB.fullmatch(arg) for arg in args[1:])


def reads_only_py_unittest(args):
    """`python3 -m unittest` over named repository test files only."""
    if len(args) < 3 or args[0] != "-m" or args[1] != "unittest":
        return False
    rest = [arg for arg in args[2:] if arg not in {"-v", "--verbose"}]
    if not rest:
        return False
    return all(is_named_py_test_file(arg) for arg in rest)


SEARCH_OPTIONS = {
    "pwd": set(), "ls": {"-a", "-l", "-la", "-al", "-1", "-R"},
    "cat": {"-n"}, "head": set(), "tail": set(), "wc": {"-l", "-c", "-w"},
    "stat": set(), "readlink": {"-f"}, "realpath": set(),
    "grep": {"-n", "-r", "-rn", "-nr", "-i", "-F", "-l", "-w", "-E", "-H"},
    "rg": {"-n", "-i", "-F", "-l", "-w", "--files", "--hidden", "--no-config", "--line-number"},
}
SEARCH_GIT = {
    "ls-files": {"-o", "--others", "--exclude-standard", "--cached", "--modified"},
    "rev-parse": {"--show-toplevel", "--abbrev-ref", "--verify", "--short"},
    "ls-tree": {"-r", "--name-only"},
    "diff": {"--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--cached",
             "--staged", "--check", "--no-ext-diff", "--no-textconv", "--no-color", "-p"},
    "show": {"--stat", "--name-only", "--oneline", "--no-ext-diff", "--no-textconv", "--no-color", "-p"},
    "log": {"--stat", "--oneline", "--graph", "--decorate", "--all", "--name-only", "--no-color",
            "--no-ext-diff", "--no-textconv", "-p"},
    "status": {"--short", "--branch", "--porcelain", "--untracked-files", "-s", "-b", "-sb"},
    "grep": {"-n", "-F", "-l", "-i", "-w", "-E", "--cached", "--line-number"},
    "blame": {"-s", "-w", "--porcelain", "--line-porcelain", "--no-textconv"},
}
SEARCH_HINT = "use ls or rg --files to list, cat/head/tail/wc to read, grep/rg or guarded Git review commands; no tests or writes"


LFS_CONFIG = {
    b"filter.lfs.clean": b"git-lfs clean -- %f",
    b"filter.lfs.smudge": b"git-lfs smudge -- %f",
    b"filter.lfs.process": b"git-lfs filter-process",
    b"filter.lfs.required": b"true",
}


def git_helpers_disabled(cwd):
    if any(os.environ.get(k, "") not in ("", "cat") for k in ("PAGER", "GIT_PAGER")):
        return False
    if any(os.environ.get(k) for k in ("GIT_EXTERNAL_DIFF", "GIT_CONFIG",
                                      "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT")):
        return False
    def config(*args):
        return subprocess.run(["git", "--no-pager", "config", "--includes", "--null", *args],
                              cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              timeout=2, check=True).stdout

    try:
        # Never request unrelated values (credentials, headers, etc.).
        filters = []
        for key in config("--name-only", "--list").split(b"\0"):
            if key in LFS_CONFIG:
                filters.append(key)
            elif re.fullmatch(
                rb"core\.(pager|fsmonitor|hookspath)|pager\..*|diff\.(external|.*\.(command|textconv))|"
                rb"credential\.(.*\.)?helper|filter\..*|log\.showsignature|gpg\..*|"
                rb"remote\..*\.promisor|extensions\.partialclone", key.lower(), re.DOTALL
            ):
                return False
        if not filters:
            return True
        # Git reports scope NUL key LF value NUL for each definition, including
        # duplicates. Includes inherit their caller's scope, not the file path.
        fields = config("--show-scope", "--get-regexp", r"^filter\.lfs\.").split(b"\0")
        if len(fields) != 2 * len(filters) + 1 or fields[-1]:
            return False
        for key, scope, entry in zip(filters, fields[::2], fields[1::2]):
            if scope not in (b"system", b"global") or entry != key + b"\n" + LFS_CONFIG[key]:
                return False
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def read_only_command(words, search_only=False):
    """Recognize a simple command without granting general program execution."""
    if search_only:
        if not words:
            return False
        command, *args = words
        options = SEARCH_OPTIONS.get(command)
        if command == "rg" and os.environ.get("RIPGREP_CONFIG_PATH") and "--no-config" not in args[:1]:
            return False
        if command == "git" and args:
            action = args.pop(0)
            options = SEARCH_GIT.get(action)
            if action == "log":
                for index, arg in enumerate(args):
                    if arg == "-n" and (index + 1 == len(args) or not re.fullmatch(r"[0-9]+", args[index + 1])):
                        return False
                args = [arg for arg in args if arg != "-n" and not re.fullmatch(r"-n?[0-9]+", arg)]
        if options is None:
            return False
        if command in {"head", "tail"} and args and re.fullmatch(r"-[0-9]+", args[0]):
            args = args[1:]
        if command in {"head", "tail"} and args[:1] == ["-n"]:
            if len(args) < 2 or not args[1].isdecimal():
                return False
            args = args[2:]
        # No arbitrary option prefixes, expansions, program paths or wrappers.
        return all(arg == "--" or arg in options or not arg.startswith("-") for arg in args)
    if words and words[0] == "env":
        words = words[1:]
    while words and words[0] in {"NTG_ZEN_VERIFY=1", "SKIP_LIVE_TESTS=1"}:
        words = words[1:]
    if not words:
        return False
    command, *args = words
    if command in READ_COMMANDS:
        return True
    if command in {"grep", "rg"}:
        return not any(arg.startswith(("--pre", "--hostname-bin")) for arg in args)
    if command == "git":
        if args and args[0] == "--no-optional-locks":
            args = args[1:]
        if not args or args[0] not in GIT_READ_COMMANDS:
            return False
        if args[0] == "branch":
            safe_long_options = {"--list", "--show-current", "--sort"}
            return all(
                (arg.split("=", 1)[0] in safe_long_options if arg.startswith("--")
                 else arg in {"-v", "-vv", "-a", "-r"} if arg.startswith("-")
                 else "--list" in args[1:] or args[index - 1] == "--sort")
                for index, arg in enumerate(args[1:], start=1)
            )
        safe_long_options = {
            "--short", "--branch", "--porcelain", "--untracked-files", "--ignored",
            "--stat", "--name-only", "--name-status", "--numstat", "--shortstat",
            "--check", "--cached", "--staged", "--no-ext-diff", "--no-textconv",
            "--exit-code", "--quiet", "--relative", "--binary", "--oneline",
            "--graph", "--decorate", "--no-decorate", "--all", "--pretty",
            "--format", "--abbrev-ref", "--verify", "--show-toplevel", "--",
        }
        if args[0] == "ls-files":
            safe_long_options.update({"--others", "--exclude-standard"})
        return all(
            (arg.split("=", 1)[0] in safe_long_options if arg.startswith("--")
             else not arg.startswith("-o") or (args[0] == "ls-files" and arg == "-o"))
            for arg in args[1:]
        )
    if command == "bunx":
        return (
            len(args) >= 3
            and args[:2] == ["vitest", "run"]
            and all(is_named_test_file(arg) for arg in args[2:])
        )
    if command in {"node", "python3", "python"}:
        if args in (["--version"], ["-V"]):
            return True
        if command == "node" and len(args) == 2 and args[0] == "--check" and not args[1].startswith("-"):
            return True
        if command == "node":
            return reads_only_test_files(args)
        return reads_only_py_unittest(args)
    return False


def inspect_command(command, env: Optional[dict[str, str]] = None, *, search_only=False, cwd=None):
    active_env = env if env is not None else os.environ
    active_role = str(active_env.get("NTG_ACTIVE_ROLE", "")).strip().lower()
    zen_env_scoped = active_role == "zen"
    has_marker = "NTG_ZEN_VERIFY" in command

    if not search_only and not zen_env_scoped and not has_marker:
        return {"decision": "allow", "reason": "Outside the Zen boundary"}

    denied = {"decision": "deny", "reason": SEARCH_HINT if search_only else "Zen permits only read-only verification commands"}
    surface = command
    if search_only:
        if has_marker or re.search(r"[\r\n\x00]", command):
            return denied
        # Strip only complete POSIX single-quoted spans outside double quotes.
        # Never strip escapes in double quotes or assume cmd.exe treats ' literally.
        if os.name != "nt":
            quoted = re.compile("'[^']*'|\"[^\"]*\"")
            if any(re.search(r"[;&|]", m[0]) for m in quoted.finditer(command)):
                return denied
            surface = quoted.sub(lambda m: "''" if m[0][0] == "'" else m[0], command)
        if re.search(r"[*?\[\]~!%^]", surface) or (os.name == "nt" and "'" in command):
            return denied
    if any(char in surface for char in "<>$`\\(){}#"):
        return denied
    try:
        lexer = shlex.shlex(command.replace("\n", ";"), posix=True,
                            punctuation_chars=";&|")
        lexer.whitespace_split = True
        words = list(lexer)
    except ValueError:
        return denied

    if not words:
        return denied
    if search_only and "git" in words and not git_helpers_disabled(cwd):
        return {"decision": "deny", "reason": "Git helper configuration unsafe or unavailable; use ls or rg --files and grep"}
    # Reject attempts to disable NTG_ZEN_VERIFY or override NTG_ACTIVE_ROLE
    if re.search(r"(?:^|\s)(?:NTG_ACTIVE_ROLE|NTG_SUPERVISOR_PID)\s*=", command):
        return denied
    if not search_only and not zen_env_scoped and not re.match(r"^(?:env\s+)?NTG_ZEN_VERIFY=1(?:\s|$)", command.strip()):
        return denied
    if has_marker and not re.match(r"^(?:env\s+)?NTG_ZEN_VERIFY=1(?:\s|$)", command.strip()):
        return denied

    simple = []
    for word in words:
        if word in SEPARATORS:
            if not read_only_command(simple, search_only):
                return denied
            simple = []
        elif word and all(char in ";&|" for char in word):
            return denied
        else:
            simple.append(word)
    if not read_only_command(simple, search_only):
        return denied
    return {"decision": "allow", "reason": "Read-only Zen verification command"}


def evaluate(payload, env: Optional[dict[str, str]] = None):
    active_env = env if env is not None else os.environ
    active_role = str(active_env.get("NTG_ACTIVE_ROLE", "")).strip().lower()
    zen_env_scoped = active_role == "zen"

    if not isinstance(payload, dict) or not isinstance(payload.get("toolCall"), dict):
        return {"decision": "deny", "reason": "Expected AGY toolCall object"}
    call = payload["toolCall"]
    tool_name = call.get("name")

    if tool_name in FILE_MUTATION_TOOLS:
        if zen_env_scoped:
            return {"decision": "deny", "reason": f"zen cannot use {tool_name}: read-only role."}
        return {"decision": "allow", "reason": "Not inside Zen file-mutation boundary"}

    if tool_name != "run_command":
        return {"decision": "allow", "reason": "Not a shell or file-mutation tool"}
    args = call.get("args")
    if not isinstance(args, dict) or not isinstance(args.get("CommandLine"), str):
        return {"decision": "deny", "reason": f"{active_role or 'owner'} cannot use run_command: missing command."}
    result = inspect_command(args["CommandLine"], env=active_env)
    if result["decision"] == "deny":
        result["reason"] = f"{active_role or 'owner'} cannot use run_command outside read-only Zen verification."
    return result


def main():
    try:
        result = evaluate(json.load(sys.stdin))
    except json.JSONDecodeError as error:
        result = {"decision": "deny", "reason": "Malformed hook input: " + str(error)}
    except Exception as error:
        traceback.print_exc()
        result = {"decision": "deny", "reason": f"Permission check failed: {type(error).__name__}"}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
