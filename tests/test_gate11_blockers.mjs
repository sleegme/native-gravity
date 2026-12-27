import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../scripts/ntg-vnext.mjs';
import {
  InvariantViolationError,
  LedgerKernel,
  computeDeliveredTreeDigest,
} from '../src/core/ledger-kernel.mjs';
import {
  LightweightLog,
  computeAcceptanceDigest,
  computeDiffDigest,
} from '../src/core/lightweight-log.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';
import { isolateGuardGit } from './fixtures/guard-git.mjs';

const step = (id, fields = {}) => ({
  id,
  objective: `Implement ${id}`,
  bounded_scope: [`${id}.js`],
  acceptance_criteria: ['works'],
  ...fields,
});

const report = id => ({
  changes_made: [`${id}.js`],
  verification_evidence: [
    { classification: 'OBSERVED', criterion: 'works', result: 'checked' },
  ],
});

function zenPacket(req) {
  return {
    milestone_id: req.milestone_id,
    plan_version: req.plan_version,
    result_ref: req.result_ref,
    verdict: 'GO',
    verification_evidence: (req.contract?.acceptance_criteria?.length
      ? req.contract.acceptance_criteria
      : ['works']
    ).map(criterion => ({ classification: 'OBSERVED', criterion, result: 'verified' })),
  };
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { chmodSync(join(dir, 'src'), 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function setupDirect(t, { milestones = [step('a')], plan = {} } = {}) {
  isolateGuardGit(t);
  const cwd = tempDir(t, 'ntg-gate12-direct-');
  const path = file => join(cwd, file);
  const put = (file, value) => {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  mkdirSync(path('.ntg'));
  const ledger = path('.ntg/ledger.json');
  const approved = {
    goal: 'Deliver',
    track: milestones.length > 1 ? 'M' : 'S',
    milestones,
    ...plan,
  };
  put('plan.json', approved);
  const calls = [];
  const deps = {
    handleSignals: false,
    runnerOptions: { coverageCwd: cwd },
    env: { ...process.env, NTG_SUBAGENTS: '' },
    invokeRole: role => assert.fail(`unexpected ${role}`),
    invokeSpecialist(role, packet) {
      calls.push(role);
      assert.equal(role, 'strix-halo');
      return { ...packet, verdict: 'ACCEPT' };
    },
    invokeZen(req) {
      calls.push('zen');
      return zenPacket(req);
    },
  };
  const cli = (action, ...args) => main([action, '--ledger', ledger, ...args], deps);
  await cli('init', '--plan', path('plan.json'));
  return {
    cwd,
    path,
    put,
    ledger,
    deps,
    calls,
    cli,
    load: () => LedgerKernel.load(ledger),
    submit(packet = report('a')) {
      put('.ntg/submission.json', packet);
      return cli('submit', '--packet', path('.ntg/submission.json'));
    },
  };
}

const FAKE_AGY = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const prompt = process.argv.at(-1);
const role = process.env.NTG_ACTIVE_ROLE;
const after = marker => {
  const at = prompt.lastIndexOf(marker);
  if (at < 0) throw new Error('missing marker ' + marker + ' in ' + prompt.slice(0, 120));
  return JSON.parse(prompt.slice(at + marker.length));
};
if (role === 'strix-halo') {
  const req = after('Request:\\n');
  const bound = { ...req, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
  const status = process.env.FAKE_HALO_STATUS || 'BLOCKED';
  let packet;
  switch (process.env.FAKE_HALO_MODE) {
    case 'outer-failed':
      packet = { ...bound, ok: true, status, blockers: ['blocked'], response: JSON.stringify(bound) };
      break;
    case 'nested-failed':
      packet = { ...bound, ok: true, response: JSON.stringify({ ...bound, status }) };
      break;
    case 'outer-clean-nested-failed':
      packet = { ...bound, ok: true, status: 'DONE', response: JSON.stringify({ ...bound, status }) };
      break;
    case 'transport':
      packet = { ok: true, response: JSON.stringify(bound) };
      break;
    case 'done':
      packet = { ...bound, status: 'done' };
      break;
    default:
      packet = bound;
  }
  console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(packet) }));
} else if (role === 'bobcat') {
  const assignment = after('Assignment:\\n');
  const file = assignment.bounded_scope[0];
  writeFileSync(file, 'delivered');
  console.log(JSON.stringify({
    status: 'SUCCESS',
    response: JSON.stringify({
      milestone_id: assignment.milestone_id,
      plan_version: assignment.plan_version,
      status: 'DONE',
      changes_made: [file],
      verification_evidence: [{
        classification: 'OBSERVED',
        criterion: assignment.acceptance_criteria[0],
        result: 'verified',
      }],
      unresolved_unknowns: [],
      scope_deviations: [],
    }),
  }));
} else {
  console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ status: 'DONE' }) }));
}
`;

async function setupNativeDirect(t, {
  milestones = [step('a')],
  track,
  mode = 'clean',
  status = 'BLOCKED',
} = {}) {
  const root = tempDir(t, 'ntg-gate12-native-');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const agyPath = join(root, 'fake-agy.mjs');
  writeFileSync(agyPath, FAKE_AGY, { mode: 0o755 });
  mkdirSync(join(cwd, '.ntg'));
  const ledger = join(cwd, '.ntg/ledger.json');
  const plan = {
    goal: 'Deliver',
    track: track ?? (milestones.length > 1 ? 'M' : 'S'),
    milestones,
  };
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify(plan));
  const calls = [];
  const deps = {
    handleSignals: false,
    env: {
      ...process.env,
      NTG_SUBAGENTS: '',
      FAKE_HALO_MODE: mode,
      FAKE_HALO_STATUS: status,
    },
    runnerOptions: {
      agyPath,
      coverageCwd: cwd,
      cwd,
      installedModels: [
        { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
        { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
      ],
    },
    invokeZen(req) {
      calls.push('zen');
      return zenPacket(req);
    },
  };
  const cli = (action, ...args) => main([action, '--ledger', ledger, ...args], deps);
  await cli('init', '--plan', join(cwd, 'plan.json'));
  return {
    cwd,
    root,
    ledger,
    deps,
    calls,
    cli,
    path: file => join(cwd, file),
    load: () => LedgerKernel.load(ledger),
    put(file, value) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), typeof value === 'string' ? value : JSON.stringify(value));
    },
    submit(packet = report('a')) {
      this.put('.ntg/submission.json', packet);
      return cli('submit', '--packet', join(cwd, '.ntg/submission.json'));
    },
  };
}

function smPlanWithScopes(scopes) {
  const ids = Object.keys(scopes);
  return {
    goal: 'Deliver bounded artifacts',
    track: 'M',
    plan_version: 'v1',
    decision_invariants: [],
    milestones: ids.map((id, index) => ({
      id,
      objective: `Implement ${id}`,
      bounded_scope: scopes[id],
      acceptance_criteria: ['correct'],
      non_goals: [],
      dependencies: index ? [ids[index - 1]] : [],
    })),
  };
}

function smLedger(t, plan = smPlanWithScopes({ a: ['a.txt'], b: ['b.txt'] })) {
  const cwd = tempDir(t, 'ntg-gate12-sm-');
  const ledger = new LedgerKernel(plan);
  const runner = new TrackRunner({
    ledger,
    cwd,
    lightweightLog: new LightweightLog(join(cwd, 'lightweight-runs.jsonl')),
  });
  return { cwd, ledger, runner };
}

function prepareCandidate(ledger, cwd, id = 'a') {
  const contract = ledger.delegate(id, { cwd });
  writeFileSync(join(cwd, `${id}.txt`), id);
  const treeDigest = computeDeliveredTreeDigest(contract.bounded_scope, { cwd });
  const { candidate_record: candidate } = ledger.receiveCandidate({
    milestone_id: id,
    plan_version: contract.plan_version,
    status: 'DONE',
    changes_made: [`${id}.txt`],
    verification_evidence: ['checked'],
    unresolved_unknowns: [],
    scope_deviations: [],
    candidate_artifact_ref: treeDigest,
  }, { cwd });
  const haloReview = {
    caller: 'steamroller',
    milestone_id: id,
    candidate_id_or_run_id: candidate.candidate_artifact_ref,
    reviewed_diff_digest: computeDiffDigest(contract.bounded_scope, { cwd }),
    acceptance_criteria_digest: computeAcceptanceDigest(contract.acceptance_criteria),
    plan_version: contract.plan_version,
    evidence_basis: ['checked'],
    verdict: 'ACCEPT',
  };
  return { contract, candidate, haloReview };
}

// ---------------------------------------------------------------------------
// R11-1: a failed Halo status anywhere in the native receipt stops before Zen.

for (const [mode, status] of [
  ['outer-failed', 'BLOCKED'],
  ['outer-failed', 'NEEDS_INSPECTION'],
]) {
  test(`R11-1: native S outer ${status} with a nested clean ACCEPT stops submit`, async t => {
    const h = await setupNativeDirect(t, { mode, status });
    await h.cli('begin', '--escalate');
    h.put('a.js', 'result');
    h.put('.ntg/submission.json', report('a'));
    const result = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
    assert.equal(result.code, 2);
    assert.equal(result.out.status, status);
    assert.equal(result.out.verified, false);
    assert.deepEqual(h.calls, []);
    const ledger = h.load();
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.halo_reviews.a, undefined);
    assert.equal(ledger.final_gate, null);
    assert.equal(ledger.current_milestone, null);
  });
}

test('R11-1: native S nested failed status inside a clean outer status stops submit', async t => {
  const h = await setupNativeDirect(t, { mode: 'outer-clean-nested-failed', status: 'BLOCKED' });
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', report('a'));
  const result = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.load().completed_milestones, []);
});

test('R11-1: native S transport-only envelope still completes', async t => {
  const h = await setupNativeDirect(t, { mode: 'transport' });
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', report('a'));
  const result = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
  assert.equal(result.code, 0);
  assert.equal(result.out.verified, true);
  assert.deepEqual(h.calls, ['zen']);
  assert.deepEqual(h.load().completed_milestones, ['a']);
});

for (const mode of ['clean', 'done']) {
  test(`R11-1: native S ${mode} control still completes`, async t => {
    const h = await setupNativeDirect(t, { mode });
    await h.cli('begin', '--escalate');
    h.put('a.js', 'result');
    h.put('.ntg/submission.json', report('a'));
    const result = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
    assert.equal(result.code, 0);
    assert.equal(result.out.verified, true);
    assert.deepEqual(h.calls, ['zen']);
    assert.deepEqual(h.load().completed_milestones, ['a']);
  });
}

test('R11-1: native M outer BLOCKED stops run --all before Zen, acceptance or completion', async t => {
  const h = await setupNativeDirect(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    track: 'M',
    mode: 'outer-failed',
    status: 'BLOCKED',
  });
  const result = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  assert.deepEqual(h.calls, []);
  const ledger = h.load();
  assert.equal(ledger.current_milestone, null);
  assert.deepEqual(ledger.accepted_results, {});
  assert.deepEqual(ledger.completed_milestones, []);
  assert.equal(ledger.final_gate, null);
  assert.equal(ledger.evidence.a.failure_evidence[0].status, 'BLOCKED');
  // Resume must not be blocked by the failed attempt.
  h.deps.env.FAKE_HALO_MODE = 'clean';
  const resumed = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(resumed.code, 0);
  assert.deepEqual(h.load().completed_milestones, ['a', 'b']);
});

for (const track of ['S', 'M']) {
  test(`R11-1: supplied ${track} receipt with a nested failed status is rejected before Zen`, async t => {
    const plan = track === 'M'
      ? smPlanWithScopes({ a: ['a.txt'] })
      : {
          goal: 'Deliver bounded artifacts',
          track: 'S',
          plan_version: 'v1',
          milestones: [{
            id: 'a',
            objective: 'Implement a',
            bounded_scope: ['a.txt'],
            acceptance_criteria: ['correct'],
            non_goals: [],
            dependencies: [],
          }],
        };
    const { cwd, ledger, runner } = smLedger(t, plan);
    const { contract, candidate, haloReview } = prepareCandidate(ledger, cwd, 'a');
    let zenCalled = false;
    await assert.rejects(
      runner.verifyTrackSMCandidate({
        track,
        milestoneId: 'a',
        contract,
        candidate,
        haloReview: {
          ...haloReview,
          status: 'DONE',
          response: JSON.stringify({ ...haloReview, status: 'BLOCKED' }),
        },
        invokeZen: async req => {
          zenCalled = true;
          return zenPacket(req);
        },
      }),
      /failed/i
    );
    assert.equal(zenCalled, false);
    assert.equal(ledger.halo_reviews.a, undefined);
    assert.deepEqual(ledger.accepted_results, {});
    assert.deepEqual(ledger.completed_milestones, []);
    assert.throws(() => ledger.acceptMilestone({ cwd }));
    assert.deepEqual(ledger.accepted_results, {});
  });
}

// ---------------------------------------------------------------------------
// R11-2: a failed Halo releases the active work.

test('R11-2: native S failure records the child status, clears active work and permits begin', async t => {
  const h = await setupDirect(t);
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    return {
      ...packet,
      verdict: 'ACCEPT',
      evidence_basis: ['inspected'],
      status: 'BLOCKED',
      blockers: ['blocked'],
    };
  };
  await h.cli('begin', '--escalate');
  const baseline = h.load().directSession('a').baseline;
  h.put('a.js', 'result');
  const result = await h.submit();
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  const failed = h.load();
  assert.equal(failed.current_milestone, null);
  assert.equal(failed.directSession('a').status, 'ABANDONED');
  assert.deepEqual(failed.directSession('a').baseline, baseline);
  assert.equal(failed.directSession('a').halo_required, true);
  assert.equal(failed.evidence.a.failure_evidence[0].status, 'BLOCKED');
  assert.match(failed.next_action, /BLOCKED/);
  const again = await h.cli('begin', '--escalate');
  assert.equal(again.code, 0);
  assert.equal(h.load().directSession('a').status, 'BEGUN');
  assert.deepEqual(h.load().directSession('a').baseline, baseline);
  assert.equal(h.load().directSession('a').halo_required, true);
});

test('R11-2: native recover does not relabel a recorded failed Halo as INVOCATION_FAILURE', async t => {
  const h = await setupDirect(t);
  h.deps.invokeSpecialist = (role, packet) => ({
    ...packet,
    verdict: 'ACCEPT',
    evidence_basis: ['inspected'],
    status: 'NEEDS_INSPECTION',
  });
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  await h.submit();
  const failed = h.load();
  assert.equal(failed.current_milestone, null);
  assert.equal(failed.evidence.a.failure_evidence[0].status, 'NEEDS_INSPECTION');
  await assert.rejects(
    h.cli('recover', '--evidence', 'late observation'),
    /No interrupted invocation/
  );
  const after = h.load();
  assert.deepEqual(after.evidence.a.failure_evidence, failed.evidence.a.failure_evidence);
});

test('R11-2: official failed Halo clears active work, preserves baseline and blocks ticket replay', async t => {
  const h = await setupDirect(t);
  const replay = officialFixture(h);
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', report('a'));
  const pending = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
  assert.equal(pending.out.status, 'HALO_REVIEW_NEEDED');
  const ticket = h.load().directSession().halo_ticket;
  const baseline = h.load().directSession().baseline;
  replay(ticket, {
    ...ticket.request,
    evidence_basis: ['reviewed independently'],
    verdict: 'ACCEPT',
    status: 'BLOCKED',
  });
  const result = await h.cli(
    'finish-halo', '--review-id', ticket.id, '--conversation-id', 'child'
  );
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  assert.deepEqual(h.calls, []);
  const failed = h.load();
  assert.equal(failed.current_milestone, null);
  assert.equal(failed.directSession('a').status, 'ABANDONED');
  assert.deepEqual(failed.directSession('a').baseline, baseline);
  assert.equal(failed.directSession('a').halo_ticket.used, true);
  assert.equal(failed.evidence.a.failure_evidence[0].status, 'BLOCKED');
  await assert.rejects(
    h.cli('finish-halo', '--review-id', ticket.id, '--conversation-id', 'child')
  );
  const again = await h.cli('begin', '--escalate');
  assert.equal(again.code, 0);
  assert.deepEqual(h.load().directSession('a').baseline, baseline);
});

test('R11-2: first repair-round Halo failure releases the milestone', async t => {
  const h = await setupDirect(t, { milestones: [step('a')], plan: { track: 'M' } });
  let haloCalls = 0;
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    if (role === 'strix-halo') {
      haloCalls++;
      if (haloCalls === 1) {
        return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
      }
      return {
        ...packet,
        verdict: 'ACCEPT',
        evidence_basis: ['inspected'],
        status: 'BLOCKED',
        blockers: ['blocked'],
      };
    }
    h.put('a.js', 'delivered');
    return {
      milestone_id: packet.milestone_id,
      plan_version: packet.plan_version,
      status: 'DONE',
      changes_made: ['a.js'],
      verification_evidence: [
        { classification: 'OBSERVED', criterion: 'works', result: 'verified' },
      ],
      unresolved_unknowns: [],
      scope_deviations: [],
    };
  };
  let zenCalls = 0;
  h.deps.invokeZen = req => {
    zenCalls++;
    return {
      ...zenPacket(req),
      verdict: 'NO-GO',
      repair_needs: 'repair a',
      repair_milestones: ['a'],
    };
  };
  const result = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  assert.equal(haloCalls, 2);
  assert.equal(zenCalls, 1);
  const failed = h.load();
  assert.equal(failed.current_milestone, null);
  assert.equal(failed.evidence.a.failure_evidence.at(-1).status, 'BLOCKED');
  const again = await h.cli('begin', '--escalate');
  assert.equal(again.code, 0);
});

// ---------------------------------------------------------------------------
// R11-3: a failed official Halo keeps the proven refusal.

function officialFixture(h, roles = 'strix-halo', { explicit = true } = {}) {
  const home = h.path('.ntg/home');
  const env = { ...process.env, HOME: home, NTG_PROVIDER: 'agy', NTG_ACTIVE_ROLE: '' };
  if (explicit) env.NTG_SUBAGENTS = roles;
  else delete env.NTG_SUBAGENTS;
  h.deps.env = env;
  h.deps.runnerOptions.installedModels = ['neon-medium', 'hydrogen-medium', 'carbon-high'].map(
    name => ({
      slug: `gemini-4-${name}`,
      description: `Gemini 4 ${name.replace('-', ' ')}`,
    })
  );
  const brain = join(home, '.gemini/antigravity-cli/brain');
  const path = id => join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  function hook(id, stop, toolCall) {
    const proc = spawnSync('python3', [
      fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url)),
      ...(stop ? ['--stop'] : []),
    ], {
      env,
      encoding: 'utf8',
      input: JSON.stringify({
        cwd: h.cwd,
        conversationId: id,
        rootConversationId: 'root',
        transcriptPath: path(id),
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        toolCall,
      }),
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stderr, '');
  }
  put(path('root'), '{}\n');
  hook('root', false, { name: 'run_command', args: { CommandLine: 'pwd' } });
  return (ticket, packet, fault, id = 'child') => {
    const fixture = fault === 's7' ? 'bobcat-s7'
      : fault?.startsWith('s6') ? `${ticket.call.TypeName}-s6`
        : 'transcript';
    const rows = readFileSync(
      new URL(`./fixtures/subagent-${fixture}.jsonl`, import.meta.url),
      'utf8'
    ).trim().split('\n').map(line => JSON.parse(line));
    for (const row of rows) {
      row.created_at = new Date(fault === 'early' ? 0 : ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    const final = JSON.stringify(packet);
    rows.at(-1).content = rows.at(-1).content.replace('FINAL', () => final);
    const text = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    put(path(id), text);
    put(join(brain, 'root/.system_generated/subagents', `${id}.json`), JSON.stringify({
      conversationId: id,
      subagentDescriptor: { typeName: ticket.call.TypeName },
    }));
    if (fault?.startsWith('s6') && ticket.call.TypeName !== 'bobcat') {
      hook(id, false, {
        name: 'run_command',
        args: { CommandLine: 'touch refused' },
      });
    }
    hook(id, true);
  };
}

test('R11-3: failed official Halo keeps refusal rows, child, model and reason', async t => {
  const h = await setupDirect(t);
  const replay = officialFixture(h);
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', report('a'));
  const pending = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
  assert.equal(pending.out.status, 'HALO_REVIEW_NEEDED');
  const ticket = h.load().directSession().halo_ticket;
  replay(ticket, {
    ...ticket.request,
    evidence_basis: ['reviewed independently'],
    verdict: 'ACCEPT',
    status: 'BLOCKED',
  }, 's6');
  const result = await h.cli(
    'finish-halo', '--review-id', ticket.id, '--conversation-id', 'child'
  );
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  const route = result.out.halo_route;
  assert.equal(route.via, 'invoke_subagent');
  assert.equal(route.failed, true);
  assert.equal(route.conversation_id, 'child');
  assert.equal(route.model, ticket.slug);
  assert.ok(route.reason);
  assert.deepEqual(
    route.refused_calls.map(call => [call.step_index, call.tool]),
    [[3, 'run_command']]
  );
  assert.match(route.refused_calls[0].reason, /denied by pre-tool hook/);
  const persisted = h.load().directSession('a').halo_route;
  assert.deepEqual(persisted, route);
  assert.deepEqual(h.calls, []);
  assert.equal(h.load().current_milestone, null);
  assert.equal(h.load().directSession('a').status, 'ABANDONED');
  assert.equal(h.load().evidence.a.failure_evidence[0].status, 'BLOCKED');
});

test('R11-3: the same official transcript with done still succeeds', async t => {
  const h = await setupDirect(t);
  const replay = officialFixture(h);
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', report('a'));
  await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
  const ticket = h.load().directSession().halo_ticket;
  replay(ticket, {
    ...ticket.request,
    evidence_basis: ['reviewed independently'],
    verdict: 'ACCEPT',
    status: 'done',
  }, 's6');
  const result = await h.cli(
    'finish-halo', '--review-id', ticket.id, '--conversation-id', 'child'
  );
  assert.equal(result.code, 0);
  assert.equal(result.out.verified, true);
  assert.deepEqual(
    result.out.halo_route.refused_calls.map(call => [call.step_index, call.tool]),
    [[3, 'run_command']]
  );
  assert.deepEqual(h.calls, ['zen']);
});

// ---------------------------------------------------------------------------
// R11-4: appendMilestone validates raw entries before normalization.

const baseMilestone = () => ({
  id: 'a',
  objective: 'Implement a',
  bounded_scope: ['a.txt'],
  acceptance_criteria: ['correct'],
  non_goals: [],
  dependencies: [],
});

function appendedMilestone(fields = {}) {
  return {
    id: 'b',
    objective: 'Implement b',
    bounded_scope: ['b.txt'],
    acceptance_criteria: ['correct'],
    non_goals: [],
    dependencies: ['a'],
    ...fields,
  };
}

for (const [field, value] of [
  ['verify', 'false'],
  ['coverage', { probe: { pattern: 'x', paths: ['b.txt'] } }],
  ['dependencies', 'missing'],
]) {
  test(`R11-4: appendMilestone rejects raw ${field} like init`, async t => {
    const milestone = appendedMilestone({ [field]: value });
    assert.throws(
      () => new LedgerKernel({
        goal: 'Update files',
        milestones: [baseMilestone(), milestone],
      }),
      InvariantViolationError
    );
    const ledger = new LedgerKernel({ goal: 'Update files', milestones: [baseMilestone()] });
    assert.throws(() => ledger.appendMilestone(milestone), InvariantViolationError);
    assert.deepEqual(ledger.milestones.map(m => m.id), ['a']);
    const path = join(tempDir(t, 'ntg-gate12-append-'), 'ledger.json');
    ledger.save(path);
    assert.deepEqual(LedgerKernel.load(path).milestones.map(m => m.id), ['a']);
  });
}

for (const [field, value] of [
  ['non_goals', 'no docs'],
  ['bounded_scope', 'b.txt'],
  ['acceptance_criteria', 'correct'],
  ['risk', 'high'],
  ['risk', 'low'],
]) {
  test(`R11-4: appendMilestone normalizes ${field}=${JSON.stringify(value)} like init`, () => {
    const milestone = appendedMilestone({ [field]: value });
    const initialized = new LedgerKernel({
      goal: 'Update files',
      milestones: [baseMilestone(), milestone],
    });
    const ledger = new LedgerKernel({ goal: 'Update files', milestones: [baseMilestone()] });
    const normalized = ledger.appendMilestone(milestone);
    assert.deepEqual(normalized, initialized.milestones[1]);
    assert.deepEqual(ledger.milestones[1], initialized.milestones[1]);
  });
}

test('R11-4: a valid verify array with a failing command blocks completion', async t => {
  const h = await setupDirect(t);
  const ledger = h.load();
  const normalized = ledger.appendMilestone(appendedMilestone({ verify: ['false'] }));
  assert.deepEqual(normalized.verify, ['false']);
  ledger.save(h.ledger);
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    if (role === 'strix-halo') {
      return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
    }
    const file = packet.bounded_scope[0];
    h.put(file, 'delivered');
    return {
      milestone_id: packet.milestone_id,
      plan_version: packet.plan_version,
      status: 'DONE',
      changes_made: [file],
      verification_evidence: [
        { classification: 'OBSERVED', criterion: 'works', result: 'verified' },
      ],
      unresolved_unknowns: [],
      scope_deviations: [],
    };
  };
  const result = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(result.code, 2);
  assert.deepEqual(Object.keys(h.load().accepted_results), ['a']);
  assert.deepEqual(h.load().completed_milestones, []);
  assert.deepEqual(h.load().milestones[1].verify, ['false']);
  assert.equal(h.calls.filter(role => role === 'zen').length, 0);
});

test('R11-4: a valid verify array still appends, runs and completes', async t => {
  const h = await setupDirect(t);
  const ledger = h.load();
  const normalized = ledger.appendMilestone(appendedMilestone({ verify: ['true'] }));
  assert.deepEqual(normalized.verify, ['true']);
  ledger.save(h.ledger);
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    if (role === 'strix-halo') {
      return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
    }
    const id = packet.milestone_id;
    const file = packet.bounded_scope[0];
    h.put(file, 'delivered');
    return {
      milestone_id: packet.milestone_id,
      plan_version: packet.plan_version,
      status: 'DONE',
      changes_made: [file],
      verification_evidence: [
        { classification: 'OBSERVED', criterion: 'works', result: 'verified' },
      ],
      unresolved_unknowns: [],
      scope_deviations: [],
    };
  };
  const result = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(result.code, 0);
  assert.deepEqual(h.load().completed_milestones, ['a', 'b']);
  assert.deepEqual(h.load().milestones[1].verify, ['true']);
});
