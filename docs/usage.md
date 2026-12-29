# Usage

[한국어](ko/usage.md) · [Product and installation](../README.md#installation) · [Current status](status.md)

For clear, bounded work without an existing ledger or a separate review or execution request, edit and test in this conversation. There is no ledger, independent verdict or automatic resume. Clarify uncertain scope and get permission for destructive actions. For reviewed work, approve a plan, initialize the ledger, use `begin` before edits and `submit` afterward. Halo is required only for risky or explicitly escalated submissions.

## Running with /ntg

Enter directly in an `agy` session:

```text
/ntg <task>
```

- For unattended work, approve the S/M plan before execution. Bobcat implements and repairs. The controller checks each result and requests Halo on every M milestone, conditionally on S. Track L needs fresh Halo acceptance and Zen only on escalation. With a plan, Track L stops as `BLOCKED` if the worker reports a file outside `bounded_scope`. If an explicitly requested plan file or milestone ID cannot be resolved, Track L refuses with `BLOCKED` instead of substituting the worker's scope. A scope entry ending in `/` must remain a directory: a file, link, FIFO, socket, or other non-directory at that path makes the snapshot unreadable and blocks review/final completion instead of counting as a deletion. An interrupted escalation can be retried under the same run ID only for the same task and planned scope.
- Zen reviews the entire S/M result once at the end. Early mistakes may be found later. Existing ledgers keep their original roles and procedure. Inspect status before resuming; do not replace the ledger. `/ntg graph` shows recorded dependencies.
- See the [organization chart and tool limits](architecture.md).

## CLI Usage (`ntg-vnext` & `ntg-command`)

Save the approved plan as `plan.json`. Use `ntg-vnext` below; `node scripts/ntg-command.mjs` is a separate helper for common commands in a checkout.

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

Milestone ids `__proto__`, `prototype`, and `constructor` are reserved and rejected in plans and in planless `--milestone` on `run`/`resume`, before any provider call or ledger write; use ordinary ids.

Initialize and inspect status:

```bash
ntg-vnext init --ledger .ntg/ledger.json --plan plan.json
ntg-vnext status --ledger .ntg/ledger.json
```

### Reviewed work in this conversation

```bash
ntg-vnext begin --ledger .ntg/ledger.json --milestone m1
```

Edit and test here. Save `.ntg/submission.json` with all paths changed since the first `begin` and evidence you actually observed. For queued repairs, also list paths that differ from the accepted files or, on retry, from the last delivery in this rejection round, even if you restored the original `begin` contents. Replace this example result with your own.

```json
{"changes_made":["src/server.js"],"verification_evidence":[{"classification":"OBSERVED","criterion":"GET /health returns 200 and a status field","result":"GET /health returned 200 with status ok"}]}
```

```bash
ntg-vnext submit --ledger .ntg/ledger.json --milestone m1 --packet .ntg/submission.json
```

Use `--packet -` for standard input. Include a `coverage_table` when required. The host fingerprints files and checks scope and test integrity. Add `--escalate` to require Halo; you cannot lower risk. Repeat for `m2`. Recovery or rejection does not reset the baseline for this plan version. If a queued repair restores a file to its first `begin` contents, report it if it differs from the accepted file or, on retry, from the last delivery in this rejection round. Restore the files or approve a revised plan if the scope changed.

### Unattended execution

Alternatively, run milestones in dependency order. `--track L|S|M` and `--provider agy|google-ai-studio|auto` are optional:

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

### Official children (interactive direct sessions)

Official AGY children are the default for interactive direct Bobcat, Strix Halo and Piledriver calls when `NTG_SUBAGENTS` is unset and the provider is `agy`. Before starting AGY, set it to a comma-separated list to enable only listed roles, or an empty string to keep `agy --print`. Studio and `auto` keep their own routes. An official failure never retries through the CLI. Registration, Stop and transcript checks are local evidence, not protection against a same-user rewrite.

The first eligible AGY `begin` checks `agy --version` once per ledger (five-second limit). With a working CLI, Zen and Instinct keep their CLI routes. If the executable is missing or the check fails, Zen uses an official Gemini 4 Carbon High child and Instinct is skipped. Only that `begin` prints “Install the agy CLI to use Zen with Sonnet 5.5 High.” on stderr. `status`, recovery and later milestones reuse the decision silently. Installing the CLI affects new ledgers, not the current one. An explicit role list must include `zen` to allow that child.

When `submit`, `finish-halo` or a gate retry returns `ZEN_REVIEW_NEEDED`, pass `invoke_subagent` unchanged, then run `ntg-vnext review --ledger .ntg/ledger.json --review-id ID --conversation-id CHILD`. Repeat that command with the same IDs for `WAITING_FOR_STOP`. Only a verified GO counts.

`status` also summarizes the last lightweight run beside the ledger: task, outcome, worker changes, reviewer verdict, models and timing. A finished Track L run is not a durable delegation. A malformed log tail produces a warning, not a failed status. A missing ledger still exits 1 without creating its directory.

After `begin`, request help only if wanted: `ntg-vnext assist --ledger .ntg/ledger.json --role bobcat --task "Implement the approved scope"` (or `--role piledriver` for advice). Pass the returned `invoke_subagent` arguments unchanged. Finish with `assist --role ROLE --request-id ID --conversation-id CHILD` on the same ledger. Check the result before submitting. If `submit` returns `HALO_REVIEW_NEEDED`, make the specified call, then use `ntg-vnext finish-halo --ledger .ntg/ledger.json --review-id ID --conversation-id CHILD`. If the official call is unavailable or fails, the helper returns a clear error; do not omit the child ID to request `agy --print` fallback. To keep `agy --print` for a role, set `NTG_SUBAGENTS` to an explicit list that excludes it (or to an empty string for all roles) before starting AGY, or use `--provider auto`, which never uses official children. Inspect any partial worker edits first. Never relay a verdict yourself.

A Halo receipt is a failed review on every route when its child `status` is a failure (`BLOCKED`, `NEEDS_INSPECTION`, `NEEDS_DEEP`, `REROUTE_REQUIRED`, `FAILED`, `ERROR`, `COMPLETED`, `INVALID_WORKER_RESULT`, `NO-GO`, cancellations, or `PLANNING_*`), even if `verdict` is `ACCEPT` and every binding matches. Native `agy --print` and supplied receipts are not exempt: the run stops with exit 2, `verified:false`, no Zen call, no acceptance, and no completion.

A child message can arrive before its Stop receipt. If the helper returns `WAITING_FOR_STOP` after up to five seconds, repeat the same finish command with the same IDs. Do not launch another child or omit its ID.

The final message must contain one JSON object, bare or inside a single JSON fence. Only blank lines or standalone Markdown links to `file://` URIs may follow. Inspect the worker packet; `assist` does not submit it. A tool refusal is recorded in `refused_calls` when the matching error row proves that the hook blocked that specific call. Every other call must pass replay. A denial receipt alone is not proof. Check the reported refusals for missing evidence.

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
  - `gemini-2.5-pro`: `steamroller`, `piledriver`, legacy `bulldozer`, `strix-halo`, `zen`, `instinct`
  - `gemini-2.5-flash`: full Bobcat
  - `navi` (`STUDIO_UNSUPPORTED_ROLES`) requires isolated desktop/MCP execution (`cu` MCP + private HOME) and fails closed (`STUDIO_ROLE_UNSUPPORTED`) on `google-ai-studio`
  - `gemini-2.5-flash-lite`: restricted Bobcat and legacy Jaguar/Puma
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
  "strix-halo": "gemini-2.5-pro"
}
```

Example inline per-role override:

```bash
GOOGLE_AI_STUDIO_API_KEY="your-key" NTG_STUDIO_MODEL_BOBCAT=gemini-2.5-pro ntg-vnext run --ledger .ntg/ledger.json --provider google-ai-studio
```

### Guarded tool-adapter function calling

`src/core/studio-tool-adapter.mjs` and `scripts/studio-runner.mjs` preserve Capability vs. Authority Decoupling across providers:

- Advisors and Halo read files and list directories. Read-only Bobcat and advisors can search via guarded commands; `no_shell` Bobcat can edit but cannot use commands. Full Bobcat adds guarded commands. No Bobcat delegates. Zen can run read-only verification commands. Steamroller may delegate to supported roles, excluding Navi.
- Multi-turn Studio tool loops share one wall-clock timeout budget (`deadlineMs`) across all model turns, Python guards, shell commands, and `invoke_subagent` delegations.
- Every `functionCall` is validated against `ROLE_AUTHORITY_TABLE` (with canonical workspace-boundary containment for `read_file` and `list_dir`, plus caller/recursion/depth bounds for `invoke_subagent`), and every mutating or shell `functionCall` (`write_file`, `edit_file`, `run_command`) passes through the universal Python pre-tool guards (`hooks/shell-safety-guard.py`, plus `hooks/zen-shell-guard.py` with `NTG_ACTIVE_ROLE=zen` for `zen`) before execution, failing closed on denial, timeout, or malformed/non-zero guard exit.

### Safe AGY quota failover (`--provider auto`)

When a Google AI Studio API key is configured, failover distinguishes pre-invocation routing from post-launch runtime exhaustion:

- **Pre-invocation AGY catalog/slug unavailability (`--provider auto` only, before any AGY subprocess runs):** If AGY catalog/slug resolution fails with `UnresolvedModelSlugError` (excluding `EXCLUDED_MODEL`, `INVALID_OVERRIDE`, `AGY_REFUSED_UNDER_NODE_TEST`, and `AuthorityExpansionError`), no AGY subprocess has executed yet (zero replay risk), so `invoke()`, `nativeSpecialist()`, and `nativeZen()` route directly to `google-ai-studio` for any Studio-supported role (`isStudioSupportedRole`, excluding `navi`) with provenance metadata (`provider: "google-ai-studio"`, `fallback_from: "agy"`, and `fallback_reason`; no `fallback_from_slug`). `studioFallback: true` alone does not trigger this pre-invocation path.
- **Post-launch runtime AGY quota exhaustion (`--provider auto` or `studioFallback: true`):** If an already-invoked AGY call fails with `RESOURCE_EXHAUSTED` or `ARGON_QUOTA_EXHAUSTED`:
  - Only strictly read-only roles without effects, general shell or delegation (including `read_only` Bobcat) qualify for transparent quota replay. After launch, other roles need a state-aware handoff. Check files and ledger before resuming with `--provider google-ai-studio`.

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

See [Internals](internals.md) and [guarded Git reads and Git LFS](architecture.md#guarded-git-reads-and-git-lfs) for the hook policy.

## Install details

CLI registration requires **Node.js 18+**, **Antigravity CLI (`agy`) >= 1.3.0** on your `PATH`, and working model access. The GUI-only route above applies to runtime availability, not plugin installation. Global installation automatically registers the `agy` plugin via `postinstall`:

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

You can also run `npx --yes native-gravity`, `bunx native-gravity`, the curl installer (`curl -fsSL https://raw.githubusercontent.com/sleegme/native-gravity/v3.0.0/scripts/install.sh | sh`), or PowerShell (`irm https://raw.githubusercontent.com/sleegme/native-gravity/v3.0.0/scripts/install.ps1 | iex`).

The installer checks `agy plugin list --json` first. It removes `native-gravity` only if present, including a disabled copy, then installs and checks that the plugin is enabled. A failed or unreadable list or an uninstall failure stops the install.

Current release: version 3.0.0, alpha, validated across offline deterministic JS + Python test suites and host `agy models` policy surface checks.

Current limits: Crash lock PID+token termination recovery uses Linux `/proc` and Python `os.pidfd_open`; only one session owns `.ntg/ledger.json.lock` at a time.

## Reporting issues

```bash
ntg-report-issue --ledger .ntg/ledger.json
```

Previews a redacted diagnostic report locally (`issue-preview.md`) without mutating ledger progress.

On failure the `/ntg` skill helper (`ntg-command`) prints a reporting hint to stderr and never asks for consent, even with a pseudo-terminal. AGY can supply input through the model; that is not the owner’s consent. Running `ntg-vnext` directly in an interactive terminal can still ask unless `CI` is present or `NTG_NO_REPORT_PROMPT=1`. Answering `y` or `yes` creates and prints the preview. Only a separate, explicit `yes` at the GitHub confirmation starts submission.

## More documentation

- [Organization chart](architecture.md): who implements, verifies and resumes.
- [Internals](internals.md): implementation details for maintainers.
- [Navi](navi/README.md): isolated, bounded Linux desktop tasks through Steamroller.
- [NTG 2.0 Contract](specs/ntg-2.0-architecture-contract.md): canonical Season 2 technical contract.
- [Status](status.md): verified capabilities, known limits, and validation history.
- [Versioning](versioning.md): release policy and compatibility history.
