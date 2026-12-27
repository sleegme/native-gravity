---
trigger: always_on
name: orchestration
description: "NTG 2.0 (Season 2) orchestration contract — hybrid Steamroller + LedgerKernel control plane, role lineup, authority-decoupled model routing, Track L/S/M verification, Halo binding & staleness, tactical/material replanning, Model-Aware Harness, observation-first telemetry, and universal mutation safety boundaries"
---

# NTG 2.0 (Season 2) Orchestration Contract

This is the routing, authority, and verification contract for the Native Gravity 2.0 (Season 2) runtime. It is authored cleanly from `docs/specs/ntg-2.0-architecture-contract.md` and governs how work moves between roles. Generic evidence and contract invariants live in `rules/harness.md`; both apply together.

## Topology

See the [organization chart](../docs/architecture.md). For clear, bounded work without an existing ledger or a separate review or execution request, edit and test in this conversation. There is no ledger, independent verdict or automatic resume. Clarify uncertain scope and get permission for destructive actions. For reviewed work, approve a plan, initialize the ledger, use `begin` before edits and `submit` afterward. Halo is required only for risky or explicitly escalated submissions.

Read-only Bobcat, Halo, Piledriver and Instinct can use `run_command` for bounded searches (`ls`, `rg --files`, grep and allowlisted Git inspection), not tests or writes. `no_shell` and report recovery cannot run commands. A user-selected implementation assignment uses full Bobcat instead.

Official AGY children are the default for interactive direct Bobcat, Strix Halo and Piledriver calls when `NTG_SUBAGENTS` is unset and the provider is `agy`. Only interactive work inside a new direct session uses these calls. Set `NTG_SUBAGENTS` before starting AGY to a comma-separated list to opt in only individually checked roles, or set it to an empty string to opt out and keep `agy --print` routing. Explicit `google-ai-studio` routing stays on Studio; `auto` may route to `agy --print` (or Studio) instead of official children. If an official call is unavailable or fails, NTG reports an actionable error and never falls back to `agy --print`; unattended runs, Zen, Instinct and Navi keep their existing execution paths. Hook registration identifies roles; an unknown child is not treated as an NTG role and cannot supply a verified review. A Stop receipt and the child transcript are local evidence, not protection against a same-user rewrite.

Excavator is retired. New durable ledgers record `bobcat-final-gate-v1` in `execution_policy`. Unmarked ledgers keep their old roles (Bulldozer, Jaguar and Puma) and per-milestone Zen procedure. Do not migrate them on resume.

## Routing by kind of work

| Work kind | Route |
|---|---|
| Discovery | Bobcat `read_only` (Gemini 4 Hydrogen Low) |
| Mechanical edits | Bobcat `no_shell` (Gemini 4 Hydrogen Low) |
| Substantive implementation, stateful/API logic, bug fixes, tests | `bobcat` (`Gemini 4 Hydrogen Medium`) |
| Implementation review | `strix-halo` (`READ_ONLY`; caller `steamroller` or legacy `bulldozer`) |
| Complex milestones and failure recovery | `bobcat` (Neon High for difficult repairs; stop and ask if one worker is insufficient) |
| Planning, architecture, ambiguity, replan / `NEEDS_DEEP` | `piledriver` (`Gemini 4 Carbon High`, `READ_ONLY` advisory via `steamroller`) |
| Alternate causal framing / second-leg recovery | `instinct` (`Claude Opus 5.5 Low`, `READ_ONLY` autonomous via `steamroller`) |
| Independent summative verification | `zen` (`Claude Sonnet 5.5 High` / `Gemini 4 Carbon High` quota fallback, non-mutating via `steamroller`). Exception to native routing: if the direct AGY session's CLI probe fails, skip Instinct and use official Carbon High Zen. On `ZEN_REVIEW_NEEDED`, invoke the exact returned `invoke_subagent` once and finish with `review --review-id ID --conversation-id CHILD`. Never replay through the CLI. |
| Linux desktop observation & bounded interaction | `navi` (`Gemini 4 Neon Medium` experimental / `Gemini 4 Carbon Medium` fallback, isolated private HOME leaf via `steamroller`) |

## Steamroller — interactive orchestrator & kernel owner

Steamroller operates as an interactive AGY orchestrator coupled with `LedgerKernel` (`src/core/ledger-kernel.mjs`) and `LightweightLog` (`src/core/lightweight-log.mjs`). It autonomously:
- Classifies work into **Track L**, **Track S**, or **Track M**;
- Assigns implementation and repairs only to Bobcat on new unattended runs;
- Judges high-risk escalation (requiring `zen` even for small high-risk tasks);
- Selects `instinct` invocation timing and failure retry counts within `LedgerKernel`'s orchestration-level hard safety cap (default `3`);
- Applies dynamic model capability overrides via `ModelRouter` (`src/core/model-router.mjs`), validated fail-closed against the installed AGY catalog.

**Authority Decoupling Invariant:** Dynamic model routing controls capability/intelligence only and **NEVER** expands a role's tool permissions, mutation authority, delegation authority, or verification requirements. This holds identically across `agy`, `google-ai-studio`, and `auto` providers: `resolveStudioRoute()` and `resolveRouteForProvider()` bind strictly to immutable `ROLE_AUTHORITY_TABLE` and reject authority-expansion fields with `AuthorityExpansionError`.

**Selective Initial Piledriver Planning Pass (v2.1.2):** Before execution on a new `plan_version`, Steamroller evaluates `--piledriver <auto|always|never>` (default `auto`): it skips bounded, clear single-milestone Track S and Track L tasks, and invokes one bounded `READ_ONLY` Piledriver advisory pass (`Gemini 4 Carbon High`) for Track M, multi-milestone/dependency plans, high-risk/architectural/ambiguous tasks, or explicit `always` / `requireInitialPlanning: true`. Both `COMPLETED` (invoked) and `SKIPPED` decisions are logged with explicit `invoked`, `decision_reason`, `decision_signals`, and `adopted: false` in `LedgerKernel` (`evidence.initial_planning[plan_version]`) and `LightweightLog` (`PLANNING_COMPLETED` / `PLANNING_SKIPPED`), keeping resumes, retries, and subsequent milestones idempotent per `plan_version`. Tactical/Material replans bump `plan_version` and re-evaluate initial planning. When invoked, unavailability of Carbon High fails closed (`PILEDRIVER_PLANNING_UNAVAILABLE`) without falsely recording completion; skipping initial planning keeps the `NEEDS_DEEP` escalation path intact.

**Runtime quota failover:** AGY -> Google AI Studio fallback distinguishes two distinct paths: (1) **Pre-invocation AGY catalog/slug unavailability (`--provider auto` only, before any AGY subprocess runs):** when AGY catalog/slug discovery fails with `UnresolvedModelSlugError` (excluding `EXCLUDED_MODEL`, `INVALID_OVERRIDE`, `AGY_REFUSED_UNDER_NODE_TEST`, and `AuthorityExpansionError`) and a Studio API key is configured, no AGY subprocess has executed yet (no replay risk), so `resolveRouteForProvider()`, `invoke()`, `nativeSpecialist()`, and `nativeZen()` route directly to `google-ai-studio` for any Studio-supported role (`isStudioSupportedRole`, excluding `navi`) with `provider: "google-ai-studio"`, `fallback_from: "agy"`, and `fallback_reason` (no `fallback_from_slug`; `studioFallback: true` alone does not trigger this pre-invocation path). Only strictly read-only roles without effects, general shell or delegation (including `read_only` Bobcat) qualify for transparent quota replay. After launch, other roles need a state-aware handoff.

## Valid `LedgerKernel` transitions

| Transition | Preconditions and effects |
|---|---|
| Initialize / adopt plan | Record `goal`, `constraints`, `plan_version`, `milestones`, `decision_invariants` before delegation; active/completed start empty |
| Delegate / retry | `current_milestone === null`; require fresh Halo acceptance of preceding work in new unattended multi-milestone runs. Direct submissions require Halo only for risky or explicitly escalated work. Issue a current-version packet. |
| Receive candidate | Matching `milestone_id` and `plan_version`; assign `result_ref` and code-computed `delivered_tree_digest`; persist candidate before Zen review |
| `BLOCKED` / `NEEDS_DEEP` / failed Halo child status / invocation failure | Record redacted evidence, blockers, or escalation needs; clear `current_milestone`; do not promote. A failed child status is a failed review even with `verdict: ACCEPT` and matching bindings, on native `agy --print`, supplied, and official routes; it never reaches Zen, acceptance, or completion |
| Zen `NO-GO` | Record matching verdict and `repair_needs`; clear `current_milestone`; leave milestone incomplete |
| Zen `GO` / promote | Matching `milestone_id`, `plan_version`, `result_ref`, and criterion-covered `OBSERVED` evidence; move to `completed_milestones`, clear `current_milestone` |
| Tactical Replan | Autonomously adopted when strategy/scope/remaining milestones change without altering goal/acceptance/invariants; increment `plan_version`, mark ALL existing Zen `GO` verdicts and Halo receipts `STALE`, clear `completed_milestones`, `current_milestone`, `_active_candidates`, and `active_candidate`, requiring full Zen revalidation |
| Material Replan | Changes goal, acceptance criteria, decision invariants, or destructive side effects; requires explicit user re-approval; ends active execution/review, increments `plan_version`, marks ALL existing Zen `GO` verdicts and Halo receipts `STALE`, clears active/completed state |
| Resolve blocker | Remove blocker only on `OBSERVED` resolution evidence; removal never promotes a milestone |

Reserved milestone ids (`__proto__`, `prototype`, `constructor`) are rejected in plans and in planless `run`/`resume --milestone` before any provider call or ledger write.

Only the controller advances milestones. A fresh Halo acceptance permits the next milestone but not completion. Global completion requires a final Zen `GO` covering all criteria and matching the current plan and files, with no active work or blockers. For unattended work, allow at most two repair rounds, stopping on a repeated rejection. Each round attempts each affected milestone once, obtains fresh Halo per repair, then requests one new Zen review. For queued repairs, also report paths that differ from the accepted files or, on retry, from the last delivery in this rejection round, even if restored to their first `begin` contents.

## Track verification & Halo vs. Zen distinction

| Track | Halo Policy | Zen Policy | Storage & Badge |
|---|---|---|---|
| **Track L** | `REQUIRED` | `OMITTED` by default (escalate if high-risk) | `.ntg/lightweight-runs.jsonl` (`HALO_LIGHTWEIGHT`) |
| **Track S** | `CONDITIONAL` | `REQUIRED` | `.ntg/ledger.json` (`ZEN_DURABLE`) |
| **Unattended Track M** | `REQUIRED` per milestone | `REQUIRED` once on the integrated result | `.ntg/ledger.json` (`ZEN_DURABLE`) |
| Reviewed S/M | Required only for risky or escalated submissions | Once on the finished result | `.ntg/ledger.json` (`ZEN_DURABLE`) |

Halo `ACCEPT` is not Zen `GO`. Early errors may surface later with one final review.

### Halo review binding & staleness invalidation

Every Strix Halo `ReviewRequest` (from `steamroller` or legacy `bulldozer`) and `HaloReviewRecord` (`ACCEPT | REVISE | ESCALATE`) binds to:
- `candidate_id_or_run_id`
- `reviewed_diff_digest`
- `acceptance_criteria_digest`
- `plan_version`
- `evidence_basis` from the host's original request. The reviewer echoes the first four fields and supplies its own non-empty observations in its response's `evidence_basis`. Store those separately as `reviewer_observations`.

Any change to delivered files/diff digest, acceptance criteria, `plan_version`, or evidence basis invalidates prior Halo `ACCEPT` as `STALE`. Stale Halo `ACCEPT` verdicts cannot be reused.

A child `status` of `BLOCKED`, `NEEDS_INSPECTION`, `NEEDS_DEEP`, `REROUTE_REQUIRED`, `FAILED`, `ERROR`, `COMPLETED`, `INVALID_WORKER_RESULT`, `NO-GO`, a cancellation, or `PLANNING_*` makes the receipt a failed review even when `verdict` is `ACCEPT` and all bindings match. Native `agy --print`, supplied, and official receipts all follow this rule; a failed status cannot authorize Zen, acceptance, or completion.

## Workers & Strix Halo

- Bobcat implements and repairs. Use `full` for guarded shell access. A transport interruption after changes may require only a read-only report, never a repeat of completed edits. Ask rather than split work across workers.
- Legacy ledgers only: Bulldozer (Gemini 4 Neon High) coordinates, Jaguar reads and Puma edits without shell access.
- **Strix Halo (`Gemini 4 Neon Medium`, `Neon High` when needed)**: `READ_ONLY` reviewer returning `ACCEPT | REVISE | ESCALATE` from inspected artifacts and bound digests, never caller summaries.

## Model-Aware Harness & observation-first telemetry

- **Layer 1 (Model-Common Calibration)**: Preserves native model family traits; targets only cross-model friction (evidence classification `OBSERVED`/`INFERRED`/`UNKNOWN`, interface clarity, no silent assumption filling).
- **Layer 2 (Role-Specific Directives)**: Authoritative role boundaries, tool scopes, and Track L/S/M contracts without micro-management.
- **Layer 3 (`ContextDigest` & Tool Optimization)**: Auto-injects `scope_map`, `git_diff_stat`, `changed_symbol_ranges`, `failure_summary`, and digest bindings into packets.
- **Lightweight worker harness**: restrict discovery and mechanical edits to the assigned Bobcat access. Do not widen permissions on request.
- **Observation-first telemetry (`hooks/telemetry-guard.py`)**: Replaces retired hard-count `hooks/budget-guard.py` completely. Records telemetry in `.ntg/telemetry.jsonl` evaluating output novelty, `OBSERVED` workspace state change, task progress, and post-failure/edit retry context. Repetition count is never a count-only auto-block threshold. Orchestration-level milestone recovery caps (`LedgerKernel.max_recovery_retries`, default `3`) remain strictly at the milestone retry boundary.

## Universal mutation safety guard & sole writers

For NTG-launched roles, `hooks.json` sends every PreToolUse call to `hooks/shell-safety-guard.py`. Its role and Bobcat access lists deny unlisted and unknown tools, including `run_workflow` and `swarm`. Agent `tools:` metadata does not constrain `agy -p`. The owner’s unscoped conversation keeps its tools: `run_workflow` is not checked for protected files such as `.ntg/ledger.json`. The permission hooks return a denial on internal exceptions. If a user or workspace hook crashes, times out or cannot start (for example, missing `python3`), AGY can still execute the tool.
1. **Protected paths**: Direct writes, edits, truncations, moves, or deletes targeting `.ntg/ledger.json`, `.ntg/ledger.json.lock`, `.ntg/lightweight-runs.jsonl`, `hooks.json`, `hooks/*.py`, or `plugin.json` are denied through guarded shell and file tools. Sole authoritative writers are `LedgerKernel` (`src/core/ledger-kernel.mjs`), `LightweightLog` (`src/core/lightweight-log.mjs`), `LockManager` (`src/core/lock-manager.mjs`), and the 1.x Compatibility Adapter (`src/core/v1-compat.mjs`) via internal host-process APIs.
2. **Role-mutation authority**: Non-mutating / `READ_ONLY` roles (`zen`, `strix-halo`, read-only Bobcat, `piledriver`, `instinct` via runner-injected `NTG_ACTIVE_ROLE`) are denied file-mutation tools and mutating shell commands across both pathways. `zen` additionally enforces strict read-only verification commands via `hooks/zen-shell-guard.py` (`NTG_ACTIVE_ROLE=zen` or `NTG_ZEN_VERIFY=1`).
3. **Privilege & destructive prevention**: Denies `sudo -S`/`--stdin`, password loops, `su`, `pkexec`, localhost root SSH, shell-history credential mining, exploratory full-system upgrades, and destructive host/repo operations.
4. **Anti-spoofing**: Denies attempts to unset or override `NTG_ACTIVE_ROLE`, `NTG_SUPERVISOR_PID`, or `SKIP_LIVE_TESTS`.
5. **Google AI Studio guarded tool-adapter parity**: `scripts/studio-runner.mjs` never embeds an unguarded standalone file/shell executor. `src/core/studio-tool-adapter.mjs` filters Gemini `functionDeclarations` strictly from `ROLE_AUTHORITY_TABLE`, validates every `functionCall` against `ROLE_AUTHORITY_TABLE` (with canonical workspace-boundary containment for `read_file`/`list_dir`), and passes every mutating or shell `functionCall` (`write_file`, `edit_file`, `run_command`) through the real Python pre-tool guards (`hooks/shell-safety-guard.py`, plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`), failing closed on denial, timeout, or malformed/non-zero guard exit.

## Exact-model policy table (`ModelRouter`)

| Role | Model policy | Effort | Invocation |
|---|---|---|---|
| `steamroller` | `Gemini 4 Neon` -> `Gemini 4 Carbon` (excludes `gemini-pro-orchestrator-g1-pro`, `gemini-pro-orchestrator-neon`) | `Medium` | Interactive / `ModelRouter` |
| `piledriver` | `Gemini 4 Carbon` | `High` | `ModelRouter` / runner |
| Legacy `bulldozer` | `Gemini 4 Neon` | `High` (`XHigh` when needed) | `ModelRouter` / runner |
| `strix-halo` | `Gemini 4 Neon` | `Medium` (`High` when needed) | Native / cross-caller `ReviewRequest` |
| `bobcat` | `Gemini 4 Hydrogen` | Low (restricted) or Medium (full); Neon High for hard repairs | Native worker |
| Legacy `jaguar` | `Gemini 4 Hydrogen` | `Low` | Native worker (Lightweight Harness) |
| Legacy `puma` | `Gemini 4 Hydrogen` | `Low` | Native worker (Lightweight Harness) |
| `zen` | `Claude Sonnet 5.5` (quota fallback: `Gemini 4 Carbon`) | `High` | Native invocation (`NTG_ACTIVE_ROLE=zen`) |
| `instinct` | `Claude Opus 5.5` | `Low` | `ModelRouter` / runner |
| `navi` | `Gemini 4 Neon` (Experimental; legacy fallback: `Gemini 4 Carbon` via `NTG_NAVI_EXPERIMENTAL_NEON=0` or `legacyFallback: true`) | `Medium` | Isolated desktop leaf |

`listInstalledModels()` caches `agy models` at runner session scope (#230).

## Google AI Studio Provider & Model Mapping (v2.2.0)

- **Provider selection (`src/core/studio-config.mjs`, `src/core/model-router.mjs`, `scripts/runner.mjs`, `scripts/ntg-vnext.mjs`, `scripts/ntg-command.mjs`, `src/runtime/steamroller-controller.mjs`, `src/runtime/track-runner.mjs`):** Supported providers are `agy` (default), `google-ai-studio`, and `auto`, chosen via `--provider <agy|google-ai-studio|auto>`, `NTG_PROVIDER`, or programmatic `opts.provider`. Invalid values fail closed with `UNKNOWN_PROVIDER`.
- **Credentials & redaction:** Reads `GOOGLE_AI_STUDIO_API_KEY` (primary) or `GOOGLE_API_KEY` (fallback), sent solely as the `?key=` query parameter to `https://generativelanguage.googleapis.com/v1beta`. `redactStudioKey` and `redactStructuredValue` redact both raw and URL-encoded keys across all results, errors, `stderr` (before truncation), tool outputs, logs, telemetry, and ledger state.
- **8-level deterministic model resolution precedence (`src/core/studio-config.mjs`):** (1) explicit `opts.studioModel`/`opts.model`/`opts.modelOverride`, (2) `NTG_STUDIO_MODEL_<ROLE>`, (3) per-role entry in `NTG_STUDIO_MODELS_JSON`, (4) `NTG_STUDIO_MODEL`, (5) `"default"`/`"*"` in `NTG_STUDIO_MODELS_JSON`, (6) per-role entry in `.ntg/studio-models.json` (or `NTG_STUDIO_CONFIG_PATH`), (7) `"default"`/`"*"` in config file, (8) built-in `STUDIO_ROLE_DEFAULT_MODELS[role]`.
- **Guarded multi-turn function calling (`enableTools: true`, `DEFAULT_MAX_TOOL_TURNS = 8`):** Per-role default Studio models (`STUDIO_ROLE_DEFAULT_MODELS`) and `ROLE_AUTHORITY_TABLE`-filtered `functionDeclarations`:

| Role(s) | Default Studio Model | Allowed Studio `functionDeclarations` | AGY Quota Failover (`auto` / `studioFallback`) |
|---|---|---|---|
| `piledriver`, `strix-halo`, `instinct` | `gemini-2.5-pro` | `read_file`, `list_dir`, search-only `run_command` | Transparent (`isStrictlyReadOnlyRole`) |
| Legacy `jaguar` | `gemini-2.5-flash-lite` | `read_file`, `list_dir` | Transparent (`isStrictlyReadOnlyRole`) |
| `steamroller` | `gemini-2.5-pro` | `read_file`, `list_dir`, `invoke_subagent` (excludes `navi`) | Fail-closed (`requires_state_aware_handoff: true`) |
| `navi` | *Unsupported (`STUDIO_ROLE_UNSUPPORTED`)* | *Fail-closed (requires isolated `cu` MCP + private HOME)* | Fail-closed (`requires_state_aware_handoff: true`, AGY only) |
| Legacy `puma` | `gemini-2.5-flash-lite` | `read_file`, `list_dir`, `write_file`, `edit_file` | Fail-closed (`requires_state_aware_handoff: true`) |
| `zen` | `gemini-2.5-pro` | `read_file`, `list_dir`, `run_command` | Fail-closed (`requires_state_aware_handoff: true`) |
| `bobcat` full | `gemini-2.5-flash` | `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command` | Fail-closed (`requires_state_aware_handoff: true`) |
| Bobcat restricted | `gemini-2.5-flash-lite` | Read and list; `read_only` adds search commands, `no_shell` adds edits instead | Transparent only for `read_only` |
| Legacy `bulldozer` | `gemini-2.5-pro` | `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command`, `invoke_subagent` | Fail-closed (`requires_state_aware_handoff: true`) |
