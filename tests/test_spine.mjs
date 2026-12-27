import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { advisorGateEnabled, decideRepairAction, MAX_REPAIR_ATTEMPTS, MinimalSpine, recommendNeedsAlt, repairStopQuestion, SteamrollerController, SteamrollerSpine, TrackRunner, zenNoGoSignature } from '../scripts/spine.mjs';
import { AuthoritativeLedger, computeDeliveredTreeDigest, StaleVerdictError, UncoveredCriteriaError, uncoveredAcceptanceCriteria } from '../scripts/ledger.mjs';
import { AuthorityExpansionError, ModelRouter } from '../src/core/model-router.mjs';
import { LightweightLog, computeAcceptanceDigest, computeDiffDigest } from '../src/core/lightweight-log.mjs';
import { InvalidHandoffPacketError, InvalidResponseFormatError, composeBoundedPrompt, invoke, parseResponseEnvelope } from '../scripts/runner.mjs';
import { runCoverageProbes, snapshotScope } from '../scripts/coverage.mjs';
import { legacyLedger } from './fixtures/legacy-ledger.mjs';

const observed = [{ classification: 'OBSERVED', criterion: 'content matches milestone ID', result: 'artifact inspected' }];
const plan = () => ({
  goal: 'Deliver two bounded artifacts', constraints: ['No default activation'],
  decision_invariants: [], plan_version: 'v1',
  milestones: ['one', 'two'].map((id, index) => ({
    id, title: id, objective: `Deliver ${id}`, bounded_scope: [`${id}.txt`],
    acceptance_criteria: ['content matches milestone ID'], non_goals: ['activation'],
    dependencies: index ? ['one'] : [],
  })),
});
const candidate = (contract, patch = {}) => ({
  milestone_id: contract.milestone_id, plan_version: contract.plan_version,
  status: 'DONE', changes_made: contract.bounded_scope,
  verification_evidence: observed, unresolved_unknowns: [], scope_deviations: [],
  candidate_artifact_ref: 'sha256:fixture-version', ...patch,
});
const verdict = (request, patch = {}) => ({
  milestone_id: request.milestone_id, plan_version: request.plan_version,
  result_ref: request.result_ref, verdict: 'GO', verification_evidence: observed, ...patch,
});
const envelope = value => parseResponseEnvelope(JSON.stringify({
  status: 'SUCCESS', response: JSON.stringify(value),
}));

function fixture(t, { output, review, initialPlan = plan(), invokeSpecialist, runnerOptions } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-spine-'));
  const ledgerPath = join(dir, 'ledger.json');
  const calls = [];
  let spine;
  let inBulldozerOutput = false;
  const invokeRole = async (role, packet, runnerOptions = {}) => {
    calls.push(role);
    // Exercise the shipped runner boundary, not an invented packet transport.
    assert.ok(composeBoundedPrompt(role, packet));
    const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
    if (role === 'piledriver') return envelope({ recommendation: 'retain plan' });
    assert.equal(role, 'bulldozer');
    if (output) {
      inBulldozerOutput = true;
      try {
        return envelope(await output(contract, { spine, dir, calls, runnerOptions }));
      } finally {
        inBulldozerOutput = false;
      }
    }
    // Model only the native host: Bobcat creates a real artifact and reports
    // READY inside Bulldozer, which independently checks it before issuing DONE.
    calls.push('bobcat');
    const artifact = join(dir, `${contract.milestone_id}.txt`);
    writeFileSync(artifact, contract.milestone_id);
    const worker = { status: 'READY', artifact };
    assert.equal(worker.status, 'READY');
    assert.equal(readFileSync(worker.artifact, 'utf8'), contract.milestone_id);
    const hash = createHash('sha256').update(readFileSync(artifact)).digest('hex');
    return envelope(candidate(contract, { candidate_artifact_ref: `sha256:${hash}` }));
  };
  const defaultInvokeSpecialist = async (role, packet, options) => {
    calls.push(role);
    if (output && !inBulldozerOutput && role !== 'strix-halo') {
      return await output(packet, { spine, dir, calls, runnerOptions: options });
    }
    if (role === 'jaguar') {
      return { status: 'SUCCESS', findings: [`factual discovery for ${packet.milestone_id}`] };
    }
    if (role === 'puma') {
      return { status: 'READY', edits: [`mechanical text edit for ${packet.milestone_id}`] };
    }
    if (role === 'bobcat') {
      const artifact = join(dir, `${packet.milestone_id}.txt`);
      writeFileSync(artifact, packet.milestone_id);
      return { status: 'READY', artifact };
    }
    if (role === 'strix-halo') {
      return {
        caller: packet.caller ?? options?.caller ?? 'bulldozer',
        candidate_id_or_run_id: packet.candidate_id_or_run_id,
        reviewed_diff_digest: packet.reviewed_diff_digest,
        acceptance_criteria_digest: packet.acceptance_criteria_digest,
        plan_version: packet.plan_version,
        evidence_basis: packet.evidence_basis,
        verdict: 'ACCEPT',
        notes: 'contract verified locally',
      };
    }
    throw new Error(`Unexpected specialist role: ${role}`);
  };
  const invokeZen = async request => {
    calls.push('zen');
    const disk = AuthoritativeLedger.load(ledgerPath).getState();
    assert.equal(disk.current_milestone, request.milestone_id);
    assert.ok(!disk.completed_milestones.includes(request.milestone_id));
    assert.equal(request.candidate.status, 'DONE');
    assert.ok(Object.isFrozen(request.candidate));
    assert.ok(JSON.stringify(disk.evidence).includes(request.result_ref));
    if (review) return review(request);
    const bytes = readFileSync(join(dir, `${request.milestone_id}.txt`));
    assert.equal(bytes.toString(), request.milestone_id);
    assert.equal(computeDeliveredTreeDigest([`${request.milestone_id}.txt`], { cwd: dir }),
      request.candidate.delivered_tree_digest);
    return verdict(request);
  };
  const options = {
    ledgerPath,
    invokeRole,
    invokeZen,
    invokeSpecialist: invokeSpecialist ?? defaultInvokeSpecialist,
    requireInitialPlanning: false,
    ...(runnerOptions ? { runnerOptions } : {}),
  };
  legacyLedger(initialPlan).save(ledgerPath);
  spine = new MinimalSpine(options);
  let owner = spine;
  t.after(() => {
    owner.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const resume = (overrides = {}) => {
    owner.close();
    owner = new MinimalSpine({ ...options, ...overrides });
    return owner;
  };
  return { spine, options, calls, ledgerPath, dir, resume };
}

test('planning stays advisory; native work and independent GO survive fresh resume', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const before = f.spine.state;
  await f.spine.requestPlan('Assess the existing plan');
  assert.deepEqual(f.spine.state, before);
  await assert.rejects(f.spine.runMilestone('two'));
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.deepEqual(f.calls, ['piledriver', 'bulldozer', 'bobcat', 'strix-halo', 'zen']);
  assert.deepEqual(f.spine.state.completed_milestones, ['one']);
  assert.throws(() => f.spine.declareGlobalCompletion());
  const resumed = f.resume();
  await resumed.runMilestone('two');
  assert.equal(resumed.declareGlobalCompletion().completed, true);
  assert.deepEqual(resumed.state.completed_milestones, ['one', 'two']);
  assert.equal(resumed.state.current_milestone, null);
});

for (const status of ['READY', undefined, null, '', 'ACCEPT', 'GO', 'done']) {
  test(`candidate status ${String(status)} is not explicit DONE`, async t => {
    const f = fixture(t, { output: contract => candidate(contract, { status }) });
    await assert.rejects(f.spine.runMilestone('one'), /explicit Bulldozer DONE/);
    assert.ok(!f.calls.includes('zen'));
    assert.deepEqual(f.spine.state.completed_milestones, []);
    assert.equal(f.spine.state.current_milestone, null);
    assert.throws(() => f.spine.declareGlobalCompletion());
  });
}

for (const role of ['zen', 'piledriver', 'steamroller', 'excavator', 'unknown']) {
  for (const status of ['DONE', 'BLOCKED', 'NEEDS_DEEP']) {
    test(`native packet delegation to ${role} rejects ${status} before review`, async t => {
      const f = fixture(t, {
        output: contract => candidate(contract, { status, delegations: [{ role }] }),
      });
      await assert.rejects(f.spine.runMilestone('one'), error =>
        error instanceof InvalidHandoffPacketError
        && error.error === 'INVALID_HANDOFF_PACKET'
        && error.message.includes(`"${role}"`));
      assert.deepEqual(f.calls, ['bulldozer']);
      const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
      assert.deepEqual(disk.completed_milestones, []);
      assert.equal(disk.current_milestone, null);
      assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
      assert.throws(() => f.spine.declareGlobalCompletion());
    });
  }
}

for (const delegations of [null, {}, 'bobcat', [{}], [null], [[]], ['bobcat'],
  [{ role: null }], [{ role: 1 }], [{ role: '' }], [{ role: ' ' }],
  [{ role: 'bobcat' }, {}]]) {
  test(`malformed native delegations fail closed: ${JSON.stringify(delegations)}`, async t => {
    const f = fixture(t, {
      output: contract => candidate(contract, { delegations }),
    });
    await assert.rejects(f.spine.runMilestone('one'), error =>
      error instanceof InvalidHandoffPacketError && error.error === 'INVALID_HANDOFF_PACKET');
    assert.deepEqual(f.calls, ['bulldozer']);
    const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
    assert.deepEqual(disk.completed_milestones, []);
    assert.equal(disk.current_milestone, null);
    assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
  });
}

for (const delegations of [[], [{ role: 'bobcat' }, { role: 'jaguar' }],
  [{ role: 'puma' }],
  [{ role: 'strix-halo', verdict: 'ACCEPT' }],
  [{ role: ' Bobcat ', task: 'bounded implementation' }],
  [{ role: 'bobcat' }, { role: 'strix-halo', verdict: 'ACCEPT' }]]) {
  test(`allowed native delegations enter independent review: ${JSON.stringify(delegations)}`, async t => {
    const f = fixture(t, {
      output: contract => candidate(contract, { delegations }),
      review: request => verdict(request),
    });
    assert.equal((await f.spine.runMilestone('one')).verified, true);
    assert.deepEqual(f.calls, ['bulldozer', 'strix-halo', 'zen']);
    assert.deepEqual(AuthoritativeLedger.load(f.ledgerPath).getState().completed_milestones, ['one']);
  });
}

for (const delegation of [
  { role: 'excavator' },
  { role: ' Excavator ', transport: 'scripts/excavator-agy.mjs', status: 'READY' },
  { role: 'excavator', transport: 'scripts/excavator-agy.mjs' },
  { role: 'excavator', transport: 'invoke_subagent' },
  { role: 'excavator', transport: 'scripts/other.mjs' },
  { role: 'excavator', transport: 42 },
]) {
  test(`retired excavator delegation is always rejected in NTG 2.0: ${JSON.stringify(delegation)}`, async t => {
    const f = fixture(t, {
      output: contract => candidate(contract, { delegations: [delegation] }),
    });
    await assert.rejects(f.spine.runMilestone('one'), error =>
      error instanceof InvalidHandoffPacketError
      && error.error === 'INVALID_HANDOFF_PACKET'
      && error.message.includes('"excavator"'));
    assert.deepEqual(f.calls, ['bulldozer']);
    const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
    assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
  });
}

test('construction cannot omit the independent Zen adapter', t => {
  const f = fixture(t);
  assert.throws(() => new MinimalSpine({ ledgerPath: f.ledgerPath }), /Zen/);
});

test('spine ownership refuses duplicate startup before reading or replacing state', async t => {
  const f = fixture(t);
  const before = readFileSync(f.ledgerPath, 'utf8');
  assert.match(readFileSync(`${f.ledgerPath}.lock`, 'utf8'), new RegExp(`^${process.pid}\\ntoken:[0-9a-f-]+\\n$`));
  for (const options of [f.options, { ...f.options, plan: plan() }]) {
    assert.throws(() => new MinimalSpine(options), { code: 'LEDGER_LOCKED' });
    assert.equal(readFileSync(f.ledgerPath, 'utf8'), before);
  }
  f.spine.close();
  f.spine.close();
  assert.equal(existsSync(`${f.ledgerPath}.lock`), false);
  await assert.rejects(f.spine.runMilestone('one'), /closed/);
  assert.throws(() => f.spine.adoptReplan(plan()), /closed/);
  assert.throws(() => f.spine.endInterruptedInvocation({ classification: 'OBSERVED' }), /closed/);
  const resumed = f.resume();
  assert.equal((await resumed.runMilestone('one')).verified, true);
});

test('failed spine initialization releases ownership', t => {
  const f = fixture(t);
  f.spine.close();
  assert.throws(() => new MinimalSpine({ ...f.options, plan: plan() }), /replace an existing ledger/);
  assert.equal(existsSync(`${f.ledgerPath}.lock`), false);
  assert.deepEqual(f.resume().state.completed_milestones, []);
});

for (const termination of ['normal', 'SIGINT', 'SIGTERM']) {
  test(`spine releases its process lock on ${termination}`, { timeout: 5000 }, async t => {
    const f = fixture(t);
    f.spine.close();
    const source = `
      import { MinimalSpine } from ${JSON.stringify(new URL('../scripts/spine.mjs', import.meta.url).href)};
      new MinimalSpine({ ledgerPath: process.argv[1], invokeZen: () => {} });
      process.on('message', () => process.exit(0));
      process.send('ready');
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, f.ledgerPath], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'close');
    const ready = once(child, 'message');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    assert.deepEqual(await ready, ['ready', undefined]);
    assert.match(readFileSync(`${f.ledgerPath}.lock`, 'utf8'), new RegExp(`^${child.pid}\\ntoken:[0-9a-f-]+\\n$`));
    assert.throws(() => new MinimalSpine(f.options), { code: 'LEDGER_LOCKED' });
    if (termination === 'normal') child.send('finish');
    else child.kill(termination);
    const [code] = await exited;
    assert.equal(code, termination === 'normal' ? 0 : termination === 'SIGINT' ? 130 : 143);
    assert.equal(existsSync(`${f.ledgerPath}.lock`), false);
    assert.deepEqual(f.resume().state.completed_milestones, []);
  });
}

for (const patch of [
  { status: 'READY' }, { plan_version: 'stale' }, { changes_made: null },
  { verification_evidence: [] }, { zen_verdict: 'GO' },
]) {
  test(`unwrapped candidate still rejects schema or authority mismatch ${JSON.stringify(patch)}`, async t => {
    const f = fixture(t);
    const spine = f.resume({
      invokeRole: (_role, packet) => {
        const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return parseResponseEnvelope(JSON.stringify({
          status: 'SUCCESS',
          response: `Result:\n\`\`\`json\n${JSON.stringify(candidate(contract, patch))}\n\`\`\`\nEnd.`,
        }));
      },
    });
    await assert.rejects(spine.runMilestone('one'));
    assert.ok(!f.calls.includes('zen'));
    assert.deepEqual(spine.state.completed_milestones, []);
    assert.equal(spine.state.current_milestone, null);
    assert.throws(() => spine.declareGlobalCompletion());
  });
}

test('unwrapped candidate still needs an independent matching Zen GO', async t => {
  const f = fixture(t, { review: request => verdict(request, {
    verdict: 'NO-GO', repair_needs: 'Correct the delivered content',
  }) });
  const spine = f.resume({
    invokeRole: (_role, packet) => {
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return parseResponseEnvelope(JSON.stringify({
        status: 'SUCCESS',
        response: `Result:\n\`\`\`json\n${JSON.stringify(candidate(contract))}\n\`\`\`\nEnd.`,
      }));
    },
  });
  const result = await spine.runMilestone('one');
  assert.equal(result.verified, false);
  // Stage 2 bounded repair: the repeated identical NO-GO signature stops the
  // run with a plain question after exactly one automatic repair.
  assert.deepEqual(f.calls, ['strix-halo', 'zen', 'strix-halo', 'zen']);
  assert.equal(typeof result.question, 'string');
  assert.ok(result.question.includes('one'));
  assert.deepEqual(spine.state.completed_milestones, []);
  assert.throws(() => spine.declareGlobalCompletion());
});

test('empty Bulldozer response after mutation records one durable invocation failure', async t => {
  const f = fixture(t);
  const script = join(f.dir, 'agy.mjs');
  const mutations = join(f.dir, 'mutations');
  writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.MUTATIONS_FILE, 'delegated edit\\n');
console.log(JSON.stringify({ status: 'SUCCESS', response: '' }));
`);
  chmodSync(script, 0o755);
  const spine = f.resume({
    invokeRole: invoke,
    runnerOptions: {
      agyPath: script,
      installedModels: [{ slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' }],
      env: { MUTATIONS_FILE: mutations },
    },
  });
  await assert.rejects(spine.runMilestone('one'), /EMPTY_RESPONSE.*"attempts":1/);
  assert.equal(readFileSync(mutations, 'utf8'), 'delegated edit\n');
  const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(disk.current_milestone, null);
  assert.deepEqual(disk.completed_milestones, []);
  assert.equal(disk.evidence.one.failure_evidence.length, 1);
  assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
  assert.match(disk.evidence.one.failure_evidence[0].evidence.error, /EMPTY_RESPONSE.*"attempts":1/);
  assert.ok(!f.calls.includes('zen'));
  assert.deepEqual(f.resume().state, disk);
});

test('prose in a SUCCESS envelope persists a typed failure without promotion', async t => {
  const f = fixture(t);
  const spine = f.resume({
    invokeRole: () => parseResponseEnvelope(JSON.stringify({
      status: 'SUCCESS', response: 'I have delegated the work and am awaiting findings.',
    })),
  });
  await assert.rejects(spine.runMilestone('one'), /INVALID_RESPONSE_FORMAT/);
  const saved = f.resume().state;
  assert.deepEqual(saved.completed_milestones, []);
  assert.equal(saved.current_milestone, null);
  assert.ok(JSON.stringify(saved.evidence).includes('INVALID_RESPONSE_FORMAT'));
  assert.ok(!f.calls.includes('zen'));
});

for (const field of ['verdict', 'zen_verdict', 'result_ref']) {
  test(`candidate cannot supply supervisor or reviewer authority: ${field}`, async t => {
    const f = fixture(t, { output: contract => candidate(contract, { [field]: 'GO' }) });
    await assert.rejects(f.spine.runMilestone('one'), /cannot issue/);
    assert.ok(!f.calls.includes('zen'));
    assert.deepEqual(f.spine.state.completed_milestones, []);
    const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
    assert.deepEqual(disk, f.spine.state);
    assert.equal(disk.current_milestone, null);
    assert.deepEqual(disk.verification, {});
    assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
    assert.match(disk.evidence.one.failure_evidence[0].evidence.error, /cannot issue/);
    assert.equal(disk.evidence.one.candidate, undefined);
    assert.throws(() => f.spine.declareGlobalCompletion());
    assert.deepEqual(f.resume().state, disk);
  });
}

for (const patch of [
  { verdict: 'NOT_REQUIRED' }, { verdict: undefined }, { plan_version: 'v0' },
  { milestone_id: 'two' }, { result_ref: 'forged-ref' }, { verification_evidence: [] },
  { verification_evidence: [{ classification: 'INFERRED' }] },
]) {
  test(`invalid independent review cannot promote: ${JSON.stringify(patch)}`, async t => {
    const f = fixture(t, { review: request => verdict(request, patch) });
    await assert.rejects(f.spine.runMilestone('one'));
    assert.deepEqual(f.spine.state.completed_milestones, []);
    assert.deepEqual(f.resume().state.completed_milestones, []);
  });
}

test('unobserved Zen evidence error names the criterion', async t => {
  const f = fixture(t, { review: request => verdict(request, {
    verification_evidence: [...observed, { classification: 'INFERRED', criterion: 'AC1 command' }],
  }) });
  await assert.rejects(f.spine.runMilestone('one'), /not observed: INFERRED: AC1 command/);
  assert.deepEqual(f.spine.state.completed_milestones, []);
});

test('Zen GO needs criterion-linked OBSERVED evidence for every acceptance criterion (#201)', async t => {
  const twoCriteria = plan();
  twoCriteria.milestones[0].acceptance_criteria = ['content matches milestone ID', 'artifact hash bound'];
  const covered = [
    { classification: 'OBSERVED', criterion: 'content matches milestone ID', result: 'artifact inspected' },
    { classification: 'OBSERVED', criterion: 'artifact hash bound', result: 'sha256 verified' },
  ];
  const withEvidence = verification_evidence => fixture(t, {
    initialPlan: twoCriteria,
    review: request => verdict(request, { verification_evidence }),
  });

  // Substance-free OBSERVED evidence (issue #201 A6 reproduction)
  const a6 = withEvidence([{ classification: 'OBSERVED' }]);
  await assert.rejects(a6.spine.runMilestone('one'), error =>
    error instanceof UncoveredCriteriaError
    && JSON.stringify(error.uncovered)
      === JSON.stringify(['content matches milestone ID', 'artifact hash bound']));
  assert.deepEqual(a6.spine.state.completed_milestones, []);

  // GO missing one criterion names the uncovered criterion
  const missing = withEvidence([covered[0]]);
  await assert.rejects(missing.spine.runMilestone('one'), error =>
    error instanceof UncoveredCriteriaError
    && JSON.stringify(error.uncovered) === JSON.stringify(['artifact hash bound']));

  // An all-whitespace result does not cover its criterion
  const blank = withEvidence([{ ...covered[0], result: '  ' }, covered[1]]);
  await assert.rejects(blank.spine.runMilestone('one'), UncoveredCriteriaError);

  // The milestone stays incomplete on disk after each rejection (the failure
  // recording clears the active invocation but never completes the milestone)
  const disk = AuthoritativeLedger.load(missing.ledgerPath).getState();
  assert.deepEqual(disk.completed_milestones, []);
  assert.equal(disk.current_milestone, null);
  assert.ok(!disk.verification.one);

  // A fully covered GO still promotes and survives restore
  const full = withEvidence(covered);
  assert.equal((await full.spine.runMilestone('one')).verified, true);
  const restored = AuthoritativeLedger.load(full.ledgerPath).getState();
  assert.deepEqual(restored.completed_milestones, ['one']);
});

for (const repair_needs of [undefined, null, '', '   ', [], {}, 42]) {
  test(`NO-GO rejects unactionable repair needs: ${JSON.stringify(repair_needs)}`, async t => {
    const f = fixture(t, { review: request => verdict(request, {
      verdict: 'NO-GO', repair_needs, reason: 'A reason does not replace repair_needs',
    }) });
    await assert.rejects(f.spine.runMilestone('one'), error =>
      error instanceof InvalidHandoffPacketError && error.error === 'INVALID_HANDOFF_PACKET');
    const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
    assert.deepEqual(disk.completed_milestones, []);
    assert.equal(disk.current_milestone, null);
    assert.deepEqual(disk.verification, {});
    assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
    assert.match(disk.evidence.one.failure_evidence[0].evidence.error, /repair_needs/);
    assert.deepEqual(f.resume().state, disk);
    assert.throws(() => f.spine.declareGlobalCompletion());
  });
}

test('NO-GO preserves incompletion; a repaired artifact gets a distinct reviewed reference', async t => {
  let attempt = 0;
  const refs = [];
  const diskAtReview = [];
  const f = fixture(t, {
    output: (contract, { dir }) => {
      writeFileSync(join(dir, 'one.txt'), `revision-${++attempt}`);
      return candidate(contract);
    },
    review: request => {
      refs.push(request.result_ref);
      diskAtReview.push(AuthoritativeLedger.load(f.ledgerPath).getState());
      return verdict(request, {
        verdict: attempt === 1 ? 'NO-GO' : 'GO', repair_needs: 'Deliver the corrected revision',
      });
    },
  });
  // Stage 2 bounded repair: the NO-GO drives one automatic repair delegation
  // inside the same run, and the repaired artifact is reviewed under a new
  // result_ref before the milestone may complete.
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.equal(refs.length, 2);
  assert.notEqual(refs[0], refs[1]);
  assert.deepEqual(diskAtReview[0].completed_milestones, []);
  assert.equal(diskAtReview[0].verification.one, undefined);
  assert.deepEqual(f.spine.state.completed_milestones, ['one']);
  assert.equal(f.spine.state.verification.one.verdict, 'GO');
});

for (const status of ['BLOCKED', 'NEEDS_DEEP']) {
  test(`${status} returns evidence without promotion or automatic planner invocation`, async t => {
    const f = fixture(t, { output: contract => candidate(contract, {
      status,
      blockers: [{
        id: 'b1', description: 'required capability unavailable',
        affects_milestone: 'two', escalation_path: 'worker-forged',
        created_at: '1999-01-01T00:00:00.000Z', extra_worker_key: 'must not leak',
      }],
      escalation_needs: ['Resolve interface decision'],
    }) });
    const result = await f.spine.runMilestone('one');
    assert.equal(result.status, status);
    assert.equal(result.verified, false);
    assert.deepEqual(f.calls, ['bulldozer']);
    assert.equal(f.spine.state.current_milestone, null);
    assert.deepEqual(f.spine.state.completed_milestones, []);
    const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
    assert.deepEqual(disk, f.spine.state);
    assert.deepEqual(disk.verification, {});
    assert.equal(disk.blockers.length, 1);
    assert.notEqual(disk.blockers[0].id, 'b1');
    assert.match(disk.blockers[0].id, /^blocker-/);
    assert.equal(disk.blockers[0].description, 'required capability unavailable');
    assert.equal(disk.blockers[0].affects_milestone, 'one');
    assert.deepEqual(disk.blockers[0].escalation_path, ['Resolve interface decision']);
    assert.notEqual(disk.blockers[0].created_at, '1999-01-01T00:00:00.000Z');
    assert.deepEqual(Object.keys(disk.blockers[0]).sort(),
      ['affects_milestone', 'created_at', 'description', 'escalation_path', 'id']);
    const failure = disk.evidence.one.failure_evidence;
    assert.equal(failure.length, 1);
    assert.equal(failure[0].status, status);
    assert.deepEqual(failure[0].evidence, result.candidate);
    assert.deepEqual(failure[0].escalation_needs, ['Resolve interface decision']);
    assert.throws(() => f.spine.declareGlobalCompletion(), /active blocker/);
    assert.deepEqual(f.resume().state, disk);
  });
}

test('resolved ingress blocker permits global completion only after independent GO', async t => {
  const f = fixture(t);
  let first = true;
  const spine = f.resume({
    invokeRole: (...args) => {
      if (!first) return f.options.invokeRole(...args);
      first = false;
      const contract = JSON.parse(args[1].task.slice(args[1].task.indexOf('\n') + 1));
      return envelope(candidate(contract, {
        status: 'BLOCKED',
        blockers: [{ description: 'required capability unavailable' }],
      }));
    },
  });
  assert.equal((await spine.runMilestone('one')).status, 'BLOCKED');
  const blocked = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(blocked.blockers.length, 1);
  assert.deepEqual(blocked.completed_milestones, []);
  assert.equal((await spine.runMilestone('one')).verified, true);
  assert.equal((await spine.runMilestone('two')).verified, true);
  const reviewed = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.deepEqual(reviewed.completed_milestones, ['one', 'two']);
  assert.deepEqual(reviewed.blockers, blocked.blockers);
  assert.throws(() => spine.declareGlobalCompletion(), /active blocker/);
  const blockerId = blocked.blockers[0].id;
  assert.throws(() => spine.resolveBlocker(blockerId, { classification: 'INFERRED' }), /Observed/);
  assert.deepEqual(AuthoritativeLedger.load(f.ledgerPath).getState(), reviewed);
  const evidence = { classification: 'OBSERVED', result: 'capability restored and artifacts verified' };
  const resolution = spine.resolveBlocker(blockerId, evidence);
  const resolved = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.deepEqual(resolved.blockers, []);
  assert.deepEqual(resolved.evidence.resolved_blockers, [resolution]);
  assert.equal(resolution.blocker_id, blockerId);
  assert.deepEqual(resolution.resolution_evidence, evidence);
  assert.deepEqual(resolved.verification, reviewed.verification);
  const resumed = f.resume();
  assert.deepEqual(resumed.state, resolved);
  assert.equal(resumed.declareGlobalCompletion().completed, true);
});

test('repeated invocation failures bound prompts and retain hashed transcripts', async t => {
  const f = fixture(t);
  const promptSizes = [];
  const spine = f.resume({
    invokeRole: async (role, packet) => {
      promptSizes.push(Buffer.byteLength(composeBoundedPrompt(role, packet)));
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      assert.ok((contract.relevant_evidence[0]?.failure_evidence.length ?? 0) <= 5);
      // A failure may echo its input alongside a large Unicode stdout payload.
      return { ok: false, error: 'INVALID_OUTPUT', raw: packet.task + '漢😀'.repeat(10000) + 'stdout-tail' };
    },
  });
  for (let attempt = 0; attempt < 15; attempt++) {
    let originalError;
    await assert.rejects(spine.runMilestone('one'), error => {
      originalError = String(error);
      return /INVALID_OUTPUT/.test(originalError);
    });
    const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
    assert.deepEqual(disk, spine.state);
    assert.equal(disk.current_milestone, null);
    assert.equal(disk.evidence.one.failure_evidence.length, attempt + 1);
    const recorded = disk.evidence.one.failure_evidence.at(-1).evidence;
    const digest = createHash('sha256').update(originalError).digest('hex');
    assert.ok(Buffer.byteLength(recorded.error) <= 8 * 1024);
    assert.equal(recorded.error_digest, `sha256:${digest}`);
    assert.ok(recorded.error.includes(`sha256:${digest}`));
    assert.ok(recorded.error.startsWith('Error: bulldozer invocation failed:'));
    assert.ok(recorded.error.endsWith('stdout-tail"}'));
    assert.equal(readFileSync(recorded.transcript_ref, 'utf8'), originalError);
    assert.equal(join(`${f.ledgerPath}.transcripts`, `${digest}.txt`), recorded.transcript_ref);
  }
  // JSON may double preview bytes by escaping quotes/backslashes in echoed input.
  const failureBudget = 5 * (2 * 8 * 1024 + 1024);
  assert.ok(Math.max(...promptSizes) < promptSizes[0] + failureBudget);
  assert.ok(Math.max(...promptSizes) < 128 * 1024);
  assert.deepEqual(f.resume().state, spine.state);
});

test('runner TIMEOUT is durable and the same milestone can be redelegated', async t => {
  const f = fixture(t);
  let attempts = 0;
  const spine = f.resume({
    invokeRole: async (...args) => {
      attempts++;
      const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
      assert.equal(disk.current_milestone, 'one');
      assert.deepEqual(disk.completed_milestones, []);
      if (attempts === 1) return { ok: false, error: 'TIMEOUT' };
      assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
      return f.options.invokeRole(...args);
    },
  });
  await assert.rejects(spine.runMilestone('one'), /TIMEOUT/);
  const failed = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.deepEqual(failed, spine.state);
  assert.equal(failed.current_milestone, null);
  assert.deepEqual(failed.completed_milestones, []);
  assert.deepEqual(failed.verification, {});
  assert.deepEqual(f.calls, []);
  assert.equal(failed.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
  assert.equal(failed.evidence.one.failure_evidence[0].evidence.classification, 'OBSERVED');
  assert.match(failed.evidence.one.failure_evidence[0].evidence.error, /TIMEOUT/);
  assert.throws(() => spine.declareGlobalCompletion());
  const result = await spine.runMilestone('one');
  assert.equal(attempts, 2);
  assert.equal(result.verified, true);
  const recovered = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(recovered.current_milestone, null);
  assert.deepEqual(recovered.completed_milestones, ['one']);
  assert.equal(recovered.verification.one.result_ref, result.result_ref);
  assert.deepEqual(recovered.evidence.one.failure_evidence, failed.evidence.one.failure_evidence);
  assert.deepEqual(f.calls, ['bulldozer', 'bobcat', 'strix-halo', 'zen']);
});

test('pending review forbids concurrent work, replan, completion, and resumed retry', { timeout: 3000 }, async t => {
  let enterReview;
  let releaseReview;
  // Subscribe before starting the milestone; there are no sleeps or polling.
  const entered = new Promise(resolve => { enterReview = resolve; });
  const released = new Promise(resolve => { releaseReview = resolve; });
  const f = fixture(t, { review: async request => {
    enterReview();
    await released;
    return verdict(request);
  } });
  const running = f.spine.runMilestone('one');
  await entered;
  try {
    assert.deepEqual(f.spine.state.completed_milestones, []);
    await assert.rejects(f.spine.runMilestone('two'), /already active/);
    assert.throws(() => f.spine.adoptReplan(plan()), /already active/);
    assert.throws(() => f.spine.declareGlobalCompletion(), /already active/);
    assert.throws(() => new MinimalSpine(f.options), { code: 'LEDGER_LOCKED' });
    assert.throws(() => f.spine.close(), /active invocation/);
  } finally {
    releaseReview();
  }
  await running;
  assert.deepEqual(f.spine.state.completed_milestones, ['one']);
});

test('material replan invalidates old GO and requires fresh dependency-ordered review', async t => {
  let oldVerdict;
  let reuseOld = false;
  const f = fixture(t, { review: request => {
    if (reuseOld) return oldVerdict;
    oldVerdict = verdict(request);
    return oldVerdict;
  } });
  await f.spine.runMilestone('one');
  f.spine.adoptReplan({ ...plan(), plan_version: 'v2' });
  assert.equal(f.spine.state.plan_version, 'v2');
  assert.deepEqual(f.spine.state.completed_milestones, []);
  await assert.rejects(f.spine.runMilestone('two'));
  reuseOld = true;
  await assert.rejects(f.spine.runMilestone('one'), /current candidate binding/);
  reuseOld = false;
  await f.spine.runMilestone('one');
  assert.deepEqual(f.spine.state.completed_milestones, ['one']);
});

test('review invocation failure is persisted and rethrown', async t => {
  const f = fixture(t, { review: () => { throw new Error('native review failed'); } });
  await assert.rejects(f.spine.runMilestone('one'), /native review failed/);
  const disk = f.resume().state;
  assert.equal(disk.current_milestone, null);
  assert.deepEqual(disk.completed_milestones, []);
  assert.ok(JSON.stringify(disk.evidence).includes('native review failed'));
});

test('SIGKILL between durable delegation and candidate requires observed crash recovery', { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.spine.close();
  const source = `
    import { MinimalSpine } from ${JSON.stringify(new URL('../scripts/spine.mjs', import.meta.url).href)};
    const spine = new MinimalSpine({
      ledgerPath: process.argv[1],
      requireInitialPlanning: false,
      invokeRole: async () => {
        const released = new Promise(resolve => process.once('message', resolve));
        process.send('delegated');
        await released;
      },
      invokeZen: () => { throw new Error('Zen must not run before candidate'); },
    });
    await spine.runMilestone('one');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, f.ledgerPath], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'close');
  const delegated = once(child, 'message');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  assert.deepEqual(await delegated, ['delegated', undefined]);
  const interrupted = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(interrupted.current_milestone, 'one');
  assert.deepEqual(interrupted.completed_milestones, []);
  assert.equal(interrupted.evidence.one, undefined);
  assert.equal(interrupted.evidence.initial_planning?.v1?.status, 'SKIPPED');
  assert.equal(interrupted.evidence.initial_planning?.v1?.invoked, false);
  assert.equal(interrupted.evidence.initial_planning?.v1?.decision_reason, 'explicit_never_override');
  assert.deepEqual(interrupted.verification, {});
  const bytes = readFileSync(f.ledgerPath, 'utf8');
  assert.equal(child.kill('SIGKILL'), true);
  const [code, signal] = await exited;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  assert.equal(readFileSync(f.ledgerPath, 'utf8'), bytes);
  // SIGKILL cannot release ownership. Recover the stale lock only after the
  // exact owner is observed dead; never manufacture a clean ledger resume.
  assert.match(readFileSync(`${f.ledgerPath}.lock`, 'utf8'), new RegExp(`^${child.pid}\\ntoken:[0-9a-f-]+\\n$`));
  assert.throws(() => f.resume(), { code: 'LEDGER_LOCKED' });
  unlinkSync(`${f.ledgerPath}.lock`);
  const resumed = f.resume();
  assert.deepEqual(resumed.state, interrupted);
  await assert.rejects(resumed.runMilestone('one'), /already active/);
  assert.throws(() => resumed.endInterruptedInvocation({ classification: 'INFERRED' }), /Observed/);
  assert.equal(readFileSync(f.ledgerPath, 'utf8'), bytes);
  const evidence = { classification: 'OBSERVED', pid: child.pid, exit_code: code, signal };
  resumed.endInterruptedInvocation(evidence);
  assert.equal(resumed.state.current_milestone, null);
  const recovered = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.deepEqual(recovered, resumed.state);
  assert.deepEqual(recovered.completed_milestones, []);
  assert.equal(recovered.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
  assert.deepEqual(recovered.evidence.one.failure_evidence[0].evidence, evidence);
  const result = await resumed.runMilestone('one');
  assert.equal(result.verified, true);
  const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.deepEqual(disk.completed_milestones, ['one']);
  assert.equal(disk.verification.one.result_ref, result.result_ref);
  assert.deepEqual(disk.evidence.one.failure_evidence, recovered.evidence.one.failure_evidence);
});

test('candidate must bind current identity', async t => {
  for (const patch of [{ plan_version: 'v0' }, { milestone_id: 'two' }]) {
    const f = fixture(t, { output: contract => candidate(contract, patch) });
    await assert.rejects(f.spine.runMilestone('one'));
    assert.ok(!f.calls.includes('zen'));
    assert.deepEqual(f.spine.state.completed_milestones, []);
  }
});

for (const patch of [
  { candidate_artifact_ref: undefined },
  { candidate_artifact_ref: null },
  { candidate_artifact_ref: '' },
  { candidate_artifact_ref: ' ' },
  { candidate_artifact_ref: undefined, artifact_ref: 'sha256:alias-only' },
  { candidate_artifact_ref: 'sha256:matching', artifact_ref: 'sha256:matching' },
]) {
  test(`DONE artifact aliases are normalized before independent review: ${JSON.stringify(patch)}`, async t => {
    const f = fixture(t, {
      output: contract => candidate(contract, patch),
      review: request => {
        const digest = computeDeliveredTreeDigest(['one.txt'], { cwd: f.dir });
        assert.equal(request.candidate.candidate_artifact_ref, digest);
        assert.equal(request.candidate.payload.candidate_artifact_ref, digest);
        assert.ok(!('artifact_ref' in request.candidate.payload));
        return verdict(request);
      },
    });
    assert.equal((await f.spine.runMilestone('one')).verified, true);
    assert.deepEqual(f.calls, ['bulldozer', 'strix-halo', 'zen']);
  });
}

for (const patch of [
  { candidate_artifact_ref: {} },
  { candidate_artifact_ref: 42 },
  { candidate_artifact_ref: 'sha256:first', artifact_ref: 'sha256:second' },
]) {
  test(`invalid DONE binding is returned and corrected without a crash: ${JSON.stringify(patch)}`, async t => {
    let attempts = 0;
    const f = fixture(t, {
      output: contract => {
        attempts += 1;
        if (attempts === 1) return candidate(contract, patch);
        assert.equal(contract.invalid_handoff.error, 'INVALID_HANDOFF_PACKET');
        assert.deepEqual(contract.invalid_handoff.candidate.candidate_artifact_ref, patch.candidate_artifact_ref);
        assert.equal(contract.invalid_handoff.candidate.status, 'DONE');
        assert.ok(!f.calls.includes('zen'));
        const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
        assert.equal(disk.current_milestone, 'one');
        assert.deepEqual(disk.completed_milestones, []);
        assert.ok(!JSON.stringify(disk.evidence).includes('ref-sha256-'));
        return candidate(contract, { candidate_artifact_ref: 'sha256:corrected' });
      },
      review: request => {
        assert.equal(request.candidate.candidate_artifact_ref, computeDeliveredTreeDigest(['one.txt'], { cwd: f.dir }));
        return verdict(request);
      },
    });
    assert.equal((await f.spine.runMilestone('one')).verified, true);
    assert.deepEqual(f.calls, ['bulldozer', 'bulldozer', 'strix-halo', 'zen']);
    assert.deepEqual(f.resume().state.completed_milestones, ['one']);
  });
}

for (const patch of [
  { candidate_artifact_ref: [] },
  { candidate_artifact_ref: 'sha256:first', artifact_ref: 'sha256:second' },
]) {
  test(`invalid handoff correction stops after two retries: ${JSON.stringify(patch)}`, async t => {
    const f = fixture(t, { output: contract => candidate(contract, patch) });
    const result = await f.spine.runMilestone('one');
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.verified, false);
    assert.match(result.blockers[0], /Invalid handoff after 2 corrections/);
    assert.deepEqual(f.calls, ['bulldozer', 'bulldozer', 'bulldozer']);
    const disk = f.resume().state;
    assert.equal(disk.current_milestone, null);
    assert.deepEqual(disk.completed_milestones, []);
    const failure = disk.evidence.one.failure_evidence[0];
    assert.equal(failure.status, 'BLOCKED');
    assert.equal(failure.evidence.error, 'INVALID_HANDOFF_PACKET');
    assert.equal(failure.evidence.attempts, 3);
    assert.throws(() => f.spine.declareGlobalCompletion());
  });
}

test('Bulldozer can report BLOCKED instead of inventing an artifact during correction', async t => {
  let attempts = 0;
  const f = fixture(t, {
    output: contract => ++attempts === 1
      ? candidate(contract, { candidate_artifact_ref: 42 })
      : candidate(contract, { status: 'BLOCKED', blockers: ['Delivered version unavailable'] }),
  });
  assert.equal((await f.spine.runMilestone('one')).status, 'BLOCKED');
  assert.deepEqual(f.calls, ['bulldozer', 'bulldozer']);
  assert.equal(f.spine.state.current_milestone, null);
  assert.deepEqual(f.spine.state.completed_milestones, []);
});

test('specialists can be invoked under an active milestone without touching ledger state', async t => {
  let diskBefore;
  const f = fixture(t, {
    output: async (contract, { spine, dir }) => {
      // Record disk ledger state before any specialist call
      diskBefore = readFileSync(f.ledgerPath, 'utf8');

      // 1. Bulldozer invokes Jaguar for read-only retrieval
      const jaguarResult = await spine.invokeJaguar({ query: 'inspect existing components' });
      assert.deepEqual(jaguarResult, { status: 'SUCCESS', findings: ['factual discovery for one'] });

      // Ledger on disk is completely untouched by specialist invocation
      assert.equal(readFileSync(f.ledgerPath, 'utf8'), diskBefore);
      assert.deepEqual(spine.state.completed_milestones, []);
      assert.equal(spine.state.current_milestone, 'one');

      // 2. Bulldozer invokes Puma for mechanical edits
      const pumaResult = await spine.invokePuma({ files: ['one.txt'], instruction: 'format' });
      assert.deepEqual(pumaResult, { status: 'READY', edits: ['mechanical text edit for one'] });

      // Ledger on disk is still untouched
      assert.equal(readFileSync(f.ledgerPath, 'utf8'), diskBefore);
      assert.deepEqual(spine.state.completed_milestones, []);

      // 3. Bulldozer invokes Bobcat for implementation
      // Steamroller invokes Strix Halo for the local gate.
      const bobcatResult = await spine.invokeBobcat({ task: 'implement feature', advisor_gate: 'REQUIRED' });
      assert.equal(bobcatResult.status, 'READY');

      const artifact = bobcatResult.artifact;
      const hash = createHash('sha256').update(readFileSync(artifact)).digest('hex');
      const finalEvidence = [
        ...observed,
        { classification: 'OBSERVED', specialist: 'jaguar', findings: jaguarResult.findings },
        { classification: 'OBSERVED', specialist: 'puma', edits: pumaResult.edits },
        { classification: 'OBSERVED', specialist: 'strix-halo', verdict: 'ACCEPT' },
      ];
      const strixResult = await spine.invokeStrixHalo(
        {
          task: 'check implementation',
          candidate_id_or_run_id: `sha256:${hash}`,
          reviewed_diff_digest: computeDeliveredTreeDigest(contract.bounded_scope, { cwd: dir }),
          acceptance_criteria_digest: computeAcceptanceDigest(contract.acceptance_criteria),
          plan_version: contract.plan_version,
          evidence_basis: finalEvidence,
        },
        { caller: 'steamroller' }
      );
      assert.equal(strixResult.verdict, 'ACCEPT');

      // Ledger on disk is STILL untouched
      assert.equal(readFileSync(f.ledgerPath, 'utf8'), diskBefore);
      assert.deepEqual(spine.state.completed_milestones, []);

      // Bulldozer produces candidate with observed evidence
      return candidate(contract, {
        candidate_artifact_ref: `sha256:${hash}`,
        verification_evidence: finalEvidence,
      });
    },
  });

  const res = await f.spine.runMilestone('one');
  assert.equal(res.verified, true);
  assert.deepEqual(f.calls, ['bulldozer', 'jaguar', 'puma', 'bobcat', 'strix-halo', 'zen']);
  assert.deepEqual(f.spine.state.completed_milestones, ['one']);
  assert.equal(f.spine.state.current_milestone, null);
});

for (const role of ['jaguar', 'puma', 'bobcat', 'strix-halo']) {
  test(`${role} response strings use the fail-closed packet parser`, async t => {
    let response;
    let wrapped;
    const f = fixture(t, {
      invokeSpecialist: async (_role, packet) =>
        packet?.candidate_id_or_run_id
          ? {
              caller: packet.caller ?? 'steamroller',
              candidate_id_or_run_id: packet.candidate_id_or_run_id,
              reviewed_diff_digest: packet.reviewed_diff_digest,
              acceptance_criteria_digest: packet.acceptance_criteria_digest,
              plan_version: packet.plan_version,
              evidence_basis: packet.evidence_basis,
              verdict: 'ACCEPT',
            }
          : (wrapped ? { ok: true, response } : response),
      output: async (contract, { spine, dir }) => {
        const options = { caller: 'bulldozer' };
        for (wrapped of [true, false]) {
          for (response of [
            '{"status":"READY"}',
            '```json\n{"status":"READY"}\n```',
            'Result follows:\n{"status":"READY"}\nEnd.',
          ]) {
            const result = await spine.invokeSpecialist(role, { task: 'work' }, options);
            assert.deepEqual(result, { status: 'READY' });
            assert.ok(Object.isFrozen(result));
          }
          for (response of ['not JSON', '{"status":"READY"}{"status":"BLOCKED"}']) {
            await assert.rejects(
              spine.invokeSpecialist(role, { task: 'work' }, options),
              error => error instanceof InvalidResponseFormatError
                && error.error === 'INVALID_RESPONSE_FORMAT' && error.role === role,
            );
          }
        }
        writeFileSync(join(dir, `${contract.milestone_id}.txt`), contract.milestone_id);
        const hash = createHash('sha256').update(contract.milestone_id).digest('hex');
        return candidate(contract, { candidate_artifact_ref: `sha256:${hash}` });
      },
    });

    assert.equal((await f.spine.runMilestone('one')).verified, true);
  });
}

test('unhandled specialist parse failure durably fails the milestone before Zen', async t => {
  const f = fixture(t, {
    invokeSpecialist: async () => ({ ok: true, response: 'not JSON' }),
    output: async (_contract, { spine }) => spine.invokeBobcat({ task: 'work' }),
  });

  await assert.rejects(f.spine.runMilestone('one'), InvalidResponseFormatError);
  assert.ok(!f.calls.includes('zen'));
  const saved = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(saved.current_milestone, null);
  assert.deepEqual(saved.completed_milestones, []);
  assert.ok(JSON.stringify(saved.evidence).includes('INVALID_RESPONSE_FORMAT'));
});

// Stage-2 measurement (5 of 12 NTG runs ended before Zen): packet shapes copied from the
// recorded run transcripts. Puma answered a Bobcat-style DONE when re-invoked, Bobcat bound
// candidate_artifact_ref as null / an object, and changes_made came back as plain strings.
const stage2Packets = {
  pumaReroute: {
    status: 'REROUTE_REQUIRED', reroute_to: 'bobcat', reason: 'needs code awareness',
    changes_made: [], verification_evidence: [],
  },
  bobcatReadyNullRef: (file, evidenceKey = 'classification') => ({
    status: 'READY',
    changes_made: [{ path: file, lines: '2-10', summary: 'fixed' }],
    verification_evidence: [{ [evidenceKey]: 'OBSERVED', command: 'SKIP_LIVE_TESTS=1 npm test', exit_code: 0, summary: '3/3 tests passed' }],
    candidate_artifact_ref: null, unresolved_unknowns: [], scope_deviations: [],
  }),
  bobcatDoneObjectRef: (file, evidenceKey = 'classification') => ({
    milestone_id: 'm1', plan_version: 'v1', status: 'DONE', worker_role: 'bobcat',
    changes_made: [file],
    verification_evidence: [{ [evidenceKey]: 'OBSERVED', command: 'SKIP_LIVE_TESTS=1 npm test', exit_code: 0, summary: '3/3 tests passed' }],
    unresolved_unknowns: [], scope_deviations: [],
    candidate_artifact_ref: { base_commit: 'd702c08', files: { [file]: 'sha256:cca1856e' } },
  }),
  pumaDone: (file, evidenceKey = 'classification') => ({
    milestone_id: 'm1', plan_version: 'v1', status: 'DONE', worker_role: 'bobcat',
    changes_made: [{ path: file, lines: '2-10', summary: 'fixed' }],
    verification_evidence: [{ [evidenceKey]: 'OBSERVED', command: 'SKIP_LIVE_TESTS=1 npm test', exit_code: 0, summary: '3/3 tests passed' }],
    unresolved_unknowns: [], scope_deviations: [],
    candidate_artifact_ref: 'sha256:d450b2cc5d6d16bd7d447e34e1d99a171e2fc0736a8077711419634111e31ebb',
  }),
};

function directWorkerFixture(t, { objective, boundedScope, criterion, workerReply, zenVerdicts = ['GO'], legacy = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-packet-correction-'));
  for (const filePath of boundedScope) {
    const fullPath = join(dir, filePath);
    mkdirSync(join(fullPath, '..'), { recursive: true });
    writeFileSync(fullPath, 'baseline\n');
  }
  const calls = [];
  const plan = {
    goal: objective, constraints: [], decision_invariants: [], plan_version: 'v1', track: 'S',
    milestones: [{
      id: 'm1', title: 'm1', objective, bounded_scope: boundedScope,
      acceptance_criteria: [criterion], non_goals: [], dependencies: [],
    }],
  };
  if (legacy) legacyLedger(plan).save(join(dir, 'ledger.json'));
  const controller = new SteamrollerController({
    ledgerPath: join(dir, 'ledger.json'),
    track: 'S',
    cwd: dir,
    acquireLock: true,
    handleSignals: false,
    modelRouter: new ModelRouter({
      installedModels: [
        { slug: 'gemini-4-carbon-medium', description: 'Gemini 4 Carbon (Medium)' },
        { slug: 'gemini-4-hydrogen-low', description: 'Gemini 4 Hydrogen (Low)' },
        { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
      ],
    }),
    ...(legacy ? {} : { plan }),
    requireInitialPlanning: false,
    invokeSpecialist: async (role, packet) => {
      calls.push(role);
      return workerReply(role, packet);
    },
    invokeRole: async role => {
      throw new Error(`unexpected native invocation of ${role}`);
    },
    invokeZen: async req => {
      calls.push('zen');
      const v = zenVerdicts.shift() ?? 'GO';
      return {
        milestone_id: req.milestone_id, plan_version: req.plan_version, result_ref: req.result_ref,
        verdict: v,
        verification_evidence: [{ classification: 'OBSERVED', criterion, result: 'verified live tree' }],
      };
    },
  });
  t.after(() => {
    controller.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { controller, calls, dir, ledgerPath: join(dir, 'ledger.json') };
}

const criterionEvidence = (criterion, result) => [{ classification: 'OBSERVED', criterion, result }];

test('stage-2 B-h1 packets: DONE from a lightweight role is re-asked once with the field, allowed status values and result array, then the run reaches Zen', async t => {
  const replies = [stage2Packets.pumaReroute, { ...stage2Packets.bobcatReadyNullRef('README.md'), candidate_artifact_ref: {} }, stage2Packets.pumaDone('README.md')];
  const corrections = [];
  const f = directWorkerFixture(t, {
    legacy: true,
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: (role, packet) => {
      if (replies.length) return replies.shift();
      corrections.push(packet);
      return {
        status: 'READY', changes_made: ['README.md'],
        verification_evidence: criterionEvidence('README typo fixed', 'README read back after the edit'),
      };
    },
  });

  const result = await f.controller.runMilestone('m1');
  assert.equal(result.verified, true);
  assert.deepEqual(f.calls, ['puma', 'bobcat', 'puma', 'puma', 'zen']);
  assert.equal(corrections.length, 1);
  const [request] = corrections;
  assert.equal(request.invalid_result.role, 'puma');
  assert.equal(request.invalid_result.reason, 'Lightweight status must be READY, BLOCKED, or REROUTE_REQUIRED');
  assert.equal(request.invalid_result.field, 'status');
  assert.deepEqual(request.invalid_result.allowed, ['READY', 'BLOCKED', 'REROUTE_REQUIRED']);
  assert.equal(request.invalid_result.packet.status, 'DONE');
  // The correction leads the task and still carries the original assignment.
  const firstLine = request.task.slice(0, request.task.indexOf('\n'));
  assert.match(firstLine, /Invalid field: status; allowed: READY \| BLOCKED \| REROUTE_REQUIRED/);
  assert.match(firstLine, /DONE is not a puma status/);
  assert.ok(request.task.includes('Return a bare JSON result packet'));
  // The accepted packet is frozen on the ledger record as payload; corrections ride with it.
  const [cand] = f.controller.state.evidence.m1.candidates;
  assert.equal(cand.payload.worker_role, 'puma');
  assert.deepEqual(cand.payload.packet_corrections.map(c => [c.attempt, c.role, c.field, c.packet.status]), [[1, 'puma', 'status', 'DONE']]);
});

test('stage-2 B-h1 packets: DONE again after the one correction fails the milestone as before, with both attempts in the ledger', async t => {
  const replies = [stage2Packets.pumaReroute, { ...stage2Packets.bobcatReadyNullRef('README.md'), candidate_artifact_ref: {} }];
  const f = directWorkerFixture(t, {
    legacy: true,
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: () => (replies.length ? replies.shift() : stage2Packets.pumaDone('README.md')),
  });

  await assert.rejects(
    f.controller.runMilestone('m1'),
    error => error instanceof InvalidResponseFormatError && /Lightweight status must be READY, BLOCKED, or REROUTE_REQUIRED/.test(error.message),
  );
  assert.deepEqual(f.calls, ['puma', 'bobcat', 'puma', 'puma']);
  const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(disk.current_milestone, null);
  const failure = disk.evidence.m1.failure_evidence[0];
  assert.equal(failure.status, 'INVOCATION_FAILURE');
  assert.deepEqual(failure.evidence.failed_step, { tool: 'runner.invoke', args: { role: 'puma' } });
  assert.equal(failure.evidence.attempts, 2);
  assert.deepEqual(failure.evidence.packet_corrections.map(c => [c.attempt, c.role, c.field, c.packet.status]), [[1, 'puma', 'status', 'DONE']]);
});

test('a valid lightweight packet is accepted on the first call with no correction round-trip', async t => {
  const f = directWorkerFixture(t, {
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: () => ({
      status: 'READY', changes_made: ['README.md'],
      verification_evidence: criterionEvidence('README typo fixed', 'README read back after the edit'),
    }),
  });
  const result = await f.controller.runMilestone('m1');
  assert.equal(result.verified, true);
  assert.deepEqual(f.calls, ['bobcat', 'zen']);
  assert.equal('packet_corrections' in f.controller.state.evidence.m1.candidates[0].payload, false);
});

test('stage-2 B-h2 packets: an object requires correction but a null ref does not', async t => {
  const file = 'src/handler.mjs';
  const replies = [stage2Packets.bobcatDoneObjectRef(file, 'kind'), stage2Packets.bobcatReadyNullRef(file)];
  const corrections = [];
  let dir;
  const f = directWorkerFixture(t, {
    objective: 'Implement stateful API validation handler',
    boundedScope: [file],
    criterion: 'handler validates state transitions',
    workerReply: (_role, packet) => {
      if (packet.invalid_handoff) corrections.push(packet);
      if (replies.length) return replies.shift();
      return {
        status: 'READY', changes_made: [file],
        verification_evidence: criterionEvidence('handler validates state transitions', 'handler read back after the edit'),
        candidate_artifact_ref: computeDeliveredTreeDigest([file], { cwd: dir }),
      };
    },
  });
  dir = f.dir;

  const result = await f.controller.runMilestone('m1');
  assert.equal(result.verified, true);
  assert.equal(result.worker_role, 'bobcat');
  assert.deepEqual(f.calls, ['bobcat', 'bobcat', 'zen']);
  assert.equal(corrections.length, 1);
  for (const { invalid_handoff } of corrections) {
    assert.equal(invalid_handoff.error, 'INVALID_HANDOFF_PACKET');
    assert.deepEqual(invalid_handoff.candidate.candidate_artifact_ref, stage2Packets.bobcatDoneObjectRef(file).candidate_artifact_ref);
  }
  assert.equal(f.controller.state.evidence.m1.candidates[0].candidate_artifact_ref,
    computeDeliveredTreeDigest([file], { cwd: dir }));
});

test('specialists receive milestone packet slice and never ledger or global authority', async t => {
  let capturedPacket;
  const f = fixture(t, {
    invokeSpecialist: async (role, packet) => {
      if (role === 'strix-halo' && packet?.candidate_id_or_run_id) {
        return {
          caller: packet.caller ?? 'steamroller',
          candidate_id_or_run_id: packet.candidate_id_or_run_id,
          reviewed_diff_digest: packet.reviewed_diff_digest,
          acceptance_criteria_digest: packet.acceptance_criteria_digest,
          plan_version: packet.plan_version,
          evidence_basis: packet.evidence_basis,
          verdict: 'ACCEPT',
        };
      }
      capturedPacket = packet;
      return { status: 'SUCCESS', received: true };
    },
    output: async (contract, { spine }) => {
      await spine.invokeSpecialist('jaguar', { task: 'retrieval task', search_path: 'docs/' });
      // Assert forbidden fields are rejected
      for (const field of ['ledger', 'ledgerPath', 'save', 'declareGlobalCompletion', 'completed_milestones', 'verdict', 'zen_verdict', 'result_ref']) {
        await assert.rejects(
          spine.invokeSpecialist('jaguar', { task: 'bad', [field]: 'forbidden-value' }),
          new RegExp(`Specialists cannot receive ledger or global authority: "${field}" is prohibited`)
        );
      }
      writeFileSync(join(f.dir, `${contract.milestone_id}.txt`), contract.milestone_id);
      const hash = createHash('sha256').update(contract.milestone_id).digest('hex');
      return candidate(contract, { candidate_artifact_ref: `sha256:${hash}` });
    },
  });

  await f.spine.runMilestone('one');
  assert.equal(capturedPacket.milestone_id, 'one');
  assert.equal(capturedPacket.plan_version, 'v1');
  assert.equal(capturedPacket.objective, 'Deliver one');
  assert.deepEqual(capturedPacket.bounded_scope, ['one.txt']);
  assert.deepEqual(capturedPacket.non_goals, ['activation']);
  assert.deepEqual(capturedPacket.acceptance_criteria, ['content matches milestone ID']);
  assert.equal(capturedPacket.task, 'retrieval task');
  assert.equal(capturedPacket.search_path, 'docs/');
  assert.equal(capturedPacket.ledger, undefined);
  assert.equal(capturedPacket.ledgerPath, undefined);
  assert.equal(capturedPacket.declareGlobalCompletion, undefined);
  assert.equal(capturedPacket.completed_milestones, undefined);
});

test('specialist invocation is prohibited without an active milestone', async t => {
  const f = fixture(t);
  assert.equal(f.spine.state.current_milestone, null);
  for (const role of ['jaguar', 'puma', 'bobcat', 'excavator', 'strix-halo']) {
    await assert.rejects(
      f.spine.invokeSpecialist(role, { task: 'work' }),
      /Specialist invocation requires an active milestone/
    );
  }
  await assert.rejects(f.spine.invokeJaguar({ query: 'find' }), /Specialist invocation requires an active milestone/);
  await assert.rejects(f.spine.invokePuma({ files: [] }), /Specialist invocation requires an active milestone/);
  await assert.rejects(f.spine.invokeBobcat({ task: 'code' }), /Specialist invocation requires an active milestone/);
  await assert.rejects(f.spine.invokeStrixHalo({ task: 'gate' }), /Specialist invocation requires an active milestone/);
});

test('specialist routing strictly enforces NTG 2.0 caller-role boundaries', async t => {
  const f = fixture(t, {
    output: async (contract, { spine }) => {
      writeFileSync(join(f.dir, `${contract.milestone_id}.txt`), contract.milestone_id);
      const hash = createHash('sha256').update(contract.milestone_id).digest('hex');
      const boundSlice = {
        task: 'review',
        candidate_id_or_run_id: `sha256:${hash}`,
        reviewed_diff_digest: computeDeliveredTreeDigest(contract.bounded_scope, { cwd: f.dir }),
        acceptance_criteria_digest: computeAcceptanceDigest(contract.acceptance_criteria),
        plan_version: contract.plan_version,
        evidence_basis: observed,
      };
      // 1. Steamroller and legacy Bulldozer may invoke Halo.
      for (const caller of ['steamroller', 'bulldozer']) {
        const res = await spine.invokeSpecialist('strix-halo', boundSlice, { caller });
        assert.equal(res.verdict, 'ACCEPT');
      }

      // 2. Bobcat cannot invoke Jaguar, Puma, or Bobcat
      for (const forbidden of ['jaguar', 'puma', 'bobcat', 'strix-halo']) {
        await assert.rejects(
          spine.invokeSpecialist(forbidden, { task: 'work' }, { caller: 'bobcat' }),
          /no delegation authority/
        );
      }

      // 3. Jaguar, Puma, Excavator, Strix Halo cannot invoke any subagents
      for (const caller of ['jaguar', 'puma', 'excavator', 'strix-halo']) {
        await assert.rejects(
          spine.invokeSpecialist('jaguar', { task: 'work' }, { caller }),
          new RegExp(`Specialist "${caller}" has no delegation authority and cannot invoke subagents`)
        );
      }

      // 4. Unauthorized callers (non-execution roles) cannot invoke specialists
      for (const caller of ['piledriver', 'zen', 'instinct', 'navi', 'external']) {
        await assert.rejects(
          spine.invokeSpecialist('jaguar', { task: 'work' }, { caller }),
          new RegExp(`Caller "${caller}" is not authorized to invoke specialists under a milestone`)
        );
      }

      // 5. Cannot invoke non-specialist roles via specialist routing
      for (const role of ['zen', 'piledriver', 'steamroller', 'bulldozer', 'unknown-role']) {
        await assert.rejects(
          spine.invokeSpecialist(role, { task: 'work' }),
          new RegExp(`Unknown or disallowed specialist role: "${role}"`)
        );
      }

      // 6. Retired Excavator cannot reach any invocation adapter.
      for (const role of ['excavator', ' Excavator ']) {
        await assert.rejects(
          spine.invokeSpecialist(role, { task: 'diagnose and repair' }, { caller: 'bulldozer' }),
          /Unknown or disallowed specialist role/
        );
      }
      assert.ok(!f.calls.includes('excavator'));
      return candidate(contract, { candidate_artifact_ref: `sha256:${hash}` });
    },
  });

  await f.spine.runMilestone('one');
});

test('Strix Halo REVISE leads to repair and re-check before Bobcat READY', async t => {
  let strixAttempts = 0;
  const f = fixture(t, {
    invokeSpecialist: async (role, packet) => {
      if (role === 'strix-halo') {
        strixAttempts++;
        if (strixAttempts === 1) {
          return { verdict: 'REVISE', defect: 'Missing boundary check on empty input' };
        }
        return {
          caller: packet.caller ?? 'steamroller',
          candidate_id_or_run_id: packet.candidate_id_or_run_id,
          reviewed_diff_digest: packet.reviewed_diff_digest,
          acceptance_criteria_digest: packet.acceptance_criteria_digest,
          plan_version: packet.plan_version,
          evidence_basis: packet.evidence_basis,
          verdict: 'ACCEPT',
          notes: 'Defect corrected and verified',
        };
      }
      return { status: 'READY' };
    },
    output: async (contract, { spine, dir }) => {
      const check1 = await spine.invokeStrixHalo({ task: 'check v1' }, { caller: 'steamroller' });
      assert.equal(check1.verdict, 'REVISE');
      assert.equal(check1.defect, 'Missing boundary check on empty input');

      // Bobcat repairs and re-checks with bound artifact & evidence
      const artifact = join(dir, `${contract.milestone_id}.txt`);
      writeFileSync(artifact, contract.milestone_id);
      const hash = createHash('sha256').update(readFileSync(artifact)).digest('hex');
      const check2 = await spine.invokeStrixHalo(
        {
          task: 'check v2 after repair',
          candidate_id_or_run_id: `sha256:${hash}`,
          reviewed_diff_digest: computeDeliveredTreeDigest(contract.bounded_scope, { cwd: dir }),
          acceptance_criteria_digest: computeAcceptanceDigest(contract.acceptance_criteria),
          plan_version: contract.plan_version,
          evidence_basis: observed,
        },
        { caller: 'steamroller' }
      );
      assert.equal(check2.verdict, 'ACCEPT');

      return candidate(contract, { candidate_artifact_ref: `sha256:${hash}` });
    },
  });

  const res = await f.spine.runMilestone('one');
  assert.equal(res.verified, true);
  assert.equal(strixAttempts, 2);
  assert.deepEqual(f.spine.state.completed_milestones, ['one']);
});

test('Strix Halo NEEDS_DEEP escalates through Bobcat and Bulldozer without bypassing Steamroller', async t => {
  const f = fixture(t, {
    invokeSpecialist: async (role, packet) => {
      if (role === 'strix-halo') {
        return {
          verdict: 'NEEDS_DEEP',
          question: 'Ambiguous API contract requires architectural decision',
        };
      }
      return { status: 'READY' };
    },
    output: async (contract, { spine }) => {
      const strix = await spine.invokeStrixHalo({ task: 'check' }, { caller: 'steamroller' });
      assert.equal(strix.verdict, 'NEEDS_DEEP');
      // Bobcat reports NEEDS_DEEP to Bulldozer; Bulldozer returns NEEDS_DEEP candidate
      return candidate(contract, {
        status: 'NEEDS_DEEP',
        escalation_needs: [strix.question],
      });
    },
  });

  const res = await f.spine.runMilestone('one');
  assert.equal(res.status, 'NEEDS_DEEP');
  assert.equal(res.verified, false);
  assert.ok(!f.calls.includes('zen'));
  assert.deepEqual(f.spine.state.completed_milestones, []);
  assert.equal(f.spine.state.current_milestone, null);
});

const altAdvice = {
  current_framing: 'the artifact write fails at the fs layer',
  why_current_framing_may_be_wrong: 'the failing step may be transport, not fs',
  alternate_hypotheses: [{
    hypothesis: 'transport timeout', evidence_basis: 'OBSERVED',
    discriminating_test: 'inspect the failed step args directly',
  }],
  recommendation: 'test the transport layer directly',
  unknowns: ['actual stderr of the failed step'],
};

test('Instinct NEEDS_ALT advice is advisory evidence only and never mutates completion', async t => {
  const f = fixture(t);
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  const before = f.spine.state;
  const captured = [];
  const spine = f.resume({
    invokeRole: async (role, packet, runnerOptions = {}) => {
      assert.equal(role, 'instinct');
      captured.push({ packet, runnerOptions });
      return envelope(altAdvice);
    },
  });
  const advice = await spine.requestAltFraming('Why does milestone one keep failing?', {
    milestone: 'one', current_hypothesis: 'fs-layer failure',
  });
  assert.deepEqual(advice, altAdvice);
  assert.ok(Object.isFrozen(advice));

  const contract = JSON.parse(captured[0].packet.task.slice(captured[0].packet.task.indexOf('\n') + 1));
  assert.equal(contract.task, 'Why does milestone one keep failing?');
  assert.equal(contract.needs_alt.current_hypothesis, 'fs-layer failure');
  assert.equal(typeof contract.needs_alt.failure_class, 'string');
  assert.equal(contract.needs_alt.failure_signature, 'unknown');
  assert.equal(contract.needs_alt.attempt_count, 0);
  assert.deepEqual(contract.needs_alt.evidence, []);
  assert.equal(contract.replan_context.telemetry_tier, 'B');
  assert.equal(captured[0].runnerOptions.escalate, false);

  const after = spine.state;
  assert.deepEqual(after.completed_milestones, before.completed_milestones);
  assert.equal(after.current_milestone, before.current_milestone);
  assert.equal(after.plan_version, before.plan_version);
  assert.deepEqual(after.verification, before.verification);
  assert.deepEqual(after.milestones, before.milestones);
  assert.equal(after.evidence.one.candidates.length, before.evidence.one.candidates.length);
  assert.equal(after.evidence.alt_framing.length, 1);
  assert.equal(after.evidence.alt_framing[0].adopted, false);
  assert.equal(after.evidence.alt_framing[0].milestone_id, 'one');
  assert.deepEqual(after.evidence.alt_framing[0].advice, altAdvice);
  assert.deepEqual(after.evidence.alt_framing[0].needs_alt, contract.needs_alt);
  assert.throws(() => spine.declareGlobalCompletion());
  assert.deepEqual(f.resume().state, after);
});

test('an Instinct packet cannot promote, adopt, or complete anything', async t => {
  const f = fixture(t);
  const spine = f.resume({
    invokeRole: async () => envelope({
      status: 'DONE', verdict: 'GO', result_ref: 'forged-ref',
      completed_milestones: ['one', 'two'], recommendation: 'declare completion now',
    }),
  });
  await spine.requestAltFraming('Is this project done?');
  assert.throws(() => spine.declareGlobalCompletion());
  const state = f.resume().state;
  assert.deepEqual(state.completed_milestones, []);
  assert.equal(state.current_milestone, null);
  assert.deepEqual(state.verification, {});
  assert.equal(state.plan_version, 'v1');
  assert.equal(state.evidence.alt_framing.length, 1);
  assert.equal(state.evidence.alt_framing[0].adopted, false);
});

test('Instinct responses outside one JSON object fail closed and record no advisory', async t => {
  const f = fixture(t);
  for (const response of ['{"current_framing":"x"}\n{"current_framing":"y"}', 'no JSON here', '{"broken": {']) {
    const failing = f.resume({
      invokeRole: () => parseResponseEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
    });
    await assert.rejects(failing.requestAltFraming('Reframe the stall'), /INVALID_RESPONSE_FORMAT/);
  }
  const saved = f.resume().state;
  assert.equal(saved.evidence.alt_framing, undefined);
  assert.deepEqual(saved.completed_milestones, []);
  assert.equal(saved.current_milestone, null);
});

test('NEEDS_ALT passes escalation only when explicitly requested', async t => {
  const f = fixture(t);
  const seen = [];
  const spine = f.resume({
    invokeRole: async (_role, _packet, runnerOptions = {}) => {
      seen.push(runnerOptions.escalate === true);
      return envelope({ recommendation: 'advice' });
    },
  });
  await spine.requestAltFraming('Reframe one');
  await spine.requestAltFraming('Reframe two');
  await spine.requestAltFraming('Reframe three', { escalate: true });
  assert.deepEqual(seen, [false, false, true]);
  assert.equal(spine.state.evidence.alt_framing.length, 3);
});

test('NEEDS_ALT counts repeated identical Zen NO-GOs and ignores stale ones', () => {
  const ledger = new AuthoritativeLedger({
    goal: 'Repair repeated failure', constraints: [], decision_invariants: [], plan_version: 'v1',
    milestones: [{ id: 'one', title: 'one', objective: 'Repair one', bounded_scope: ['one.txt'],
      acceptance_criteria: ['valid content'], non_goals: [], dependencies: [] }],
  });
  const reject = result => {
    ledger.delegate('one');
    const { result_ref } = ledger.receiveCandidate({
      milestone_id: 'one', plan_version: 'v1', status: 'DONE', changes_made: [],
      verification_evidence: [{ classification: 'OBSERVED', result: 'unchanged candidate' }],
      unresolved_unknowns: [], scope_deviations: [], candidate_artifact_ref: 'sha256:unchanged',
    });
    ledger.recordZenNoGo({
      milestone_id: 'one', plan_version: 'v1', result_ref, verdict: 'NO-GO',
      verification_evidence: [{ classification: 'OBSERVED', criterion: 'valid content', result }],
      repair_needs: 'Fix invalid content',
    });
  };
  for (let attempt = 0; attempt < 3; attempt++) reject('same invalid content');
  const state = ledger.getState();
  const [summary] = recommendNeedsAlt(state.evidence, state._verification_history);
  assert.equal(summary.failure_class, 'one:NO-GO:zen');
  assert.equal(summary.attempt_count, 3);
  assert.equal(summary.needs_alt_recommended, true);
  assert.deepEqual(state.completed_milestones, []);
  // A different latest verdict is new evidence; stale verdicts never count.
  reject('different invalid content');
  const fresh = ledger.getState();
  assert.equal(recommendNeedsAlt(fresh.evidence, fresh._verification_history)[0].needs_alt_recommended, false);
  const stale = fresh._verification_history.map(record => ({ ...record, is_stale: true }));
  assert.deepEqual(recommendNeedsAlt(fresh.evidence, stale), []);
});

test('Instinct invocation requires a task and a known milestone', async t => {
  const f = fixture(t);
  await assert.rejects(f.spine.requestAltFraming(''), TypeError);
  await assert.rejects(f.spine.requestAltFraming('rethink this', { milestone: 'nope' }), /Unknown milestone/);
  assert.equal(f.spine.state.evidence.alt_framing, undefined);
});

test('NEEDS_ALT policy derives attempt counts from the durable failure history', async t => {
  const f = fixture(t);
  const spine = f.resume({
    invokeRole: async () => ({ ok: false, error: 'TIMEOUT', role: 'bulldozer', slug: 'gemini-3.8-flash-high' }),
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(spine.runMilestone('one'), /TIMEOUT/);
  }
  const summary = recommendNeedsAlt(spine.state.evidence);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].failure_class, 'one:INVOCATION_FAILURE:runner.invoke');
  assert.equal(summary[0].attempt_count, 3);
  assert.equal(summary[0].latest_attempt_new_evidence, false);
  assert.equal(summary[0].needs_alt_recommended, true);
  assert.equal(summary[0].attempts.length, 3);

  let captured;
  const adviceSpine = f.resume({
    invokeRole: async (role, packet) => {
      assert.equal(role, 'instinct');
      captured = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({ recommendation: 'change the framing' });
    },
  });
  await adviceSpine.requestAltFraming('Why does this keep failing?');
  assert.equal(captured.needs_alt.failure_class, 'one:INVOCATION_FAILURE:runner.invoke');
  assert.equal(captured.needs_alt.attempt_count, 3);
  assert.match(captured.needs_alt.failure_signature, /^sha256:/);
  assert.equal(captured.needs_alt.current_hypothesis, 'UNKNOWN');
  assert.equal(captured.needs_alt.evidence.length, 3);
  assert.equal(captured.needs_alt.evidence[0].failed_step.tool, 'runner.invoke');
});

test('NEEDS_ALT recommends only at >=3 attempts with a repeated failure signature', () => {
  const entry = error => ({
    status: 'INVOCATION_FAILURE',
    evidence: { classification: 'OBSERVED', error, failed_step: { tool: 'runner.invoke', args: { role: 'bulldozer' } } },
    timestamp: '2026-10-12T00:00:00.000Z',
  });
  const history = errors => ({ one: { failure_evidence: errors.map(entry) } });

  assert.deepEqual(recommendNeedsAlt({}), []);
  assert.deepEqual(recommendNeedsAlt({ one: {} }), []);
  assert.equal(recommendNeedsAlt(history(['a', 'a']))[0].needs_alt_recommended, false);
  assert.equal(recommendNeedsAlt(history(['a', 'a', 'a']))[0].needs_alt_recommended, true);
  // New evidence in the latest attempt keeps the current causal model alive.
  assert.equal(recommendNeedsAlt(history(['a', 'b', 'c']))[0].latest_attempt_new_evidence, true);
  assert.equal(recommendNeedsAlt(history(['a', 'b', 'c']))[0].needs_alt_recommended, false);
  assert.equal(recommendNeedsAlt(history(['a', 'a', 'a']))[0].attempt_count, 3);
  assert.match(recommendNeedsAlt(history(['a']))[0].failure_signature, /^sha256:/);
  // Classes are tracked separately; a stalled class does not leak into another.
  const summaries = recommendNeedsAlt({
    one: { failure_evidence: [entry('a'), entry('a'), entry('a')] },
    two: { failure_evidence: [entry('a')] },
  });
  assert.deepEqual(summaries.map(s => [s.milestone_id, s.needs_alt_recommended]), [['one', true], ['two', false]]);
});

test('reviewCandidate re-runs only the zen gate on the persisted candidate', async t => {
  const f = fixture(t, { review: () => {
    throw Object.assign(new Error('zen invocation exited 3: Individual quota reached'), { code: 'ZEN_REVIEW_PENDING' });
  } });
  await assert.rejects(f.spine.runMilestone('one'), /Individual quota reached/);
  const failed = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(failed.current_milestone, null);
  assert.ok(failed.evidence.one.candidates.length >= 1);
  assert.ok(failed.evidence.one.failure_evidence.some(e => e.status === 'INVOCATION_FAILURE'));

  const resumed = f.resume({
    invokeZen: async request => {
      f.calls.push('zen');
      const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
      assert.equal(disk.current_milestone, request.milestone_id);
      assert.ok(!disk.completed_milestones.includes(request.milestone_id));
      assert.ok(Object.isFrozen(request.candidate));
      return verdict(request);
    },
  });
  const before = [...f.calls];
  const result = await resumed.reviewCandidate(null);
  assert.equal(result.status, 'REVIEWED');
  assert.equal(result.verified, true);
  assert.deepEqual(f.calls.slice(before.length), ['zen'], 'gate-only retry must not re-run Bulldozer');
  const state = resumed.state;
  assert.deepEqual(state.completed_milestones, ['one']);
  assert.equal(state.verification.one.verdict, 'GO');
  assert.equal(state.current_milestone, null);
});

test('reviewCandidate records NO-GO and the gate stays retryable', async t => {
  const f = fixture(t, { review: () => { throw new Error('quota stop'); } });
  await assert.rejects(f.spine.runMilestone('one'), /quota stop/);

  const resumed = f.resume({
    invokeZen: async request => {
      f.calls.push('zen');
      return verdict(request, { verdict: 'NO-GO', repair_needs: 'fix artifact content' });
    },
  });
  const noGo = await resumed.reviewCandidate('one');
  assert.equal(noGo.verified, false);
  assert.equal(resumed.state.verification.one.verdict, 'NO-GO');
  assert.deepEqual(resumed.state.completed_milestones, []);
  assert.equal(resumed.state.current_milestone, null);

  const again = f.resume({
    invokeZen: async request => {
      f.calls.push('zen');
      return verdict(request);
    },
  });
  const second = await again.reviewCandidate('one');
  assert.equal(second.verified, true);
  assert.deepEqual(again.state.completed_milestones, ['one']);
});

test('reviewCandidate refuses when nothing awaits review', async t => {
  const f = fixture(t);
  await assert.rejects(f.spine.reviewCandidate(null), /No persisted candidate awaiting Zen review/);
  await assert.rejects(f.spine.reviewCandidate('two'), /No persisted candidate awaiting Zen review for milestone 'two'/);
});


// ---------------------------------------------------------------------------
// Stage 1 (subagent redesign 2026-11-08 §2.4/§2.6): coverage packets, the
// pre-Zen coverage-table check, and the coordinator salvage branch.
// ---------------------------------------------------------------------------

function coverageWorkdir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-spine-cov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'thing.mjs'), 'ledger.save(one)\nstep()\nledger.save(two)\n');
  return dir;
}

const coveragePlan = () => ({
  goal: 'Cover every save site', constraints: [], decision_invariants: [], plan_version: 'v1',
  milestones: [{
    id: 'one', title: 'one', objective: 'verify saves',
    bounded_scope: ['src/thing.mjs'],
    acceptance_criteria: ['every save verified'], non_goals: [], dependencies: [],
    coverage: [{ id: 'SAVE', applies_to: 'AC1', claim: 'every save verified',
      probe: { pattern: '\\.save\\(', paths: ['src/thing.mjs'] } }],
    verify: ['node --check src/thing.mjs'],
  }],
});

const coverageTableFor = sites => sites.map(hit => ({
  coverage_id: hit.coverage_id, site: hit.site, disposition: 'COVERED',
  evidence: 'check placed at the site', test: 'tests/test_thing.mjs',
}));

const coverageObserved = [{ classification: 'OBSERVED', criterion: 'every save verified', result: 'both save sites carry checks' }];
const coverageVerdict = request => verdict(request, { verification_evidence: coverageObserved });

test('milestone packet carries code-built scope_map, coverage_sites and verify', async t => {
  const dir = coverageWorkdir(t);
  let seenContract;
  const f = fixture(t, {
    initialPlan: coveragePlan(),
    runnerOptions: { coverageCwd: dir },
    output: contract => {
      seenContract = contract;
      return candidate(contract, {
        coverage_table: coverageTableFor(contract.coverage_sites),
        candidate_artifact_ref: 'sha256:stage1-coverage',
      });
    },
    review: request => coverageVerdict(request),
  });
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.ok(seenContract.scope_map.files.some(file => file.path === 'src/thing.mjs'
    && file.lines === 3 && file.symbols.length === 0));
  assert.deepEqual(seenContract.coverage_sites, [
    { coverage_id: 'SAVE', site: 'src/thing.mjs:1', text: 'ledger.save(one)' },
    { coverage_id: 'SAVE', site: 'src/thing.mjs:3', text: 'ledger.save(two)' },
  ]);
  assert.deepEqual(seenContract.verify, ['node --check src/thing.mjs']);
});

test('DONE without a coverage table gets one correction round, then BLOCKED', async t => {
  const dir = coverageWorkdir(t);
  const attempts = [];
  const f = fixture(t, {
    initialPlan: coveragePlan(),
    runnerOptions: { coverageCwd: dir },
    output: contract => {
      attempts.push(contract);
      return candidate(contract, { candidate_artifact_ref: 'sha256:stage1-no-table' });
    },
  });
  const result = await f.spine.runMilestone('one');
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.verified, false);
  assert.ok(result.blockers[0].includes('Coverage table'));
  // Initial packet + two correction packets, and Zen never saw the candidate.
  assert.equal(attempts.length, 3);
  assert.ok(!('invalid_handoff' in attempts[0]));
  assert.ok(attempts[1].invalid_handoff.reason.includes('Coverage table incomplete'));
  assert.ok(attempts[1].invalid_handoff.reason.includes('src/thing.mjs'));
  assert.ok(!f.calls.includes('zen'));
  assert.equal(f.spine.state.current_milestone, null);
});

test('a complete coverage table reaches the Zen request and verifies', async t => {
  const dir = coverageWorkdir(t);
  let zenRequest;
  const f = fixture(t, {
    initialPlan: coveragePlan(),
    runnerOptions: { coverageCwd: dir },
    output: contract => candidate(contract, {
      coverage_table: coverageTableFor(contract.coverage_sites),
      candidate_artifact_ref: 'sha256:stage1-full-table',
    }),
    review: request => {
      zenRequest = request;
      return coverageVerdict(request);
    },
  });
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.equal(zenRequest.contract.coverage_sites.length, 2);
  assert.equal(zenRequest.candidate.coverage_table.length, 2);
  assert.equal(zenRequest.candidate.coverage_table[1].site, 'src/thing.mjs:3');
});

test('a new site introduced by the work must carry a row too', async t => {
  const dir = coverageWorkdir(t);
  let calls = 0;
  const f = fixture(t, {
    initialPlan: coveragePlan(),
    runnerOptions: { coverageCwd: dir },
    output: contract => {
      calls += 1;
      if (calls === 1) {
        // The worker adds a third save site in the worktree but reports only
        // the packet's original two sites.
        writeFileSync(join(dir, 'src', 'thing.mjs'), 'ledger.save(one)\nstep()\nledger.save(two)\nledger.save(three)\n');
        return candidate(contract, {
          coverage_table: coverageTableFor(contract.coverage_sites),
          candidate_artifact_ref: 'sha256:stage1-new-site',
        });
      }
      return candidate(contract, {
        coverage_table: coverageTableFor(runCoverageProbes(
          [{ id: 'SAVE', probe: { pattern: '\\.save\\(', paths: ['src/thing.mjs'] } }], { cwd: dir })),
        candidate_artifact_ref: 'sha256:stage1-new-site-fixed',
      });
    },
    review: request => coverageVerdict(request),
  });
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.equal(calls, 2);
});

test('coordinator transport death with in-scope changes triggers one packet-only salvage session', async t => {
  const dir = coverageWorkdir(t);
  const invokeRoleCalls = [];
  let artifactHash;
  const f = fixture(t, {
    initialPlan: plan(),
    runnerOptions: { coverageCwd: dir },
    review: request => verdict(request),
  });
  // A dedicated invokeRole model: first Bulldozer call dies as TURN_ENDED_EARLY
  // after its (mocked) worker added the in-scope artifact; the salvage call
  // must arrive in salvage mode and return a valid packet from the artifacts.
  const spineInvokeRole = async (role, packet, runnerOptions = {}) => {
    invokeRoleCalls.push({ role, runnerOptions });
    assert.ok(composeBoundedPrompt(role, packet));
    if (role === 'piledriver') return envelope({ recommendation: 'retain plan' });
    assert.equal(role, 'bulldozer');
    const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
    if (invokeRoleCalls.filter(call => call.role === 'bulldozer').length === 1) {
      const artifact = join(dir, 'one.txt');
      writeFileSync(artifact, 'worker output');
      artifactHash = createHash('sha256').update(readFileSync(artifact)).digest('hex');
      return { ok: false, error: 'TURN_ENDED_EARLY', slug: 'gemini-3.8-flash-high',
        finished_reason: 'error', message: 'turn ended early' };
    }
    assert.equal(runnerOptions.env?.NTG_SALVAGE, undefined);
    assert.equal(runnerOptions.env?.NTG_BUDGET_ROOT_MAX_CALLS, undefined);
    assert.equal(runnerOptions.timeout, 600000);
    assert.ok(packet.task.includes('salvage mode'));
    assert.ok(contract.salvage);
    assert.equal(contract.salvage.reason, 'TURN_ENDED_EARLY');
    assert.deepEqual(contract.salvage.changed_files, []);
    assert.deepEqual(contract.salvage.added_files, ['one.txt']);
    return envelope(candidate(contract, { candidate_artifact_ref: 'sha256:' + artifactHash }));
  };
  const spine = f.resume({ invokeRole: spineInvokeRole });
  const result = await spine.runMilestone('one');
  assert.equal(result.verified, true);
  assert.deepEqual(invokeRoleCalls.map(call => call.role), ['bulldozer', 'bulldozer']);
  assert.deepEqual(f.calls, ['strix-halo', 'zen']);
});

test('salvage failure records BLOCKED and keeps the produced work intact', async t => {
  const dir = coverageWorkdir(t);
  writeFileSync(join(dir, 'one.txt'), 'initial');
  const invokeRoleCalls = [];
  const f = fixture(t, { initialPlan: plan(), runnerOptions: { coverageCwd: dir } });
  const spineInvokeRole = async role => {
    invokeRoleCalls.push(role);
    if (role === 'piledriver') return envelope({ recommendation: 'retain plan' });
    assert.equal(role, 'bulldozer');
    if (invokeRoleCalls.filter(name => name === 'bulldozer').length === 1) {
      writeFileSync(join(dir, 'one.txt'), 'worker output');
      return { ok: false, error: 'TURN_ENDED_EARLY', slug: 'gemini-3.8-flash-high',
        finished_reason: 'error', message: 'turn ended early' };
    }
    return { ok: false, error: 'TIMEOUT', slug: 'gemini-3.8-flash-high', message: 'salvage timed out' };
  };
  const spine = f.resume({ invokeRole: spineInvokeRole });
  const result = await spine.runMilestone('one');
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.verified, false);
  assert.equal(result.candidate, null);
  assert.ok(result.blockers[0].includes('salvage'));
  assert.equal(readFileSync(join(dir, 'one.txt'), 'utf8'), 'worker output');
  assert.deepEqual(invokeRoleCalls, ['bulldozer', 'bulldozer']);
  assert.equal(spine.state.current_milestone, null);
  const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(disk.evidence.one.failure_evidence.at(-1).status, 'BLOCKED');
});

test('transport death without in-scope changes stays an INVOCATION_FAILURE (no salvage)', async t => {
  const dir = coverageWorkdir(t);
  const invokeRoleCalls = [];
  const f = fixture(t, { initialPlan: plan(), runnerOptions: { coverageCwd: dir } });
  const spineInvokeRole = async (role, packet) => {
    invokeRoleCalls.push(role);
    if (role === 'piledriver') return envelope({ recommendation: 'retain plan' });
    return { ok: false, error: 'TURN_ENDED_EARLY', slug: 'gemini-3.8-flash-high',
      finished_reason: 'error', message: 'turn ended early' };
  };
  const spine = f.resume({ invokeRole: spineInvokeRole });
  await assert.rejects(spine.runMilestone('one'), /bulldozer invocation failed/);
  assert.deepEqual(invokeRoleCalls, ['bulldozer']);
  const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.equal(disk.evidence.one.failure_evidence[0].status, 'INVOCATION_FAILURE');
});


// ---------------------------------------------------------------------------
// Stage 2 (subagent redesign 2026-11-08, §5.2): Strix advisor flag, the five
// pre-Zen CHECK items, and bounded automatic repair.
// ---------------------------------------------------------------------------

const scopePlan = () => ({
  goal: 'Stay in scope', constraints: [], decision_invariants: [], plan_version: 'v1',
  milestones: [{
    id: 'one', title: 'one', objective: 'edit only the scoped file',
    bounded_scope: ['one.txt'], acceptance_criteria: ['content matches milestone ID'],
    non_goals: [], dependencies: [],
  }],
});

const verifyPlan = (verify) => ({
  goal: 'Verify runs before Zen', constraints: [], decision_invariants: [], plan_version: 'v1',
  milestones: [{
    id: 'one', title: 'one', objective: 'deliver the flag file',
    bounded_scope: ['done.txt'], acceptance_criteria: ['flag file delivered'],
    non_goals: [], dependencies: [], verify,
  }],
});

const testIntegrityWorkdir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-spine-tint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests', 'test_thing.mjs'), "test('baseline', () => {});\n");
  return dir;
};

const testIntegrityPlan = () => ({
  goal: 'Keep tests honest', constraints: [], decision_invariants: [], plan_version: 'v1',
  milestones: [{
    id: 'one', title: 'one', objective: 'work without gutting tests',
    bounded_scope: ['tests/test_thing.mjs'],
    acceptance_criteria: ['tests intact'], non_goals: [], dependencies: [],
  }],
});

test('advisorGateEnabled: enabled by default, mandatory on Track M/L, Track S opt-out via NTG_STRIX=0|off|false', () => {
  assert.equal(advisorGateEnabled({}), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: undefined }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: '' }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: '1' }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: 'on' }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: 'TRUE' }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: 'off' }), false);
  assert.equal(advisorGateEnabled({ NTG_STRIX: '0' }), false);
  assert.equal(advisorGateEnabled({ NTG_STRIX: 'false' }), false);
  assert.equal(advisorGateEnabled({ NTG_STRIX: '0' }, { track: 'M' }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: 'off' }, { track: 'L' }), true);
  assert.equal(advisorGateEnabled({ NTG_STRIX: '0' }, { track: 'S' }), false);
});

test('Strix advisor gate is enabled by default; Track S allows opt-out via NTG_STRIX=0 while Track M enforces Halo', async t => {
  const trackSPlan = {
    goal: 'Single bounded Track S edit',
    constraints: [],
    decision_invariants: [],
    plan_version: 'v1',
    track: 'S',
    milestones: [{
      id: 'one',
      title: 'one',
      objective: 'Deliver one',
      bounded_scope: ['one.txt'],
      acceptance_criteria: ['content matches milestone ID'],
      non_goals: [],
      dependencies: [],
    }],
  };
  const f = fixture(t, { initialPlan: trackSPlan, review: request => verdict(request) });
  const spine = f.resume();
  process.env.NTG_STRIX = '0';
  try {
    assert.equal((await spine.runMilestone('one')).verified, true);
    assert.deepEqual(f.calls, ['bobcat', 'zen']);
    assert.equal(spine.state.halo_reviews?.one, undefined);
  } finally {
    delete process.env.NTG_STRIX;
  }

  const fM = fixture(t, { review: request => verdict(request) });
  const spineM = fM.resume();
  process.env.NTG_STRIX = '0';
  try {
    assert.equal((await spineM.runMilestone('one')).verified, true);
    assert.deepEqual(fM.calls, ['bulldozer', 'bobcat', 'strix-halo', 'zen']);
    assert.equal(spineM.state.halo_reviews.one.verdict, 'ACCEPT');
  } finally {
    delete process.env.NTG_STRIX;
  }
});

test('CHECK: changes_made outside bounded_scope gets corrections, then BLOCKED; Zen never runs', async t => {
  const attempts = [];
  const f = fixture(t, {
    initialPlan: scopePlan(),
    output: contract => {
      attempts.push(contract);
      return candidate(contract, {
        changes_made: ['one.txt', 'outside/evil.txt'],
        candidate_artifact_ref: 'sha256:stage2-scope-out',
      });
    },
  });
  const result = await f.spine.runMilestone('one');
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.verified, false);
  assert.equal(attempts.length, 3);
  assert.ok(!('invalid_handoff' in attempts[0]));
  assert.ok(attempts[1].invalid_handoff.reason.includes('outside bounded_scope'));
  assert.ok(attempts[1].invalid_handoff.reason.includes('outside/evil.txt'));
  assert.ok(result.blockers[0].includes('outside bounded_scope'));
  assert.ok(!f.calls.includes('zen'));
  assert.equal(f.spine.state.current_milestone, null);
});

test('CHECK: a newly added test suppression gets one correction round, then verifies', async t => {
  const dir = testIntegrityWorkdir(t);
  const attempts = [];
  const f = fixture(t, {
    initialPlan: testIntegrityPlan(),
    runnerOptions: { coverageCwd: dir },
    output: contract => {
      attempts.push(contract);
      if (attempts.length === 1) {
        appendFileSync(join(dir, 'tests', 'test_thing.mjs'), "test.only('fast path', () => {});\n");
      } else {
        writeFileSync(join(dir, 'tests', 'test_thing.mjs'), "test('baseline', () => {});\n");
      }
      return candidate(contract, { candidate_artifact_ref: `sha256:stage2-tint-${attempts.length}` });
    },
    review: request => verdict(request, {
      verification_evidence: [{ classification: 'OBSERVED', criterion: 'tests intact', result: 'test file unchanged' }],
    }),
  });
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1].invalid_handoff.reason.includes('test suppressions added'));
  assert.ok(attempts[1].invalid_handoff.reason.includes("test.only('fast path', () => {});"));
  assert.equal(readFileSync(join(dir, 'tests', 'test_thing.mjs'), 'utf-8'), "test('baseline', () => {});\n");
});

test('CHECK: deleting a test file blocks the candidate before Zen', async t => {
  const dir = testIntegrityWorkdir(t);
  const f = fixture(t, {
    initialPlan: testIntegrityPlan(),
    runnerOptions: { coverageCwd: dir },
    output: contract => {
      if (existsSync(join(dir, 'tests', 'test_thing.mjs'))) {
        rmSync(join(dir, 'tests', 'test_thing.mjs'));
      }
      return candidate(contract, { candidate_artifact_ref: 'sha256:stage2-tint-del' });
    },
  });
  const result = await f.spine.runMilestone('one');
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.verified, false);
  assert.ok(result.blockers[0].includes('test files deleted'));
  assert.ok(result.blockers[0].includes('tests/test_thing.mjs'));
  assert.ok(!f.calls.includes('zen'));
});

test('CHECK: verify commands run before Zen and their results plus the tree digest ride the review request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-spine-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let outputs = 0;
  let zenRequest;
  const f = fixture(t, {
    initialPlan: verifyPlan(['test -f done.txt']),
    runnerOptions: { coverageCwd: dir },
    output: contract => {
      outputs += 1;
      if (outputs === 2) writeFileSync(join(dir, 'done.txt'), 'ok');
      return candidate(contract, { candidate_artifact_ref: `sha256:stage2-verify-${outputs}` });
    },
    review: request => {
      zenRequest = request;
      return verdict(request, {
        verification_evidence: [{ classification: 'OBSERVED', criterion: 'flag file delivered', result: 'done.txt present and verify exit 0' }],
      });
    },
  });
  assert.equal((await f.spine.runMilestone('one')).verified, true);
  assert.equal(outputs, 2);
  assert.ok(Array.isArray(zenRequest.verify_results));
  assert.equal(zenRequest.verify_results.length, 1);
  assert.equal(zenRequest.verify_results[0].command, 'test -f done.txt');
  assert.equal(zenRequest.verify_results[0].exit_code, 0);
  const expectedDigest = `sha256:${createHash('sha256')
    .update(JSON.stringify(snapshotScope(['done.txt'], { cwd: dir }).files))
    .digest('hex')}`;
  assert.equal(zenRequest.delivered_tree_digest, expectedDigest);
});

test('CHECK: a failing verify command blocks the candidate before Zen', async t => {
  let outputs = 0;
  const f = fixture(t, {
    initialPlan: verifyPlan(['node -e "process.exit(3)"']),
    output: contract => {
      outputs += 1;
      return candidate(contract, { candidate_artifact_ref: `sha256:stage2-verify-fail-${outputs}` });
    },
  });
  const result = await f.spine.runMilestone('one');
  assert.equal(result.status, 'BLOCKED');
  assert.equal(outputs, 3);
  assert.ok(result.blockers[0].includes('verify commands failed'));
  assert.ok(result.blockers[0].includes('exit 3'));
  assert.ok(!f.calls.includes('zen'));
});

test('bounded repair: the same NO-GO signature twice stops with a plain question after one repair', async t => {
  const contracts = [];
  const tasks = [];
  const f = fixture(t, {
    output: (contract, { dir }) => {
      contracts.push(contract);
      writeFileSync(join(dir, 'one.txt'), 'one');
      return candidate(contract, { candidate_artifact_ref: `sha256:stage2-repair-${contracts.length}` });
    },
    review: request => verdict(request, { verdict: 'NO-GO', repair_needs: 'Same defect' }),
  });
  const spine = f.resume({
    invokeRole: async (role, packet, runnerOptions = {}) => {
      tasks.push(packet.task);
      return f.options.invokeRole(role, packet, runnerOptions);
    },
  });
  const result = await spine.runMilestone('one');
  assert.equal(result.verified, false);
  assert.equal(typeof result.question, 'string');
  assert.ok(result.question.includes('one'));
  assert.ok(result.question.includes('1)'));
  assert.ok(result.question.includes('3)'));
  // Initial execution + exactly one repair delegation; Zen saw both candidates.
  assert.equal(contracts.length, 2);
  assert.ok(!('repair' in contracts[0]));
  assert.equal(contracts[1].repair.repair_needs, 'Same defect');
  assert.equal(contracts[1].repair.attempt, 1);
  assert.equal(typeof contracts[1].repair.prior_result_ref, 'string');
  assert.ok(tasks[1].includes('targeted repair'));
  assert.deepEqual(f.calls, ['bulldozer', 'strix-halo', 'zen', 'bulldozer', 'strix-halo', 'zen']);
  assert.equal(spine.state.verification.one.verdict, 'NO-GO');
  assert.deepEqual(spine.state.completed_milestones, []);
  const history = spine.state._verification_history.filter(v => v.verdict === 'NO-GO');
  assert.equal(history.length, 2);
});

test('bounded repair: changed signatures allow a second repair; the third NO-GO stops', async t => {
  let zenCalls = 0;
  let outputs = 0;
  const f = fixture(t, {
    output: contract => {
      outputs += 1;
      return candidate(contract, { candidate_artifact_ref: `sha256:stage2-repair2-${outputs}` });
    },
    review: request => {
      zenCalls += 1;
      return verdict(request, { verdict: 'NO-GO', repair_needs: `defect ${zenCalls}` });
    },
  });
  const result = await f.spine.runMilestone('one');
  assert.equal(result.verified, false);
  assert.equal(typeof result.question, 'string');
  assert.equal(zenCalls, 3);
  assert.equal(outputs, 3);
  assert.ok(result.question.includes('2'));
  assert.deepEqual(f.spine.state.completed_milestones, []);
});

test('decideRepairAction: repair once by default, again only on a new signature, then stop', () => {
  assert.equal(MAX_REPAIR_ATTEMPTS, 2);
  const noGo = needs => ({
    verdict: 'NO-GO', repair_needs: needs,
    verification_evidence: [{ classification: 'OBSERVED', criterion: 'c', result: 'r' }],
  });
  assert.deepEqual(decideRepairAction({ noGoRecords: [noGo('a')], repairsUsed: 0 }),
    { action: 'REPAIR', reason: 'first automatic repair after NO-GO', repeatedSignature: false });
  const repeated = decideRepairAction({ noGoRecords: [noGo('a'), noGo('a')], repairsUsed: 1 });
  assert.equal(repeated.action, 'ASK_USER');
  assert.equal(repeated.repeatedSignature, true);
  const changed = decideRepairAction({ noGoRecords: [noGo('a'), noGo('b')], repairsUsed: 1 });
  assert.equal(changed.action, 'REPAIR');
  assert.equal(changed.repeatedSignature, false);
  const exhausted = decideRepairAction({ noGoRecords: [noGo('a'), noGo('b'), noGo('c')], repairsUsed: 2 });
  assert.equal(exhausted.action, 'ASK_USER');
  assert.equal(exhausted.repeatedSignature, false);
  assert.throws(() => decideRepairAction({ repairsUsed: -1 }), TypeError);
  assert.equal(decideRepairAction({ noGoRecords: [noGo('a')], repairsUsed: 0, maxRepairs: 1 }).action, 'REPAIR');
  assert.equal(decideRepairAction({ noGoRecords: [noGo('a'), noGo('b')], repairsUsed: 1, maxRepairs: 1 }).action, 'ASK_USER');
});

test('zenNoGoSignature agrees with the durable failure-history signature', () => {
  const record = {
    milestone_id: 'one', verdict: 'NO-GO', is_stale: false,
    verification_evidence: [{ classification: 'OBSERVED', criterion: 'c', result: 'x' }],
    repair_needs: 'fix',
  };
  const [summary] = recommendNeedsAlt({}, [record]);
  assert.equal(summary.failure_class, 'one:NO-GO:zen');
  assert.equal(summary.failure_signature, zenNoGoSignature(record));
});

test('repairStopQuestion names the milestone and offers plain choices', () => {
  const repeated = repairStopQuestion('one', { repairsUsed: 1, repeatedSignature: true });
  assert.ok(repeated.includes('one'));
  assert.ok(repeated.includes('1)'));
  assert.ok(repeated.includes('2)'));
  assert.ok(repeated.includes('3)'));
  const exhausted = repairStopQuestion('two', { repairsUsed: 2, repeatedSignature: false });
  assert.ok(exhausted.includes('two'));
  assert.ok(exhausted.includes('2'));
});


test('SteamrollerController: Track L/S/M classification, authority-decoupled routing, and Hydrogen Low rerouting', () => {
  assert.equal(SteamrollerSpine, MinimalSpine);
  const installedModels = [
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-neon-xhigh', description: 'Gemini 4 Neon (XHigh)' },
    { slug: 'gemini-4-carbon-medium', description: 'Gemini 4 Carbon (Medium)' },
    { slug: 'gemini-4-carbon-high', description: 'Gemini 4 Carbon (High)' },
    { slug: 'gemini-4-hydrogen-low', description: 'Gemini 4 Hydrogen (Low)' },
    { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
    { slug: 'gemini-4-hydrogen-high', description: 'Gemini 4 Hydrogen (High)' },
    { slug: 'gemini-4-hydrogen-xhigh', description: 'Gemini 4 Hydrogen (XHigh)' },
    { slug: 'claude-sonnet-5-5-high', description: 'Claude Sonnet 5.5 (High)' },
    { slug: 'claude-opus-5-5-low', description: 'Claude Opus 5.5 (Low)' },
    { slug: 'claude-opus-5-5-high', description: 'Claude Opus 5.5 (High)' },
  ];
  const controller = new SteamrollerController({
    modelRouter: new ModelRouter({ installedModels }),
  });

  assert.equal(controller.classifyTrack({ task: 'Fix README typo', targetFiles: ['README.md'] }).track, 'L');
  assert.equal(controller.classifyTrack({ task: 'Refactor auth schema persistence', targetFiles: ['src/auth.mjs'] }).track, 'S');
  assert.equal(controller.classifyTrack({ task: 'Multi-milestone migration', milestoneCount: 3 }).track, 'M');
  assert.equal(controller.classifyTrack({ trackOverride: 'l' }).track, 'L');
  assert.throws(() => controller.classifyTrack({ trackOverride: 'X' }), /Invalid track/);

  const reroutedPuma = controller.selectWorkerRoute({
    track: 'S',
    task: 'Implement stateful API validation logic',
    preferredRole: 'puma',
    requiresSubstantiveCode: true,
    targetFiles: ['src/api.mjs'],
  });
  assert.equal(reroutedPuma.reroutedFrom, null);
  assert.equal(reroutedPuma.bobcatAccess, 'no_shell');
  assert.equal(reroutedPuma.role, 'bobcat');
  assert.equal(reroutedPuma.slug, 'gemini-4-hydrogen-low');

  const mRoute = controller.selectWorkerRoute({
    track: 'M',
    task: 'Coordinate multi-file milestone',
    targetFiles: ['a.mjs', 'b.mjs', 'c.mjs'],
  });
  assert.equal(mRoute.role, 'bobcat');
  assert.equal(mRoute.slug, 'gemini-4-hydrogen-medium');

  const overriddenPuma = controller.resolveRoleModel('puma', { modelOverride: 'gemini-4-hydrogen-medium' });
  assert.equal(overriddenPuma.overridden, true);
  assert.equal(overriddenPuma.authority.canRunCommand, false);
  assert.equal(overriddenPuma.authority.canWriteLedger, false);
  assert.throws(
    () => controller.resolveRoleModel('puma', { canRunCommand: true }),
    AuthorityExpansionError
  );
});

test('TrackRunner: Track L Halo binding, staleness rejection, high-risk Zen escalation, and Track S/M strict separation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-track-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'readme.txt'), 'hello ntg 2.0\n');
  const logPath = join(dir, 'lightweight-runs.jsonl');

  const ledger = new AuthoritativeLedger({
    goal: 'Track S/M validation',
    constraints: [],
    decision_invariants: ['INV-1'],
    plan_version: 'v1',
    milestones: [
      {
        id: 'm-sm',
        title: 'sm',
        objective: 'deliver sm',
        bounded_scope: ['readme.txt'],
        acceptance_criteria: ['readme present'],
        non_goals: [],
        dependencies: [],
      },
    ],
  });

  const runner = new TrackRunner({
    ledger,
    lightweightLog: new LightweightLog(logPath),
    cwd: dir,
    invokeWorker: async (role, packet) => ({
      status: 'READY',
      worker_role: role,
      changes_made: packet.bounded_scope,
      verification_evidence: ['observed readme present'],
    }),
    invokeHalo: async (req) => ({
      caller: req.caller,
      candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version,
      evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT',
    }),
  });

  const lResult = await runner.runTrackL({
    runId: 'run-l-1',
    task: 'Implement stateful API validation handler',
    workerRole: 'puma',
    requiresSubstantiveCode: true,
    boundedScope: ['readme.txt'],
    acceptanceCriteria: ['readme present'],
    planVersion: 'v1',
  });
  assert.equal(lResult.track, 'L');
  assert.equal(lResult.assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.equal(lResult.zen_status, 'OMITTED');
  assert.equal(lResult.bobcat_access, 'no_shell');
  assert.equal(lResult.worker_role, 'bobcat');
  assert.equal(new LightweightLog(logPath).getByRunId('run-l-1')?.assurance_badge, 'HALO_LIGHTWEIGHT');

  const lDeep = await runner.runTrackL({
    runId: 'run-l-arch',
    task: 'Architectural concurrency refactor across readme module',
    workerRole: 'puma',
    boundedScope: ['readme.txt'],
    acceptanceCriteria: ['readme present'],
    planVersion: 'v1',
  });
  assert.equal(lDeep.bobcat_access, 'no_shell');
  assert.equal(lDeep.worker_role, 'bobcat');

  // Stale Halo diff digest must be rejected
  await assert.rejects(
    runner.runTrackL({
      runId: 'run-l-stale',
      task: 'Update readme',
      boundedScope: ['readme.txt'],
      acceptanceCriteria: ['readme present'],
      planVersion: 'v1',
      evidenceBasis: ['observed readme present'],
      haloReview: {
        caller: 'steamroller',
        candidate_id_or_run_id: 'run-l-stale',
        reviewed_diff_digest: 'sha256:stale-digest',
        acceptance_criteria_digest: computeAcceptanceDigest(['readme present']),
        plan_version: 'v1',
        evidence_basis: ['observed readme present'],
        verdict: 'ACCEPT',
      },
    }),
    /STALE/
  );

  // High-risk Track L escalation reaches Zen
  let zenEscalated = 0;
  const escalatedRunner = new TrackRunner({
    lightweightLog: new LightweightLog(logPath),
    cwd: dir,
    invokeWorker: async () => ({ status: 'READY', changes_made: ['readme.txt'], verification_evidence: ['checked'] }),
    invokeHalo: async (req) => ({
      caller: req.caller,
      candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version,
      evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT',
    }),
    invokeZen: async (req) => {
      zenEscalated += 1;
      assert.equal(req.escalated_for_high_risk, true);
      return {
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [
          { classification: 'OBSERVED', criterion: 'readme present', result: 'verified readme.txt' },
        ],
      };
    },
  });
  const escRes = await escalatedRunner.runTrackL({
    runId: 'run-l-high-risk',
    task: 'Sensitive security change',
    boundedScope: ['readme.txt'],
    acceptanceCriteria: ['readme present'],
    highRiskEscalation: true,
  });
  assert.equal(escRes.zen_status, 'ESCALATED');
  assert.equal(escRes.assurance_badge, 'ZEN_DURABLE');
  assert.equal(escRes.record.assurance_badge, 'ZEN_DURABLE');
  assert.equal(new LightweightLog(logPath).getByRunId('run-l-high-risk')?.assurance_badge, 'ZEN_DURABLE');
  assert.equal(zenEscalated, 1);
  const durableDisk = AuthoritativeLedger.load(join(dir, '.ntg', 'ledger.json')).getState();
  assert.deepEqual(durableDisk.completed_milestones, ['run-l-high-risk']);
  assert.equal(durableDisk.verification['run-l-high-risk'].verdict, 'GO');

  // Track M requires Halo ACCEPT + Zen GO, never Halo alone
  const contract = ledger.delegate('m-sm');
  const diffDigest = computeDiffDigest(['readme.txt'], { cwd: dir });
  const criteriaDigest = computeAcceptanceDigest(contract.acceptance_criteria);
  await assert.rejects(
    runner.verifyTrackSMCandidate({
      track: 'M',
      milestoneId: 'm-sm',
      contract,
      candidate: { candidate_artifact_ref: 'sha256:cand-1', verification_evidence: ['checked'] },
      haloReview: {
        caller: 'steamroller',
        candidate_id_or_run_id: 'sha256:cand-1',
        reviewed_diff_digest: diffDigest,
        acceptance_criteria_digest: criteriaDigest,
        plan_version: 'v1',
        evidence_basis: ['checked'],
        verdict: 'ACCEPT',
      },
    }),
    /requires Zen summative verification/
  );

  // Track S rejects bare { verdict: 'GO' } and requires full bound OBSERVED evidence (#233)
  await assert.rejects(
    runner.verifyTrackSMCandidate({
      track: 'S',
      milestoneId: 'm-sm',
      contract,
      requireHalo: false,
      candidate: { candidate_artifact_ref: 'sha256:cand-1', verification_evidence: ['checked'] },
      invokeZen: async () => ({ verdict: 'GO' }),
    }),
    /Zen verdict does not match/
  );

  const sRes = await runner.verifyTrackSMCandidate({
    track: 'S',
    milestoneId: 'm-sm',
    contract,
    requireHalo: false,
    candidate: { candidate_artifact_ref: 'sha256:cand-1', verification_evidence: ['checked'] },
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: [
        { classification: 'OBSERVED', criterion: 'readme present', result: 'verified' },
      ],
    }),
  });
  assert.equal(sRes.track, 'S');
  assert.equal(sRes.halo_status, 'OMITTED');
  assert.equal(sRes.verified, true);
});

test('SteamrollerController.recoverMilestone: Bulldozer (Neon High) + on-demand Instinct bounded by max_recovery_retries = 3', async () => {
  const installedModels = [
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-neon-xhigh', description: 'Gemini 4 Neon (XHigh)' },
    { slug: 'claude-sonnet-5-5-high', description: 'Claude Sonnet 5.5 (High)' },
    { slug: 'claude-opus-5-5-low', description: 'Claude Opus 5.5 (Low)' },
    { slug: 'claude-opus-5-5-high', description: 'Claude Opus 5.5 (High)' },
  ];
  const ledger = legacyLedger({
    goal: 'Recover milestone',
    constraints: [],
    decision_invariants: [],
    plan_version: 'v1',
    milestones: [
      {
        id: 'm-rec',
        title: 'rec',
        objective: 'fix bug',
        bounded_scope: ['src/x.mjs'],
        acceptance_criteria: ['fixed'],
        non_goals: [],
        dependencies: [],
      },
    ],
  });
  const controller = new SteamrollerController({
    ledger,
    modelRouter: new ModelRouter({ installedModels }),
  });

  const calls = [];
  const rec1 = await controller.recoverMilestone({
    milestoneId: 'm-rec',
    failureReason: 'Initial failure',
    invokeBulldozer: async (pkt, opts) => {
      calls.push(['bulldozer', opts.slug, pkt.attempt]);
      return { status: 'READY' };
    },
    invokeInstinct: async () => {
      calls.push(['instinct']);
      return { diagnosis: 'alt' };
    },
  });
  assert.equal(rec1.recovery_lead, 'bulldozer');
  assert.equal(rec1.bulldozer_slug, 'gemini-4-neon-high');
  assert.equal(rec1.attempt, 1);
  assert.equal(rec1.instinct_invoked, false);

  const rec2 = await controller.recoverMilestone({
    milestoneId: 'm-rec',
    failureReason: 'Same-class repeated failure',
    invokeBulldozer: async (pkt, opts) => {
      calls.push(['bulldozer', opts.slug, pkt.attempt, Boolean(pkt.instinct_advice)]);
      return { status: 'READY' };
    },
    invokeInstinct: async (_pkt, opts) => {
      calls.push(['instinct', opts.slug]);
      return { hypotheses: ['h1'], recommendation: 'test alternate framing' };
    },
  });
  assert.equal(rec2.attempt, 2);
  assert.equal(rec2.bulldozer_slug, 'gemini-4-neon-xhigh');
  assert.equal(rec2.instinct_invoked, true);
  assert.equal(rec2.instinct_slug, 'claude-opus-5-5-low');
  assert.equal(ledger.getState().evidence.alt_framing.length, 1);
  assert.equal(ledger.getState().evidence.alt_framing[0].adopted, false);
  assert.equal(calls.find(c => c[0] === 'bulldozer' && c[2] === 1)[1], 'gemini-4-neon-high');
  assert.equal(calls.find(c => c[0] === 'bulldozer' && c[2] === 2)[1], 'gemini-4-neon-xhigh');

  // selectWorkerRoute escalates Bulldozer to Neon XHigh on high-risk recovery or explicit escalateBulldozer
  const escalatedRoute = controller.selectWorkerRoute({
    track: 'M',
    task: 'Recover high-risk milestone',
    recoveryMode: true,
    highRisk: true,
  });
  assert.equal(escalatedRoute.role, 'bulldozer');
  assert.equal(escalatedRoute.escalated, true);
  assert.equal(escalatedRoute.slug, 'gemini-4-neon-xhigh');

  const rec3 = await controller.recoverMilestone({
    milestoneId: 'm-rec',
    failureReason: 'Third try',
    escalateInstinct: true,
    invokeBulldozer: async () => ({ status: 'READY' }),
    invokeInstinct: async (_pkt, opts) => ({ slug: opts.slug }),
  });
  assert.equal(rec3.attempt, 3);
  assert.equal(rec3.instinct_slug, 'claude-opus-5-5-high');

  await assert.rejects(
    controller.recoverMilestone({
      milestoneId: 'm-rec',
      failureReason: 'Fourth try exceeds cap',
      invokeBulldozer: async () => ({ status: 'READY' }),
    }),
    /Recovery safety cap \(3\) exceeded/
  );
});

test('Track M runMilestone rejects candidate before Zen when Strix Halo returns REVISE', async t => {
  const f = fixture(t, {
    invokeSpecialist: async (role, packet) => {
      f.calls.push(role);
      if (role === 'strix-halo') {
        return {
          caller: packet.caller ?? 'steamroller',
          candidate_id_or_run_id: packet.candidate_id_or_run_id,
          reviewed_diff_digest: packet.reviewed_diff_digest,
          acceptance_criteria_digest: packet.acceptance_criteria_digest,
          plan_version: packet.plan_version,
          evidence_basis: packet.evidence_basis,
          verdict: 'REVISE',
          findings: ['Missing edge-case validation'],
        };
      }
      return { status: 'READY' };
    },
  });

  await assert.rejects(
    f.spine.runMilestone('one', { track: 'M' }),
    /Halo review for 'one' rejected.*REVISE/
  );
  assert.deepEqual(f.calls, ['bulldozer', 'bobcat', 'strix-halo']);
  assert.ok(!f.calls.includes('zen'), 'Zen must not be invoked when Track M Halo rejects');
  const disk = AuthoritativeLedger.load(f.ledgerPath).getState();
  assert.deepEqual(disk.completed_milestones, []);
  assert.equal(disk.current_milestone, null);
});

test('Issue #232: Strix Halo binding fails closed without host hydration across Track L, Track S/M, and pending Halo receipts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-halo-232-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'doc.txt'), 'v1 content\n');

  const diffDigest = computeDiffDigest(['doc.txt'], { cwd: dir });
  const criteria = ['doc matches'];
  const criteriaDigest = computeAcceptanceDigest(criteria);

  const makeRunner = ({ ledger = null, haloImpl } = {}) =>
    new TrackRunner({
      ledger,
      lightweightLog: new LightweightLog(join(dir, 'lightweight-runs.jsonl')),
      cwd: dir,
      invokeWorker: async () => ({ status: 'READY', changes_made: ['doc.txt'], verification_evidence: ['checked'] }),
      invokeHalo: haloImpl,
      invokeZen: async (req) => ({
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [{ classification: 'OBSERVED', criterion: 'doc matches', result: 'verified' }],
      }),
    });

  // 1. Track L rejects if Halo omits candidate_id_or_run_id (no host hydration)
  const omittedCandRunner = makeRunner({
    haloImpl: async (req) => ({
      caller: req.caller,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version,
      evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT',
    }),
  });
  await assert.rejects(
    omittedCandRunner.runTrackL({
      runId: 'run-missing-id',
      task: 'Update doc.txt',
      boundedScope: ['doc.txt'],
      acceptanceCriteria: criteria,
      planVersion: 'v1',
    }),
    /missing required binding field 'candidate_id_or_run_id'/
  );

  // 2. Track M rejects if Halo returns different candidate_id_or_run_id
  const makeSmLedger = () => {
    const ledger = new AuthoritativeLedger({
      goal: 'Halo strict test',
      constraints: [],
      decision_invariants: [],
      plan_version: 'v1',
      milestones: [
        {
          id: 'm1',
          title: 'm1',
          objective: 'check',
          bounded_scope: ['doc.txt'],
          acceptance_criteria: criteria,
          non_goals: [],
          dependencies: [],
        },
      ],
    });
    const contract = ledger.delegate('m1');
    const cand = ledger.receiveCandidate({
      milestone_id: 'm1',
      plan_version: 'v1',
      status: 'DONE',
      changes_made: ['doc.txt'],
      verification_evidence: ['obs-1'],
      unresolved_unknowns: [],
      scope_deviations: [],
      candidate_artifact_ref: 'sha256:cand-actual',
    });
    return { ledger, contract, cand: cand.candidate_record };
  };

  {
    const { ledger, contract, cand } = makeSmLedger();
    const smRunner = makeRunner({
      ledger,
      haloImpl: async (req) => ({
        caller: req.caller,
        candidate_id_or_run_id: 'sha256:cand-WRONG',
        reviewed_diff_digest: req.reviewed_diff_digest,
        acceptance_criteria_digest: req.acceptance_criteria_digest,
        plan_version: req.plan_version,
        evidence_basis: req.evidence_basis,
        verdict: 'ACCEPT',
      }),
    });
    await assert.rejects(
      smRunner.verifyTrackSMCandidate({ track: 'M', milestoneId: 'm1', contract, candidate: cand }),
      /candidate_id_or_run_id.*does not match current/
    );
    assert.equal(ledger.halo_reviews.m1.is_stale, true);
  }

  // 3. Track M binds to the original evidence, not the reviewer's observations.
  {
    const { ledger, contract, cand: snapshot } = makeSmLedger();
    const cand = structuredClone(snapshot);
    const smRunner = makeRunner({
      ledger,
      haloImpl: async req => {
        cand.verification_evidence = ['changed after request'];
        return { ...req, evidence_basis: ['independent observations'], verdict: 'ACCEPT' };
      },
    });
    await assert.rejects(
      smRunner.verifyTrackSMCandidate({ track: 'M', milestoneId: 'm1', contract, candidate: cand }),
      /evidence_basis changed.*STALE/
    );
    assert.equal(ledger.halo_reviews.m1.is_stale, true);
  }

  // 4. Track L/M reject if diff, criteria, or plan_version mismatches (including missing plan_version)
  for (const [label, patch] of [
    ['wrong diff', { reviewed_diff_digest: 'sha256:wrong-diff' }],
    ['wrong criteria', { acceptance_criteria_digest: 'sha256:wrong-crit' }],
    ['wrong plan_version', { plan_version: 'v99' }],
    ['missing plan_version', { plan_version: undefined }],
  ]) {
    await assert.rejects(
      makeRunner({
        haloImpl: async (req) => ({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          ...patch,
        }),
      }).runTrackL({
        runId: `run-${label}`,
        task: 'Update doc.txt',
        boundedScope: ['doc.txt'],
        acceptanceCriteria: criteria,
        planVersion: 'v1',
      }),
      /STALE|missing required binding field|does not match/
    );
  }

  // 5. Pending Halo receipt inside SteamrollerController.runMilestone omits binding fields -> host rejects without hydrating
  {
    const fPending = fixture(t, {
      invokeSpecialist: async (role) => {
        fPending.calls.push(role);
        if (role === 'strix-halo') {
          // Deliberately omit binding fields on pending Halo receipt
          return { verdict: 'ACCEPT', notes: 'incomplete pending review' };
        }
        return { status: 'READY' };
      },
      output: async (contract, { spine }) => {
        await spine.invokeStrixHalo({ task: 'partial review' }, { caller: 'steamroller' });
        return candidate(contract, { candidate_artifact_ref: 'sha256:pending-test' });
      },
    });
    await assert.rejects(
      fPending.spine.runMilestone('one', { track: 'M' }),
      /missing required binding field/
    );
    assert.ok(!fPending.calls.includes('zen'), 'incomplete pending Halo must block before Zen');
  }

  // A fresh model answer describes observations. Its request snapshot is
  // independent from the copy sent to the model and from the current evidence.
  {
    const input = ['submitted'];
    const run = await makeRunner({
      haloImpl: async req => {
        req.evidence_basis[0] = 'overwritten in model request';
        return { ...req, verdict: 'ACCEPT', evidence_basis: ['read doc.txt'] };
      },
    }).runTrackL({
      runId: 'independent', task: 'Update doc.txt', boundedScope: ['doc.txt'],
      acceptanceCriteria: criteria, planVersion: 'v1', evidenceBasis: input,
    });
    assert.deepEqual(run.record.halo_review.evidence_basis, ['submitted']);
    assert.deepEqual(run.record.halo_review.reviewer_observations, ['read doc.txt']);
    await assert.rejects(makeRunner({
      haloImpl: async req => {
        input[0] = 'changed';
        return { ...req, verdict: 'ACCEPT', evidence_basis: ['read doc.txt'] };
      },
    }).runTrackL({
      runId: 'changed', task: 'Update doc.txt', boundedScope: ['doc.txt'],
      acceptanceCriteria: criteria, planVersion: 'v1', evidenceBasis: input,
    }), /STALE/);
  }

  // 6. Exact 5-field match passes Track L close AND Track M pre-Zen gate
  {
    const exactTrackL = await makeRunner({
      haloImpl: async (req) => ({
        caller: req.caller,
        candidate_id_or_run_id: req.candidate_id_or_run_id,
        reviewed_diff_digest: diffDigest,
        acceptance_criteria_digest: criteriaDigest,
        plan_version: 'v1',
        evidence_basis: req.evidence_basis,
        verdict: 'ACCEPT',
      }),
    }).runTrackL({
      runId: 'run-exact-ok',
      task: 'Update doc.txt',
      boundedScope: ['doc.txt'],
      acceptanceCriteria: criteria,
      planVersion: 'v1',
    });
    assert.equal(exactTrackL.assurance_badge, 'HALO_LIGHTWEIGHT');

    const { ledger, contract, cand } = makeSmLedger();
    const smExact = await makeRunner({
      ledger,
      haloImpl: async (req) => ({
        caller: req.caller,
        candidate_id_or_run_id: 'sha256:cand-actual',
        reviewed_diff_digest: req.reviewed_diff_digest,
        acceptance_criteria_digest: criteriaDigest,
        plan_version: 'v1',
        evidence_basis: ['obs-1'],
        verdict: 'ACCEPT',
      }),
    }).verifyTrackSMCandidate({ track: 'M', milestoneId: 'm1', contract, candidate: cand });
    assert.equal(smExact.halo_status, 'ACCEPTED');
    assert.equal(smExact.verified, true);
  }
});

test('Issue #233: TrackRunner Zen verification enforces LedgerKernel strict binding and OBSERVED evidence on Track S/M and Track L escalation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-zen-233-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'item.txt'), 'content\n');

  const criteria = ['criterion A', 'criterion B'];
  const basePlan = {
    goal: 'Strict Zen test',
    constraints: [],
    decision_invariants: [],
    plan_version: 'v1',
    milestones: [
      {
        id: 'm1',
        title: 'm1',
        objective: 'check strict zen',
        bounded_scope: ['item.txt'],
        acceptance_criteria: criteria,
        non_goals: [],
        dependencies: [],
      },
    ],
  };

  const fullEvidence = [
    { classification: 'OBSERVED', criterion: 'criterion A', result: 'ok A' },
    { classification: 'OBSERVED', criterion: 'criterion B', result: 'ok B' },
  ];

  const runVerifySM = async (zenResponse) => {
    const ledger = new AuthoritativeLedger(basePlan);
    const contract = ledger.delegate('m1');
    const cand = ledger.receiveCandidate({
      milestone_id: 'm1',
      plan_version: 'v1',
      status: 'DONE',
      changes_made: ['item.txt'],
      verification_evidence: ['checked'],
      unresolved_unknowns: [],
      scope_deviations: [],
      candidate_artifact_ref: 'sha256:item-1',
    });
    const runner = new TrackRunner({
      ledger,
      lightweightLog: new LightweightLog(join(dir, 'lw.jsonl')),
      cwd: dir,
    });
    return runner.verifyTrackSMCandidate({
      track: 'S',
      milestoneId: 'm1',
      contract,
      requireHalo: false,
      candidate: cand.candidate_record,
      invokeZen: async (req) =>
        typeof zenResponse === 'function' ? zenResponse(req) : zenResponse,
    });
  };

  // 1. Bare { verdict: 'GO' } -> reject
  await assert.rejects(runVerifySM({ verdict: 'GO' }), /does not match the current candidate binding/);

  // 2. Wrong milestone_id -> reject
  await assert.rejects(
    runVerifySM((req) => ({
      milestone_id: 'wrong-m',
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: fullEvidence,
    })),
    /milestone_id/
  );

  // 3. Wrong plan_version -> reject
  await assert.rejects(
    runVerifySM((req) => ({
      milestone_id: req.milestone_id,
      plan_version: 'v999',
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: fullEvidence,
    })),
    /plan_version/
  );

  // 4. Wrong result_ref -> reject
  await assert.rejects(
    runVerifySM((req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: 'ref-sha256-wrong',
      verdict: 'GO',
      verification_evidence: fullEvidence,
    })),
    /result_ref/
  );

  // 5. Empty evidence -> reject
  await assert.rejects(
    runVerifySM((req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: [],
    })),
    /directly observed verification evidence/
  );

  // 6. INFERRED / UNKNOWN evidence included -> reject
  for (const classification of ['INFERRED', 'UNKNOWN']) {
    await assert.rejects(
      runVerifySM((req) => ({
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [fullEvidence[0], { classification, criterion: 'criterion B', result: 'guessed' }],
      })),
      new RegExp(`not observed: ${classification}: criterion B`)
    );
  }

  // 7. Partial criterion coverage -> reject (UncoveredCriteriaError)
  await assert.rejects(
    runVerifySM((req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: [fullEvidence[0]],
    })),
    UncoveredCriteriaError
  );

  // 8. Exact OBSERVED evidence + exact binding -> verified: true
  const validRes = await runVerifySM((req) => ({
    milestone_id: req.milestone_id,
    plan_version: req.plan_version,
    result_ref: req.result_ref,
    verdict: 'GO',
    verification_evidence: fullEvidence,
  }));
  assert.equal(validRes.verified, true);

  // 9. High-risk Track L escalation enforces the exact same fail-closed Zen binding & coverage rules
  const runHighRiskTrackL = async (zenBuilder) => {
    const subDir = mkdtempSync(join(dir, 'hr-'));
    writeFileSync(join(subDir, 'item.txt'), 'content\n');
    const escRunner = new TrackRunner({
      ledgerPath: join(subDir, '.ntg', 'ledger.json'),
      lightweightLog: new LightweightLog(join(subDir, '.ntg', 'lightweight-runs.jsonl')),
      cwd: subDir,
      invokeWorker: async () => ({ status: 'READY', changes_made: ['item.txt'], verification_evidence: ['checked'] }),
      invokeHalo: async (req) => ({
        caller: req.caller,
        candidate_id_or_run_id: req.candidate_id_or_run_id,
        reviewed_diff_digest: req.reviewed_diff_digest,
        acceptance_criteria_digest: req.acceptance_criteria_digest,
        plan_version: req.plan_version,
        evidence_basis: req.evidence_basis,
        verdict: 'ACCEPT',
      }),
      invokeZen: async (req) => zenBuilder(req),
    });
    return escRunner.runTrackL({
      runId: 'run-hr',
      task: 'High-risk config change',
      boundedScope: ['item.txt'],
      acceptanceCriteria: criteria,
      highRiskEscalation: true,
    });
  };

  await assert.rejects(runHighRiskTrackL(() => ({ verdict: 'GO' })), /candidate binding/);
  await assert.rejects(
    runHighRiskTrackL((req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: [fullEvidence[0]],
    })),
    UncoveredCriteriaError
  );
  const escOk = await runHighRiskTrackL((req) => ({
    milestone_id: req.milestone_id,
    plan_version: req.plan_version,
    result_ref: req.result_ref,
    verdict: 'GO',
    verification_evidence: fullEvidence,
  }));
  assert.equal(escOk.assurance_badge, 'ZEN_DURABLE');
  assert.equal(escOk.zen_verdict.verdict, 'GO');
});

test('Issue #235: SteamrollerController semantic routing selects Puma/Jaguar/Bobcat/Bulldozer without lexical false promotions', () => {
  const installedModels = [
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-carbon-medium', description: 'Gemini 4 Carbon (Medium)' },
    { slug: 'gemini-4-hydrogen-low', description: 'Gemini 4 Hydrogen (Low)' },
    { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
    { slug: 'gemini-4-hydrogen-xhigh', description: 'Gemini 4 Hydrogen (XHigh)' },
  ];
  const controller = new SteamrollerController({
    modelRouter: new ModelRouter({ installedModels }),
  });

  // 1-file docs typo/config edit -> Puma automatically (no preferredRole)
  const docRoute = controller.selectWorkerRoute({
    track: 'L',
    task: 'Fix typo in README.md',
    targetFiles: ['README.md'],
  });
  assert.equal(docRoute.role, 'bobcat');
  assert.equal(docRoute.bobcatAccess, 'no_shell');
  assert.equal(docRoute.slug, 'gemini-4-hydrogen-low');

  // architecture.md doc edit -> Track L + Puma, never Track M / Bulldozer
  const archDocTrack = controller.classifyTrack({
    task: 'Fix wording in docs/architecture.md',
    targetFiles: ['docs/architecture.md'],
  });
  assert.equal(archDocTrack.track, 'L');
  const archDocRoute = controller.selectWorkerRoute({
    track: archDocTrack.track,
    task: 'Fix wording in docs/architecture.md',
    targetFiles: ['docs/architecture.md'],
  });
  assert.equal(archDocRoute.role, 'bobcat');
  assert.equal(archDocRoute.bobcatAccess, 'no_shell');

  // Read-only locate/inspect -> Jaguar even when targetFiles is non-empty
  const locateRoute = controller.selectWorkerRoute({
    track: 'L',
    task: 'Locate saveLedger callers',
    targetFiles: ['src/core/ledger-kernel.mjs', 'scripts/ntg-vnext.mjs'],
  });
  assert.equal(locateRoute.role, 'bobcat');
  assert.equal(locateRoute.bobcatAccess, 'read_only');

  // 5-file trivial mechanical rename -> Puma, not Bulldozer by keyword alone
  const renameRoute = controller.selectWorkerRoute({
    track: 'L',
    task: 'Rename security_header key across 5 files',
    targetFiles: ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'e.mjs'],
    isMechanicalEdit: true,
  });
  assert.equal(renameRoute.role, 'bobcat');
  assert.equal(renameRoute.bobcatAccess, 'no_shell');

  // 1-file substantive state/API change -> Bobcat + Track S
  const substantiveTrack = controller.classifyTrack({
    task: 'Implement stateful API validation handler',
    targetFiles: ['src/handler.mjs'],
  });
  assert.equal(substantiveTrack.track, 'S');
  const substantiveRoute = controller.selectWorkerRoute({
    track: substantiveTrack.track,
    task: 'Implement stateful API validation handler',
    targetFiles: ['src/handler.mjs'],
  });
  assert.equal(substantiveRoute.role, 'bobcat');

  // Genuine cross-cutting migration -> Track M + Bulldozer
  const migrationTrack = controller.classifyTrack({
    task: 'Cross-cutting database migration across runtime and ledger',
    targetFiles: ['src/db.mjs', 'src/runtime.mjs', 'src/ledger.mjs'],
    crossFileDependency: true,
  });
  assert.equal(migrationTrack.track, 'M');
  const migrationRoute = controller.selectWorkerRoute({
    track: migrationTrack.track,
    task: 'Cross-cutting database migration across runtime and ledger',
    targetFiles: ['src/db.mjs', 'src/runtime.mjs', 'src/ledger.mjs'],
    crossFileDependency: true,
  });
  assert.equal(migrationRoute.role, 'bobcat');
});

test('Issue #235 / PR #231 Finding 1: Durable runMilestone routes Track S directly to Bobcat/Puma/Jaguar without Bulldozer hop, reserving Bulldozer for coordinator/recovery work', async t => {
  const installedModels = [
    { slug: 'gemini-4-carbon-medium', description: 'Gemini 4 Carbon (Medium)' },
    { slug: 'gemini-4-hydrogen-low', description: 'Gemini 4 Hydrogen (Low)' },
    { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
    { slug: 'gemini-4-hydrogen-high', description: 'Gemini 4 Hydrogen (High)' },
    { slug: 'gemini-4-hydrogen-xhigh', description: 'Gemini 4 Hydrogen (XHigh)' },
  ];

  const runDirectCase = async ({ objective, boundedScope, criterion, workerReply, zenVerdicts = ['GO'], track = 'S', runOpts = {} }) => {
    const dir = mkdtempSync(join(tmpdir(), 'ntg-durable-route-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const filePath of boundedScope) {
      const fullPath = join(dir, filePath);
      mkdirSync(join(fullPath, '..'), { recursive: true });
      writeFileSync(fullPath, 'baseline\n');
    }
    const calls = [];
    const controller = new SteamrollerController({
      ledgerPath: join(dir, 'ledger.json'),
      track,
      cwd: dir,
      acquireLock: true,
      handleSignals: false,
      modelRouter: new ModelRouter({ installedModels }),
      plan: {
        goal: objective,
        constraints: [],
        decision_invariants: [],
        plan_version: 'v1',
        track,
        milestones: [
          {
            id: 'm1',
            title: 'm1',
            objective,
            bounded_scope: boundedScope,
            acceptance_criteria: [criterion],
            non_goals: [],
            dependencies: [],
          },
        ],
      },
      invokeSpecialist: async (role, packet) => {
        calls.push(role);
        if (role === 'strix-halo') return { ...packet, verdict: 'ACCEPT' };
        return typeof workerReply === 'function' ? workerReply(role, packet, dir) : workerReply;
      },
      requireInitialPlanning: false,
      invokeRole: async (role, packet) => {
        calls.push(role);
        assert.equal(role, 'bulldozer');
        const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          milestone_id: contract.milestone_id,
          plan_version: contract.plan_version,
          status: 'DONE',
          changes_made: contract.bounded_scope,
          verification_evidence: [{ classification: 'OBSERVED', criterion, result: 'repaired by bulldozer' }],
          unresolved_unknowns: [],
          scope_deviations: [],
          candidate_artifact_ref: computeDeliveredTreeDigest(contract.bounded_scope, { cwd: dir }),
        });
      },
      invokeZen: async (req) => {
        calls.push('zen');
        const v = zenVerdicts.shift() ?? 'GO';
        return {
          milestone_id: req.milestone_id,
          plan_version: req.plan_version,
          result_ref: req.result_ref,
          verdict: v,
          verification_evidence: [{ classification: 'OBSERVED', criterion, result: 'verified live tree' }],
          ...(v === 'NO-GO' ? { repair_needs: 'fix defect' } : {}),
        };
      },
    });
    t.after(() => controller.close());
    const result = await controller.runMilestone('m1', runOpts);
    return { result, calls, state: controller.state };
  };

  // 1. Bounded Track S implementation -> Bobcat directly (no Bulldozer hop)
  const bobcatRun = await runDirectCase({
    objective: 'Implement stateful API validation handler',
    boundedScope: ['src/handler.mjs'],
    criterion: 'handler validates state transitions',
    workerReply: (_role, _packet, dir) => {
      writeFileSync(join(dir, 'src/handler.mjs'), 'export function validate() { return true; }\n');
      return { status: 'READY', artifact: join(dir, 'src/handler.mjs') };
    },
  });
  assert.equal(bobcatRun.result.verified, true);
  assert.equal(bobcatRun.result.worker_role, 'bobcat');
  assert.deepEqual(bobcatRun.calls, ['bobcat', 'zen']);
  assert.ok(!bobcatRun.calls.includes('bulldozer'));

  // 2. Bounded Track S mechanical/doc edit -> Puma directly (no Bulldozer hop),
  // without synthesizing criterion-level OBSERVED evidence from a bare READY claim.
  const pumaRun = await runDirectCase({
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: (_role, _packet, dir) => {
      writeFileSync(join(dir, 'README.md'), 'Native Gravity 2.0\n');
      return { status: 'READY', changes_made: ['README.md'] };
    },
  });
  assert.equal(pumaRun.result.verified, true);
  assert.equal(pumaRun.result.worker_role, 'bobcat');
  assert.deepEqual(pumaRun.calls, ['bobcat', 'zen']);
  assert.ok(!pumaRun.calls.includes('bulldozer'));
  const pumaCand = pumaRun.state.evidence.m1.candidates[0];
  assert.deepEqual(
    uncoveredAcceptanceCriteria(['README typo fixed'], pumaCand.verification_evidence),
    ['README typo fixed']
  );
  assert.equal(
    pumaCand.verification_evidence.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        ((item.classification === 'OBSERVED' && item.criterion !== undefined) ||
          /completed bounded milestone|delivered bounded scope/.test(String(item.result ?? '')))
    ),
    false
  );
  const pumaTreeFact = pumaCand.verification_evidence.find(
    (item) => item && typeof item === 'object' && item.source === 'host_tree_digest'
  );
  assert.equal(pumaTreeFact?.classification, 'OBSERVED');
  assert.deepEqual(pumaTreeFact?.changed_files, ['README.md']);
  assert.deepEqual(pumaTreeFact?.added_files, []);
  assert.match(String(pumaTreeFact?.delivered_tree_digest ?? ''), /^sha256:/);
  assert.equal(
    pumaCand.verification_evidence.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        item.classification === 'UNKNOWN' &&
        item.criterion === 'README typo fixed'
    ),
    true
  );
  assert.ok(pumaCand.unresolved_unknowns.includes('README typo fixed'));

  // 3. Bounded Track S read-only discovery -> Jaguar directly (no Bulldozer hop)
  const jaguarRun = await runDirectCase({
    objective: 'Locate all saveLedger callers',
    boundedScope: ['src/ledger.mjs'],
    criterion: 'callers catalogued',
    workerReply: () => ({ status: 'READY', facts: ['src/ledger.mjs:10 saveLedger'] }),
  });
  assert.equal(jaguarRun.result.verified, true);
  assert.equal(jaguarRun.result.worker_role, 'bobcat');
  assert.deepEqual(jaguarRun.calls, ['bobcat', 'zen']);
  assert.ok(!jaguarRun.calls.includes('bulldozer'));
  const jaguarCand = jaguarRun.state.evidence.m1.candidates[0];
  assert.deepEqual(
    uncoveredAcceptanceCriteria(['callers catalogued'], jaguarCand.verification_evidence),
    ['callers catalogued']
  );
  assert.ok(jaguarCand.verification_evidence.includes('src/ledger.mjs:10 saveLedger'));

  // 4. A worker cannot increase its own authority by returning a reroute.
  const rerouteToBobcat = await runDirectCase({
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: () => ({ status: 'REROUTE_REQUIRED', reroute_to: 'bobcat', reason: 'needs code awareness' }),
  });
  assert.equal(rerouteToBobcat.result.verified, false);
  assert.equal(rerouteToBobcat.result.status, 'BLOCKED');
  assert.equal(rerouteToBobcat.result.worker_role, 'bobcat');
  assert.deepEqual(rerouteToBobcat.calls, ['bobcat']);

  // 5. Track S Zen NO-GO routes repair to Bobcat and requires fresh Halo.
  const recoveryRun = await runDirectCase({
    objective: 'Implement stateful API validation handler',
    boundedScope: ['src/handler.mjs'],
    criterion: 'handler validates state transitions',
    workerReply: (_role, packet, dir) => {
      writeFileSync(join(dir, 'src/handler.mjs'), `export function validate() { return ${!!packet.repair}; }\n`);
      return { status: 'READY', changes_made: ['src/handler.mjs'] };
    },
    zenVerdicts: ['NO-GO', 'GO'],
  });
  assert.equal(recoveryRun.result.verified, true);
  assert.equal(recoveryRun.result.worker_role, 'bobcat');
  assert.deepEqual(recoveryRun.calls, ['bobcat', 'zen', 'bobcat', 'strix-halo', 'zen']);

  // 6. Direct worker READY without verification_evidence AND without any host-observed
  // artifact, bounded-tree diff, or verify command result is rejected as BLOCKED before Zen.
  const emptyClaimRun = await runDirectCase({
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: () => ({ status: 'READY', changes_made: ['README.md'] }),
  });
  assert.equal(emptyClaimRun.result.status, 'BLOCKED');
  assert.equal(emptyClaimRun.result.verified, false);
  assert.equal(emptyClaimRun.result.worker_role, 'bobcat');
  assert.ok(!emptyClaimRun.calls.includes('zen'));
  assert.deepEqual(emptyClaimRun.calls, ['bobcat', 'bobcat', 'bobcat']);

  // 7. Explicit worker verification_evidence is preserved as-is without host synthesis.
  const explicitWorkerEvidence = [
    { classification: 'OBSERVED', criterion: 'README typo fixed', result: 'checked README typo manually' },
  ];
  const explicitRun = await runDirectCase({
    objective: 'Fix typo in README.md',
    boundedScope: ['README.md'],
    criterion: 'README typo fixed',
    workerReply: () => ({
      status: 'READY',
      changes_made: ['README.md'],
      verification_evidence: explicitWorkerEvidence,
    }),
  });
  assert.equal(explicitRun.result.verified, true);
  assert.deepEqual(explicitRun.state.evidence.m1.candidates[0].verification_evidence, explicitWorkerEvidence);
});

test('PR #231 Finding 2: delivered_tree_digest is durably bound before Zen and reviewCandidate refuses to promote when bounded files change', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-tree-bind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'ledger.json');
  writeFileSync(join(dir, 'src.mjs'), 'export const v = 0;\n');

  const initialCriteria = ['content updated to v1'];
  const controllerPlan = {
    goal: 'Bind delivered working tree digest durably across Zen pending retry',
    constraints: [],
    decision_invariants: [],
    plan_version: 'v1',
    track: 'S',
    milestones: [
      {
        id: 'm1',
        title: 'm1',
        objective: 'Implement stateful v1 handler',
        bounded_scope: ['src.mjs'],
        acceptance_criteria: initialCriteria,
        non_goals: [],
        dependencies: [],
      },
    ],
  };

  let zenCalls = 0;
  const controller = new SteamrollerController({
    ledgerPath,
    plan: controllerPlan,
    track: 'S',
    cwd: dir,
    acquireLock: true,
    handleSignals: false,
    requireInitialPlanning: false,
    invokeSpecialist: async (_role, packet) => {
      writeFileSync(join(dir, 'src.mjs'), 'export const v = 1;\n');
      return {
        status: 'READY',
        artifact: join(dir, 'src.mjs'),
        verification_evidence: [
          { classification: 'OBSERVED', criterion: 'content updated to v1', result: 'wrote v1' },
        ],
      };
    },
    invokeZen: async () => {
      zenCalls += 1;
      throw Object.assign(
        new Error('zen invocation exited 3: Individual quota reached'),
        { code: 'ZEN_REVIEW_PENDING' }
      );
    },
  });
  t.after(() => controller.close());

  await assert.rejects(controller.runMilestone('m1'), /Individual quota reached/);
  assert.equal(zenCalls, 1);

  const expectedDigest = computeDeliveredTreeDigest(['src.mjs'], { cwd: dir });
  const persisted = AuthoritativeLedger.load(ledgerPath).getState();
  const persistedCandidate = persisted.evidence.m1.candidates[0];
  assert.equal(persistedCandidate.delivered_tree_digest, expectedDigest);
  assert.equal(persistedCandidate.payload.delivered_tree_digest, expectedDigest);
  assert.equal(persisted.current_milestone, null);
  assert.deepEqual(persisted.completed_milestones, []);
  controller.close();

  // Mutate the bounded file after candidate persistence while Zen is pending.
  writeFileSync(join(dir, 'src.mjs'), 'export const v = 999;\n');

  let gateRetryZenCalls = 0;
  const resumed = new SteamrollerController({
    ledgerPath,
    track: 'S',
    cwd: dir,
    acquireLock: true,
    handleSignals: false,
    invokeZen: async (req) => {
      gateRetryZenCalls += 1;
      return {
        milestone_id: req.milestone_id,
        plan_version: req.plan_version,
        result_ref: req.result_ref,
        verdict: 'GO',
        verification_evidence: [
          { classification: 'OBSERVED', criterion: 'content updated to v1', result: 'should never run' },
        ],
      };
    },
  });
  t.after(() => resumed.close());

  await assert.rejects(
    resumed.reviewCandidate('m1'),
    err => err instanceof StaleVerdictError && /delivered_tree_digest/.test(err.message) && /STALE/.test(err.message)
  );
  assert.equal(gateRetryZenCalls, 0, 'Zen must not be invoked when bounded working tree drifted');

  const afterRejection = AuthoritativeLedger.load(ledgerPath).getState();
  assert.deepEqual(afterRejection.completed_milestones, []);
  assert.equal(afterRejection.current_milestone, null);
  assert.equal(afterRejection.evidence.m1.candidates[0].is_stale, true);

  // Even reverting the file cannot revive an already-marked STALE candidate.
  writeFileSync(join(dir, 'src.mjs'), 'export const v = 1;\n');
  await assert.rejects(
    resumed.reviewCandidate('m1'),
    err => err instanceof StaleVerdictError && /marked STALE/.test(err.message)
  );
  assert.equal(gateRetryZenCalls, 0);
});

test('runMilestone forwards Bobcat Neon High escalation to native transport on high-risk recovery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-run-milestone-xhigh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'one.txt'), 'initial\n');
  const ledgerPath = join(dir, 'ledger.json');
  const callsFile = join(dir, 'agy-calls.txt');
  const agy = join(dir, 'agy.mjs');
  writeFileSync(agy, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const slug = argv[argv.indexOf('--model') + 1];
appendFileSync(${JSON.stringify(callsFile)}, slug + '\\n');
console.log(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({
    milestone_id: 'one',
    plan_version: 'v1',
    status: 'DONE',
    changes_made: ['one.txt'],
    verification_evidence: [{ classification: 'OBSERVED', criterion: 'content matches', result: 'inspected' }],
    unresolved_unknowns: [],
    scope_deviations: [],
    candidate_artifact_ref: 'sha256:one',
  }),
}));
`);
  chmodSync(agy, 0o755);

  const installedModels = [
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-neon-xhigh', description: 'Gemini 4 Neon (XHigh)' },
    { slug: 'gemini-4-carbon-high', description: 'Gemini 4 Carbon (High)' },
  ];
  const controller = new SteamrollerController({
    ledgerPath,
    plan: {
      goal: 'Escalated recovery delivery',
      constraints: [],
      decision_invariants: [],
      plan_version: 'v1',
      track: 'M',
      milestones: [
        {
          id: 'one',
          title: 'one',
          objective: 'Recover high-risk milestone',
          bounded_scope: ['one.txt'],
          acceptance_criteria: ['content matches'],
          non_goals: [],
          dependencies: [],
        },
      ],
    },
    modelRouter: new ModelRouter({ installedModels }),
    invokeRole: invoke,
    invokeHalo: async (req) => ({
      caller: req.caller ?? 'steamroller',
      candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version,
      evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT',
      findings: [],
    }),
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: [{ classification: 'OBSERVED', criterion: 'content matches', result: 'inspected' }],
    }),
    requireInitialPlanning: false,
    runnerOptions: { agyPath: agy, installedModels, coverageCwd: dir },
    cwd: dir,
  });
  t.after(() => controller.close());

  const res = await controller.runMilestone('one', {
    track: 'M',
    recoveryMode: true,
    highRisk: true,
  });
  assert.equal(res.verified, true);
  assert.deepEqual(
    readFileSync(callsFile, 'utf8').trim().split('\n'),
    ['gemini-4-neon-high']
  );
});

test('R2 regression: Hydrogen local skill stays on worker assignment and never leaks to Zen verification or Bulldozer reroute payloads', async t => {
  const installedModels = [
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-hydrogen-low', description: 'Gemini 4 Hydrogen (Low)' },
    { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
  ];
  const SKILL_MARKER = '## Local skill: agent-lib-snaps';

  // (a) Track S direct Hydrogen worker (bobcat) reports READY -> Zen verification request
  {
    const dir = mkdtempSync(join(tmpdir(), 'ntg-r2-zen-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/handler.mjs'), 'baseline\n');

    const capturedWorkers = [];
    const capturedZenRequests = [];
    const controller = new SteamrollerController({
      ledgerPath: join(dir, 'ledger.json'),
      track: 'S',
      cwd: dir,
      acquireLock: true,
      handleSignals: false,
      modelRouter: new ModelRouter({ installedModels }),
      requireInitialPlanning: false,
      plan: {
        goal: 'Implement stateful API validation handler',
        constraints: [],
        decision_invariants: [],
        plan_version: 'v1',
        track: 'S',
        milestones: [
          {
            id: 'm1',
            title: 'm1',
            objective: 'Implement stateful API validation handler',
            bounded_scope: ['src/handler.mjs'],
            acceptance_criteria: ['handler validates state transitions'],
            non_goals: [],
            dependencies: [],
          },
        ],
      },
      invokeSpecialist: async (role, packet) => {
        capturedWorkers.push({ role, packet });
        writeFileSync(join(dir, 'src/handler.mjs'), 'export function validate() { return true; }\n');
        return {
          status: 'READY',
          artifact: join(dir, 'src/handler.mjs'),
          verification_evidence: [
            { classification: 'OBSERVED', criterion: 'handler validates state transitions', result: 'verified' },
          ],
        };
      },
      invokeZen: async (req) => {
        capturedZenRequests.push(req);
        return {
          milestone_id: req.milestone_id,
          plan_version: req.plan_version,
          result_ref: req.result_ref,
          verdict: 'GO',
          verification_evidence: [
            { classification: 'OBSERVED', criterion: 'handler validates state transitions', result: 'inspected' },
          ],
        };
      },
    });
    t.after(() => controller.close());

    const result = await controller.runMilestone('m1');
    assert.equal(result.verified, true);
    assert.equal(capturedWorkers.length, 1);
    assert.equal(capturedWorkers[0].role, 'bobcat');
    assert.ok(
      capturedWorkers[0].packet.harness.prompt.includes(SKILL_MARKER),
      'Hydrogen worker assignment must carry the agent-lib-snaps local skill section'
    );
    assert.ok(
      !capturedWorkers[0].packet.task.includes(SKILL_MARKER),
      'worker task contract JSON must not duplicate the local skill section'
    );

    assert.equal(capturedZenRequests.length, 1);
    assert.equal(
      'harness' in capturedZenRequests[0].contract,
      false,
      'Zen verification request contract must not carry a worker harness'
    );
    const zenJson = JSON.stringify(capturedZenRequests[0]);
    assert.ok(
      !zenJson.includes(SKILL_MARKER) && !zenJson.includes('agent-lib-snaps'),
      'Zen verification request must not contain the Hydrogen local skill text'
    );
  }

  // (b) Track S direct Hydrogen worker (puma) reports REROUTE_REQUIRED -> Bulldozer rerouted task -> Zen
  {
    const dir = mkdtempSync(join(tmpdir(), 'ntg-r2-reroute-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'README.md'), 'baseline\n');

    const capturedWorkers = [];
    const capturedBulldozerPackets = [];
    const capturedZenRequests = [];
    legacyLedger({
      goal: 'Fix typo in README.md', track: 'S',
      milestones: [{ id: 'm1', objective: 'Fix typo in README.md', bounded_scope: ['README.md'],
        acceptance_criteria: ['README typo fixed'] }],
    }).save(join(dir, 'ledger.json'));
    const controller = new SteamrollerController({
      ledgerPath: join(dir, 'ledger.json'),
      track: 'S',
      cwd: dir,
      acquireLock: true,
      handleSignals: false,
      modelRouter: new ModelRouter({ installedModels }),
      requireInitialPlanning: false,
      invokeSpecialist: async (role, packet) => {
        capturedWorkers.push({ role, packet });
        return {
          status: 'REROUTE_REQUIRED',
          reroute_to: 'bulldozer',
          reason: 'requires multi-step coordination',
        };
      },
      invokeRole: async (role, packet) => {
        assert.equal(role, 'bulldozer');
        capturedBulldozerPackets.push(packet);
        const parsedContract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        writeFileSync(join(dir, 'README.md'), 'fixed\n');
        return envelope({
          milestone_id: parsedContract.milestone_id,
          plan_version: parsedContract.plan_version,
          status: 'DONE',
          changes_made: ['README.md'],
          verification_evidence: [
            { classification: 'OBSERVED', criterion: 'README typo fixed', result: 'updated by bulldozer' },
          ],
          unresolved_unknowns: [],
          scope_deviations: [],
          candidate_artifact_ref: computeDeliveredTreeDigest(['README.md'], { cwd: dir }),
        });
      },
      invokeZen: async (req) => {
        capturedZenRequests.push(req);
        return {
          milestone_id: req.milestone_id,
          plan_version: req.plan_version,
          result_ref: req.result_ref,
          verdict: 'GO',
          verification_evidence: [
            { classification: 'OBSERVED', criterion: 'README typo fixed', result: 'inspected' },
          ],
        };
      },
    });
    t.after(() => controller.close());

    const result = await controller.runMilestone('m1');
    assert.equal(result.verified, true);
    assert.equal(result.worker_role, 'bulldozer');

    assert.equal(capturedWorkers.length, 1);
    assert.equal(capturedWorkers[0].role, 'puma');
    assert.ok(
      capturedWorkers[0].packet.harness.prompt.includes(SKILL_MARKER),
      'Puma assignment must carry the agent-lib-snaps local skill section'
    );

    assert.equal(capturedBulldozerPackets.length, 1);
    const bulldozerPayload = capturedBulldozerPackets[0];
    const parsedBulldozerContract = JSON.parse(
      bulldozerPayload.task.slice(bulldozerPayload.task.indexOf('\n') + 1)
    );
    assert.equal(
      parsedBulldozerContract.harness.layer2.role,
      'bulldozer',
      'Bulldozer rerouted task must carry Bulldozer harness, not the Hydrogen worker harness'
    );
    const bulldozerJson = JSON.stringify(bulldozerPayload);
    assert.ok(
      !bulldozerJson.includes(SKILL_MARKER) && !bulldozerJson.includes('agent-lib-snaps'),
      'Bulldozer rerouted task must not contain the Hydrogen local skill text'
    );

    assert.equal(capturedZenRequests.length, 1);
    const zenJson = JSON.stringify(capturedZenRequests[0]);
    assert.ok(
      !zenJson.includes(SKILL_MARKER) && !zenJson.includes('agent-lib-snaps'),
      'Zen verification request after Bulldozer reroute must not contain the Hydrogen local skill text'
    );
  }
});
