import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/ntg-vnext.mjs';
import {
  LedgerKernel,
  computeDeliveredTreeDigest,
} from '../src/core/ledger-kernel.mjs';
import {
  LightweightLog,
  computeAcceptanceDigest,
  computeDiffDigest,
} from '../src/core/lightweight-log.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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
  const H = {
    caller: req.caller,
    verdict: 'ACCEPT',
    evidence_basis: ['checked files'],
    plan_version: req.plan_version,
    candidate_id_or_run_id: req.candidate_id_or_run_id,
    reviewed_diff_digest: req.reviewed_diff_digest,
    acceptance_criteria_digest: req.acceptance_criteria_digest,
  };
  const status = process.env.FAKE_HALO_STATUS || 'BLOCKED';
  let packet;
  switch (process.env.FAKE_HALO_MODE) {
    case 'revise-nested-accept':
      packet = { ...H, ok: true, verdict: 'REVISE', findings: ['needs work'], response: JSON.stringify(H) };
      break;
    case 'escalate-nested-accept':
      packet = { ...H, ok: true, verdict: 'ESCALATE', findings: ['needs design'], response: JSON.stringify(H) };
      break;
    case 'stale-nested-accept':
      packet = { ...H, ok: true, is_stale: true, response: JSON.stringify(H) };
      break;
    case 'wrong-version-nested-accept':
      packet = { ...H, ok: true, plan_version: 'wrong', response: JSON.stringify(H) };
      break;
    case 'wrong-digest-nested-accept':
      packet = { ...H, ok: true, reviewed_diff_digest: 'sha256:wrong', response: JSON.stringify(H) };
      break;
    case 'wrong-candidate-nested-accept':
      packet = { ...H, ok: true, candidate_id_or_run_id: 'other', response: JSON.stringify(H) };
      break;
    case 'revise-nested-object-accept':
      packet = { ...H, ok: true, verdict: 'REVISE', response: { response: H } };
      break;
    case 'failed-okfalse':
      packet = { ...H, ok: false, status, error: 'child failed' };
      break;
    case 'failed-stale':
      packet = { ...H, ok: true, status, is_stale: true };
      break;
    default:
      packet = { ...H, ok: true };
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
  const root = tempDir(t, 'ntg-gate13-native-');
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

async function setupDirect(t, { milestones = [step('a')], plan = {} } = {}) {
  const cwd = tempDir(t, 'ntg-gate13-direct-');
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
      return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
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

function smLedger(t, plan = smPlanWithScopes({ a: ['a.txt'] })) {
  const cwd = tempDir(t, 'ntg-gate13-sm-');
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
// R12-1 (N1): the outer receipt is authoritative over any nested response.

for (const [mode, status, shape] of [
  ['revise-nested-accept', 'REVISE', 'string-nested'],
  ['escalate-nested-accept', 'ESCALATE', 'string-nested'],
  ['revise-nested-object-accept', 'REVISE', 'object-nested'],
]) {
  test(`R12-1: native S outer ${status} with a ${shape} ACCEPT stops submit`, async t => {
    const h = await setupNativeDirect(t, { mode });
    await h.cli('begin', '--escalate');
    h.put('a.js', 'result');
    const result = await h.submit();
    assert.equal(result.code, 2);
    assert.equal(result.out.status, status);
    assert.equal(result.out.verified, false);
    assert.deepEqual(h.calls, []);
    const ledger = h.load();
    assert.equal(ledger.halo_reviews.a.verdict, status);
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.final_gate, null);
    assert.equal(ledger.current_milestone, null);
    assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, status);
  });
}

for (const [mode, pattern] of [
  ['stale-nested-accept', /STALE/i],
  ['wrong-version-nested-accept', /plan_version/i],
  ['wrong-digest-nested-accept', /STALE|digest/i],
  ['wrong-candidate-nested-accept', /STALE|candidate/i],
]) {
  test(`R12-1: native S ${mode} is refused, not replaced by nested ACCEPT`, async t => {
    const h = await setupNativeDirect(t, { mode });
    await h.cli('begin', '--escalate');
    h.put('a.js', 'result');
    h.put('.ntg/submission.json', report('a'));
    await assert.rejects(
      h.cli('submit', '--packet', h.path('.ntg/submission.json')),
      pattern
    );
    assert.deepEqual(h.calls, []);
    const ledger = h.load();
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.final_gate, null);
    assert.deepEqual(ledger.accepted_results, {});
    assert.equal(ledger.current_milestone, null);
  });
}

test('R12-1: native M outer REVISE with nested ACCEPT stops run --all and can resume', async t => {
  const h = await setupNativeDirect(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    track: 'M',
    mode: 'revise-nested-accept',
  });
  const result = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'REVISE');
  assert.equal(result.out.verified, false);
  assert.deepEqual(h.calls, []);
  const ledger = h.load();
  assert.equal(ledger.current_milestone, null);
  assert.deepEqual(ledger.accepted_results, {});
  assert.deepEqual(ledger.completed_milestones, []);
  assert.equal(ledger.final_gate, null);
  assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, 'REVISE');
  h.deps.env.FAKE_HALO_MODE = 'clean';
  const resumed = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(resumed.code, 0);
  assert.deepEqual(h.load().completed_milestones, ['a', 'b']);
});

for (const track of ['S', 'M']) {
  test(`R12-1: supplied ${track} outer REVISE with nested ACCEPT is not promoted`, async t => {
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
          verdict: 'REVISE',
          findings: ['needs work'],
          response: JSON.stringify(haloReview),
        },
        invokeZen: async req => {
          zenCalled = true;
          return zenPacket(req);
        },
      }),
      /REVISE|not 'ACCEPT'|failed/i
    );
    assert.equal(zenCalled, false);
    assert.deepEqual(ledger.accepted_results, {});
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.halo_reviews.a.verdict, 'REVISE');
    assert.throws(() => ledger.acceptMilestone({ cwd }));
  });
}

// ---------------------------------------------------------------------------
// R12-2 (L1): supplied Track L receipts inspect nested failure before
// acceptance, Zen escalation, or completion on both L branches.

function trackLFixture(t, { escalated }) {
  const cwd = tempDir(t, 'ntg-gate13-l1-');
  mkdirSync(join(cwd, '.ntg'));
  writeFileSync(join(cwd, 'a.txt'), 'delivered');
  const ledgerPath = join(cwd, '.ntg/ledger.json');
  const logPath = join(cwd, '.ntg/lightweight-runs.jsonl');
  let zenCalls = 0;
  const runner = new TrackRunner({
    cwd,
    ledgerPath,
    lightweightLog: new LightweightLog(logPath),
    invokeZen: async req => {
      zenCalls++;
      return {
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [
          { classification: 'OBSERVED', criterion: 'correct', result: 'verified' },
        ],
      };
    },
  });
  const bound = {
    caller: 'steamroller',
    milestone_id: 'a',
    candidate_id_or_run_id: 'a',
    reviewed_diff_digest: computeDiffDigest(['a.txt'], { cwd }),
    acceptance_criteria_digest: computeAcceptanceDigest(['correct']),
    plan_version: 'v1',
    evidence_basis: ['seen'],
    verdict: 'ACCEPT',
  };
  const run = haloReview => runner.runTrackL({
    runId: 'a',
    task: 'Implement a function',
    planVersion: 'v1',
    boundedScope: ['a.txt'],
    acceptanceCriteria: ['correct'],
    piledriverMode: 'never',
    workerResult: {
      status: 'READY',
      changes_made: ['a.txt'],
      verification_evidence: ['seen'],
    },
    haloReview,
    highRiskEscalation: escalated,
  });
  return { cwd, ledgerPath, logPath, run, bound, zenCalls: () => zenCalls };
}

for (const escalated of [false, true]) {
  for (const status of ['NEEDS_INSPECTION', 'BLOCKED']) {
    test(`R12-2: supplied L ${escalated ? 'escalated' : 'direct'} stops on response.response ${status}`, async t => {
      const h = trackLFixture(t, { escalated });
      const result = await h.run({
        ...h.bound,
        response: { response: { ...h.bound, status } },
      });
      assert.equal(result.status, status);
      assert.equal(result.verified, false);
      assert.equal(h.zenCalls(), 0);
      const rows = new LightweightLog(h.logPath).readAll();
      assert.equal(rows.at(-1).status, status);
      assert.equal(rows.at(-1).assurance_badge, undefined);
      assert.ok(!rows.at(-1).halo_review);
      assert.equal(existsSync(h.ledgerPath), false);
    });
  }
}

test('R12-2: supplied L clean nested ACCEPT still completes direct', async t => {
  const h = trackLFixture(t, { escalated: false });
  const result = await h.run({ ...h.bound, response: { response: h.bound } });
  assert.equal(result.record.status, 'COMPLETED');
  assert.equal(result.assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.equal(h.zenCalls(), 0);
});

// ---------------------------------------------------------------------------
// R12-3 (E1): a fresh begin after a failed Halo accepts the authorized
// change. The scope check must use the current attempt's scope, not the
// previous attempt's accepted bytes.

test('R12-3: direct M begin after a failed in-scope repair accepts the authorized edit', async t => {
  const h = await setupDirect(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    plan: { track: 'M' },
  });
  let haloBlocked = false;
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    assert.equal(role, 'strix-halo');
    if (haloBlocked) {
      return {
        ...packet,
        verdict: 'ACCEPT',
        evidence_basis: ['inspected'],
        status: 'BLOCKED',
        blockers: ['blocked'],
      };
    }
    return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
  };
  h.deps.invokeZen = req => ({
    ...zenPacket(req),
    verdict: 'NO-GO',
    repair_needs: 'repair a',
    repair_milestones: ['a'],
  });

  // Stage a and b; the integrated gate rejects a.
  await h.cli('begin', '--milestone', 'a');
  h.put('a.js', 'state 1');
  h.put('.ntg/sub-a.json', report('a'));
  assert.equal((await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a.json'))).code, 0);
  await h.cli('begin', '--milestone', 'b');
  h.put('b.js', 'b delivered');
  h.put('.ntg/sub-b.json', report('b'));
  const rejected = await h.cli('submit', '--milestone', 'b', '--packet', h.path('.ntg/sub-b.json'));
  assert.equal(rejected.code, 2);
  assert.deepEqual(h.load().repair_queue, ['a']);

  // Repair a, then fail its Halo review after changing the authorized file.
  assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);
  h.put('a.js', 'state 2');
  haloBlocked = true;
  h.put('.ntg/sub-a2.json', report('a'));
  const failed = await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a2.json'));
  assert.equal(failed.code, 2);
  assert.equal(failed.out.status, 'BLOCKED');
  const failedLedger = h.load();
  assert.equal(failedLedger.current_milestone, null);
  assert.equal(failedLedger.directSession('a').status, 'ABANDONED');
  assert.equal(failedLedger.directSession('a').failed_halo, true);

  // A fresh begin must accept the authorized repair, not the old bytes.
  const again = await h.cli('begin', '--milestone', 'a', '--escalate');
  assert.equal(again.code, 0);
  assert.equal(h.load().current_milestone, 'a');
  assert.equal(h.load().directSession('a').status, 'BEGUN');

  // The repair can continue and complete against the current attempt.
  haloBlocked = false;
  h.deps.invokeZen = req => zenPacket(req);
  h.put('a.js', 'state 3');
  h.put('.ntg/sub-a3.json', report('a'));
  const done = await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a3.json'));
  assert.equal(done.code, 0);
  assert.equal(done.out.global_completion.completed, true);
  assert.deepEqual(h.load().completed_milestones, ['a', 'b']);
});

test('R12-3: direct M second failed repair round also permits a fresh begin', async t => {
  const h = await setupDirect(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    plan: { track: 'M' },
  });
  let haloBlocked = false;
  let zenCalls = 0;
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    if (haloBlocked) {
      return {
        ...packet,
        verdict: 'ACCEPT',
        evidence_basis: ['inspected'],
        status: 'NEEDS_INSPECTION',
      };
    }
    return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
  };
  h.deps.invokeZen = req => {
    zenCalls++;
    if (zenCalls <= 2) {
      return {
        ...zenPacket(req),
        verdict: 'NO-GO',
        repair_needs: `repair round ${zenCalls}`,
        repair_milestones: ['a'],
      };
    }
    return zenPacket(req);
  };

  await h.cli('begin', '--milestone', 'a');
  h.put('a.js', 'state 1');
  h.put('.ntg/sub-a.json', report('a'));
  await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a.json'));
  await h.cli('begin', '--milestone', 'b');
  h.put('b.js', 'b delivered');
  h.put('.ntg/sub-b.json', report('b'));
  assert.equal((await h.cli('submit', '--milestone', 'b', '--packet', h.path('.ntg/sub-b.json'))).code, 2);

  // First repair: fail Halo after an authorized edit, then begin again.
  await h.cli('begin', '--milestone', 'a', '--escalate');
  h.put('a.js', 'state 2');
  haloBlocked = true;
  h.put('.ntg/sub-a2.json', report('a'));
  assert.equal((await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a2.json'))).code, 2);
  assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);

  // Second repair reaches the final gate, is rejected again, then fails Halo.
  haloBlocked = false;
  h.put('a.js', 'state 3');
  h.put('.ntg/sub-a3.json', report('a'));
  assert.equal((await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a3.json'))).code, 2);
  assert.equal(zenCalls, 2);
  assert.deepEqual(h.load().repair_queue, ['a']);
  assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);
  h.put('a.js', 'state 4');
  haloBlocked = true;
  h.put('.ntg/sub-a4.json', report('a'));
  assert.equal((await h.cli('submit', '--milestone', 'a', '--packet', h.path('.ntg/sub-a4.json'))).code, 2);
  const again = await h.cli('begin', '--milestone', 'a', '--escalate');
  assert.equal(again.code, 0);
  assert.equal(h.load().current_milestone, 'a');
});

test('R12-3: direct S retry after a failed Halo accepts the authorized edit', async t => {
  const h = await setupDirect(t);
  let haloBlocked = true;
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    if (haloBlocked) {
      return {
        ...packet,
        verdict: 'ACCEPT',
        evidence_basis: ['inspected'],
        status: 'BLOCKED',
      };
    }
    return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
  };
  await h.cli('begin', '--escalate');
  h.put('a.js', 'state 1');
  assert.equal((await h.submit()).code, 2);
  assert.equal(h.load().current_milestone, null);
  assert.equal((await h.cli('begin', '--escalate')).code, 0);
  haloBlocked = false;
  h.put('a.js', 'state 2');
  const done = await h.submit();
  assert.equal(done.code, 0);
  assert.equal(done.out.global_completion.completed, true);
});

// ---------------------------------------------------------------------------
// R12-4 (E2): recover after a new begin judges only the current attempt.

test('R12-4: recover after a new begin keeps the new observation and does not reuse attempt 1 BLOCKED', async t => {
  const h = await setupDirect(t);
  h.deps.invokeSpecialist = (role, packet) => ({
    ...packet,
    verdict: 'ACCEPT',
    evidence_basis: ['inspected'],
    status: 'BLOCKED',
    blockers: ['first attempt failed'],
  });
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  assert.equal((await h.submit()).code, 2);

  const failed = h.load();
  assert.equal(failed.evidence.a.failure_evidence[0].status, 'BLOCKED');
  // Make the ordering explicit instead of depending on wall-clock resolution.
  failed.evidence.a.failure_evidence[0].timestamp = '2000-01-01T00:00:00.000Z';
  failed.save(h.ledger);

  assert.equal((await h.cli('begin')).code, 0);
  const session2 = h.load().directSession('a');
  assert.equal(session2.status, 'BEGUN');
  assert.equal(session2.failed_halo, undefined);

  const recovered = await h.cli('recover', '--evidence', 'second supervisor ended');
  assert.equal(recovered.code, 0);
  const after = h.load();
  assert.equal(after.current_milestone, null);
  assert.equal(after.directSession('a').status, 'ABANDONED');
  assert.equal(after.directSession('a').failed_halo, undefined);
  const failures = after.evidence.a.failure_evidence;
  assert.equal(failures.length, 2);
  assert.equal(failures[0].status, 'BLOCKED');
  assert.equal(failures[1].status, 'INVOCATION_FAILURE');
  assert.equal(failures[1].evidence.detail, 'second supervisor ended');
  assert.match(after.next_action, /INVOCATION_FAILURE/);
  assert.doesNotMatch(after.next_action, /BLOCKED/);

  // The new observation survives reload and does not poison the next begin.
  assert.deepEqual(h.load().evidence.a.failure_evidence, failures);
  assert.equal((await h.cli('begin')).code, 0);
  assert.equal(h.load().directSession('a').failed_halo, undefined);
});

// ---------------------------------------------------------------------------
// R12-5 (N2): a failed child status with ok:false or is_stale:true follows
// the ordinary failed-status path: exit 2, actual status, release.

for (const [mode, status] of [
  ['failed-okfalse', 'BLOCKED'],
  ['failed-stale', 'NEEDS_INSPECTION'],
]) {
  test(`R12-5: native S ${mode} exits 2 with the child status and releases`, async t => {
    const h = await setupNativeDirect(t, { mode, status });
    await h.cli('begin', '--escalate');
    h.put('a.js', 'result');
    const result = await h.submit();
    assert.equal(result.code, 2);
    assert.equal(result.out.status, status);
    assert.equal(result.out.verified, false);
    assert.equal(result.out.halo_review.status, status);
    assert.deepEqual(h.calls, []);
    const ledger = h.load();
    assert.equal(ledger.current_milestone, null);
    assert.equal(ledger.directSession('a').status, 'ABANDONED');
    assert.equal(ledger.directSession('a').failed_halo, true);
    assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, status);
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.final_gate, null);
    assert.equal((await h.cli('begin', '--escalate')).code, 0);
  });
}

test('R12-5: native M failed status with ok:false exits 2 and releases', async t => {
  const h = await setupNativeDirect(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    track: 'M',
    mode: 'failed-okfalse',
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
  assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, 'BLOCKED');
  h.deps.env.FAKE_HALO_MODE = 'clean';
  const resumed = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(resumed.code, 0);
  assert.deepEqual(h.load().completed_milestones, ['a', 'b']);
});