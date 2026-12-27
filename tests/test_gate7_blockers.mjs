import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { main, runCli } from '../scripts/ntg-vnext.mjs';
import { runNtgCommand } from '../scripts/ntg-command.mjs';
import { buildHaloReviewRequest } from '../src/harness/role-directives.mjs';
import {
  expandScopeFiles,
  snapshotScope,
} from '../scripts/coverage.mjs';
import {
  LedgerKernel,
  StaleVerdictError,
  computeDeliveredTreeDigest,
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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
      return {
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [
          { classification: 'OBSERVED', criterion: 'correct', result: 'checked' },
        ],
      };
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
  const cwd = providedCwd ?? tempDir(t, 'ntg-gate7-l-');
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

// ---------------------------------------------------------------------------
// R6-1: an explicitly supplied blank/unresolvable --plan must not become
// intentional planless execution.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R6-1: empty --plan refuses before worker on ${branch}`, async t => {
    const h = trackLCli(t, {
      plan: '',
      milestone: 'a',
      escalate,
      onWorker: workerWrites('b.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 2);
    assert.equal(out.status, 'BLOCKED');
    assert.equal(out.assurance_badge, undefined);
    assert.deepEqual(h.calls, []);
    assert.equal(out.results[0].verified, false);
    assert.match(out.results[0].blockers[0], /blank/i);
    assert.equal(existsSync(h.ledger), false);
  });

  test(`R6-1: whitespace --plan refuses before worker on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate7-ws-missing-');
    const h = trackLCli(t, {
      cwd,
      plan: '   ',
      milestone: 'a',
      escalate,
      onWorker: workerWrites('b.txt'),
    });
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      const { code, out } = await h.run();
      assert.equal(code, 2);
      assert.equal(out.status, 'BLOCKED');
      assert.equal(out.assurance_badge, undefined);
      assert.deepEqual(h.calls, []);
      assert.equal(out.results[0].verified, false);
      assert.match(out.results[0].blockers[0], /blank/i);
      assert.equal(existsSync(h.ledger), false);
    } finally {
      process.chdir(previous);
    }
  });
}

test('R6-1: blank --plan refuses before any ledger write without --track', async t => {
  const h = trackLCli(t, {
    plan: '',
    milestone: 'a',
    track: null,
    onWorker: workerWrites('b.txt'),
  });
  const { code, out } = await h.run();
  assert.equal(code, 2);
  assert.equal(out.status, 'BLOCKED');
  assert.equal(out.assurance_badge, undefined);
  assert.deepEqual(h.calls, []);
  assert.equal(out.results[0].verified, false);
  assert.equal(existsSync(h.ledger), false);
});

test('R6-1: missing whitespace --plan with no such file refuses as blank', async t => {
  const cwd = tempDir(t, 'ntg-gate7-blank-file-');
  const h = trackLCli(t, {
    cwd,
    plan: '   ',
    milestone: 'a',
    onWorker: workerWrites('b.txt'),
  });
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const { code, out } = await h.run();
    assert.equal(code, 2);
    assert.equal(out.status, 'BLOCKED');
    assert.deepEqual(h.calls, []);
    assert.equal(out.results[0].verified, false);
    assert.match(out.results[0].blockers[0], /blank/i);
  } finally {
    process.chdir(previous);
  }
});

test('R6-1: valid JSON plan without milestones refuses a requested milestone', async t => {
  const cwd = tempDir(t, 'ntg-gate7-empty-plan-');
  const plan = writePlan(cwd, { milestones: undefined });
  const h = trackLCli(t, {
    plan,
    milestone: 'a',
    onWorker: workerWrites('b.txt'),
  });
  const { code, out } = await h.run();
  assert.equal(code, 2);
  assert.equal(out.status, 'BLOCKED');
  assert.deepEqual(h.calls, []);
  assert.equal(out.results[0].verified, false);
  assert.match(out.results[0].blockers[0], /milestone 'a'.*not found/i);
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R6-1: valid matching plan still completes on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate7-plan-');
    const plan = trackLPlan(cwd);
    const write = workerWrites('a.txt');
    let workerReq;
    const h = trackLCli(t, {
      plan,
      milestone: 'a',
      escalate,
      onWorker: ({ cwd: workDir, req }) => {
        workerReq = req;
        return write({ cwd: workDir });
      },
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
    assert.deepEqual(h.calls, escalate ? ['bobcat', 'strix-halo', 'zen'] : ['bobcat', 'strix-halo']);
    assert.deepEqual(workerReq.bounded_scope, ['a.txt']);
    assert.deepEqual(workerReq.acceptance_criteria, ['correct']);
  });

  test(`R6-1: omitted --plan still completes planless on ${branch}`, async t => {
    const h = trackLCli(t, {
      task: 'Implement a function in doc.txt',
      escalate,
      onWorker: workerWrites('doc.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
  });
}

// ---------------------------------------------------------------------------
// R6-2: EACCES from stat/scandir/open must mark the path unreadable, never
// absent, both for exact-file and directory scopes.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  for (const [label, scope, file] of [
    ['file', ['src/c.txt'], 'src/c.txt'],
    ['directory', ['src/'], 'src/c.txt'],
  ]) {
    test(`R6-2: ${label} behind mode-000 parent blocks ${branch} before review`, async t => {
      const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate7-eacces-'));
      const plan = trackLPlan(cwd, { scope });
      let fd;
      let full;
      t.after(() => {
        if (full) {
          try { chmodSync(dirname(full), 0o700); } catch {}
          try { chmodSync(full, 0o600); } catch {}
        }
        if (fd !== undefined) {
          try { closeSync(fd); } catch {}
        }
        rmSync(cwd, { recursive: true, force: true });
      });
      const h = trackLCli(t, {
        cwd,
        plan,
        milestone: 'a',
        escalate,
        onWorker: ({ cwd: workDir }) => {
          full = join(workDir, file);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, 'original');
          fd = openSync(full, 'r+');
          chmodSync(full, 0o200);
          chmodSync(dirname(full), 0o000);
          return {
            status: 'READY',
            changes_made: [file],
            verification_evidence: ['checked'],
          };
        },
        onHalo: () => {
          // Descriptor opened before chmod still writes through the denied path.
          ftruncateSync(fd, 0);
          writeSync(fd, 'new bytes', 0);
        },
      });
      const { code, out } = await h.run();
      assert.equal(code, 2);
      assert.equal(out.status, 'BLOCKED');
      assert.equal(out.assurance_badge, undefined);
      assert.deepEqual(h.calls, ['bobcat']);
      assert.equal(existsSync(h.ledger), false);
    });
  }
}

test('R6-2: stat/scandir EACCES marks scope entries unreadable', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate7-eacces-direct-'));
  mkdirSync(join(cwd, 'src'));
  const file = join(cwd, 'src', 'c.txt');
  writeFileSync(file, 'original');
  const fd = openSync(file, 'r+');
  chmodSync(file, 0o200);
  chmodSync(join(cwd, 'src'), 0o000);
  t.after(() => {
    try { chmodSync(join(cwd, 'src'), 0o700); } catch {}
    try { chmodSync(file, 0o600); } catch {}
    try { closeSync(fd); } catch {}
    rmSync(cwd, { recursive: true, force: true });
  });

  const exact = expandScopeFiles(['src/c.txt'], { cwd });
  assert.deepEqual(exact.files, []);
  assert.deepEqual(exact.unreadable, ['src/c.txt']);
  const directory = expandScopeFiles(['src/'], { cwd });
  assert.deepEqual(directory.files, []);
  assert.deepEqual(directory.unreadable, ['src']);

  for (const scope of [['src/c.txt'], ['src/']]) {
    const snap = snapshotScope(scope, { cwd });
    assert.deepEqual(snap.files, {});
    assert.ok(snap.unreadable.length > 0);
    assert.equal(computeDiffDigest(scope, { cwd }), null);
    assert.throws(() => computeDeliveredTreeDigest(scope, { cwd }), /unreadable/i);
  }
});

for (const [label, scope, file] of [
  ['file', ['src/c.txt'], 'src/c.txt'],
  ['directory', ['src/'], 'src/c.txt'],
]) {
  test(`R6-2: ${label} write through descriptor after Zen fails global completion on reload`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate7-eacces-zen-'));
    const plan = trackLPlan(cwd, { scope });
    let fd;
    let full;
    t.after(() => {
      if (full) {
        try { chmodSync(dirname(full), 0o700); } catch {}
        try { chmodSync(full, 0o600); } catch {}
      }
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
      rmSync(cwd, { recursive: true, force: true });
    });
    const h = trackLCli(t, {
      cwd,
      plan,
      milestone: 'a',
      escalate: true,
      onWorker: ({ cwd: workDir }) => {
        full = join(workDir, file);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, 'delivered');
        fd = openSync(full, 'r+');
        return {
          status: 'READY',
          changes_made: [file],
          verification_evidence: ['checked'],
        };
      },
    });
    const { code } = await h.run();
    assert.equal(code, 0);

    chmodSync(full, 0o200);
    chmodSync(dirname(full), 0o000);
    ftruncateSync(fd, 0);
    writeSync(fd, 'after Zen', 0);

    assert.throws(
      () => LedgerKernel.load(h.ledger).declareGlobalCompletion({ cwd }),
      /unreadable/i
    );
  });
}

test('R6-2: requireFiles fingerprint returns null for an inaccessible reported file', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate7-require-files-'));
  mkdirSync(join(cwd, 'src'));
  const file = join(cwd, 'src', 'c.txt');
  writeFileSync(file, 'original');
  const fd = openSync(file, 'r+');
  chmodSync(file, 0o200);
  chmodSync(join(cwd, 'src'), 0o000);
  t.after(() => {
    try { chmodSync(join(cwd, 'src'), 0o700); } catch {}
    try { chmodSync(file, 0o600); } catch {}
    try { closeSync(fd); } catch {}
    rmSync(cwd, { recursive: true, force: true });
  });

  assert.equal(computeDiffDigest(['src/c.txt'], { cwd, requireFiles: true }), null);
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R6-2: readable exact-file scope still completes on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate7-plan-');
    const plan = trackLPlan(cwd, { scope: ['a.txt'] });
    const h = trackLCli(t, {
      plan,
      milestone: 'a',
      escalate,
      onWorker: workerWrites('a.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
  });

  test(`R6-2: readable directory scope still completes on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate7-plan-');
    const plan = trackLPlan(cwd, { scope: ['src/'] });
    const h = trackLCli(t, {
      plan,
      milestone: 'a',
      escalate,
      onWorker: workerWrites('src/c.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
  });
}

// ---------------------------------------------------------------------------
// R6-3: integrated final-gate validation and global completion must reject a
// current fingerprint that cannot be read, including after reload.

function smPlan(ids = ['a', 'b']) {
  return {
    goal: 'Deliver bounded artifacts',
    track: 'M',
    plan_version: 'v1',
    decision_invariants: [],
    milestones: ids.map((id, index) => ({
      id,
      objective: `Implement ${id}`,
      bounded_scope: [`${id}.txt`],
      acceptance_criteria: ['correct'],
      non_goals: [],
      dependencies: index ? [ids[index - 1]] : [],
    })),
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

function smLedger(t, plan = smPlan()) {
  const cwd = tempDir(t, 'ntg-gate7-sm-');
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

function makeUnreadable(t, cwd, contents = 'unexpected') {
  const file = join(cwd, 'a.txt');
  writeFileSync(file, contents);
  chmodSync(file, 0o200);
  t.after(() => {
    try { chmodSync(file, 0o600); } catch {}
  });
  return file;
}

test('R6-3: unreadable recreation before final GO rejects recordFinalGate', async t => {
  const { cwd, ledger, runner } = smLedger(t);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true });
  await stageMilestone(ledger, runner, cwd, 'b');
  const request = ledger.finalGateRequest(cwd);
  const go = finalGo(request);

  makeUnreadable(t, cwd);
  assert.equal(computeDiffDigest(['a.txt'], { cwd }), null);
  assert.throws(() => computeDeliveredTreeDigest(['a.txt'], { cwd }), /unreadable/i);
  assert.throws(() => ledger.recordFinalGate(go, cwd), /unreadable/i);
  assert.equal(ledger.final_gate, null);
  assert.deepEqual(ledger.completed_milestones, []);
});

test('R6-3: unreadable recreation after final GO fails global completion on reload', async t => {
  const { cwd, ledger, runner } = smLedger(t);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true });
  await stageMilestone(ledger, runner, cwd, 'b');
  const request = ledger.finalGateRequest(cwd);
  ledger.recordFinalGate(finalGo(request), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);

  const file = makeUnreadable(t, cwd);
  const reloaded = LedgerKernel.load(ledgerPath);
  assert.throws(() => reloaded.declareGlobalCompletion({ cwd }), /unreadable/i);
  assert.throws(() => reloaded.finalGateRequest(cwd), /unreadable/i);

  // Restoring readability exposes the unexpected file as ordinary drift.
  chmodSync(file, 0o600);
  assert.throws(
    () => LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }),
    /changed outside the active scope/i
  );
});

test('R6-3: unchanged accepted deletion still completes after final GO and reload', async t => {
  const { cwd, ledger, runner } = smLedger(t);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true });
  await stageMilestone(ledger, runner, cwd, 'b');
  const request = ledger.finalGateRequest(cwd);
  ledger.recordFinalGate(finalGo(request), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);

  const result = LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd });
  assert.equal(result.completed, true);
  assert.deepEqual(result.completed_milestones, ['a', 'b']);
});

test('R6-3: standalone digest still rejects the same unreadable file', async t => {
  const { cwd, ledger, runner } = smLedger(t);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true });
  await stageMilestone(ledger, runner, cwd, 'b');
  ledger.finalGateRequest(cwd);
  makeUnreadable(t, cwd);
  assert.equal(computeDiffDigest(['a.txt'], { cwd }), null);
  assert.throws(() => computeDeliveredTreeDigest(['a.txt'], { cwd }), StaleVerdictError);
});

// ---------------------------------------------------------------------------
// R8-1: the packaged helper must preserve an explicitly supplied --plan.

function captureNtgCommand(argv) {
  const calls = [];
  const code = runNtgCommand(argv, {
    vnextScript: '/tmp/ntg-vnext-under-test.mjs',
    env: {},
    stdio: 'pipe',
    spawnSync(command, args, options) {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  });
  return { code, calls };
}

const vnextArgs = call => call.args.slice(1);

test('R8-1: helper run forwards blank, missing and valid --plan values exactly', t => {
  const cwd = tempDir(t, 'ntg-gate9-helper-args-');
  const valid = trackLPlan(cwd);
  for (const plan of ['', '   ', join(cwd, 'missing.json'), valid]) {
    const ledger = join(cwd, 'ledger.json');
    const { code, calls } = captureNtgCommand([
      'run', '--ledger', ledger, '--plan', plan, '--track', 'L', '--milestone', 'a',
    ]);
    assert.equal(code, 0);
    assert.deepEqual(vnextArgs(calls[0]), [
      'run', '--ledger', ledger, '--plan', plan, '--track', 'L', '--milestone', 'a',
    ]);
  }
});

test('R8-1: helper resume forwards --plan to the run invocation', t => {
  const cwd = tempDir(t, 'ntg-gate9-helper-resume-');
  const plan = trackLPlan(cwd);
  const ledger = join(cwd, 'ledger.json');
  const { code, calls } = captureNtgCommand(['resume', '--ledger', ledger, '--plan', plan]);
  assert.equal(code, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(vnextArgs(calls[1]), [
    'run', '--ledger', ledger, '--all', '--plan', plan,
  ]);
});

test('R8-1: helper-forwarded blank and missing plans refuse before any provider', async t => {
  const cwd = tempDir(t, 'ntg-gate9-helper-e2e-');
  for (const [index, plan] of ['', join(cwd, 'missing.json')].entries()) {
    const ledger = join(cwd, `ledger-${index}.json`);
    const { calls } = captureNtgCommand([
      'run', '--ledger', ledger, '--plan', plan, '--track', 'L', '--milestone', 'a',
    ]);
    const providerCalls = [];
    const result = await main(
      vnextArgs(calls[0]),
      trackLDeps({ cwd, calls: providerCalls, onWorker: workerWrites('b.txt') })
    );
    assert.equal(result.code, 2);
    assert.equal(result.out.status, 'BLOCKED');
    assert.deepEqual(providerCalls, []);
    assert.equal(existsSync(ledger), false);
  }
});

test('R8-1: helper-forwarded valid plan keeps scope enforcement', async t => {
  const cwd = tempDir(t, 'ntg-gate9-helper-valid-');
  const plan = trackLPlan(cwd);
  const ledger = join(cwd, 'ledger.json');
  const { calls } = captureNtgCommand([
    'run', '--ledger', ledger, '--plan', plan, '--track', 'L', '--milestone', 'a',
  ]);
  const providerCalls = [];
  const result = await main(
    vnextArgs(calls[0]),
    trackLDeps({ cwd, calls: providerCalls, onWorker: workerWrites('b.txt') })
  );
  assert.equal(result.code, 2);
  assert.deepEqual(providerCalls, ['bobcat']);
});

// ---------------------------------------------------------------------------
// R8-2: malformed supplied plans and blank milestones must be structured
// refusals, not exceptions or silent planless execution.

function writeRawPlan(cwd, contents, name = 'plan.json') {
  const path = join(cwd, name);
  writeFileSync(path, contents);
  return path;
}

for (const [label, contents] of [
  ['object milestones', JSON.stringify({ goal: 'Update files', plan_version: 1, milestones: {} })],
  ['null milestone entry', JSON.stringify({ goal: 'Update files', plan_version: 1, milestones: [null] })],
]) {
  test(`R8-2: ${label} with requested milestone returns 2 BLOCKED via runCli`, async t => {
    const cwd = tempDir(t, 'ntg-gate9-malformed-');
    const plan = writeRawPlan(cwd, contents);
    const h = trackLCli(t, { cwd, plan, milestone: 'a', onWorker: workerWrites('b.txt') });
    const result = await runCli(h.argv, {
      deps: h.deps,
      env: { CI: '1' },
      stdout: { write() {} },
      stderr: { write() {} },
    });
    assert.equal(result.code, 2);
    assert.equal(result.error, null);
    assert.deepEqual(h.calls, []);
    assert.equal(existsSync(h.ledger), false);
  });
}

for (const [label, contents] of [
  ['JSON null', 'null'],
  ['empty object', '{}'],
  ['empty milestones', JSON.stringify({ goal: 'Update files', plan_version: 1, milestones: [] })],
]) {
  test(`R8-2: ${label} supplied without --milestone refuses as unresolved`, async t => {
    const cwd = tempDir(t, 'ntg-gate9-unresolved-');
    const plan = writeRawPlan(cwd, contents);
    const h = trackLCli(t, { cwd, plan, onWorker: workerWrites('b.txt') });
    const { code, out } = await h.run();
    assert.equal(code, 2);
    assert.equal(out.status, 'BLOCKED');
    assert.equal(out.assurance_badge, undefined);
    assert.deepEqual(h.calls, []);
    assert.equal(out.results[0].verified, false);
    assert.equal(existsSync(h.ledger), false);
  });
}

test('R8-2: explicitly blank --milestone refuses before work', async t => {
  const cwd = tempDir(t, 'ntg-gate9-blank-milestone-');
  const plan = trackLPlan(cwd);
  const h = trackLCli(t, { cwd, plan, milestone: '', onWorker: workerWrites('a.txt') });
  const { code, out } = await h.run();
  assert.equal(code, 2);
  assert.equal(out.status, 'BLOCKED');
  assert.deepEqual(h.calls, []);
  assert.equal(out.results[0].verified, false);
  assert.match(out.results[0].blockers[0], /milestone/i);
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R8-2: valid plan without --milestone selects the first milestone on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate9-first-milestone-');
    const plan = trackLPlan(cwd);
    const write = workerWrites('a.txt');
    let workerReq;
    const h = trackLCli(t, {
      cwd,
      plan,
      escalate,
      onWorker: ({ cwd: workDir, req }) => {
        workerReq = req;
        return write({ cwd: workDir });
      },
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
    assert.deepEqual(workerReq.bounded_scope, ['a.txt']);
    assert.deepEqual(workerReq.acceptance_criteria, ['correct']);
  });

  test(`R8-2: valid plan without --milestone still blocks out-of-plan files on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate9-first-milestone-block-');
    const plan = trackLPlan(cwd);
    const h = trackLCli(t, {
      cwd,
      plan,
      escalate,
      onWorker: workerWrites('b.txt'),
    });
    const { code } = await h.run();
    assert.equal(code, 2);
    assert.deepEqual(h.calls, ['bobcat']);
  });
}

// ---------------------------------------------------------------------------
// R8-3: a real file whose name is whitespace is a valid plan path.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  for (const planArg of ['   ', './   ']) {
    test(`R8-3: real whitespace-named plan ${JSON.stringify(planArg)} resolves on ${branch}`, async t => {
      const cwd = tempDir(t, 'ntg-gate9-ws-real-');
      trackLPlan(cwd, { name: '   ' });
      const write = workerWrites('a.txt');
      let workerReq;
      const h = trackLCli(t, {
        cwd,
        plan: planArg,
        milestone: 'a',
        escalate,
        onWorker: ({ cwd: workDir, req }) => {
          workerReq = req;
          return write({ cwd: workDir });
        },
      });
      const previous = process.cwd();
      process.chdir(cwd);
      try {
        const { code, out } = await h.run();
        assert.equal(code, 0);
        assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
        assert.deepEqual(workerReq.bounded_scope, ['a.txt']);
        assert.deepEqual(workerReq.acceptance_criteria, ['correct']);
      } finally {
        process.chdir(previous);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// R8-4: symlinks encountered during scope expansion must invalidate the
// fingerprint without being followed.

function assertSymlinkScopeBlocked(cwd) {
  for (const scope of [['src/'], ['src/c.txt']]) {
    const expanded = expandScopeFiles(scope, { cwd });
    assert.deepEqual(expanded.files, []);
    assert.deepEqual(expanded.unreadable, ['src/c.txt']);
    const snap = snapshotScope(scope, { cwd });
    assert.deepEqual(snap.files, {});
    assert.deepEqual(snap.unreadable, ['src/c.txt']);
    assert.equal(computeDiffDigest(scope, { cwd }), null);
    assert.throws(() => computeDeliveredTreeDigest(scope, { cwd }), /unreadable/i);
  }
}

test('R8-4: readable, dangling and unreadable-target symlinks are not followed', t => {
  const cwd = tempDir(t, 'ntg-gate9-symlink-direct-');
  mkdirSync(join(cwd, 'src'));
  const target = join(cwd, 'target');
  const link = join(cwd, 'src', 'c.txt');

  writeFileSync(target, 'surprise');
  symlinkSync('../target', link);
  assertSymlinkScopeBlocked(cwd);

  rmSync(link);
  symlinkSync('../missing', link);
  assertSymlinkScopeBlocked(cwd);

  rmSync(link);
  chmodSync(target, 0o200);
  symlinkSync('../target', link);
  assertSymlinkScopeBlocked(cwd);
  chmodSync(target, 0o600);
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R8-4: symlink recreation during Halo invalidates ${branch}`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate9-symlink-l-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const plan = trackLPlan(cwd, { scope: ['src/'] });
    const h = trackLCli(t, {
      cwd,
      plan,
      milestone: 'a',
      escalate,
      onWorker: ({ cwd: workDir }) => {
        mkdirSync(join(workDir, 'src'), { recursive: true });
        writeFileSync(join(workDir, 'src', 'c.txt'), 'old');
        rmSync(join(workDir, 'src', 'c.txt'));
        return {
          status: 'READY',
          changes_made: ['src/c.txt'],
          verification_evidence: ['checked'],
        };
      },
      onHalo: ({ cwd: workDir }) => {
        writeFileSync(join(workDir, 'target'), 'recreated');
        chmodSync(join(workDir, 'target'), 0o200);
        symlinkSync('../target', join(workDir, 'src', 'c.txt'));
      },
    });
    await assert.rejects(h.run(), /STALE|unreadable/i);
    assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
  });
}

test('R8-4: integrated M final gate rejects symlink recreation before GO', async t => {
  const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
  await stageMilestone(ledger, runner, cwd, 'b');
  const request = ledger.finalGateRequest(cwd);
  const go = finalGo(request);

  writeFileSync(join(cwd, 'target'), 'recreated');
  chmodSync(join(cwd, 'target'), 0o200);
  symlinkSync('../target', join(cwd, 'src', 'c.txt'));

  assert.throws(() => ledger.finalGateRequest(cwd), /unreadable/i);
  assert.throws(() => ledger.recordFinalGate(go, cwd), /unreadable/i);
  assert.equal(ledger.final_gate, null);
  assert.deepEqual(ledger.completed_milestones, []);
});

test('R8-4: integrated M reload rejects symlink recreation after a clean GO', async t => {
  const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
  await stageMilestone(ledger, runner, cwd, 'b');
  ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);

  writeFileSync(join(cwd, 'target'), 'recreated');
  chmodSync(join(cwd, 'target'), 0o200);
  symlinkSync('../target', join(cwd, 'src', 'c.txt'));

  assert.throws(
    () => LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }),
    /unreadable/i
  );
});

// ---------------------------------------------------------------------------
// R8-5: a readable file named __proto__ must be an own digest-map entry.

test('R8-5: __proto__ is stored as an own fingerprint entry', t => {
  const cwd = tempDir(t, 'ntg-gate9-proto-direct-');
  writeFileSync(join(cwd, '__proto__'), 'surprise');
  const snap = snapshotScope(['__proto__'], { cwd });
  assert.deepEqual(Object.keys(snap.files), ['__proto__']);
  assert.equal(typeof snap.files.__proto__, 'string');
  assert.notEqual(
    computeDiffDigest(['__proto__'], { cwd }),
    computeDiffDigest([], { cwd })
  );
  const before = computeDeliveredTreeDigest(['__proto__'], { cwd });
  writeFileSync(join(cwd, '__proto__'), 'after');
  assert.notEqual(computeDeliveredTreeDigest(['__proto__'], { cwd }), before);
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R8-5: __proto__ recreation during Halo invalidates ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate9-proto-l-');
    const plan = trackLPlan(cwd, { scope: ['__proto__'] });
    const h = trackLCli(t, {
      cwd,
      plan,
      milestone: 'a',
      escalate,
      onWorker: ({ cwd: workDir }) => {
        writeFileSync(join(workDir, '__proto__'), 'old');
        rmSync(join(workDir, '__proto__'));
        return {
          status: 'READY',
          changes_made: ['__proto__'],
          verification_evidence: ['checked'],
        };
      },
      onHalo: ({ cwd: workDir }) => {
        writeFileSync(join(workDir, '__proto__'), 'surprise');
      },
    });
    await assert.rejects(h.run(), /STALE|unreadable/i);
    assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
  });
}

test('R8-5: integrated M final gate rejects __proto__ recreation before GO', async t => {
  const plan = smPlanWithScopes({ a: ['__proto__'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: '__proto__' });
  await stageMilestone(ledger, runner, cwd, 'b');
  const request = ledger.finalGateRequest(cwd);
  const go = finalGo(request);

  writeFileSync(join(cwd, '__proto__'), 'surprise');

  assert.throws(() => ledger.finalGateRequest(cwd), /changed outside the active scope/i);
  assert.throws(() => ledger.recordFinalGate(go, cwd), /changed outside the active scope/i);
  assert.equal(ledger.final_gate, null);
  assert.deepEqual(ledger.completed_milestones, []);
});

test('R8-5: integrated M reload rejects __proto__ recreation after a clean GO', async t => {
  const plan = smPlanWithScopes({ a: ['__proto__'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: '__proto__' });
  await stageMilestone(ledger, runner, cwd, 'b');
  ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);

  writeFileSync(join(cwd, '__proto__'), 'surprise');

  assert.throws(
    () => LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }),
    /changed outside the active scope/i
  );
});

// ---------------------------------------------------------------------------
// R8-6: numeric plan_version 0 is a present, valid version.

test('R8-6: buildHaloReviewRequest accepts plan_version 0 and rejects absence', () => {
  const base = {
    caller: 'steamroller',
    candidate_id_or_run_id: 'run-1',
    reviewed_diff_digest: 'sha256:diff',
    acceptance_criteria_digest: 'sha256:criteria',
  };
  const request = buildHaloReviewRequest({ ...base, plan_version: 0 });
  assert.equal(request.plan_version, 0);
  for (const missing of [undefined, null, '']) {
    assert.throws(
      () => buildHaloReviewRequest({ ...base, plan_version: missing }),
      /plan_version/
    );
  }
});

test('R8-6: init preserves numeric plan_version 0', async t => {
  const cwd = tempDir(t, 'ntg-gate9-version-zero-init-');
  const plan = trackLPlan(cwd, { planVersion: 0 });
  const ledger = join(cwd, 'ledger.json');
  const result = await main(['init', '--ledger', ledger, '--plan', plan], { handleSignals: false });
  assert.equal(result.code, 0);
  assert.equal(LedgerKernel.load(ledger).plan_version, 0);
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R8-6: numeric plan_version 0 completes Track L on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate9-version-zero-l-');
    const plan = trackLPlan(cwd, { planVersion: 0 });
    let haloReq;
    const h = trackLCli(t, {
      cwd,
      plan,
      milestone: 'a',
      escalate,
      onHalo: ({ req }) => {
        haloReq = req;
      },
      onWorker: workerWrites('a.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(haloReq.plan_version, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
    if (escalate) {
      const reloaded = LedgerKernel.load(h.ledger);
      assert.equal(reloaded.plan_version, 0);
      assert.equal(reloaded.declareGlobalCompletion({ cwd }).completed, true);
    }
  });
}

