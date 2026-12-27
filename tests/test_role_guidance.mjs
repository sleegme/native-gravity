import { test } from "node:test";
import assert from "node:assert/strict";
import { getRoleAuthority } from "../src/core/model-router.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const ROLE_FILES = [
  "agents/bulldozer.md",
  "agents/jaguar.md",
  "agents/puma.md",
  "agents/bobcat.md",
  "agents/strix-halo.md",
  "agents/zen.md",
];

const read = ["view_file", "list_dir", "find_by_name", "grep_search"];
const edit = [...read, "write_to_file", "replace_file_content"];
const expectedTools = {
  jaguar: read, puma: edit, bobcat: ["read_file", "write_file", "edit_file", "run_command"], "strix-halo": ["read_file", "run_command"],
  zen: [...read, "run_command"],
  bulldozer: [...read, "run_command", "invoke_subagent", "send_message", "manage_subagents"],
};

function parseAgent(relPath) {
  const fullPath = join(ROOT, relPath);
  const text = readFileSync(fullPath, "utf8");
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, `${relPath} must have frontmatter`);
  const [, frontmatter, body] = match;
  const toolsMatch = frontmatter.match(/^tools:\n((?:  - .+\n)+)/m);
  const tools = toolsMatch
    ? toolsMatch[1].trim().split("\n").map(l => l.trim().slice(2))
    : [];
  return { frontmatter, body, tools, text };
}

test("All six role files preserve exact tool boundaries and a separate handoff section", () => {
  for (const relPath of ROLE_FILES) {
    const role = relPath.slice(7, -3);
    const { tools, body } = parseAgent(relPath);
    assert.deepEqual(tools.sort(), [...expectedTools[role]].sort());
    assert.equal(tools.includes("run_command"), getRoleAuthority(role).canRunCommand);
    const sections = body.split("\n## Targeted reading and compact handoffs\n");
    assert.equal(sections.length, 2);
    assert.ok(sections.every(section => section.trim()));
  }
});

test("Tool authority: non-run_command roles omit wf and ctx tools; Bulldozer has general run_command without Excavator", () => {
  for (const relPath of ROLE_FILES) {
    const { tools, text } = parseAgent(relPath);
    const appended = text.split("\n## Targeted reading and compact handoffs\n")[1];

    if (["agents/jaguar.md", "agents/puma.md"].includes(relPath)) {
      assert.ok(!tools.includes("run_command"), `${relPath} must not have run_command`);
      const PROHIBITION = "(no `wf.search` or `tools/ctx` or `wf.ctx`)";
      const outsideNegativeNotice = appended.replace(PROHIBITION, "");
      assert.doesNotMatch(outsideNegativeNotice, /wf\.search/, `${relPath} must not mention wf.search`);
      assert.doesNotMatch(outsideNegativeNotice, /tools\/ctx/, `${relPath} must not mention tools/ctx`);
      assert.doesNotMatch(outsideNegativeNotice, /wf\.ctx/, `${relPath} must not mention wf.ctx`);
    } else if (["agents/bulldozer.md", "agents/bobcat.md", "agents/zen.md"].includes(relPath)) {
      assert.ok(tools.includes("run_command"), `${relPath} must have run_command`);
      if (relPath === "agents/bulldozer.md") {
        assert.doesNotMatch(text, /scripts\/excavator-agy\.mjs/, "Bulldozer must not reference retired excavator-agy.mjs");
        assert.match(text, /hooks\/shell-safety-guard\.py/, "Bulldozer must document universal shell-safety-guard.py");
      }
    }
  }
});

test("NTG 2.0 role contracts: Puma retained separately, Strix Halo multi-caller", () => {
  const puma = parseAgent("agents/puma.md");
  const strix = parseAgent("agents/strix-halo.md");
  assert.match(puma.body, /REROUTE_REQUIRED/);
  assert.match(puma.body, /Hydrogen Low/);
  assert.deepEqual(getRoleAuthority("strix-halo").allowedCallers, ["steamroller", "bulldozer"]);
  assert.equal(parseAgent("agents/bobcat.md").tools.includes("invoke_subagent"), false);
  assert.match(strix.body, /reviewed_diff_digest/);
  assert.match(strix.body, /acceptance_criteria_digest/);
});
