import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  ROLE_AUTHORITY_TABLE,
  getRoleAuthority,
  isStudioSupportedRole,
  normalizeRoleName,
} from "./model-router.mjs";
import {
  STUDIO_API_KEY_ENV_VARS,
  redactStudioKey,
} from "./studio-config.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "..", "..");

export const DEFAULT_SHELL_SAFETY_GUARD_PATH = path.join(
  REPO_ROOT,
  "hooks",
  "shell-safety-guard.py"
);
export const DEFAULT_ZEN_SHELL_GUARD_PATH = path.join(
  REPO_ROOT,
  "hooks",
  "zen-shell-guard.py"
);

export const STUDIO_TOOL_NAMES = Object.freeze([
  "read_file",
  "list_dir",
  "write_file",
  "edit_file",
  "run_command",
  "invoke_subagent",
]);

export const READ_TOOLS = Object.freeze(["read_file", "list_dir"]);
export const FILE_MUTATION_TOOLS = Object.freeze(["write_file", "edit_file"]);
export const DELEGATION_TOOLS = Object.freeze(["invoke_subagent"]);

export const DEFAULT_GUARD_TIMEOUT_MS = 10_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_DELEGATION_DEPTH = 4;
export const DEFAULT_MAX_READ_BYTES = 128 * 1024;
export const DEFAULT_REDACTION_OVERLAP_BYTES = 1024;
export const DEFAULT_MAX_OUTPUT_CHARS = 32 * 1024;
export const DEFAULT_MAX_DIR_ENTRIES = 500;

const FORBIDDEN_DELEGATION_PACKET_KEYS = Object.freeze([
  "messages",
  "conversation",
  "history",
  "transcript",
]);

function computeRemainingBudgetMs(opts = {}) {
  return typeof opts?.deadlineMs === "number" && Number.isFinite(opts.deadlineMs)
    ? opts.deadlineMs - Date.now()
    : null;
}

export class StudioToolRoleError extends Error {
  constructor(role, message, code = "UNKNOWN_ROLE") {
    super(message || `Unknown NTG role: "${String(role)}". Cannot derive tool authority.`);
    this.name = "StudioToolRoleError";
    this.code = code;
    this.error = code;
    this.ok = false;
    this.role = role;
  }
}

const TOOL_DECLARATION_MAP = Object.freeze({
  read_file: Object.freeze({
    name: "read_file",
    description:
      "Read a UTF-8 text file inside the workspace directory, optionally sliced by 1-based line numbers.",
    parameters: Object.freeze({
      type: "OBJECT",
      properties: Object.freeze({
        path: Object.freeze({
          type: "STRING",
          description: "Workspace-relative path to the file to read.",
        }),
        start_line: Object.freeze({
          type: "INTEGER",
          description: "Optional 1-based inclusive starting line number.",
        }),
        end_line: Object.freeze({
          type: "INTEGER",
          description: "Optional 1-based inclusive ending line number.",
        }),
      }),
      required: Object.freeze(["path"]),
    }),
  }),
  list_dir: Object.freeze({
    name: "list_dir",
    description: "List files and subdirectories inside a workspace directory.",
    parameters: Object.freeze({
      type: "OBJECT",
      properties: Object.freeze({
        path: Object.freeze({
          type: "STRING",
          description: "Optional workspace-relative directory path (defaults to '.').",
        }),
      }),
    }),
  }),
  write_file: Object.freeze({
    name: "write_file",
    description:
      "Write UTF-8 content to a file inside the workspace directory (enforced by role authority and universal safety guards).",
    parameters: Object.freeze({
      type: "OBJECT",
      properties: Object.freeze({
        path: Object.freeze({
          type: "STRING",
          description: "Workspace-relative path to the file to write.",
        }),
        content: Object.freeze({
          type: "STRING",
          description: "Full UTF-8 text content to write.",
        }),
        overwrite: Object.freeze({
          type: "BOOLEAN",
          description: "Whether to overwrite an existing file (defaults to true).",
        }),
      }),
      required: Object.freeze(["path", "content"]),
    }),
  }),
  edit_file: Object.freeze({
    name: "edit_file",
    description:
      "Replace an exact target string in an existing UTF-8 workspace file (enforced by role authority and universal safety guards).",
    parameters: Object.freeze({
      type: "OBJECT",
      properties: Object.freeze({
        path: Object.freeze({
          type: "STRING",
          description: "Workspace-relative path to the file to edit.",
        }),
        target: Object.freeze({
          type: "STRING",
          description: "Exact existing substring to replace.",
        }),
        replacement: Object.freeze({
          type: "STRING",
          description: "Replacement substring.",
        }),
      }),
      required: Object.freeze(["path", "target", "replacement"]),
    }),
  }),
  run_command: Object.freeze({
    name: "run_command",
    description:
      "Execute a bounded shell command inside the workspace directory (enforced by role authority and universal safety guards).",
    parameters: Object.freeze({
      type: "OBJECT",
      properties: Object.freeze({
        command: Object.freeze({
          type: "STRING",
          description: "Shell command line to execute.",
        }),
      }),
      required: Object.freeze(["command"]),
    }),
  }),
});

function lookupRoleAuthority(role) {
  const normalized = normalizeRoleName(role);
  if (!normalized || !Object.prototype.hasOwnProperty.call(ROLE_AUTHORITY_TABLE, normalized)) {
    return null;
  }
  return {
    role: normalized,
    authority: getRoleAuthority(normalized),
  };
}

function collectRedactionCandidates(opts = {}) {
  const candidates = new Set();
  const addKey = (val) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (trimmed.length === 0) return;
    candidates.add(trimmed);
    candidates.add(encodeURIComponent(trimmed));
    if (val !== trimmed) {
      candidates.add(val);
      candidates.add(encodeURIComponent(val));
    }
  };

  addKey(opts?.apiKey);
  if (opts?.env && typeof opts.env === "object") {
    for (const envVar of STUDIO_API_KEY_ENV_VARS) {
      addKey(opts.env[envVar]);
    }
  }
  for (const envVar of STUDIO_API_KEY_ENV_VARS) {
    addKey(process.env[envVar]);
  }

  return [...candidates];
}

function getRedactionOverlapBytes(candidates) {
  let maxBytes = 0;
  for (const candidate of candidates) {
    const byteLen = Buffer.byteLength(candidate, "utf8");
    if (byteLen > maxBytes) {
      maxBytes = byteLen;
    }
  }
  return Math.max(DEFAULT_REDACTION_OVERLAP_BYTES, maxBytes);
}

function trimToMaxUtf8Bytes(text, maxBytes) {
  if (typeof text !== "string" || maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return text;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function redactText(text, opts = {}) {
  if (typeof text !== "string") return text;
  let out = redactStudioKey(text, { apiKey: opts?.apiKey, env: opts?.env });
  if (opts?.env) {
    out = redactStudioKey(out, { apiKey: opts?.apiKey });
  }
  return out;
}

/**
 * Recursively redacts any API keys (raw or URL-encoded) from strings inside an
 * arbitrary JSON-compatible value.
 */
export function redactStructuredValue(value, opts = {}, seen = new WeakSet()) {
  if (typeof value === "string") {
    return redactText(value, opts);
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) {
      return "[circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => redactStructuredValue(item, opts, seen));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = redactStructuredValue(val, opts, seen);
    }
    return out;
  }
  return value;
}

/**
 * Returns the ordered list of target NTG roles that `role` is authorized to
 * delegate to, derived strictly from `ROLE_AUTHORITY_TABLE`.
 * Fails closed with StudioToolRoleError on unknown roles.
 */
export function getAllowedDelegationTargets(role) {
  const resolved = lookupRoleAuthority(role);
  if (!resolved) {
    throw new StudioToolRoleError(role);
  }
  const { role: callerRole, authority } = resolved;
  if (!isStudioSupportedRole(callerRole)) {
    throw new StudioToolRoleError(
      role,
      `Role "${callerRole}" requires isolated desktop/MCP execution and is not supported on the google-ai-studio tool adapter.`,
      "STUDIO_ROLE_UNSUPPORTED"
    );
  }
  const rawTargets = Array.isArray(authority.allowedDelegations)
    ? authority.allowedDelegations
    : [];
  const targets = [];
  for (const rawTarget of rawTargets) {
    const target = normalizeRoleName(rawTarget);
    if (!target || !Object.prototype.hasOwnProperty.call(ROLE_AUTHORITY_TABLE, target)) {
      continue;
    }
    if (!isStudioSupportedRole(target)) {
      continue;
    }
    if (target === callerRole) {
      continue;
    }
    if (target === "zen" && authority.canInvokeZen !== true) {
      continue;
    }
    const targetAuthority = ROLE_AUTHORITY_TABLE[target];
    if (
      Array.isArray(targetAuthority.allowedCallers) &&
      !targetAuthority.allowedCallers.includes(callerRole)
    ) {
      continue;
    }
    if (!targets.includes(target)) {
      targets.push(target);
    }
  }
  return Object.freeze(targets);
}

/**
 * Returns true iff `callerRole` is authorized by `ROLE_AUTHORITY_TABLE` to
 * delegate to `targetRole`. Unknown or retired roles return false (fail closed).
 */
export function isDelegationAllowed(callerRole, targetRole) {
  const caller = lookupRoleAuthority(callerRole);
  if (!caller) {
    return false;
  }
  const normalizedTarget = normalizeRoleName(targetRole);
  if (!normalizedTarget) {
    return false;
  }
  return getAllowedDelegationTargets(caller.role).includes(normalizedTarget);
}

/**
 * Returns the ordered list of Studio tool names permitted for the given NTG role,
 * derived strictly from ROLE_AUTHORITY_TABLE. Fails closed on unknown roles.
 */
export function getAllowedStudioTools(role) {
  const resolved = lookupRoleAuthority(role);
  if (!resolved) {
    throw new StudioToolRoleError(role);
  }
  const { role: normalizedRole, authority } = resolved;
  if (!isStudioSupportedRole(normalizedRole)) {
    throw new StudioToolRoleError(
      role,
      `Role "${normalizedRole}" requires isolated desktop/MCP execution and is not supported on the google-ai-studio tool adapter.`,
      "STUDIO_ROLE_UNSUPPORTED"
    );
  }
  const allowed = ["read_file", "list_dir"];
  if (authority.canMutateProjectFiles === true && authority.readOnly !== true) {
    allowed.push("write_file", "edit_file");
  }
  if (authority.canRunCommand === true) {
    allowed.push("run_command");
  }
  if (getAllowedDelegationTargets(normalizedRole).length > 0) {
    allowed.push("invoke_subagent");
  }
  return Object.freeze(allowed);
}

/**
 * Returns true iff `toolName` is a known Studio tool permitted by ROLE_AUTHORITY_TABLE
 * for `role`. Unknown roles or unknown tools always return false (fail closed).
 */
export function isToolAllowedForRole(role, toolName) {
  if (typeof toolName !== "string" || !STUDIO_TOOL_NAMES.includes(toolName)) {
    return false;
  }
  const resolved = lookupRoleAuthority(role);
  if (!resolved) {
    return false;
  }
  const { role: normalizedRole, authority } = resolved;
  if (!isStudioSupportedRole(normalizedRole)) {
    return false;
  }
  if (toolName === "read_file" || toolName === "list_dir") {
    return true;
  }
  if (toolName === "write_file" || toolName === "edit_file") {
    return authority.canMutateProjectFiles === true && authority.readOnly !== true;
  }
  if (toolName === "run_command") {
    return authority.canRunCommand === true;
  }
  if (toolName === "invoke_subagent") {
    return getAllowedDelegationTargets(normalizedRole).length > 0;
  }
  return false;
}

function buildInvokeSubagentDeclaration(allowedTargets) {
  return Object.freeze({
    name: "invoke_subagent",
    description:
      "Delegate a bounded task to an authorized NTG specialist/subagent role and await its structured result.",
    parameters: Object.freeze({
      type: "OBJECT",
      properties: Object.freeze({
        target_role: Object.freeze({
          type: "STRING",
          enum: Object.freeze([...allowedTargets]),
          description: "Authorized target NTG role to invoke.",
        }),
        task: Object.freeze({
          type: "STRING",
          description: "Clear, self-contained bounded task or review request for the subagent.",
        }),
        packet: Object.freeze({
          type: "OBJECT",
          description:
            "Optional structured handoff fields (e.g. bounded_scope, acceptance_criteria, context_files, evidence).",
        }),
        escalate: Object.freeze({
          type: "BOOLEAN",
          description: "Optional flag requesting escalated model capability for the target role.",
        }),
      }),
      required: Object.freeze(["target_role", "task"]),
    }),
  });
}

/**
 * Returns role-filtered Gemini REST `functionDeclarations` derived strictly from
 * ROLE_AUTHORITY_TABLE. Fails closed on unknown roles.
 */
export function getRoleFunctionDeclarations(role) {
  const allowedTools = getAllowedStudioTools(role);
  return Object.freeze(
    allowedTools.map((name) => {
      if (name === "invoke_subagent") {
        return buildInvokeSubagentDeclaration(getAllowedDelegationTargets(role));
      }
      return TOOL_DECLARATION_MAP[name];
    })
  );
}

/**
 * Returns the Gemini REST `tools` array (`[{ functionDeclarations }]`) for `role`.
 */
export function getGeminiToolsForRole(role) {
  return Object.freeze([
    Object.freeze({
      functionDeclarations: getRoleFunctionDeclarations(role),
    }),
  ]);
}

function buildSanitizedChildEnv(normalizedRole, opts = {}) {
  const sourceEnv = opts?.env && typeof opts.env === "object" ? opts.env : process.env;
  const childEnv = { ...sourceEnv };
  for (const keyVar of STUDIO_API_KEY_ENV_VARS) {
    delete childEnv[keyVar];
  }
  childEnv.NTG_ACTIVE_ROLE = normalizedRole;
  return childEnv;
}

function invokeSinglePythonGuard(guardPath, guardLabel, payload, normalizedRole, opts = {}) {
  const pythonBin =
    typeof opts?.pythonBin === "string" && opts.pythonBin.trim()
      ? opts.pythonBin.trim()
      : "python3";
  const requestedTimeout =
    typeof opts?.guardTimeoutMs === "number" && opts.guardTimeoutMs > 0
      ? opts.guardTimeoutMs
      : DEFAULT_GUARD_TIMEOUT_MS;
  const remaining = computeRemainingBudgetMs(opts);
  if (remaining !== null && remaining <= 0) {
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_TIMEOUT",
      guard: guardLabel,
      reason: "Wall-clock timeout budget exceeded before pre-tool guard execution.",
    };
  }
  const timeout =
    remaining !== null ? Math.min(requestedTimeout, Math.max(1, remaining)) : requestedTimeout;

  if (typeof guardPath !== "string" || !guardPath.trim() || !fs.existsSync(guardPath)) {
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: redactText(`Pre-tool guard script not found: ${guardLabel}`, opts),
    };
  }

  let proc;
  try {
    proc = spawnSync(pythonBin, [guardPath], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: buildSanitizedChildEnv(normalizedRole, opts),
      timeout,
      maxBuffer: 256 * 1024,
    });
  } catch (err) {
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: redactText(
        `Failed to execute guard ${guardLabel}: ${err?.message ?? String(err)}`,
        opts
      ),
    };
  }

  if (proc.error) {
    return {
      allowed: false,
      decision: "deny",
      error: proc.error.code === "ETIMEDOUT" ? "GUARD_TIMEOUT" : "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: redactText(
        `Guard ${guardLabel} execution error: ${proc.error.message || proc.error.code || String(proc.error)}`,
        opts
      ),
    };
  }

  if (proc.status !== 0) {
    const detail = redactText(String(proc.stderr || proc.stdout || "").trim(), opts).slice(0, 512);
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: `Guard ${guardLabel} exited with status ${proc.status}${detail ? `: ${detail}` : ""}`,
    };
  }

  const rawStdout = typeof proc.stdout === "string" ? proc.stdout.trim() : "";
  if (!rawStdout) {
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: `Guard ${guardLabel} produced empty output`,
    };
  }

  let verdict;
  try {
    verdict = JSON.parse(rawStdout);
  } catch (err) {
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: redactText(
        `Guard ${guardLabel} returned malformed JSON: ${err?.message ?? String(err)}`,
        opts
      ),
    };
  }

  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    return {
      allowed: false,
      decision: "deny",
      error: "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: `Guard ${guardLabel} returned non-object JSON verdict`,
    };
  }

  if (verdict.decision !== "allow") {
    const isExplicitDeny = verdict.decision === "deny";
    return {
      allowed: false,
      decision: "deny",
      error: isExplicitDeny ? "GUARD_DENIED" : "GUARD_EXECUTION_FAILED",
      guard: guardLabel,
      reason: redactText(
        typeof verdict.reason === "string" && verdict.reason.trim()
          ? verdict.reason.trim()
          : isExplicitDeny
            ? `Denied by ${guardLabel}`
            : `Guard ${guardLabel} returned unexpected decision: ${String(verdict.decision)}`,
        opts
      ),
    };
  }

  return {
    allowed: true,
    decision: "allow",
    guard: guardLabel,
    reason: redactText(
      typeof verdict.reason === "string" ? verdict.reason : "Allowed by guard",
      opts
    ),
  };
}

/**
 * Executes NTG universal pre-tool Python guards (`hooks/shell-safety-guard.py`,
 * plus `hooks/zen-shell-guard.py` when role is `'zen'`) with `NTG_ACTIVE_ROLE`
 * injected in the child environment. Always fails closed on denial or guard failure.
 */
export function runPreToolGuards(role, toolName, guardArgs, opts = {}) {
  const resolved = lookupRoleAuthority(role);
  if (!resolved) {
    return {
      allowed: false,
      decision: "deny",
      error: "ROLE_AUTHORITY_DENIED",
      guard: "role-authority",
      reason: redactText(`Unknown role "${String(role)}" cannot pass pre-tool guards.`, opts),
    };
  }

  const normalizedRole = resolved.role;
  const payload = {
    toolCall: {
      name: toolName,
      args: guardArgs && typeof guardArgs === "object" ? guardArgs : {},
    },
  };

  const shellGuardPath =
    opts?.shellSafetyGuardPath !== undefined
      ? opts.shellSafetyGuardPath
      : DEFAULT_SHELL_SAFETY_GUARD_PATH;

  const shellResult = invokeSinglePythonGuard(
    shellGuardPath,
    "shell-safety-guard.py",
    payload,
    normalizedRole,
    opts
  );
  if (!shellResult.allowed) {
    return shellResult;
  }

  if (normalizedRole === "zen") {
    const zenGuardPath =
      opts?.zenShellGuardPath !== undefined
        ? opts.zenShellGuardPath
        : DEFAULT_ZEN_SHELL_GUARD_PATH;

    const zenResult = invokeSinglePythonGuard(
      zenGuardPath,
      "zen-shell-guard.py",
      payload,
      normalizedRole,
      opts
    );
    if (!zenResult.allowed) {
      return zenResult;
    }
  }

  return {
    allowed: true,
    decision: "allow",
    guards:
      normalizedRole === "zen"
        ? ["shell-safety-guard.py", "zen-shell-guard.py"]
        : ["shell-safety-guard.py"],
  };
}

function toPosixRelative(rootDir, targetPath) {
  return path.relative(rootDir, targetPath).split(path.sep).join("/");
}

function isRelativeEscape(relPosix) {
  return relPosix === ".." || relPosix.startsWith("../") || path.isAbsolute(relPosix);
}

const MAX_SYMLINK_HOPS = 16;
const MAX_PATH_QUEUE_LEN = 2048;

function matchWorkspaceRootPrefix(rawPosix, workspaceRealRoot, workspaceRoot) {
  const candidates =
    workspaceRoot && workspaceRoot !== workspaceRealRoot
      ? [workspaceRealRoot, workspaceRoot]
      : [workspaceRealRoot];
  for (const candidateRoot of candidates) {
    if (typeof candidateRoot !== "string" || !candidateRoot) continue;
    const rootPosix = candidateRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    if (rootPosix === "/") {
      if (rawPosix.startsWith("/")) {
        return rawPosix.slice(1);
      }
      continue;
    }
    if (rawPosix === rootPosix) {
      return "";
    }
    if (rawPosix.startsWith(`${rootPosix}/`)) {
      return rawPosix.slice(rootPosix.length + 1);
    }
  }
  return null;
}

function resolveCanonicalWithinWorkspace(
  workspaceRealRoot,
  workspaceRoot,
  rawPath,
  maxHops = MAX_SYMLINK_HOPS
) {
  const escapedResult = {
    escaped: true,
    realAbsPath: null,
    realRelPosix: null,
    leafIsExistingSymlink: false,
  };

  const rawPosix = rawPath.replace(/\\/g, "/");
  const isAbs = path.isAbsolute(rawPath) || rawPosix.startsWith("/");
  let queue;
  if (isAbs) {
    const suffix = matchWorkspaceRootPrefix(rawPosix, workspaceRealRoot, workspaceRoot);
    if (suffix === null) {
      return escapedResult;
    }
    queue = suffix ? suffix.split("/").filter(Boolean) : [];
  } else {
    queue = rawPosix.split("/").filter(Boolean);
  }

  let currentDir = workspaceRealRoot;
  let hops = 0;
  let inMissingSuffix = false;
  let currentIsNonDir = false;
  let leafIsExistingSymlink = false;

  while (queue.length > 0) {
    if (queue.length > MAX_PATH_QUEUE_LEN) {
      return escapedResult;
    }
    const seg = queue.shift();
    if (!seg || seg === ".") {
      continue;
    }
    if (seg === "..") {
      // Fail closed if ".." is encountered after a non-existent or non-directory segment
      // so we never lexically collapse across missing/non-dir path components.
      if (inMissingSuffix || currentIsNonDir || currentDir === workspaceRealRoot) {
        return escapedResult;
      }
      const parentDir = path.dirname(currentDir);
      const parentRel = toPosixRelative(workspaceRealRoot, parentDir);
      if (isRelativeEscape(parentRel)) {
        return escapedResult;
      }
      currentDir = parentDir;
      currentIsNonDir = false;
      continue;
    }

    const candidate = path.join(currentDir, seg);
    const candidateRel = toPosixRelative(workspaceRealRoot, candidate);
    if (isRelativeEscape(candidateRel)) {
      return escapedResult;
    }

    if (inMissingSuffix) {
      currentDir = candidate;
      continue;
    }

    let lstat;
    try {
      lstat = fs.lstatSync(candidate);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        inMissingSuffix = true;
        currentDir = candidate;
        continue;
      }
      return escapedResult;
    }

    if (lstat.isSymbolicLink()) {
      hops += 1;
      if (hops > maxHops) {
        return escapedResult;
      }
      if (queue.every((s) => !s || s === ".")) {
        leafIsExistingSymlink = true;
      }
      let linkTarget;
      try {
        linkTarget = fs.readlinkSync(candidate);
      } catch {
        return escapedResult;
      }
      if (typeof linkTarget !== "string" || !linkTarget || linkTarget.includes("\0")) {
        return escapedResult;
      }
      const targetPosix = linkTarget.replace(/\\/g, "/");
      const targetIsAbs = path.isAbsolute(linkTarget) || targetPosix.startsWith("/");
      if (targetIsAbs) {
        const suffix = matchWorkspaceRootPrefix(targetPosix, workspaceRealRoot, workspaceRoot);
        if (suffix === null) {
          return escapedResult;
        }
        const targetSegments = suffix ? suffix.split("/").filter(Boolean) : [];
        currentDir = workspaceRealRoot;
        currentIsNonDir = false;
        queue.unshift(...targetSegments);
      } else {
        // Prepend raw relative target segments without lexically collapsing "..";
        // keep currentDir at the symlink's parent directory.
        const targetSegments = targetPosix.split("/").filter(Boolean);
        currentIsNonDir = false;
        queue.unshift(...targetSegments);
      }
    } else {
      currentDir = candidate;
      currentIsNonDir = !lstat.isDirectory();
    }
  }

  const realAbsPath = currentDir;
  const realRelPosix = toPosixRelative(workspaceRealRoot, realAbsPath) || ".";
  if (isRelativeEscape(realRelPosix)) {
    return escapedResult;
  }
  return { escaped: false, realAbsPath, realRelPosix, leafIsExistingSymlink };
}

function inspectWorkspacePath(rawPath, cwd) {
  const workspaceRoot = path.resolve(typeof cwd === "string" && cwd.trim() ? cwd : process.cwd());
  let workspaceRealRoot;
  try {
    workspaceRealRoot = fs.realpathSync(workspaceRoot);
  } catch {
    return {
      ok: false,
      error: "INVALID_WORKSPACE",
      reason: "Workspace directory does not exist or is inaccessible.",
      workspaceRoot,
    };
  }

  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return {
      ok: false,
      error: "INVALID_TOOL_ARGS",
      reason: "Expected a non-empty file path string without NUL bytes.",
      workspaceRoot,
      workspaceRealRoot,
    };
  }

  const trimmed = rawPath.trim();
  const rawPosix = trimmed.replace(/\\/g, "/");
  const isAbs = path.isAbsolute(trimmed) || rawPosix.startsWith("/");
  const matchedAbsSuffix = isAbs
    ? matchWorkspaceRootPrefix(rawPosix, workspaceRealRoot, workspaceRoot)
    : null;
  const lexicalRelPosix = isAbs
    ? matchedAbsSuffix !== null
      ? matchedAbsSuffix || "."
      : rawPosix
    : rawPosix || ".";

  const resolved = resolveCanonicalWithinWorkspace(workspaceRealRoot, workspaceRoot, trimmed);
  const escapesWorkspace = resolved.escaped;
  const realAbsPath = resolved.realAbsPath;
  const realRelPosix = resolved.realRelPosix;

  return {
    ok: true,
    rawPath: trimmed,
    workspaceRoot,
    workspaceRealRoot,
    lexicalRelPosix,
    absPath: realAbsPath,
    relPosix: realRelPosix || lexicalRelPosix || ".",
    realAbsPath,
    realRelPosix,
    leafIsExistingSymlink: resolved.leafIsExistingSymlink,
    escapesWorkspace,
  };
}

function buildFileGuardArgs(pathInfo) {
  const args = {
    path: pathInfo.lexicalRelPosix || pathInfo.rawPath,
    TargetFile: pathInfo.realAbsPath || pathInfo.rawPath,
    file_path: pathInfo.rawPath,
  };
  if (pathInfo.realRelPosix) {
    args.dest = pathInfo.realRelPosix;
  }
  if (pathInfo.realAbsPath) {
    args.target = pathInfo.realAbsPath;
  }
  return args;
}

function truncateText(text, maxChars) {
  if (typeof text !== "string") return { text: "", truncated: false };
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n...[truncated]`,
    truncated: true,
  };
}

function execReadFile(args, cwd, opts) {
  const pathInfo = inspectWorkspacePath(args?.path, cwd);
  if (!pathInfo.ok) {
    return { ok: false, error: pathInfo.error, tool: "read_file", reason: pathInfo.reason };
  }
  if (pathInfo.escapesWorkspace || !pathInfo.realAbsPath) {
    return {
      ok: false,
      denied: true,
      error: "WORKSPACE_BOUNDARY_DENIED",
      tool: "read_file",
      reason: `Path "${pathInfo.rawPath}" resolves outside the workspace directory.`,
    };
  }

  let stat;
  try {
    stat = fs.statSync(pathInfo.realAbsPath);
  } catch (err) {
    return {
      ok: false,
      error: err?.code === "ENOENT" ? "FILE_NOT_FOUND" : "FILE_READ_ERROR",
      tool: "read_file",
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      error: "NOT_A_FILE",
      tool: "read_file",
      path: pathInfo.relPosix,
      reason: `Path "${pathInfo.relPosix}" is not a regular file.`,
    };
  }

  const maxReadBytes =
    typeof opts?.maxReadBytes === "number" && opts.maxReadBytes > 0
      ? opts.maxReadBytes
      : DEFAULT_MAX_READ_BYTES;
  const maxOutputChars =
    typeof opts?.maxOutputChars === "number" && opts.maxOutputChars > 0
      ? opts.maxOutputChars
      : DEFAULT_MAX_OUTPUT_CHARS;

  let rawContent;
  let bytesTruncated = false;
  try {
    if (stat.size > maxReadBytes) {
      const candidates = collectRedactionCandidates(opts);
      const overlapBytes = getRedactionOverlapBytes(candidates);
      const readLen = Math.min(stat.size, maxReadBytes + overlapBytes);
      const fd = fs.openSync(pathInfo.realAbsPath, "r");
      try {
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        const rawWithOverlap = buf.subarray(0, bytesRead).toString("utf8");
        const primaryChars = trimToMaxUtf8Bytes(rawWithOverlap, maxReadBytes).length;
        let extendedEnd = primaryChars;
        if (candidates.length > 0 && extendedEnd < rawWithOverlap.length) {
          let changed = true;
          while (changed) {
            changed = false;
            for (const candidate of candidates) {
              if (!candidate) continue;
              const searchFrom = Math.max(0, extendedEnd - candidate.length + 1);
              let idx = rawWithOverlap.indexOf(candidate, searchFrom);
              while (idx !== -1 && idx < extendedEnd) {
                const candidateEnd = idx + candidate.length;
                if (candidateEnd > extendedEnd) {
                  extendedEnd = Math.min(rawWithOverlap.length, candidateEnd);
                  changed = true;
                }
                idx = rawWithOverlap.indexOf(candidate, idx + 1);
              }
            }
          }
        }
        const redactedSegment = redactText(rawWithOverlap.slice(0, extendedEnd), opts);
        rawContent = trimToMaxUtf8Bytes(redactedSegment, maxReadBytes);
        bytesTruncated = true;
      } finally {
        fs.closeSync(fd);
      }
    } else {
      rawContent = redactText(fs.readFileSync(pathInfo.realAbsPath, "utf8"), opts);
    }
  } catch (err) {
    return {
      ok: false,
      error: "FILE_READ_ERROR",
      tool: "read_file",
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  const lines = rawContent.split(/\r?\n/);
  const totalLines = lines.length;
  let startLine = 1;
  let endLine = totalLines;

  if (args?.start_line !== undefined && args.start_line !== null) {
    if (!Number.isInteger(args.start_line) || args.start_line < 1) {
      return {
        ok: false,
        error: "INVALID_TOOL_ARGS",
        tool: "read_file",
        reason: "start_line must be a positive integer.",
      };
    }
    startLine = args.start_line;
  }
  if (args?.end_line !== undefined && args.end_line !== null) {
    if (!Number.isInteger(args.end_line) || args.end_line < startLine) {
      return {
        ok: false,
        error: "INVALID_TOOL_ARGS",
        tool: "read_file",
        reason: "end_line must be an integer >= start_line.",
      };
    }
    endLine = Math.min(args.end_line, totalLines);
  }

  const sliced =
    startLine <= totalLines ? lines.slice(startLine - 1, endLine).join("\n") : "";
  const capped = truncateText(redactText(sliced, opts), maxOutputChars);

  return {
    ok: true,
    tool: "read_file",
    path: pathInfo.relPosix,
    startLine,
    endLine: startLine <= totalLines ? endLine : startLine - 1,
    totalLines,
    truncated: bytesTruncated || capped.truncated,
    content: capped.text,
  };
}

function execListDir(args, cwd, opts) {
  const rawDirPath =
    args?.path === undefined || args?.path === null || args?.path === "" ? "." : args.path;
  const pathInfo = inspectWorkspacePath(rawDirPath, cwd);
  if (!pathInfo.ok) {
    return { ok: false, error: pathInfo.error, tool: "list_dir", reason: pathInfo.reason };
  }
  if (pathInfo.escapesWorkspace || !pathInfo.realAbsPath) {
    return {
      ok: false,
      denied: true,
      error: "WORKSPACE_BOUNDARY_DENIED",
      tool: "list_dir",
      reason: `Path "${pathInfo.rawPath}" resolves outside the workspace directory.`,
    };
  }

  let stat;
  try {
    stat = fs.statSync(pathInfo.realAbsPath);
  } catch (err) {
    return {
      ok: false,
      error: err?.code === "ENOENT" ? "DIR_NOT_FOUND" : "DIR_READ_ERROR",
      tool: "list_dir",
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  if (!stat.isDirectory()) {
    return {
      ok: false,
      error: "NOT_A_DIRECTORY",
      tool: "list_dir",
      path: pathInfo.relPosix,
      reason: `Path "${pathInfo.relPosix}" is not a directory.`,
    };
  }

  const maxEntries =
    typeof opts?.maxDirEntries === "number" && opts.maxDirEntries > 0
      ? opts.maxDirEntries
      : DEFAULT_MAX_DIR_ENTRIES;

  let dirents;
  try {
    dirents = fs.readdirSync(pathInfo.realAbsPath, { withFileTypes: true });
  } catch (err) {
    return {
      ok: false,
      error: "DIR_READ_ERROR",
      tool: "list_dir",
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  const sorted = dirents
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const truncated = sorted.length > maxEntries;
  return {
    ok: true,
    tool: "list_dir",
    path: pathInfo.relPosix,
    entries: truncated ? sorted.slice(0, maxEntries) : sorted,
    totalEntries: sorted.length,
    truncated,
  };
}

function execWriteFile(normalizedRole, args, cwd, opts) {
  if (typeof args?.content !== "string") {
    return {
      ok: false,
      error: "INVALID_TOOL_ARGS",
      tool: "write_file",
      role: normalizedRole,
      reason: "write_file requires a string 'content' argument.",
    };
  }

  const pathInfo = inspectWorkspacePath(args?.path, cwd);
  if (!pathInfo.ok) {
    return {
      ok: false,
      error: pathInfo.error,
      tool: "write_file",
      role: normalizedRole,
      reason: pathInfo.reason,
    };
  }

  // Enforce universal pre-tool guards BEFORE any filesystem mutation.
  const guardResult = runPreToolGuards(
    normalizedRole,
    "write_file",
    buildFileGuardArgs(pathInfo),
    opts
  );
  if (!guardResult.allowed) {
    return {
      ok: false,
      denied: true,
      error: guardResult.error,
      tool: "write_file",
      role: normalizedRole,
      guard: guardResult.guard,
      reason: guardResult.reason,
    };
  }

  if (pathInfo.escapesWorkspace || !pathInfo.realAbsPath) {
    return {
      ok: false,
      denied: true,
      error: "WORKSPACE_BOUNDARY_DENIED",
      tool: "write_file",
      role: normalizedRole,
      reason: `Path "${pathInfo.rawPath}" resolves outside the workspace directory.`,
    };
  }

  const overwrite = args?.overwrite !== false;
  let existingLstat = null;
  try {
    existingLstat = fs.lstatSync(pathInfo.realAbsPath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return {
        ok: false,
        error: "FILE_WRITE_ERROR",
        tool: "write_file",
        role: normalizedRole,
        path: pathInfo.relPosix,
        reason: err?.message ?? String(err),
      };
    }
  }

  if (existingLstat) {
    if (existingLstat.isDirectory()) {
      return {
        ok: false,
        error: "IS_A_DIRECTORY",
        tool: "write_file",
        role: normalizedRole,
        path: pathInfo.relPosix,
        reason: `Cannot write file to directory "${pathInfo.relPosix}".`,
      };
    }
    if (existingLstat.isSymbolicLink()) {
      try {
        if (fs.statSync(pathInfo.realAbsPath).isDirectory()) {
          return {
            ok: false,
            error: "IS_A_DIRECTORY",
            tool: "write_file",
            role: normalizedRole,
            path: pathInfo.relPosix,
            reason: `Cannot write file to directory "${pathInfo.relPosix}".`,
          };
        }
      } catch {
        // Broken symlink whose target does not exist yet.
      }
    }
    if (!overwrite) {
      return {
        ok: false,
        error: "FILE_EXISTS",
        tool: "write_file",
        role: normalizedRole,
        path: pathInfo.relPosix,
        reason: `File "${pathInfo.relPosix}" already exists and overwrite is false.`,
      };
    }
  } else if (pathInfo.leafIsExistingSymlink && !overwrite) {
    return {
      ok: false,
      error: "FILE_EXISTS",
      tool: "write_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: `File "${pathInfo.relPosix}" already exists and overwrite is false.`,
    };
  }

  try {
    fs.mkdirSync(path.dirname(pathInfo.realAbsPath), { recursive: true });
    fs.writeFileSync(pathInfo.realAbsPath, args.content, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: "FILE_WRITE_ERROR",
      tool: "write_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  return {
    ok: true,
    tool: "write_file",
    role: normalizedRole,
    path: pathInfo.relPosix,
    bytesWritten: Buffer.byteLength(args.content, "utf8"),
  };
}

function execEditFile(normalizedRole, args, cwd, opts) {
  if (typeof args?.target !== "string" || args.target.length === 0) {
    return {
      ok: false,
      error: "INVALID_TOOL_ARGS",
      tool: "edit_file",
      role: normalizedRole,
      reason: "edit_file requires a non-empty string 'target' argument.",
    };
  }
  if (typeof args?.replacement !== "string") {
    return {
      ok: false,
      error: "INVALID_TOOL_ARGS",
      tool: "edit_file",
      role: normalizedRole,
      reason: "edit_file requires a string 'replacement' argument.",
    };
  }

  const pathInfo = inspectWorkspacePath(args?.path, cwd);
  if (!pathInfo.ok) {
    return {
      ok: false,
      error: pathInfo.error,
      tool: "edit_file",
      role: normalizedRole,
      reason: pathInfo.reason,
    };
  }

  // Enforce universal pre-tool guards BEFORE any filesystem mutation.
  const guardResult = runPreToolGuards(
    normalizedRole,
    "edit_file",
    buildFileGuardArgs(pathInfo),
    opts
  );
  if (!guardResult.allowed) {
    return {
      ok: false,
      denied: true,
      error: guardResult.error,
      tool: "edit_file",
      role: normalizedRole,
      guard: guardResult.guard,
      reason: guardResult.reason,
    };
  }

  if (pathInfo.escapesWorkspace || !pathInfo.realAbsPath) {
    return {
      ok: false,
      denied: true,
      error: "WORKSPACE_BOUNDARY_DENIED",
      tool: "edit_file",
      role: normalizedRole,
      reason: `Path "${pathInfo.rawPath}" resolves outside the workspace directory.`,
    };
  }

  let stat;
  try {
    stat = fs.statSync(pathInfo.realAbsPath);
  } catch (err) {
    return {
      ok: false,
      error: err?.code === "ENOENT" ? "FILE_NOT_FOUND" : "FILE_READ_ERROR",
      tool: "edit_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      error: "NOT_A_FILE",
      tool: "edit_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: `Path "${pathInfo.relPosix}" is not a regular file.`,
    };
  }

  let current;
  try {
    current = fs.readFileSync(pathInfo.realAbsPath, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: "FILE_READ_ERROR",
      tool: "edit_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  if (!current.includes(args.target)) {
    return {
      ok: false,
      error: "TARGET_NOT_FOUND",
      tool: "edit_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: `Target string was not found in "${pathInfo.relPosix}".`,
    };
  }

  const pieces = current.split(args.target);
  const replacements = pieces.length - 1;
  const updated = pieces.join(args.replacement);

  try {
    fs.writeFileSync(pathInfo.realAbsPath, updated, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: "FILE_WRITE_ERROR",
      tool: "edit_file",
      role: normalizedRole,
      path: pathInfo.relPosix,
      reason: err?.message ?? String(err),
    };
  }

  return {
    ok: true,
    tool: "edit_file",
    role: normalizedRole,
    path: pathInfo.relPosix,
    replacements,
  };
}

function execRunCommand(normalizedRole, args, cwd, opts) {
  const command =
    typeof args?.command === "string"
      ? args.command
      : typeof args?.CommandLine === "string"
        ? args.CommandLine
        : null;

  if (!command || !command.trim() || command.includes("\0")) {
    return {
      ok: false,
      error: "INVALID_TOOL_ARGS",
      tool: "run_command",
      role: normalizedRole,
      reason: "run_command requires a non-empty string 'command' argument without NUL bytes.",
    };
  }

  // Enforce universal pre-tool guards BEFORE any shell command execution.
  const guardResult = runPreToolGuards(
    normalizedRole,
    "run_command",
    { CommandLine: command },
    opts
  );
  if (!guardResult.allowed) {
    return {
      ok: false,
      denied: true,
      error: guardResult.error,
      tool: "run_command",
      role: normalizedRole,
      guard: guardResult.guard,
      reason: guardResult.reason,
    };
  }

  const workspaceRoot = path.resolve(typeof cwd === "string" && cwd.trim() ? cwd : process.cwd());
  if (!fs.existsSync(workspaceRoot)) {
    return {
      ok: false,
      error: "INVALID_WORKSPACE",
      tool: "run_command",
      role: normalizedRole,
      reason: "Workspace directory does not exist.",
    };
  }

  const requestedTimeout =
    typeof opts?.commandTimeoutMs === "number" && opts.commandTimeoutMs > 0
      ? opts.commandTimeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS;
  const remaining = computeRemainingBudgetMs(opts);
  if (remaining !== null && remaining <= 0) {
    return {
      ok: false,
      error: "COMMAND_TIMEOUT",
      tool: "run_command",
      role: normalizedRole,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: true,
      reason: "Wall-clock timeout budget exceeded before command execution.",
    };
  }
  const timeout =
    remaining !== null ? Math.min(requestedTimeout, Math.max(1, remaining)) : requestedTimeout;
  const maxOutputChars =
    typeof opts?.maxOutputChars === "number" && opts.maxOutputChars > 0
      ? opts.maxOutputChars
      : DEFAULT_MAX_OUTPUT_CHARS;

  const childEnv = buildSanitizedChildEnv(normalizedRole, opts);
  let proc;
  try {
    proc = spawnSync("bash", ["-c", command], {
      cwd: workspaceRoot,
      env: childEnv,
      encoding: "utf8",
      timeout,
      maxBuffer: Math.max(maxOutputChars * 4, 64 * 1024),
    });
  } catch (err) {
    return {
      ok: false,
      error: "COMMAND_EXECUTION_ERROR",
      tool: "run_command",
      role: normalizedRole,
      reason: err?.message ?? String(err),
    };
  }

  const timedOut = proc.error?.code === "ETIMEDOUT";
  const redactedStdout = redactText(typeof proc.stdout === "string" ? proc.stdout : "", opts);
  const redactedStderr = redactText(typeof proc.stderr === "string" ? proc.stderr : "", opts);
  const stdoutCapped = truncateText(redactedStdout, maxOutputChars);
  const stderrCapped = truncateText(redactedStderr, maxOutputChars);
  const truncated = stdoutCapped.truncated || stderrCapped.truncated || proc.error?.code === "ENOBUFS";
  const execError =
    proc.error && !timedOut && proc.error.code !== "ENOBUFS"
      ? proc.error.message || String(proc.error)
      : null;

  return {
    ok: !timedOut && !execError && proc.status === 0,
    tool: "run_command",
    role: normalizedRole,
    exitCode: typeof proc.status === "number" ? proc.status : null,
    signal: proc.signal ?? null,
    stdout: stdoutCapped.text,
    stderr: stderrCapped.text,
    timedOut,
    ...(truncated ? { truncated: true } : {}),
    ...(timedOut ? { error: "COMMAND_TIMEOUT" } : {}),
    ...(execError ? { error: "COMMAND_EXECUTION_ERROR", reason: execError } : {}),
  };
}

async function execInvokeSubagent(normalizedRole, args, cwd, opts) {
  const rawTarget =
    typeof args?.target_role === "string"
      ? args.target_role
      : typeof args?.type_name === "string"
        ? args.type_name
        : typeof args?.TypeName === "string"
          ? args.TypeName
          : typeof args?.role === "string"
            ? args.role
            : null;
  const rawTask =
    typeof args?.task === "string"
      ? args.task
      : typeof args?.prompt === "string"
        ? args.prompt
        : typeof args?.Prompt === "string"
          ? args.Prompt
          : typeof args?.objective === "string"
            ? args.objective
            : null;

  if (
    !rawTarget ||
    !rawTarget.trim() ||
    rawTarget.includes("\0") ||
    !rawTask ||
    !rawTask.trim() ||
    rawTask.includes("\0")
  ) {
    return {
      ok: false,
      error: "INVALID_TOOL_ARGS",
      tool: "invoke_subagent",
      role: normalizedRole,
      reason:
        "invoke_subagent requires non-empty string 'target_role' and 'task' arguments without NUL bytes.",
    };
  }

  const targetRole = normalizeRoleName(rawTarget);
  const task = rawTask.trim();

  if (!isDelegationAllowed(normalizedRole, targetRole)) {
    return {
      ok: false,
      denied: true,
      error: "DELEGATION_TARGET_DENIED",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole || rawTarget.trim(),
      reason: `Role "${normalizedRole}" is not authorized by ROLE_AUTHORITY_TABLE to delegate to "${targetRole || rawTarget.trim()}".`,
    };
  }

  if (
    args.packet !== undefined &&
    (args.packet === null || typeof args.packet !== "object" || Array.isArray(args.packet))
  ) {
    return {
      ok: false,
      error: "INVALID_HANDOFF_PACKET",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      reason: "Optional 'packet' argument must be a plain object when provided.",
    };
  }

  for (const forbidden of FORBIDDEN_DELEGATION_PACKET_KEYS) {
    if (
      (forbidden in args && args[forbidden] !== undefined) ||
      (args.packet && forbidden in args.packet && args.packet[forbidden] !== undefined)
    ) {
      return {
        ok: false,
        denied: true,
        error: "INVALID_HANDOFF_PACKET",
        tool: "invoke_subagent",
        role: normalizedRole,
        target_role: targetRole,
        reason: `Forbidden conversational state field "${forbidden}" in delegation packet.`,
      };
    }
  }

  const childPacket = {
    ...(args.packet && typeof args.packet === "object" ? args.packet : {}),
    task,
  };

  if (targetRole === "strix-halo") {
    if (childPacket.caller !== undefined && normalizeRoleName(childPacket.caller) !== normalizedRole) {
      return {
        ok: false,
        denied: true,
        error: "DELEGATION_CALLER_SPOOF_DENIED",
        tool: "invoke_subagent",
        role: normalizedRole,
        target_role: targetRole,
        reason: `Strix Halo caller "${String(childPacket.caller)}" does not match active caller "${normalizedRole}".`,
      };
    }
    childPacket.caller = normalizedRole;
  }

  const envSource = opts?.env && typeof opts.env === "object" ? opts.env : process.env;
  const envChain =
    typeof envSource?.NTG_RUNNER_CHAIN === "string"
      ? envSource.NTG_RUNNER_CHAIN.split(":")
          .map((s) => normalizeRoleName(s))
          .filter(Boolean)
      : [];
  const optChain = Array.isArray(opts?.delegationChain)
    ? opts.delegationChain.map((s) => normalizeRoleName(s)).filter(Boolean)
    : [];
  const activeChain = [];
  for (const r of [...envChain, ...optChain, normalizedRole]) {
    if (r && !activeChain.includes(r)) {
      activeChain.push(r);
    }
  }

  if (activeChain.includes(targetRole)) {
    return {
      ok: false,
      denied: true,
      error: "DELEGATION_RECURSION_DENIED",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      reason: `Recursive delegation to "${targetRole}" denied (active chain: ${activeChain.join(" -> ")}).`,
    };
  }

  const maxDepth =
    typeof opts?.maxDelegationDepth === "number" &&
    Number.isInteger(opts.maxDelegationDepth) &&
    opts.maxDelegationDepth >= 1
      ? opts.maxDelegationDepth
      : DEFAULT_MAX_DELEGATION_DEPTH;

  if (activeChain.length >= maxDepth) {
    return {
      ok: false,
      denied: true,
      error: "MAX_DELEGATION_DEPTH_EXCEEDED",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      reason: `Delegation depth ${activeChain.length + 1} exceeds maxDelegationDepth (${maxDepth}).`,
    };
  }

  const remaining = computeRemainingBudgetMs(opts);
  if (remaining !== null && remaining <= 0) {
    return {
      ok: false,
      error: "TIMEOUT",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      reason: "Wall-clock timeout budget exceeded before subagent delegation.",
    };
  }

  if (typeof opts?.delegateHandler !== "function") {
    return {
      ok: false,
      denied: true,
      error: "DELEGATION_HANDLER_UNAVAILABLE",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      reason: "No host delegation handler is configured for invoke_subagent.",
    };
  }

  const workspaceRoot = path.resolve(typeof cwd === "string" && cwd.trim() ? cwd : process.cwd());
  let delegateResult;
  try {
    delegateResult = await opts.delegateHandler({
      callerRole: normalizedRole,
      targetRole,
      task,
      packet: childPacket,
      escalate: Boolean(args.escalate),
      cwd: workspaceRoot,
      deadlineMs: opts?.deadlineMs,
      timeoutMs: remaining !== null ? Math.max(1, remaining) : undefined,
      delegationChain: [...activeChain, targetRole],
      maxDelegationDepth: maxDepth,
      env: opts?.env,
    });
  } catch (err) {
    if (err?.code === "LEDGER_INTEGRITY" || err?.name === "LedgerIntegrityError") {
      throw err;
    }
    return {
      ok: false,
      error: err?.error || err?.code || "DELEGATION_FAILED",
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      reason: err?.message ?? String(err),
    };
  }

  if (!delegateResult || typeof delegateResult !== "object" || Array.isArray(delegateResult)) {
    return {
      ok: true,
      tool: "invoke_subagent",
      role: normalizedRole,
      target_role: targetRole,
      result: delegateResult,
    };
  }

  return {
    ...delegateResult,
    ok: delegateResult.ok !== false,
    tool: "invoke_subagent",
    role: normalizedRole,
    target_role: targetRole,
  };
}

/**
 * Validates and executes a single Google AI Studio `functionCall` object
 * (`{ name, args }`) strictly under `ROLE_AUTHORITY_TABLE` and NTG's universal
 * Python pre-tool guards (`hooks/shell-safety-guard.py` + `hooks/zen-shell-guard.py`
 * when role is `'zen'`). Always fails closed and redacts API keys from outputs.
 */
export async function executeStudioToolCall(role, functionCall, opts = {}) {
  const rawToolName =
    functionCall && typeof functionCall.name === "string" ? functionCall.name.trim() : "";
  const resolved = lookupRoleAuthority(role);

  if (!resolved) {
    return redactStructuredValue(
      {
        ok: false,
        denied: true,
        error: "ROLE_AUTHORITY_DENIED",
        tool: rawToolName || "unknown",
        role: typeof role === "string" ? role : String(role ?? ""),
        reason: `Unknown role "${String(role)}" is not permitted to invoke tools.`,
      },
      opts
    );
  }

  const normalizedRole = resolved.role;
  if (!isStudioSupportedRole(normalizedRole)) {
    return redactStructuredValue(
      {
        ok: false,
        denied: true,
        error: "STUDIO_ROLE_UNSUPPORTED",
        tool: rawToolName || "unknown",
        role: normalizedRole,
        reason: `Role "${normalizedRole}" requires isolated desktop/MCP execution and is not supported on the google-ai-studio provider.`,
      },
      opts
    );
  }
  if (!rawToolName || !STUDIO_TOOL_NAMES.includes(rawToolName)) {
    return redactStructuredValue(
      {
        ok: false,
        denied: true,
        error: "UNKNOWN_TOOL",
        tool: rawToolName || "unknown",
        role: normalizedRole,
        reason: `Tool "${rawToolName || "unknown"}" is not a supported Studio workspace tool.`,
      },
      opts
    );
  }

  if (!isToolAllowedForRole(normalizedRole, rawToolName)) {
    return redactStructuredValue(
      {
        ok: false,
        denied: true,
        error: "ROLE_AUTHORITY_DENIED",
        tool: rawToolName,
        role: normalizedRole,
        reason: `Role "${normalizedRole}" is not authorized by ROLE_AUTHORITY_TABLE to invoke "${rawToolName}".`,
      },
      opts
    );
  }

  const args =
    functionCall && functionCall.args && typeof functionCall.args === "object" && !Array.isArray(functionCall.args)
      ? functionCall.args
      : {};
  const cwd = opts?.cwd;

  let result;
  switch (rawToolName) {
    case "read_file":
      result = execReadFile(args, cwd, opts);
      break;
    case "list_dir":
      result = execListDir(args, cwd, opts);
      break;
    case "write_file":
      result = execWriteFile(normalizedRole, args, cwd, opts);
      break;
    case "edit_file":
      result = execEditFile(normalizedRole, args, cwd, opts);
      break;
    case "run_command":
      result = execRunCommand(normalizedRole, args, cwd, opts);
      break;
    case "invoke_subagent":
      result = await execInvokeSubagent(normalizedRole, args, cwd, opts);
      break;
    default:
      result = {
        ok: false,
        denied: true,
        error: "UNKNOWN_TOOL",
        tool: rawToolName,
        role: normalizedRole,
        reason: `Unsupported tool "${rawToolName}".`,
      };
  }

  return redactStructuredValue(result, opts);
}
