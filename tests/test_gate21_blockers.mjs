import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseZenEnvelope, runCli } from '../scripts/ntg-vnext.mjs';
import { LedgerKernel } from '../src/core/ledger-kernel.mjs';
import { LightweightLog, requireHaloReceipt } from '../src/core/lightweight-log.mjs';
import { readOfficialResult } from '../src/runtime/official-subagent.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const key = 'wren.River+28/dawn~32';
const fallback = 'oak !()+ash/67~';
const form = new URLSearchParams({ k: fallback }).toString().slice(2);
const mixed = encodeURIComponent(key).replace('%2F', '%2f');
const keys = { GOOGLE_AI_STUDIO_API_KEY: key, GOOGLE_API_KEY: fallback };
const note = 'dial needs contrast';
const milestone = id => ({ id, objective: `Set ${id}`, bounded_scope: [`${id}.md`],
  acceptance_criteria: ['dial is copper'], dependencies: [] });
const evidence = { classification: 'OBSERVED', criterion: 'dial is copper', result: 'saw copper dial' };
const plan = { goal: 'Set dial', track: 'S', plan_version: 'v1', milestones: [milestone('gear')] };

function safe(...values) {
  const text = JSON.stringify(values);
  for (const marker of [key, mixed, fallback, form]) assert.equal(text.includes(marker), false, `exposed ${marker}`);
}

function refused(error) {
  safe(error, error.message, error.stack);
  assert.match(error.message, /confidential|review|verdict|packet/i);
  return true;
}

function workspace(t) {
  const home = mkdtempSync(join(tmpdir(), 'ntg-feedback-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'work');
  mkdirSync(join(cwd, '.ntg'), { recursive: true });
  const env = { ...keys, HOME: home, PATH: process.env.PATH, NTG_PROVIDER: 'agy', NTG_NO_REPORT_PROMPT: '1' };
  const ledgerPath = join(cwd, '.ntg/data');
  return { cwd, env, ledgerPath, load: () => LedgerKernel.load(ledgerPath) };
}

async function direct(t, { provider = 'agy', official = false, zen = {}, integrated = false } = {}) {
  const h = workspace(t);
  const { cwd, env, ledgerPath } = h;
  env.NTG_PROVIDER = provider;
  if (!official) env.NTG_SUBAGENTS = '';
  const agyPath = join(env.HOME, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
const packet = { milestone_id:q.milestone_id, plan_version:q.plan_version, result_ref:q.result_ref,
  verdict:'GO', verification_evidence:q.contract.acceptance_criteria.map(criterion =>
    ({criterion, classification:'OBSERVED', result:'checked dial'})), ...${JSON.stringify(zen)} };
console.log(JSON.stringify({status:'SUCCESS', response:JSON.stringify(packet)}));`, { mode: 0o755 });
  const installedModels = ['Gemini 4 Neon Medium', 'Gemini 4 Neon High', 'Claude Sonnet 5.5 High']
    .map(description => ({ description, slug: description.toLowerCase().replace(/[ .]/g, '-') }));
  const deps = { env, handleSignals: false, runnerOptions: { cwd, coverageCwd: cwd, env, agyPath, installedModels } };
  let output = '';
  const stream = { write(text) { output += text; } };
  const run = (cmd, ...args) => runCli([cmd, '--ledger', ledgerPath, ...args],
    { env, deps, stdin: { isTTY: false }, stdout: stream, stderr: stream });
  const path = join(env.HOME, 'plan.json');
  const approved = integrated ? { ...plan, track: 'M', milestones: [milestone('gear'), milestone('ring')] } : plan;
  writeFileSync(path, JSON.stringify(approved));
  if (official) deliver(h, 'root');
  assert.equal((await run('init', '--plan', path)).code, 0);
  const submit = async (id, escalate = official) => {
    assert.equal((await run('begin', '--milestone', id, ...(escalate ? ['--escalate'] : []))).code, 0);
    writeFileSync(join(cwd, `${id}.md`), 'copper dial');
    const report = join(env.HOME, 'report.json');
    writeFileSync(report, JSON.stringify({ changes_made: [`${id}.md`], verification_evidence: [evidence] }));
    return run('submit', '--milestone', id, '--packet', report);
  };
  const check = result => {
    const ledger = h.load();
    safe(result, result.error?.stack, output, readFileSync(ledgerPath, 'utf8'), ledger);
    const events = join(cwd, '.ntg/events.jsonl');
    if (official) assert.equal(existsSync(events), false, 'no native fallback or Zen dispatch');
    else safe(readFileSync(events, 'utf8'));
    return ledger;
  };
  return { ...h, deps, run, submit, check };
}

for (const [provider, verdict, reason] of [
  ['agy', 'GO', key], ['auto', 'NO-GO', form], ['agy', 'NO-GO', note], ['auto', 'GO', note],
]) {
  test(`R20-1 direct ${provider} Zen ${verdict}: ${reason === note ? 'retain feedback' : 'refuse marked verdict'}`, async t => {
    const zen = { verdict, reason, ...(verdict === 'NO-GO' ? { repair_needs: reason } : {}) };
    const h = await direct(t, { provider, zen });
    const result = await h.submit('gear');
    const ledger = h.check(result);
    if (reason === note) {
      assert.equal(result.code, verdict === 'GO' ? 0 : 2);
      assert.equal(result.out.verdict.reason, note);
      assert.equal(ledger.verification.gear.details.reason, note);
      assert.deepEqual(ledger.completed_milestones, verdict === 'GO' ? ['gear'] : []);
    } else {
      assert.equal(result.code, 1);
      refused(result.error);
      assert.deepEqual(ledger.completed_milestones, []);
      assert.deepEqual(ledger.verification, {});
      assert.deepEqual(JSON.parse(readFileSync(h.ledgerPath))._verification_history, []);
    }
  });
}

for (const [label, response] of [
  ['malformed JSON', fallback], ['unknown field', JSON.stringify({ milestone_id: '@final', verdict: 'GO', [form]: true })],
  ['conflicting decoded claims', JSON.stringify({ verdict: 'GO', run_id: 'gear',
    response: JSON.stringify({ run_id: mixed }).replace('wren', '\\u0077ren') })],
]) {
  test(`R20-1 Zen envelope refuses ${label} without quoting configured data`, () => {
    assert.throws(() => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response }), { env: keys }), refused);
  });
}

test('R20-1 integrated callback cannot store confidential final findings or grant completion', async t => {
  const h = await direct(t, { integrated: true });
  h.deps.invokeZen = q => ({ milestone_id: q.milestone_id, plan_version: q.plan_version, result_ref: q.result_ref,
    verdict: 'GO', findings: [{ [mixed]: note }], verification_evidence: q.contract.acceptance_criteria.map(
      criterion => ({ ...evidence, criterion })) });
  assert.equal((await h.submit('gear')).code, 0);
  const result = await h.submit('ring');
  const ledger = h.check(result);
  assert.equal(result.code, 1);
  refused(result.error);
  assert.deepEqual(ledger.completed_milestones, []);
  assert.equal(ledger.final_gate, null);
});

function deliver({ cwd, env }, id, review) {
  const brain = join(env.HOME, '.gemini/antigravity-cli/brain');
  const transcriptPath = join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  mkdirSync(dirname(transcriptPath), { recursive: true });
  if (!review) writeFileSync(transcriptPath, '{}\n');
  else {
    const { ticket, answer } = review;
    const registration = join(brain, 'root/.system_generated/subagents', `${id}.json`);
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
    rows.at(-1).content = JSON.stringify({ ...ticket.request, evidence_basis: ['inspected dial'], ...answer });
    writeFileSync(transcriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  const hook = fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url));
  const proc = spawnSync('python3', [hook, ...(review ? ['--stop'] : [])], { env, timeout: 15000,
    input: JSON.stringify({ cwd, transcriptPath, conversationId: id, rootConversationId: 'root', fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL', toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }) });
  assert.equal(proc.status, 0, proc.stderr.toString());
}

for (const [verdict, finding] of [['ACCEPT', mixed], ['REVISE', form], ['ESCALATE', key], ['REVISE', note]]) {
  test(`R20-2 official ${verdict}: ${finding === note ? 'preserve clean feedback' : 'refusal is not a failed child'}`, async t => {
    const h = await direct(t, { official: true });
    assert.equal((await h.submit('gear')).out.status, 'HALO_REVIEW_NEEDED');
    const ticket = h.load().directSession().halo_ticket;
    deliver(h, 'opal', { ticket, answer: { verdict, findings: [finding] } });
    const api = await readOfficialResult(ticket, 'opal', h.env, h.cwd).then(value => value, error => error);
    const result = await h.run('finish-halo', '--review-id', ticket.id, '--conversation-id', 'opal');
    const ledger = h.check(result);
    assert.equal(result.code, 2);
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.directSession('gear').failed_halo, undefined);
    if (finding === note) {
      assert.deepEqual(api.packet.findings, [note]);
      assert.deepEqual(result.out.halo_review.findings, [note]);
      assert.deepEqual(ledger.halo_reviews.gear.findings, [note]);
    } else {
      assert.ok(api instanceof Error);
      refused(api);
      assert.equal(result.out.status, 'NEEDS_INSPECTION');
      assert.equal(ledger.directSession('gear').status, 'SUBMITTED');
      assert.deepEqual(ledger.halo_reviews, {});
    }
  });
}

test('R20-2 supplied Halo REVISE refuses marked observations before returning a receipt', () => {
  assert.throws(() => requireHaloReceipt({ verdict: 'REVISE', evidence_basis: [form] }, { env: keys }), refused);
});

test('R20-2 Halo callback metadata cannot enter usage or events ahead of review', async t => {
  const h = await direct(t);
  h.deps.invokeSpecialist = (_, q) => ({ ...q, verdict: 'ACCEPT', slug: mixed, status: form });
  const result = await h.submit('gear', true);
  assert.deepEqual(h.check(result).completed_milestones, []);
  assert.equal(result.code, 1);
  refused(result.error);
});

test('R20-2 specialist callback refuses even an invalid marked verdict before public return', async t => {
  const h = workspace(t);
  const kernel = new LedgerKernel(plan);
  kernel.delegate('gear', { cwd: h.cwd });
  kernel.save(h.ledgerPath);
  const controller = new SteamrollerController({ ...h, runnerOptions: { apiKey: key },
    invokeRole: () => ({ ok: true, response: JSON.stringify({ verdict: mixed }) }) });
  controller.openLedger({ handleSignals: false });
  t.after(() => controller.close());
  await assert.rejects(controller.invokeStrixHalo({ caller: 'steamroller' }), refused);
});

for (const [label, extra] of [['foreign ID', { run_id: mixed }], ['marked note', { reason: form }]]) {
  test(`R20-1 escalated L callback refuses ${label} without a leaked exception or badge`, async t => {
    const h = workspace(t);
    writeFileSync(join(h.cwd, 'gear.md'), 'copper dial');
    const log = join(h.cwd, '.ntg/runs');
    const runner = new TrackRunner({ ...h, runnerOptions: { env: keys }, lightweightLogPath: log,
      invokeHalo: q => ({ ...q, verdict: 'ACCEPT' }),
      invokeZen: q => ({ milestone_id: q.milestone_id, result_ref: q.result_ref, plan_version: q.plan_version,
        verdict: 'GO', verification_evidence: [evidence], ...extra }) });
    await assert.rejects(runner.runTrackL({ runId: 'gear', task: 'Set dial', planVersion: 'v1',
      boundedScope: ['gear.md'], acceptanceCriteria: [evidence.criterion], highRiskEscalation: true,
      workerResult: { status: 'READY', changes_made: ['gear.md'], verification_evidence: [evidence] } }), refused);
    assert.deepEqual(h.load().completed_milestones, []);
    safe(readFileSync(h.ledgerPath, 'utf8'));
    assert.deepEqual(new LightweightLog(log).readAll().filter(row => row.assurance_badge || row.status === 'COMPLETED'), []);
  });
}
