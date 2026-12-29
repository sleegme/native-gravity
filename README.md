# Native Gravity (NTG)

[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/sleegme/badge.svg)](https://hub.xerj.org/contributors/sleegme)

[한국어](docs/ko/README.md)

## What is NTG?

Native Gravity is an Antigravity CLI (`agy`) plugin. Start with `/ntg <task>` and say whether you want independent review or unattended execution.

For clear, bounded work without an existing ledger or a separate review or execution request, edit and test in this conversation. There is no ledger, independent verdict or automatic resume. Clarify uncertain scope and get permission for destructive actions. For reviewed work, approve a plan, initialize the ledger, use `begin` before edits and `submit` afterward. Halo is required only for risky or explicitly escalated submissions.

## Who checks the work?

- **Unattended work:** Bobcat implements, recovers interrupted reports and repairs. The controller runs checks and calls Strix Halo. Track L needs fresh Halo acceptance, with Zen only on escalation. In durable work Halo is conditional on S and required at every M milestone.
- **Final review:** Zen never edits. It checks the whole S/M result once at the end, so an early mistake may be found later. Old ledgers retain their previous procedure and roles.
- **Access:** Models do not grant permissions. The [organization chart and hook limits](docs/architecture.md) explain Bobcat’s three access levels, the owner’s unguarded workflow tool and what happens if a hook fails.

## Installation

Requires Node.js 18+ and Antigravity CLI (`agy`) >= 1.3.0.

### Global install (auto-registers the `agy` plugin via `postinstall`)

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

> **If install scripts were skipped** (for example, `npm i -g` on npm 12+ without `--allow-scripts`, or `bun add -g` without `--trust`), run `ntg` once (or `native-gravity` / `ntg-vnext`) to register the `agy` plugin automatically and add `native-gravity` and `@sleeg/ntg` to Bun's global `trustedDependencies` for future updates.

### One-shot or direct GitHub script install

You can also run the installer directly (`npx` / `bunx`) or use the `curl` and `irm` scripts, which download directly from GitHub and do not require `npm` or `npx` on PATH (only Node.js or Bun).

```bash
npx --yes native-gravity
```

```bash
bunx native-gravity
```

```bash
curl -fsSL https://raw.githubusercontent.com/sleegme/native-gravity/v3.0.0/scripts/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/sleegme/native-gravity/v3.0.0/scripts/install.ps1 | iex
```

`ntg update` upgrades any existing install (npm, Bun, curl, or irm) to the latest release and prints the old -> new version.

## Usage

Enter `/ntg` in an `agy` session:

```text
/ntg <task>
```

For reviewed or unattended S/M work, confirm the plan first. To see the recorded milestone graph:

```text
/ntg graph
```

To route via direct Google AI Studio or hybrid AGY-with-failover mode, pass `--provider <agy|google-ai-studio|auto>` or set `NTG_PROVIDER` (default `agy`) along with `GOOGLE_AI_STUDIO_API_KEY=...` (see [docs/usage.md](docs/usage.md) for per-role model mapping and failover behavior).

See [docs/usage.md](docs/usage.md) for detailed usage instructions, [docs/architecture.md](docs/architecture.md) for the Season 2 architecture overview, and [docs/status.md](docs/status.md) for current verification records.

## License

This project is source-available under [MIT + NO CLAUDE (MITNC-1.0)](LICENSE).
Independent users may choose any tool, including Claude, for their own work.
Section 2 excludes Anthropic and the parties it defines. Keep that exclusion
when redistributing the work. Earlier MIT releases remain under MIT.

### Why MITNC?

NTG lets developers choose which models plan, implement, and review a change.
I want developers to keep that choice. Anthropic’s [December 2026 research policy](https://www.anthropic.com/news/expanding-safeguards-ai-research)
limits some LLM research capabilities in public models while exempting its own
internal research models from those limits. I adopted MITNC to register my
objection to that difference.

> Anthropic reserves the right to restrict access to its technology.
>
> **So do I.**

[Why I adopted MITNC · Sources](docs/WHY-MITNC.md) · [한국어](docs/WHY-MITNC.md#한국어)
