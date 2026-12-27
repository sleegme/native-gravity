import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, runCli } from '../scripts/ntg-vnext.mjs';
import { computeDeliveredTreeDigest, LedgerKernel } from '../src/core/ledger-kernel.mjs';
import { computeAcceptanceDigest, computeDiffDigest, LightweightLog } from '../src/core/lightweight-log.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const { supplied: matrix } = JSON.parse(readFileSync(new URL('./fixtures/receipt-matrix.json', import.meta.url)));
const criteria = ['correct'];
function observed(criterion) { return { classification: 'OBSERVED', criterion, result: 'verified' }; }
function go(q) {
  return { milestone_id: q.milestone_id, plan_version: q.plan_version, result_ref: q.result_ref,
    verdict: 'GO', verification_evidence: q.contract.acceptance_criteria.map(observed) };
}
function report(id) {
  return { changes_made: [`${id}.txt`], verification_evidence: [observed('correct')],
    unresolved_unknowns: [], scope_deviations: [] };
}
function workspace(t, track = 'M') {
  const root = mkdtempSync(join(tmpdir(), 'ntg-r15-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(join(cwd, '.ntg'), { recursive: true });
  const ledgerPath = join(cwd, '.ntg/L');
  const plan = { goal: 'Update files', track, plan_version: 'v1',
    milestones: (track === 'M' ? ['a', 'b'] : ['a']).map(id => ({ id, objective: 'Implement a function',
      bounded_scope: [`${id}.txt`], acceptance_criteria: criteria, dependencies: id === 'b' ? ['a'] : [], non_goals: [] })) };
  return { root, cwd, ledgerPath, plan, handleSignals: false, load: () => LedgerKernel.load(ledgerPath),
    lightweightLog: new LightweightLog(join(cwd, '.ntg/log')) };
}
function receive(h, ledger, id = 'a', { direct = false, tree = true, bytes = 'delivered' } = {}) {
  const contract = direct ? ledger.buildMilestoneHandoffPacket(id) : ledger.delegate(id, { cwd: h.cwd });
  writeFileSync(join(h.cwd, `${id}.txt`), bytes);
  const digest = computeDeliveredTreeDigest(contract.bounded_scope, h);
  const ref = tree ? digest : 'real-candidate';
  const { candidate_record: candidate } = ledger.receiveCandidate({ ...report(id), plan_version: 'v1',
    milestone_id: id, status: 'DONE', candidate_artifact_ref: ref }, { direct, cwd: tree ? h.cwd : undefined });
  const H = { caller: 'steamroller', milestone_id: id, verdict: 'ACCEPT', candidate_id_or_run_id: ref,
    reviewed_diff_digest: digest, acceptance_criteria_digest: computeAcceptanceDigest(criteria),
    plan_version: 'v1', evidence_basis: candidate.verification_evidence };
  return { H, contract, candidate };
}
function light(h) {
  writeFileSync(join(h.cwd, 'a.txt'), 'delivered');
  const H = { caller: 'steamroller', milestone_id: 'a', verdict: 'ACCEPT', candidate_id_or_run_id: 'a',
    reviewed_diff_digest: computeDiffDigest(['a.txt'], h), acceptance_criteria_digest: computeAcceptanceDigest(criteria),
    plan_version: 'v1', evidence_basis: ['checked'] };
  const worker = { status: 'READY', changes_made: ['a.txt'], verification_evidence: ['checked'] };
  return { H, entry: { run_id: 'a', caller: H.caller, reviewed_diff_digest: H.reviewed_diff_digest,
    acceptance_criteria_digest: H.acceptance_criteria_digest, worker_result: worker, evidence_basis: ['checked'] } };
}
function withEvidence(H, shape) {
  const inner = { ...H, evidence_basis: shape.endsWith('alien') ? [observed('not correct')] : structuredClone(H.evidence_basis) };
  return shape === 'alien' ? inner : { ...H, [shape.split('-')[0]]: inner };
}

function finalAnswer(q, shape, edge, files) {
  const G = go(q);
  const fields = {
    swapped: { accepted_results: { ...q.accepted_results, a: q.accepted_results.b } },
    'alien-files': { accepted_files: { 'a.txt': 'alien' } },
    unknown: { invented_field: true },
    equal: { accepted_results: { ...q.accepted_results }, ...(files ? { accepted_files: { ...files } } : {}) },
    absent: {},
  };
  const inner = { ...G, ...fields[shape] };
  return edge === 'outer' ? inner : { ...G, [edge]: inner };
}
function childAnswer(q, shape) {
  const H = { caller: 'steamroller', verdict: 'ACCEPT', candidate_id_or_run_id: q.candidate_id_or_run_id,
    reviewed_diff_digest: q.reviewed_diff_digest, acceptance_criteria_digest: q.acceptance_criteria_digest,
    plan_version: q.plan_version, evidence_basis: ['checked files'] };
  if (shape === 'BLOCKED') return { ...H, status: 'BLOCKED' };
  if (shape !== 'depth68') return H;
  let nested = H;
  for (let i = 0; i < 68; i++) nested = { response: nested };
  return { ...H, response: nested };
}
async function cli(h, shape, edge) {
  const env = { PATH: process.env.PATH, HOME: join(h.root, 'home'), TMPDIR: h.root,
    NTG_SUBAGENTS: '', NTG_PROVIDER: 'agy', NTG_NO_REPORT_PROMPT: '1',
    SHAPE: shape, EDGE: edge, CALLS: join(h.root, 'calls') };
  mkdirSync(env.HOME);
  writeFileSync(env.CALLS, '');
  const agyPath = join(h.root, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
${[observed, go, finalAnswer, childAnswer].join('\n')}
const { NTG_ACTIVE_ROLE: role, SHAPE, EDGE, CALLS } = process.env;
const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
appendFileSync(CALLS, role + '\\n');
const raw = role === 'zen' ? finalAnswer(q, SHAPE, EDGE) : childAnswer(q, SHAPE);
console.log(JSON.stringify({status:'SUCCESS',response:JSON.stringify(raw)}));`, { mode: 0o755 });
  const installedModels = ['Gemini 4 Neon Medium', 'Gemini 4 Neon High', 'Gemini 4 Hydrogen Medium',
    'Gemini 4 Carbon High', 'Claude Opus 5.5 Low', 'Claude Sonnet 5.5 High'].map(description =>
    ({ slug: description.toLowerCase().replace(/[ .]/g, '-'), description }));
  const deps = { handleSignals: false, env, runnerOptions: { cwd: h.cwd, coverageCwd: h.cwd, agyPath, installedModels } };
  const args = (cmd, ...rest) => [cmd, '--ledger', h.ledgerPath, ...rest];
  const plan = join(h.cwd, 'plan.json');
  writeFileSync(plan, JSON.stringify(h.plan));
  assert.equal((await main(args('init', '--plan', plan), deps)).code, 0);
  const run = (...argv) => runCli(args(...argv), { deps, env, stdin: { isTTY: false },
    stderr: { write() {} }, stdout: { write() {} } });
  const begin = async id => assert.equal((await run('begin', '--milestone', id, '--escalate')).code, 0);
  const submit = async id => {
    await begin(id);
    writeFileSync(join(h.cwd, `${id}.txt`), `state-${id}`);
    const packet = join(h.cwd, '.ntg/submission.json');
    writeFileSync(packet, JSON.stringify(report(id)));
    return run('submit', '--milestone', id, '--packet', packet);
  };
  return { begin, submit, run, env, calls: () => readFileSync(env.CALLS, 'utf8').trim().split('\n') };
}
for (const route of matrix.final.routes) for (const edge of matrix.final.orientations) {
  for (const [shape, expected] of Object.entries(matrix.final.shapes)) {
    test(`R15-2 ${route} ${edge} ${shape}`, async t => {
      const h = workspace(t);
      if (route === 'kernel-final') {
        const k = new LedgerKernel(h.plan);
        for (const id of ['a', 'b']) {
          k.recordHaloReview(receive(h, k, id).H);
          k.acceptMilestone(h);
        }
        const q = k.finalGateRequest(h.cwd);
        assert.notEqual(q.accepted_results.a, q.accepted_results.b);
        const record = () => k.recordFinalGate(finalAnswer(q, shape, edge, k.accepted_files), h.cwd);
        if (expected === 'pass') assert.equal(record().verdict, 'GO');
        else assert.throws(record, /accepted_results|accepted_files|invented_field/);
        k.save(h.ledgerPath);
      } else {
        const c = await cli(h, shape, edge);
        assert.equal((await c.submit('a')).code, 0);
        const result = await c.submit('b');
        assert.deepEqual(c.calls(), ['strix-halo', 'strix-halo', 'zen']);
        assert.equal(result.code === 0, expected === 'pass', String(result.error));
        if (expected !== 'pass') assert.match(String(result.error), /accepted_results|accepted_files|invented_field/);
      }
      const saved = h.load();
      if (expected === 'pass') assert.ok(saved.declareGlobalCompletion(h).completed);
      else {
        assert.equal(saved.final_gate, null);
        assert.deepEqual(saved.completed_milestones, []);
        assert.deepEqual(saved._verification_history, []);
      }
    });
  }
}
async function direct(h, c, bytes) {
  await c.begin('a');
  const ledger = h.load();
  const { H, candidate } = receive(h, ledger, 'a', { direct: true, bytes });
  ledger.save(h.ledgerPath);
  return { H, candidate, ledger };
}
function request(h, ledger, H, answer) {
  return new SteamrollerController({ ledger, ledgerPath: h.ledgerPath, cwd: h.cwd, handleSignals: false }).requestHaloReview({ ...H, track: 'M',
    milestoneId: 'a', acceptance_criteria: criteria, invokeHalo: () => answer });
}
for (const shape of matrix.previous) {
  test(`R15-5 previous ${shape}`, async t => {
    const h = workspace(t);
    const c = await cli(h, shape);
    const first = await direct(h, c, 'state-a');
    const { H } = first;
    assert.equal((await request(h, first.ledger, H, { ...H, verdict: 'REVISE' })).verdict, 'REVISE');
    const next = await direct(h, c, 'state-a-updated');
    assert.notEqual(first.candidate.result_ref, next.candidate.result_ref);
    if (shape === 'unrelated-release') next.ledger.releaseFailedHalo('a', { resultRef: 'unrelated' });
    else {
      const reply = shape === 'BLOCKED' ? { ...H, status: shape } : { ...H, verdict: shape };
      await assert.rejects(request(h, next.ledger, H, reply), shape === 'BLOCKED' ? /BLOCKED/ : /candidate|binding/);
    }
    next.ledger.save(h.ledgerPath);
    const saved = h.load();
    assert.equal(saved.directSession('a').status, 'SUBMITTED');
    assert.ok(!saved.directSession('a').failed_halo);
    assert.equal(saved.current_milestone, 'a');
    assert.equal(saved.activeDirectInvocation('a').result_ref, next.candidate.result_ref);
    if (shape === 'BLOCKED') {
      const failures = saved.evidence.a.failure_evidence;
      assert.deepEqual(failures.map(f => f.status), ['REVISE', 'BLOCKED']);
      assert.equal(failures.at(-1).evidence.result_ref, first.candidate.result_ref);
    }
  });
}
function official(h, c) {
  delete c.env.NTG_SUBAGENTS;
  const brain = join(c.env.HOME, '.gemini/antigravity-cli/brain');
  function put(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function hook(id, contents, ...args) {
    const transcriptPath = join(brain, id, '.system_generated/logs/transcript_full.jsonl');
    put(transcriptPath, contents);
    const result = spawnSync('python3', [
      fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url)), ...args,
    ], { env: c.env, encoding: 'utf8', input: JSON.stringify({ cwd: h.cwd, transcriptPath, conversationId: id,
      rootConversationId: 'root', fullyIdle: true, terminationReason: 'NO_TOOL_CALL',
      toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }) });
    assert.equal(result.status, 0, result.stderr);
  }
  hook('root', '{}\n');
  return ticket => {
    const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(row => JSON.parse(row));
    for (const row of rows) {
      row.created_at = new Date(ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    rows.at(-1).content = JSON.stringify(childAnswer(ticket.request, c.env.SHAPE));
    put(join(brain, 'root/.system_generated/subagents/child.json'), JSON.stringify({
      conversationId: 'child', subagentDescriptor: { typeName: ticket.call.TypeName },
    }));
    hook('child', rows.map(row => JSON.stringify(row)).join('\n') + '\n', '--stop');
    return c.run('finish-halo', '--review-id', ticket.id, '--conversation-id', 'child');
  };
}
for (const route of matrix.inspection.routes) for (const shape of matrix.inspection.shapes) {
  test(`R15-6 ${route} ${shape}`, async t => {
    const h = workspace(t, route.endsWith('-S') ? 'S' : 'M');
    const c = await cli(h, shape);
    const failed = shape === 'BLOCKED';
    if (route === 'controller') {
      const { ledger, H } = await direct(h, c, 'state-a');
      await assert.rejects(request(h, ledger, H, childAnswer(H, shape)), failed ? /BLOCKED/ : /excessive nested/);
    } else {
      const finish = route === 'official-S' && official(h, c);
      let result = await c.submit('a');
      if (finish) {
        assert.equal(result.out?.status, 'HALO_REVIEW_NEEDED', String(result.error));
        result = await finish(h.load().directSession().halo_ticket);
      }
      assert.equal(result.code, 2, String(result.error));
      assert.equal(c.calls().includes('strix-halo'), !finish);
      assert.ok(!c.calls().includes('zen'));
    }
    const k = h.load();
    const failure = k.evidence.a.failure_evidence.at(-1);
    assert.equal(failure.status, failed ? 'BLOCKED' : 'NEEDS_INSPECTION');
    if (!failed) assert.match(failure.evidence.error, /excessive nested/);
    assert.equal(k.directSession('a').status, failed ? 'ABANDONED' : 'SUBMITTED');
    assert.equal(Boolean(k.directSession('a').failed_halo), failed);
    assert.equal(k._halo_review_history.length, 0);
  });
}
const echo = response => ({ ok: true, verdict: 'ACCEPT', response });
for (const [shape, expected] of Object.entries(matrix.caller)) {
  test(`R15-4 log-L ${shape}`, t => {
    const h = workspace(t);
    const { entry, H } = light(h);
    if (['bobcat-both', 'bobcat-entry'].includes(shape)) entry.caller = 'bobcat';
    if (['bobcat-both', 'bobcat-receipt'].includes(shape)) H.caller = 'bobcat';
    const record = () => h.lightweightLog.recordRun({ ...entry, halo_review: H });
    if (expected === 'pass') assert.equal(record().caller, 'steamroller');
    else assert.throws(record, shape === 'bobcat-both' ? /Invalid Strix Halo caller 'bobcat'/ : /caller/);
    assert.equal(h.lightweightLog.readAll().length, expected === 'pass' ? 1 : 0);
  });
}
for (const [route, shapes] of Object.entries(matrix.echo)) for (const [shape, expected] of Object.entries(shapes)) {
  test(`R15-3 ${route} ${shape}`, t => {
    const h = workspace(t);
    if (route === 'kernel-H') {
      const k = new LedgerKernel(h.plan);
      const { H, candidate } = receive(h, k, 'a', { tree: !shape.startsWith('no-tree') });
      if (shape.startsWith('no-tree')) assert.ok(!candidate.delivered_tree_digest);
      if (shape.endsWith('wrong-id')) H.candidate_id_or_run_id = 'another-candidate';
      if (shape.startsWith('missing')) delete H.milestone_id;
      if (shape.endsWith('wrong-criteria')) H.acceptance_criteria_digest = 'different';
      const admit = () => k.recordHaloReview(echo(H));
      if (expected === 'pass') assert.equal(admit().verdict, 'ACCEPT');
      else assert.throws(admit, /Halo|milestone_id/);
      assert.equal(k._halo_review_history.length, expected === 'pass' ? 1 : 0);
      return;
    }
    const { entry, H } = light(h);
    if (shape !== 'bound') delete entry.evidence_basis;
    if (shape === 'null-digests') {
      delete entry.worker_result;
      entry.reviewed_diff_digest = entry.acceptance_criteria_digest = null;
      H.reviewed_diff_digest = 'unrelated';
      H.acceptance_criteria_digest = 'other';
    }
    if (shape === 'other-observer') H.evidence_basis = ['somebody else'];
    if (shape === 'legacy') {
      delete entry.worker_result;
      delete H.milestone_id;
    }
    const record = () => h.lightweightLog.recordRun({ ...entry, halo_review: shape === 'legacy' ? H : echo(H) });
    if (expected === 'pass') assert.equal(record().status, 'COMPLETED');
    else assert.throws(record, /digest|evidence/);
    assert.equal(h.lightweightLog.readAll().length, expected === 'pass' ? 1 : 0);
  });
}
for (const route of matrix.evidence.routes) for (const [shape, expected] of Object.entries(matrix.evidence.shapes)) {
  test(`R15-1 ${route} ${shape}`, async t => {
    const h = workspace(t, route.endsWith('-S') ? 'S' : 'M');
    const ledger = new LedgerKernel(h.plan);
    let calls = 0;
    const runner = new TrackRunner({ ...h, ledger, invokeZen(q) { calls++; return go(q); } });
    async function admit() {
      if (route.endsWith('-L')) {
        const { H, entry } = light(h);
        const haloReview = withEvidence(H, shape);
        if (route === 'log-L') return h.lightweightLog.recordRun({ ...entry, halo_review: haloReview });
        return runner.runTrackL({ runId: 'a', planVersion: 'v1', task: 'Implement a function', boundedScope: ['a.txt'],
          acceptanceCriteria: criteria, workerResult: entry.worker_result, piledriverMode: 'never', haloReview });
      }
      const { H, candidate, contract } = receive(h, ledger);
      const haloReview = withEvidence(H, shape);
      if (route === 'kernel-H') return ledger.recordHaloReview(haloReview);
      if (route === 'accept-M') ledger.halo_reviews.a = haloReview;
      else await runner.verifyTrackSMCandidate({ track: h.plan.track, milestoneId: 'a', candidate,
        contract, haloReview, currentDiffDigest: H.reviewed_diff_digest });
      if (ledger.integrated) ledger.acceptMilestone(h);
    }
    if (expected === 'pass') await admit();
    else {
      await assert.rejects(admit, /evidence_basis|fresh Halo/);
      assert.equal(ledger._halo_review_history.length, 0);
      assert.deepEqual(ledger.accepted_results, {});
    }
    assert.equal(calls, route === 'supplied-S' && expected === 'pass' ? 1 : 0);
    if (route.endsWith('-L')) assert.equal(h.lightweightLog.readAll().some(r => r.status === 'COMPLETED'), expected === 'pass');
  });
}
