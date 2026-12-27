#!/usr/bin/env python3
"""Universal NTG 2.0 Tool and Mutation Safety Guard (AGY PreToolUse hook).

Runner roles receive only explicitly listed tools. Unscoped owner conversations
retain their tools, subject to the original shell and file checks below.

Enforces safety boundaries unconditionally across BOTH `run_command` AND
file-mutation tools (`write_to_file`, `replace_file_content`,
`multi_replace_file_content`, `write_file`, `edit_file`) with zero
model-controlled bypass markers or shell exceptions:

1. Protected-path mutation invariant: unconditionally deny direct writes,
   edits, replacements, truncations, moves, or deletes targeting
   `.ntg/ledger.json`, `.ntg/ledger.json.lock`, `.ntg/lightweight-runs.jsonl`,
   `hooks.json`, `hooks/*.py`, or `plugin.json`. Only internal host-process
   APIs (LedgerKernel, LightweightLog, v1-compat) mutate protected paths.
2. Role-mutation authority invariant: deny file-mutation tools and mutating
   shell commands when runner-injected `NTG_ACTIVE_ROLE` is a non-mutating /
   READ_ONLY role (`zen`, `strix-halo`, `jaguar`, `piledriver`, `instinct`).
3. Privilege-escalation & credential-bypass prevention: deny stdin/piped
   password injection (`sudo -S`), password-guessing loops, `su`, `pkexec`,
   localhost root SSH, and shell-history credential mining.
4. Unauthorized persistent/destructive effect prevention: deny exploratory
   full-system upgrades and destructive host/repo mutations.
5. Environment & marker anti-spoofing: deny commands attempting to unset or
   override `NTG_ACTIVE_ROLE`, `NTG_SUPERVISOR_PID`, or `SKIP_LIVE_TESTS`.
"""

import json
import hashlib
import os
import posixpath
import re
import sys
import traceback
import tempfile
from pathlib import Path
from shlex import shlex
from typing import Any, Optional

FILE_MUTATION_TOOLS = frozenset({
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_file",
    "edit_file",
})

READ_TOOLS = frozenset({
    "read_file", "view_file", "list_dir", "find_by_name", "grep_search",
    "read_board", "update_steps", "finish",
})
EDIT_TOOLS = READ_TOOLS | FILE_MUTATION_TOOLS
SEARCH_TOOLS = READ_TOOLS | {"run_command"}
BOBCAT_TOOLS = {
    "read_only": SEARCH_TOOLS,
    "read_only_no_shell": READ_TOOLS,
    "report_only": READ_TOOLS,
    "no_shell": EDIT_TOOLS,
    "full": EDIT_TOOLS | {"run_command"},
}
# Shared names are checked against getAllowedStudioTools in test_tool_allowlist.
ROLE_TOOLS = {
    "steamroller": READ_TOOLS | {"invoke_subagent"},
    "piledriver": SEARCH_TOOLS,
    "instinct": SEARCH_TOOLS,
    "jaguar": READ_TOOLS,
    "puma": EDIT_TOOLS,
    "strix-halo": SEARCH_TOOLS,
    "strix_halo": SEARCH_TOOLS,
    "zen": READ_TOOLS | {"run_command"},
    "navi": READ_TOOLS | {"call_mcp_tool"},
    # Legacy coordinator: collect and message its existing subagents.
    "bulldozer": EDIT_TOOLS | {"run_command", "invoke_subagent", "manage_subagents", "send_message"},
}

SEPARATORS = {";", "&", "&&", "|", "||"}
WRAPPERS = {"command", "nohup", "exec", "do", "time"}
SHELLS = {"bash", "dash", "fish", "ksh", "sh", "zsh"}
HISTORY_TOOLS = {"awk", "cat", "grep", "head", "less", "more", "rg", "sed", "tail"}
HISTORY_NAMES = (".bash_history", ".zsh_history")
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]", "[::1"}
LOOPBACK_IP_RE = re.compile(r"^127\.\d+\.\d+\.\d+$")

PROTECTED_EXACT_NAMES = frozenset({"hooks.json", "plugin.json"})
PROTECTED_NTG_FILES = frozenset({
    ".ntg/ledger.json",
    ".ntg/ledger.json.lock",
    ".ntg/lightweight-runs.jsonl",
})
PROTECTED_BASENAMES = frozenset({
    "ledger.json",
    "ledger.json.lock",
    "lightweight-runs.jsonl",
    "hooks.json",
    "plugin.json",
})
NON_PROTECTED_PARENTS = frozenset({"tmp", "test", "tests", "fixtures"})
HOOKS_EXCLUDED_PARENTS = frozenset({
    "src", "packages", "node_modules", ".git", "tmp", "test", "tests", "fixtures",
})
PROTECTED_REGEX = re.compile(
    r"(?:^|[\s'\"=/\\:(,])((?:\./|/|\\|[A-Za-z0-9_.\-]+[/\\])*(?:"
    r"\.ntg(?:/[A-Za-z0-9_.\-*/]*)?"
    r"|hooks\.json"
    r"|plugin\.json"
    r"|hooks/[A-Za-z0-9_.\-*]*\.py"
    r"|hooks/?"
    r"))(?=$|[\s'\",:;)])"
)

MUTATING_SHELL_COMMANDS = frozenset({
    "rm", "rmdir", "unlink", "mv", "cp", "dd", "truncate", "touch",
    "chmod", "chown", "chgrp", "ln", "install", "tee", "patch",
    "tar", "rsync", "unzip",
})
INLINE_EXEC_COMMANDS = frozenset({"python", "python3", "node", "perl", "ruby", "eval"})
INLINE_MUTATION_HINT = re.compile(
    r"(?:open\s*\([^)]*['\"](?:w|a|x|r\+)|writeFileSync|appendFileSync|unlinkSync|rmSync|renameSync|chmodSync|os\.remove|os\.unlink|os\.rename|shutil\.|Path\([^)]*\)\.(?:write_text|write_bytes|unlink|rename)|>)"
)

ASSIGNMENT = re.compile(r"([A-Za-z_][0-9A-Za-z_]*)=(.*)")
SUDO_VALUE_LETTERS = set("uUghpCDRrtT")
SUDO_VALUE_LONG = {
    "--user", "--other-user", "--group", "--host", "--prompt", "--close-from",
    "--chdir", "--chroot", "--role", "--type", "--command-timeout",
}
ENV_VALUE_OPTIONS = {"-u", "--unset", "-C", "--chdir"}

APT_UPGRADES = frozenset({"dist-upgrade", "full-upgrade", "upgrade"})
UPGRADE_ACTIONS = {
    "apt": APT_UPGRADES,
    "apt-get": APT_UPGRADES,
    "dnf": frozenset({"system-upgrade", "update", "upgrade"}),
    "yum": frozenset({"update", "upgrade"}),
    "zypper": frozenset({"dist-upgrade", "dup", "up", "update"}),
}
PACMAN_FAMILY = {"pacman", "yay", "paru"}

PROTECTED_ENV_VARS = frozenset({"NTG_ACTIVE_ROLE", "NTG_SUPERVISOR_PID", "NTG_BOBCAT_ACCESS"})
PRIVILEGE_REASON = "privilege or credential access"
UPGRADE_REASON = "full-system upgrade"
DESTRUCTIVE_REASON = "destructive operation"
PROTECTED_PATH_REASON = "protected path"
SPOOF_REASON = "protected environment override"


def program(word: str) -> str:
    return word.split("/")[-1]


def normalize_rel_path(raw_path: str) -> str:
    cleaned = raw_path.strip().replace("\\", "/")
    if cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return posixpath.normpath(cleaned)


def _is_temp_or_test_parent(parent_parts: list[str]) -> bool:
    if any(p in NON_PROTECTED_PARENTS for p in parent_parts):
        return True
    if "tmp" in parent_parts and any(p.startswith("ntg-") for p in parent_parts):
        return True
    return False


def is_protected_path(raw_path: str) -> bool:
    if not isinstance(raw_path, str) or not raw_path.strip():
        return False
    norm = normalize_rel_path(raw_path)
    parts = [p for p in norm.split("/") if p and p != "."]
    if not parts:
        return False

    # Exact repository-relative protected files or suffix matches
    for suffix in PROTECTED_NTG_FILES:
        if norm == suffix or norm.endswith("/" + suffix):
            return True
    if norm == ".ntg" or norm.endswith("/.ntg") or parts[-1] == ".ntg":
        return True
    if parts[-1] in {"ledger.json", "ledger.json.lock", "lightweight-runs.jsonl"} and (
        len(parts) == 1 or parts[-2] == ".ntg"
    ):
        return True
    if norm in PROTECTED_EXACT_NAMES or parts[-1] in PROTECTED_EXACT_NAMES:
        if not _is_temp_or_test_parent(parts[:-1]):
            return True
    # Narrow `hooks` protection to root `hooks` dir and `hooks/*.py`
    if norm == "hooks":
        return True
    if parts[-1] == "hooks" and not any(p in HOOKS_EXCLUDED_PARENTS for p in parts[:-1]):
        return True
    if len(parts) >= 2 and parts[-2] == "hooks" and parts[-1].endswith(".py"):
        if not any(p in HOOKS_EXCLUDED_PARENTS for p in parts[:-2]):
            return True
    return False


def extract_paths_from_args(value: Any) -> list[str]:
    paths: list[str] = []
    if isinstance(value, dict):
        for k, v in value.items():
            kl = str(k).lower()
            if isinstance(v, str) and kl in {
                "targetfile", "target_file", "path", "file_path",
                "filepath", "destination", "dest", "target", "file",
            }:
                paths.append(v)
            elif isinstance(v, (dict, list)):
                paths.extend(extract_paths_from_args(v))
    elif isinstance(value, list):
        for item in value:
            if isinstance(item, str):
                paths.append(item)
            elif isinstance(item, (dict, list)):
                paths.extend(extract_paths_from_args(item))
    return paths


def check_env_spoofing(command: str, words: list[str]) -> Optional[str]:
    # Inspect raw assignment / export / unset / env -u attempts
    for m in re.finditer(r"(?:^|[;&|\s])(?:export\s+|env\s+)?([A-Za-z_][0-9A-Za-z_]*)\s*=\s*([^\s;&|]*)", command):
        var, val = m.group(1), m.group(2).strip("'\"")
        if var in PROTECTED_ENV_VARS:
            return SPOOF_REASON
        if var == "SKIP_LIVE_TESTS" and val != "1":
            return SPOOF_REASON
    for m in re.finditer(r"\bunset\s+([^\n;&|]+)", command):
        targets = m.group(1).split()
        if any(t in PROTECTED_ENV_VARS or t == "SKIP_LIVE_TESTS" for t in targets):
            return SPOOF_REASON
    for i, w in enumerate(words):
        if program(w) == "env":
            j = i + 1
            while j < len(words):
                opt = words[j]
                if opt == "--":
                    break
                if opt in {"-i", "-", "--ignore-environment"} or (
                    opt.startswith("-") and not opt.startswith("--") and "i" in opt[1:]
                ):
                    return SPOOF_REASON
                if opt in {"-u", "--unset"} and j + 1 < len(words):
                    if words[j + 1] in PROTECTED_ENV_VARS or words[j + 1] == "SKIP_LIVE_TESTS":
                        return SPOOF_REASON
                    j += 2
                    continue
                if opt in {"-C", "--chdir"} and j + 1 < len(words):
                    j += 2
                    continue
                if opt.startswith("--unset="):
                    target = opt.split("=", 1)[1]
                    if target in PROTECTED_ENV_VARS or target == "SKIP_LIVE_TESTS":
                        return SPOOF_REASON
                if opt.startswith("-u") and len(opt) > 2:
                    target = opt[2:]
                    if target in PROTECTED_ENV_VARS or target == "SKIP_LIVE_TESTS":
                        return SPOOF_REASON
                if not opt.startswith("-") and not ASSIGNMENT.match(opt):
                    break
                j += 1
    return None


def drop_assignments(words: list[str]) -> list[str]:
    while words and ASSIGNMENT.match(words[0]):
        words = words[1:]
    return words


def skip_env_options(words: list[str]) -> list[str]:
    while words:
        option = words[0]
        if option == "--":
            return words[1:]
        if option in ENV_VALUE_OPTIONS:
            words = words[2:]
        elif option.startswith("-") or ASSIGNMENT.match(option):
            words = words[1:]
        else:
            break
    return words


def peel(words: list[str]) -> list[str]:
    words = drop_assignments(words)
    while words:
        name = program(words[0])
        if name in WRAPPERS:
            words = drop_assignments(words[1:])
        elif name == "env":
            words = drop_assignments(skip_env_options(words[1:]))
        else:
            break
    return words


def split_sudo(args: list[str]) -> tuple[bool, list[str]]:
    stdin_password = False
    index = 0
    while index < len(args):
        word = args[index]
        if word == "--":
            return stdin_password, args[index + 1:]
        if word == "-" or not word.startswith("-"):
            break
        index += 1
        if word.startswith("--"):
            name = word.split("=", 1)[0]
            if name == "--stdin":
                stdin_password = True
            if name in SUDO_VALUE_LONG and "=" not in word:
                index += 1
            continue
        cluster = word[1:]
        if "S" in cluster:
            stdin_password = True
        for position, letter in enumerate(cluster):
            if letter in SUDO_VALUE_LETTERS:
                if position == len(cluster) - 1:
                    index += 1
                break
    return stdin_password, args[index:]


def _is_local_host(host: str) -> bool:
    h = host.strip().lower()
    return h in LOCAL_HOSTS or bool(LOOPBACK_IP_RE.match(h))


def is_root_local_ssh(args: list[str]) -> bool:
    has_root_user_flag = False
    hosts: list[str] = []
    ssh_value_flags = set("bcDEeFIiJLlmOopQRSWw")
    i = 0
    while i < len(args):
        arg = args[i]
        lower = arg.lower()
        if arg == "-l" and i + 1 < len(args):
            if args[i + 1].strip().lower() == "root":
                has_root_user_flag = True
            i += 2
            continue
        if lower.startswith("-l") and len(arg) > 2:
            if lower[2:] == "root":
                has_root_user_flag = True
            i += 1
            continue
        if arg == "-o" and i + 1 < len(args):
            if args[i + 1].strip().lower().replace(" ", "") == "user=root":
                has_root_user_flag = True
            i += 2
            continue
        if lower.startswith("-o") and len(arg) > 2:
            if lower[2:].lstrip("=").strip().replace(" ", "") == "user=root":
                has_root_user_flag = True
            i += 1
            continue
        if arg.startswith("-") and len(arg) == 2 and arg[1] in ssh_value_flags and i + 1 < len(args):
            i += 2
            continue
        if arg.startswith("-"):
            i += 1
            continue
        user, at, host = lower.partition("@")
        if at:
            if user == "root" and _is_local_host(host):
                return True
        else:
            hosts.append(lower)
        i += 1
    return has_root_user_flag and any(_is_local_host(h) for h in hosts)


def reads_history(name: str, args: list[str]) -> bool:
    if name not in HISTORY_TOOLS:
        return False
    return any(file in word for word in args for file in HISTORY_NAMES)


def is_full_upgrade(name: str, args: list[str]) -> bool:
    name = name.lower()
    flags = [word.lower() for word in args]
    if name in PACMAN_FAMILY:
        letters = {
            letter for word in flags if word[:1] == "-" and word[:2] != "--"
            for letter in word[1:]
        }
        return "--sysupgrade" in flags or {"s", "u"} <= letters
    actions = UPGRADE_ACTIONS.get(name, frozenset())
    return any(word in actions for word in flags)


def inline_programs(args: list[str]) -> list[str]:
    scripts = [
        args[index + 1] for index, word in enumerate(args[:-1]) if word == "-c"
    ]
    wants_program = False
    index = 0
    while index < len(args):
        word = args[index]
        if word in {"--", "-"}:
            index += 1
            break
        if word.startswith("--"):
            index += 2 if word in {"--rcfile", "--init-file"} else 1
            continue
        if len(word) < 2 or word[0] not in {"-", "+"}:
            break
        letters = word[1:]
        if word[0] == "-" and "c" in letters:
            wants_program = True
        index += 1 + letters.count("o") + letters.count("O")
    if wants_program and index < len(args) and args[index] not in scripts:
        scripts.append(args[index])
    return scripts


def loop_guesses_password(body: str) -> bool:
    text = body.lower()
    for found in re.finditer(r"\bfor\b", text):
        header, semicolon, rest = text[found.end():].partition(";")
        if not semicolon or not re.search(r"\bin\b", header):
            continue
        opener = re.match(r"\s*do\b", rest)
        if not opener:
            continue
        loop_body = rest[opener.end():].split(";", 1)[0]
        if re.search(r"\bsu\b", loop_body):
            return True
        sudo = re.search(r"sudo\b", loop_body)
        if sudo and "-s" in loop_body[sudo.end():]:
            return True
    return False


def words_touch_protected_path(args: list[str]) -> bool:
    for arg in args:
        if is_protected_path(arg):
            return True
        for match in PROTECTED_REGEX.finditer(arg):
            if is_protected_path(match.group(1)):
                return True
    return False


def is_destructive_command(name: str, args: list[str]) -> bool:
    if name == "rm":
        flags = "".join(a for a in args if a.startswith("-"))
        recursive = "r" in flags or "R" in flags or "--recursive" in args
        for arg in args:
            if arg.startswith("-"):
                continue
            norm = normalize_rel_path(arg)
            if recursive and norm in {"/", "/*", "~", "~/", ".", "..", ".git", ".ntg"}:
                return True
            if norm == ".git" or norm.startswith(".git/"):
                return True
    if name == "git" and args:
        sub = args[0]
        if sub == "reset" and "--hard" in args:
            return True
        if sub == "clean" and any(a.startswith("-") and ("f" in a or "d" in a) for a in args[1:]):
            return True
        if sub == "push" and any(a in {"-f", "--force"} or a.startswith("--force-with-lease") for a in args[1:]):
            return True
    return False


def check_redirect_to_protected_path(text: str) -> bool:
    for match in re.finditer(r"(?:>>?|>\||2>>?)\s*([^\s;&|]+)", text):
        target = match.group(1).strip("'\"")
        if is_protected_path(target):
            return True
        for sub in PROTECTED_REGEX.finditer(target):
            if is_protected_path(sub.group(1)):
                return True
    return False


def command_mutates_protected_path(name: str, args: list[str]) -> bool:
    if name in MUTATING_SHELL_COMMANDS and words_touch_protected_path(args):
        return True
    if name == "find" and words_touch_protected_path(args) and any(
        a in {"-delete", "-exec", "-execdir"} for a in args
    ):
        return True
    if name in {"sed", "perl"}:
        in_place = any(a == "-i" or a.startswith("-i") or a == "--in-place" or a.startswith("--in-place=") for a in args)
        if in_place and words_touch_protected_path(args):
            return True
    if name == "git" and args:
        sub = args[0]
        if (
            sub in {
                "checkout", "restore", "reset", "clean", "rm", "mv",
                "commit", "apply", "stash", "merge", "rebase", "cherry-pick",
            }
            and words_touch_protected_path(args[1:])
        ):
            return True
    if name in INLINE_EXEC_COMMANDS:
        joined = " ".join(args)
        is_inline_code = (
            name == "eval"
            or any(a in {"-c", "-e"} for a in args)
            or name in {"python", "python3"} and any(a.startswith("-c") for a in args)
        )
        dequoted = re.sub(r"['\"\s+]", "", joined)
        touches_obfuscated = any(
            target in dequoted
            for target in ("ledger.json", "lightweight-runs.jsonl", "hooks.json", "plugin.json")
        )
        if is_inline_code and INLINE_MUTATION_HINT.search(joined) and (
            words_touch_protected_path(args) or touches_obfuscated
        ):
            return True
    return False


def violation_in_command(words: list[str], depth: int) -> Optional[str]:
    if depth > 6:
        return PRIVILEGE_REASON
    words = peel(words)
    if not words:
        return None
    name, args = program(words[0]), words[1:]

    if name == "sudo":
        stdin_password, target = split_sudo(args)
        if stdin_password:
            return PRIVILEGE_REASON
        return violation_in_command(target, depth + 1)

    if name in {"su", "pkexec", "doas"}:
        return PRIVILEGE_REASON

    if name == "ssh" and is_root_local_ssh(args):
        return PRIVILEGE_REASON

    if reads_history(name, args):
        return PRIVILEGE_REASON

    if is_full_upgrade(name, args):
        return UPGRADE_REASON

    if is_destructive_command(name, args):
        return DESTRUCTIVE_REASON

    if command_mutates_protected_path(name, args):
        return PROTECTED_PATH_REASON

    if name in SHELLS:
        for script in inline_programs(args):
            reason = violation_in_body(script, depth + 1)
            if reason is not None:
                return reason

    if name == "eval":
        return violation_in_body(" ".join(args), depth + 1)

    return None


def violation_in_body(text: str, depth: int = 0) -> Optional[str]:
    if loop_guesses_password(text):
        return PRIVILEGE_REASON
    if any(h in text for h in HISTORY_NAMES):
        return PRIVILEGE_REASON
    if check_redirect_to_protected_path(text):
        return PROTECTED_PATH_REASON
    scanner = shlex(text, posix=True, punctuation_chars=";&|")
    scanner.whitespace_split = True
    scanner.commenters = ""
    try:
        tokens = list(scanner)
    except ValueError:
        return "unparseable command"

    spoof = check_env_spoofing(text, tokens)
    if spoof is not None:
        return spoof

    command: list[str] = []
    for token in tokens + [";"]:
        if token in SEPARATORS:
            reason = violation_in_command(command, depth)
            if reason is not None:
                return reason
            command = []
        else:
            command.append(token)
    return None


def check_readonly_shell(command: str, search_only: bool, cwd=None) -> Optional[str]:
    """Reuse Zen's parser, but reserve test execution for Zen."""
    try:
        import importlib.util
        zen_path = posixpath.join(posixpath.dirname(__file__.replace("\\", "/")), "zen-shell-guard.py")
        spec = importlib.util.spec_from_file_location("zen_shell_guard", zen_path)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            verdict = mod.inspect_command(command, {"NTG_ACTIVE_ROLE": "zen"}, search_only=search_only, cwd=cwd)
            if verdict.get("decision") != "allow":
                return verdict.get("reason") or "Zen permits only read-only verification commands"
            return None
    except Exception as err:
        return f"Zen verification boundary check failed: {err}"
    return "Zen verification boundary unavailable"


def registered_role(payload, env):
    child = payload.get("conversationId")
    root = payload.get("rootConversationId")
    if child == root or not all(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value)
                                for value in (child, root)):
        return None
    transcript = payload.get("transcriptPath")
    artifact = payload.get("artifactDirectoryPath")
    if transcript:
        path = Path(transcript)
        if (path.name not in ("transcript.jsonl", "transcript_full.jsonl") or
                path.parts[-4:-1] != (child, ".system_generated", "logs")):
            return None
        brains = [path.parents[3]]
    elif artifact:
        brains = [Path(artifact).parent] if Path(artifact).name == child else []
    else:
        home = Path(env.get("HOME") or Path.home()) / ".gemini"
        brains = [home / app / "brain" for app in ("antigravity-cli", "antigravity", "antigravity-ide")]
    for brain in brains:
        file = brain / root / ".system_generated" / "subagents" / (child + ".json")
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict) or data.get("conversationId") != child:
            return None
        descriptor = data.get("subagentDescriptor")
        name = descriptor.get("typeName") if isinstance(descriptor, dict) else None
        if not isinstance(name, str):
            return None
        name = name.removeprefix("native-gravity:")
        return name if name in ROLE_TOOLS or name == "bobcat" else None
    return None


def evaluate(payload: object, env: Optional[dict[str, str]] = None) -> dict[str, str]:
    active_env = env if env is not None else os.environ
    active_role = str(active_env.get("NTG_ACTIVE_ROLE", "")).strip().lower()

    if not isinstance(payload, dict) or not isinstance(payload.get("toolCall"), dict):
        return {"decision": "deny", "reason": "Malformed hook input: Expected AGY toolCall object"}

    call = payload["toolCall"]
    tool_name = call.get("name")
    args = call.get("args")
    registered = None if active_role else registered_role(payload, active_env)
    active_role = active_role or registered

    def deny(reason: str) -> dict[str, str]:
        return {"decision": "deny", "reason": f"{active_role or 'owner'} cannot use {tool_name}: {reason}."}

    if not isinstance(tool_name, str) or not tool_name.strip():
        return deny("invalid tool name")
    if active_role:
        if registered and tool_name == "send_message":
            if isinstance(args, dict) and args.get("Recipient") == payload["rootConversationId"]:
                return {"decision": "allow", "reason": "Report to parent"}
            return deny("parent only")
        allowed = (BOBCAT_TOOLS.get(active_env.get("NTG_BOBCAT_ACCESS", "full"), ())
                   if active_role == "bobcat" else ROLE_TOOLS.get(active_role, ()))
        if tool_name not in allowed:
            return deny("outside assigned access")
        if tool_name == "call_mcp_tool" and (not isinstance(args, dict) or args.get("ServerName") != "cu"):
            return deny("only the private cu server is permitted")

    if tool_name in FILE_MUTATION_TOOLS:
        if not isinstance(args, dict):
            return deny("malformed arguments")
        paths = extract_paths_from_args(args)
        if not paths:
            return deny("missing target path")
        for p in paths:
            if is_protected_path(p):
                return deny(PROTECTED_PATH_REASON)
        return {"decision": "allow", "reason": "File mutation outside protected paths"}

    if tool_name != "run_command":
        return {"decision": "allow", "reason": "Not a guarded mutation or shell tool"}

    command = None
    if isinstance(args, dict):
        command = args.get("CommandLine") if "CommandLine" in args else args.get("command")
    if not isinstance(command, str) or not command.strip():
        return deny("missing command")

    if active_role and allowed is SEARCH_TOOLS:
        cwd = Path(payload.get("cwd") or os.getcwd())
        reason = check_readonly_shell(command, True, cwd / (args.get("Cwd") or "."))
        if reason or args.get("BypassSandbox") or args.get("IsDaemon"):
            return deny(reason or "use foreground, sandboxed read and search commands only")

    reason = violation_in_body(command)
    if reason is not None:
        return deny(reason)

    if active_role == "zen":
        zen_reason = check_readonly_shell(command, False)
        if zen_reason is not None:
            return deny(zen_reason.rstrip("."))

    return {"decision": "allow", "reason": "Command passed universal safety guard"}


def official_context_enabled():
    """Interactive direct sessions default to official children.

    NTG_SUBAGENTS, when present, is an explicit opt-in list; an empty value
    opts out. NTG_ACTIVE_ROLE marks unattended/legacy role execution, which
    never uses official children.
    """
    if os.environ.get("NTG_ACTIVE_ROLE"):
        return False
    provider = os.environ.get("NTG_PROVIDER")
    if isinstance(provider, str):
        normalized_provider = provider.strip().lower()
        if normalized_provider and normalized_provider != "agy":
            return False
    if "NTG_SUBAGENTS" in os.environ:
        configured = os.environ.get("NTG_SUBAGENTS")
        return isinstance(configured, str) and bool(configured.strip())
    return True


def record_context(payload, decision, stop):
    """AGY metadata, never an approval or a model-supplied verdict."""
    if not official_context_enabled():
        return
    root, child = payload.get("rootConversationId"), payload.get("conversationId")
    if not all(isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", v) for v in (root, child)):
        return
    data = Path.home() / ".gemini" / "ntg-subagents"
    info = {k: payload.get(k) for k in ("rootConversationId", "conversationId", "modelName", "transcriptPath")}
    if root == child:
        if stop or payload.get("toolCall", {}).get("name") != "run_command" or not payload.get("cwd"):
            return
        key = hashlib.sha256(str(Path(payload["cwd"]).resolve()).encode()).hexdigest()
        target = data / ("workspace-" + key + ".json")
    else:
        if registered_role(payload, os.environ) not in ("strix-halo", "bobcat", "piledriver", "zen"):
            return
        if stop:
            info["finished"] = (payload.get("fullyIdle") is True and not payload.get("error") and
                                payload.get("terminationReason") == "NO_TOOL_CALL")
            path = Path(info["transcriptPath"])
            info["digest"] = hashlib.sha256(path.read_bytes()).hexdigest()
            target = data / (child + ".stop.json")
        elif decision.get("decision") == "deny":
            target = data / (child + ".denied.json")
        else:
            return
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=data, delete=False, mode="w", encoding="utf-8") as tmp:
        try:
            json.dump(info, tmp)
            tmp.close()
            os.replace(tmp.name, target)
        finally:
            tmp.close()
            Path(tmp.name).unlink(missing_ok=True)


def main() -> None:
    stop = sys.argv[1:] == ["--stop"]
    try:
        payload = json.load(sys.stdin)
        result = {} if stop else evaluate(payload)
        if isinstance(payload, dict):
            try:
                record_context(payload, result, stop)
            except (OSError, TypeError, ValueError):
                # A missing receipt prevents transcript acceptance, not normal tool use.
                traceback.print_exc()
    except json.JSONDecodeError as err:
        result = {"decision": "deny", "reason": f"Malformed hook input: {err}"}
    except Exception as err:
        traceback.print_exc()
        result = {"decision": "deny", "reason": f"Permission check failed: {type(err).__name__}"}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
