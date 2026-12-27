import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, nativeSpecialist } from '../scripts/ntg-vnext.mjs';
import { invoke } from '../scripts/runner.mjs';
import { computeDeliveredTreeDigest, LedgerKernel, StaleVerdictError } from '../scripts/ledger.mjs';
import { SteamrollerController } from '../scripts/spine.mjs';
import { isDelegationAllowed } from '../src/core/studio-tool-adapter.mjs';
import { legacyLedger } from './fixtures/legacy-ledger.mjs';

async function fixture(t, { rejections = [], revise = false, interrupt = false, pending = false,
  legacy = false, overlap = false, targets = ['a'], ids = ['a', 'b'], oversized = false,
  rejectRepair = false, report = {}, verify = [], haloObservations } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-final-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const ledger = join(cwd, 'ledger.json');
  const calls = [], reviews = [], assignments = [], attempts = [];
  const plan = {
    goal: 'Integrate files', track: 'M', decision_invariants: ['Keep the approved scope'],
    milestones: ids.map((id, i) => ({
      id, objective: `Implement ${id}`, bounded_scope: [overlap ? 'shared.js' : `${id}.js`],
      acceptance_criteria: ['passes'], dependencies: i ? [ids[i - 1]] : [], verify,
    })),
  };
  const worker = (packet, opts) => {
    const path = join(cwd, packet.bounded_scope[0]);
    if (!packet.salvage) {
      assignments.push(packet.milestone_id);
      if (packet.repair) attempts.push([packet.milestone_id, packet.repair.attempt]);
      assert.equal(opts.timeout, 3600000);
      writeFileSync(path, `${packet.milestone_id}:${packet.repair?.attempt ?? 0}`);
      if (interrupt) {
        interrupt = false;
        return { ok: false, error: 'TURN_ENDED_EARLY' };
      }
    } else {
      assert.equal(opts.enableTools, false);
      assert.deepEqual(packet.salvage.added_files, packet.bounded_scope);
    }
    return { milestone_id: packet.milestone_id, plan_version: packet.plan_version, status: 'DONE',
      verification_evidence: ['checked'], changes_made: packet.bounded_scope,
      unresolved_unknowns: [], scope_deviations: [], candidate_artifact_ref: readFileSync(path, 'utf8'), ...report };
  };
  const deps = {
    handleSignals: false, runnerOptions: { coverageCwd: cwd },
    invokeRole(role, packet, opts) {
      calls.push(role);
      const response = role === 'piledriver' ? { recommendation: 'Proceed' }
        : role === 'instinct' ? { recommendation: 'Inspect cause' }
        : worker(JSON.parse(packet.task.split('\n').at(-1)), opts);
      return { ok: true, response: JSON.stringify(response) };
    },
    invokeSpecialist(role, packet, opts) {
      calls.push(role);
      if (role === 'strix-halo') {
        assert.equal(packet.caller, 'steamroller');
        return { ...packet, evidence_basis: haloObservations ?? packet.evidence_basis,
          verdict: revise || (rejectRepair && attempts.length) ? 'REVISE' : 'ACCEPT' };
      }
      assert.equal(role, 'bobcat');
      if (oversized) return { status: 'REROUTE_REQUIRED', reroute_to: 'bulldozer' };
      return worker(packet, opts);
    },
    invokeZen(req) {
      calls.push('zen');
      reviews.push(req);
      if (pending) {
        pending = false;
        throw new Error('offline');
      }
      const reason = rejections.shift();
      return { milestone_id: req.milestone_id, plan_version: req.plan_version, result_ref: req.result_ref,
        verdict: reason ? 'NO-GO' : 'GO',
        verification_evidence: req.contract.acceptance_criteria.map(criterion =>
          ({ classification: 'OBSERVED', criterion, result: 'checked' })),
        ...(reason ? { repair_needs: reason, repair_milestones: targets } : {}) };
    },
  };
  const cli = (command = 'run', ...args) => main([command, '--ledger', ledger, ...args], deps);
  if (legacy) {
    legacyLedger(plan).save(ledger);
  } else {
    const path = join(cwd, 'plan.json');
    writeFileSync(path, JSON.stringify(plan));
    await cli('init', '--plan', path);
  }
  return { cwd, calls, reviews, assignments, attempts, cli, load: () => LedgerKernel.load(ledger) };
}

for (const status of ['DONE', 'READY']) {
  for (const ref of [null, '', '  ', undefined, 'worker-claim']) {
    test(`${status} ref ${JSON.stringify(ref)} uses the delivered tree in one Bobcat call`, async t => {
      const report = { status, candidate_artifact_ref: ref };
      const h = await fixture(t, { report });
      await h.cli();
      assert.deepEqual(h.calls.slice(1), ['bobcat', 'strix-halo']);
      const digest = computeDeliveredTreeDigest(['a.js'], { cwd: h.cwd });
      const ledger = h.load();
      assert.equal(ledger.evidence[ledger.accepted_results.a].candidate_artifact_ref, digest);
      writeFileSync(join(h.cwd, 'a.js'), 'drift');
      await assert.rejects(h.cli(), StaleVerdictError);
    });
  }
}

test('verification cannot silently rebind a worker report to different files', async t => {
  const h = await fixture(t, { verify: ['echo changed >> a.js'] });
  await assert.rejects(h.cli());
  assert.ok(!h.calls.includes('strix-halo'));
  assert.deepEqual(h.load().accepted_results, {});
});

test('integrated completion accepts separate Halo observations but not empty observations', async t => {
  const haloObservations = [{ classification: 'OBSERVED', result: 'independent file inspection' }];
  const h = await fixture(t, { haloObservations });
  await h.cli('run', '--all');
  const state = h.load();
  assert.equal(state.declareGlobalCompletion({ cwd: h.cwd }).completed, true);
  for (const id of ['a', 'b']) {
    const review = state.halo_reviews[id];
    assert.deepEqual(review.reviewer_observations, haloObservations);
    assert.deepEqual(review.evidence_basis, state.evidence[state.accepted_results[id]].verification_evidence);
    assert.notDeepEqual(review.evidence_basis, review.reviewer_observations);
  }
  const empty = await fixture(t, { haloObservations: [] });
  await assert.rejects(empty.cli('run', '--all'));
  assert.ok(!empty.calls.includes('zen'));
  assert.throws(() => empty.load().declareGlobalCompletion({ cwd: empty.cwd }));
});

test('Halo alone advances dependencies; final GO covers both identically worded criteria', async t => {
  const h = await fixture(t);
  await h.cli();
  assert.deepEqual(h.calls, ['piledriver', 'bobcat', 'strix-halo']);
  const staged = h.load();
  assert.deepEqual(staged.completed_milestones, []);
  assert.deepEqual(Object.keys(staged.accepted_results), ['a']);
  assert.throws(() => staged.declareGlobalCompletion({ cwd: h.cwd }));
  assert.equal((await h.cli()).out.global_completion.completed, true);
  assert.deepEqual(h.calls.slice(1), ['bobcat', 'strix-halo', 'bobcat', 'strix-halo', 'zen']);
  assert.deepEqual(h.reviews[0].contract.acceptance_criteria, ['[a] passes', '[b] passes']);
  assert.deepEqual(h.load().verification, {});
  assert.equal(h.load()._verification_history.length, 1);
});

test('Halo rejection prevents the next milestone and review-only bypass', async t => {
  const h = await fixture(t, { revise: true });
  await assert.rejects(h.cli('run', '--all'));
  await assert.rejects(h.cli('run', '--milestone', 'b'));
  await assert.rejects(h.cli('review'));
  assert.deepEqual(h.calls, ['piledriver', 'bobcat', 'strix-halo']);
});

test('integrated rejection repairs only the named earlier milestone then renews both gates', async t => {
  const h = await fixture(t, { rejections: ['bad a'] });
  assert.equal((await h.cli('run', '--all')).code, 0);
  assert.deepEqual(h.calls.slice(-4), ['zen', 'bobcat', 'strix-halo', 'zen']);
  assert.deepEqual(h.assignments, ['a', 'b', 'a']);
  assert.equal(h.load()._halo_review_history.length, 3);
  assert.notEqual(h.reviews[0].result_ref, h.reviews[1].result_ref);
});

test('multiple findings repair in dependency order and share one final gate', async t => {
  const h = await fixture(t, { rejections: ['both'], targets: ['b', 'a'] });
  assert.equal((await h.cli('run', '--all')).code, 0);
  assert.deepEqual(h.assignments, ['a', 'b', 'a', 'b']);
  assert.deepEqual(h.calls.slice(-5), ['bobcat', 'strix-halo', 'bobcat', 'strix-halo', 'zen']);
  assert.deepEqual(h.attempts, [['a', 1], ['b', 1]]);
  assert.equal(h.load().repairs_used, 1);
});

const three = ['a', 'b', 'c'];
test('one Zen rejection repairs three milestones in one round before a single new GO', async t => {
  const h = await fixture(t, { ids: three, targets: three, rejections: ['all three'] });
  const result = await h.cli('run', '--all');
  assert.deepEqual(h.assignments, [...three, ...three]);
  assert.deepEqual(h.attempts, three.map(id => [id, 1]));
  assert.equal(result.code, 0);
  assert.ok(result.out.global_completion.completed);
  assert.equal(h.load().repairs_used, 1);
  assert.equal(h.reviews.length, 2);
  assert.equal(h.load()._halo_review_history.length, 6);
});

test('three-target repairs stop after two complete rounds, including on resume', async t => {
  const h = await fixture(t, { ids: three, targets: three, rejections: ['first', 'second', 'third'] });
  const result = await h.cli('run', '--all');
  assert.equal(result.code, 2);
  assert.ok(result.out.results.at(-1).question);
  assert.equal((await h.cli('run', '--all')).code, 2);
  assert.deepEqual(h.attempts, [1, 2].flatMap(round => three.map(id => [id, round])));
  assert.equal(h.load().repairs_used, 2);
  assert.equal(h.reviews.length, 3);
  assert.equal(h.calls.filter(role => role === 'instinct').length, 1);
});

test('status and resume preserve a partially drained second repair round', async t => {
  const h = await fixture(t, { ids: three, targets: three, rejections: ['first', 'second'] });
  const save = LedgerKernel.prototype.save;
  const checkpoint = t.mock.method(LedgerKernel.prototype, 'save', function (path) {
    save.call(this, path);
    if (this.repairs_used === 2 && this.current_milestone === null && this.repair_queue[0] === 'b') {
      throw new Error('checkpoint');
    }
  });
  await assert.rejects(h.cli('run', '--all'), /checkpoint/);
  checkpoint.mock.restore();
  const { out } = await h.cli('status');
  assert.equal(out.next_milestone, 'b');
  assert.deepEqual(out.state.repair_attempted, ['a']);
  assert.deepEqual(out.state.repair_queue, ['b', 'c']);
  assert.equal(out.state.repairs_used, 2);
  assert.equal((await h.cli('run', '--all')).code, 0);
  assert.deepEqual(h.attempts, [1, 2].flatMap(round => three.map(id => [id, round])));
  assert.equal(h.calls.filter(role => role === 'instinct').length, 1);
  assert.equal(h.reviews.length, 3);
});

test('a failed repair cannot redispatch the same target after reload', async t => {
  const h = await fixture(t, { rejections: ['defect'], rejectRepair: true });
  await assert.rejects(h.cli('run', '--all'), /REVISE/);
  const result = await h.cli('run', '--all');
  assert.equal(result.code, 2);
  assert.ok(result.out.results.at(-1).question);
  assert.deepEqual(h.attempts, [['a', 1]]);
  assert.equal(h.reviews.length, 1);
});

test('too-large worker scope blocks without delegation or a gate waiver', async t => {
  const h = await fixture(t, { oversized: true });
  assert.equal((await h.cli('run', '--all')).code, 2);
  assert.deepEqual(h.calls, ['piledriver', 'bobcat']);
  assert.equal(h.load().blockers.length, 1);
});

test('drift before a dependent milestone prevents dispatch; stale Halo cannot authorize progress', async t => {
  const h = await fixture(t);
  await h.cli();
  const ledger = h.load();
  ledger.invalidateStaleHaloReviews();
  assert.throws(() => ledger.delegate('b', { cwd: h.cwd }), StaleVerdictError);
  writeFileSync(join(h.cwd, 'a.js'), 'external');
  await assert.rejects(h.cli(), StaleVerdictError);
  assert.deepEqual(h.assignments, ['a']);
});

test('integrated GO cannot omit criteria, mismatch plan, or reference a different result', async t => {
  const h = await fixture(t, { pending: true });
  await assert.rejects(h.cli('run', '--all'), /offline/);
  const ledger = h.load();
  const [request] = h.reviews;
  const go = {
    milestone_id: request.milestone_id, plan_version: request.plan_version, result_ref: request.result_ref,
    verdict: 'GO', verification_evidence: request.contract.acceptance_criteria.map(criterion =>
      ({ classification: 'OBSERVED', criterion, result: 'ok' })),
  };
  for (const patch of [{ plan_version: 99 }, { result_ref: 'other' },
    { verification_evidence: go.verification_evidence.slice(1) }, { is_stale: true }]) {
    assert.throws(() => ledger.recordFinalGate({ ...go, ...patch }, h.cwd));
  }
  assert.deepEqual(ledger.completed_milestones, []);
  assert.equal((await h.cli('review')).code, 0);
  assert.ok(h.load().declareGlobalCompletion({ cwd: h.cwd }).completed);
});

for (const reasons of [['same', 'same'], ['one', 'two', 'three']]) {
  test(`repair stops durably after ${reasons.length - 1} attempts`, async t => {
    const h = await fixture(t, { rejections: [...reasons] });
    const stopped = await h.cli('run', '--all');
    assert.equal(stopped.code, 2);
    assert.ok(stopped.out.results.at(-1).question);
    assert.equal((await h.cli('run', '--all')).code, 2);
    assert.equal(h.assignments.length, reasons.length + 1);
    assert.equal(h.load()._verification_history.length, reasons.length);
    if (reasons.length === 3) assert.equal(h.load().evidence.alt_framing.length, 1);
  });
}

test('current fingerprints, including overlapping scopes, are required after GO', async t => {
  const h = await fixture(t, { overlap: true });
  assert.ok((await h.cli('run', '--all')).out.global_completion);
  writeFileSync(join(h.cwd, 'shared.js'), 'changed');
  assert.throws(() => h.load().declareGlobalCompletion({ cwd: h.cwd }), StaleVerdictError);
  await assert.rejects(h.cli('run', '--all'), StaleVerdictError);
});

test('interruption restores only the report; pending final review resumes without another worker', async t => {
  const h = await fixture(t, { interrupt: true, pending: true });
  await assert.rejects(h.cli('run', '--all'), /offline/);
  assert.throws(() => h.load().declareGlobalCompletion({ cwd: h.cwd }));
  const before = h.calls.length;
  assert.ok((await h.cli('run', '--all')).out.global_completion);
  assert.deepEqual(h.calls.slice(before), ['zen']);
  assert.deepEqual(h.assignments, ['a', 'b']);
});

test('unmarked in-progress ledger resumes with Bulldozer and per-milestone Zen', async t => {
  const h = await fixture(t, { legacy: true });
  await h.cli();
  assert.deepEqual(h.load().completed_milestones, ['a']);
  assert.ok((await h.cli()).out.global_completion);
  assert.deepEqual(h.calls.slice(1), ['bulldozer', 'strix-halo', 'zen', 'bulldozer', 'strix-halo', 'zen']);
  assert.equal(h.load().toJSON().execution_policy, undefined);
});

test('Bobcat cannot invoke Halo through the controller, kernel or Studio', async t => {
  const h = await fixture(t);
  const ledger = h.load();
  ledger.delegate('a');
  const c = new SteamrollerController({ ledger, invokeSpecialist: () => assert.fail() });
  await assert.rejects(c.invokeStrixHalo({}, { caller: 'bobcat' }));
  assert.throws(() => ledger.recordHaloReview({ caller: 'bobcat' }));
  assert.equal(isDelegationAllowed('bobcat', 'strix-halo'), false);
  assert.throws(() => nativeSpecialist('strix-halo', { caller: 'bobcat' }),
    { error: 'AUTHORITY_EXPANSION_DENIED' });
  assert.equal(invoke('strix-halo', {}, { caller: 'bobcat' }).error, 'DELEGATION_TARGET_DENIED');
});

test('two independent escalated Track L runs still receive separate final verdicts', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-l-escalations-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const ledgerPath = join(cwd, 'ledger.json');
  for (const runId of ['first', 'second']) {
    writeFileSync(join(cwd, `${runId}.txt`), runId);
    const controller = new SteamrollerController({
      cwd, ledgerPath, requireInitialPlanning: false,
      invokeHalo: req => ({ ...req, verdict: 'ACCEPT' }),
      invokeZen: req => ({
        milestone_id: req.milestone_id, plan_version: req.plan_version, result_ref: req.result_ref,
        verdict: 'GO', verification_evidence: [{ classification: 'OBSERVED', result: 'checked' }],
      }),
    });
    await controller.runTrackL({ runId, task: 'Check file',
      workerResult: { status: 'READY', changes_made: [`${runId}.txt`] },
      highRiskEscalation: true });
  }
  assert.deepEqual(LedgerKernel.load(ledgerPath).completed_milestones, ['first', 'second']);
});
