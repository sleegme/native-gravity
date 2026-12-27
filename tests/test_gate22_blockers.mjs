import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { nativeSpecialist, runCli } from '../scripts/ntg-vnext.mjs';
import { invoke, invokeTransport } from '../scripts/runner.mjs';
import { invokeStudio } from '../scripts/studio-runner.mjs';
import { LedgerKernel } from '../src/core/ledger-kernel.mjs';
import { readOfficialResult } from '../src/runtime/official-subagent.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const primary = 'spring.Green+62/pine~50';
const fallback = 'fern !()+jade/48~';
const explicit = 'amber/field+68';
const mixed = new URLSearchParams({ k: fallback }).toString().slice(2).replace('%2B', '%2b').replace('%7E', '%7e');
const uri = encodeURIComponent(explicit).replace('%2F', '%2f');
const marked = `dial calibration ${primary} ${mixed} ${uri}`;
const clean = 'dial calibration confirmed';
const criterion = 'dial is green';
const report = (status, result) => ({ status, changes_made: ['gear.md'],
  verification_evidence: [{ classification: 'OBSERVED', criterion, result }],
  unresolved_unknowns: [], scope_deviations: [] });

function safe(...values) {
  const text = JSON.stringify(values) + inspect(values, { depth: null, maxStringLength: null });
  for (const marker of [primary, fallback, mixed, explicit, uri]) {
    assert.equal(text.includes(marker), false, `exposed ${marker}`);
  }
}

function workspace(t, answer, provider = 'agy') {
  const home = mkdtempSync(join(tmpdir(), 'ntg-results-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'desk');
  const dir = join(cwd, '.ntg');
  mkdirSync(dir, { recursive: true });
  const ledgerPath = join(dir, 'data');
  const env = { PATH: process.env.PATH, HOME: home, NTG_NO_REPORT_PROMPT: '1', NTG_PROVIDER: provider,
    NTG_SUBAGENTS: '', GOOGLE_AI_STUDIO_API_KEY: primary, GOOGLE_API_KEY: fallback };
  const agyPath = join(home, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const role = process.env.NTG_ACTIVE_ROLE;
appendFileSync(process.env.HOME+'/calls',role+' ');
let reply = ${JSON.stringify(answer)};
if (role === 'bobcat' && reply.status === 'READY') writeFileSync('gear.md','green dial');
if (role === 'zen') {
  const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
  reply = { verdict:'GO', milestone_id:q.milestone_id, plan_version:q.plan_version, result_ref:q.result_ref,
    verification_evidence:q.contract.acceptance_criteria.map(criterion =>
      ({classification:'OBSERVED', criterion, result:'checked green paint'})) };
}
console.log(JSON.stringify({status:'SUCCESS',response:JSON.stringify(reply),
  usage:{total_tokens:13, [${JSON.stringify(mixed)}]:${JSON.stringify(uri)}}}));`, { mode: 0o755 });
  writeFileSync(join(home, 'calls'), '');
  const installedModels = ['Gemini 4 Hydrogen Low', 'Gemini 4 Hydrogen Medium', 'Gemini 4 Carbon High',
    'Claude Sonnet 5.5 High', 'Claude Opus 5.5 Low', 'Gemini 4 Neon Medium']
    .map(description => ({ description, slug: description.toLowerCase().replace(/[ .]/g, '-') }));
  const fetchImpl = async () => ({ ok: true, json: async () =>
    ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) });
  const runnerOptions = { cwd, coverageCwd: cwd, env, apiKey: explicit, installedModels, agyPath, fetchImpl };
  const deps = { env, runnerOptions, handleSignals: false };
  let streams = '';
  const stream = { write(text) { streams += text; } };
  const run = (cmd, ...args) => runCli([cmd, '--ledger', ledgerPath, ...args],
    { env, deps, stdin: { isTTY: false }, stdout: stream, stderr: stream });
  const path = join(home, 'plan.json');
  writeFileSync(path, JSON.stringify({ goal: 'Set dial', track: 'S', plan_version: 'v1',
    milestones: [{ id: 'gear', objective: 'Set green dial', worker_role: 'bobcat',
      bounded_scope: ['gear.md'], acceptance_criteria: [criterion], dependencies: [] }] }));
  const init = async () => assert.equal((await run('init', '--plan', path)).code, 0);
  const disk = () => readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile())
    .map(f => readFileSync(join(dir, f.name), 'utf8')).join('\n');
  return { cwd, env, ledgerPath, deps, runnerOptions, run, init, disk,
    load: () => LedgerKernel.load(ledgerPath), output: () => streams, calls: () => readFileSync(join(home, 'calls'), 'utf8') };
}

function stop({ env, cwd }, ticket, answer) {
  const brain = join(env.HOME, '.gemini/antigravity-cli/brain');
  const id = ticket ? 'opal' : 'root';
  const transcriptPath = join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  mkdirSync(dirname(transcriptPath), { recursive: true });
  if (!ticket) writeFileSync(transcriptPath, '{}\n');
  else {
    const registration = join(brain, 'root/.system_generated/subagents/opal.json');
    mkdirSync(dirname(registration), { recursive: true });
    writeFileSync(registration, JSON.stringify({ conversationId: id, subagentDescriptor: { typeName: ticket.call.TypeName } }));
    const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    for (const row of rows) {
      row.created_at = new Date(ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    rows[1].tool_calls[0].args.Path = 'gear.md';
    rows.at(-1).content = JSON.stringify(answer);
    writeFileSync(transcriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  const hook = fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url));
  const proc = spawnSync('python3', [hook, ...(ticket ? ['--stop'] : [])], { env, timeout: 15000,
    input: JSON.stringify({ cwd, transcriptPath, conversationId: id, rootConversationId: 'root', fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL', toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }) });
  assert.equal(proc.status, 0, proc.stderr.toString());
}

for (const [role, answer] of [['bobcat', report('DONE', marked)], ['piledriver', { recommendation: marked }],
  ['bobcat', { status: 'BLOCKED', blockers: [`dial calibration ${uri}`] }]]) {
  test(`R21-1 verified ${role} ${answer.status ?? 'advice'} retains feedback and consumes once without print`, async t => {
    const h = workspace(t, answer);
    delete h.env.NTG_SUBAGENTS;
    stop(h);
    await h.init();
    assert.equal((await h.run('begin', '--milestone', 'gear')).code, 0);
    const assist = (...args) => h.run('assist', '--role', role, ...args);
    assert.equal((await assist('--task', 'Set green dial')).code, 0);
    const ticket = h.load().directSession().assistant;
    stop(h, ticket, answer);
    const api = await readOfficialResult(ticket, 'opal', h.env, h.cwd, 5000, explicit);
    const finish = () => assist('--request-id', ticket.id, '--conversation-id', 'opal');
    const result = await finish();
    assert.equal(result.code, answer.status === 'BLOCKED' ? 2 : 0);
    assert.match(JSON.stringify(api.packet), /dial calibration/);
    assert.deepEqual(result.out.packet, api.packet);
    assert.equal((await finish()).code, 1);
    assert.equal(h.load().directSession().status, 'BEGUN');
    assert.equal(h.calls(), '');
    safe(api, result, h.output(), h.disk());
  });
}

for (const [provider, answer] of [['auto', report('READY', marked)], ['agy', { status: 'BLOCKED', blockers: [marked] }],
  ['agy', report('READY', clean)]]) {
  test(`R21-2 ${provider} ${answer.status} keeps disposition and safe evidence through status`, async t => {
    const h = workspace(t, answer, provider);
    await h.init();
    const result = await h.run('run', '--all', '--piledriver', 'never');
    const status = await h.run('status');
    const blocked = answer.status === 'BLOCKED';
    assert.equal(result.code, blocked ? 2 : 0);
    assert.equal(status.code, 0);
    assert.equal(h.calls(), blocked ? 'bobcat ' : 'bobcat zen ');
    assert.deepEqual(h.load().completed_milestones, blocked ? [] : ['gear']);
    assert.match(h.disk(), answer.verification_evidence?.[0].result === clean ? /dial calibration confirmed/ : /dial calibration/);
    safe(result, status, h.output(), h.disk(), h.load());
  });
}

for (const provider of ['agy', 'google-ai-studio']) {
  test(`R21-2 ${provider} native packet and assist protect provider metadata and feedback`, async t => {
    const h = workspace(t, report('DONE', marked), provider);
    const packet = await nativeSpecialist('bobcat', { task: 'Set green dial' }, h.runnerOptions);
    await h.init();
    assert.equal((await h.run('begin', '--milestone', 'gear')).code, 0);
    const result = await h.run('assist', '--role', 'bobcat', '--task', 'Set green dial');
    assert.equal(result.code, 0);
    assert.match(packet.verification_evidence[0].result, /dial calibration/);
    assert.equal(result.out.packet.status, 'DONE');
    if (provider === 'agy') assert.equal(packet.usage.total_tokens, 13);
    safe(packet, result, h.output(), h.disk());
  });
}

test('generic AGY protects raw envelope, usage and decoded planning feedback', t => {
  const h = workspace(t, { recommendation: marked });
  const transport = invokeTransport({ ...h.runnerOptions, role: 'piledriver', slug: 'gemini-4-carbon-high', prompt: 'plan' });
  const result = invoke('piledriver', { task: 'Plan dial' }, h.runnerOptions);
  assert.equal(result.usage.total_tokens, 13);
  assert.match(JSON.parse(result.response).recommendation, /dial calibration/);
  safe(transport, result);
});

test('Studio cannot mask a foreign changed path into the planned [redacted] path', async t => {
  const h = workspace(t, { ...report('READY', clean), changes_made: [`gear-${primary}.md`] });
  const result = await invokeStudio('bobcat', { task: 'Set green dial' }, { ...h.runnerOptions, model: 'gemini-2.5-flash' });
  assert.equal(result.ok, false);
  safe(result);
});

test('Track L callbacks keep safe planning, worker and provider feedback in the reopened log', async t => {
  const h = workspace(t, {});
  writeFileSync(join(h.cwd, 'gear.md'), 'green dial');
  const runner = new TrackRunner({ cwd: h.cwd, runnerOptions: h.runnerOptions, lightweightLogPath: join(h.cwd, '.ntg/log'),
    invokePlanner: () => ({ recommendation: clean, risks: [marked] }),
    invokeWorker: () => ({ ok: true, provider: `test-${mixed}`, response: JSON.stringify(report('READY', marked)) }),
    invokeHalo: q => ({ ...q, verdict: 'ACCEPT' }) });
  const result = await runner.runTrackL({ runId: 'gear', task: 'Set dial', boundedScope: ['gear.md'], piledriverMode: 'always' });
  assert.equal(result.assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.match(h.disk(), /dial calibration/);
  safe(h.disk(), result);
});

test('recovery preserves Instinct advice and worker failure attribution without disclosing either', async t => {
  const h = workspace(t, {});
  await h.init();
  const controller = new SteamrollerController({ ledgerPath: h.ledgerPath, cwd: h.cwd, runnerOptions: h.runnerOptions });
  controller.openLedger({ handleSignals: false });
  t.after(() => controller.close());
  const result = await controller.recoverMilestone({ milestoneId: 'gear', triggerInstinct: true,
    invokeInstinct: () => ({ recommendation: marked }), invokeBobcat: () => ({ status: 'BLOCKED', blockers: [marked] }) });
  assert.equal(result.bobcat_result.status, 'BLOCKED');
  assert.match(h.disk(), /dial calibration/);
  safe(result, h.disk());
});

test('thrown specialist diagnostics preserve timeout classification without exposing cause, code or usage', async t => {
  const h = workspace(t, {});
  await h.init();
  await h.run('begin', '--milestone', 'gear');
  h.deps.invokeSpecialist = () => { throw Object.assign(new Error(`dial timeout ${uri}`, { cause: new Error(mixed) }),
    { code: 'ETIMEDOUT', usage: { [primary]: true } }); };
  const result = await h.run('assist', '--role', 'bobcat', '--task', 'Set dial');
  assert.equal(result.code, 1);
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.match(result.error.message, /dial timeout/);
  safe(result, h.output(), h.disk());
});
