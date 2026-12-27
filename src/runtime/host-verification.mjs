import { spawnSync } from "node:child_process";
import { redactStructuredValue } from "../core/studio-tool-adapter.mjs";
import { ConfidentialResultError } from "./role-result.mjs";

function execute(command, cwd) {
  try {
    const result = spawnSync(command, {
      shell: true,
      timeout: 120_000,
      cwd,
      encoding: "utf-8",
      env: {
        ...process.env,
        ...(process.env.NTG_LIVE_TESTS === "1" ? {} : { SKIP_LIVE_TESTS: "1" }),
      },
    });
    // A timeout or overflow can leave a partial credential in either stream.
    if (result.error) return { exit_code: null, text: result.error.message };
    return { exit_code: result.status, text: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { exit_code: null, text: error.message };
  }
}

// Salvage, correction, Halo and Zen must all see the same bounded observation.
// Only the diagnostic can be edited, never the approved command or its status.
export function runVerifyCommands(commands, cwd, options) {
  if (!Array.isArray(commands)) return [];
  return commands.map(command => {
    if (redactStructuredValue(command, options) !== command) throw new ConfidentialResultError();
    const { exit_code, text } = execute(command, cwd);
    const safe = redactStructuredValue(text, options);
    return { command, exit_code, tail: safe.slice(-500), ...(safe !== text ? { redacted_evidence: true } : {}) };
  });
}
