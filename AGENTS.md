# Working on Native Gravity (NTG 2.0 / Season 2)

## Product and governing specification

Build Native Gravity 2.0 (Season 2) as a clean, Antigravity-native autonomous LLM orchestration plugin centered on interactive **Steamroller** + **`LedgerKernel`** (`src/core/ledger-kernel.mjs`) and **`LightweightLog`** (`src/core/lightweight-log.mjs`), replacing the 1.x `MinimalSpine` execution flow while preserving 1.x `.ntg/ledger.json`, `plan.json`, `plugin.json`, and `/ntg` UX compatibility (`src/core/v1-compat.mjs`).

Consult `docs/specs/ntg-2.0-architecture-contract.md` as the canonical Season 2 architecture contract (`docs/specs/vnext-architecture-contract.md` is superseded on `feat/ntg-2.0.0`). Both `rules/harness.md` and `rules/orchestration.md` govern runtime behavior.

## Who owns what


Read-only Bobcat, Halo, Piledriver and Instinct can use `run_command` for bounded searches (`ls`, `rg --files`, grep and allowlisted Git inspection), not tests or writes. `no_shell` and report recovery cannot run commands. A user-selected implementation assignment uses full Bobcat instead.

Official AGY children are the default for interactive direct Bobcat, Strix Halo and Piledriver calls when `NTG_SUBAGENTS` is unset and the provider is `agy`. Only interactive work inside a new direct session uses these calls. Set `NTG_SUBAGENTS` before starting AGY to a comma-separated list to opt in only individually checked roles, or set it to an empty string to opt out and keep `agy --print` routing. Explicit `google-ai-studio` routing stays on Studio; `auto` may route to `agy --print` (or Studio) instead of official children. If an official call is unavailable or fails, NTG reports an actionable error and never falls back to `agy --print`; unattended runs, Zen, Instinct and Navi keep their existing execution paths. Hook registration identifies roles; an unknown child is not treated as an NTG role and cannot supply a verified review. A Stop receipt and the child transcript are local evidence, not protection against a same-user rewrite.
Start user work through `/ntg` (`skills/ntg/SKILL.md` -> `scripts/ntg-command.mjs`) or `ntg-vnext`.
`src/runtime/steamroller-controller.mjs`, `src/runtime/track-runner.mjs`, `scripts/ntg-vnext.mjs`, `scripts/runner.mjs`, and `scripts/studio-runner.mjs` drive the interactive Steamroller control plane using `src/core/model-router.mjs`, `src/core/studio-config.mjs`, `src/core/studio-tool-adapter.mjs`, `src/core/ledger-kernel.mjs`, `src/core/lightweight-log.mjs`, and `src/harness/`.

**Steamroller** (Gemini 4 Neon Medium → Gemini 4 Carbon Medium; exclude `gemini-pro-orchestrator-g1-pro` and `gemini-pro-orchestrator-neon`) supervises the [execution paths](docs/architecture.md). For clear, bounded work without an existing ledger or a separate review or execution request, edit and test in this conversation. There is no ledger, independent verdict or automatic resume. Clarify uncertain scope and get permission for destructive actions. For reviewed work, approve a plan, initialize the ledger, use `begin` before edits and `submit` afterward. Halo is required only for risky or explicitly escalated submissions.

**Piledriver** (Gemini 4 Carbon High, `READ_ONLY`) supplies bounded proposals for milestone graphs, architecture, ambiguity, Tactical/Material replans, and `NEEDS_DEEP` trade-offs, plus **selective initial advisory planning per `plan_version`** (`--piledriver auto|always|never`, default `auto`: skips bounded, clear single-milestone Track S and Track L tasks; invokes for Track M, multi-milestone/dependency plans, high-risk/architectural/ambiguous tasks, or explicit `always` / `requireInitialPlanning: true`). Both `COMPLETED` (invoked) and `SKIPPED` outcomes are recorded with explicit `invoked` boolean, `decision_reason`, `decision_signals`, and `adopted: false` in `LedgerKernel` (`evidence.initial_planning[plan_version]`) and `LightweightLog` (`PLANNING_COMPLETED` / `PLANNING_SKIPPED`), making resumes, retries, and subsequent milestones idempotent per `plan_version` while re-evaluating on Tactical/Material Replan (new `plan_version`). When invoked, unavailability of Carbon High fails closed with `PILEDRIVER_PLANNING_UNAVAILABLE`; skipping initial planning preserves the `NEEDS_DEEP` escalation path. It cannot edit files, run tests, delegate, or adopt plans.

**Bobcat** is the only implementation worker for new assignments. The controller can request report-only recovery after interruption, consult Instinct on repeated failure and run up to two automatic repair rounds. Stop on a repeated reason or if one worker cannot handle the scope. New durable ledgers record `bobcat-final-gate-v1` in `execution_policy`. Unmarked ledgers keep their old roles (Bulldozer, Jaguar and Puma) and per-milestone Zen procedure. Do not migrate them on resume.

**Instinct** (Claude Opus 5.5 Low) gives read-only alternative diagnoses.

**Strix Halo** reviews a specific result and evidence. The controller calls it, never Bobcat. ACCEPT authorizes local progress, not durable completion.

**Zen** (Claude Sonnet 5.5 High, with Gemini 4 Carbon High baseline quota fallback) is the independent non-mutating summative gate (`GO | NO-GO`), enforced across BOTH shell and file-mutation tools via runner-injected `NTG_ACTIVE_ROLE=zen` (`hooks/shell-safety-guard.py` and `hooks/zen-shell-guard.py`). Halo `ACCEPT` (`HALO_LIGHTWEIGHT` on Track L) and Zen `GO` (`ZEN_DURABLE` on Track S/M and escalated high-risk tasks) are strictly separated and never substituted for each other.

**Navi** (Gemini 4 Neon Medium experimental, with reversion to Gemini 4 Carbon Medium via `NTG_NAVI_EXPERIMENTAL_NEON=0` or `legacyFallback: true`) remains Steamroller's isolated Linux desktop leaf using a private per-process HOME with only the `cu` MCP server (`NEEDS_CONFIRMATION` before external/irreversible actions).

**Excavator is completely retired.** Neither `agents/excavator.md` nor `scripts/excavator-agy.mjs` nor `hooks/excavator-shell-guard.py` exists in NTG 2.0.

## Specialist selection & dynamic routing

| Need | Recipient | Model Policy | Authority |
|---|---|---|---|
| Discovery | Bobcat `read_only` | Gemini 4 Hydrogen Low | Read files and search |
| Mechanical edits | Bobcat `no_shell` | Gemini 4 Hydrogen Low | Bounded edits, no commands |
| Implementation and repair | Bobcat `full` | Gemini 4 Hydrogen Medium; Gemini 4 Neon High for hard repairs | Bounded edits and guarded commands, no delegation |
| Local review | Strix Halo | Gemini 4 Neon Medium / High | Read-only |
| Planning, architecture, replan / `NEEDS_DEEP` advice | **Piledriver** | Gemini 4 Carbon High | `READ_ONLY` advisory |
| Alternate causal framing (`NEEDS_ALT`) & second-leg recovery | **Instinct** | Claude Opus 5.5 Low | `READ_ONLY` advisory |
| Independent summative verification | **Zen** | Claude Sonnet 5.5 High (Carbon High fallback) | Non-mutating verification (`NTG_ACTIVE_ROLE=zen`) |
| Isolated Linux desktop observation/interaction | **Navi** | Gemini 4 Neon Medium (Experimental; Carbon Medium fallback) | Private HOME `cu` MCP leaf |

Model changes do not expand authority. Stop and ask rather than fan out or widen access.

## Google AI Studio Provider & Safe Failover (v2.2.0)

- **Provider selection (`src/core/studio-config.mjs`, `src/core/model-router.mjs`, `scripts/runner.mjs`, `scripts/ntg-vnext.mjs`, `scripts/ntg-command.mjs`, `src/runtime/steamroller-controller.mjs`, `src/runtime/track-runner.mjs`):** Supports `agy` (default), `google-ai-studio`, and `auto` via `--provider <agy|google-ai-studio|auto>`, `NTG_PROVIDER`, or programmatic `opts.provider`. Invalid values fail closed with `UNKNOWN_PROVIDER`.
- **Credentials & API key redaction:** Reads `GOOGLE_AI_STUDIO_API_KEY` (primary) or `GOOGLE_API_KEY` (fallback) and sends the key only as the `?key=` query parameter to `https://generativelanguage.googleapis.com/v1beta`. `redactStudioKey` and `redactStructuredValue` redact both raw and URL-encoded keys across all results, errors, `stderr` (before truncation), tool outputs, logs, telemetry, and ledger state.
- **Per-role Studio defaults (`STUDIO_ROLE_DEFAULT_MODELS`) & 8-level precedence:** Defaults map `gemini-2.5-pro` (`steamroller`, `piledriver`, legacy `bulldozer`, `strix-halo`, `zen`, `instinct`), `gemini-2.5-flash` (`bobcat`), and `gemini-2.5-flash-lite` (restricted Bobcat; legacy `jaguar`, `puma`). `navi` (`STUDIO_UNSUPPORTED_ROLES`) requires isolated desktop/MCP execution (`cu` MCP + private HOME) and fails closed (`STUDIO_ROLE_UNSUPPORTED`) on `google-ai-studio`. Resolution precedence: (1) explicit `opts.studioModel`/`opts.model`/`opts.modelOverride`, (2) `NTG_STUDIO_MODEL_<ROLE>`, (3) per-role entry in `NTG_STUDIO_MODELS_JSON`, (4) `NTG_STUDIO_MODEL`, (5) `"default"`/`"*"` in `NTG_STUDIO_MODELS_JSON`, (6) per-role entry in `.ntg/studio-models.json` (or `NTG_STUDIO_CONFIG_PATH`), (7) `"default"`/`"*"` in the config file, (8) built-in `STUDIO_ROLE_DEFAULT_MODELS[role]`.
- `src/core/studio-tool-adapter.mjs` filters declarations and validates calls with role and assignment authority. Mutation and shell requests pass the Python guards. Bobcat has no delegation tools.
- **Pre-invocation AGY catalog fallback vs. post-launch runtime AGY quota failover:**
  - *Pre-invocation AGY catalog/slug unavailability (`--provider auto` only, before any AGY subprocess runs):* When AGY catalog/slug discovery fails with `UnresolvedModelSlugError` (excluding `EXCLUDED_MODEL`, `INVALID_OVERRIDE`, `AGY_REFUSED_UNDER_NODE_TEST`, and `AuthorityExpansionError`) and a Studio API key is configured, no AGY subprocess has executed yet (no replay risk), so `resolveRouteForProvider()`, `invoke()`, `nativeSpecialist()`, and `nativeZen()` route directly to `google-ai-studio` for any Studio-supported role (`isStudioSupportedRole`, excluding `navi`) with `provider: "google-ai-studio"`, `fallback_from: "agy"`, and `fallback_reason` (no `fallback_from_slug`; `studioFallback: true` alone does not trigger this pre-invocation path).
  - After launch, only strictly read-only, side-effect-free roles (including `read_only` Bobcat) qualify for transparent quota replay. Others require a state-aware handoff.

## Track verification & replanning

- **Track L** (`HALO_LIGHTWEIGHT` in `.ntg/lightweight-runs.jsonl`): Halo `REQUIRED`, Zen `OMITTED` by default (Steamroller escalates high-risk tasks to Zen).
- **Track S** (`ZEN_DURABLE` in `.ntg/ledger.json`): Halo `CONDITIONAL`, Zen `REQUIRED`. 1x initial plain-language approval on normal path (Material Replan and confirmation gates require re-approval).
- **Track M** (`ZEN_DURABLE`): unattended execution requires fresh Halo ACCEPT on every milestone. The controller orders work through `LedgerKernel`, runs deterministic checks, requests Halo, records results and resumes. Zen never edits. It judges the finished result once against all criteria. A fresh GO must match the plan version and current file fingerprints. Early mistakes may surface later. A fixable rejection sends the affected work back for repair and fresh checks, required Halo and a new final review.
- **Tactical Replan**: Autonomously adopted by Steamroller when execution strategy/scope/remaining milestones change without altering user-approved goal, acceptance criteria, or invariants. Increments `plan_version` and marks **all** existing Zen `GO` verdicts (and prior Halo receipts) `STALE` for full revalidation.
- **Material Replan**: Alters goal, acceptance criteria, decision invariants, or destructive scope; requires explicit user re-approval, increments `plan_version`, and marks all prior Zen `GO` verdicts and Halo receipts `STALE`.

## Model-Aware Harness, telemetry & universal safety guard

- The harness combines calibration, role directives and context digests. Restricted Bobcat uses the lightweight harness.
- For NTG-launched roles, `hooks.json` sends every PreToolUse call to `hooks/shell-safety-guard.py`. Its role and Bobcat access lists deny unlisted and unknown tools, including `run_workflow` and `swarm`. Agent `tools:` metadata does not constrain `agy -p`. The owner’s unscoped conversation keeps its tools: `run_workflow` is not checked for protected files such as `.ntg/ledger.json`. The permission hooks return a denial on internal exceptions. If a user or workspace hook crashes, times out or cannot start (for example, missing `python3`), AGY can still execute the tool.
- **Observation-First Telemetry (`hooks/telemetry-guard.py`)**: Logs observations to `.ntg/telemetry.jsonl`. Legacy hard-count `hooks/budget-guard.py` blocking is completely removed. Repetition count is strictly a telemetry signal, never a count-only auto-block threshold, and remains separate from `LedgerKernel`'s orchestration-level recovery retry cap (default `3`).
- The guard checks shell and file-edit calls:
  - Blocks direct mutations to `.ntg/ledger.json`, `.ntg/ledger.json.lock`, `.ntg/lightweight-runs.jsonl`, `hooks.json`, `hooks/*.py`, and `plugin.json`.
  - Blocks edits by reviewers, advisors and read-only workers.
  - Blocks privilege-escalation (`sudo -S`, password loops, `su`, `pkexec`, localhost root SSH, shell-history mining), full-system upgrades, destructive mutations, and env/marker spoofing (`NTG_ACTIVE_ROLE`, `NTG_SUPERVISOR_PID`, `SKIP_LIVE_TESTS`).
  - Applies identically to mutating and shell Google AI Studio tool calls (`write_file`, `edit_file`, `run_command`) dispatched by `src/core/studio-tool-adapter.mjs` (plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`), while `read_file`/`list_dir` enforce `ROLE_AUTHORITY_TABLE` and canonical workspace-boundary containment, failing closed on denial, timeout, or malformed/non-zero exit.

## Evidence & release verification

- Classify statements as `OBSERVED`, `INFERRED`, or `UNKNOWN`. Inspect actual files and outputs before claiming satisfaction.
- Verify offline JS (`SKIP_LIVE_TESTS=1 node --test tests/*.mjs`) and Python (`python3 -m unittest discover -s tests -p 'test_*.py' -v`) suites without ambient live `agy` calls (`NTG_LIVE_TESTS=1` only for deliberate live probes).
- Verify 1.x `.ntg/ledger.json`, `plan.json`, and `plugin.json` compatibility via load -> operate -> save -> reload round-trip tests (`tests/test_v1_compat_roundtrip.mjs`).
