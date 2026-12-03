# Model Behavior Profiles (#75)

NTG treats the chosen model as a quality variable: different models show
different reasoning styles, failure modes, and stability. This directory
holds per-model profiles so role definitions can map a `model:` tier to a
concrete behavioral contract instead of a name.

> **Provisional research.** Profiles record hypotheses and partial observations;
> they do not change deployed routing (see [Internals](../internals.md#invocation-policy)).
> Statuses are `stub` (no evidence), `draft` (some observations), `partial` or
> `calibrated`. The collection pipeline below is a maintainer-local tool, not a
> shipped product feature.

## Schema

Each profile is one Markdown file (`<model>.md`) with this shape:

```markdown
# <model id> — profile
**Status:** stub | draft | partial | calibrated   **Last evidence:** <date or "none">

## Strengths
- <observed pattern>

## Known biases / failure modes
- <observed pattern + consequence>

## Recommended role mapping
| Role tier | Fit | Reason |
|---|---|---|
| planner | strong/medium/weak/none | ... |
| executor | ... | ... |
| gate / reviewer | ... | ... |
| specialist (explore/design) | ... | ... |

## Gate-checklist variants
- <things the gate reviewer should watch specifically for this model>

## Evidence sources
- <links to runs/issues/QA notes>
```

The native `model:` values accepted by AGY 1.3.6 are tiers (`inherit`,
`flash`, `pro`, `flash_lite`), not exact slugs. Native `pro` did not select
Argon in observed child metadata; exact Argon frontmatter failed to register.
Runner roles and Zen use explicit family/effort policies instead. See
[Argon](gemini-4-argon.md) for verified mappings, the retired 1.x Excavator
bridge notes, and cost guidance.

## Current profiles

- `gemini-3.1-flash.md` — historical stub (legacy fast lane; no longer in the AGY catalog)
- `gemini-3.1-pro.md` — historical stub (retired; no longer in the AGY catalog)
- `gemini-3.8-flash.md` — historical / **no longer in the AGY catalog** (as of AGY 1.5.23; Jaguar & Puma remapped to `gemini-4-hydrogen-low` in #250)
- `gemini-4-hydrogen.md` — draft (NTG 2.2.0 execution & lightweight worker family: Bobcat `medium`, Jaguar & Puma `low`; Bulldozer & Strix Halo moved to Gemini 4 Neon in v2.1.0)
- `gemini-4-argon.md` — historical / **no longer in the AGY catalog** (as of AGY 1.5.23; Argon seats remapped to `gemini-4-carbon-{medium,high}` for Steamroller fallback, Piledriver, Zen quotaFallback, and Navi legacyFallback in #250)

## Pipeline hook

`~/chat/ntg-improvement-loop.mjs` (user-local, driven by the daily timer) is
the collection path. Since 2026-10-08 it aggregates per-model
`Resolving model <slug>` counts from the CLI logs into
`~/.chat/ntg-model-stats.json`, which is the feed for these files. The schema
above is the contract that aggregation targets.
