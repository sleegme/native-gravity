# gemini-4-hydrogen — profile (NTG 2.0)

**Status:** draft (NTG 2.2.0 worker & lightweight-harness execution family)
**Last evidence:** AGY 1.5.23 `agy models` catalog exposes `gemini-4-hydrogen-low`, `gemini-4-hydrogen-medium`, `gemini-4-hydrogen-high`, and `gemini-4-hydrogen-xhigh`.

## Strengths
- Tiered reasoning spectrum (`-low`, `-medium`, `-high`, `-xhigh`) aligned cleanly with NTG 2.2.0 worker responsibilities:
  - `gemini-4-hydrogen-medium`: **Bobcat** (substantive implementation, refactoring, stateful/API logic, bug fixes, and test authorship).
  - `gemini-4-hydrogen-low`: Bobcat discovery (`read_only`) and mechanical edits (`no_shell`).
- [Current roles](../architecture.md): Strix Halo uses Neon. Bobcat can use Neon High for difficult repairs without any change to authority.

## Known biases / failure modes
- A restricted worker must report insufficient access rather than escalating itself or dispatching another role.
- Requires strict separation between formative Halo verdicts (`ACCEPT`/`REVISE`/`ESCALATE`) and independent summative Zen `GO`/`NO-GO` verdicts.

## Recommended role mapping (NTG 2.2.0 deployed via `ModelRouter`)

| Role | Slug | Rationale |
|---|---|---|
| Bobcat | `gemini-4-hydrogen-medium` | Substantive code, API, state, and test implementation |
| Bobcat `read_only` | `gemini-4-hydrogen-low` | Factual discovery |
| Bobcat `no_shell` | `gemini-4-hydrogen-low` | Mechanical editing without commands |

## Calibration & Guardrails
- Preserves native reasoning/tool-use traits via Layer 1 Model-Common Calibration.
- `read_only` permits search commands; only `full` permits general guarded commands. No Bobcat assignment may delegate.
- Dynamic model overrides never expand role tool/mutation/delegation/verification permissions.
