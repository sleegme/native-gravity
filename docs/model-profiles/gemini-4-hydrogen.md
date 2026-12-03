# gemini-4-hydrogen — profile (NTG 2.0)

**Status:** draft (NTG 2.2.0 worker & lightweight-harness execution family)
**Last evidence:** AGY 1.5.23 `agy models` catalog exposes `gemini-4-hydrogen-low`, `gemini-4-hydrogen-medium`, `gemini-4-hydrogen-high`, and `gemini-4-hydrogen-xhigh`.

## Strengths
- Tiered reasoning spectrum (`-low`, `-medium`, `-high`, `-xhigh`) aligned cleanly with NTG 2.2.0 worker responsibilities:
  - `gemini-4-hydrogen-medium`: **Bobcat** (substantive implementation, refactoring, stateful/API logic, bug fixes, and test authorship).
  - `gemini-4-hydrogen-low`: **Jaguar** (`READ_ONLY` codebase scout and fact collector) and **Puma** (separate mechanical, formatting, and config worker) under the **Lightweight Worker Harness** (remapped from retired `gemini-3.8-flash-low` in #250).
- Note: **Bulldozer** (`gemini-4-neon-high` / `xhigh`) and **Strix Halo** (`gemini-4-neon-medium` / `high`) moved to the **Gemini 4 Neon** family in v2.1.0.

## Known biases / failure modes
- `HYPOTHESIS`: On `-low` tier (Jaguar/Puma), bounded tasks exceeding lightweight scope should emit `REROUTE_REQUIRED` cleanly to Bobcat (`gemini-4-hydrogen-medium`) or Bulldozer (`gemini-4-neon-high`) rather than guessing.
- Requires strict separation between formative Halo verdicts (`ACCEPT`/`REVISE`/`ESCALATE`) and independent summative Zen `GO`/`NO-GO` verdicts.

## Recommended role mapping (NTG 2.2.0 deployed via `ModelRouter`)

| Role | Slug | Rationale |
|---|---|---|
| Bobcat | `gemini-4-hydrogen-medium` | Substantive code, API, state, and test implementation |
| Jaguar | `gemini-4-hydrogen-low` | `READ_ONLY` factual discovery under Lightweight Worker Harness |
| Puma | `gemini-4-hydrogen-low` | Separate mechanical, formatting, and config edits (no shell, no delegation) |

## Calibration & Guardrails
- Preserves native reasoning/tool-use traits via Layer 1 Model-Common Calibration.
- Jaguar retains its strict `READ_ONLY` tool contract (`view_file`, `list_dir`, `find_by_name`, `grep_search`; zero edits, zero shell, zero delegation).
- Dynamic model overrides never expand role tool/mutation/delegation/verification permissions.
