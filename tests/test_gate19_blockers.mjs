import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeSpecialist, runCli } from '../scripts/ntg-vnext.mjs';
import { LedgerKernel } from '../src/core/ledger-kernel.mjs';
import { bindHaloAnswer, requireHaloReceipt } from '../src/core/lightweight-log.mjs';
import { readOfficialResult } from '../src/runtime/official-subagent.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';

const primary = 'paper.Dial+75/teal~51';
const fallback = 'studio-fake+stone/36';
const lower = 'paper.Dial%2b75%2fteal~51';
const mixed = 'studio-fake%2Bstone%2f36';
const markers = [primary, fallback, encodeURIComponent(primary), encodeURIComponent(fallback), lower, mixed,
  'topaz48', 'localtest56'];
const detail = `dial issue: ${markers.slice(0, 6).join(' ')} MODE=blue,TOKEN=topaz48 /home/localtest56/report`;
const failure = { status: 'BLOCKED', blockers: [{ [detail]: 'cannot open dial' }, detail] };
const env = { GOOGLE_AI_STUDIO_API_KEY: primary, GOOGLE_API_KEY: fallback };
const request = { caller: 'steamroller', milestone_id: 'gear', candidate_id_or_run_id: 'dial',
  reviewed_diff_digest: 'diff', acceptance_criteria_digest: 'criteria', plan_version: 'v1',
  evidence_basis: ['observed dial'] };
const answer = { ...request, verdict: 'ACCEPT' };
const plan = { goal: 'Set dial', track: 'S', plan_version: 'v1', milestones: [{ id: 'gear',
  objective: 'Set blue dial', bounded_scope: ['gear.md'], acceptance_criteria: ['dial is blue'], dependencies: [] }] };

function safe(value) {
  const text = JSON.stringify(value);
  for (const marker of markers) assert.equal(text.includes(marker), false, `exposed ${marker}`);
  assert.match(text, /dial issue/);
  assert.match(text, /MODE=blue,TOKEN=<redacted>/);
  assert.match(text, /\(local path\)/);
}

function workspace(t, child = failure) {
  const home = mkdtempSync(join(tmpdir(), 'ntg-r19-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'work');
  mkdirSync(join(cwd, '.ntg'), { recursive: true });
  const agyPath = join(home, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CALLS, process.env.NTG_ACTIVE_ROLE + '\\n');
const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
const packet = { ...q, verdict: 'ACCEPT', evidence_basis: ['saw dial'], ...${JSON.stringify(child)} };
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(packet) }));`, { mode: 0o755 });
  const installedModels = ['Gemini 4 Neon Medium', 'Gemini 4 Neon High', 'Gemini 4 Hydrogen Medium',
    'Gemini 4 Carbon High', 'Claude Opus 5.5 Low', 'Claude Sonnet 5.5 High'].map(description =>
    ({ slug: description.toLowerCase().replace(/[ .]/g, '-'), description }));
  return { cwd, coverageCwd: cwd, agyPath, installedModels, env: { ...env, HOME: home, PATH: process.env.PATH,
    NTG_PROVIDER: 'agy', NTG_NO_REPORT_PROMPT: '1', CALLS: join(home, 'calls'), NTG_SUBAGENTS: '' } };
}

for (const [label, blocker] of [
  ['diagnostic property names', { [detail]: 'cannot open dial' }],
  ['lower and mixed percent escapes', lower + ' ' + mixed],
  ['adjacent assignments', 'MODE=blue,TOKEN=topaz48'],
]) {
  test(`R18-1 supplied failure masks ${label} without mutating the answer`, () => {
    const raw = { ...answer, ...failure, blockers: [blocker] };
    const before = structuredClone(raw);
    assert.throws(() => requireHaloReceipt(raw, { env }), error => {
      assert.equal(error.failedStatus, 'BLOCKED');
      assert.equal(error.haloReview.candidate_id_or_run_id, 'dial');
      const text = JSON.stringify(error);
      for (const marker of markers) assert.equal(text.includes(marker), false, `exposed ${marker}`);
      assert.match(text, /redacted/);
      return true;
    });
    assert.deepEqual(raw, before);
  });
}

test('R18-1 ordinary uncaught failure includes useful masked structured blockers', () => {
  const module = new URL('../src/core/lightweight-log.mjs', import.meta.url);
  const probe = `import {requireHaloReceipt} from '${module}';
    requireHaloReceipt(JSON.parse(process.argv[1]), {env:process.env});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(failure)],
    { env, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /LightweightLogError.*BLOCKED/);
  assert.match(result.stderr, /cannot open dial/);
  safe(result.stderr);
});

for (const depth of [64, 65]) {
  test(`R18-2 native ${depth} response edges: mask without changing failure attribution`, async t => {
    let nested = {};
    for (let i = 0; i < depth; i++) nested = { response: nested };
    const opts = workspace(t, { ...nested, status: 'BLOCKED', blockers: [
      `dial issue ${primary} TOKEN=topaz48 /home/localtest56/report`] });
    const packet = await nativeSpecialist('strix-halo', request, opts);
    assert.equal(packet.status, 'BLOCKED');
    assert.equal(packet.reviewed_diff_digest, 'diff');
    assert.throws(() => requireHaloReceipt(packet, opts), depth === 64
      ? { outcome: 'failed_status', failedStatus: 'BLOCKED' }
      : { outcome: 'uninspected', failedStatus: 'NEEDS_INSPECTION' });
    assert.match(packet.blockers[0], /dial issue .*TOKEN=<redacted> \(local path\)/);
    assert.equal(JSON.stringify(packet).includes(primary), false);
  });
}

for (const [callback, wrapped] of [['invokeSpecialist', false], ['invokeSpecialist', true], ['invokeRole', true]]) {
  test(`R18-2 ${callback} ${wrapped ? 'transport' : 'flat'} returns a safe Halo failure`, async t => {
    const opts = workspace(t);
    const ledgerPath = join(opts.cwd, '.ntg/ledger');
    const kernel = new LedgerKernel(plan);
    kernel.delegate('gear', { cwd: opts.cwd });
    kernel.save(ledgerPath);
    const raw = { ...answer, ...failure };
    const controller = new SteamrollerController({ ledgerPath, cwd: opts.cwd, runnerOptions: opts,
      [callback]: () => wrapped ? { ok: true, response: JSON.stringify(raw) } : raw });
    controller.openLedger({ handleSignals: false });
    t.after(() => controller.close());
    const packet = await controller.invokeStrixHalo(request);
    assert.equal(packet.status, 'BLOCKED');
    assert.equal(packet.candidate_id_or_run_id, 'dial');
    assert.equal(Object.keys(raw.blockers[0])[0], detail);
    safe(packet);
  });
}

for (const verdict of ['ACCEPT', 'REVISE']) {
  test(`R18-2 native ${verdict} keeps exact binding claims, including mismatches`, async t => {
    const opts = workspace(t, { verdict });
    const claimed = { ...request, candidate_id_or_run_id: 'MODE=blue,TOKEN=topaz48' };
    const packet = await nativeSpecialist('strix-halo', claimed, opts);
    assert.equal(bindHaloAnswer(packet, claimed, opts).verdict, verdict);
    assert.throws(() => bindHaloAnswer(packet, { ...claimed, candidate_id_or_run_id: 'MODE=blue,TOKEN=<redacted>' },
      opts), { outcome: 'mismatch', mismatch: 'candidate_id_or_run_id' });
  });
}

function deliver(opts, id, ticket) {
  const brain = join(opts.env.HOME, '.gemini/antigravity-cli/brain');
  const transcriptPath = join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  mkdirSync(dirname(transcriptPath), { recursive: true });
  if (ticket) {
    const children = join(brain, 'root/.system_generated/subagents');
    mkdirSync(children, { recursive: true });
    writeFileSync(join(children, `${id}.json`), JSON.stringify({ conversationId: id,
      subagentDescriptor: { typeName: ticket.call.TypeName } }));
    const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(row => JSON.parse(row));
    for (const row of rows) {
      row.created_at = new Date(ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    rows.at(-1).content = JSON.stringify({ ...ticket.request, verdict: 'ACCEPT', ...failure });
    writeFileSync(transcriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  } else writeFileSync(transcriptPath, '{}\n');
  const hook = fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url));
  const stop = spawnSync('python3', [hook, ...(ticket ? ['--stop'] : [])], { env: opts.env, timeout: 15000,
    input: JSON.stringify({ cwd: opts.cwd, transcriptPath, conversationId: id, rootConversationId: 'root',
      fullyIdle: true, terminationReason: 'NO_TOOL_CALL', toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }) });
  assert.equal(stop.status, 0, stop.stderr.toString());
}

for (const route of ['native', 'official']) {
  test(`R18-1 ${route} CLI and reloaded failure evidence mask structured blockers`, async t => {
    const opts = workspace(t);
    const ledger = join(opts.cwd, '.ntg/data');
    if (route === 'official') {
      delete opts.env.NTG_SUBAGENTS;
      deliver(opts, 'root');
    }
    const deps = { env: opts.env, runnerOptions: opts, handleSignals: false };
    let output = '';
    const stream = { write(text) { output += text; } };
    const run = (cmd, ...args) => runCli([cmd, '--ledger', ledger, ...args], { deps, env: opts.env,
      stdin: { isTTY: false }, stdout: stream, stderr: stream });
    const path = join(opts.env.HOME, 'plan.json');
    writeFileSync(path, JSON.stringify(plan));
    assert.equal((await run('init', '--plan', path)).code, 0);
    assert.equal((await run('begin', '--milestone', 'gear', '--escalate')).code, 0);
    writeFileSync(join(opts.cwd, 'gear.md'), 'blue dial');
    const report = join(opts.env.HOME, 'report.json');
    writeFileSync(report, JSON.stringify({ changes_made: ['gear.md'], verification_evidence: [
      { criterion: 'dial is blue', classification: 'OBSERVED', result: 'saw blue dial' }] }));
    let result = await run('submit', '--milestone', 'gear', '--packet', report);
    if (route === 'official') {
      assert.equal(result.out.status, 'HALO_REVIEW_NEEDED');
      const ticket = LedgerKernel.load(ledger).directSession().halo_ticket;
      deliver(opts, 'graphite', ticket);
      result = await run('finish-halo', '--review-id', ticket.id, '--conversation-id', 'graphite');
    } else assert.equal(readFileSync(opts.env.CALLS, 'utf8'), 'strix-halo\n');
    assert.equal(result.code, 2);
    assert.equal(result.out.status, 'BLOCKED');
    const saved = LedgerKernel.load(ledger).evidence.gear.failure_evidence.at(-1);
    assert.equal(saved.status, 'BLOCKED');
    safe(saved.evidence.blockers);
    safe(result.out);
    safe(output);
    safe(readFileSync(ledger, 'utf8'));
  });
}

test('R18-1 verified official assistant result masks diagnostic names and values', async t => {
  const opts = workspace(t);
  delete opts.env.NTG_SUBAGENTS;
  deliver(opts, 'root');
  const ledgerPath = join(opts.cwd, '.ntg/data');
  new LedgerKernel(plan).save(ledgerPath);
  const controller = new SteamrollerController({ ledgerPath, cwd: opts.cwd, runnerOptions: opts });
  controller.openLedger({ handleSignals: false });
  t.after(() => controller.close());
  controller.beginDirect('gear');
  await controller.directAssistant('bobcat', { task: 'update gear' });
  const ticket = controller.ledger.directSession().assistant;
  deliver(opts, 'child', ticket);
  const result = await readOfficialResult(ticket, 'child', opts.env, opts.cwd);
  assert.equal(result.packet.status, 'BLOCKED');
  safe(result.packet);
});
