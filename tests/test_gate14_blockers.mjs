import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runNtgCommand } from '../scripts/ntg-command.mjs';
import { main, nativeZen, runCli } from '../scripts/ntg-vnext.mjs';
import { computeDeliveredTreeDigest, LedgerKernel } from '../src/core/ledger-kernel.mjs';
import { computeAcceptanceDigest, computeDiffDigest, LightweightLog } from '../src/core/lightweight-log.mjs';
import { decideReceiptOutcome } from '../src/core/receipt-decision.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const matrix = JSON.parse(readFileSync(new URL('./fixtures/receipt-matrix.json', import.meta.url)));
const criteria = ['correct'];
function observed(criterion) {
  return { classification: 'OBSERVED', criterion, result: 'verified' };
}
function report(id) {
  return { changes_made: [`${id}.txt`], verification_evidence: [observed('correct')],
    unresolved_unknowns: [], scope_deviations: [] };
}
function halo(q) {
  return { caller: 'steamroller', milestone_id: q.milestone_id ?? 'a', verdict: 'ACCEPT',
    candidate_id_or_run_id: q.candidate_id_or_run_id, reviewed_diff_digest: q.reviewed_diff_digest,
    acceptance_criteria_digest: q.acceptance_criteria_digest, plan_version: q.plan_version,
    evidence_basis: ['checked files'] };
}
function zen(q) {
  return { milestone_id: q.milestone_id, plan_version: q.plan_version, result_ref: q.result_ref,
    verdict: 'GO', verification_evidence: (q.contract?.acceptance_criteria ?? ['correct']).map(observed) };
}
function shape(name, p) {
  const negative = verdict => ({ ...p, verdict, ...(verdict === 'NO-GO'
    ? { repair_needs: 'fix a', repair_milestones: ['a'] } : {}) });
  const nested = (outer, inner, depth, encoding) => {
    const value = Number(depth) === 2 ? { response: inner } : inner;
    return { ...outer, response: encoding === 'string' ? JSON.stringify(value) : value };
  };
  if (name.includes(':')) {
    const [side, verdict, encoding, depth] = name.split(':');
    return side === 'outer' ? nested(negative(verdict), p, depth, encoding)
      : nested(p, negative(verdict), depth, encoding);
  }
  if (name.startsWith('inner-') && name !== 'inner-binding') {
    const [, status, depth] = name.split('-');
    return nested(p, { status }, depth);
  }
  if (name.startsWith('ok-false-') && !['ok-false-wrapper', 'ok-false-empty'].includes(name)) {
    return { ...negative(name.slice(9)), ok: false };
  }
  const wrong = { 'wrong-milestone': 'milestone_id', 'wrong-caller': 'caller',
    'wrong-candidate': 'candidate_id_or_run_id', 'wrong-diff': 'reviewed_diff_digest',
    'wrong-criteria': 'acceptance_criteria_digest', 'wrong-version': 'plan_version',
    'wrong-result': 'result_ref', 'wrong-tree': 'delivered_tree_digest' };
  const field = wrong[name.replace(/-nested$/, '')];
  if (field) return { ...p, [field]: field === 'caller' ? 'bobcat' : 'b',
    ...(name.endsWith('-nested') ? { response: p } : {}) };
  switch (name) {
    case 'clean': return p;
    case 'transport-string': return { status: 'SUCCESS', response: JSON.stringify(p) };
    case 'transport-object': return { status: 'SUCCESS', response: p };
    case 'adapter': return { ok: true, response: p };
    case 'wrapper-1': return { response: p };
    case 'wrapper-2': return { response: { response: p } };
    case 'double-transport': return { status: 'SUCCESS', response: { status: 'SUCCESS', response: p } };
    case 'agree': return { ...p, response: { response: p } };
    case 'outer-blocked': return { ...p, status: 'BLOCKED' };
    case 'outer-blocked-packet': return { ...p, status: 'BLOCKED', packet: p };
    case 'packet-blocked': return { ...p, packet: { ...p, status: 'BLOCKED' } };
    case 'packet-only': return { packet: p };
    case 'both-keys': return { ...p, response: p, packet: { response: { status: 'BLOCKED' } } };
    case 'ok-false': return { ...p, ok: false };
    case 'ok-false-empty': return { ok: false, error: 'transport failed' };
    case 'ok-false-wrapper': return { ok: false, response: p };
    case 'stale-wrapper': return { ok: true, is_stale: true, response: p };
    case 'stale-positive': return { ...p, is_stale: true };
    case 'stale-inner': return { ...p, response: { ...p, is_stale: true } };
    case 'failed-both-flags': return { ...p, status: 'NEEDS_INSPECTION', ok: false, is_stale: true, response: p };
    case 'inner-binding': return { ...p, response: { response: { ...p, plan_version: 'v2' } } };
    case 'response-array': return { ...p, response: [p] };
    case 'response-text': return { ...p, response: 'not JSON' };
    case 'response-null': return { ...p, response: null };
    case 'status-done': return { ...p, status: 'done' };
    case 'status-done-ready': return { ...p, status: 'DONE', response: { ...p, status: 'READY' } };
    case 'wrong-role': return { ...p, verdict: p.verdict === 'GO' ? 'ACCEPT' : 'GO' };
    case 'stale-REVISE-nested': return { ...negative('REVISE'), is_stale: true, response: JSON.stringify(p) };
    default:
      if (name.startsWith('stale-')) return { ...negative(name.slice(6)), is_stale: true };
      if (name.startsWith('packet-')) return { ...p, packet: negative(name.slice(7)) };
      if (name.startsWith('outer-')) return { ...negative(name.slice(6, -7)), packet: p };
      throw new Error(`Unknown test shape ${name}`);
  }
}

// The provider runs out of process. It sees the real final prompt, not the
// expected result table or a test-side copy of the ledger.
const fake = `#!/usr/bin/env node
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs';
${[observed, report, halo, zen, shape].join('\n')}
const { NTG_ACTIVE_ROLE: role, CASE_ROLE, CASE_SHAPE, CALLS } = process.env;
const q = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
appendFileSync(CALLS, role + '\\n');
let packet;
if (role === 'bobcat') {
  const file = q.bounded_scope[0];
  writeFileSync(file, 'state ' + readFileSync(CALLS, 'utf8').split('\\n').length);
  packet = { status: 'DONE', milestone_id: q.milestone_id, plan_version: q.plan_version, ...report(q.milestone_id) };
} else if (role === 'strix-halo') {
  packet = halo(q);
  if (CASE_ROLE === 'halo') packet = shape(CASE_SHAPE, packet);
  if (!CASE_SHAPE.startsWith('wrong-milestone')) delete packet.milestone_id;
} else if (role === 'zen') packet = shape(CASE_ROLE === 'zen' ? CASE_SHAPE : 'clean', zen(q));
else throw new Error('unexpected role ' + role);
console.log(JSON.stringify({status:'SUCCESS',response:JSON.stringify(packet)}));`;

function workspace(t, track, role, name, overlap = false) {
  const root = mkdtempSync(join(tmpdir(), 'ntg-r14-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  const file = path => join(cwd, path);
  const ledgerPath = file('.ntg/L');
  mkdirSync(file('.ntg'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: root,
    NTG_SUBAGENTS: '', NTG_PROVIDER: 'agy', NTG_NO_REPORT_PROMPT: '1',
    CASE_ROLE: role, CASE_SHAPE: name, CALLS: join(root, 'calls') };
  mkdirSync(env.HOME);
  writeFileSync(env.CALLS, '');
  const agyPath = join(root, 'agy.mjs');
  writeFileSync(agyPath, fake, { mode: 0o755 });
  const installedModels = ['Gemini 4 Neon Medium', 'Gemini 4 Neon High', 'Gemini 4 Hydrogen Medium',
    'Gemini 4 Carbon High', 'Claude Opus 5.5 Low', 'Claude Sonnet 5.5 High'].map(description =>
    ({ slug: description.toLowerCase().replace(/[ .]/g, '-'), description }));
  const deps = { handleSignals: false, env, runnerOptions: { cwd, coverageCwd: cwd, agyPath, installedModels } };
  const plan = { goal: 'Update files', track, plan_version: 'v1',
    milestones: (track === 'M' ? ['a', 'b'] : ['a']).map(id => ({ id, objective: 'Implement a function',
      bounded_scope: overlap && id === 'b' ? ['a.txt', 'b.txt'] : [`${id}.txt`],
      acceptance_criteria: criteria, dependencies: id === 'b' ? ['a'] : [], non_goals: [] })) };
  writeFileSync(file('plan.json'), JSON.stringify(plan));
  const cli = (cmd, ...args) => main([cmd, '--ledger', ledgerPath, ...args], deps);
  const init = () => cli('init', '--plan', file('plan.json'));
  const exit = (...args) => runCli(args, { deps, env, stdin: { isTTY: false },
    stderr: { write() {} }, stdout: { write() {} } });
  const submit = (id, changes = report(id).changes_made) => {
    writeFileSync(file('.ntg/out'), JSON.stringify({ ...report(id), changes_made: changes }));
    return exit('submit', '--ledger', ledgerPath, '--milestone', id, '--packet', file('.ntg/out'));
  };
  return { cwd, file, ledgerPath, env, plan, deps, cli, init, exit, submit,
    load: () => LedgerKernel.load(ledgerPath), calls: () => readFileSync(env.CALLS, 'utf8').trim().split('\n') };
}

function official(h) {
  delete h.env.NTG_SUBAGENTS;
  const brain = join(h.env.HOME, '.gemini/antigravity-cli/brain');
  const path = id => join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  function put(file, text) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  function hook(id, ...args) {
    const proc = spawnSync('python3', [
      fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url)), ...args,
    ], { env: h.env, encoding: 'utf8', input: JSON.stringify({ cwd: h.cwd, conversationId: id,
      rootConversationId: 'root', transcriptPath: path(id), fullyIdle: true, terminationReason: 'NO_TOOL_CALL',
      toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }) });
    assert.equal(proc.status, 0, proc.stderr);
  }
  put(path('root'), '{}\n');
  hook('root');
  return ticket => {
    const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    for (const row of rows) {
      row.created_at = new Date(ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    rows.at(-1).content = JSON.stringify(shape(h.env.CASE_SHAPE, halo(ticket.request)));
    put(path('child'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    put(join(brain, 'root/.system_generated/subagents/child.json'), JSON.stringify({
      conversationId: 'child', subagentDescriptor: { typeName: ticket.call.TypeName },
    }));
    hook('child', '--stop');
    return h.exit('finish-halo', '--ledger', h.ledgerPath, '--review-id', ticket.id, '--conversation-id', 'child');
  };
}

const negatives = ['REVISE', 'ESCALATE', 'NO-GO'];
const failures = ['BLOCKED', 'NEEDS_INSPECTION'];
function assertResult(expected, passed, diagnostic) {
  assert.equal(passed, expected === 'pass', String(diagnostic));
  if (!passed && expected !== 'refuse') assert.match(String(diagnostic), new RegExp(expected, 'i'));
}

async function nativeCase(h, role, route, expected) {
  const replay = route === 'official-S' && official(h);
  await h.init();
  let result;
  if (route === 'unattended-M') {
    const forwarded = [];
    assert.equal(runNtgCommand(['resume', '--ledger', h.ledgerPath, '--piledriver', 'never'], {
      env: h.env, spawnSync(_, [, ...args]) { forwarded.push(args); return { status: 0 }; },
    }), 0);
    assert.equal((await main(forwarded[0], h.deps)).code, 0);
    result = await h.exit(...forwarded[1]);
  } else {
    for (const { id } of h.plan.milestones) {
      await h.cli('begin', '--milestone', id, '--escalate');
      writeFileSync(h.file(`${id}.txt`), 'delivered');
      if (route === 'retry-S') h.env.CASE_SHAPE = 'ok-false';
      result = await h.submit(id);
      if (replay) {
        assert.equal(result.out?.status, 'HALO_REVIEW_NEEDED', String(result.error));
        result = await replay(h.load().directSession().halo_ticket);
      }
      if (route === 'retry-S') {
        assert.notEqual(result.code, 0);
        h.env.CASE_SHAPE = h.name;
        result = await h.exit('review', '--ledger', h.ledgerPath, '--milestone', id);
      }
      if (role === 'halo' || result.code !== 0) break;
    }
  }
  const k = h.load();
  const failure = k.evidence.a.failure_evidence?.at(-1);
  const decision = k.final_gate ?? k.verification.a;
  const status = result.error ?? result.out?.reason ?? result.out?.status;
  const diag = `${status} ${failure?.status} ${failure?.evidence?.error} ${decision?.verdict}`;
  const calls = h.calls();
  if (!replay) assert.ok(calls.includes(role === 'halo' ? 'strix-halo' : 'zen'), diag);
  else assert.ok(!calls.includes('strix-halo'));
  assertResult(expected, result.code === 0, diag);
  if (expected === 'pass') {
    assert.equal(k.halo_reviews.a.verdict, 'ACCEPT');
    if (role === 'halo' && route === 'native-M') assert.ok(k.accepted_results.a);
    else assert.equal(k.declareGlobalCompletion({ cwd: h.cwd }).completed, true);
  } else {
    assert.deepEqual(k.completed_milestones, []);
    assert.notEqual(decision?.verdict, 'GO');
    if (role === 'halo') {
      assert.ok(!calls.includes('zen'));
      assert.deepEqual(k.accepted_results, {});
      assert.ok(failure, diag);
      if (failures.includes(expected) || negatives.includes(expected)) {
        assert.equal(result.code, 2);
        assert.equal(failure.status, expected);
      }
      assert.equal(k.halo_reviews.a?.verdict, negatives.includes(expected) ? expected : undefined);
      if (route !== 'unattended-M') {
        assert.equal(k.directSession('a').status, failures.includes(expected) ? 'ABANDONED' : 'SUBMITTED');
      }
    } else if (expected === 'NO-GO') assert.equal(decision.verdict, 'NO-GO');
  }
}

function stage(h, k, id = 'a', direct = false) {
  const contract = direct ? k.buildMilestoneHandoffPacket(id) : k.delegate(id, { cwd: h.cwd });
  writeFileSync(h.file(`${id}.txt`), 'delivered');
  const digest = computeDeliveredTreeDigest(contract.bounded_scope, { cwd: h.cwd });
  const { candidate_record: candidate } = k.receiveCandidate({ status: 'DONE', milestone_id: id,
    plan_version: 'v1', ...report(id), candidate_artifact_ref: digest }, { cwd: h.cwd, direct });
  const H = { caller: 'steamroller', milestone_id: id, verdict: 'ACCEPT', candidate_id_or_run_id: digest,
    reviewed_diff_digest: digest, acceptance_criteria_digest: computeAcceptanceDigest(criteria),
    plan_version: 'v1', evidence_basis: candidate.verification_evidence };
  return { candidate, contract, H };
}

async function suppliedCase(h, role, route, expected) {
  const direct = route === 'controller';
  if (direct) {
    await h.init();
    await h.cli('begin', '--milestone', 'a', '--escalate');
  }
  const k = direct ? h.load() : new LedgerKernel(h.plan);
  const { contract, candidate, H } = stage(h, k, 'a', direct);
  const raw = shape(h.name, H);
  let calls = 0;
  const invokeZen = q => { calls++; return shape(role === 'zen' ? h.name : 'clean', zen(q)); };
  const opts = { ledger: k, cwd: h.cwd, ledgerPath: h.ledgerPath, handleSignals: false, invokeZen };
  const runner = new TrackRunner(opts);
  if (route === 'supplied-M' && role === 'zen') {
    k.recordHaloReview(H);
    k.acceptMilestone(opts);
    k.recordHaloReview(stage(h, k, 'b').H);
    k.acceptMilestone(opts);
  }
  k.save(h.ledgerPath);
  let value, error;
  try {
    if (direct) value = await new SteamrollerController(opts).requestHaloReview({
      ...H, track: 'M', milestoneId: 'a', acceptance_criteria: criteria, invokeHalo: () => raw });
    else if (route === 'kernel-H') value = k.recordHaloReview(raw);
    else if (route === 'kernel-Z') {
      const verdict = invokeZen({ ...candidate, contract });
      const [go, noGo] = matrix.supplied.kernelZen;
      const [primary, opposite] = verdict.verdict === 'NO-GO' ? [noGo, go] : [go, noGo];
      const other = h.load();
      assert.throws(() => other[opposite](verdict), err => !(err instanceof TypeError));
      assert.deepEqual(other._verification_history, []);
      value = k[primary](verdict);
    } else if (role === 'zen' && route === 'supplied-M') {
      value = k.recordFinalGate(invokeZen(k.finalGateRequest(h.cwd)), h.cwd);
    } else {
      value = await runner.verifyTrackSMCandidate({ track: h.plan.track, milestoneId: 'a',
        candidate, contract, currentDiffDigest: H.reviewed_diff_digest,
        haloReview: role === 'halo' ? raw : H });
      if (k.integrated) k.acceptMilestone(opts);
    }
  } catch (err) { error = err; }
  if (error) assert.ok(!(error instanceof TypeError || error instanceof ReferenceError || error instanceof assert.AssertionError), String(error));
  const decision = value?.zen_verdict ?? value?.halo_review ?? value;
  const stored = k.halo_reviews.a;
  const fail = k.evidence.a.failure_evidence?.at(-1);
  const diag = `${error} ${decision?.verdict} ${fail?.status} ${stored?.verdict}`;
  if (role === 'halo') {
    assert.equal(calls, expected === 'pass' && route === 'supplied-S' ? 1 : 0, diag);
    assert.equal(stored?.verdict, expected === 'pass' ? 'ACCEPT' : negatives.includes(expected) ? expected : undefined, diag);
    assert.equal(k.halo_reviews.b, undefined);
    assertResult(expected, !error && stored?.verdict === 'ACCEPT', diag);
    if (expected !== 'pass') {
      assert.deepEqual(k.accepted_results, {});
      if (!negatives.includes(expected)) assert.ok(error, diag);
      if (direct) {
        const saved = h.load();
        assert.equal(saved.current_milestone, null);
        assert.equal(saved.directSession('a').status, failures.includes(expected) ? 'ABANDONED' : 'SUBMITTED');
        assert.equal(Boolean(saved.directSession('a').failed_halo), failures.includes(expected));
        assert.ok(fail);
        if (failures.includes(expected) || negatives.includes(expected)) assert.equal(fail.status, expected);
        if (h.name === 'packet-REVISE') assert.equal(fail.status, 'REVISE');
      }
    }
  } else {
    assert.equal(calls, 1);
    if (route === 'kernel-Z' && expected === 'refuse') {
      assert.ok(error, `expected refusal but recorded ${decision?.verdict}`);
      assert.deepEqual(k._verification_history, []);
    }
    assertResult(expected, !error && decision?.verdict === 'GO', diag);
    if (expected === 'NO-GO') assert.equal(decision?.verdict, expected);
    if (route !== 'supplied-S') {
      k.save(h.ledgerPath);
      const saved = h.load();
      if (expected === 'pass') assert.equal(saved.declareGlobalCompletion({ cwd: h.cwd }).completed, true);
      else assert.deepEqual(saved.completed_milestones, []);
    }
  }
}

async function lightweight(h, role, route, expected) {
  writeFileSync(h.file('a.txt'), 'delivered');
  const log = new LightweightLog(h.file('.ntg/log'));
  const H = { caller: 'steamroller', milestone_id: 'a', verdict: 'ACCEPT', candidate_id_or_run_id: 'a',
    reviewed_diff_digest: computeDiffDigest(['a.txt'], { cwd: h.cwd }),
    acceptance_criteria_digest: computeAcceptanceDigest(criteria), plan_version: 'v1', evidence_basis: ['checked'] };
  const raw = shape(h.name, H);
  let calls = 0;
  const runner = new TrackRunner({ cwd: h.cwd, ledgerPath: h.ledgerPath, lightweightLog: log,
    invokeHalo: () => raw, invokeZen(q) {
      calls++;
      return route === 'native-L' ? nativeZen(q, { ...h.deps.runnerOptions, env: h.env })
        : shape(h.name, zen(q));
    } });
  let result, error;
  try {
    result = route === 'log-L' ? log.recordRun({ ...H, run_id: 'a', halo_review: raw })
      : await runner.runTrackL({ runId: 'a', task: 'Implement a function', planVersion: 'v1',
        boundedScope: ['a.txt'], acceptanceCriteria: criteria, piledriverMode: 'never',
        workerResult: { status: 'READY', changes_made: ['a.txt'], verification_evidence: ['checked'] },
        haloReview: role === 'zen' ? H : route === 'invoke-L' ? undefined : raw,
        highRiskEscalation: role === 'zen' });
  } catch (err) { error = err; }
  if (error) assert.ok(!(error instanceof ReferenceError || error instanceof TypeError), String(error));
  assert.equal(calls, role === 'zen' ? 1 : 0, String(error));
  const done = log.readAll().find(r => r.status === 'COMPLETED');
  assertResult(expected, Boolean(done), `${error} ${result?.status}`);
  if (done) {
    assert.equal(done.halo_review.verdict, 'ACCEPT');
    assert.equal(done.assurance_badge, role === 'zen' ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
  } else assert.ok(error || failures.includes(result.status));
  if (role === 'zen') {
    assert.ok(existsSync(h.ledgerPath));
    assert.deepEqual(h.load().completed_milestones, expected === 'pass' ? ['a'] : []);
  }
}

function decisionCase(role, name, expected) {
  const q = { milestone_id: 'a', plan_version: 'v1', result_ref: 'result', candidate_id_or_run_id: 'id',
    reviewed_diff_digest: 'diff', acceptance_criteria_digest: 'criteria', delivered_tree_digest: 'tree' };
  const p = role === 'halo' ? halo(q) : zen(q);
  const d = decideReceiptOutcome(shape(name, p), { role, expected: { ...q, caller: 'steamroller' } });
  if (failures.includes(expected)) assert.equal(d.failedStatus, expected);
  else if (negatives.includes(expected)) assert.equal(d.verdict, expected);
  else if (expected === 'STALE') assert.equal(d.outcome, 'stale');
  else if (expected === 'pass') {
    assert.equal(d.outcome, 'accept');
    assert.equal(d.conflict, false);
    assert.equal(d.packet.verdict, p.verdict);
  } else {
    assert.ok(d.reason, JSON.stringify(d));
    assert.notEqual(d.outcome, 'accept');
    if (name === 'packet-only') assert.match(d.reason, /packet/i);
  }
  if (name.includes(':')) assert.equal(d.conflict, true);
}

function blocker(role, route, name) {
  if (role === 'zen') return 1;
  if (route === 'controller' && /outer-|wrong-diff/.test(name)) return 7;
  if (/packet|both-keys/.test(name)) return 2;
  if (name.startsWith('wrong-')) return 5;
  if (name.startsWith('stale-')) return 6;
  return 4;
}
for (const [role, routes] of Object.entries(matrix.routes)) {
  const pairs = matrix.verdictPairs;
  const shapes = { ...matrix.common, ...matrix[role] };
  for (const verdict of pairs[role]) for (const encoding of pairs.encodings) for (const depth of pairs.depths) {
    shapes[`outer:${verdict}:${encoding}:${depth}`] = pairs.outerNegative === 'negative' ? verdict : pairs.outerNegative;
    shapes[`inner:${verdict}:${encoding}:${depth}`] = pairs.innerNegative;
  }
  for (const route of routes) for (const [name, outcome] of Object.entries(shapes)) {
    const expected = matrix.overrides[route]?.[name] ?? outcome;
    test(`R14-${blocker(role, route, name)} ${role} ${route} ${name} -> ${expected}`, async t => {
      if (route.startsWith('decision-')) return decisionCase(role, name, expected);
      const track = route.endsWith('-M') || ['controller', 'kernel-H'].includes(route) ? 'M' : 'S';
      const h = { ...workspace(t, track, role, name), name };
      if (route.endsWith('-L')) return lightweight(h, role, route, expected);
      if (/^(native|official|unattended|retry)-/.test(route)) return nativeCase(h, role, route, expected);
      return suppliedCase(h, role, route, expected);
    });
  }
}

async function queued(t, direct = false) {
  const h = workspace(t, 'M', 'zen', 'outer-NO-GO-packet', true);
  await h.init();
  if (direct) {
    writeFileSync(h.file('a.txt'), 'original');
    await h.cli('begin', '--milestone', 'a');
    writeFileSync(h.file('a.txt'), 'delivered');
    assert.equal((await h.submit('a')).code, 0);
  } else assert.equal((await h.cli('run', '--milestone', 'a', '--piledriver', 'never')).code, 0);
  await h.cli('begin', '--milestone', 'b', '--escalate');
  writeFileSync(h.file('b.txt'), 'delivered');
  const rejected = await h.submit('b');
  assert.equal(rejected.code, 2, String(rejected.error));
  assert.deepEqual(h.load().repair_queue, ['a']);
  assert.deepEqual(h.load().repair_attempted, []);
  h.env.CASE_SHAPE = 'clean';
  return h;
}
test('R14-3 first begin cannot absorb an unrelated edit after NO-GO', async t => {
  const h = await queued(t);
  const child = spawnSync(process.execPath, ['-e', "require('node:fs').writeFileSync('a.txt','other process')"],
    { cwd: h.cwd, env: h.env });
  assert.equal(child.status, 0);
  await assert.rejects(h.cli('begin', '--milestone', 'a'), /Accepted file 'a.txt' changed outside the active scope/);
  assert.equal(h.load().current_milestone, null);
});
for (const drift of [false, true]) {
  test(`R14-3 retry after delivered repair, subsequent drift=${drift}`, async t => {
    const h = await queued(t);
    await h.cli('begin', '--milestone', 'a', '--escalate');
    writeFileSync(h.file('a.txt'), 'repair one');
    h.env.CASE_ROLE = 'halo';
    h.env.CASE_SHAPE = 'outer-blocked';
    assert.equal((await h.submit('a')).out.status, 'BLOCKED');
    if (drift) {
      writeFileSync(h.file('a.txt'), 'other process');
      await assert.rejects(h.cli('begin', '--milestone', 'a'), /changed outside the active scope/);
      assert.equal(h.load().current_milestone, null);
    } else {
      await h.cli('begin', '--milestone', 'a');
      h.env.CASE_SHAPE = 'clean';
      writeFileSync(h.file('a.txt'), 'repaired');
      assert.equal((await h.submit('a')).code, 0);
      assert.equal(h.load().declareGlobalCompletion({ cwd: h.cwd }).completed, true);
    }
  });
}
test('R14-3 reverting to original baseline still changes the accepted file and must be reported', async t => {
  const h = await queued(t, true);
  await h.cli('begin', '--milestone', 'a');
  writeFileSync(h.file('a.txt'), 'original');
  const refused = await h.submit('a', []);
  assert.match(String(refused.error), /changes_made/);
  assert.equal(h.load().current_milestone, 'a');
  assert.equal((await h.submit('a')).code, 0);
  assert.equal(h.load().declareGlobalCompletion({ cwd: h.cwd }).completed, true);
});
test('R14-3 receiveCandidate refuses an unreported change inside queued scope', async t => {
  const h = await queued(t);
  const k = h.load();
  k.delegate('a', { cwd: h.cwd });
  writeFileSync(h.file('a.txt'), 'unreported');
  const digest = computeDeliveredTreeDigest(['a.txt'], { cwd: h.cwd });
  assert.throws(() => k.receiveCandidate({ ...report('a'), status: 'DONE', milestone_id: 'a',
    plan_version: 'v1', changes_made: [], candidate_artifact_ref: digest }, { cwd: h.cwd }), /changes_made/);
  assert.equal(k.evidence.a.candidates.length, 1);
});
