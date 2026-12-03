import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

// NTG v2.2.0 re-baselined prefix lengths and SHA-256 hashes (#250 model catalog remap):
// Bulldozer targets Neon High (XHigh when needed); Strix Halo targets Neon Medium
// (High when needed) with independent artifact-based review; Jaguar & Puma target
// Gemini 4 Hydrogen Low; Bobcat retains Hydrogen Medium; Zen targets Sonnet 5.5 High
// (Carbon High quota fallback).
const BASE_PREFIXES = {
  "agents/bulldozer.md": {
    length: 4249,
    sha256: "87d3db2dd49d815a177f35b2b796ca5949e0afc06b79c1509a6068ea8f9d70e7",
  },
  "agents/jaguar.md": {
    length: 1405,
    sha256: "741a3d264177bbc64181ce4a2fbd993a165beb740a27d703c08794e645c190f8",
  },
  "agents/puma.md": {
    length: 1488,
    sha256: "629c30c0c3f0db0eba1876ddb8a2d62d46a1d0b0b5fed9e3f45104fa40c4e308",
  },
  "agents/bobcat.md": {
    length: 2898,
    sha256: "4625cbd42a851137f4c646d5016ac2e4aef9b3239bdb815b9711d0098404c079",
  },
  "agents/strix-halo.md": {
    length: 2840,
    sha256: "93ea0c29e3da63bb01c9536385b22fe33194e55d54e7831b4cce85bce472e96c",
  },
  "agents/zen.md": {
    length: 2390,
    sha256: "5ae2840b7160a682fb45bc2ff23d91404ca2af0cc1bdec3cec51ab2afba15430",
  },
};

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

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

test("Byte-prefix equality and appended heading hold for all 6 role guidance files", () => {
  for (const [relPath, base] of Object.entries(BASE_PREFIXES)) {
    const fullPath = join(ROOT, relPath);
    const currentBuf = readFileSync(fullPath);

    assert.ok(
      currentBuf.length > base.length,
      `File ${relPath} must have appended guidance beyond base`
    );

    const prefixHash = sha256(currentBuf.subarray(0, base.length));
    assert.equal(
      prefixHash,
      base.sha256,
      `Prefix SHA-256 mismatch for ${relPath}`
    );

    const appended = currentBuf.subarray(base.length).toString("utf8");
    assert.match(
      appended,
      /^\n## Targeted reading and compact handoffs\n/,
      `Appended section in ${relPath} must begin with standard heading`
    );
  }
});

test("Tool authority: non-run_command roles omit wf and ctx tools; Bulldozer has general run_command without Excavator", () => {
  for (const relPath of ROLE_FILES) {
    const { tools, text } = parseAgent(relPath);
    const fullPath = join(ROOT, relPath);
    const currentBuf = readFileSync(fullPath);
    const base = BASE_PREFIXES[relPath];
    const appended = currentBuf.subarray(base.length).toString("utf8");

    if (["agents/jaguar.md", "agents/puma.md", "agents/strix-halo.md"].includes(relPath)) {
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
  assert.match(strix.body, /Steamroller.*Bulldozer.*Bobcat/i);
  assert.match(strix.body, /reviewed_diff_digest/);
  assert.match(strix.body, /acceptance_criteria_digest/);
});
