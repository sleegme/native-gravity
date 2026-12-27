import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { main, runCli } from '../scripts/ntg-vnext.mjs';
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
import { legacyLedger } from './fixtures/legacy-ledger.mjs';

const reply = value => ({ ok: true, response: JSON.stringify(value) });

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePlan(cwd, { milestones, goal = 'Update files', planVersion = 1, track } = {}) {
  const path = join(cwd, 'plan.json');
  writeFileSync(path, JSON.stringify({
    goal,
    plan_version: planVersion,
    ...(track ? { track } : {}),
    milestones,
  }));
  return path;
}

function trackLPlan(cwd, {
  id = 'a',
  scope = ['a.txt'],
  criteria = ['correct'],
  objective = 'Implement a function',
} = {}) {
  return writePlan(cwd, {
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

function trackLCli(t, {
  plan,
  milestone,
  task = 'Implement a function',
  escalate = false,
  onWorker,
  onHalo,
} = {}) {
  const cwd = tempDir(t, 'ntg-gate5-l-');
  const ledger = join(cwd, 'ledger.json');
  const calls = [];
  const zenRequests = [];
  const deps = {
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
      zenRequests.push(req);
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
  const argv = [
    'run', '--ledger', ledger, '--track', 'L', '--task', task,
    '--piledriver', 'never',
  ];
  if (plan !== undefined) argv.push('--plan', plan);
  if (milestone !== undefined) argv.push('--milestone', milestone);
  if (escalate) argv.push('--escalate');
  return {
    cwd,
    ledger,
    calls,
    zenRequests,
    run: () => main(argv, deps),
  };
}

function workerWrites(file, { chmod = false, onOpen } = {}) {
  return ({ cwd }) => {
    const full = join(cwd, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, 'delivered');
    const fd = openSync(full, 'r+');
    if (chmod) chmodSync(full, 0o200);
    onOpen?.({ fd, full });
    return {
      status: 'READY',
      changes_made: [file],
      verification_evidence: ['checked'],
    };
  };
}

// ---------------------------------------------------------------------------
// R5-1: an explicit Track L plan must not silently become planless.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';

  test(`R5-1: mistyped milestone refuses before worker on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate5-plan-');
    const plan = trackLPlan(cwd);
    const h = trackLCli(t, {
      plan,
      milestone: 'typo',
      escalate,
      onWorker: workerWrites('b.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 2);
    assert.equal(out.status, 'BLOCKED');
    assert.equal(out.assurance_badge, undefined);
    assert.deepEqual(h.calls, []);
    assert.equal(out.results[0].verified, false);
    assert.match(out.results[0].blockers[0], /milestone 'typo'.*not found/i);
  });

  test(`R5-1: missing requested plan refuses before worker on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate5-plan-');
    const h = trackLCli(t, {
      plan: join(cwd, 'missing.json'),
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
    assert.match(out.results[0].blockers[0], /plan.*not found/i);
  });

  test(`R5-1: valid matching plan completes on ${branch}`, async t => {
    const cwd = tempDir(t, 'ntg-gate5-plan-');
    const plan = trackLPlan(cwd);
    const h = trackLCli(t, {
      plan,
      milestone: 'a',
      escalate,
      onWorker: workerWrites('a.txt'),
    });
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
    assert.deepEqual(h.calls, escalate ? ['bobcat', 'strix-halo', 'zen'] : ['bobcat', 'strix-halo']);
  });

  test(`R5-1: intentional planless execution completes on ${branch}`, async t => {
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
// R5-2: an existing but unreadable deliverable must not become an empty
// fingerprint that matches every later incomplete snapshot.

for (const escalate of [false, true]) {
  const branch = escalate ? 'Zen escalation' : 'lightweight';
  for (const [label, scope, file] of [
    ['file', ['a.txt'], 'a.txt'],
    ['directory', ['src/'], 'src/c.txt'],
  ]) {
    test(`R5-2: unreadable ${label} deliverable blocks ${branch} before review`, async t => {
      const cwd = tempDir(t, 'ntg-gate5-plan-');
      const plan = trackLPlan(cwd, { scope });
      let fd;
      let fullPath;
      const h = trackLCli(t, {
        plan,
        milestone: 'a',
        escalate,
        onWorker: workerWrites(file, {
          chmod: true,
          onOpen: ({ fd: opened, full }) => {
            fd = opened;
            fullPath = full;
            t.after(() => {
              try { closeSync(fd); } catch {}
              try { chmodSync(fullPath, 0o600); } catch {}
            });
          },
        }),
        onHalo: () => {
          // The descriptor was opened before chmod, so this write succeeds
          // even though the path itself is no longer readable.
          ftruncateSync(fd, 0);
          writeSync(fd, 'changed-during-review', 0);
        },
      });
      const { code, out } = await h.run();
      assert.equal(code, 2);
      assert.equal(out.status, 'BLOCKED');
      assert.equal(out.assurance_badge, undefined);
      assert.deepEqual(h.calls, ['bobcat']);
    });
  }
}

test('R5-2: unreadable existing file yields no fingerprint on recheck', async t => {
  const cwd = tempDir(t, 'ntg-gate5-fingerprint-');
  const file = join(cwd, 'a.txt');
  writeFileSync(file, 'original');
  const fd = openSync(file, 'r+');
  chmodSync(file, 0o200);
  t.after(() => {
    try { closeSync(fd); } catch {}
    try { chmodSync(file, 0o600); } catch {}
  });

  assert.equal(computeDiffDigest(['a.txt'], { cwd }), null);
  assert.throws(() => computeDeliveredTreeDigest(['a.txt'], { cwd }), /unreadable/i);

  ftruncateSync(fd, 0);
  writeSync(fd, 'changed', 0);
  assert.equal(computeDiffDigest(['a.txt'], { cwd }), null);
});

test('R5-2: write through the open descriptor after Zen fails global completion on reload', async t => {
  const cwd = tempDir(t, 'ntg-gate5-plan-');
  const plan = trackLPlan(cwd);
  let fd;
  let fullPath;
  const h = trackLCli(t, {
    plan,
    milestone: 'a',
    escalate: true,
    onWorker: workerWrites('a.txt', {
      onOpen: ({ fd: opened, full }) => {
        fd = opened;
        fullPath = full;
        t.after(() => {
          try { closeSync(fd); } catch {}
          try { chmodSync(fullPath, 0o600); } catch {}
        });
      },
    }),
  });
  const { code } = await h.run();
  assert.equal(code, 0);

  chmodSync(fullPath, 0o200);
  ftruncateSync(fd, 0);
  writeSync(fd, 'changed-after-zen', 0);

  assert.throws(
    () => LedgerKernel.load(h.ledger).declareGlobalCompletion({ cwd: h.cwd }),
    /unreadable/i
  );
});

for (const escalate of [false, true]) {
  test(`R5-2: readable directory expansion still completes on ${
    escalate ? 'Zen escalation' : 'lightweight'
  }`, async t => {
    const cwd = tempDir(t, 'ntg-gate5-plan-');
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

  test(`R5-2: legitimate deletion still completes on ${
    escalate ? 'Zen escalation' : 'lightweight'
  }`, async t => {
    const cwd = tempDir(t, 'ntg-gate5-plan-');
    const plan = trackLPlan(cwd);
    const h = trackLCli(t, {
      plan,
      milestone: 'a',
      escalate,
      onWorker: ({ cwd: workDir }) => {
        rmSync(join(workDir, 'a.txt'));
        return {
          status: 'READY',
          changes_made: ['a.txt'],
          verification_evidence: ['checked'],
        };
      },
    });
    writeFileSync(join(h.cwd, 'a.txt'), 'to be deleted');
    const { code, out } = await h.run();
    assert.equal(code, 0);
    assert.equal(out.assurance_badge, escalate ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
  });
}

// ---------------------------------------------------------------------------
// R5-3: supplied Halo decisions must be checked before projection/persistence.

function smPlan(track, ids = ['a', 'b']) {
  return {
    goal: 'Deliver bounded artifacts',
    track,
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

function smLedger(t, { track = 'M', ids = ['a', 'b'] } = {}) {
  const cwd = tempDir(t, 'ntg-gate5-sm-');
  const ledger = new LedgerKernel(smPlan(track, ids));
  const runner = new TrackRunner({
    ledger,
    cwd,
    lightweightLog: new LightweightLog(join(cwd, 'lightweight-runs.jsonl')),
  });
  return { cwd, ledger, runner };
}

function stageCandidate(ledger, cwd, id) {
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

for (const track of ['S', 'M']) {
  test(`R5-3: supplied failed ACCEPT cannot advance Track ${track} or reach Zen`, async t => {
    const { cwd, ledger, runner } = smLedger(t, { track, ids: track === 'M' ? ['a', 'b'] : ['a'] });
    const { contract, candidate, haloReview } = stageCandidate(ledger, cwd, 'a');
    let zenCalled = false;
    await assert.rejects(
      runner.verifyTrackSMCandidate({
        track,
        milestoneId: 'a',
        contract,
        candidate,
        haloReview: { ...haloReview, ok: false, error: 'review failed' },
        invokeZen: async () => {
          zenCalled = true;
          return { verdict: 'GO' };
        },
      }),
      /marked failed/
    );
    assert.equal(zenCalled, false);
    assert.equal(ledger.halo_reviews.a, undefined);
    assert.deepEqual(ledger.accepted_results, {});
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.current_milestone, 'a');
    if (track === 'M') assert.throws(() => ledger.finalGateRequest(cwd));
  });

  test(`R5-3: supplied stale ACCEPT stays distinguishable on Track ${track}`, async t => {
    const { cwd, ledger, runner } = smLedger(t, { track, ids: ['a'] });
    const { contract, candidate, haloReview } = stageCandidate(ledger, cwd, 'a');
    await assert.rejects(
      runner.verifyTrackSMCandidate({
        track,
        milestoneId: 'a',
        contract,
        candidate,
        haloReview: { ...haloReview, is_stale: true },
      }),
      /STALE/
    );
    assert.equal(ledger.halo_reviews.a, undefined);
    assert.deepEqual(ledger.accepted_results, {});
  });

  test(`R5-3: clean supplied ACCEPT still stages on Track ${track}`, async t => {
    const { cwd, ledger, runner } = smLedger(t, {
      track,
      ids: track === 'M' ? ['a', 'b'] : ['a'],
    });
    const { contract, candidate, haloReview } = stageCandidate(ledger, cwd, 'a');
    const review = await runner.verifyTrackSMCandidate({
      track,
      milestoneId: 'a',
      contract,
      candidate,
      haloReview,
      invokeZen: async req => ({
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [
          { classification: 'OBSERVED', criterion: 'correct', result: 'checked' },
        ],
      }),
    });
    assert.equal(review.halo_status, 'ACCEPTED');
    if (track === 'M') {
      ledger.acceptMilestone({ cwd });
      assert.deepEqual(Object.keys(ledger.accepted_results), ['a']);
    } else {
      assert.equal(review.verified, true);
    }
  });

  test(`R5-3: invoked failed Halo answer stays distinguishable on Track ${track}`, async t => {
    const { cwd, ledger, runner } = smLedger(t, { track, ids: ['a'] });
    const { contract, candidate } = stageCandidate(ledger, cwd, 'a');
    let zenCalled = false;
    await assert.rejects(
      runner.verifyTrackSMCandidate({
        track,
        milestoneId: 'a',
        contract,
        candidate,
        requireHalo: true,
        invokeHalo: async req => ({
          ...req,
          verdict: 'ACCEPT',
          ok: false,
          error: 'review failed',
        }),
        invokeZen: async () => {
          zenCalled = true;
          return { verdict: 'GO' };
        },
      }),
      /marked failed/
    );
    assert.equal(zenCalled, false);
    assert.equal(ledger.halo_reviews.a, undefined);
  });
}

function legacyCli(t, { haloMode = 'failed' } = {}) {
  const cwd = tempDir(t, 'ntg-gate5-legacy-');
  const ledgerPath = join(cwd, 'ledger.json');
  legacyLedger(smPlan('M', ['a', 'b'])).save(ledgerPath);
  const calls = [];
  const stderr = [];
  const deps = {
    handleSignals: false,
    runnerOptions: { coverageCwd: cwd },
    invokeRole(role, packet) {
      calls.push(role);
      if (role === 'piledriver') return reply({ recommendation: 'Proceed' });
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return reply({ ...req, verdict: 'ACCEPT', evidence_basis: ['observed'] });
      }
      assert.equal(role, 'bulldozer');
      const contract = JSON.parse(packet.task.split('\n').at(-1));
      writeFileSync(join(cwd, contract.bounded_scope[0]), 'delivered');
      const digest = computeDeliveredTreeDigest(contract.bounded_scope, { cwd });
      const haloReview = {
        caller: 'steamroller',
        milestone_id: contract.milestone_id,
        candidate_id_or_run_id: digest,
        reviewed_diff_digest: digest,
        acceptance_criteria_digest: computeAcceptanceDigest(contract.acceptance_criteria),
        plan_version: contract.plan_version,
        evidence_basis: ['checked'],
        verdict: 'ACCEPT',
        ...(haloMode === 'failed' ? { ok: false, error: 'review failed' } : {}),
        ...(haloMode === 'stale' ? { is_stale: true } : {}),
      };
      return reply({
        milestone_id: contract.milestone_id,
        plan_version: contract.plan_version,
        status: 'DONE',
        changes_made: contract.bounded_scope,
        verification_evidence: ['checked'],
        unresolved_unknowns: [],
        scope_deviations: [],
        candidate_artifact_ref: digest,
        ...(haloMode === 'invoked' ? {} : { halo_review: haloReview }),
      });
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
  const run = () => runCli(
    ['run', '--ledger', ledgerPath, '--track', 'M', '--piledriver', 'never', '--all'],
    {
      deps,
      env: { CI: '1' },
      stdout: { write() {} },
      stderr: { write: chunk => stderr.push(String(chunk)) },
    }
  );
  return { cwd, ledgerPath, calls, stderr, run };
}

test('R5-3: legacy caller failed supplied Halo receipt stops before Zen', async t => {
  const h = legacyCli(t, { haloMode: 'failed' });
  const result = await h.run();
  assert.equal(result.code, 1);
  assert.match(String(result.error?.message), /marked failed/);
  assert.deepEqual(h.calls, ['bulldozer']);
  const ledger = LedgerKernel.load(h.ledgerPath);
  assert.deepEqual(ledger.completed_milestones, []);
  assert.equal(ledger.evidence.a.failure_evidence[0].status, 'INVOCATION_FAILURE');
  assert.match(ledger.evidence.a.failure_evidence[0].evidence.error, /marked failed/);
});

test('R5-3: legacy caller stale supplied Halo receipt is rejected', async t => {
  const h = legacyCli(t, { haloMode: 'stale' });
  const result = await h.run();
  assert.equal(result.code, 1);
  assert.match(String(result.error?.message), /STALE/);
  assert.deepEqual(h.calls, ['bulldozer']);
  assert.deepEqual(LedgerKernel.load(h.ledgerPath).completed_milestones, []);
});

test('R5-3: legacy caller clean supplied Halo receipt completes', async t => {
  const h = legacyCli(t, { haloMode: 'clean' });
  const result = await h.run();
  assert.equal(result.code, 0);
  assert.deepEqual(LedgerKernel.load(h.ledgerPath).completed_milestones, ['a', 'b']);
  assert.deepEqual(h.calls, ['bulldozer', 'zen', 'bulldozer', 'zen']);
});

test('R5-3: legacy caller invoked Halo control completes', async t => {
  const h = legacyCli(t, { haloMode: 'invoked' });
  const result = await h.run();
  assert.equal(result.code, 0);
  assert.deepEqual(LedgerKernel.load(h.ledgerPath).completed_milestones, ['a', 'b']);
  assert.deepEqual(h.calls, [
    'bulldozer', 'strix-halo', 'zen',
    'bulldozer', 'strix-halo', 'zen',
  ]);
});