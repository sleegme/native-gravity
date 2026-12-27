# Internals (NTG 2.0)

Implementation reference for maintainers. It covers NTG 2.0 module boundaries, model routing, ledger locking, safety hooks, telemetry, and release verification. For everyday use, read [Usage](usage.md); for design overview, read [Architecture](architecture.md). The canonical Season 2 specification is [specs/ntg-2.0-architecture-contract.md](specs/ntg-2.0-architecture-contract.md).

## Core & Runtime Architecture

See the [organization chart](architecture.md). `SteamrollerController` and `TrackRunner` use the role policy in `ModelRouter`. Track L writes `LightweightLog`; durable work uses `LedgerKernel`. For clear, bounded work without an existing ledger or a separate review or execution request, edit and test in this conversation. There is no ledger, independent verdict or automatic resume. Clarify uncertain scope and get permission for destructive actions. For reviewed work, approve a plan, initialize the ledger, use `begin` before edits and `submit` afterward. Halo is required only for risky or explicitly escalated submissions.

Read-only Bobcat, Halo, Piledriver and Instinct can use `run_command` for bounded searches (`ls`, `rg --files`, grep and allowlisted Git inspection), not tests or writes. `no_shell` and report recovery cannot run commands. A user-selected implementation assignment uses full Bobcat instead.

Official AGY children are the default for interactive direct Bobcat, Strix Halo and Piledriver calls when `NTG_SUBAGENTS` is unset and the provider is `agy`. An explicit list permits only listed roles; an empty value opts out. Studio, `auto`, unattended runs and Navi retain their routes. A Stop receipt and the child transcript are local evidence, not protection against a same-user rewrite.

The first eligible AGY `begin` resolves `agy_cli_available` once per ledger. New ledgers start with `null`; the five-second `agy --version` probe replaces it with a boolean. An unstamped package can register using the same successful probe. Older ledgers without the field reuse a recorded direct-session decision if present, otherwise remain unprobed. Neither `status` nor later milestones repeat the check or notice.

On failure, that `begin` emits “Install the agy CLI to use Zen with Sonnet 5.5 High.” once on stderr. Instinct is `SKIPPED`; Zen records `official-subagent`, `agy-cli-unavailable`, `gemini-4-carbon-high`. With the CLI available both roles retain their native routes. A failed official attempt never replays through the CLI. `review --review-id ID --conversation-id CHILD` checks the child registration, Stop, prompt, model, transcript and verdict bindings before applying the gate.

`status` projects the last non-planning Track L record from `lightweight-runs.jsonl` without saving a ledger transition. Older entries without ledger identity are directory-scoped; unrecorded fields stay unknown.

### Guarded Git reads and Git LFS

`git_helpers_disabled` in `hooks/zen-shell-guard.py` checks included key names, then requests `--show-scope` for Git LFS. It accepts only `filter.lfs.clean = git-lfs clean -- %f`, `filter.lfs.smudge = git-lfs smudge -- %f`, `filter.lfs.process = git-lfs filter-process`, and `filter.lfs.required = true`. Each occurrence, including overridden duplicates, must have `system` or `global` scope. Missing or unparseable scope fails closed. An `include` inherits its caller’s scope. A repository could otherwise select executable commands during read-only review, so `local`, `worktree` and repository-included definitions never qualify, even if identical. All other filters and helpers remain denied, including `core.fsmonitor`, `diff.external`, nonstandard `core.pager` and `credential.helper`. Transcript replay applies the same check.

- **State ownership:** Controller and kernel APIs own authoritative records. Do not write protected state through model tools.
- **Owner-token ledger lock:** `src/core/lock-manager.mjs` writes `<pid>\ntoken:<uuid>\n` exclusively via `O_CREAT | O_EXCL` (`wx`), tracks active owner tokens in-process, and validates dead-owner PIDs before stale-lock recovery (`breakStaleLedgerLock` uses `parseLockFileContent`).

## Role Ownership & Model Policy (`src/core/model-router.mjs`)

| Role | Policy Model (Effort) | Authority / Capability |
|---|---|---|
| `steamroller` | `Gemini 4 Neon (Medium)` -> `Gemini 4 Carbon (Medium)` (`gemini-pro-orchestrator-g1-pro`, `gemini-pro-orchestrator-neon` excluded) | Control-plane supervisor, Track L/S/M router, sole ledger writer |
| `piledriver` | `Gemini 4 Carbon (High)` | `READ_ONLY` bounded architecture, planning, tactical/material replan advisor |
| `strix-halo` | Neon Medium or High | Read-only local review, requested by the controller |
| `bobcat` | Hydrogen Low | `read_only` for discovery or `no_shell` for mechanical edits |
| `bobcat` | Hydrogen Medium or Neon High for hard repairs | `full`: implementation, tests, guarded commands and repair; never delegates |
| `zen` | `Claude Sonnet 5.5 (High)` (`Gemini 4 Carbon High` quota fallback) | Independent non-mutating summative verifier (`NTG_ACTIVE_ROLE=zen`); `GO \| NO-GO` |
| `instinct` | `Claude Opus 5.5 (Low)` (`Claude Opus 5.5 High` on escalation) | `READ_ONLY` alternate causal framing (`NEEDS_ALT`) and second-leg recovery advisory |
| `navi` | `Gemini 4 Neon (Medium)` (experimental; `Gemini 4 Carbon Medium` legacy fallback) | Isolated Linux desktop leaf using private per-process `HOME` with `cu` MCP (`NEEDS_CONFIRMATION`) |

Excavator and hard call-count blocking are retired. New durable ledgers record `bobcat-final-gate-v1` in `execution_policy`. Unmarked ledgers keep their old roles (Bulldozer, Jaguar and Puma) and per-milestone Zen procedure. Do not migrate them on resume.

## Track Gates, Digest Binding & Replanning

- **Track L (`HALO_LIGHTWEIGHT`):** Requires a fresh Strix Halo `ACCEPT` bound to `candidate_id_or_run_id`, `reviewed_diff_digest`, `acceptance_criteria_digest`, `plan_version`, and `evidence_basis`. Zen is omitted by default unless Steamroller escalates for high risk.
- **Halo records:** The reviewer echoes the first four fields and supplies independent, nonempty `evidence_basis`. The host stores that response field as `reviewer_observations`. The stored `evidence_basis` comes from the request, not the reviewer. Changed candidate evidence invalidates the receipt. Old records are never rebound.
- **Durable gates:** Unattended S uses conditional Halo; M needs fresh ACCEPT on each milestone. `accepted_results` stages integrated work. `finalGateRequest` checks the plan and fingerprints before one Zen verdict covers every criterion. A changed file invalidates completion. Early defects can surface later.
- **Tactical & Material Replans:** Both increment `plan_version` and mark all prior Zen `GO` and Halo verdicts `STALE` in `LedgerKernel` so retained milestones undergo fresh current-version review in dependency order.
- **Recovery:** Preserve the first direct baseline across rejection or `recover` for the same plan version. For interrupted unattended delivery Bobcat can restore only the report. The controller can consult Instinct and allows at most two automatic repair rounds; a repeated rejection reason stops the loop. This is separate from the kernel recovery limit.

## Universal Safety Guard, Zen Non-Mutation & Telemetry

- For NTG-launched roles, `hooks.json` sends every PreToolUse call to `hooks/shell-safety-guard.py`. Its role and Bobcat access lists deny unlisted and unknown tools, including `run_workflow` and `swarm`. Agent `tools:` metadata does not constrain `agy -p`. The owner’s unscoped conversation keeps its tools: `run_workflow` is not checked for protected files such as `.ntg/ledger.json`. The permission hooks return a denial on internal exceptions. If a user or workspace hook crashes, times out or cannot start (for example, missing `python3`), AGY can still execute the tool.
- **`hooks/zen-shell-guard.py`:** Enforces strict read-only command validation for Zen under both runner-injected `NTG_ACTIVE_ROLE=zen` and `NTG_ZEN_VERIFY=1`, rejecting compound/chained/redirection/mutation tricks.
- `hooks/telemetry-guard.py` records observations in `.ntg/telemetry.jsonl`. Pre/post state updates share a bounded lock (`flock` or Windows `msvcrt.locking`) and replace the state file atomically. Repetition alone never denies a call.

## Release & Compatibility Verification

Run the offline verification suites before release:

```bash
SKIP_LIVE_TESTS=1 node --test tests/*.mjs
python3 -m unittest discover -s tests -p 'test_*.py' -v
node scripts/sync-version.mjs --check
```

1.x backward compatibility (`ledger.json`, `plan.json`, `plugin.json` load -> operate -> save -> reload) is enforced by `src/core/v1-compat.mjs` and verified in `tests/test_v1_compat_roundtrip.mjs`. See [AGENTS.md](../AGENTS.md) and [Status](status.md) for current validation status.
