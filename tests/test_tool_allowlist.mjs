import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ROLE_AUTHORITY_TABLE } from '../src/core/model-router.mjs';
import { getAllowedStudioTools, STUDIO_TOOL_NAMES } from '../src/core/studio-tool-adapter.mjs';
import { guardGitEnv } from './fixtures/guard-git.mjs';

const config = JSON.parse(readFileSync(new URL('../hooks.json', import.meta.url)));
const pre = Object.values(config).flatMap(group => group.PreToolUse ?? []);
const reads = ['view_file', 'find_by_name', 'grep_search', 'read_board', 'update_steps', 'finish'];
const edits = ['write_to_file', 'replace_file_content', 'multi_replace_file_content'];
const tools = [...STUDIO_TOOL_NAMES, ...reads, ...edits, 'manage_task', 'schedule', 'define_subagent',
  'manage_subagents', 'send_message', 'run_workflow', 'swarm', 'search_web', 'ask_question',
  'call_mcp_tool', 'future_tool'];

function registered(t, role, access, child = null) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-hooks-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, ...guardGitEnv, NTG_TELEMETRY_LOG: join(cwd, 'log'), NTG_TELEMETRY_STATE_DIR: cwd };
  delete env.NTG_ACTIVE_ROLE;
  delete env.NTG_BOBCAT_ACCESS;
  if (role) env.NTG_ACTIVE_ROLE = role;
  if (access) env.NTG_BOBCAT_ACCESS = access;
  const identity = child ? { conversationId: 'worker', rootConversationId: 'parent',
    transcriptPath: join(cwd, 'brain/worker/.system_generated/logs/transcript_full.jsonl') } : {};
  if (child?.typeName) {
    const dir = join(cwd, 'brain/parent/.system_generated/subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'worker.json'), JSON.stringify({ conversationId: 'worker',
      subagentDescriptor: { typeName: child.typeName, role: 'owner' } }));
  }
  return (name, args = { Path: 'src/example.js', CommandLine: 'git ls-files', ServerName: 'cu' }) => {
    const hooks = pre.filter(entry => new RegExp(entry.matcher).test(name)).flatMap(entry => entry.hooks);
    const safety = hooks.filter(h => h.command.endsWith('/shell-safety-guard.py'));
    assert.equal(safety.length, 1, `${role}/${name}: expected exactly one safety check`);
    const decisions = hooks.map(hook => {
      const result = spawnSync(hook.command, {
        cwd: new URL('../', import.meta.url), shell: true, env, timeout: hook.timeout * 1000,
        input: JSON.stringify({ cwd, ...identity, toolCall: { name, args } }), encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const decision = JSON.parse(result.stdout);
      if (decision.decision === 'deny') {
        assert.ok(decision.reason.includes(role || child?.typeName?.split(':').at(-1) || 'owner') && decision.reason.includes(name), decision.reason);
      }
      return decision;
    });
    const guard = decisions[hooks.indexOf(safety[0])];
    if (guard.decision !== 'deny') {
      assert.ok(decisions.every(d => d.decision === 'allow'), `${role}/${name}: unexpected refusal`);
    }
    return guard.decision;
  };
}

test('registered child identity is not its free-text role; native env wins', t => {
  for (const typeName of ['strix-halo', 'native-gravity:piledriver', 'instinct']) {
    const call = registered(t, '', null, { typeName });
    assert.equal(call('run_command', { CommandLine: 'rg -n caller src' }), 'allow');
    assert.equal(call('run_command', { CommandLine: 'node --test tests/test.mjs' }), 'deny');
    assert.equal(call('write_file'), 'deny');
    assert.equal(call('swarm'), 'deny');
    assert.equal(call('manage_task'), 'deny');
    assert.equal(call('send_message', { Recipient: 'parent' }), 'allow');
    assert.equal(call('send_message', { Recipient: 'other' }), 'deny');
  }
  const call = registered(t, '', null, { typeName: 'bobcat' });
  assert.equal(call('edit_file'), 'allow');
  assert.equal(call('write_file', { Path: '.ntg/ledger.json' }), 'deny');
  assert.equal(call('edit_file', { Path: 'hooks.json' }), 'deny');
  assert.equal(registered(t, 'jaguar', null, { typeName: 'bobcat' })('edit_file'), 'deny');
  for (const child of [{}, { typeName: 'another:stryke' }]) {
    assert.equal(registered(t, '', null, child)('run_workflow'), 'allow');
  }
});

for (const role of [...Object.keys(ROLE_AUTHORITY_TABLE), '']) {
  for (const bobcatAccess of role === 'bobcat' ? ['full', 'no_shell', 'read_only', 'read_only_no_shell'] : [undefined]) {
    test(`registered tool decisions: ${role || 'owner'} ${bobcatAccess ?? ''}`, t => {
      const run = registered(t, role, bobcatAccess);
      const allowed = new Set(role === 'navi' ? ['read_file', 'list_dir', 'call_mcp_tool']
        : role ? getAllowedStudioTools(role, { bobcatAccess }) : tools);
      for (const name of reads) allowed.add(name);
      if (allowed.has('write_file')) for (const name of edits) allowed.add(name);
      if (role === 'bulldozer') {
        allowed.add('manage_subagents');
        allowed.add('send_message');
      }
      for (const name of tools) {
        assert.equal(run(name), allowed.has(name) ? 'allow' : 'deny', name);
      }
      if (role === 'navi') {
        assert.equal(run('call_mcp_tool', { ServerName: 'other' }), 'deny');
        assert.equal(run('call_mcp_tool', {}), 'deny');
      }
    });
  }
}

test('unknown roles and access levels fail closed at the registered boundary', t => {
  assert.equal(registered(t, 'future-role')('read_file'), 'deny');
  assert.equal(registered(t, 'bobcat', 'unknown')('read_file'), 'deny');
  assert.equal(registered(t, 'strix_halo')('run_workflow'), 'deny');
});
