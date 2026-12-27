import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, runCli } from '../scripts/ntg-vnext.mjs';
import { expandScopeFiles, snapshotScope } from '../scripts/coverage.mjs';
import {
  InvariantViolationError,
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
        verification_evidence: (req.acceptance_criteria ?? ['correct']).map(criterion => (
          { classification: 'OBSERVED', criterion, result: 'checked' }
        )),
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
  const cwd = providedCwd ?? tempDir(t, 'ntg-gate10-l-');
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
  const cwd = tempDir(t, 'ntg-gate10-sm-');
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

function replaceWithSymlink(t, cwd, { directory = false } = {}) {
  const target = join(cwd, directory ? 'target-dir' : 'target-file');
  rmSync(join(cwd, 'src'), { recursive: true, force: true });
  if (directory) {
    mkdirSync(target);
  } else {
    writeFileSync(target, 'new');
    chmodSync(target, 0o200);
    t.after(() => {
      try { chmodSync(target, 0o600); } catch {}
    });
  }
  symlinkSync(target, join(cwd, 'src'), directory ? 'dir' : 'file');
}

function makeFifo(cwd, relative) {
  const result = spawnSync('mkfifo', [join(cwd, relative)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

// ---------------------------------------------------------------------------
// R9-1: a supplied plan must resolve a usable milestone. An empty object, a
// non-string id, a blank id, or missing/empty enforcement fields must not turn
// into planless execution or an unbounded worker scope.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  for (const [label, milestone] of [
    ['empty object', {}],
    ['numeric id', { id: 1, objective: 'Implement a function', bounded_scope: ['a.txt'], acceptance_criteria: ['correct'] }],
    ['blank id', { id: '   ', objective: 'Implement a function', bounded_scope: ['a.txt'], acceptance_criteria: ['correct'] }],
  ]) {
    test(`R9-1: first milestone ${label} refuses on ${branch}`, async t => {
      const cwd = tempDir(t, 'ntg-gate10-r91-first-');
      const plan = rawPlan(cwd, [milestone]);
      const h = trackLCli(t, {
        cwd, plan, escalate,
        onWorker: workerWrites('b.txt'),
      });
      const { code, out } = await h.run();
      assert.equal(code, 2);
      assert.equal(out.status, 'BLOCKED');
      assert.equal(out.assurance_badge, undefined);
      assert.deepEqual(h.calls, []);
      assert.equal(out.results[0].verified, false);
      assert.match(out.results[0].blockers[0], /milestone/i);
      assert.equal(existsSync(h.ledger), false);
    });
  }

  test(`R9-1: selected milestone with unusable enforcement fields refuses on ${branch}`, async t => {
    const cases = [
      ['bounded_scope', []],
      ['bounded_scope', {}],
      ['bounded_scope', null],
      ['bounded_scope', ['']],
      ['bounded_scope', ['a.txt', 3]],
      ['acceptance_criteria', []],
      ['acceptance_criteria', {}],
      ['acceptance_criteria', ['']],
      ['acceptance_criteria', 'correct'],
    ];
    for (const [field, value] of cases) {
      const cwd = tempDir(t, 'ntg-gate10-r91-fields-');
      const milestone = {
        id: 'a',
        objective: 'Implement a function',
        bounded_scope: ['a.txt'],
        acceptance_criteria: ['correct'],
        [field]: value,
      };
      const plan = rawPlan(cwd, [milestone]);
      const h = trackLCli(t, {
        cwd, plan, milestone: 'a', escalate,
        onWorker: workerWrites('outside.txt'),
      });
      const { code, out } = await h.run();
      assert.equal(code, 2, `${field}=${JSON.stringify(value)}`);
      assert.equal(out.status, 'BLOCKED');
      assert.deepEqual(h.calls, []);
      assert.equal(existsSync(h.ledger), false);
    }
  });

  test(`R9-1: valid first-milestone selection and explicit --milestone still work on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate10-r91-control-');
    const plan = rawPlan(cwd, [
      { id: 'a', objective: 'Implement a', bounded_scope: ['a.txt'], acceptance_criteria: ['correct'], non_goals: [], dependencies: [] },
      { id: 'b', objective: 'Implement b', bounded_scope: ['b.txt'], acceptance_criteria: ['correct b'], non_goals: [], dependencies: ['a'] },
    ]);
    for (const [milestone, expectedScope, expectedCriteria, file] of [
      [undefined, ['a.txt'], ['correct'], 'a.txt'],
      ['b', ['b.txt'], ['correct b'], 'b.txt'],
    ]) {
      let workerReq;
      const write = workerWrites(file);
      const h = trackLCli(t, {
        cwd, plan, milestone, escalate,
        onWorker: ({ cwd: workDir, req }) => {
          workerReq = req;
          return write({ cwd: workDir });
        },
      });
      const { code, out } = await h.run();
      assert.equal(code, 0);
      assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
      assert.deepEqual(workerReq.bounded_scope, expectedScope);
      assert.deepEqual(workerReq.acceptance_criteria, expectedCriteria);
    }
  });
}

// ---------------------------------------------------------------------------
// R9-2: an explicitly supplied blank milestone must be refused even when no
// plan was supplied. It must not fall through to the runner's runId error.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  for (const milestone of ['', '   ']) {
    test(`R9-2: planless blank milestone ${JSON.stringify(milestone)} refuses on ${branch}`, async t => {
      const h = trackLCli(t, {
        milestone,
        escalate,
        onWorker: workerWrites('doc.txt'),
      });
      const { code, out } = await h.run();
      assert.equal(code, 2);
      assert.equal(out.status, 'BLOCKED');
      assert.equal(out.assurance_badge, undefined);
      assert.deepEqual(h.calls, []);
      assert.equal(out.results[0].verified, false);
      assert.match(out.results[0].blockers[0], /milestone/i);
      assert.equal(existsSync(h.ledger), false);
    });
  }
}

test('R9-2: omitted --plan and --milestone remains intentional planless execution', async t => {
  const h = trackLCli(t, {
    task: 'Implement a function in doc.txt',
    onWorker: workerWrites('doc.txt'),
  });
  const { code, out } = await h.run();
  assert.equal(code, 0);
  assert.equal(out.assurance_badge, 'HALO_LIGHTWEIGHT');
});

// ---------------------------------------------------------------------------
// R9-3: bounded_scope is normalized once. A scalar string is one scope entry,
// never a spread of characters, and a change during Halo is STALE.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  for (const [label, scope] of [['scalar', 'README'], ['singleton array', ['README']]]) {
    test(`R9-3: ${label} scope change during Halo is STALE on ${branch}`, async t => {
      const cwd = tempDir(t, 'ntg-gate10-r93-stale-');
      writeFileSync(join(cwd, 'README'), 'old');
      const plan = rawPlan(cwd, [{
        id: 'a', objective: 'Implement a function', bounded_scope: scope,
        acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
      }]);
      const h = trackLCli(t, {
        cwd, plan, milestone: 'a', escalate,
        onWorker: ({ cwd: workDir }) => {
          writeFileSync(join(workDir, 'README'), 'new');
          return {
            status: 'READY', changes_made: ['README'], verification_evidence: ['checked'],
          };
        },
        onHalo: ({ cwd: workDir }) => {
          writeFileSync(join(workDir, 'README'), 'changed during review');
        },
      });
      await assert.rejects(h.run(), /STALE/);
      assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
      assert.equal(existsSync(h.ledger), false);
    });
  }

  test(`R9-3: scalar scope succeeds as one entry and persists one element on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate10-r93-control-');
    const plan = rawPlan(cwd, [{
      id: 'a', objective: 'Implement a function', bounded_scope: 'README',
      acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
    }]);
    let workerReq;
    const h = trackLCli(t, {
      cwd, plan, milestone: 'a', escalate,
      onWorker: ({ cwd: workDir, req }) => {
        workerReq = req;
        writeFileSync(join(workDir, 'README'), 'delivered');
        return {
          status: 'READY', changes_made: ['README'], verification_evidence: ['checked'],
        };
      },
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.deepEqual(workerReq.bounded_scope, ['README']);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
    if (escalate) {
      const loaded = LedgerKernel.load(h.ledger);
      assert.deepEqual(loaded.milestones.find(m => m.id === 'a').bounded_scope, ['README']);
      assert.equal(loaded.declareGlobalCompletion({ cwd }).completed, true);
    }
  });
}

// ---------------------------------------------------------------------------
// R9-4: reserved milestone ids are refused at the plan boundary, while plan
// filenames with those names keep working. Milestone-id-keyed maps must be
// own-key safe for non-reserved names that collide with Object.prototype.

for (const id of ['__proto__', 'constructor', 'prototype']) {
  test(`R9-4: reserved milestone id ${id} is refused before work`, async t => {
    const cwd = tempDir(t, 'ntg-gate10-r94-id-');
    const plan = rawPlan(cwd, [{
      id, objective: 'Implement a function', bounded_scope: ['a.txt'],
      acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
    }]);
    const h = trackLCli(t, {
      cwd, plan, milestone: id,
      onWorker: workerWrites('a.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 2);
    assert.equal(out.status, 'BLOCKED');
    assert.deepEqual(h.calls, []);
    assert.equal(existsSync(h.ledger), false);
    assert.match(out.results[0].blockers[0], /reserved/i);
  });

  test(`R9-4: plan filename ${id} still resolves`, async t => {
    const cwd = tempDir(t, 'ntg-gate10-r94-file-');
    const plan = trackLPlan(cwd, { name: id });
    const h = trackLCli(t, {
      cwd, plan, milestone: 'a', escalate: true,
      onWorker: workerWrites('a.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, 'ZEN_DURABLE');
    assert.equal(LedgerKernel.load(h.ledger).declareGlobalCompletion({ cwd }).completed, true);
  });
}

test('R9-4: init with a reserved milestone id is a structured BLOCKED result', async t => {
  const cwd = tempDir(t, 'ntg-gate10-r94-init-');
  const plan = rawPlan(cwd, [{
    id: '__proto__', objective: 'Implement a function', bounded_scope: ['a.txt'],
    acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
  }]);
  const ledger = join(cwd, 'ledger.json');
  const result = await runCli(['init', '--ledger', ledger, '--plan', plan], {
    env: { ...process.env, NTG_NO_REPORT_PROMPT: '1' },
    stdout: { write() {} },
    stderr: { write() {} },
  });
  assert.equal(result.code, 2);
  assert.equal(result.error, null);
  assert.equal(result.out.status, 'BLOCKED');
  assert.match(result.out.blockers[0], /reserved/i);
  assert.equal(existsSync(ledger), false);
});

test('R9-4: an existing ledger with a reserved milestone id fails cleanly', async t => {
  const cwd = tempDir(t, 'ntg-gate10-r94-load-');
  const path = join(cwd, 'ledger.json');
  writeFileSync(path, JSON.stringify({
    goal: 'x',
    constraints: [],
    plan_version: 1,
    milestones: [{
      id: '__proto__', objective: '', acceptance_criteria: [], non_goals: [],
      dependencies: [], bounded_scope: [],
    }],
    current_milestone: null,
    completed_milestones: [],
    evidence: {},
    verification: {},
    blockers: [],
    next_action: '',
    decision_invariants: [],
    _initialized: true,
  }));
  assert.throws(
    () => LedgerKernel.load(path),
    error => error instanceof InvariantViolationError && /reserved/i.test(error.message)
  );
});

test('R9-4: an id colliding with Object.prototype is own-key safe through reload', async t => {
  const cwd = tempDir(t, 'ntg-gate10-r94-own-');
  const id = 'toString';
  const plan = rawPlan(cwd, [{
    id, objective: 'Implement a function', bounded_scope: ['a.txt'],
    acceptance_criteria: ['correct'], non_goals: [], dependencies: [],
  }]);
  const h = trackLCli(t, {
    cwd, plan, milestone: id, escalate: true,
    onWorker: workerWrites('a.txt'),
  });
  const { code, out } = await h.run();
  assert.equal(code, 0);
  assert.equal(out.assurance_badge, 'ZEN_DURABLE');
  const loaded = LedgerKernel.load(h.ledger);
  assert.equal(Object.hasOwn(loaded.evidence, id), true);
  assert.equal(Object.hasOwn(loaded.verification, id), true);
  assert.equal(loaded.declareGlobalCompletion({ cwd }).completed, true);
});

// ---------------------------------------------------------------------------
// R9-5: a scoped directory replaced by a symlink must be inspected with lstat
// before directory resolution. It is unreadable, never a silent empty map.

test('R9-5: directory scope lstat rejects a symlink replacing the emptied directory', async t => {
  for (const directory of [false, true]) {
    const cwd = tempDir(t, 'ntg-gate10-r95-direct-');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
    rmSync(join(cwd, 'src', 'c.txt'));
    replaceWithSymlink(t, cwd, { directory });
    const expanded = expandScopeFiles(['src/'], { cwd });
    assert.deepEqual(expanded.files, []);
    assert.deepEqual(expanded.missing, []);
    assert.deepEqual(expanded.unreadable, ['src/']);
    const snap = snapshotScope(['src/'], { cwd });
    assert.deepEqual(snap.files, {});
    assert.deepEqual(snap.unreadable, ['src/']);
    assert.equal(computeDiffDigest(['src/'], { cwd }), null);
    assert.throws(() => computeDeliveredTreeDigest(['src/'], { cwd }), /unreadable/i);
  }
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  test(`R9-5: symlink replacement during Halo is STALE on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate10-r95-l-');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
    const plan = trackLPlan(cwd, { scope: ['src/'] });
    const h = trackLCli(t, {
      cwd, plan, milestone: 'a', escalate,
      onWorker: ({ cwd: workDir }) => {
        rmSync(join(workDir, 'src', 'c.txt'));
        return {
          status: 'READY', changes_made: ['src/c.txt'], verification_evidence: ['checked'],
        };
      },
      onHalo: () => replaceWithSymlink(t, cwd),
    });
    await assert.rejects(h.run(), /STALE/);
    assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
  });
}

test('R9-5: integrated M rejects symlink replacement before final GO', async t => {
  const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
  await stageMilestone(ledger, runner, cwd, 'b');
  replaceWithSymlink(t, cwd);
  assert.throws(() => ledger.finalGateRequest(cwd), /unreadable/i);
  assert.throws(() => ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd), /unreadable/i);
  assert.equal(ledger.final_gate, null);
  assert.deepEqual(ledger.completed_milestones, []);
});

test('R9-5: integrated M reload rejects symlink replacement after a clean GO', async t => {
  const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
  await stageMilestone(ledger, runner, cwd, 'b');
  ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);
  replaceWithSymlink(t, cwd);
  assert.throws(() => LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }), /unreadable/i);
});

test('R9-5: a genuine accepted deletion still completes after reload', async t => {
  const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
  const { cwd, ledger, runner } = smLedger(t, plan);
  await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
  await stageMilestone(ledger, runner, cwd, 'b');
  ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
  const ledgerPath = join(cwd, 'ledger.json');
  ledger.save(ledgerPath);
  assert.equal(LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }).completed, true);
});

// ---------------------------------------------------------------------------
// R9-6: non-regular in-scope entries (FIFO, socket, device) are unreadable and
// must never be opened. The digest is null and review/final gate refuses.

test('R9-6: FIFO is unreadable for exact and directory scopes', async t => {
  const cwd = tempDir(t, 'ntg-gate10-r96-direct-');
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
  rmSync(join(cwd, 'src', 'c.txt'));
  makeFifo(cwd, 'src/c.txt');
  for (const scope of [['src/c.txt'], ['src/']]) {
    const expanded = expandScopeFiles(scope, { cwd });
    assert.deepEqual(expanded.files, []);
    assert.deepEqual(expanded.missing, []);
    assert.deepEqual(expanded.unreadable, ['src/c.txt']);
    const snap = snapshotScope(scope, { cwd });
    assert.deepEqual(snap.files, {});
    assert.deepEqual(snap.unreadable, ['src/c.txt']);
    assert.equal(computeDiffDigest(scope, { cwd }), null);
    assert.throws(() => computeDeliveredTreeDigest(scope, { cwd }), /unreadable/i);
  }
});

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  test(`R9-6: FIFO recreation during Halo is STALE on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate10-r96-l-');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'c.txt'), 'old');
    const plan = trackLPlan(cwd, { scope: ['src/'] });
    const h = trackLCli(t, {
      cwd, plan, milestone: 'a', escalate,
      onWorker: ({ cwd: workDir }) => {
        rmSync(join(workDir, 'src', 'c.txt'));
        return {
          status: 'READY', changes_made: ['src/c.txt'], verification_evidence: ['checked'],
        };
      },
      onHalo: ({ cwd: workDir }) => makeFifo(workDir, 'src/c.txt'),
    });
    await assert.rejects(h.run(), /STALE/);
    assert.deepEqual(h.calls, ['bobcat', 'strix-halo']);
  });
}

test('R9-6: integrated M rejects FIFO recreation before final GO and after reload', async t => {
  for (const afterGo of [false, true]) {
    const plan = smPlanWithScopes({ a: ['src/'], b: ['b.txt'] });
    const { cwd, ledger, runner } = smLedger(t, plan);
    await stageMilestone(ledger, runner, cwd, 'a', { remove: true, file: 'src/c.txt' });
    await stageMilestone(ledger, runner, cwd, 'b');
    let ledgerPath = null;
    if (afterGo) {
      ledger.recordFinalGate(finalGo(ledger.finalGateRequest(cwd)), cwd);
      ledgerPath = join(cwd, 'ledger.json');
      ledger.save(ledgerPath);
    }
    makeFifo(cwd, 'src/c.txt');
    if (afterGo) {
      assert.throws(() => LedgerKernel.load(ledgerPath).declareGlobalCompletion({ cwd }), /unreadable/i);
    } else {
      assert.throws(() => ledger.finalGateRequest(cwd), /unreadable/i);
      assert.equal(ledger.final_gate, null);
    }
  }
});

// ---------------------------------------------------------------------------
// R9-7: an official child that reports a failed status must produce a
// top-level failed status and exit 2, without replaying or reaching Zen.

const step = (id, fields = {}) => ({
  id, objective: `Implement ${id}`, bounded_scope: [`${id}.js`], acceptance_criteria: ['works'],
  ...fields,
});

async function setupDirect(t, { milestones = [step('a')], plan = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate10-direct-'));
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

function officialFixture(h, roles = 'strix-halo', { explicit = true } = {}) {
  const home = h.path('.ntg/home');
  const env = { ...process.env, HOME: home, NTG_PROVIDER: 'agy', NTG_ACTIVE_ROLE: '' };
  if (explicit) env.NTG_SUBAGENTS = roles;
  else delete env.NTG_SUBAGENTS;
  h.deps.env = env;
  h.deps.runnerOptions.installedModels = ['neon-medium', 'hydrogen-medium', 'carbon-high'].map(name =>
    ({ slug: `gemini-4-${name}`, description: `Gemini 4 ${name.replace('-', ' ')}` }));
  const brain = join(home, '.gemini/antigravity-cli/brain');
  const path = id => join(brain, id, '.system_generated/logs/transcript_full.jsonl');
  const put = (file, text) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  };
  function hook(id, stop, toolCall) {
    const proc = spawnSync('python3', [fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url)),
      ...(stop ? ['--stop'] : [])], { env, encoding: 'utf8',
      input: JSON.stringify({ cwd: h.cwd, conversationId: id, rootConversationId: 'root',
        transcriptPath: path(id), fullyIdle: true, terminationReason: 'NO_TOOL_CALL', toolCall }) });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stderr, '');
  }
  put(path('root'), '{}\n');
  hook('root', false, { name: 'run_command', args: { CommandLine: 'pwd' } });
  return (ticket, packet, id = 'child') => {
    const rows = readFileSync(new URL('./fixtures/subagent-transcript.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    for (const row of rows) {
      row.created_at = new Date(ticket.issued_at).toISOString();
      if (row.model) row.model = ticket.slug;
    }
    rows[0].content = rows[0].content.replace('PROMPT', () => ticket.call.Prompt);
    const final = JSON.stringify(packet);
    rows.at(-1).content = rows.at(-1).content.replace('FINAL', () => final);
    const text = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    put(path(id), text);
    put(join(brain, 'root/.system_generated/subagents', `${id}.json`), JSON.stringify({
      conversationId: id, subagentDescriptor: { typeName: ticket.call.TypeName },
    }));
    hook(id, true);
  };
}

for (const role of ['bobcat', 'piledriver']) {
  for (const status of ['BLOCKED', 'NEEDS_INSPECTION']) {
    test(`R9-7: official ${role} ${status} maps to exit 2 and a top-level status`, async t => {
      const h = await setupDirect(t);
      const replay = officialFixture(h, role);
      await h.cli('begin');
      const { out } = await h.cli('assist', '--role', role, '--task', 'bounded work');
      const packet = { status, blockers: ['cannot complete within scope'] };
      replay(h.load().directSession().assistant, packet);
      const result = await h.cli(
        'assist', '--role', role, '--request-id', out.request_id, '--conversation-id', 'child'
      );
      assert.equal(result.code, 2);
      assert.equal(result.out.status, status);
      assert.deepEqual(result.out.blockers, ['cannot complete within scope']);
      assert.equal(result.out.adopted, false);
      assert.equal(result.out.verified, false);
      assert.equal(result.out.packet.status, status);
      assert.deepEqual(h.calls, []);
      await assert.rejects(h.cli(
        'assist', '--role', role, '--request-id', out.request_id, '--conversation-id', 'child'
      ));
    });
  }
}

test('R9-7: native assist child failure status also maps to exit 2', async t => {
  const h = await setupDirect(t);
  h.deps.invokeSpecialist = (role, packet) => {
    h.calls.push(role);
    return { status: 'BLOCKED', blockers: ['native child blocked'] };
  };
  await h.cli('begin');
  const result = await h.cli('assist', '--role', 'bobcat', '--task', 'bounded work');
  assert.equal(result.code, 2);
  assert.equal(result.out.status, 'BLOCKED');
  assert.deepEqual(result.out.blockers, ['native child blocked']);
  assert.equal(result.out.packet.status, 'BLOCKED');
  assert.equal(result.out.verified, false);
  assert.deepEqual(h.calls, ['bobcat']);
});

test('R9-7: official Halo child failure status does not reach Zen', async t => {
  const h = await setupDirect(t);
  const replay = officialFixture(h, 'strix-halo');
  await h.cli('begin', '--escalate');
  h.put('a.js', 'result');
  h.put('.ntg/submission.json', {
    changes_made: ['a.js'],
    verification_evidence: [
      { classification: 'OBSERVED', criterion: 'works', result: 'checked' },
    ],
  });
  const { out } = await h.cli('submit', '--packet', h.path('.ntg/submission.json'));
  assert.equal(out.status, 'HALO_REVIEW_NEEDED');
  const ticket = h.load().directSession().halo_ticket;
  replay(ticket, {
    ...ticket.request,
    evidence_basis: ['inspected independently'],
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
  assert.equal(h.load().final_gate, null);
  assert.deepEqual(h.load().completed_milestones, []);
});

// ---------------------------------------------------------------------------
// R9-8: the Python hook must normalize NTG_PROVIDER exactly like the CLI.

const hookPath = fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url));

function hookContextFile(home, cwd) {
  const key = createHash('sha256').update(realpathSync(cwd)).digest('hex');
  return join(home, '.gemini', 'ntg-subagents', `workspace-${key}.json`);
}

function runRootHook({ home, cwd, provider }) {
  const env = { ...process.env, HOME: home, NTG_PROVIDER: provider };
  delete env.NTG_SUBAGENTS;
  delete env.NTG_ACTIVE_ROLE;
  const proc = spawnSync('python3', [hookPath], {
    env,
    encoding: 'utf8',
    input: JSON.stringify({
      cwd,
      conversationId: 'root',
      rootConversationId: 'root',
      transcriptPath: join(home, 'transcript.jsonl'),
      toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } },
    }),
  });
  assert.equal(proc.status, 0, proc.stderr);
  return proc;
}

test('R9-8: hook writes official context for AGY case/whitespace variants', async t => {
  for (const provider of ['AGY', ' AgY ', 'agy']) {
    const home = mkdtempSync(join(tmpdir(), 'ntg-gate10-hook-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate10-hook-cwd-'));
    try {
      runRootHook({ home, cwd, provider });
      assert.equal(existsSync(hookContextFile(home, cwd)), true, provider);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test('R9-8: hook still withholds official context for explicit non-AGY providers', async t => {
  for (const provider of ['google-ai-studio', 'auto']) {
    const home = mkdtempSync(join(tmpdir(), 'ntg-gate10-hook-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'ntg-gate10-hook-cwd-'));
    try {
      runRootHook({ home, cwd, provider });
      assert.equal(existsSync(hookContextFile(home, cwd)), false, provider);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});