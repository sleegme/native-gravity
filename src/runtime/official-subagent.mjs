import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, watch } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { isFailedChildStatus } from "../core/child-status.mjs";
import { decideReceiptOutcome } from "../core/receipt-decision.mjs";
import { bindHaloAnswer, redactReview } from "../core/lightweight-log.mjs";
import { parseResponsePacket, redactStudioKey } from "../../scripts/runner.mjs";
import { redactTelemetryText } from "../../scripts/telemetry.mjs";
import { publicRoleError, publicRolePacket } from "./role-result.mjs";

export { isFailedChildStatus };

const guard = fileURLToPath(new URL("../../hooks/shell-safety-guard.py", import.meta.url));
const digest = value => createHash("sha256").update(value).digest("hex");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const validId = id => typeof id === "string" && /^[\w-]{1,128}$/.test(id);
const receiptDir = env => join(env.HOME || env.USERPROFILE || homedir(), ".gemini", "ntg-subagents");

export const OFFICIAL_SUBAGENT_ROLES = Object.freeze(["bobcat", "strix-halo", "piledriver"]);

// `null` means NTG_SUBAGENTS was not configured at all: interactive direct
// sessions default to the three official roles. A present value is an
// explicit opt-in list; an empty value is an explicit opt-out.
export function configuredOfficialRoles(env = {}) {
  if (!Object.hasOwn(env, "NTG_SUBAGENTS")) return null;
  const raw = env.NTG_SUBAGENTS;
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw.split(",").map(role => role.trim()).filter(Boolean);
}

export function officialRoleEnabled(role, env = {}) {
  const configured = configuredOfficialRoles(env);
  return configured === null
    ? OFFICIAL_SUBAGENT_ROLES.includes(role)
    : configured.includes(role);
}

function context(env, cwd) {
  const key = digest(realpathSync(cwd));
  const data = json(join(receiptDir(env), `workspace-${key}.json`));
  const root = data.rootConversationId;
  if (!validId(root) || root !== data.conversationId) throw new Error("Missing root conversation");
  const brain = resolve(dirname(data.transcriptPath), "../../..");
  if (!["transcript_full.jsonl", "transcript.jsonl"].includes(basename(data.transcriptPath)) ||
      join(brain, root, ".system_generated", "logs", basename(data.transcriptPath)) !== data.transcriptPath ||
      !existsSync(data.transcriptPath)) throw new Error("Root transcript unavailable");
  return { root, brain };
}

export function officialCall(role, packet, { env, cwd, route, cliUnavailable = false }) {
  const zenFallback = role === "zen" && cliUnavailable;
  if (!(zenFallback && configuredOfficialRoles(env) === null) && !officialRoleEnabled(role, env)) {
    return { reason: `${role} not enabled for official subagents`, disabled: true };
  }
  try {
    const { root, brain } = context(env, cwd);
    const { slug, provider } = zenFallback ? { slug: "gemini-4-carbon-high", provider: "agy" } : route();
    const match = /^gemini-4-(neon|hydrogen|carbon)-(low|medium|high|xhigh)$/.exec(slug);
    if (provider !== "agy" || !match) throw new Error("No supported explicit Gemini model");
    const title = s => s[0].toUpperCase() + s.slice(1);
    const Model = `Gemini ${title(match[1])} (${match[2] === "xhigh" ? "XHigh" : title(match[2])})`;
    const id = randomUUID();
    const instruction = zenFallback
      ? "Independently verify the delivered tree against all contract.acceptance_criteria, including coverage tables. Never edit or delegate. Return one JSON object echoing milestone_id, plan_version and result_ref unchanged, verdict GO or NO-GO, and verification_evidence with classification OBSERVED, exact criterion and result for each criterion. For NO-GO include nonempty repair_needs and for integrated review repair_milestones (affected IDs or [] for replan)."
      : role === "strix-halo"
      ? "Read the bounded files and callers. Return one JSON object with caller steamroller, verdict ACCEPT, REVISE or ESCALATE and findings. Echo candidate_id_or_run_id, reviewed_diff_digest, acceptance_criteria_digest and plan_version exactly. In evidence_basis report your own non-empty observations, not a copy of the submitted evidence. Never edit or run tests."
      : role === "bobcat"
      ? "Implement and test only this bounded assignment. On success return exactly completed_report, not its wrapper. Use one path string per change and one classification per evidence row. List unknowns and deviations as strings. Never delegate."
      : "Return JSON planning advice only. Never implement, run tests or adopt a plan.";
    const input = role === "bobcat" ? { ...packet, completed_report: {
      status: "DONE", changes_made: ["<workspace-relative path>"],
      verification_evidence: [{
        classification: "OBSERVED | INFERRED | UNKNOWN",
        criterion: "<one exact acceptance criterion>", result: "<what was observed>",
      }],
      unresolved_unknowns: [], scope_deviations: [],
    } } : packet;
    const Prompt = `NTG ${id}: ${instruction} Put the result in your final response, not just send_message.\n${JSON.stringify(input)}`;
    return { id, root, brain, slug, issued_at: Date.now(),
      call: { TypeName: role, Role: role, Model, Prompt } };
  } catch (error) {
    return { reason: `${role}: ${error.code === "ENOENT" ? "no AGY hook context" : error.message}` };
  }
}

function waitForStop(path, timeoutMs) {
  if (existsSync(path)) return true;
  return new Promise(resolveWait => {
    let watcher;
    const finish = () => {
      clearTimeout(timer);
      watcher?.close();
      resolveWait(existsSync(path));
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      watcher = watch(dirname(path), () => { if (existsSync(path)) finish(); });
      watcher.once("error", finish);
    } catch {
      // If watching isn't supported, the deadline still performs a final check.
    }
    if (existsSync(path)) finish();
    else channel("ntg.subagent.waiting").publish({ path });
  });
}

// AGY has no signed transcript API. Check both conversations and the hook's
// independent stop observation; never use a parent summary as review data.
export async function readOfficialResult(ticket, child, env, cwd, timeoutMs = 5000, apiKey) {
  try {
    return await verifyOfficialResult(ticket, child, { env, cwd, timeoutMs, apiKey });
  } catch (error) {
    const safe = publicRoleError(error, { env, apiKey });
    if (safe !== error && error?.decodedHalo) {
      Object.assign(safe, redactReview({ ...error }, { env, apiKey }));
    }
    throw safe;
  }
}

async function verifyOfficialResult(ticket, child, { env, cwd, timeoutMs, apiKey }) {
  const { root, brain } = context(env, cwd);
  if (!validId(child) || child === root || root !== ticket.root || brain !== ticket.brain) {
    throw new Error("Not a child of the submitting conversation");
  }
  const role = ticket.call.TypeName;
  const registration = json(join(brain, root, ".system_generated", "subagents", `${child}.json`));
  if (registration.conversationId !== child ||
      ![role, `native-gravity:${role}`].includes(registration.subagentDescriptor?.typeName)) {
    throw new Error("Subagent registration mismatch");
  }
  const dir = receiptDir(env);
  const stopPath = join(dir, `${child}.stop.json`);
  if (!await waitForStop(stopPath, timeoutMs)) return null;
  const stop = json(stopPath);
  const path = stop.transcriptPath;
  if (!stop.finished || stop.conversationId !== child || stop.rootConversationId !== root ||
      !["transcript_full.jsonl", "transcript.jsonl"].some(name =>
        path === join(brain, child, ".system_generated", "logs", name) && realpathSync(path) === path)) {
    throw new Error("Missing or incomplete subagent stop");
  }
  const bytes = readFileSync(path);
  if (digest(bytes) !== stop.digest) throw new Error("Transcript changed after stop");
  const rows = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const first = rows[0], last = rows.at(-1);
  // AGY 1.6.4 wraps the prompt in one system message. Only its timestamp
  // varies independently; the entire issued prompt must match byte for byte.
  const envelope = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\. It is provided by the system as important information to pay attention to\.\n\n<SYSTEM_MESSAGE>\n\[Message\] timestamp=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /;
  const prompt = `sender=${root} priority=MESSAGE_PRIORITY_HIGH content=${ticket.call.Prompt}\n</SYSTEM_MESSAGE>`;
  if (first.type !== "SYSTEM_MESSAGE" || first.source !== "SYSTEM" ||
      !envelope.test(first.content) || first.content.replace(envelope, "") !== prompt ||
      !ticket.call.Prompt.startsWith(`NTG ${ticket.id}:`) ||
      !(Date.parse(first.created_at) >= ticket.issued_at)) {
    throw new Error("Wrong root, prompt, review ID or start time");
  }
  let previous = ticket.issued_at;
  const refused_calls = [];
  // AGY 1.6.4 writes one ordered GENERIC row per call in a planner batch.
  // Never use a denial on one row to excuse another call in the batch.
  let remaining = 0;
  for (const [i, row] of rows.entries()) {
    const time = Date.parse(row.created_at);
    if (row.step_index !== i || !(time >= previous) || time > Date.now() ||
        (i && (row.source !== "MODEL" || row.type !== (remaining ? "GENERIC" : "PLANNER_RESPONSE")))) {
      throw new Error("Incomplete or inconsistent transcript");
    }
    previous = time;
    if (remaining) {
      remaining--;
      if (row.tool_calls) throw new Error("Malformed tool history");
      continue;
    }
    if (row.status !== "DONE" || row.error) throw new Error("Incomplete model response");
    if (row.type === "PLANNER_RESPONSE" && row.model !== ticket.slug) throw new Error("Wrong answering model");
    if (row.tool_calls && (!Array.isArray(row.tool_calls) || row.type !== "PLANNER_RESPONSE")) {
      throw new Error("Malformed tool history");
    }
    remaining = row.tool_calls?.length ?? 0;
    for (const [index, call] of (row.tool_calls ?? []).entries()) {
      const result = rows[i + 1 + index];
      if (result?.type !== "GENERIC" || !call?.name || typeof call.name !== "string") {
        throw new Error("Missing corresponding tool result");
      }
      const prefix = `tool call denied by pre-tool hook: ${role} cannot use ${call.name}: `;
      if (result.status === "ERROR" && typeof result.error === "string" &&
          result.error.startsWith(prefix) && result.error.slice(prefix.length).trim()) {
        refused_calls.push({ step_index: result.step_index, tool: call.name, reason: result.error });
        continue;
      }
      if (result.status !== "DONE" || result.error) throw new Error("Unverified tool outcome");
      if (call.name === "send_message" && call.args?.Recipient === root) continue;
      const check = spawnSync("python3", [guard], {
        input: JSON.stringify({ cwd, toolCall: call }), encoding: "utf8", timeout: 5000,
        env: { ...process.env, NTG_ACTIVE_ROLE: role, NTG_BOBCAT_ACCESS: "full" },
      });
      if (check.status !== 0 || JSON.parse(check.stdout).decision !== "allow") {
        throw new Error(`Forbidden subagent tool: ${redactReview(call.name, { env, apiKey })}`);
      }
    }
  }
  if (!refused_calls.length && existsSync(join(dir, `${child}.denied.json`))) {
    throw new Error("Denied receipt without corresponding refusal row");
  }
  if (last.type !== "PLANNER_RESPONSE" || last.tool_calls?.length || typeof last.content !== "string") {
    throw new Error("No final model message");
  }
  // R11-3: once the transcript and every refusal row are verified, keep that
  // proof on any subsequent failure. bindHaloAnswer() rejects a failed child
  // status before returning, so the caller needs this metadata on the error.
  const attachVerifiedRefusal = error => {
    if (error && typeof error === "object") {
      error.refused_calls = redactReview(refused_calls, { env, apiKey });
      error.conversation_id = child;
      error.model = ticket.slug;
      if (refused_calls.length) error.step = refused_calls.at(-1).step_index;
    }
    return error;
  };
  try {
    const parsed = parseResponsePacket({ ok: true, response: last.content }, { strictObject: true });
    if (!parsed.ok) {
      // Redact before truncating: even the first few bytes of a secret can be sensitive.
      const extra = redactTelemetryText(redactStudioKey(parsed.extra ?? "", { env, apiKey }))
        .replace(/file:\/\/\S+|[A-Za-z]:\\\S+/gi, "(local path)")
        .replace(/("(?:[^"]*(?:token|secret|password|key|auth)[^"]*)"\s*:\s*)"[^"]*"/gi, '$1"<redacted>"')
        .replace(/\s+/g, " ");
      const detail = extra ? `; ${parsed.side} object: ${JSON.stringify(extra.slice(0, 80))}` : "";
      throw new Error(`Invalid final packet: ${parsed.error}${detail}`);
    }
    const { packet } = parsed;
    if (role === "zen") {
      const decision = decideReceiptOutcome(packet, { role, env, apiKey });
      if (!decision.valid) throw Object.assign(new Error(decision.reason), { failedStatus: decision.failedStatus });
      return { packet: decision.packet, refused_calls: redactReview(refused_calls, { env, apiKey }) };
    }
    if (role === "strix-halo") {
      try {
        const record = bindHaloAnswer(packet, { ...ticket.request, milestone_id: ticket.milestone_id,
          run_id: ticket.milestone_id, result_ref: ticket.result_ref,
          delivered_tree_digest: ticket.request.reviewed_diff_digest }, { env, apiKey });
        if (record.caller !== "steamroller") throw new Error("Incorrect Halo identity");
        return { packet: record, refused_calls: redactReview(refused_calls, { env, apiKey }) };
      } catch (error) {
        error.decodedHalo = true;
        throw error;
      }
    }
    return {
      packet: publicRolePacket(packet, { env, apiKey }),
      refused_calls: redactReview(refused_calls, { env, apiKey }),
    };
  } catch (error) {
    throw attachVerifiedRefusal(error);
  }
}
