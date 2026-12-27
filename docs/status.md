# Status

[한국어](ko/status.md) · [Usage](usage.md) · [Internals](internals.md)

- **Native Gravity**: 2.2.0
- **Status**: NTG 2.0 (Season 2). See the [organization chart](architecture.md).
- **Compatibility**:
  - Host `agy models` surface verified (AGY 1.5.23: `gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`)

The [Versioning Policy](versioning.md) defines the version rules and lifecycle stages.

## What works today (NTG 2.0)

- **Ordinary work** stays in the current conversation: edits and tests, no ledger, independent verdict or automatic resume.
- **Reviewed work** uses `begin` and `submit` in that conversation. Only risky or escalated milestones require Halo.
- **Unattended work** uses Bobcat for implementation, report recovery and repair. Halo is mandatory on L and every M milestone, conditional on S. Zen judges the finished S/M result once, and L only on escalation. Early mistakes may surface later. Old ledgers keep their previous roles and gates.
- **Authority-decoupled `ModelRouter`:** `src/core/model-router.mjs` routes capability dynamically (`Gemini 4 Neon Medium` -> `Gemini 4 Carbon Medium` for Steamroller, `Gemini 4 Carbon High` for Piledriver, `Gemini 4 Carbon` fallbacks for Zen/Navi, excluding `gemini-pro-orchestrator-g1-pro` and `gemini-pro-orchestrator-neon`) while forbidding any expansion of immutable role permissions.
- Each NTG role has an allowlist. Bobcat can read and search, edit without shell, or use guarded commands depending on the assignment.
- **Tactical & Material replanning + 1.x compatibility:** `LedgerKernel` increments `plan_version` and marks all prior Zen `GO` and Halo reviews `STALE` on both Tactical and Material replans, manages owner-token locks (`src/core/lock-manager.mjs`), enforces orchestration recovery safety caps (`max_recovery_retries = 3`), and preserves 1.x `.ntg/ledger.json`, `plan.json`, and `plugin.json` round-trips (`src/core/v1-compat.mjs`).
- For Studio defaults, access and quota replay rules see [Usage](usage.md). Navi requires native execution.

## Limits and known boundaries

- **Deterministic offline coverage vs. live `agy` runs:** The offline JS and Python test suites mock model calls cleanly (`SKIP_LIVE_TESTS=1`); full live end-to-end agent runs require explicit opt-in (`NTG_LIVE_TESTS=1`) and active `agy` model quota.
- **Linux crash recovery:** PID+token orphan executor cleanup (`ntg-vnext recover`) uses Linux `/proc` and Python `os.pidfd_open`. Only one supervisor session may own `.ntg/ledger.json.lock` at a time.
- For NTG-launched roles, `hooks.json` sends every PreToolUse call to `hooks/shell-safety-guard.py`. Its role and Bobcat access lists deny unlisted and unknown tools, including `run_workflow` and `swarm`. Agent `tools:` metadata does not constrain `agy -p`. The owner’s unscoped conversation keeps its tools: `run_workflow` is not checked for protected files such as `.ntg/ledger.json`. The permission hooks return a denial on internal exceptions. If a user or workspace hook crashes, times out or cannot start (for example, missing `python3`), AGY can still execute the tool.
- Windows telemetry locking has a simulated test, not a native Windows run. The Antigravity App and IDE have not been tested here.

## Live & Deterministic Validation

Deterministic offline suites (`SKIP_LIVE_TESTS=1 node --test tests/*.mjs` + `python3 -m unittest discover -s tests -p 'test_*.py' -v`) cover:

- `ModelRouter` slug resolution, session catalog caching, excluded orchestrator default check, and `AuthorityExpansionError` enforcement (`tests/test_model_router.mjs`, `tests/test_runner_spike.mjs`)
- `LedgerKernel`, `LightweightLog`, owner-token `lock-manager`, Halo freshness/staleness binding, tactical/material replanning, and 1.x `.ntg/ledger.json` / `plan.json` / `plugin.json` round-trip compatibility (`tests/test_ledger.mjs`, `tests/test_ledger_guard.mjs`, `tests/test_v1_compat_roundtrip.mjs`)
- Universal `hooks/shell-safety-guard.py`, `hooks/zen-shell-guard.py`, `hooks/telemetry-guard.py`, and Model-Aware Harness Layers 1–3 including Hydrogen-scoped `agent-lib-snaps` local skill attachment (`tests/test_shell_safety_guard.py`, `tests/test_zen_shell_guard.py`, `tests/test_telemetry_guard.py`, `tests/test_harness.mjs`)
- `SteamrollerController`, `TrackRunner`, `MinimalSpine`/`SteamrollerSpine`, and `ntg-vnext` runtime/CLI transitions (`tests/test_spine.mjs`, `tests/test_ntg_vnext.mjs`)
- Google AI Studio per-role model config, guarded `functionDeclarations`/`functionCall` tool adapter, direct `studio-runner` credential redaction, and hybrid AGY quota failover (`tests/test_studio_config.mjs`, `tests/test_studio_tool_adapter.mjs`, `tests/test_studio_runner.mjs`)
- Direct submissions, integrated review and actual hook registrations (`tests/test_direct_submission.mjs`, `tests/test_final_gate.mjs`, `tests/test_tool_allowlist.mjs`)

## Historical baseline records (1.x pre-Season 2)

Pre-2.0 validation records on AGY 1.3.3/1.3.6 (retained in `.omo/evidence/`) documented the 1.x MinimalSpine activation, temporary Excavator headless bridge prior to Season 2 retirement, and initial Instinct `NEEDS_ALT` live probes. In NTG 2.0, `Excavator` and `hooks/budget-guard.py` are permanently removed.
