# gemini-3.8-flash — profile
**Status:** retired (absent as of AGY 1.5.23; historical evidence only).
**Last evidence:** local CLI log aggregation shows `gemini-3.8-flash-high` ≈760 and `gemini-3.8-flash-low` ≈35 model-resolution events in Oct-2026 logs — the de-facto default executor tier. Counts measure usage frequency, not quality.

> **Catalog status (#250):** NTG 2.2.0 uses [Hydrogen](gemini-4-hydrogen.md) rather than Flash for restricted Bobcat assignments. See the [organization chart](../architecture.md).

## Strengths
- Fast, cheap, and stable for bounded executor/discovery tasks.
- Sub-variants (`-low/-medium/-high`) let callers trade latency for reasoning depth without leaving the family.
- Verified live on AGY 1.3.1: headless `--print`, `--agent` dispatch, and Excavator→Zen gate round-trip all pass on `gemini-3.8-flash-low` (see `.omo/evidence/agy-1-3-1/side-probe.md`). Historical: that Excavator→Zen gate belonged to the former native Excavator primary; the current Excavator worker never invokes Zen.

## Known biases / failure modes
- Shallow-diagnosis risk on multi-loop repair tasks (same failure mode family as 3.1-flash stubs; evidence pending).
- On `-low` tier, watch for truncated reasoning chains in gate output; escalate to `-medium/-high` when verdicts lack cited evidence.

## Historical role mapping (NTG 2.0)

The retired discovery and mechanical-edit roles used `gemini-3.8-flash-low`. This is not a routing recommendation for new work.

## Gate-checklist variants
- Require cited command output in VERIFICATION_EVIDENCE, not assertions.
- On `-low`, check the model did not skip the Zen invocation step entirely (historical native-primary flow; current workers never invoke Zen).

## Evidence sources
- `~/.chat/ntg-model-stats.json` — aggregated by `ntg-improvement-loop.mjs` (#75 pipeline).
- `.omo/evidence/agy-1-3-1/side-probe.md` — live runs on AGY 1.3.1.
