# gemini-3.1-pro — profile
> Historical profile: `gemini-3.1-pro-*` is absent on AGY 1.3.6. No current
> role targets it; see the [organization chart](../architecture.md). The observations
> and hypotheses below are not current routing.

**Status:** stub   **Last evidence:** none (collection pipeline pending)

## Strengths
- Stronger reasoning depth; the right tier for trade-off analysis and
  completion review.

## Known biases / failure modes
- Historically drifted on long-running mutation loops (a model-wide mutation
  deny once existed for this reason). Excavator is retired. Check that long rationale chains do not lead a read-only role to edit.

## Recommended role mapping
> Fit ratings are unmeasured hypotheses, not deployed routing; current
> assignments are in the [organization chart](../architecture.md).

| Role tier | Fit | Reason |
|---|---|---|
| planner | strong | trade-offs, acceptance design |
| executor (excavator) | strong | bounded autonomous repair |
| gate / reviewer (zen) | strong | historical hypothesis |
| specialist (supervisor reasoning) | strong (hypothesis) | deep-reasoning tier; not deployed |

## Gate-checklist variants
- On read-only roles, check that no file mutation happened even with a
  plausible justification.
- Check that a `VERDICT: GO` cites concrete evidence, not a chain of
  reasoning alone.

## Evidence sources
- Pending `ntg-improvement-loop.mjs` per-model aggregation.
