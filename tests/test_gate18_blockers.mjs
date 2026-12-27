import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { main, nativeSpecialist, runCli } from '../scripts/ntg-vnext.mjs';
import { computeDeliveredTreeDigest, LedgerKernel, StaleVerdictError } from '../src/core/ledger-kernel.mjs';
import { computeAcceptanceDigest } from '../src/core/lightweight-log.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';
import { readOfficialResult } from '../src/runtime/official-subagent.mjs';

// Round 17 blockers. R17-1: a delayed verified official BLOCKED reply must not
// erase or charge a replacement (F-official, the reopened and the one-lock
// variant) while a reply for the still-current dispatch is still recorded.
// R17-2: configured values are masked at every exported boundary, not only in
// the CLI (P-API). No helper is shared with earlier gate files.

const root = fileURLToPath(new URL('../', import.meta.url));
const guard = fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url));
const criteria = ['displays iris'];
const key = 'synthetic-orchid+83/red~leaf';
const encodedKey = encodeURIComponent(key);
const privateText = `${key} ${encodedKey} TOKEN=linden-nonce /home/moss-room/iris`;
const markers = [key, encodedKey, 'linden-nonce', 'moss-room'];
function assertMasked(text, label) {
  const value = String(text);
  for (const marker of markers) assert.ok(!value.includes(marker), `unmasked ${label}: ${marker}`);
}
function observed(criterion) { return { criterion, classification: 'OBSERVED', result: 'measured iris' }; }
function report(id) {
  return { changes_made: [`${id}.txt`], verification_evidence: [observed('displays iris')],
    unresolved_unknowns: [], scope_deviations: [] };
}
function go(q) {
  return { milestone_id: q.milestone_id, plan_version: q.plan_version, result_ref: q.result_ref,
    verdict: 'GO', verification_evidence: (q.contract?.acceptance_criteria ?? criteria).map(observed) };
}
function halo(q, fields = {}) {
  return { caller: 'steamroller', milestone_id: q.milestone_id ?? 'ivy', run_id: q.run_id ?? 'ivy',
    verdict: 'ACCEPT', candidate_id_or_run_id: q.candidate_id_or_run_id,
    reviewed_diff_digest: q.reviewed_diff_digest, acceptance_criteria_digest: q.acceptance_criteria_digest,
    plan_version: q.plan_version, evidence_basis: ['read iris'], ...fields };
}
function workspace(t, track = 'M') {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-r18-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work');
  mkdirSync(join(cwd, '.ntg'), { recursive: true });
  const ledgerPath = join(cwd, '.ntg/ledger');
  const plan = { goal: 'Set labels', track, plan_version: 'v1',
    milestones: (track === 'M' ? ['ivy', 'fern'] : ['ivy']).map(id => ({ id, objective: 'Set iris label',
      bounded_scope: [`${id}.txt`], acceptance_criteria: criteria, dependencies: id === 'fern' ? ['ivy'] : [],
      non_goals: [] })) };
  return { root: dir, cwd, ledgerPath, plan, load: () => LedgerKernel.load(ledgerPath) };
}
function provider(h, { child = {} } = {}) {
  const env = { PATH: process.env.PATH, HOME: join(h.root, 'home'), TMPDIR: h.root, NTG_PROVIDER: 'agy',
    NTG_SUBAGENTS: '', NTG_NO_REPORT_PROMPT: '1', CALLS: join(h.root, 'calls'), LEDGER: h.ledgerPath };
  mkdirSync(env.HOME);
  writeFileSync(env.CALLS, '');
  const agyPath = join(h.root, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
${[observed, go, halo].join('\n')}
const { NTG_ACTIVE_ROLE: role, CALLS } = process.env;
const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
appendFileSync(CALLS, role + '\\n');
if (role === 'strix-halo' && 'result_ref' in q) throw Error('unexpected specialist authority');
const raw = role === 'zen' ? go(q) : halo(q, ${JSON.stringify(child)});
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(raw) }));`, { mode: 0o755 });
  const installedModels = ['Gemini 4 Neon Medium', 'Gemini 4 Neon High', 'Gemini 4 Hydrogen Medium',
    'Gemini 4 Carbon High', 'Claude Opus 5.5 Low', 'Claude Sonnet 5.5 High'].map(description =>
    ({ slug: description.toLowerCase().replace(/[ .]/g, '-'), description }));
  return { env, handleSignals: false, runnerOptions: { cwd: h.cwd, coverageCwd: h.cwd, agyPath, installedModels } };
}
async function cli(h, options = {}) {
  const deps = provider(h, options);
  const { env } = deps;
  const args = (cmd, ...rest) => [cmd, '--ledger', h.ledgerPath, ...rest];
  const plan = join(h.cwd, 'plan.json');
  writeFileSync(plan, JSON.stringify(h.plan));
  assert.equal((await main(args('init', '--plan', plan), deps)).code, 0);
  async function run(...argv) {
    let stdout = '', stderr = '';
    const result = await runCli(args(...argv), { deps, env, stdin: { isTTY: false },
      stdout: { write(s) { stdout += s; } }, stderr: { write(s) { stderr += s; } } });
    return { ...result, stdout, stderr };
  }
  async function begin(id, escalate = true) {
    const result = await run('begin', '--milestone', id, ...(escalate ? ['--escalate'] : []));
    assert.equal(result.code, 0, result.stderr);
  }
  async function submit(id, bytes = `iris-${id}`, escalate = true) {
    await begin(id, escalate);
    writeFileSync(join(h.cwd, `${id}.txt`), bytes);
    const packet = join(h.cwd, '.ntg/p');
    writeFileSync(packet, JSON.stringify(report(id)));
    return run('submit', '--milestone', id, '--packet', packet);
  }
  return { deps, env, run, begin, submit, calls: () => readFileSync(env.CALLS, 'utf8').split('\n').filter(Boolean) };
}
// Real Python hook context for official children under a scratch HOME. The
// Stop receipt is delivered explicitly so a reply can be delayed.
function officialContext(h, c) {
  delete c.env.NTG_SUBAGENTS;
  const brain = join(c.env.HOME, '.gemini/antigravity-cli/brain');
  const receipts = join(c.env.HOME, '.gemini/ntg-subagents');
  const transcriptPath = id => join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  const put = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  function hook(id, ...extra) {
    const result = spawnSync('python3', [guard, ...extra], { env: c.env, encoding: 'utf8',
      input: JSON.stringify({ cwd: h.cwd, transcriptPath: transcriptPath(id), conversationId: id,
        rootConversationId: 'root', fullyIdle: true, terminationReason: 'NO_TOOL_CALL',
        toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }) });
    assert.equal(result.status, 0, result.stderr);
  }
  put(transcriptPath('root'), '{}\n');
  hook('root');
  return {
    transcriptPath,
    stopPath: id => join(receipts, `${id}.stop.json`),
    register(id, ticket) {
      put(join(brain, 'root/.system_generated/subagents', `${id}.json`), JSON.stringify({
        conversationId: id, subagentDescriptor: { typeName: ticket.call.TypeName },
      }));
    },
    deliver(id, ticket, answer) {
      const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
        .trim().split('\n').map(row => JSON.parse(row));
      for (const row of rows) {
        row.created_at = new Date(ticket.issued_at).toISOString();
        if (row.model) row.model = ticket.slug;
      }
      rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
      rows.at(-1).content = JSON.stringify(answer);
      put(transcriptPath(id), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      hook(id, '--stop');
    },
  };
}
function openController(h, c, { stopWaitMs = 30000 } = {}) {
  const controller = new SteamrollerController({
    cwd: h.cwd, ledgerPath: h.ledgerPath, provider: 'agy', handleSignals: false,
    runnerOptions: { ...c.deps.runnerOptions, env: c.env, stopWaitMs },
    invokeZen: q => go(q),
  });
  controller.openLedger({ handleSignals: false });
  return controller;
}
// Submits ivy through the CLI on the official route, registers petal for the
// ticket and starts a delayed finishHalo on an owned controller. The Stop
// receipt is not written yet.
async function delayedReview(t) {
  const h = workspace(t);
  const c = await cli(h);
  const fx = officialContext(h, c);
  const first = await c.submit('ivy', 'iris-ivy');
  assert.equal(first.out.status, 'HALO_REVIEW_NEEDED', first.stderr);
  const ticket = h.load().directSession().halo_ticket;
  fx.register('petal', ticket);
  const controller = openController(h, c);
  t.after(() => { try { controller.close(); } catch { /* already closed */ } });
  let observed = 0;
  const waiting = channel('ntg.subagent.waiting');
  const onWait = ({ path }) => { if (path === fx.stopPath('petal')) observed++; };
  waiting.subscribe(onWait);
  t.after(() => waiting.unsubscribe(onWait));
  const pending = controller.finishHalo(ticket.id, 'petal');
  assert.equal(observed, 1, 'one synchronous waiting publication');
  return { h, c, ticket, fx, controller, pending };
}
const variants = [
  ['F-close identical bytes', 'close', 'iris-ivy'],
  ['F-close changed bytes', 'close', 'lavender'],
  ['F-repeat identical bytes', 'lock', 'iris-ivy'],
  ['F-repeat changed bytes', 'lock', 'glacier'],
  ['control: closed controller, identical bytes', 'control', 'iris-ivy'],
];
for (const [label, route, bytes] of variants) {
  test(`R17-1 official ${label}: delayed BLOCKED writes nothing and the replacement finishes`, async t => {
    const { h, c, ticket, fx, controller, pending } = await delayedReview(t);
    controller.endInterruptedInvocation({ classification: 'OBSERVED', detail: 'interrupted review' });
    let replacement;
    if (route === 'lock') {
      controller.beginDirect('ivy', { escalate: true });
      writeFileSync(join(h.cwd, 'ivy.txt'), bytes);
      replacement = await controller.submitDirect(report('ivy'));
    } else {
      controller.close();
      replacement = await c.submit('ivy', bytes);
      if (route === 'close') controller.openLedger({ handleSignals: false });
    }
    assert.equal(replacement.status ?? replacement.out.status, 'HALO_REVIEW_NEEDED');
    assert.equal(replacement.code ?? 0, 0, replacement.stderr);
    const disk = JSON.parse(readFileSync(h.ledgerPath, 'utf8'));
    assert.equal(disk.current_milestone, 'ivy');
    assert.equal(disk.direct_sessions.length, 2);
    const next = disk.direct_sessions.at(-1).halo_ticket;
    assert.ok(next.id && next.id !== ticket.id && !next.used);
    const before = readFileSync(h.ledgerPath, 'utf8');
    fx.deliver('petal', ticket, halo(ticket.request, { status: 'BLOCKED', blockers: ['earlier iris'] }));
    const stopBytes = readFileSync(fx.stopPath('petal'));
    const transcriptBytes = readFileSync(fx.transcriptPath('petal'));
    const error = await pending.then(() => null, e => e);
    if (route === 'control') assert.match(String(error), /closed|stale|No active milestone/i);
    else {
      assert.ok(error instanceof StaleVerdictError, `expected a stale refusal, got ${String(error)}`);
      assert.match(String(error), /BLOCKED/);
    }
    assert.equal(readFileSync(h.ledgerPath, 'utf8') === before, true, 'replacement ledger changed after the stale reply');
    controller.close();
    const raw = readFileSync(h.ledgerPath, 'utf8');
    assert.ok(!raw.includes('earlier iris'), 'stale blocker reached the ledger');
    assert.ok(!raw.includes('BLOCKED'), 'stale failure recorded');
    const k = h.load();
    assert.equal(k.current_milestone, 'ivy');
    assert.deepEqual(k.direct_sessions.map(s => s.status), ['SUBMITTED', 'SUBMITTED']);
    assert.ok(k.direct_sessions.every(s => !s.failed_halo));
    assert.ok(k.activeDirectInvocation('ivy'));
    assert.equal(k.evidence.ivy.failure_evidence.length, 1);
    assert.equal(k.evidence.ivy.failure_evidence[0].status, 'INVOCATION_FAILURE');
    assert.ok(!k.direct_sessions[0].halo_ticket.used, 'first ticket consumed by the stale reply');
    assert.deepEqual(readFileSync(fx.stopPath('petal')), stopBytes, 'petal receipt rewritten');
    assert.deepEqual(readFileSync(fx.transcriptPath('petal')), transcriptBytes, 'petal transcript rewritten');
    // The live replacement completes through a separate child with the new prompt.
    fx.register('magnolia', next);
    fx.deliver('magnolia', next, halo(next.request));
    const finish = await c.run('finish-halo', '--review-id', next.id, '--conversation-id', 'magnolia');
    assert.equal(finish.code, 0, finish.stderr);
    assert.equal(finish.out.status, 'HALO_ACCEPTED');
    assert.deepEqual(c.calls(), [], 'integrated Zen waits for fern');
    const done = h.load();
    assert.ok(!done.direct_sessions[0].halo_ticket.used);
    assert.equal(done.direct_sessions[1].halo_ticket.used, true);
    assert.equal(done.halo_reviews.ivy.verdict, 'ACCEPT');
  });
}
test('R17-1 official: a replaced lock token refuses the delayed failure before any write', async t => {
  const { h, ticket, fx, controller, pending } = await delayedReview(t);
  const before = readFileSync(h.ledgerPath, 'utf8');
  writeFileSync(`${h.ledgerPath}.lock`, `${process.pid}\ntoken:replacement\n`);
  fx.deliver('petal', ticket, halo(ticket.request, { status: 'BLOCKED', blockers: ['earlier iris'] }));
  await assert.rejects(pending, /owner token|stale|ownership/i);
  assert.equal(readFileSync(h.ledgerPath, 'utf8') === before, true);
  assert.ok(!readFileSync(h.ledgerPath, 'utf8').includes('earlier iris'));
  controller.close();
});
test('R17-1 official: a delayed BLOCKED for the still-current dispatch is recorded and releases it', async t => {
  const { h, c, ticket, fx, controller, pending } = await delayedReview(t);
  fx.deliver('petal', ticket, halo(ticket.request, { status: 'BLOCKED', blockers: ['earlier iris'] }));
  const result = await pending;
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.verified, false);
  assert.deepEqual(result.blockers, ['earlier iris']);
  controller.close();
  const k = h.load();
  assert.equal(k.current_milestone, null);
  assert.equal(k.directSession('ivy').status, 'ABANDONED');
  assert.equal(k.directSession('ivy').failed_halo, true);
  assert.equal(k.directSession('ivy').halo_ticket.used, true);
  assert.equal(k.evidence.ivy.failure_evidence.at(-1).status, 'BLOCKED');
  assert.deepEqual(c.calls(), []);
  assert.equal((await c.submit('ivy', 'iris-ivy')).code, 0, 'begin works again after the failed Halo');
});
test('R17-1 official: a delayed REVISE for the still-current dispatch is recorded without failed_halo', async t => {
  const { h, ticket, fx, controller, pending } = await delayedReview(t);
  fx.deliver('petal', ticket, halo(ticket.request, { verdict: 'REVISE', findings: ['tighten iris'] }));
  const result = await pending;
  assert.equal(result.status, 'REVISE');
  assert.equal(result.verified, false);
  assert.equal(result.halo_review.verdict, 'REVISE');
  controller.close();
  const k = h.load();
  assert.equal(k.current_milestone, null);
  assert.equal(k.directSession('ivy').failed_halo, undefined);
  assert.equal(k.directSession('ivy').halo_ticket.used, true);
  assert.equal(k.evidence.ivy.failure_evidence.at(-1).status, 'REVISE');
  assert.equal(k.evidence.ivy.failure_evidence.at(-1).evidence.error.includes('REVISE'), true);
});
test('R17-1 kernel: a stale invocation cannot clear or release an identical replacement', async t => {
  const h = workspace(t);
  const c = await cli(h);
  officialContext(h, c);
  assert.equal((await c.submit('ivy', 'iris-ivy')).out.status, 'HALO_REVIEW_NEEDED');
  const controller = openController(h, c);
  t.after(() => { try { controller.close(); } catch { /* already closed */ } });
  const k = controller.ledger;
  const ticket = k.directSession('ivy').halo_ticket;
  const stale = k.haloInvocation('ivy', ticket.request, ticket.result_ref);
  const first = stale.candidate;
  const pending = k.pendingDirectHalo(ticket.id, h.cwd);
  assert.equal(pending.session, stale.session);
  assert.equal(pending.candidate, stale.active);
  assert.equal(k.isCurrentHaloInvocation(stale), true);
  controller.endInterruptedInvocation({ classification: 'OBSERVED', detail: 'interrupted review' });
  controller.beginDirect('ivy', { escalate: true });
  assert.equal((await controller.submitDirect(report('ivy'))).status, 'HALO_REVIEW_NEEDED');
  const next = k.directSession().halo_ticket;
  assert.equal(next.result_ref, first.result_ref, 'identical bytes');
  const current = k.haloInvocation('ivy', next.request, next.result_ref);
  assert.equal(k.isCurrentHaloInvocation(current), true);
  assert.equal(k.isCurrentHaloInvocation(stale), false);
  const evidence = { classification: 'OBSERVED', error: 'late', child_status: 'BLOCKED' };
  assert.throws(() => k.recordBlockedOrFailure({ milestoneId: 'ivy', status: 'BLOCKED', evidence, invocation: stale }),
    StaleVerdictError);
  k.releaseFailedHalo('ivy', { resultRef: stale.result_ref, session: stale.session });
  assert.equal(k.current_milestone, 'ivy');
  assert.equal(k.directSession('ivy').status, 'SUBMITTED');
  assert.equal(k.directSession('ivy').failed_halo, undefined);
  assert.equal(k.evidence.ivy.failure_evidence.length, 1);
  assert.ok(k.isCurrentHaloInvocation(current));
  assert.throws(() => k.pendingDirectHalo(ticket.id, h.cwd), /review ID/);
  k.recordBlockedOrFailure({ milestoneId: 'ivy', status: 'BLOCKED', evidence, invocation: current });
  k.releaseFailedHalo('ivy', { resultRef: current.result_ref, session: current.session });
  assert.equal(k.current_milestone, null);
  assert.equal(k.directSession('ivy').status, 'ABANDONED');
  assert.equal(k.directSession('ivy').failed_halo, true);
});

function haloRequest(candidate, d) {
  return { caller: 'steamroller', candidate_id_or_run_id: d, reviewed_diff_digest: d,
    acceptance_criteria_digest: computeAcceptanceDigest(criteria), plan_version: 'v1',
    evidence_basis: candidate.verification_evidence, acceptance_criteria: criteria };
}
async function nativeCandidate(h, deps) {
  const k = new LedgerKernel(h.plan);
  const contract = k.delegate('ivy', { cwd: h.cwd });
  writeFileSync(join(h.cwd, 'ivy.txt'), 'iris-ivy');
  const d = computeDeliveredTreeDigest(contract.bounded_scope, h);
  const { candidate_record: candidate } = k.receiveCandidate({ ...report('ivy'), milestone_id: 'ivy',
    plan_version: 'v1', status: 'DONE', candidate_artifact_ref: d }, { cwd: h.cwd });
  k.save(h.ledgerPath);
  const opts = { cwd: h.cwd, env: deps.env, agyPath: deps.runnerOptions.agyPath,
    installedModels: deps.runnerOptions.installedModels };
  return { k, contract, d, candidate, opts };
}
async function capture(run) {
  try { await run(); } catch (error) { return error; }
  return assert.fail('expected the failed Halo to be refused');
}
test('R17-2 native S: a failed Halo carries masked blockers at the exported boundaries', async t => {
  const h = workspace(t, 'S');
  const child = { status: 'BLOCKED', blockers: [privateText] };
  const deps = provider(h, { child });
  deps.env.GOOGLE_AI_STUDIO_API_KEY = key;
  const { k, contract, d, candidate, opts } = await nativeCandidate(h, deps);
  await t.test('native packet', async () => {
    const direct = await nativeSpecialist('strix-halo', haloRequest(candidate, d), opts);
    assert.equal(direct.status, 'BLOCKED');
    assertMasked(JSON.stringify(direct), 'native result');
    assert.ok(direct.blockers[0].includes('<redacted>'));
  });
  const runner = new TrackRunner({ cwd: h.cwd, ledger: k, runnerOptions: opts,
    invokeHalo: q => nativeSpecialist('strix-halo', q, opts), invokeZen: () => assert.fail('no Zen') });
  await t.test('native exception', async () => {
    const error = await capture(() => runner.verifyTrackSMCandidate({
      track: 'S', milestoneId: 'ivy', candidate, contract, currentDiffDigest: d, requireHalo: true,
    }));
    assert.equal(error.failedStatus, 'BLOCKED');
    assert.equal(error.outcome, 'failed_status');
    for (const [label, text] of [['inspect', inspect(error, { depth: null })], ['stack', error.stack],
      ['message', String(error)], ['haloReview', JSON.stringify(error.haloReview)]]) assertMasked(text, label);
    assert.ok(error.haloReview.blockers[0].includes('TOKEN=<redacted>'));
    assert.ok(error.haloReview.blockers[0].includes('(local path)'));
  });
  assert.deepEqual(readFileSync(deps.env.CALLS, 'utf8').split('\n').filter(Boolean), ['strix-halo', 'strix-halo']);
  await t.test('supplied exception', async () => {
    const supplied = await capture(() => runner.verifyTrackSMCandidate({
      track: 'S', milestoneId: 'ivy', candidate, contract, currentDiffDigest: d, requireHalo: true,
      haloReview: halo(haloRequest(candidate, d), child), invokeHalo: () => assert.fail('supplied review must not dispatch'),
    }));
    assert.equal(supplied.failedStatus, 'BLOCKED');
    assertMasked(inspect(supplied, { depth: null }), 'supplied inspect');
    assertMasked(inspect(supplied.haloReview, { depth: null }), 'supplied haloReview');
  });
  assert.equal(k.completed_milestones.length, 0);
  assertMasked(readFileSync(h.ledgerPath, 'utf8'), 'ledger');
});
test('R17-2 official S: a failed Halo is masked in readOfficialResult and the assist CLI output', async t => {
  const h = workspace(t, 'S');
  const c = await cli(h);
  c.env.GOOGLE_AI_STUDIO_API_KEY = key;
  const fx = officialContext(h, c);
  const child = { status: 'BLOCKED', blockers: [privateText] };
  assert.equal((await c.submit('ivy', 'iris-ivy')).out.status, 'HALO_REVIEW_NEEDED');
  const ticket = h.load().directSession().halo_ticket;
  fx.register('petal', ticket);
  fx.deliver('petal', ticket, halo(ticket.request, child));
  await t.test('verified official exception', async () => {
    const error = await capture(() => readOfficialResult(ticket, 'petal', c.env, h.cwd));
    assert.equal(error.failedStatus, 'BLOCKED');
    assert.equal(error.decodedHalo, true);
    for (const [label, text] of [['inspect', inspect(error, { depth: null })], ['stack', error.stack],
      ['haloReview', JSON.stringify(error.haloReview)]]) assertMasked(text, label);
    assert.ok(error.haloReview.blockers[0].includes('<redacted>'));
  });
  const result = await c.run('finish-halo', '--review-id', ticket.id, '--conversation-id', 'petal');
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  for (const [label, text] of [['stdout', result.stdout], ['stderr', result.stderr], ['out', JSON.stringify(result.out)]]) {
    assertMasked(text, label);
  }
  assertMasked(readFileSync(h.ledgerPath, 'utf8'), 'ledger');
  assert.deepEqual(c.calls(), []);
  // A failed non-Halo official packet is masked in the returned result and the assist output.
  await c.begin('ivy');
  const assist = await c.run('assist', '--role', 'bobcat', '--task', 'bounded work');
  assert.equal(assist.code, 0, assist.stderr);
  const assistant = h.load().directSession().assistant;
  fx.register('child', assistant);
  const packet = { status: 'NEEDS_INSPECTION', reason: `unverified ${privateText}`, blockers: [privateText] };
  fx.deliver('child', assistant, packet);
  const official = await readOfficialResult(assistant, 'child', c.env, h.cwd);
  assert.equal(official.packet.status, 'NEEDS_INSPECTION');
  assertMasked(JSON.stringify(official), 'official result');
  const read = await c.run('assist', '--role', 'bobcat', '--request-id', assistant.id, '--conversation-id', 'child');
  assert.equal(read.code, 2);
  assert.equal(read.out.status, 'NEEDS_INSPECTION');
  assert.ok(read.out.blockers[0].includes('<redacted>'));
  for (const [label, text] of [['stdout', read.stdout], ['stderr', read.stderr]]) assertMasked(text, label);
  assertMasked(readFileSync(h.ledgerPath, 'utf8'), 'ledger after assist');
});
test('R17-2 stderr: uncaught native and official failures do not print configured values', async t => {
  const h = workspace(t, 'S');
  const child = { status: 'BLOCKED', blockers: [privateText] };
  const c = await cli(h, { child });
  const fx = officialContext(h, c);
  assert.equal((await c.submit('ivy', 'iris-ivy')).out.status, 'HALO_REVIEW_NEEDED');
  const ticket = h.load().directSession().halo_ticket;
  fx.register('petal', ticket);
  fx.deliver('petal', ticket, halo(ticket.request, child));
  const planPath = join(h.root, 'plan-s.json');
  writeFileSync(planPath, JSON.stringify({ ...h.plan,
    milestones: [{ ...h.plan.milestones[0], bounded_scope: ['probe-ivy.txt'] }] }));
  const modelsPath = join(h.root, 'models.json');
  writeFileSync(modelsPath, JSON.stringify(c.deps.runnerOptions.installedModels));
  const officialPath = join(h.root, 'official.json');
  writeFileSync(officialPath, JSON.stringify({ ticket, env: c.env }));
  const probe = join(h.root, 'probe.mjs');
  writeFileSync(probe, `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LedgerKernel, computeDeliveredTreeDigest } from ${JSON.stringify(pathToFileURL(join(root, 'src/core/ledger-kernel.mjs')).href)};
import { TrackRunner } from ${JSON.stringify(pathToFileURL(join(root, 'src/runtime/track-runner.mjs')).href)};
import { nativeSpecialist } from ${JSON.stringify(pathToFileURL(join(root, 'scripts/ntg-vnext.mjs')).href)};
import { readOfficialResult } from ${JSON.stringify(pathToFileURL(join(root, 'src/runtime/official-subagent.mjs')).href)};
const [mode, cwd, planPath, agyPath, modelsPath, ledgerPath, officialPath] = process.argv.slice(2);
// The key is configured only in the env handed to the exported operation.
const env = { PATH: process.env.PATH, CALLS: join(cwd, '.ntg', 'calls'), GOOGLE_AI_STUDIO_API_KEY: ${JSON.stringify(key)}, NTG_PROVIDER: 'agy' };
if (mode === 'official') {
  const { ticket, env: officialEnv } = JSON.parse(readFileSync(officialPath, 'utf8'));
  await readOfficialResult(ticket, 'petal', { ...officialEnv, GOOGLE_AI_STUDIO_API_KEY: env.GOOGLE_AI_STUDIO_API_KEY }, cwd);
} else {
  const k = new LedgerKernel(JSON.parse(readFileSync(planPath, 'utf8')));
  const contract = k.delegate('ivy', { cwd });
  writeFileSync(join(cwd, 'probe-ivy.txt'), 'iris-ivy');
  const d = computeDeliveredTreeDigest(contract.bounded_scope, { cwd });
  const { candidate_record: candidate } = k.receiveCandidate({ changes_made: ['probe-ivy.txt'],
    verification_evidence: [{ criterion: 'displays iris', classification: 'OBSERVED', result: 'measured iris' }],
    unresolved_unknowns: [], scope_deviations: [], milestone_id: 'ivy', plan_version: 'v1', status: 'DONE',
    candidate_artifact_ref: d }, { cwd });
  k.save(ledgerPath);
  const opts = { cwd, env, agyPath, installedModels: JSON.parse(readFileSync(modelsPath, 'utf8')) };
  const runner = new TrackRunner({ cwd, ledger: k, runnerOptions: opts,
    invokeHalo: q => nativeSpecialist('strix-halo', q, opts), invokeZen: () => { throw new Error('no Zen'); } });
  await runner.verifyTrackSMCandidate({ track: 'S', milestoneId: 'ivy', candidate, contract, currentDiffDigest: d, requireHalo: true });
}
`);
  for (const mode of ['native', 'official']) await t.test(mode, () => {
    const proc = spawnSync(process.execPath, [probe, mode, h.cwd, planPath, c.deps.runnerOptions.agyPath,
      modelsPath, join(h.root, 'probe-ledger'), officialPath],
    { env: { PATH: process.env.PATH, HOME: join(h.root, 'probe-home') }, encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'], timeout: 60000 });
    assert.equal(proc.status, 1, `${mode} exit ${proc.status}: ${proc.stderr}`);
    assert.equal(proc.stdout, null, 'stdout must be suppressed');
    assert.match(proc.stderr, /LightweightLogError/, `${mode} uncaught diagnostic missing`);
    assert.match(proc.stderr, /BLOCKED/, `${mode} status diagnostic missing`);
    assert.ok(proc.stderr.includes('blockers'), `${mode} blockers not printed`);
    assertMasked(proc.stderr, `${mode} stderr`);
    assert.ok(proc.stderr.includes('<redacted>'), `${mode} masked blocker not printed`);
  });
});
