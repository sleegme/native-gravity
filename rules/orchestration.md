---
trigger: always_on
name: orchestration
description: "NTG 2.0 (Season 2) orchestration contract — hybrid Steamroller + LedgerKernel control plane, role lineup, authority-decoupled model routing, Track L/S/M verification, Halo binding & staleness, tactical/material replanning, Model-Aware Harness, observation-first telemetry, and universal mutation safety boundaries"
---

# NTG 2.0 (Season 2) Orchestration Contract

This is the routing, authority, and verification contract for the Native Gravity 2.0 (Season 2) runtime. It is authored cleanly from `docs/specs/ntg-2.0-architecture-contract.md` and governs how work moves between roles. Generic evidence and contract invariants live in `rules/harness.md`; both apply together.

## Topology

```text
User (/ntg)
  Steamroller — interactive AGY orchestrator & LedgerKernel owner (Neon Medium -> Carbon Medium -> Argon Medium; AGY Orchestrator excluded)
    Track L (HALO_LIGHTWEIGHT -> .ntg/lightweight-runs.jsonl)
      Jaguar / Puma (3.8 Flash Low, Lightweight Worker Harness) or Bobcat (Hydrogen Medium)
      Strix Halo (Neon Medium, High when needed) — REQUIRED completion gate (Zen OMITTED unless escalated)
    Track S / Track M (ZEN_DURABLE -> .ntg/ledger.json)
      Piledriver (Carbon High -> Argon High, READ_ONLY) — architecture, milestone graph, replans, NEEDS_DEEP
      Jaguar / Puma / Bobcat — direct workers when bounded
      Bulldozer (Neon High, XHigh when needed) — selective coordinator, primary recovery lead, guarded general shell
        Jaguar (3.8 Flash Low) / Puma (3.8 Flash Low) / Bobcat (Hydrogen Medium)
        Strix Halo (Neon Medium, High when needed) — callable by Steamroller, Bulldozer, or Bobcat
      Instinct (Opus 5.5 Low, READ_ONLY) — autonomous alternate framing
      Zen (Sonnet 5.5 High / Argon High fallback, non-mutating) — independent summative GO / NO-GO gate
    Navi (Neon Medium experimental / Argon Medium fallback) — isolated Linux desktop leaf (private HOME, `cu` MCP only)
```

Excavator is **COMPLETELY RETIRED** and replaced by **Bulldozer (Neon High / XHigh) + Instinct**. The graph stays shallow (no unbounded coordination runtime).

## Routing by kind of work

| Work kind | Route |
|---|---|
| Factual discovery, locate existing behavior | `jaguar` (`Gemini 3.8 Flash Low`, `READ_ONLY`, Lightweight Worker Harness) |
| Small, clear, low-risk mechanical / formatting / config edits | `puma` (`Gemini 3.8 Flash Low`, kept separate from `bobcat`) |
| Substantive implementation, stateful/API logic, bug fixes, tests | `bobcat` (`Gemini 4 Hydrogen Medium`) |
| Cross-caller implementation / quality review | `strix-halo` (`Gemini 4 Neon Medium`, `Neon High` when needed, `READ_ONLY`; callable by `steamroller`, `bulldozer`, `bobcat`) |
| Complex milestones, multi-worker synthesis, failure recovery | `bulldozer` (`Gemini 4 Neon High`, `Neon XHigh` when needed, selective coordinator + general shell under universal guard) |
| Planning, architecture, ambiguity, replan / `NEEDS_DEEP` | `piledriver` (`Carbon High -> Gemini 4 Argon High`, `READ_ONLY` advisory via `steamroller`) |
| Alternate causal framing / second-leg recovery | `instinct` (`Claude Opus 5.5 Low`, `READ_ONLY` autonomous via `steamroller`) |
| Independent summative verification | `zen` (`Claude Sonnet 5.5 High` / `Gemini 4 Argon High` quota fallback, non-mutating via `steamroller`) |
| Linux desktop observation & bounded interaction | `navi` (`Gemini 4 Neon Medium` experimental / `Gemini 4 Argon Medium` fallback, isolated private HOME leaf via `steamroller`) |

## Steamroller — interactive orchestrator & kernel owner

Steamroller operates as an interactive AGY orchestrator coupled with `LedgerKernel` (`src/core/ledger-kernel.mjs`) and `LightweightLog` (`src/core/lightweight-log.mjs`). It autonomously:
- Classifies work into **Track L**, **Track S**, or **Track M**;
- Routes work directly to lightweight/implementation workers (`jaguar`, `puma`, `bobcat`) or delegates complex/recovery milestones to `bulldozer` (`Neon High`, escalating to `Neon XHigh` when needed);
- Judges high-risk escalation (requiring `zen` even for small high-risk tasks);
- Selects `instinct` invocation timing and failure retry counts within `LedgerKernel`'s orchestration-level hard safety cap (default `3`);
- Applies dynamic model capability overrides via `ModelRouter` (`src/core/model-router.mjs`), validated fail-closed against the installed AGY catalog.

**Authority Decoupling Invariant:** Dynamic model routing controls capability/intelligence only and **NEVER** expands a role's tool permissions, mutation authority, delegation authority, or verification requirements. This holds identically across `agy`, `google-ai-studio`, and `auto` providers: `resolveStudioRoute()` and `resolveRouteForProvider()` bind strictly to immutable `ROLE_AUTHORITY_TABLE` and reject authority-expansion fields with `AuthorityExpansionError`.

**Selective Initial Piledriver Planning Pass (v2.1.2):** Before execution on a new `plan_version`, Steamroller evaluates `--piledriver <auto|always|never>` (default `auto`): it skips bounded, clear single-milestone Track S and Track L tasks, and invokes one bounded `READ_ONLY` Piledriver advisory pass (`Carbon High -> Argon High`) for Track M, multi-milestone/dependency plans, high-risk/architectural/ambiguous tasks, or explicit `always` / `requireInitialPlanning: true`. Both `COMPLETED` (invoked) and `SKIPPED` decisions are logged with explicit `invoked`, `decision_reason`, `decision_signals`, and `adopted: false` in `LedgerKernel` (`evidence.initial_planning[plan_version]`) and `LightweightLog` (`PLANNING_COMPLETED` / `PLANNING_SKIPPED`), keeping resumes, retries, and subsequent milestones idempotent per `plan_version`. Tactical/Material replans bump `plan_version` and re-evaluate initial planning. When invoked, unavailability of both Carbon High and Argon High fails closed (`PILEDRIVER_PLANNING_UNAVAILABLE`) without falsely recording completion; skipping initial planning keeps the `NEEDS_DEEP` escalation path intact.

**Runtime Quota Failover Scope:** `scripts/runner.mjs::invoke()` performs lazy, transparent quota-exhaustion failover across `priorityCandidates` strictly for truly `READ_ONLY`, undelegating, non-ledger-writing roles (`piledriver`: `Carbon High -> Argon High`), skipping `argonBreaker`-blocked or ambiguous lower-priority entries without preflighting them before the primary runs. Cross-provider AGY -> Google AI Studio fallback distinguishes two distinct paths: (1) **Pre-invocation AGY catalog/slug unavailability (`--provider auto` only, before any AGY subprocess runs):** when AGY catalog/slug discovery fails with `UnresolvedModelSlugError` (excluding `EXCLUDED_MODEL`, `INVALID_OVERRIDE`, `AGY_REFUSED_UNDER_NODE_TEST`, and `AuthorityExpansionError`) and a Studio API key is configured, no AGY subprocess has executed yet (no replay risk), so `resolveRouteForProvider()`, `invoke()`, `nativeSpecialist()`, and `nativeZen()` route directly to `google-ai-studio` for any Studio-supported role (`isStudioSupportedRole`, excluding `navi`) with `provider: "google-ai-studio"`, `fallback_from: "agy"`, and `fallback_reason` (no `fallback_from_slug`; `studioFallback: true` alone does not trigger this pre-invocation path). (2) **Post-launch runtime AGY quota exhaustion (`--provider auto` or `studioFallback: true`):** when an already-invoked AGY call fails with `RESOURCE_EXHAUSTED` or `ARGON_QUOTA_EXHAUSTED` (and a Studio API key is configured), **only** strictly read-only side-effect-free roles (`isStrictlyReadOnlyRole`: `piledriver`, `strix-halo`, `jaguar`, `instinct`) transparently fail over to `google-ai-studio` with provenance (`provider: "google-ai-studio"`, `fallback_from: "agy"`, `fallback_from_slug`, `fallback_reason`); effectful, delegating, shell-verifying, or desktop roles (`bulldozer`, `steamroller`, `bobcat`, `puma`, `zen`, `navi`) are **never** blindly replayed on quota exhaustion or across providers and fail closed with `requires_state_aware_handoff: true`, `fallback_provider`, `fallback_studio_model`, and `handoff_hint` (and `fallback_candidate` on AGY intra-provider `steamroller` exhaustion), while interactive top-level AGY Steamroller sessions depend on host AGY model selection.

## Valid `LedgerKernel` transitions

| Transition | Preconditions and effects |
|---|---|
| Initialize / adopt plan | Record `goal`, `constraints`, `plan_version`, `milestones`, `decision_invariants` before delegation; active/completed start empty |
| Delegate / retry | `current_milestone === null`; select incomplete milestone with completed dependencies; set `current_milestone`; issue current-version packet |
| Receive candidate | Matching `milestone_id` and `plan_version`; assign `result_ref` and code-computed `delivered_tree_digest`; persist candidate before Zen review |
| `BLOCKED` / `NEEDS_DEEP` / invocation failure | Record redacted evidence, blockers, or escalation needs; clear `current_milestone`; do not promote |
| Zen `NO-GO` | Record matching verdict and `repair_needs`; clear `current_milestone`; leave milestone incomplete |
| Zen `GO` / promote | Matching `milestone_id`, `plan_version`, `result_ref`, and criterion-covered `OBSERVED` evidence; move to `completed_milestones`, clear `current_milestone` |
| Tactical Replan | Autonomously adopted when strategy/scope/remaining milestones change without altering goal/acceptance/invariants; increment `plan_version`, mark ALL existing Zen `GO` verdicts and Halo receipts `STALE`, clear `completed_milestones`, `current_milestone`, `_active_candidates`, and `active_candidate`, requiring full Zen revalidation |
| Material Replan | Changes goal, acceptance criteria, decision invariants, or destructive side effects; requires explicit user re-approval; ends active execution/review, increments `plan_version`, marks ALL existing Zen `GO` verdicts and Halo receipts `STALE`, clears active/completed state |
| Resolve blocker | Remove blocker only on `OBSERVED` resolution evidence; removal never promotes a milestone |

An empty `current_milestone` means no execution or review is active. Duplicate or mismatched packets never authorize transitions. Global completion requires every current-plan milestone completed with a valid non-stale Zen `GO`, no active blockers, matching `plan_version`, and directly observed evidence.

## Track verification & Halo vs. Zen distinction

| Track | Halo Policy | Zen Policy | Storage & Badge |
|---|---|---|---|
| **Track L** | `REQUIRED` | `OMITTED` by default (escalate if high-risk) | `.ntg/lightweight-runs.jsonl` (`HALO_LIGHTWEIGHT`) |
| **Track S** | `CONDITIONAL` | `REQUIRED` | `.ntg/ledger.json` (`ZEN_DURABLE`) |
| **Track M** | `REQUIRED` | `REQUIRED` (per milestone) | `.ntg/ledger.json` (`ZEN_DURABLE`) |

`LedgerKernel` and `LightweightLog` store `halo_reviews` and `zen_verdicts` in separate typed structures. Halo `ACCEPT` closes Track L (`HALO_LIGHTWEIGHT`) only when fresh and bound; it **never** satisfies Track S/M or high-risk Zen `GO` requirements (`ZEN_DURABLE`).

### Halo review binding & staleness invalidation

Every Strix Halo `ReviewRequest` (from `steamroller`, `bulldozer`, or `bobcat`) and `HaloReviewRecord` (`ACCEPT | REVISE | ESCALATE`) binds to:
- `candidate_id_or_run_id`
- `reviewed_diff_digest`
- `acceptance_criteria_digest`
- `plan_version`
- `evidence_basis`

Any change to delivered files/diff digest, acceptance criteria, `plan_version`, or evidence basis invalidates prior Halo `ACCEPT` as `STALE`. Stale Halo `ACCEPT` verdicts cannot be reused.

## Bulldozer, workers & Strix Halo

- **Bulldozer (`Gemini 4 Neon High`, `Neon XHigh` when needed)**: Accepts one current-version milestone packet, coordinates `jaguar`, `puma`, `bobcat`, and `strix-halo`, and holds **general `run_command` shell access** guarded universally across shell and file-mutation tools by `hooks/shell-safety-guard.py`. Leads root-cause failure recovery (replacing retired Excavator) alongside `instinct`. Cannot mutate protected ledger/hook/plugin paths, invoke Zen, or issue `result_ref`.
- **Jaguar (`Gemini 3.8 Flash Low`)**: `READ_ONLY` codebase scout under Lightweight Worker Harness. Tasks needing deep cross-cutting reasoning reroute cleanly to `bobcat` / `bulldozer`.
- **Puma (`Gemini 3.8 Flash Low`)**: Separate mechanical, formatting, and config worker under Lightweight Worker Harness (NOT merged into `bobcat`). Substantive code/state/test tasks reroute to `bobcat`.
- **Bobcat (`Gemini 4 Hydrogen Medium`)**: Substantive implementation, refactoring, stateful/API logic, bug fixes, and test authorship (`run_command` guarded; `invoke_subagent` limited to `strix-halo`).
- **Strix Halo (`Gemini 4 Neon Medium`, `Neon High` when needed)**: `READ_ONLY` cross-caller reviewer (`steamroller`, `bulldozer`, `bobcat`) returning `ACCEPT | REVISE | ESCALATE`. Evaluates strictly from inspected artifacts and bound digests (never trusting caller summaries) and escalates to `Neon High` or heterogeneous `Zen` when risk warrants.

## Model-Aware Harness & observation-first telemetry

- **Layer 1 (Model-Common Calibration)**: Preserves native model family traits; targets only cross-model friction (evidence classification `OBSERVED`/`INFERRED`/`UNKNOWN`, interface clarity, no silent assumption filling).
- **Layer 2 (Role-Specific Directives)**: Authoritative role boundaries, tool scopes, and Track L/S/M contracts without micro-management.
- **Layer 3 (`ContextDigest` & Tool Optimization)**: Auto-injects `scope_map`, `git_diff_stat`, `changed_symbol_ranges`, `failure_summary`, and digest bindings into packets.
- **Lightweight Worker Harness**: Bounds `jaguar`/`puma` (`3.8 Flash Low`) inputs, caps read contexts, enforces explicit fact/edit schemas, and emits clean reroute signals when tasks exceed Flash Low capacity.
- **Observation-first telemetry (`hooks/telemetry-guard.py`)**: Replaces retired hard-count `hooks/budget-guard.py` completely. Records telemetry in `.ntg/telemetry.jsonl` evaluating output novelty, `OBSERVED` workspace state change, task progress, and post-failure/edit retry context. Repetition count is never a count-only auto-block threshold. Orchestration-level milestone recovery caps (`LedgerKernel.max_recovery_retries`, default `3`) remain strictly at the milestone retry boundary.

## Universal mutation safety guard & sole writers

`hooks/shell-safety-guard.py` enforces unconditionally across **BOTH `run_command` AND file-mutation tools** (`write_to_file`, `replace_file_content`, `multi_replace_file_content`, `write_file`, `edit_file`) with **zero model-controlled bypass markers or shell exceptions**:
1. **Protected paths**: Direct writes, edits, truncations, moves, or deletes targeting `.ntg/ledger.json`, `.ntg/ledger.json.lock`, `.ntg/lightweight-runs.jsonl`, `hooks.json`, `hooks/*.py`, or `plugin.json` are unconditionally denied for all model-facing tool calls. Sole authoritative writers are `LedgerKernel` (`src/core/ledger-kernel.mjs`), `LightweightLog` (`src/core/lightweight-log.mjs`), `LockManager` (`src/core/lock-manager.mjs`), and the 1.x Compatibility Adapter (`src/core/v1-compat.mjs`) via internal host-process APIs.
2. **Role-mutation authority**: Non-mutating / `READ_ONLY` roles (`zen`, `strix-halo`, `jaguar`, `piledriver`, `instinct` via runner-injected `NTG_ACTIVE_ROLE`) are denied file-mutation tools and mutating shell commands across both pathways. `zen` additionally enforces strict read-only verification commands via `hooks/zen-shell-guard.py` (`NTG_ACTIVE_ROLE=zen` or `NTG_ZEN_VERIFY=1`).
3. **Privilege & destructive prevention**: Denies `sudo -S`/`--stdin`, password loops, `su`, `pkexec`, localhost root SSH, shell-history credential mining, exploratory full-system upgrades, and destructive host/repo operations.
4. **Anti-spoofing**: Denies attempts to unset or override `NTG_ACTIVE_ROLE`, `NTG_SUPERVISOR_PID`, or `SKIP_LIVE_TESTS`.
5. **Google AI Studio guarded tool-adapter parity**: `scripts/studio-runner.mjs` never embeds an unguarded standalone file/shell executor. `src/core/studio-tool-adapter.mjs` filters Gemini `functionDeclarations` strictly from `ROLE_AUTHORITY_TABLE`, validates every `functionCall` against `ROLE_AUTHORITY_TABLE` (with canonical workspace-boundary containment for `read_file`/`list_dir`), and passes every mutating or shell `functionCall` (`write_file`, `edit_file`, `run_command`) through the real Python pre-tool guards (`hooks/shell-safety-guard.py`, plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`), failing closed on denial, timeout, or malformed/non-zero guard exit.

## Exact-model policy table (`ModelRouter`)

| Role | Model policy | Effort | Invocation |
|---|---|---|---|
| `steamroller` | `Gemini 4 Neon` -> `Carbon` (when exposed) -> `Gemini 4 Argon` (excludes `gemini-pro-orchestrator-g1-pro`, `gemini-pro-orchestrator-neon`) | `Medium` | Interactive / `ModelRouter` |
| `piledriver` | `Carbon` (when exposed) -> `Gemini 4 Argon` | `High` | `ModelRouter` / runner |
| `bulldozer` | `Gemini 4 Neon` | `High` (`XHigh` when needed) | `ModelRouter` / runner |
| `strix-halo` | `Gemini 4 Neon` | `Medium` (`High` when needed) | Native / cross-caller `ReviewRequest` |
| `bobcat` | `Gemini 4 Hydrogen` | `Medium` | Native worker |
| `jaguar` | `Gemini 3.8 Flash` | `Low` | Native worker (Lightweight Harness) |
| `puma` | `Gemini 3.8 Flash` | `Low` | Native worker (Lightweight Harness) |
| `zen` | `Claude Sonnet 5.5` (quota fallback: `Gemini 4 Argon`) | `High` | Native invocation (`NTG_ACTIVE_ROLE=zen`) |
| `instinct` | `Claude Opus 5.5` | `Low` | `ModelRouter` / runner |
| `navi` | `Gemini 4 Neon` (Experimental; legacy fallback: `Gemini 4 Argon` via `NTG_NAVI_EXPERIMENTAL_NEON=0` or `legacyFallback: true`) | `Medium` | Isolated desktop leaf |

`listInstalledModels()` caches `agy models` at runner session scope (#230).

## Google AI Studio Provider & Model Mapping (v2.2.0)

- **Provider selection (`src/core/studio-config.mjs`, `src/core/model-router.mjs`, `scripts/runner.mjs`, `scripts/ntg-vnext.mjs`, `scripts/ntg-command.mjs`, `src/runtime/steamroller-controller.mjs`, `src/runtime/track-runner.mjs`):** Supported providers are `agy` (default), `google-ai-studio`, and `auto`, chosen via `--provider <agy|google-ai-studio|auto>`, `NTG_PROVIDER`, or programmatic `opts.provider`. Invalid values fail closed with `UNKNOWN_PROVIDER`.
- **Credentials & redaction:** Reads `GOOGLE_AI_STUDIO_API_KEY` (primary) or `GOOGLE_API_KEY` (fallback), sent solely as the `?key=` query parameter to `https://generativelanguage.googleapis.com/v1beta`. `redactStudioKey` and `redactStructuredValue` redact both raw and URL-encoded keys across all results, errors, `stderr` (before truncation), tool outputs, logs, telemetry, and ledger state.
- **8-level deterministic model resolution precedence (`src/core/studio-config.mjs`):** (1) explicit `opts.studioModel`/`opts.model`/`opts.modelOverride`, (2) `NTG_STUDIO_MODEL_<ROLE>`, (3) per-role entry in `NTG_STUDIO_MODELS_JSON`, (4) `NTG_STUDIO_MODEL`, (5) `"default"`/`"*"` in `NTG_STUDIO_MODELS_JSON`, (6) per-role entry in `.ntg/studio-models.json` (or `NTG_STUDIO_CONFIG_PATH`), (7) `"default"`/`"*"` in config file, (8) built-in `STUDIO_ROLE_DEFAULT_MODELS[role]`.
- **Guarded multi-turn function calling (`enableTools: true`, `DEFAULT_MAX_TOOL_TURNS = 8`):** Per-role default Studio models (`STUDIO_ROLE_DEFAULT_MODELS`) and `ROLE_AUTHORITY_TABLE`-filtered `functionDeclarations`:

| Role(s) | Default Studio Model | Allowed Studio `functionDeclarations` | AGY Quota Failover (`auto` / `studioFallback`) |
|---|---|---|---|
| `piledriver`, `strix-halo`, `instinct` | `gemini-2.5-pro` | `read_file`, `list_dir` | Transparent (`isStrictlyReadOnlyRole`) |
| `jaguar` | `gemini-2.5-flash-lite` | `read_file`, `list_dir` | Transparent (`isStrictlyReadOnlyRole`) |
| `steamroller` | `gemini-2.5-pro` | `read_file`, `list_dir`, `invoke_subagent` (excludes `navi`) | Fail-closed (`requires_state_aware_handoff: true`) |
| `navi` | *Unsupported (`STUDIO_ROLE_UNSUPPORTED`)* | *Fail-closed (requires isolated `cu` MCP + private HOME)* | Fail-closed (`requires_state_aware_handoff: true`, AGY only) |
| `puma` | `gemini-2.5-flash-lite` | `read_file`, `list_dir`, `write_file`, `edit_file` | Fail-closed (`requires_state_aware_handoff: true`) |
| `zen` | `gemini-2.5-pro` | `read_file`, `list_dir`, `run_command` | Fail-closed (`requires_state_aware_handoff: true`) |
| `bobcat` | `gemini-2.5-flash` | `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command`, `invoke_subagent` | Fail-closed (`requires_state_aware_handoff: true`) |
| `bulldozer` | `gemini-2.5-pro` | `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command`, `invoke_subagent` | Fail-closed (`requires_state_aware_handoff: true`) |
