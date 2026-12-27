# Architecture (NTG 2.0)

[한국어](ko/architecture.md) · [Usage](usage.md) · [Internals](internals.md)

## Design intent

Steamroller takes the request. The controller and `LedgerKernel` own the order, evidence, recovery and resume for durable work. Specialists do not call each other.

The canonical Season 2 contract is [specs/ntg-2.0-architecture-contract.md](specs/ntg-2.0-architecture-contract.md) (superseding [specs/vnext-architecture-contract.md](specs/vnext-architecture-contract.md) on `feat/ntg-2.0.0`).

## Organization and execution paths

```text
/ntg → Steamroller
  Ordinary       Current conversation edits and tests → report
  Reviewed S/M   [begin → current conversation edits and tests → submit → checks → Halo if risky] × milestones → Zen
  Unattended     Controller requests planning advice from Piledriver when needed
    L            Bobcat → fresh Halo ACCEPT → Zen only if risk escalates
    S            Bobcat → checks → conditional Halo → Zen
    M            [Bobcat → checks → fresh Halo ACCEPT] × milestones → Zen
```

Arrows show order, not permission to delegate. Ordinary work has no ledger, independent verdict or automatic resume. Track L records `HALO_LIGHTWEIGHT` in `.ntg/lightweight-runs.jsonl`. After plan approval S/M uses `.ntg/ledger.json` (`ZEN_DURABLE`). Tactical replans change strategy; material changes require approval. Both invalidate old verdicts.

Halo acceptance lets the next unattended M milestone start. Zen reviews all criteria against the integrated files once at the end. An early mistake may be found later. A fixable rejection identifies the affected milestones; the controller obtains new checks and required reviews after repair. If only the gate is pending, resume without repeating implementation.

New durable ledgers record `bobcat-final-gate-v1` in `execution_policy`. Unmarked ledgers keep their old roles (Bulldozer, Jaguar and Puma) and per-milestone Zen procedure. Do not migrate them on resume.

## Authority vs. capability decoupling

`ModelRouter` can change the model, not the authority of a role.

- **Steamroller** (`Gemini 4 Neon Medium -> Gemini 4 Carbon Medium`; orchestrator slugs `gemini-pro-orchestrator-g1-pro` and `gemini-pro-orchestrator-neon` excluded from default routing): supervisor and ledger owner.
- **Piledriver** (`Gemini 4 Carbon High`, `READ_ONLY`): bounded architecture, planning, and replan advice (`NEEDS_DEEP`).
- **Bobcat** is the only implementation worker. Discovery uses `read_only`, mechanical edits use `no_shell` (both Hydrogen Low), and `full` permits general guarded commands (Hydrogen Medium). Difficult repairs can use Neon High without gaining permissions. After interruption, Bobcat can restore just the report.
- **Strix Halo** (Neon Medium or High) checks local evidence without editing. Only the controller requests this review for new work.
- **Instinct** (`Claude Opus 5.5 Low` / escalated `Claude Opus 5.5 High`, `READ_ONLY`): on-demand alternate framing (`NEEDS_ALT`) and second-leg recovery advisor.
- **Zen** (`Claude Sonnet 5.5 High` with `Gemini 4 Carbon High` quota fallback): independent final reviewer. `NTG_ACTIVE_ROLE=zen` permits only allowlisted read-only verification commands and blocks file edits and mutating commands.
- **Navi** (`Gemini 4 Neon Medium` experimental / `Gemini 4 Carbon Medium` legacy fallback): isolated Linux desktop leaf running in a private `HOME` with `cu` MCP (`NEEDS_CONFIRMATION` for external/irreversible effects).

## Model-Aware Harness, Safety & Telemetry

The harness supplies calibration, role guidance and context. Telemetry records observations, not permissions. For NTG-launched roles, `hooks.json` sends every PreToolUse call to `hooks/shell-safety-guard.py`. Its role and Bobcat access lists deny unlisted and unknown tools, including `run_workflow` and `swarm`. Agent `tools:` metadata does not constrain `agy -p`. The owner’s unscoped conversation keeps its tools: `run_workflow` is not checked for protected files such as `.ntg/ledger.json`. The permission hooks return a denial on internal exceptions. If a user or workspace hook crashes, times out or cannot start (for example, missing `python3`), AGY can still execute the tool.

Read-only Bobcat, Halo, Piledriver and Instinct can use `run_command` for bounded searches (`ls`, `rg --files`, grep and allowlisted Git inspection), not tests or writes. `no_shell` and report recovery cannot run commands. A user-selected implementation assignment uses full Bobcat instead.

Official AGY children are the default for interactive direct Bobcat, Strix Halo and Piledriver calls when `NTG_SUBAGENTS` is unset and the provider is `agy`. Only interactive work inside a new direct session uses these calls. Set `NTG_SUBAGENTS` before starting AGY to a comma-separated list to opt in only individually checked roles, or set it to an empty string to opt out and keep `agy --print` routing. Explicit `google-ai-studio` routing stays on Studio; `auto` may route to `agy --print` (or Studio) instead of official children. If an official call is unavailable or fails, NTG reports an actionable error and never falls back to `agy --print`; unattended runs, Zen, Instinct and Navi keep their existing execution paths. Hook registration identifies roles; an unknown child is not treated as an NTG role and cannot supply a verified review. A Stop receipt and the child transcript are local evidence, not protection against a same-user rewrite.

For exact APIs, lock protocols, and test gates, see [Internals](internals.md) and [Status](status.md).
