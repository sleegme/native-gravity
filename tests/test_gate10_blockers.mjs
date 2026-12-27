import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/ntg-vnext.mjs';
import { expandScopeFiles, snapshotScope } from '../scripts/coverage.mjs';
import {
  InvariantViolationError,
  LedgerKernel,
  computeDeliveredTreeDigest,
  validatePlan,
} from '../src/core/ledger-kernel.mjs';
import {
  LightweightLog,
  computeAcceptanceDigest,
  computeDiffDigest,
} from '../src/core/lightweight-log.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const reply = value => ({ ok: true, response: JSON.stringify(value) });

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { chmodSync(join(dir, 'src'), 0o600); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writePlan(cwd, { milestones, goal = 'Update files', planVersion = 1, track, name = 'plan.json' } = {}) {
  const path = join(cwd, name);
  writeFileSync(path, JSON.stringify({
    goal,
    plan_version: planVersion,
    ...(track ? { track } : {}),
    ...(milestones !== undefined ? { milestones } : {}),
  }));
  return path;
}

function rawPlan(cwd, milestones, options = {}) {
  return writePlan(cwd, { milestones, ...options });
}

function trackLPlan(cwd, {
  id = 'a',
  scope = ['a.txt'],
  criteria = ['correct'],
  objective = 'Implement a function',
  planVersion = 1,
  name = 'plan.json',
} = {}) {
  return writePlan(cwd, {
    planVersion,
    name,
    milestones: [{
      id,
      objective,
      bounded_scope: scope,
      acceptance_criteria: criteria,
      non_goals: [],
      dependencies: [],
    }],
  });
}

function zenPacket(req) {
  return {
    milestone_id: req.milestone_id,
    plan_version: req.plan_version,
    result_ref: req.result_ref,
    verdict: 'GO',
    verification_evidence: (req.acceptance_criteria?.length ? req.acceptance_criteria : ['correct'])
      .map(criterion => ({ classification: 'OBSERVED', criterion, result: 'verified' })),
  };
}

function trackLDeps({ cwd, calls, onWorker, onHalo }) {
  return {
    handleSignals: false,
    runnerOptions: { coverageCwd: cwd },
    invokeRole(role, packet) {
      calls.push(role);
      const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      if (role === 'strix-halo') {
        onHalo?.({ cwd, req });
        return reply({ ...req, verdict: 'ACCEPT', evidence_basis: ['inspected'] });
      }
      const result = onWorker?.({ cwd, req }) ?? {
        status: 'READY', changes_made: [], verification_evidence: ['checked'],
      };
      return reply(result);
    },
    invokeZen(req) {
      calls.push('zen');
      return zenPacket(req);
    },
  };
}

function trackLCli(t, {
  plan,
  milestone,
  task = 'Implement a function',
  escalate = false,
  track = 'L',
  cwd: providedCwd,
  onWorker,
  onHalo,
} = {}) {
  const cwd = providedCwd ?? tempDir(t, 'ntg-gate11-l-');
  const ledger = join(cwd, 'ledger.json');
  const calls = [];
  const deps = trackLDeps({ cwd, calls, onWorker, onHalo });
  const argv = [
    'run', '--ledger', ledger, '--task', task,
    '--piledriver', 'never',
  ];
  if (track) argv.push('--track', track);
  if (plan !== undefined) argv.push('--plan', plan);
  if (milestone !== undefined) argv.push('--milestone', milestone);
  if (escalate) argv.push('--escalate');
  return {
    cwd,
    ledger,
    calls,
    deps,
    argv,
    run: () => main(argv, deps),
  };
}

function workerWrites(file) {
  return ({ cwd }) => {
    const full = join(cwd, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, 'delivered');
    return {
      status: 'READY',
      changes_made: [file],
      verification_evidence: ['checked'],
    };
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
  const cwd = tempDir(t, 'ntg-gate11-sm-');
  const ledger = new LedgerKernel(plan);
  const runner = new TrackRunner({
    ledger,
    cwd,
    lightweightLog: new LightweightLog(join(cwd, 'lightweight-runs.jsonl')),
  });
  return { cwd, ledger, runner };
}

async function stageMilestone(ledger, runner, cwd, id, { remove = false, file = null } = {}) {
  const target = file ?? `${id}.txt`;
  if (remove) {
    mkdirSync(dirname(join(cwd, target)), { recursive: true });
    writeFileSync(join(cwd, target), 'old');
  }
  const contract = ledger.delegate(id, { cwd });
  if (remove) rmSync(join(cwd, target));
  else writeFileSync(join(cwd, target), id);
  const treeDigest = computeDeliveredTreeDigest(contract.bounded_scope, { cwd });
  const { candidate_record: candidate } = ledger.receiveCandidate({
    milestone_id: id,
    plan_version: contract.plan_version,
    status: 'DONE',
    changes_made: [target],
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
  await runner.verifyTrackSMCandidate({
    track: 'M',
    milestoneId: id,
    contract,
    candidate,
    haloReview,
  });
  ledger.acceptMilestone({ cwd });
}

function finalGo(request) {
  return {
    milestone_id: '@final',
    plan_version: request.plan_version,
    result_ref: request.result_ref,
    verdict: 'GO',
    verification_evidence: [
      { classification: 'OBSERVED', criterion: '[a] correct', result: 'checked' },
      { classification: 'OBSERVED', criterion: '[b] correct', result: 'checked' },
    ],
  };
}

function replaceDirectoryWithFile(cwd, mode = 'readable') {
  rmdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src'), 'unexpected content');
  if (mode === '0200') chmodSync(join(cwd, 'src'), 0o200);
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
// R10-1: a planless reserved milestone id must be refused before provider
// calls and before any ledger write, including when an earlier planless
// escalation already created a valid ledger.

for (const id of ['__proto__', 'constructor', 'prototype']) {
  test(`R10-1: planless ${id} on an existing ledger is refused before work and leaves bytes/mtime intact`, async t => {
    const cwd = tempDir(t, 'ntg-gate11-r101-existing-');
    const first = trackLCli(t, {
      cwd,
      milestone: 'a',
      escalate: true,
      onWorker: workerWrites('a.txt'),
    });
    const firstResult = await first.run();
    assert.equal(firstResult.code, 0);
    assert.equal(firstResult.out.assurance_badge, 'ZEN_DURABLE');
    assert.deepEqual(LedgerKernel.load(first.ledger).completed_milestones, ['a']);

    const before = readFileSync(first.ledger);
    const mtimeBefore = statSync(first.ledger).mtimeMs;
    const second = trackLCli(t, {
      cwd,
      milestone: id,
      escalate: true,
      onWorker: workerWrites('b.txt'),
    });
    const result = await second.run();
    assert.equal(result.code, 2);
    assert.equal(result.out.status, 'BLOCKED');
    assert.equal(result.out.assurance_badge, undefined);
    assert.equal(result.out.results[0].verified, false);
    assert.match(result.out.results[0].blockers[0], /reserved/i);
    assert.deepEqual(second.calls, []);
    assert.deepEqual(readFileSync(first.ledger), before);
    assert.equal(statSync(first.ledger).mtimeMs, mtimeBefore);
    assert.deepEqual(LedgerKernel.load(first.ledger).completed_milestones, ['a']);
  });

  test(`R10-1: planless ${id} is refused for lightweight L before any provider or ledger`, async t => {
    const h = trackLCli(t, {
      milestone: id,
      onWorker: workerWrites('a.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 2);
    assert.equal(out.status, 'BLOCKED');
    assert.equal(out.results[0].verified, false);
    assert.match(out.results[0].blockers[0], /reserved/i);
    assert.deepEqual(h.calls, []);
    assert.equal(existsSync(h.ledger), false);
  });
}

test('R10-1: resume-style run --all refuses a planless reserved milestone without touching the ledger', async t => {
  const cwd = tempDir(t, 'ntg-gate11-r101-resume-');
  const first = trackLCli(t, {
    cwd,
    milestone: 'a',
    escalate: true,
    onWorker: workerWrites('a.txt'),
  });
  assert.equal((await first.run()).code, 0);
  const before = readFileSync(first.ledger);
  const mtimeBefore = statSync(first.ledger).mtimeMs;
  const calls = [];
  const deps = trackLDeps({ cwd, calls, onWorker: workerWrites('b.txt') });
  const result = await main([
    'run', '--ledger', first.ledger, '--all', '--task', 'Implement a function',
    '--piledriver', 'never', '--milestone', '__proto__',
  ], deps);
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.deepEqual(calls, []);
  assert.deepEqual(readFileSync(first.ledger), before);
  assert.equal(statSync(first.ledger).mtimeMs, mtimeBefore);
  assert.deepEqual(LedgerKernel.load(first.ledger).completed_milestones, ['a']);
});

test('R10-1: kernel refuses reserved ids appended through the public API or raw push before save', async t => {
  const cwd = tempDir(t, 'ntg-gate11-r101-kernel-');
  const ledger = new LedgerKernel({
    goal: 'Update files',
    milestones: [{
      id: 'a', objective: 'Implement a', bounded_scope: ['a.txt'],
      acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
    }],
  });
  assert.throws(
    () => validatePlan({
      goal: 'Update files',
      milestones: [{ id: 'prototype', objective: 'bad', bounded_scope: ['b.txt'], acceptance_criteria: ['correct'] }],
    }),
    error => error instanceof InvariantViolationError && /reserved/i.test(error.message)
  );
  for (const id of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => ledger.appendMilestone({
        id, objective: 'bad', bounded_scope: ['b.txt'], acceptance_criteria: ['correct'],
      }),
      error => error instanceof InvariantViolationError && /reserved/i.test(error.message)
    );
  }
  ledger.milestones.push({
    id: 'constructor', objective: 'bad', bounded_scope: ['b.txt'],
    acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
  });
  const path = join(cwd, 'ledger.json');
  assert.throws(
    () => ledger.save(path),
    error => error instanceof InvariantViolationError && /reserved/i.test(error.message)
  );
  assert.equal(existsSync(path), false);
});

// ---------------------------------------------------------------------------
// R10-2: a Halo receipt whose child status is a failure is a failed review on
// every route. It must never reach Zen, acceptance, or completion.

const FAILED_STATUSES = [
  'BLOCKED',
  'NEEDS_INSPECTION',
  'NEEDS_DEEP',
  'REROUTE_REQUIRED',
  'FAILED',
  'ERROR',
  'COMPLETED',
  'INVALID_WORKER_RESULT',
  'NO-GO',
  'CANCELLED',
  'CANCELED',
  'PLANNING_COMPLETED',
];

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  for (const status of FAILED_STATUSES) {
    test(`R10-2: native L ${status} is a failed review on ${branch}`, async t => {
      const cwd = tempDir(t, 'ntg-gate11-r102-l-');
      writeFileSync(join(cwd, 'a.txt'), 'old');
      const plan = trackLPlan(cwd, { scope: ['a.txt'] });
      const h = trackLCli(t, {
        cwd,
        plan,
        milestone: 'a',
        escalate,
        onWorker: workerWrites('a.txt'),
        onHalo: ({ req }) => { req.status = status; },
      });
      const { code, out } = await h.run();
      assert.equal(code, 2);
      assert.equal(out.status, status);
      assert.equal(out.results[0].verified, false);
      assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
      assert.equal(existsSync(h.ledger), false);
    });
  }

  for (const status of [undefined, 'done', 'DONE', 'READY']) {
    test(`R10-2: ${status === undefined ? 'status-less' : status} ACCEPT still succeeds on ${branch}`, async t => {
      const cwd = tempDir(t, 'ntg-gate11-r102-control-');
      writeFileSync(join(cwd, 'a.txt'), 'old');
      const plan = trackLPlan(cwd, { scope: ['a.txt'] });
      const h = trackLCli(t, {
        cwd,
        plan,
        milestone: 'a',
        escalate,
        onWorker: workerWrites('a.txt'),
        onHalo: ({ req }) => { if (status !== undefined) req.status = status; },
      });
      const { code, out } = await h.run();
      assert.equal(code, 0);
      assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
      assert.deepEqual(h.calls, escalate ? ['bobcat', 'strix-halo', 'zen'] : ['bobcat', 'strix-halo']);
    });
  }
}

const step = (id, fields = {}) => ({
  id, objective: `Implement ${id}`, bounded_scope: [`${id}.js`], acceptance_criteria: ['works'],
  ...fields,
});

async function setupDirect(t, { milestones = [step('a')], plan = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate11-direct-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const path = file => join(cwd, file);
  const put = (file, value) => writeFileSync(path(file), typeof value === 'string' ? value : JSON.stringify(value));
  mkdirSync(path('.ntg'));
  const ledger = path('.ntg/ledger.json');
  const approved = { goal: 'Deliver', track: milestones.length > 1 ? 'M' : 'S', milestones, ...plan };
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
      return {
        milestone_id: req.milestone_id, plan_version: req.plan_version, result_ref: req.result_ref,
        verdict: 'GO', verification_evidence: req.contract.acceptance_criteria.map(criterion =>
          ({ classification: 'OBSERVED', criterion, result: 'verified' })),
      };
    },
  };
  const cli = (action, ...args) => main([action, '--ledger', ledger, ...args], deps);
  await cli('init', '--plan', path('plan.json'));
  return {
    cwd, path, put, ledger, deps, calls,
    cli,
    load: () => LedgerKernel.load(ledger),
  };
}

function submitPacket(h) {
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', {
    changes_made: ['a.js'],
    verification_evidence: [
      { classification: 'OBSERVED', criterion: 'works', result: 'checked' },
    ],
  });
  return h.cli('submit', '--packet', h.path('.ntg/submission.json'));
}

for (const status of ['BLOCKED', 'NEEDS_INSPECTION']) {
  test(`R10-2: native S ${status} receipt stops submit with 2 and no Zen/acceptance`, async t => {
    const h = await setupDirect(t);
    h.deps.invokeSpecialist = (role, packet) => {
      h.calls.push(role);
      return {
        ...packet,
        verdict: 'ACCEPT',
        evidence_basis: ['inspected'],
        status,
        blockers: ['blocked'],
      };
    };
    await h.cli('begin', '--escalate');
    const result = await submitPacket(h);
    assert.equal(result.code, 2);
    assert.equal(result.out.status, status);
    assert.equal(result.out.verified, false);
    assert.deepEqual(h.calls, ['strix-halo']);
    const loaded = h.load();
    assert.deepEqual(loaded.completed_milestones, []);
    assert.equal(loaded.halo_reviews.a, undefined);
    assert.equal(loaded.final_gate, null);
  });
}

test('R10-2: direct invokeRole native Halo failure never reaches Zen', async t => {
  const h = await setupDirect(t);
  h.deps.invokeSpecialist = null;
  h.deps.invokeRole = (role, packet) => {
    h.calls.push(role);
    const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
    assert.equal(role, 'strix-halo');
    return reply({
      ...req,
      verdict: 'ACCEPT',
      evidence_basis: ['inspected'],
      status: 'NEEDS_INSPECTION',
      blockers: ['needs inspection'],
    });
  };
  await h.cli('begin', '--escalate');
  const result = await submitPacket(h);
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'NEEDS_INSPECTION');
  assert.equal(result.out.verified, false);
  assert.deepEqual(h.calls, ['strix-halo']);
  assert.deepEqual(h.load().completed_milestones, []);
  assert.equal(h.load().halo_reviews.a, undefined);
});

for (const track of ['S', 'M']) {
  for (const status of ['BLOCKED', 'NEEDS_INSPECTION']) {
    test(`R10-2: supplied ${status} receipt cannot advance Track ${track} or reach Zen`, async t => {
      const plan = track === 'M'
        ? smPlanWithScopes({ a: ['a.txt'], b: ['b.txt'] })
        : {
            goal: 'Deliver bounded artifacts',
            track: 'S',
            plan_version: 'v1',
            milestones: [{
              id: 'a', objective: 'Implement a', bounded_scope: ['a.txt'],
              acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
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
          haloReview: { ...haloReview, status },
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
      if (track === 'M') {
        assert.throws(() => ledger.acceptMilestone({ cwd }));
        assert.deepEqual(ledger.accepted_results, {});
      }
    });
  }
}

test('R10-2: invoked native failed Halo cannot stage Track M or reach Zen', async t => {
  const { cwd, ledger, runner } = smLedger(t);
  const { contract, candidate } = prepareCandidate(ledger, cwd, 'a');
  let zenCalled = false;
  await assert.rejects(
    runner.verifyTrackSMCandidate({
      track: 'M',
      milestoneId: 'a',
      contract,
      candidate,
      requireHalo: true,
      invokeHalo: async req => ({
        ...req,
        verdict: 'ACCEPT',
        evidence_basis: ['inspected'],
        status: 'BLOCKED',
        blockers: ['blocked'],
      }),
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
});

// ---------------------------------------------------------------------------
// R10-3: a scope entry that names a directory (trailing slash) but resolves to
// a regular file must be unreadable, never an unchanged empty-map digest.

for (const mode of ['readable', '0200']) {
  test(`R10-3: directory scope replaced by a ${mode} regular file is unreadable in expansion and digests`, async t => {
    const cwd = tempDir(t, 'ntg-gate11-r103-direct-');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
    rmSync(join(cwd, 'src', 'c.txt'));
    replaceDirectoryWithFile(cwd, mode);
    const expanded = expandScopeFiles(['src/'], { cwd });
    assert.deepEqual(expanded.files, []);
    assert.deepEqual(expanded.missing, []);
    assert.deepEqual(expanded.unreadable, ['src/']);
    const snap = snapshotScope(['src/'], { cwd });
    assert.deepEqual(snap.files, {});
    assert.deepEqual(snap.unreadable, ['src/']);
    assert.equal(computeDiffDigest(['src/'], { cwd }), null);
    assert.throws(() => computeDeliveredTreeDigest(['src/'], { cwd }), /unreadable/i);
  });

  for (const escalate of [false, true]) {
    const branch = escalate ? 'Zen escalation' : 'lightweight';
    test(`R10-3: ${mode} replacement during Halo is STALE on ${branch}`, async t => {
      const cwd = tempDir(t, 'ntg-gate11-r103-l-');
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
      const plan = trackLPlan(cwd, { scope: ['src/'] });
      const h = trackLCli(t, {
        cwd,
        plan,
        milestone: 'a',
        escalate,
        onWorker: ({ cwd: workDir }) => {
          rmSync(join(workDir, 'src', 'c.txt'));
          return {
            status: 'READY', changes_made: ['src/c.txt'], verification_evidence: ['checked'],
          };
        },
        onHalo: () => replaceDirectoryWithFile(cwd, mode),
      });
      await assert.rejects(h.run(), /STALE/);
      assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
      assert.equal(existsSync(h.ledger), false);
    });
  }

  test(`R10-3: integrated M rejects ${mode} replacement before final GO`, async t => {
    const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
    const { cwd, ledger, runner } = smLedger(t, plan);
    await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
    await stageMilestone(ledger, runner, cwd, 'b');
    const request = ledger.finalGateRequest(cwd);
    replaceDirectoryWithFile(cwd, mode);
    assert.throws(() => ledger.recordFinalGate(finalGo(request), cwd), /unreadable/i);
    assert.equal(ledger.final_gate, null);
    assert.deepEqual(ledger.completed_milestones, []);
  });

  test(`R10-3: integrated M reload rejects ${mode} replacement after a clean GO`, async t => {
    const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
    const { cwd, ledger, runner } = smLedger(t, plan);
    await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
    await stageMilestone(ledger, runner, cwd, 'b');
    ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
    const ledgerPath = join(cwd, 'ledger.json');
    ledger.save(ledgerPath);
    replaceDirectoryWithFile(cwd, mode);
    assert.throws(
      () => LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }),
      /unreadable/i
    );
  });
}

test('R10-3: a genuine accepted deletion still completes after reload', async t => {
  const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
  await stageMilestone(ledger, runner, cwd, 'b');
  ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);
  assert.equal(LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }).completed, true);
});

test('R10-3: scope without a trailing slash still hashes the replacement bytes as changed content', async t => {
  const cwd = tempDir(t, 'ntg-gate11-r103-noslash-');
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
  rmSync(join(cwd, 'src', 'c.txt'));
  replaceDirectoryWithFile(cwd, 'readable');
  const expanded = expandScopeFiles(['src'], { cwd });
  assert.deepEqual(expanded.files, ['src']);
  assert.deepEqual(expanded.unreadable, []);
  const snap = snapshotScope(['src'], { cwd });
  assert.deepEqual(Object.keys(snap.files), ['src']);
  assert.notEqual(computeDiffDigest(['src'], { cwd }), null);
  assert.notEqual(
    computeDiffDigest(['src'], { cwd }),
    'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'
  );
});