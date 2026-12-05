# Usage

[한국어](ko/usage.md) · [Product and installation](../README.md#installation) · [Current status](status.md)

Run NTG from any project directory — even a clean directory with no existing `AGENTS.md` or git history. You provide a task (or a `plan.json` file); Steamroller automatically selects the right track (**Track L**, **Track S**, or **Track M**) and internal specialists without requiring environment configuration.

## Running with /ntg

Enter directly in an `agy` session:

```text
/ntg <task>
```

- **Fresh task (Track L vs. Track S/M):**
  - Small, bounded low-risk work (`Track L`) executes through lightweight specialists and a fresh bound **Strix Halo** review (`HALO_LIGHTWEIGHT`), logged in `.ntg/lightweight-runs.jsonl`. High-risk tasks automatically escalate to independent Zen verification.
  - Substantive single-milestone (`Track S`) or multi-milestone (`Track M`) work presents a concise plain-language summary and waits for **one initial confirmation** before initializing `.ntg/ledger.json` and executing (`run --all`).
- **Resuming existing progress:** When `.ntg/ledger.json` already exists, `/ntg` checks current status and resumes execution (`run --all`) without discarding verified work.
- **Progress graph (`/ntg graph`):** Visualizes milestone dependencies and statuses side-by-side via `ntg-dag` without modifying progress.
- **Zero manual path env setup:** `skills/ntg/SKILL.md` resolves `scripts/ntg-command.mjs` relative to the installed plugin automatically.
- **Real verification boundaries:** Strix Halo quality review (`ACCEPT | REVISE | ESCALATE`) and independent Zen verification (`GO | NO-GO`) remain separate authorities; changed diffs or criteria invalidate prior Halo reviews automatically.

## CLI Usage (`ntg-vnext` & `ntg-command`)

You can also invoke the CLI directly (or via `node scripts/ntg-command.mjs`):

```json
{
  "goal": "Add a health-check endpoint to the example service",
  "constraints": ["No new dependencies"],
  "plan_version": "v1",
  "milestones": [
    {
      "id": "m1",
      "title": "Implement the endpoint",
      "objective": "Serve GET /health with {\"status\": \"ok\"}",
      "acceptance_criteria": ["GET /health returns 200 and a status field"],
      "non_goals": ["Metrics or readiness probes"],
      "dependencies": [],
      "bounded_scope": ["src/server.js"]
    },
    {
      "id": "m2",
      "title": "Cover it with a test",
      "objective": "Add one automated test for GET /health",
      "acceptance_criteria": ["A test asserts the 200 response and status field"],
      "non_goals": ["Full coverage of other routes"],
      "dependencies": ["m1"],
      "bounded_scope": ["tests/server.test.js"]
    }
  ]
}
```

Initialize and inspect status:

```bash
ntg-vnext init --ledger .ntg/ledger.json --plan plan.json
ntg-vnext status --ledger .ntg/ledger.json
```

Run milestones in dependency order (`--track L|S|M` and `--provider <agy|google-ai-studio|auto>` optional):

```bash
ntg-vnext run --ledger .ntg/ledger.json --all
```

Run only the next ready milestone or target a specific one:

```bash
ntg-vnext run --ledger .ntg/ledger.json
ntg-vnext run --ledger .ntg/ledger.json --milestone m1
```

Revise a plan:

- **Tactical Replan** (updates remaining steps/milestones while preserving the user goal and invariants; increments `plan_version` and marks prior Zen `GO` / Halo verdicts `STALE`):

```bash
ntg-vnext tactical-replan --ledger .ntg/ledger.json --plan plan-v2.json
```

- **Material Replan** (changes goal, acceptance criteria, invariants, or destructive scope; requires explicit user re-approval):

```bash
ntg-vnext replan --ledger .ntg/ledger.json --plan plan-v2.json
```

Ask for planning advice (`plan`) or alternate causal framing (`alt`):

```bash
ntg-vnext plan --ledger .ntg/ledger.json --task "How should we structure verification for the health endpoint?"
ntg-vnext alt --ledger .ntg/ledger.json --milestone m1 --task "Challenge our current diagnosis of the failing endpoint"
```

## Google AI Studio Provider & Quota Failover

NTG supports running roles through the **Google AI Studio** REST API directly or as a safe quota failover behind `agy`.

### Provider selection (`--provider` / `NTG_PROVIDER`)

- **Supported values:** `agy` (default), `google-ai-studio`, `auto`. Any other value fails closed with `UNKNOWN_PROVIDER`.
- **Where accepted:** `ntg-vnext` (`init`, `plan`, `status`, `run`, `review`, `alt`, etc.), `scripts/ntg-command.mjs` (`init`, `status`, `run`, `resume`, `review`; forwarded to `ntg-vnext`, excluded from `graph`), and `scripts/runner.mjs`, or via the `NTG_PROVIDER` environment variable.

```bash
GOOGLE_AI_STUDIO_API_KEY="your-key" ntg-vnext run --ledger .ntg/ledger.json --all --provider google-ai-studio
GOOGLE_AI_STUDIO_API_KEY="your-key" ntg-vnext run --ledger .ntg/ledger.json --all --provider auto
GOOGLE_AI_STUDIO_API_KEY="your-key" NTG_PROVIDER=auto node scripts/ntg-command.mjs run --all
# or: node scripts/ntg-command.mjs resume --provider auto
```

### Credentials & key redaction

- Reads `GOOGLE_AI_STUDIO_API_KEY` (primary) or `GOOGLE_API_KEY` (fallback).
- Sent only as `?key=` to the Google AI Studio REST API (`https://generativelanguage.googleapis.com/v1beta`).
- Redacted (both raw and URL-encoded forms) from all results, errors, stderr, tool outputs, logs, telemetry, and ledger state.

### Per-role model mapping & override precedence

Configured via `src/core/studio-config.mjs` and `src/core/model-router.mjs`:

- **Default per-role mapping:**
  - `gemini-2.5-pro`: `steamroller`, `piledriver`, `bulldozer`, `strix-halo`, `zen`, `instinct`
  - `gemini-2.5-flash`: `bobcat`
  - `navi` (`STUDIO_UNSUPPORTED_ROLES`) requires isolated desktop/MCP execution (`cu` MCP + private HOME) and fails closed (`STUDIO_ROLE_UNSUPPORTED`) on `google-ai-studio`
  - `gemini-2.5-flash-lite`: `jaguar`, `puma`
- **Deterministic 8-level override precedence (highest to lowest):**
  1. Explicit option (`opts.studioModel` / `opts.model` / `opts.modelOverride`)
  2. Per-role env var `NTG_STUDIO_MODEL_<ROLE>` (e.g., `NTG_STUDIO_MODEL_STRIX_HALO`, `NTG_STUDIO_MODEL_BOBCAT`)
  3. Per-role entry in `NTG_STUDIO_MODELS_JSON`
  4. Global env var `NTG_STUDIO_MODEL`
  5. Default (`"default"` / `"*"`) entry in `NTG_STUDIO_MODELS_JSON`
  6. Per-role entry in optional config file (`.ntg/studio-models.json`, or custom path via `NTG_STUDIO_CONFIG_PATH`)
  7. Default (`"default"` / `"*"`) entry in config file
  8. Built-in per-role default above

Example `.ntg/studio-models.json`:

```json
{
  "default": "gemini-2.5-flash",
  "bobcat": "gemini-2.5-pro",
  "strix-halo": "gemini-2.5-pro",
  "jaguar": "gemini-2.5-flash-lite"
}
```

Example inline per-role override:

```bash
GOOGLE_AI_STUDIO_API_KEY="your-key" NTG_STUDIO_MODEL_BOBCAT=gemini-2.5-pro ntg-vnext run --ledger .ntg/ledger.json --provider google-ai-studio
```

### Guarded tool-adapter function calling

`src/core/studio-tool-adapter.mjs` and `scripts/studio-runner.mjs` preserve Capability vs. Authority Decoupling across providers:

- `ROLE_AUTHORITY_TABLE` determines which Gemini `functionDeclarations` are exposed to each Studio-supported role (`navi` fails closed with `STUDIO_ROLE_UNSUPPORTED` and is excluded from Studio `invoke_subagent` delegation):
  - `read_file`, `list_dir` for read-only and advisory roles (`piledriver`, `strix-halo`, `jaguar`, `instinct`)
  - `+ invoke_subagent` (constrained to Studio-supported `allowedDelegations` / `allowedCallers`, excluding `navi`) for `steamroller`
  - `+ write_file`, `edit_file` for `puma`
  - `+ run_command` for `zen`
  - `read_file`, `list_dir`, `write_file`, `edit_file`, `run_command`, `invoke_subagent` for `bobcat` (target `strix-halo`) and `bulldozer` (targets `jaguar`, `puma`, `bobcat`, `strix-halo`)
- Multi-turn Studio tool loops share one wall-clock timeout budget (`deadlineMs`) across all model turns, Python guards, shell commands, and `invoke_subagent` delegations.
- Every `functionCall` is validated against `ROLE_AUTHORITY_TABLE` (with canonical workspace-boundary containment for `read_file` and `list_dir`, plus caller/recursion/depth bounds for `invoke_subagent`), and every mutating or shell `functionCall` (`write_file`, `edit_file`, `run_command`) passes through the universal Python pre-tool guards (`hooks/shell-safety-guard.py`, plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`) before execution, failing closed on denial, timeout, or malformed/non-zero guard exit.

### Safe AGY quota failover (`--provider auto`)

When a Google AI Studio API key is configured, failover distinguishes pre-invocation routing from post-launch runtime exhaustion:

- **Pre-invocation AGY catalog/slug unavailability (`--provider auto` only, before any AGY subprocess runs):** If AGY catalog/slug resolution fails with `UnresolvedModelSlugError` (excluding `EXCLUDED_MODEL`, `INVALID_OVERRIDE`, `AGY_REFUSED_UNDER_NODE_TEST`, and `AuthorityExpansionError`), no AGY subprocess has executed yet (zero replay risk), so `invoke()`, `nativeSpecialist()`, and `nativeZen()` route directly to `google-ai-studio` for any Studio-supported role (`isStudioSupportedRole`, excluding `navi`) with provenance metadata (`provider: "google-ai-studio"`, `fallback_from: "agy"`, and `fallback_reason`; no `fallback_from_slug`). `studioFallback: true` alone does not trigger this pre-invocation path.
- **Post-launch runtime AGY quota exhaustion (`--provider auto` or `studioFallback: true`):** If an already-invoked AGY call fails with `RESOURCE_EXHAUSTED` or `ARGON_QUOTA_EXHAUSTED`:
  - **Strictly read-only, side-effect-free roles** (`piledriver`, `strix-halo`, `jaguar`, `instinct`) transparently fail over to `google-ai-studio` with provenance metadata (`provider: "google-ai-studio"`, `fallback_from: "agy"`, `fallback_from_slug`, `fallback_reason`).
  - **Effectful, delegating, shell-verifying, or desktop roles** (`bulldozer`, `steamroller`, `bobcat`, `puma`, `zen`, `navi`) never blindly replay; they fail closed with `requires_state_aware_handoff: true`, `fallback_provider`, `fallback_studio_model`, and `handoff_hint` so you can inspect workspace and ledger state before explicitly resuming with `--provider google-ai-studio`.

## Crash recovery & snapshots

If a previous process crashed on Linux (leaving `.ntg/ledger.json.lock` with a dead PID/token), run owner-verified recovery before resuming:

```bash
ntg-vnext recover --ledger .ntg/ledger.json --evidence "Observed the previous supervisor exit during milestone execution"
```

Read-only progress views (`ntg-dag` and `ntg-state-snap`):

```bash
ntg-dag --ledger .ntg/ledger.json --width 80 --no-color
ntg-state-snap --ledger .ntg/ledger.json
node scripts/ntg-command.mjs graph
```

To inspect a shipped fixture:

```bash
ntg-dag --ledger tests/fixtures/dag-view/all-states.ledger.json --width 80 --no-color
```

Internal architecture and hook guards are covered in [Internals](internals.md).

## Install details

You need **Node.js 18+**, **Antigravity CLI (`agy`) >= 1.3.0** on your `PATH`, and working model access. Global installation automatically registers the `agy` plugin via `postinstall`:

- **npm (<= 11):**

  ```bash
  npm i -g native-gravity
  # or: npm i -g @sleeg/ntg
  ```

- **npm 12+** (blocks dependency `postinstall` scripts by default via `allowScripts`):

  ```bash
  # Allow postinstall once during install
  npm i -g --allow-scripts=native-gravity native-gravity
  # or with @sleeg/ntg
  npm i -g --allow-scripts=native-gravity,@sleeg/ntg @sleeg/ntg

  # Optional: persist global allow-scripts for future updates
  npm config set allow-scripts=native-gravity --location=user
  ```

- **Bun** (blocks dependency `postinstall` scripts unless `--trust` is passed):

  ```bash
  bun add -g --trust native-gravity
  # or: bun add -g --trust @sleeg/ntg
  ```

If you installed without `--allow-scripts` (npm 12+) or `--trust` (Bun) and `postinstall` was skipped, run `ntg` once (or `native-gravity` / `ntg-vnext`) to register the `agy` plugin automatically (and add `native-gravity` and `@sleeg/ntg` to Bun's global `trustedDependencies` for future updates).

You can also run `npx --yes native-gravity`, `bunx native-gravity`, the curl installer (`curl -fsSL https://raw.githubusercontent.com/sleegme/native-gravity/v2.0.0/scripts/install.sh | sh`), or PowerShell (`irm https://raw.githubusercontent.com/sleegme/native-gravity/v2.0.0/scripts/install.ps1 | iex`).

Running the installer handles clean upgrades automatically (uninstalling the previous version before installing the new package).

Current release: version 2.0.0, alpha, validated across offline deterministic JS + Python test suites and host `agy models` policy surface checks.

Current limits: Crash lock PID+token termination recovery uses Linux `/proc` and Python `os.pidfd_open`; only one session owns `.ntg/ledger.json.lock` at a time.

## Reporting issues

```bash
ntg-report-issue --ledger .ntg/ledger.json
```

Previews a redacted diagnostic report locally (`issue-preview.md`) without mutating ledger progress.

## More documentation

- [Usage](usage.md): everyday workflows, examples and troubleshooting.
- [Architecture](architecture.md): NTG 2.0 hybrid design choices and track routing.
- [Internals](internals.md): implementation details for maintainers.
- [Navi](navi/README.md): isolated, bounded Linux desktop tasks through Steamroller.
- [NTG 2.0 Contract](specs/ntg-2.0-architecture-contract.md): canonical Season 2 technical contract.
- [Status](status.md): verified capabilities, known limits, and validation history.
- [Versioning](versioning.md): release policy and compatibility history.
