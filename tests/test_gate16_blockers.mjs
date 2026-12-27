import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, nativeZen, runCli } from '../scripts/ntg-vnext.mjs';
import { runNtgCommand } from '../scripts/ntg-command.mjs';
import { computeDeliveredTreeDigest, LedgerKernel } from '../src/core/ledger-kernel.mjs';
import { computeAcceptanceDigest, computeDiffDigest, LightweightLog } from '../src/core/lightweight-log.mjs';
import { decideReceiptOutcome } from '../src/core/receipt-decision.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';
import { legacyLedger } from './fixtures/legacy-ledger.mjs';

const { lossless: matrix } = JSON.parse(readFileSync(new URL('./fixtures/receipt-matrix.json', import.meta.url)));
const criteria = ['correct'];
const dummy = 'dummy-value+redaction/900';
const privateText = `${dummy} ${encodeURIComponent(dummy)} TOKEN=canary-only /home/example-private/probe`;
function observed(criterion) { return { criterion, classification: 'OBSERVED', result: 'verified' }; }
function go(q) {
  return { milestone_id: q.milestone_id, plan_version: q.plan_version, result_ref: q.result_ref,
    verdict: 'GO', verification_evidence: (q.contract?.acceptance_criteria ?? ['correct']).map(observed) };
}
function halo(q) {
  return { caller: 'steamroller', milestone_id: q.milestone_id ?? 'a', verdict: 'ACCEPT',
    candidate_id_or_run_id: q.candidate_id_or_run_id, reviewed_diff_digest: q.reviewed_diff_digest,
    acceptance_criteria_digest: q.acceptance_criteria_digest, plan_version: q.plan_version, evidence_basis: ['fresh'] };
}
function report(id) {
  return { changes_made: [`${id}.txt`], verification_evidence: [observed('correct')],
    unresolved_unknowns: [], scope_deviations: [] };
}
function wrap(base, fields, edge) {
  const inner = { ...base, ...fields };
  if (edge === 'outer') return inner;
  if (edge === 'mixed') return { ...base, packet: base,
    response: JSON.stringify({ ...base, packet: JSON.stringify(inner) }) };
  return { ...base, [edge.split('-')[0]]: edge.endsWith('-json') ? JSON.stringify(inner) : inner };
}
function workspace(t, track = 'M') {
  const root = mkdtempSync(join(tmpdir(), 'ntg-r16-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(join(cwd, '.ntg'), { recursive: true });
  const ledgerPath = join(cwd, '.ntg/L');
  const plan = { goal: 'Update files', track, plan_version: 'v1',
    milestones: (track === 'M' ? ['a', 'b'] : ['a']).map(id => ({ id, objective: 'Implement a function',
      bounded_scope: [`${id}.txt`], acceptance_criteria: criteria, dependencies: id === 'b' ? ['a'] : [], non_goals: [] })) };
  return { root, cwd, ledgerPath, plan, load: () => LedgerKernel.load(ledgerPath),
    lightweightLog: new LightweightLog(join(cwd, '.ntg/log')) };
}
function receive(h, k, id = 'a', bytes = null) {
  const contract = bytes === null ? k.delegate(id, h) : k.buildMilestoneHandoffPacket(id);
  writeFileSync(join(h.cwd, `${id}.txt`), bytes ?? `state-${id}`);
  const d = computeDeliveredTreeDigest(contract.bounded_scope, h);
  const { candidate_record: candidate } = k.receiveCandidate({ ...report(id), milestone_id: id,
    plan_version: k.plan_version, status: 'DONE', candidate_artifact_ref: d }, { cwd: h.cwd, direct: bytes !== null });
  const H = { ...halo({ milestone_id: id, plan_version: 'v1', candidate_id_or_run_id: d,
    reviewed_diff_digest: d, acceptance_criteria_digest: computeAcceptanceDigest(criteria) }),
    evidence_basis: candidate.verification_evidence };
  return { candidate, contract, H };
}
function provider(h, { edge = 'outer', zen = {}, child = {}, matching = false } = {}) {
  const env = { PATH: process.env.PATH, HOME: join(h.root, 'home'), TMPDIR: h.root, NTG_PROVIDER: 'agy',
    NTG_SUBAGENTS: '', NTG_NO_REPORT_PROMPT: '1', CALLS: join(h.root, 'calls'), LEDGER: h.ledgerPath };
  mkdirSync(env.HOME);
  writeFileSync(env.CALLS, '');
  const agyPath = join(h.root, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
${[observed, go, halo, wrap].join('\n')}
const { NTG_ACTIVE_ROLE: role, CALLS, LEDGER } = process.env;
const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
appendFileSync(CALLS, role + '\\n');
const { edge, zen, child, matching } = ${JSON.stringify({ edge, zen, child, matching })};
if (role === 'strix-halo' && 'result_ref' in q) throw Error('unexpected specialist authority');
if (matching && role === 'strix-halo') child.result_ref = JSON.parse(readFileSync(LEDGER)).evidence.a.candidates[0].result_ref;
const raw = role === 'zen' ? wrap(go(q), zen, edge) :
  q.milestone_id === 'b' ? halo(q) : wrap(halo(q), child, edge);
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(raw) }));`, { mode: 0o755 });
  const installedModels = ['Gemini 4 Neon Medium', 'Gemini 4 Neon High', 'Gemini 4 Hydrogen Medium',
    'Gemini 4 Carbon High', 'Claude Opus 5.5 Low', 'Claude Sonnet 5.5 High'].map(description =>
    ({ slug: description.toLowerCase().replace(/[ .]/g, '-'), description }));
  return { env, handleSignals: false, runnerOptions: { cwd: h.cwd, coverageCwd: h.cwd, agyPath, installedModels } };
}
async function cli(h, options) {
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
  async function submit(id, bytes = `state-${id}`, escalate = true) {
    await begin(id, escalate);
    writeFileSync(join(h.cwd, `${id}.txt`), bytes);
    const packet = join(h.cwd, '.ntg/p');
    writeFileSync(packet, JSON.stringify(report(id)));
    return run('submit', '--milestone', id, '--packet', packet);
  }
  return { begin, submit, run, env, calls: () => readFileSync(env.CALLS, 'utf8').split('\n').filter(Boolean) };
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
  return (ticket, answer) => {
    const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(row => JSON.parse(row));
    for (const row of rows) {
      row.created_at = new Date(ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    rows.at(-1).content = JSON.stringify(answer);
    put(join(brain, 'root/.system_generated/subagents/child.json'), JSON.stringify({
      conversationId: 'child', subagentDescriptor: { typeName: ticket.call.TypeName },
    }));
    hook('child', rows.map(row => JSON.stringify(row)).join('\n') + '\n', '--stop');
    return c.run('finish-halo', '--review-id', ticket.id, '--conversation-id', 'child');
  };
}

async function legacy(h, edge, child) {
  legacyLedger({ ...h.plan, milestones: h.plan.milestones.slice(0, 1) }).save(h.ledgerPath);
  const calls = [];
  const account = (total_tokens, response) => ({ ok: true, slug: 'gemini-3.8-flash-high',
    duration_ms: 80, usage: { input_tokens: total_tokens - 5, output_tokens: 5, total_tokens },
    response: JSON.stringify(response) });
  const deps = { ...provider(h), requireInitialPlanning: false,
    async invokeRole(role, packet, opts) {
      if (role === 'piledriver') return account(10, { recommendation: 'advisory' });
      assert.equal(role, 'bulldozer');
      await opts.invokeSpecialist('bobcat', { task: 'implement' });
      await opts.invokeSpecialist('strix-halo', { task: 'review', candidate_id_or_run_id: 'sha256:a',
        reviewed_diff_digest: computeDeliveredTreeDigest(['a.txt'], h), plan_version: 'v1',
        acceptance_criteria_digest: computeAcceptanceDigest(criteria), evidence_basis: report('a').verification_evidence },
      { caller: 'bulldozer' });
      return account(120, { ...report('a'), milestone_id: 'a', plan_version: 'v1', status: 'DONE',
        candidate_artifact_ref: 'sha256:a' });
    },
    invokeSpecialist(role, q, opts) {
      calls.push(role);
      if (role === 'bobcat') return { ...account(60, { status: 'READY' }), status: 'READY' };
      const inner = { ...halo(q), caller: opts.caller, evidence_basis: q.evidence_basis };
      return { ...account(35, wrap(inner, child, edge)), verdict: 'ACCEPT' };
    },
    invokeZen(q) {
      calls.push('zen');
      const { response, ...metadata } = account(240, {});
      return { ...metadata, ...go(q) };
    },
  };
  const forwarded = [];
  assert.equal(runNtgCommand(['resume', '--ledger', h.ledgerPath, '--piledriver', 'never'], {
    env: deps.env, spawnSync(_, [, ...args]) { forwarded.push(args); return { status: 0 }; },
  }), 0);
  assert.equal((await main(forwarded[0], deps)).code, 0);
  const result = await runCli(forwarded[1], { env: deps.env, deps, stdin: { isTTY: false },
    stdout: { write() {} }, stderr: { write() {} } });
  assert.deepEqual(calls.slice(0, 2), ['bobcat', 'strix-halo']);
  if (!result.code) assert.equal((await main(['status', '--ledger', h.ledgerPath], deps)).out.usage.a.total_tokens, 455);
  return { result, calls };
}
for (const route of matrix.halo) for (const edge of matrix.edges) {
  for (const shape of route === 'legacy' ? ['foreign', 'omitted'] : ['foreign', 'matching', 'omitted']) {
    test(`R16-1 ${route} ${edge} ${shape}`, async t => {
      const h = workspace(t, route === 'native-S' ? 'S' : 'M');
      const child = shape === 'foreign' ? { [edge === 'packet-json' ? 'resultRef' : 'result_ref']:
        route === 'legacy' ? 'foreign' : `ref-sha256-${'7'.repeat(64)}` } : {};
      let result, calls;
      if (route === 'legacy') ({ result, calls } = await legacy(h, edge, child));
      else {
        const c = await cli(h, { edge, child, matching: shape === 'matching' });
        result = await c.submit('a');
        if (route === 'native-M' && !result.code) result = await c.submit('b');
        calls = c.calls();
      }
      assert.equal(result.code, shape === 'foreign' ? 1 : 0, String(result.error));
      assert.equal(calls.filter(role => role === 'zen').length, shape === 'foreign' ? 0 : 1);
      const k = h.load();
      if (shape === 'foreign') {
        assert.match(String(result.error), /result_ref/);
        assert.deepEqual(k.completed_milestones, []);
        assert.equal(k._halo_review_history.length, 0);
      } else assert.ok(k.declareGlobalCompletion(h).completed);
    });
  }
}
for (const field of matrix.identities) {
  test(`R16-1 decision retains ${field} without host`, () => {
    const base = { verdict: 'ACCEPT' };
    const answer = wrap(base, { [field]: 'first' }, 'mixed');
    assert.equal(decideReceiptOutcome(answer).packet[field], 'first');
    answer.packet = { ...base, [field]: 'second' };
    assert.equal(decideReceiptOutcome(answer).outcome, 'mismatch');
    answer.packet[field] = null;
    assert.equal(decideReceiptOutcome(answer).outcome, 'mismatch');
  });
}

async function direct(t, bytes) {
  const h = workspace(t);
  const c = await cli(h);
  await c.begin('a');
  const controller = new SteamrollerController({ cwd: h.cwd, ledgerPath: h.ledgerPath, handleSignals: false });
  controller.openLedger({ handleSignals: false });
  t.after(() => controller.close());
  const first = receive(h, controller.ledger, 'a', bytes);
  controller.ledger.save(h.ledgerPath);
  const request = { ...first.H, track: 'M', milestoneId: 'a', result_ref: first.candidate.result_ref,
    acceptance_criteria: criteria };
  function dispatch(options = {}) {
    let release;
    const answer = new Promise(resolve => { release = resolve; });
    let dispatched = false;
    const pending = controller.requestHaloReview({ ...request, ...options, invokeHalo() {
      dispatched = true;
      return answer;
    } });
    assert.ok(dispatched);
    return { pending, release };
  }
  const interrupt = () => controller.endInterruptedInvocation({ classification: 'OBSERVED', detail: 'interrupted' });
  return { h, c, controller, first, dispatch, interrupt };
}
for (const route of matrix.closed) for (const reply of matrix.replies) {
  test(`R16-3 ${route} ${reply}`, async t => {
    const { h, c, controller, first, dispatch, interrupt } = await direct(t, 'state-a');
    const { pending, release } = dispatch();
    interrupt();
    controller.close();
    let finish;
    if (route === 'cli') {
      finish = official(h, c);
      const result = await c.submit('a', 'state-a-updated');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.out.status, 'HALO_REVIEW_NEEDED');
    } else {
      await c.begin('a');
      const k = h.load();
      receive(h, k, 'a', 'state-a-updated');
      k.save(h.ledgerPath);
    }
    if (route === 'reopen') controller.openLedger({ handleSignals: false });
    const before = readFileSync(h.ledgerPath, 'utf8');
    const next = h.load();
    assert.equal(next.direct_sessions.length, 2);
    assert.equal(next.evidence.a.candidates.length, 2);
    assert.notEqual(next.activeDirectInvocation().result_ref, first.candidate.result_ref);
    const ticket = next.directSession().halo_ticket;
    if (finish) assert.ok(ticket.id && !ticket.used);
    release(reply === 'BLOCKED' ? { ...first.H, status: reply } : { ...first.H, verdict: reply });
    const error = await pending.then(() => null, error => error);
    assert.equal(readFileSync(h.ledgerPath, 'utf8') === before, true, 'replacement ledger changed after close');
    assert.match(String(error), /stale|closed|ownership/i);
    if (reply === 'BLOCKED') assert.match(String(error), /BLOCKED/);
    if (finish) {
      const result = await finish(ticket, halo(ticket.request));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.out.status, 'HALO_ACCEPTED');
    }
  });
}
test('R16-3 owner token replaced during dispatch', async t => {
  const { h, first, dispatch } = await direct(t, 'state-a');
  const { pending, release } = dispatch();
  const before = readFileSync(h.ledgerPath, 'utf8');
  writeFileSync(`${h.ledgerPath}.lock`, `${process.pid}\ntoken:replacement\n`);
  release({ ...first.H, status: 'BLOCKED' });
  await assert.rejects(pending, /owner token/);
  assert.equal(readFileSync(h.ledgerPath, 'utf8') === before, true);
});
for (const shape of [...matrix.repeat, 'alien-both']) {
  test(`R16-4 ${shape}`, async t => {
    const { h, controller, first, dispatch, interrupt } = await direct(t, 'same');
    const alien = shape.startsWith('alien');
    const options = { ...(alien && shape !== 'alien-digest' ? { acceptance_criteria: ['alien'] } : {}),
      ...(alien && shape !== 'alien-criteria' ? { acceptance_criteria_digest: computeAcceptanceDigest(['alien']) } : {}) };
    const k = controller.ledger;
    let wait = shape === 'latest' ? null : dispatch(options);
    if (['latest', 'same', 'changed'].includes(shape)) {
      interrupt();
      controller.beginDirect('a', { escalate: true });
      const second = receive(h, k, 'a', shape === 'changed' ? 'changed' : 'same');
      assert.equal(second.candidate.result_ref === first.candidate.result_ref, shape !== 'changed');
      k.save(h.ledgerPath);
      assert.deepEqual(h.load().direct_sessions.map(s => s.status), ['SUBMITTED', 'SUBMITTED']);
      if (!wait) wait = dispatch({ result_ref: undefined });
    }
    wait.release({ ...first.H, status: 'BLOCKED' });
    await assert.rejects(wait.pending, /BLOCKED/);
    const saved = h.load();
    const charged = shape === 'active' || shape === 'latest';
    assert.equal(saved.directSession('a').status, charged ? 'ABANDONED' : 'SUBMITTED');
    assert.equal(Boolean(saved.directSession('a').failed_halo), charged);
    assert.equal(saved.current_milestone, charged ? null : 'a');
    if (!alien) {
      const failure = saved.evidence.a.failure_evidence.at(-1);
      assert.equal(failure.status, 'BLOCKED');
      assert.equal(failure.evidence.result_ref, first.candidate.result_ref);
      assert.equal(failure.evidence.child_failed, true);
    }
    if (shape === 'same' || shape === 'changed') {
      assert.equal(saved.activeDirectInvocation().status, 'SUBMITTED');
      interrupt();
      assert.equal(h.load().evidence.a.failure_evidence.at(-1).status, 'INVOCATION_FAILURE');
      assert.ok(!h.load().directSession('a').failed_halo);
    }
  });
}
for (const caller of matrix.caller) {
  test(`R16-5 official-S ${caller}`, async t => {
    const h = workspace(t, 'S');
    const c = await cli(h);
    const finish = official(h, c);
    assert.equal((await c.submit('a')).out.status, 'HALO_REVIEW_NEEDED');
    const ticket = h.load().directSession().halo_ticket;
    const answer = halo(ticket.request);
    if (caller === 'missing') delete answer.caller;
    else if (caller === 'BLOCKED') answer.status = caller;
    else answer.caller = caller;
    const result = await finish(ticket, answer);
    const k = h.load();
    const pass = caller === 'steamroller';
    assert.equal(result.code, pass ? 0 : 2, result.stderr);
    assert.deepEqual(c.calls(), pass ? ['zen'] : []);
    if (pass) assert.ok(k.declareGlobalCompletion(h).completed);
    else {
      const failed = caller === 'BLOCKED';
      assert.equal(result.out.status, failed ? 'BLOCKED' : 'NEEDS_INSPECTION');
      assert.equal(k.directSession('a').status, failed ? 'ABANDONED' : 'SUBMITTED');
      assert.equal(Boolean(k.directSession('a').failed_halo), failed);
      const failure = k.evidence.a.failure_evidence.at(-1);
      assert.equal(failure.status, failed ? 'BLOCKED' : 'INVALID_REVIEW');
      assert.equal(failure.evidence.conversation_id, 'child');
      assert.equal(failure.evidence.model, ticket.slug);
      if (!failed) assert.match(failure.evidence.error, /identity|caller/);
    }
    assert.equal((await c.run('finish-halo', '--review-id', ticket.id, '--conversation-id', 'child')).code, 1);
  });
}
for (const route of matrix.final) for (const edge of matrix.edges) for (const shape of matrix.names) {
  test(`R16-6 ${route} ${edge} ${shape}`, async t => {
    const h = workspace(t);
    const zen = { ...(shape === 'empty' || shape === 'multiple' ? { '': 'alien' } : {}),
      ...(shape === 'multiple' || shape === 'invented' ? { invented_field: true } : {}) };
    const pass = shape === 'clean';
    let diagnostic;
    if (route === 'kernel-final') {
      const k = new LedgerKernel(h.plan);
      for (const id of ['a', 'b']) {
        k.recordHaloReview(receive(h, k, id).H);
        k.acceptMilestone(h);
      }
      const q = k.finalGateRequest(h.cwd);
      try { k.recordFinalGate(wrap(go(q), zen, edge), h.cwd); } catch (error) { diagnostic = String(error); }
      k.save(h.ledgerPath);
    } else {
      const c = await cli(h, { edge, zen });
      assert.equal((await c.submit('a', 'state-a', false)).code, 0);
      const result = await c.submit('b', 'state-b', false);
      assert.deepEqual(c.calls(), ['zen']);
      assert.equal(result.code, pass ? 0 : 1, result.stderr);
      diagnostic = result.error && String(result.error);
    }
    const saved = h.load();
    if (pass) assert.ok(saved.declareGlobalCompletion(h).completed);
    else {
      assert.match(diagnostic ?? '', /Unknown final gate field/);
      for (const key of Object.keys(zen)) assert.ok(diagnostic.includes(`'${key}'`));
      assert.equal(saved.final_gate, null);
      assert.deepEqual(saved.completed_milestones, []);
      assert.deepEqual(saved._verification_history, []);
    }
  });
}
for (const route of matrix.privacy) for (const edge of ['outer', 'response-json']) {
  test(`R16-7 ${route} ${edge}`, async t => {
    const h = workspace(t, 'S');
    const child = { status: 'BLOCKED', blockers: [privateText] };
    const c = await cli(h, { edge, child });
    c.env.GOOGLE_AI_STUDIO_API_KEY = dummy;
    const finish = route === 'official-S' && official(h, c);
    let result = await c.submit('a');
    if (finish) {
      assert.equal(result.out.status, 'HALO_REVIEW_NEEDED');
      const ticket = h.load().directSession().halo_ticket;
      result = await finish(ticket, wrap(halo(ticket.request), child, edge));
    }
    assert.equal(result.code, 2);
    assert.equal(result.out.status, 'BLOCKED');
    assert.ok(result.out.blockers[0].includes('redacted'));
    const disk = readFileSync(h.ledgerPath, 'utf8');
    for (const [name, value] of Object.entries({ disk, stdout: result.stdout, stderr: result.stderr,
      result: JSON.stringify(result.out) })) {
      for (const secret of [dummy, encodeURIComponent(dummy), 'canary-only', 'example-private']) {
        assert.ok(!value.includes(secret), `unredacted ${name}`);
      }
    }
    const failure = h.load().evidence.a.failure_evidence.at(-1);
    assert.equal(failure.status, 'BLOCKED');
    assert.deepEqual(failure.evidence.blockers, result.out.blockers);
    assert.ok(!c.calls().includes('zen'));
  });
}

for (const edge of matrix.edges) {
  test(`R16-2 log-L ${edge} run_id`, t => {
    const h = workspace(t);
    const entry = { run_id: 'a', plan_version: 'v1', candidate_id_or_run_id: 'a',
      reviewed_diff_digest: 'diff', acceptance_criteria_digest: computeAcceptanceDigest(criteria), evidence_basis: ['fresh'] };
    const record = run_id => h.lightweightLog.recordRun({ ...entry, halo_review: wrap(halo(entry), { run_id }, edge) });
    assert.throws(() => record('other'), /run_id/);
    assert.equal(record('a').status, 'COMPLETED');
    assert.equal(h.lightweightLog.readAll().length, 1);
  });
  for (const field of ['candidate_id_or_run_id', 'run_id', 'reviewed_diff_digest', 'acceptance_criteria_digest']) {
    test(`R16-2 integrated ${edge} ${field}`, t => {
      const h = workspace(t);
      const k = new LedgerKernel(h.plan);
      for (const id of ['a', 'b']) {
        k.recordHaloReview(receive(h, k, id).H);
        k.acceptMilestone(h);
      }
      const q = k.finalGateRequest(h.cwd);
      const expected = { candidate_id_or_run_id: q.result_ref, run_id: q.milestone_id,
        reviewed_diff_digest: q.delivered_tree_digest,
        acceptance_criteria_digest: computeAcceptanceDigest(q.contract.acceptance_criteria) };
      const record = value => k.recordFinalGate(wrap(go(q), { [field]: value }, edge), h.cwd);
      assert.throws(() => record('other'), new RegExp(field));
      assert.equal(k._verification_history.length, 0);
      assert.equal(record(expected[field])[field], expected[field]);
      k.save(h.ledgerPath);
      assert.ok(h.load().declareGlobalCompletion(h).completed);
    });
  }
}
for (const route of matrix.zen) for (const edge of matrix.edges) {
  for (const field of [...matrix.identities, 'matching', 'omitted']) {
    test(`R16-2 ${route} ${edge} ${field}`, async t => {
      const h = workspace(t, 'S');
      const light = route.endsWith('-L');
      const pass = field === 'matching' || field === 'omitted';
      const k = light ? null : new LedgerKernel(h.plan);
      const delivery = k && receive(h, k);
      if (light) writeFileSync(join(h.cwd, 'a.txt'), 'state-a');
      const diff = light ? computeDiffDigest(['a.txt'], h) : delivery.H.reviewed_diff_digest;
      const zen = field === 'matching' ? { candidate_id_or_run_id: light ? 'a' : diff, run_id: 'a',
        reviewed_diff_digest: diff, acceptance_criteria_digest: computeAcceptanceDigest(criteria),
        delivered_tree_digest: computeDeliveredTreeDigest(['a.txt'], h) }
        : pass ? {} : { [field]: field === 'run_id' || field === 'candidate_id_or_run_id' ? 'other' : 'foreign' };
      const deps = route === 'native-L' && provider(h, { edge, zen });
      let calls = 0;
      function invokeZen(q) {
        calls++;
        if (light) assert.equal(q.run_id, 'a');
        return deps ? nativeZen(q, { ...deps.runnerOptions, env: deps.env }) : wrap(go(q), zen, edge);
      }
      const runner = new TrackRunner({ cwd: h.cwd, ledgerPath: h.ledgerPath, ledger: k,
        lightweightLog: h.lightweightLog, invokeHalo: halo, invokeZen });
      async function admit() {
        if (light) return runner.runTrackL({ runId: 'a', planVersion: 'v1', task: 'Implement a function',
          boundedScope: ['a.txt'], acceptanceCriteria: criteria, workerResult: { ...report('a'), status: 'READY' },
          piledriverMode: 'never', highRiskEscalation: true });
        const { candidate, contract, H } = delivery;
        if (route === 'kernel-S') return k.recordZenGo(invokeZen(candidate));
        return runner.verifyTrackSMCandidate({ track: 'S', milestoneId: 'a', candidate, contract,
          haloReview: H, currentDiffDigest: diff });
      }
      if (pass) {
        const result = await admit();
        if (route === 'supplied-S') k.recordZenGo(result.zen_verdict);
      } else await assert.rejects(admit, new RegExp(field));
      assert.equal(calls, 1);
      if (k) k.save(h.ledgerPath);
      const saved = h.load();
      assert.deepEqual(saved.completed_milestones, pass ? ['a'] : []);
      if (pass) {
        assert.ok(saved.declareGlobalCompletion(h).completed);
        if (field === 'matching') for (const [key, value] of Object.entries(zen)) {
          assert.equal(saved.verification.a.details[key], value);
        }
      } else assert.equal(saved._verification_history.length, 0);
      if (light) assert.equal(h.lightweightLog.readAll().some(r => r.assurance_badge === 'ZEN_DURABLE'), pass);
    });
  }
}
