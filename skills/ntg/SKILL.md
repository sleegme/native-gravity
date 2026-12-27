---
name: ntg
description: Orchestrates single- and multi-step development tasks with Native Gravity 2.0 (NTG 2.0). Routes across Track L (HALO_LIGHTWEIGHT), Track S, and Track M (ZEN_DURABLE) via interactive Steamroller + LedgerKernel, checks status/resumes progress, or visualizes the milestone dependency graph.
---

# Native Gravity Task Entry Point (`/ntg`)

Use this skill when the user invokes `/ntg <task>`, `/ntg graph`, `/ntg version`, or asks Native Gravity to execute a task, view the progress graph, or check the installed version.

## Ordinary work in this conversation

For a clear, bounded ordinary request with no existing ledger and no request for independent review, find the relevant files, edit them and test them here. Do not create a ledger, start another conversation or dispatch a worker. Report the checks you actually ran and say plainly: **there is no independent verdict and no automatic resume**.

Do not take that shortcut for existing ledgers, unattended or isolated work, destructive changes, unclear scope, or an explicit request for a review or execution track. Clarify ambiguous scope and obtain authorization before destructive actions. Use the ledger workflow below for reviewed or unattended work.

## Responsibilities & Guardrails

- **Simple user entry point (#200):** Handle technical setup (plan initialization, Track L/S/M routing, runner invocation) seamlessly behind plain-language summaries. Never expose raw internal orchestration jargon (`result_ref`, internal ledger schemas, JSON scaffolding) or require `$NTG` environment variables unless explicitly requested.
- **Track L / S / M routing:**
   - **Track L (`HALO_LIGHTWEIGHT`):** For separately assigned work, use Bobcat read-only for factual discovery or no-shell for mechanical edits (Hydrogen Low). Return insufficient authority to the controller; never widen it on a worker's request. Verify with fresh bound Strix Halo (`ACCEPT`) and record lightweight history. Escalate to Zen only when Steamroller judges high risk.
  - **Track S / M (`ZEN_DURABLE`):** Substantive single-milestone (Track S) or multi-milestone / cross-cutting work (Track M). Present one concise plain-language plan and obtain **one initial confirmation** before running. Material Replans and confirmation gates require explicit user re-approval.
- **Preserve existing progress:** When `.ntg/ledger.json` already exists, never overwrite it. Inspect status first; only continue on an explicit request.
- **Packaged resolution:** Execute scripts via the packaged helper (`scripts/ntg-command.mjs`) resolved relative to this plugin.
- **Authority & role boundaries:** Preserve `mainAgent: false` on subagent definitions, keep dynamic model capability routing decoupled from role permissions, and let the real runner / LedgerKernel / independent Zen verifier govern durable verification (`GO` / `NO-GO`).

## Progress Graph Routing (`/ntg graph`)

When invoked with `/ntg graph` (or when the user asks to view or visualize the progress graph or milestone dependency DAG):
- **Do NOT** treat `graph` as a task or draft a plan.
- Run the packaged helper's `graph` subcommand:
  ```bash
  node "<helper-path>" graph --pane
  ```
- Forward optional flags if specified by the user:
  - `--ledger <path>` to target a custom ledger path (defaults to `.ntg/ledger.json`).
  - `--once` to print the graph once without opening a side pane or terminal.

## Version Routing (`/ntg version`)

When invoked with `/ntg version` (or when the user asks to view or check the installed Native Gravity version):
- **Do NOT** treat `version` as a task or draft a plan.
- Run:
  ```bash
  node "<helper-path>" version
  ```

## Step 1: Check Project State

Check if `.ntg/ledger.json` already exists in the workspace (including clean/empty project directories without `AGENTS.md`, git history, or `$NTG`).

### Case A: Ledger Exists (Resumption)

1. **Inspect status:**
   ```bash
   node "<helper-path>" status
   ```
2. **Summarize & Resume:**
   Summarize completed steps, active work, and blockers. A status request ends here. For direct work, continue from the stored baseline and `submit` below; never start a worker to replace its author. Use `review` only to retry a pending gate on unchanged work. For an explicit unattended resume:
   ```bash
   node "<helper-path>" resume
   ```

### Case B: No Ledger Exists (Fresh Task)

1. **Classify Track & Prepare Plan:**
   Assess task scope and risk cleanly:
   - Small, low-risk bounded work (`Track L`): run directly via lightweight workers + fresh bound Strix Halo (`HALO_LIGHTWEIGHT`), escalating to Zen only if high risk is identified.
   - For independent review of this conversation's work or durable unattended execution (`Track S` or `Track M`), prepare a plan internally (`goal`, `plan_version`, `constraints`, `milestones` with `id`, `title`, `objective`, `acceptance_criteria`, `non_goals`, `dependencies`, `bounded_scope`, `high_risk`, approved `verify` commands and any coverage probes). Identify risky milestones before approval.
2. **Present Plain-Language Summary & Request Single Confirmation:**
   **Never show raw plan JSON unless explicitly asked.** Present a concise summary in the user's language:
   - **What will happen:** 1–2 sentences on the goal.
   - **Steps:** plain-language bullet points (no internal IDs, field names, or raw file-path noise unless essential).
   - **Impact / safety:** note any deletions, overwrites, installs, or protected items. Call out irreversible changes separately.
   - **Verification:** one line stating independent review / check criteria.
   End with a single question asking to proceed (Korean: `"이대로 진행할까요?"`).
   Wait for user confirmation before initializing `.ntg/ledger.json` or running edits.
3. **Execute upon Confirmation:**
   - Save the internal plan to `plan.json` (or initialize directly into `.ntg/ledger.json`):
     ```bash
     node "<helper-path>" init --plan plan.json
     ```
   - For this conversation's reviewed work, follow **Direct submission** below instead of `run`.
   - For unattended work, use the runner:
     ```bash
     node "<helper-path>" run --all
     ```
   - **Selective initial planning:** `--piledriver auto` skips clear, bounded L and single-milestone S work. It requests advice for M, dependencies, multiple milestones, high risk, architecture, coordination or ambiguity. `always` and `never` explicitly override that selection. A skipped pass can be raised when risk emerges. If the runner returns `AWAITING_PLANNING_DECISION`, inspect `planning_pass.advice` and re-run with an explicit digest-bound decision token:
     ```bash
     node "<helper-path>" run --all --planning-decision PROCEED --planning-decision-digest "<advisory_digest>" --planning-decision-note "<brief rationale>"
     ```
     If you judge the advisory reveals a plan defect or unacceptable risk, pass `--planning-decision REPLAN_REQUIRED` (or adopt a Tactical/Material Replan). Once recorded for that `advisory_digest`, subsequent milestones and retries of the same `plan_version` proceed without re-prompting.
   - On subsequent Tactical Replans (same user goal and criteria), adapt remaining steps seamlessly; ask again only on Material Replans or confirmation gates.

## Direct submission

Only for a new-format approved durable plan. Keep old ledgers on their original procedure. Use the same project root throughout.

1. Before editing each milestone, run `node "<helper-path>" begin --milestone "<id>"`. This records the author, plan, pre-edit scope and test baseline without starting any model. Do not edit before it succeeds.
2. Implement and test here, only within the approved paths. Prepare `.ntg/submission.json` with `changes_made` (exact project-relative paths added, changed or deleted), `verification_evidence` (observed results), `unresolved_unknowns`, empty `scope_deviations`, and `coverage_table` when required. Never supply commands, digests, references or verdicts.
3. Run `node "<helper-path>" submit --milestone "<id>" --packet ".ntg/submission.json"`. Only risky direct milestones require Halo; `--escalate` can raise but never lower the requirement. Unattended M still requires Halo every time. Intermediate staging is not completion. Zen independently judges the entire finished result once, without editing it.
4. Correct a rejected input packet against the same active baseline. After a reviewer rejects work, return the findings to this conversation, `begin` the affected milestone again **before** repairing, then resubmit. For queued repairs, also report paths that differ from the accepted files or, on retry, from the last delivery in this rejection round, even if restored to their first `begin` contents. Do not dispatch a worker. Ask for a revised plan when the approved scope is insufficient.
5. If a `begin` was abandoned, confirm the edit session has ended. Use `node "<helper-path>" recover --evidence "<observed interruption>"` to release it without discarding edits or history. Repeating `begin` after recovery or rejection keeps the first baseline for this milestone and plan version. List every change since that first `begin`. Restore unauthorized changes without discarding user work, or obtain approval for a revised plan with a new version before taking a new baseline.

### Official subagents (interactive direct sessions)

Interactive direct Bobcat, Strix Halo and Piledriver calls use official AGY children by default when `NTG_SUBAGENTS` is unset and the provider is `agy`. The owner can set `NTG_SUBAGENTS` **before starting AGY** to a comma-separated list of individually checked roles, or to an empty string to opt out and keep `agy --print` routing. Explicit `google-ai-studio` routing stays on Studio; `auto` may route to `agy --print` (or Studio) instead of official children. If an official call is unavailable or fails, NTG reports an actionable error and never falls back to `agy --print`. No official children for unattended runs, old ledgers, Zen, Instinct or Navi. Ordinary edits without a review request still stay in this conversation.

- Inside an approved `begin` session only, if the owner requests a separate implementation worker or planning advice, run `node "<helper-path>" assist --role bobcat --task "<bounded task>"` or `node "<helper-path>" assist --role piledriver --task "<question>"`. Use Bobcat only for full implementation, not restricted discovery or no-shell editing. Planning advice never adopts a plan.
- When `submit` returns `HALO_REVIEW_NEEDED`, the assigned child is `strix-halo`. Do not retry the edits or supply a verdict.
- For each `invoke_subagent` object returned by the controller, call the official tool once with its **exact TypeName, Role, Model and Prompt**. Do not infer a tier, substitute `inherit`, paraphrase the prompt, define a replacement agent or pass child output as evidence. Wait until the child finishes and reports its actual conversation ID. The host checks its final response.
- For assistance, run `node "<helper-path>" assist --role <role> --request-id <request_id> --conversation-id <child-id>`. Inspect worker changes and tests yourself before `submit`. For Halo run `node "<helper-path>" finish-halo --review-id <review_id> --conversation-id <child-id>`. If the official call is unavailable or fails, do not omit `--conversation-id` to request `agy --print` fallback; the controller returns an actionable error and never uses `agy --print` for an official attempt. To use `agy --print` routing for an official-eligible role, the owner must configure `NTG_SUBAGENTS` before AGY starts; `--provider auto` also stays off official children and may use `agy --print`. Never replay partial edits; stop on `NEEDS_INSPECTION`.
- A child message can arrive before its Stop receipt. If the helper returns `WAITING_FOR_STOP` after up to five seconds, repeat the same finish command with the same IDs. Do not launch another child or omit its ID.
- The final message must contain one JSON object, bare or inside a single JSON fence. Only blank lines or standalone Markdown links to `file://` URIs may follow. Inspect the worker packet; `assist` does not submit it. A tool refusal is recorded in `refused_calls` when the matching error row proves that the hook blocked that specific call. Every other call must pass replay. A denial receipt alone is not proof. Check the reported refusals for missing evidence.
- The skill helper prints a reporting hint on failure even with a PTY. Do not start an issue report or answer a consent question on the owner’s behalf.
- Report the route and reason. A rejected, missing or unverifiable official transcript does not approve anything and never reaches Zen. `agy --print` routing is used when the owner opts out or excludes a role with `NTG_SUBAGENTS`, when `auto` resolves to AGY, and for unattended, legacy, Zen, Instinct and Navi paths. Studio is a separate provider path. It is never a fallback for a failed official attempt.

## Resolving the Packaged Helper

Resolve `scripts/ntg-command.mjs` inside this plugin:
1. Relative to this skill file: `../../scripts/ntg-command.mjs`
2. Or locate the plugin root via `agy plugin list --json` (entry `name == "native-gravity"`, field `path`) and use `<path>/scripts/ntg-command.mjs`.
Always wrap script and ledger paths in quotes to handle paths containing spaces.
