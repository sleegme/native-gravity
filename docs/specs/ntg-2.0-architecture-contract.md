# Native Gravity 2.0 (Season 2) Architecture Contract

> **Status:** Canonical NTG 2.0 (Season 2) specification (`PO_DECISIONS_AND_FINAL_CONSISTENCY_COMPLETE`)
> **Branch:** `feat/ntg-2.0.0` (baseline commit `32f0ada`)
> **Supersedes:** [vNext Architecture Contract](./vnext-architecture-contract.md) (1.x MinimalSpine flow)

This document is the canonical architecture contract for Native Gravity 2.0 (Season 2). All NTG 2.0 runtime code (`src/core/`, `src/harness/`, `src/runtime/`), agent definitions (`agents/`), hooks (`hooks/`, `hooks.json`), rules (`rules/`), and UX entry points (`skills/ntg/`, `scripts/`) are authored cleanly from this contract and `rules/harness.md`.

**Provenance Legend:**
- `PO_CONFIRMED` — Explicitly decided and locked by the Product Owner.
- `EXISTING_BASELINE_DEFAULT` — Retained baseline setting from vNext 1.x not overridden by PO.
- `DESIGN_DEFAULT` — Implementation/architecture default proposed within PO constraints.
- `HYPOTHESIS` — Empirical hypothesis requiring live probes or measurement.

---

## Table of Contents

1. [Hybrid Control Plane & Target Topology](#1-hybrid-control-plane--target-topology)
2. [Role Lineup, Model Routing & Authority Decoupling](#2-role-lineup-model-routing--authority-decoupling)
3. [Track Verification, Halo Binding & Replanning Policy](#3-track-verification-halo-binding--replanning-policy)
4. [LedgerKernel, LightweightLog & 1.x Compatibility](#4-ledgerkernel-lightweightlog--1x-compatibility)
5. [Model-Aware Harness & Observation-First Telemetry](#5-model-aware-harness--observation-first-telemetry)
6. [Universal Mutation Safety Guard](#6-universal-mutation-safety-guard)
7. [Simple `/ntg` User Entry Flow](#7-simple-ntg-user-entry-flow)
8. [Decision Invariants (`DI-NTG2-00` .. `DI-NTG2-08`)](#8-decision-invariants-di-ntg2-00--di-ntg2-08)

---

## 1. Hybrid Control Plane & Target Topology

NTG 2.0 replaces the 1.x `MinimalSpine` loop with a clean-room hybrid control plane: an **interactive AGY `Steamroller`** coupled with a thin deterministic **`LedgerKernel`** (`src/core/ledger-kernel.mjs`) and **`LightweightLog`** (`src/core/lightweight-log.mjs`).

See the [organization chart](../architecture.md). The controller orders work through `LedgerKernel`, runs deterministic checks, requests Halo, records results and resumes. Zen never edits. It judges the finished result once against all criteria. A fresh GO must match the plan version and current file fingerprints. Early mistakes may surface later. A fixable rejection sends the affected work back for repair and fresh checks, required Halo and a new final review.

Read-only Bobcat, Halo, Piledriver and Instinct can use `run_command` for bounded searches (`ls`, `rg --files`, grep and allowlisted Git inspection), not tests or writes. `no_shell` and report recovery cannot run commands. A user-selected implementation assignment uses full Bobcat instead.

Official AGY children are the default for interactive direct Bobcat, Strix Halo and Piledriver calls when `NTG_SUBAGENTS` is unset and the provider is `agy`. Only interactive work inside a new direct session uses these calls. Set `NTG_SUBAGENTS` before starting AGY to a comma-separated list to opt in only individually checked roles, or set it to an empty string to opt out and keep `agy --print` routing. Explicit `google-ai-studio` routing stays on Studio; `auto` may route to `agy --print` (or Studio) instead of official children. If an official call is unavailable or fails, NTG reports an actionable error and never falls back to `agy --print`; unattended runs, Zen, Instinct and Navi keep their existing execution paths. Hook registration identifies roles; an unknown child is not treated as an NTG role and cannot supply a verified review. A Stop receipt and the child transcript are local evidence, not protection against a same-user rewrite.

Excavator is retired. New durable ledgers record `bobcat-final-gate-v1` in `execution_policy`. Unmarked ledgers keep their old roles (Bulldozer, Jaguar and Puma) and per-milestone Zen procedure. Do not migrate them on resume.

---

## 2. Role Lineup, Model Routing & Authority Decoupling

### 2.1 Role & Model Catalog Policy (`ModelRouter`, `src/core/model-router.mjs`)

Model slugs are resolved dynamically against the installed AGY catalog (`agy models`), cached at session scope (#230), and fail closed if missing or ambiguous. Unreleased model slugs (such as `Carbon` or `Helix`) are never hardcoded.

| Role | Primary Model Policy | Fallback / Escalation | Provenance | Authority & Permissions |
|---|---|---|---|---|
| Steamroller | Gemini 4 Neon Medium | Carbon Medium; excludes `gemini-pro-orchestrator-g1-pro`, `gemini-pro-orchestrator-neon` | `PO_CONFIRMED` | Supervises the controller |
| Piledriver | Gemini 4 Carbon High | — | `PO_CONFIRMED` | Read-only planning advice |
| Bobcat | Gemini 4 Hydrogen Medium; Low for restricted work | Gemini 4 Neon High for hard repairs | `DESIGN_DEFAULT` escalation | Implementation, report recovery and repair; no delegation |
| Strix Halo | Gemini 4 Neon Medium | Neon High | `PO_CONFIRMED` | Read-only local review requested by the controller |
| Zen | Claude Sonnet 5.5 High | Carbon High quota fallback | `EXISTING_BASELINE_DEFAULT` fallback | Final gate only; `NTG_ACTIVE_ROLE=zen`, no edits or delegation |
| **Instinct** | `Claude Opus 5.5 (Low)` | Explicit escalation: `Claude Opus 5.5 (High)` | `PO_CONFIRMED` / `EXISTING_BASELINE_DEFAULT` | `READ_ONLY` autonomous on-demand alternate-framing advisor (search only; no edits, tests or delegation) |
| **Navi** | `Gemini 4 Neon (Medium)` (**Experimental**) | Legacy fallback (`legacyFallback: true` or `NTG_NAVI_EXPERIMENTAL_NEON=0`): `Gemini 4 Carbon (Medium)` | `PO_CONFIRMED` / `EXISTING_BASELINE_DEFAULT` | Isolated desktop GUI leaf via private HOME & `cu` MCP dispatcher (`NEEDS_CONFIRMATION` before external/irreversible actions) |

### 2.2 Capability vs. Authority Decoupling (`DI-NTG2-01`)

> **Hard Invariant:** Model routing controls **capability/intelligence only**. Steamroller may dynamically override a role's model (fail-closed against the installed AGY catalog), but dynamic model overrides **NEVER** expand a role's tool permissions, mutation authority, delegation authority, or verification requirements.

A restricted Bobcat assignment cannot widen its access. Stop for a scope decision when one worker cannot complete it.

### 2.3 Selective Initial Piledriver Planning & Runtime Quota Failover Scope (v2.1.2)

- **Selective initial Piledriver planning (`--piledriver <auto|always|never>`):** Replacing the v2.1.0 unconditional mandatory pass, each new `plan_version` evaluates initial planning policy (`auto` default: skips bounded, clear single-milestone Track S and Track L tasks; invokes one bounded `READ_ONLY` Piledriver advisory pass for Track M, multi-milestone/dependency plans, high-risk/architectural/ambiguous tasks, or explicit `always` / `requireInitialPlanning: true`; `never` skips initial planning). Both `COMPLETED` (invoked) and `SKIPPED` outcomes are persisted per `plan_version` with `invoked`, `decision_reason`, `decision_signals`, and `adopted: false` in `ledger.evidence.initial_planning[plan_version]` and Track L standalone `PLANNING_COMPLETED` / `PLANNING_SKIPPED` receipts (keyed by deterministic `(run_id, plan_version)`), preserving same-`plan_version` idempotency on resumes, retries, and subsequent milestones while re-evaluating after Tactical/Material replans (new `plan_version`). When invoked, interactive AGY Steamroller sessions review the advisory directly, headless CLI (`ntg-vnext`) applies the fail-closed supervisory gate (`inspectPlanningAdvisory` + optional `reviewPlanningAdvice`) halting with `NEEDS_REPLAN` (exit code `2`) on structured defects or blocking prose recommendations, and unavailability of both `Carbon High` and `Argon High` (or invalid advisory shape) fails closed (`PILEDRIVER_PLANNING_UNAVAILABLE`). Skipping initial planning never disables downstream `NEEDS_DEEP` escalation.
- **Runtime quota failover:** Only strictly read-only roles without effects, general shell or delegation (including `read_only` Bobcat) qualify for transparent quota replay. After launch, other roles need a state-aware handoff.

### 2.4 Google AI Studio Provider Integration, Model Mapping, Guarded Tool Calling & Safe Failover (v2.2.0)

NTG 2.2.0 adds a direct **Google AI Studio** execution lane (`src/core/studio-config.mjs`, `src/core/model-router.mjs`, `src/core/studio-tool-adapter.mjs`, `scripts/studio-runner.mjs`, `scripts/runner.mjs`, `scripts/ntg-vnext.mjs`, `scripts/ntg-command.mjs`, `src/runtime/steamroller-controller.mjs`, `src/runtime/track-runner.mjs`) alongside the default Antigravity (`agy`) harness while preserving every NTG 2.0/2.1 authority and verification invariant.

- **Provider selection & fail-closed validation:** Supported providers are `agy` (default), `google-ai-studio`, and `auto`, selected via `--provider <agy|google-ai-studio|auto>`, `NTG_PROVIDER`, or programmatic `opts.provider`. Unknown or invalid provider values fail closed with `UNKNOWN_PROVIDER`.
- **Cross-provider Capability vs. Authority Decoupling:** `resolveStudioRoute()` and `resolveRouteForProvider()` bind strictly to the immutable `ROLE_AUTHORITY_TABLE` and reject any authority-expansion fields with `AuthorityExpansionError`. Switching providers or overriding Studio models changes capability/intelligence only and never expands a role's tool permissions, mutation authority, delegation authority, or verification requirements.
- **Credentials & API key redaction:** Reads `GOOGLE_AI_STUDIO_API_KEY` (primary) or `GOOGLE_API_KEY` (fallback) and sends the credential solely as the `?key=` query parameter to `https://generativelanguage.googleapis.com/v1beta`. `redactStudioKey` and `redactStructuredValue` redact both raw and URL-encoded keys across all results, errors, `stderr` (before truncation), tool outputs, logs, telemetry, and persisted ledger state.
- **Per-role default model mapping (`STUDIO_ROLE_DEFAULT_MODELS`) & 8-level deterministic precedence:**
  - `gemini-2.5-pro`: `steamroller`, `piledriver`, legacy `bulldozer`, `strix-halo`, `zen`, `instinct`
  - `gemini-2.5-flash`: full Bobcat
  - `navi` (`STUDIO_UNSUPPORTED_ROLES`) requires isolated desktop/MCP execution (`cu` MCP + private HOME) and fails closed (`STUDIO_ROLE_UNSUPPORTED`) on `google-ai-studio`
  - `gemini-2.5-flash-lite`: restricted Bobcat and legacy Jaguar/Puma
  - Deterministic resolution order (`src/core/studio-config.mjs`):
    1. Explicit `opts.studioModel` / `opts.model` / `opts.modelOverride`
    2. Per-role environment variable `NTG_STUDIO_MODEL_<ROLE>` (e.g. `NTG_STUDIO_MODEL_STRIX_HALO`)
    3. Per-role entry in `NTG_STUDIO_MODELS_JSON`
    4. Global environment variable `NTG_STUDIO_MODEL`
    5. `"default"` / `"*"` entry in `NTG_STUDIO_MODELS_JSON`
    6. Per-role entry in `.ntg/studio-models.json` (or `NTG_STUDIO_CONFIG_PATH`)
    7. `"default"` / `"*"` entry in the config file
    8. Built-in `STUDIO_ROLE_DEFAULT_MODELS[role]`
- **Guarded tool-adapter function calling (`src/core/studio-tool-adapter.mjs`, `scripts/studio-runner.mjs`):** `studio-runner.mjs` never implements an unguarded standalone file or shell executor. When tool calling is enabled (`enableTools: true`, bounded multi-turn loop with `DEFAULT_MAX_TOOL_TURNS = 8` sharing a single wall-clock `deadlineMs` across turns, guards, commands, and delegations), Gemini `functionDeclarations` are filtered strictly from `ROLE_AUTHORITY_TABLE`:
  - `piledriver`, `strix-halo`, `read_only` Bobcat, `instinct`: `read_file`, `list_dir`, search-only `run_command`
  - `steamroller`: `read_file`, `list_dir`, `invoke_subagent` (Studio-supported `allowedDelegations`, excluding `navi`)
  - `navi`: unsupported on Studio (`STUDIO_ROLE_UNSUPPORTED`, fail-closed)
  - `no_shell` Bobcat: `read_file`, `list_dir`, `write_file`, `edit_file`
  - `zen`: `read_file`, `list_dir`, `run_command`
  - Full Bobcat: `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command`
  - Legacy `bulldozer`: `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command`, `invoke_subagent` (`["jaguar", "puma", "bobcat", "strix-halo"]`)
  Every `functionCall` is validated against `ROLE_AUTHORITY_TABLE` (with canonical workspace-boundary containment for `read_file`/`list_dir` and caller/recursion/depth bounds for `invoke_subagent`), and every mutating or shell `functionCall` (`write_file`, `edit_file`, `run_command`) passes through the real Python pre-tool guards (`hooks/shell-safety-guard.py`, plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`) before execution, failing closed on denial, timeout, or malformed/non-zero guard exit.
- **Pre-invocation AGY catalog fallback vs. post-launch runtime AGY quota failover:**
  - *Pre-invocation AGY catalog/slug unavailability (`--provider auto` only, before any AGY subprocess runs):* When AGY catalog/slug discovery fails with `UnresolvedModelSlugError` (excluding `EXCLUDED_MODEL`, `INVALID_OVERRIDE`, `AGY_REFUSED_UNDER_NODE_TEST`, and `AuthorityExpansionError`) and a Studio API key is configured, no AGY subprocess has executed yet (no replay risk), so `resolveRouteForProvider()`, `invoke()`, `nativeSpecialist()`, and `nativeZen()` route directly to `google-ai-studio` for any Studio-supported role (`isStudioSupportedRole`, excluding `navi`) with `provider: "google-ai-studio"`, `fallback_from: "agy"`, and `fallback_reason` (no `fallback_from_slug`; `studioFallback: true` alone does not trigger this pre-invocation path).
  - *Post-launch runtime AGY quota exhaustion (`--provider auto` or `studioFallback: true`):* When an already-invoked AGY call fails with `RESOURCE_EXHAUSTED` or `ARGON_QUOTA_EXHAUSTED` (and a Studio API key is configured):
    - Only strictly read-only roles without effects, general shell or delegation (including `read_only` Bobcat) qualify for transparent quota replay. After launch, other roles need a state-aware handoff.

---

## 3. Track Verification, Halo Binding & Replanning Policy

### 3.1 Tracks L / S / M

| Track | Use Case | Strix Halo Policy | Zen Policy | Persistence & Assurance Badge | Approval UX Policy |
|---|---|---|---|---|---|
| **Track L** (`Lightweight`) | Small, bounded, low-risk tasks | **REQUIRED** | **OMITTED by default** (Steamroller escalates to Zen if risk increases) | `.ntg/lightweight-runs.jsonl` (`HALO_LIGHTWEIGHT`) | `DESIGN_DEFAULT`: lightweight direct execution with mandatory Halo review; confirms before external/destructive actions or escalation to Track S/M |
| Track S | Unattended single milestone | Conditional; required for repairs | Once at the end | `ZEN_DURABLE` | Initial approval |
| Track M | Unattended multiple milestones | Fresh ACCEPT on each milestone before advancing | Once on the integrated result | `ZEN_DURABLE` | Initial approval |
| Reviewed S/M | Current conversation uses `begin` and `submit` | Only risky or escalated milestones | Once at the end | `ZEN_DURABLE` | Initial approval |

### 3.2 Strict Distinction Between Halo & Zen (`DI-NTG2-05`)

- `accepted_results` stages integrated candidates, not GO votes. `@final` binds all milestone criteria, accepted references, plan version and current file fingerprints. A pending final review can resume without reimplementation.
- **Halo `ACCEPT`** closes Track L (`HALO_LIGHTWEIGHT`) only when fresh and bound; it **never** substitutes for **Zen `GO`** on Track S/M or high-risk escalated work (`ZEN_DURABLE`).

### 3.3 Halo Review Binding & Staleness Invalidation

Every Halo review (`ReviewRequest` / `HaloReviewRecord`) binds to:
1. `candidate_id_or_run_id`
2. `reviewed_diff_digest` (code-computed digest of working tree / scope)
3. `acceptance_criteria_digest` (digest of milestone/task acceptance criteria)
4. `plan_version`
5. `evidence_basis` (the host's snapshot of submitted evidence). The reviewer echoes fields 1–4 and returns its own non-empty `evidence_basis`, recorded separately as `reviewer_observations`.

Any change to delivered files/diff digest, acceptance criteria, `plan_version` (Tactical or Material Replan), or evidence basis **immediately invalidates** prior Halo `ACCEPT` as `STALE`. Stale Halo receipts cannot close Track L or satisfy Track M gates.

### 3.4 Tactical Replan vs. Material Replan

- **Tactical Replan (`tacticalReplan`)**: Autonomously adopted by Steamroller (often with Piledriver advice) when execution strategy, scope boundaries, or remaining milestone structure changes without altering user-approved goal, acceptance criteria, or decision invariants. Increments `plan_version` monotonically and **marks ALL existing Zen `GO` verdicts (and prior-version Halo receipts) `STALE`**, requiring full Zen revalidation (unchanged code need not be rewritten, only re-verified).
- **Material Replan (`materialReplan`)**: Changes user-approved `goal`, weakens/modifies `acceptance_criteria`, alters `decision_invariants`, or adds destructive side effects. Requires **explicit user re-approval** before adoption, increments `plan_version`, and marks all prior Zen `GO` verdicts and Halo receipts `STALE`.

---

## 4. LedgerKernel, LightweightLog & 1.x Compatibility

- **Clean-room core (`src/core/`)**:
  - `src/core/ledger-kernel.mjs`: thin authoritative ledger engine for Track S/M (`AuthoritativeLedger` alias retained for compatibility), enforcing `#201 A1/A2/A3/A7` invariants (candidate separation on replan, owner-token lock verification/recovery, code-computed `delivered_tree_digest`, explicit `OBSERVED` blocker resolution, criterion-covered Zen `GO`, and orchestration-level recovery safety cap `max_recovery_retries = 3`).
  - `src/core/lock-manager.mjs`: owner-token-backed `.ntg/ledger.json.lock` acquisition, integrity verification, and safe stale-lock recovery.
  - `src/core/lightweight-log.mjs`: sole internal writer for `.ntg/lightweight-runs.jsonl` (`HALO_LIGHTWEIGHT` Track L records).
  - `src/core/v1-compat.mjs`: Compatibility Adapter preserving 1.x `.ntg/ledger.json`, `plan.json`, and `plugin.json` semantics across full `load -> operate -> save -> reload` round-trips (`tests/test_v1_compat_roundtrip.mjs`). Any protected data/config migration runs exclusively through `v1-compat.mjs`'s internal host-process APIs, never through model-facing tools.

---

## 5. Model-Aware Harness & Observation-First Telemetry

### 5.1 Three-Layer Model-Aware Harness (`src/harness/`)

Clean-room design inspired by GJC/OmO principles (zero code or prompt text copied):
1. **Layer 1 — Model-Common Calibration (`model-calibration.mjs`)**: Preserves each model family's native reasoning and delegation traits without behavioral homogenization; intervenes strictly on observed cross-model friction (evidence classification `OBSERVED`/`INFERRED`/`UNKNOWN`, explicit interface errors, no silent assumption filling).
2. **Layer 2 — Role-Specific Directives (`role-directives.mjs`)**: Concise authority boundaries, tool allowlists/denylists, caller/callee contracts (including cross-caller `ReviewRequest` for Strix Halo), and Track L/S/M verification semantics without micro-managing reasoning steps.
3. **Layer 3 — Context & Tool Interface Optimization (`context-digest.mjs`)**: Auto-injects `ContextDigest` (`scope_map`, `git_diff_stat`, `changed_symbol_ranges`, `failure_summary`, `delivered_diff_digest`, `acceptance_criteria_digest`) into delegation and review packets.
4. **Lightweight worker harness**: bounded discovery (`read_only`) or mechanical editing (`no_shell`) by Bobcat. Only `full` permits general guarded commands.

### 5.2 Observation-First Telemetry (`hooks/telemetry-guard.py`)

- Hard-count blocking is retired; telemetry measures observations rather than enforcing a call quota.
- `hooks/telemetry-guard.py` logs structured observations to `.ntg/telemetry.jsonl` evaluating:
  1. Output novelty (identical outputs vs. new information)
  2. Workspace state change (`OBSERVED` change)
  3. Task progress advancement
  4. Post-failure or post-edit retry legitimacy
- Repetition count is strictly a telemetry signal, **never** an automatic count-based block threshold. Selective minimal intervention occurs only when telemetry confirms non-progressing identical no-change looping.
- Orchestration-level recovery retry safety caps (`LedgerKernel.max_recovery_retries`, default `3`) remain strictly at the milestone retry boundary, completely separate from per-turn tool/read calls.

---

## 6. Universal Mutation Safety Guard

For NTG-launched roles, `hooks.json` sends every PreToolUse call to `hooks/shell-safety-guard.py`. Its role and Bobcat access lists deny unlisted and unknown tools, including `run_workflow` and `swarm`. Agent `tools:` metadata does not constrain `agy -p`. The owner’s unscoped conversation keeps its tools: `run_workflow` is not checked for protected files such as `.ntg/ledger.json`. The permission hooks return a denial on internal exceptions. If a user or workspace hook crashes, times out or cannot start (for example, missing `python3`), AGY can still execute the tool.

1. **Protected-path mutation invariant**: Deny direct writes, edits, replacements, truncations, moves, or deletes targeting `.ntg/ledger.json`, `.ntg/ledger.json.lock`, `.ntg/lightweight-runs.jsonl`, `hooks.json`, `hooks/*.py`, or `plugin.json` through guarded edit and shell tools. Only `LedgerKernel`, `LightweightLog`, and `CompatibilityAdapter` (`src/core/v1-compat.mjs`) mutate protected paths via internal host-process Node FS APIs outside PreToolUse.
2. **Role authority**: no edits by reviewers or advisors. Only Zen can run read-only verification among them.
3. **Privilege-escalation & credential-bypass prevention**: Deny `sudo -S`/`--stdin`, password-guessing loops, `su`, `pkexec`, localhost root SSH, shell-history credential mining (`.bash_history`/`.zsh_history`), and wrapper/pipe/subshell equivalents.
4. **Unauthorized persistent/destructive effect prevention**: Deny exploratory full-system upgrades (`apt/apt-get`, `pacman/yay/paru`, `dnf/yum`, `zypper`) and unauthorized destructive host/repo mutations.
5. **Environment & marker anti-spoofing**: Deny commands attempting to unset/override `NTG_ACTIVE_ROLE`, `NTG_SUPERVISOR_PID`, or `SKIP_LIVE_TESTS`.
6. **Google AI Studio tool-adapter parity**: `src/core/studio-tool-adapter.mjs` validates every Studio `functionCall` against `ROLE_AUTHORITY_TABLE` (with canonical workspace-boundary containment for `read_file`/`list_dir` and `allowedDelegations`/`allowedCallers`/caller-binding/recursion/depth bounds for `invoke_subagent`), shares one wall-clock `deadlineMs` across turns, guards, commands, and delegations, and routes every mutating or shell `functionCall` (`write_file`, `edit_file`, `run_command`) through these exact Python pre-tool guards (`hooks/shell-safety-guard.py`, plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`), failing closed on denial, timeout, or malformed/non-zero guard exit.

---

## 7. Simple `/ntg` User Entry Flow

- For clear, bounded work without an existing ledger or a separate review or execution request, edit and test in this conversation. There is no ledger, independent verdict or automatic resume. Clarify uncertain scope and get permission for destructive actions. For reviewed work, approve a plan, initialize the ledger, use `begin` before edits and `submit` afterward. Halo is required only for risky or explicitly escalated submissions.
- `/ntg status`, `/ntg graph`, and `/ntg version` run cleanly via packaged `scripts/ntg-command.mjs` without requiring `$NTG` environment variables or exposing internal ledger/`result_ref` terminology in normal user communication (#200).
- Provider selection (`--provider <agy|google-ai-studio|auto>` or `NTG_PROVIDER`, default `agy`) is validated fail-closed (`UNKNOWN_PROVIDER`) and forwarded cleanly through `scripts/ntg-command.mjs`, `scripts/ntg-vnext.mjs`, `src/runtime/steamroller-controller.mjs`, and `src/runtime/track-runner.mjs`.

---

## 8. Decision Invariants (`DI-NTG2-00` .. `DI-NTG2-08`)

- `DI-NTG2-00`: Separate `m0` governing-spec verification (`tests/test_governing_spec.mjs`, decoupling `rules/orchestration.md` from `tests/test_role_guidance.mjs`) from `m2` agent-file updates (`agents/*.md`).
- `DI-NTG2-01`: Hybrid interactive `Steamroller` + `LedgerKernel`; dynamic model routing decoupled from role authority.
- `DI-NTG2-02`: Follow the role policies in §2; model changes never expand access.
- `DI-NTG2-03`: Complete retirement of Excavator and legacy role/budget/marker guards in `m2`; universal mutation safety across shell + file tools via `hooks/shell-safety-guard.py`.
- `DI-NTG2-04`: Bobcat never calls Strix Halo. The controller requests review. Legacy Bulldozer retains its caller permission only for old ledgers.
- `DI-NTG2-05`: Strict separation of Halo (`HALO_LIGHTWEIGHT` on Track L) from Zen (`ZEN_DURABLE` on Track S/M); Halo binding & staleness invalidation; Tactical Replan full Zen GO revalidation.
- `DI-NTG2-06`: Model-Aware Harness (Model-Common Calibration + Role-Specific Directives + ContextDigest + Lightweight Worker Harness) + observation-first telemetry (`hooks/telemetry-guard.py`) completely replacing hard-count `budget-guard`.
- `DI-NTG2-07`: Ground-up clean-room runtime rewrite with verified 1.x `ledger.json`, `plan.json`, and `plugin.json` round-trip compatibility (`src/core/v1-compat.mjs`, `tests/test_v1_compat_roundtrip.mjs`).
- `DI-NTG2-08`: Google AI Studio provider integration (`v2.2.0`): fail-closed provider selection (`agy`, `google-ai-studio`, `auto`; `UNKNOWN_PROVIDER`), `ROLE_AUTHORITY_TABLE` decoupling (`AuthorityExpansionError`), deterministic 8-level Studio model mapping, raw + URL-encoded API key redaction (`redactStudioKey` / `redactStructuredValue`), guarded tool-adapter function calling (`src/core/studio-tool-adapter.mjs` via `hooks/shell-safety-guard.py` + `hooks/zen-shell-guard.py`, plus `ROLE_AUTHORITY_TABLE`-bounded `invoke_subagent` delegation and shared `deadlineMs`), pre-invocation `--provider auto` fallback across `resolveRouteForProvider()`, `invoke()`, `nativeSpecialist()`, and `nativeZen()`, and safe AGY quota failover restricted to `isStrictlyReadOnlyRole` (`piledriver`, `strix-halo`, `read_only` Bobcat, legacy `jaguar`, `instinct`) with fail-closed `requires_state_aware_handoff: true` for effectful/delegating/shell/desktop roles.
