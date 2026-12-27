import assert from 'node:assert/strict';
import {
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
import { main } from '../scripts/ntg-vnext.mjs';
import {
  InvalidTransitionError,
  LedgerKernel,
  StaleVerdictError,
  computeDeliveredTreeDigest,
} from '../src/core/ledger-kernel.mjs';
import {
  LightweightLog,
  computeAcceptanceDigest,
  computeDiffDigest,
} from '../src/core/lightweight-log.mjs';
import { decideReceiptOutcome } from '../src/core/receipt-decision.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const step = (id, fields = {}) => ({
  id,
  objective: `Implement ${id}`,
  bounded_scope: [`${id}.txt`],
  acceptance_criteria: ['correct'],
  non_goals: [],
  dependencies: [],
  ...fields,
});

const report = id => ({
  changes_made: [`${id}.txt`],
  verification_evidence: [
    { classification: 'OBSERVED', criterion: 'correct', result: 'verified' },
  ],
  unresolved_unknowns: [],
  scope_deviations: [],
});

function zenPacket(req) {
  return {
    milestone_id: req.milestone_id,
    plan_version: req.plan_version,
    result_ref: req.result_ref,
    verdict: 'GO',
    verification_evidence: (
      req.contract?.acceptance_criteria?.length
        ? req.contract.acceptance_criteria
        : ['correct']
    ).map(criterion => ({ classification: 'OBSERVED', criterion, result: 'verified' })),
  };
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function mPlan(scopes = { a: ['a.txt'], b: ['b.txt'] }) {
  const ids = Object.keys(scopes);
  return {
    goal: 'Update files',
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

function stageCandidate(ledger, cwd, id = 'a') {
  const contract = ledger.delegate(id, { cwd });
  writeFileSync(join(cwd, `${id}.txt`), 'delivered');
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
    reviewed_diff_digest: treeDigest,
    acceptance_criteria_digest: computeAcceptanceDigest(contract.acceptance_criteria),
    plan_version: contract.plan_version,
    evidence_basis: ['checked'],
    verdict: 'ACCEPT',
  };
  return { contract, candidate, haloReview };
}

// ---------------------------------------------------------------------------
// Native fake agy: explicit model catalog, no live session, no inherited HOME.

const FAKE_AGY = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const prompt = process.argv.at(-1);
const role = process.env.NTG_ACTIVE_ROLE;
const after = marker => {
  const at = prompt.lastIndexOf(marker);
  if (at < 0) throw new Error('missing marker ' + marker);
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
    case 'revise-okfalse-nested-accept':
      packet = { ...H, ok: false, verdict: 'REVISE', findings: ['needs work'],
        response: JSON.stringify(H) };
      break;
    case 'escalate-okfalse-nested-accept':
      packet = { ...H, ok: false, verdict: 'ESCALATE', findings: ['needs design'],
        response: JSON.stringify(H) };
      break;
    case 'revise-okfalse-object-accept':
      packet = { ...H, ok: false, verdict: 'REVISE', findings: ['needs work'],
        response: { response: H } };
      break;
    case 'escalate-okfalse-object-accept':
      packet = { ...H, ok: false, verdict: 'ESCALATE', findings: ['needs design'],
        response: { response: H } };
      break;
    case 'blocked':
      packet = { ...H, status: 'BLOCKED', blockers: ['blocked'] };
      break;
    case 'clean':
    default:
      packet = { ...H, ok: true };
  }
  console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(packet) }));
} else if (role === 'bobcat') {
  const assignment = after('Assignment:\\n');
  const file = assignment.bounded_scope[0];
  if (process.env.FAKE_BOBCAT_LOG) {
    appendFileSync(process.env.FAKE_BOBCAT_LOG,
      JSON.stringify({ milestone_id: assignment.milestone_id, file }) + '\\n');
  }
  const blocked = process.env.FAKE_BOBCAT_STATUS === 'BLOCKED';
  if (!blocked) writeFileSync(file, 'delivered by bobcat');
  console.log(JSON.stringify({
    status: 'SUCCESS',
    response: JSON.stringify({
      milestone_id: assignment.milestone_id,
      plan_version: assignment.plan_version,
      status: blocked ? 'BLOCKED' : 'DONE',
      ...(blocked ? { blockers: ['worker blocked'] } : {}),
      changes_made: blocked ? [] : [file],
      verification_evidence: blocked ? [] : [{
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

async function setupNative(t, {
  milestones = [step('a')],
  track = milestones.length > 1 ? 'M' : 'S',
  mode = 'clean',
  status = 'BLOCKED',
  bobcatStatus = 'DONE',
} = {}) {
  const root = tempDir(t, 'ntg-gate14-native-');
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  mkdirSync(home);
  mkdirSync(cwd);
  const agyPath = join(root, 'fake-agy.mjs');
  writeFileSync(agyPath, FAKE_AGY, { mode: 0o755 });
  const bobcatLog = join(root, 'bobcat.log');
  mkdirSync(join(cwd, '.ntg'));
  const ledger = join(cwd, '.ntg/ledger.json');
  writeJson(join(cwd, 'plan.json'), { goal: 'Deliver', track, milestones });
  const calls = [];
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    NTG_SUBAGENTS: '',
    NTG_PROVIDER: 'agy',
    FAKE_HALO_MODE: mode,
    FAKE_HALO_STATUS: status,
    FAKE_BOBCAT_STATUS: bobcatStatus,
    FAKE_BOBCAT_LOG: bobcatLog,
  };
  const deps = {
    handleSignals: false,
    env,
    runnerOptions: {
      agyPath,
      coverageCwd: cwd,
      cwd,
      installedModels: [
        { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
        { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
        { slug: 'claude-opus-5-5-low', description: 'Claude Opus 5.5 (Low)' },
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
    root,
    cwd,
    home,
    ledger,
    deps,
    env,
    calls,
    bobcatLog,
    cli,
    path: file => join(cwd, file),
    load: () => LedgerKernel.load(ledger),
    put(file, value) {
      const target = join(cwd, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
    },
    bobcatAssignments() {
      if (!existsSync(bobcatLog)) return [];
      return readFileSync(bobcatLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    },
    submit(packet = report('a')) {
      this.put('.ntg/submission.json', packet);
      return cli('submit', '--packet', join(cwd, '.ntg/submission.json'));
    },
  };
}

async function setupInjected(t, {
  milestones = [step('a')],
  plan = {},
  halo = null,
} = {}) {
  const root = tempDir(t, 'ntg-gate14-direct-');
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  mkdirSync(home);
  mkdirSync(cwd);
  mkdirSync(join(cwd, '.ntg'));
  const ledger = join(cwd, '.ntg/ledger.json');
  const approved = {
    goal: 'Deliver',
    track: milestones.length > 1 ? 'M' : 'S',
    milestones,
    ...plan,
  };
  writeJson(join(cwd, 'plan.json'), approved);
  const calls = [];
  const deps = {
    handleSignals: false,
    runnerOptions: { coverageCwd: cwd },
    env: { PATH: process.env.PATH, HOME: home, NTG_SUBAGENTS: '' },
    invokeRole: role => assert.fail(`unexpected ${role}`),
    invokeSpecialist(role, packet) {
      calls.push(role);
      assert.equal(role, 'strix-halo');
      if (halo) return halo(packet);
      return { ...packet, verdict: 'ACCEPT', evidence_basis: ['inspected'] };
    },
    invokeZen(req) {
      calls.push('zen');
      return zenPacket(req);
    },
  };
  const cli = (action, ...args) => main([action, '--ledger', ledger, ...args], deps);
  await cli('init', '--plan', join(cwd, 'plan.json'));
  return {
    root,
    cwd,
    home,
    ledger,
    deps,
    calls,
    cli,
    path: file => join(cwd, file),
    load: () => LedgerKernel.load(ledger),
    put(file, value) {
      const target = join(cwd, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
    },
    submit(packet = report('a')) {
      this.put('.ntg/submission.json', packet);
      return cli('submit', '--packet', join(cwd, '.ntg/submission.json'));
    },
  };
}

// ---------------------------------------------------------------------------
// R13-1: pre-dispatch drift inside an overlapping scope is refused; only the
// authorized repair retry of the same milestone may use the S17 exemption.

test('R13-1: delegate refuses pre-begin drift inside an overlapping dependent scope', async t => {
  const cwd = tempDir(t, 'ntg-gate14-r13-1-kernel-');
  const ledger = new LedgerKernel(mPlan({ a: ['a.txt'], b: ['a.txt', 'b.txt'] }));
  const { candidate, haloReview } = stageCandidate(ledger, cwd, 'a');
  assert.equal(candidate.milestone_id, 'a');
  ledger.recordHaloReview(haloReview);
  ledger.acceptMilestone({ cwd });
  assert.deepEqual(Object.keys(ledger.accepted_results), ['a']);

  writeFileSync(join(cwd, 'a.txt'), 'between begins');
  assert.throws(
    () => ledger.delegate('b', { cwd }),
    err => err instanceof StaleVerdictError &&
      /Accepted file 'a\.txt' changed outside the active scope/.test(err.message)
  );
  assert.equal(ledger.current_milestone, null);
});

test('R13-1: authorized overlap after dispatch still completes', async t => {
  const cwd = tempDir(t, 'ntg-gate14-r13-1-overlap-');
  const ledger = new LedgerKernel(mPlan({ a: ['a.txt'], b: ['a.txt', 'b.txt'] }));
  const a = stageCandidate(ledger, cwd, 'a');
  ledger.recordHaloReview(a.haloReview);
  ledger.acceptMilestone({ cwd });

  const contractB = ledger.delegate('b', { cwd });
  writeFileSync(join(cwd, 'a.txt'), 'authorized overlap edit');
  writeFileSync(join(cwd, 'b.txt'), 'b delivered');
  const treeDigest = computeDeliveredTreeDigest(contractB.bounded_scope, { cwd });
  const { candidate_record: candidateB } = ledger.receiveCandidate({
    milestone_id: 'b',
    plan_version: contractB.plan_version,
    status: 'DONE',
    changes_made: ['b.txt'],
    verification_evidence: ['checked'],
    unresolved_unknowns: [],
    scope_deviations: [],
    candidate_artifact_ref: treeDigest,
  }, { cwd });
  ledger.recordHaloReview({
    caller: 'steamroller',
    milestone_id: 'b',
    candidate_id_or_run_id: candidateB.candidate_artifact_ref,
    reviewed_diff_digest: treeDigest,
    acceptance_criteria_digest: computeAcceptanceDigest(contractB.acceptance_criteria),
    plan_version: contractB.plan_version,
    evidence_basis: ['checked'],
    verdict: 'ACCEPT',
  });
  ledger.acceptMilestone({ cwd });
  assert.deepEqual(Object.keys(ledger.accepted_results).sort(), ['a', 'b']);
});

test('R13-1: unattended run --all does not dispatch b onto modified bytes', async t => {
  const h = await setupNative(t, {
    milestones: [
      step('a', { bounded_scope: ['a.txt'] }),
      step('b', { bounded_scope: ['a.txt', 'b.txt'], dependencies: ['a'] }),
    ],
    track: 'M',
  });
  assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);
  h.put('a.txt', 'state 1');
  assert.equal((await h.submit()).code, 0);
  h.put('a.txt', 'between begins');

  await assert.rejects(h.cli('run', '--all', '--piledriver', 'never'), StaleVerdictError);
  assert.equal(h.load().current_milestone, null);
  assert.deepEqual(h.bobcatAssignments(), []);
  assert.equal(readFileSync(h.path('a.txt'), 'utf8'), 'between begins');
});

// ---------------------------------------------------------------------------
// R13-2: a contradictory supplied record is refused by ledger storage.

for (const [name, patch, pattern] of [
  ['nested REVISE', { verdict: 'REVISE' }, /REVISE|conflict/i],
  ['nested is_stale', { is_stale: true }, /STALE|stale|conflict/i],
  ['nested ok:false', { ok: false }, /failed|conflict/i],
]) {
  test(`R13-2: recordHaloReview refuses outer ACCEPT with ${name}`, async t => {
    const cwd = tempDir(t, 'ntg-gate14-r13-2-');
    const ledger = new LedgerKernel(mPlan());
    const { haloReview } = stageCandidate(ledger, cwd, 'a');
    const raw = { ...haloReview, response: { ...haloReview, ...patch } };
    assert.throws(
      () => ledger.recordHaloReview(raw),
      err => err instanceof InvalidTransitionError && pattern.test(err.message)
    );
    assert.equal(ledger.halo_reviews.a, undefined);
    assert.deepEqual(ledger.accepted_results, {});
    assert.throws(() => ledger.acceptMilestone({ cwd }), StaleVerdictError);
  });
}

test('R13-2: transport-only SUCCESS wrapping the bound ACCEPT is still stored', async t => {
  const cwd = tempDir(t, 'ntg-gate14-r13-2-transport-');
  const ledger = new LedgerKernel(mPlan());
  const { haloReview } = stageCandidate(ledger, cwd, 'a');
  const record = ledger.recordHaloReview({
    ...haloReview,
    response: { status: 'SUCCESS', response: JSON.stringify(haloReview) },
  });
  assert.equal(record.verdict, 'ACCEPT');
  assert.equal(ledger.halo_reviews.a.verdict, 'ACCEPT');
  ledger.acceptMilestone({ cwd });
  assert.deepEqual(Object.keys(ledger.accepted_results), ['a']);
});

test('R13-2: plain nested BLOCKED is still refused', async t => {
  const cwd = tempDir(t, 'ntg-gate14-r13-2-blocked-');
  const ledger = new LedgerKernel(mPlan());
  const { haloReview } = stageCandidate(ledger, cwd, 'a');
  assert.throws(
    () => ledger.recordHaloReview({
      ...haloReview,
      response: { ...haloReview, status: 'BLOCKED' },
    }),
    InvalidTransitionError
  );
  assert.equal(ledger.halo_reviews.a, undefined);
});

// ---------------------------------------------------------------------------
// R13-3: public requestHaloReview decides the whole raw receipt, not .packet.

async function controllerWithCandidate(t, haloResponse) {
  const cwd = tempDir(t, 'ntg-gate14-r13-3-');
  const ledgerPath = join(cwd, '.ntg/ledger.json');
  mkdirSync(join(cwd, '.ntg'), { recursive: true });
  const ledger = new LedgerKernel(mPlan());
  ledger.save(ledgerPath);
  const { haloReview } = stageCandidate(ledger, cwd, 'a');
  ledger.save(ledgerPath);
  const controller = new SteamrollerController({
    ledger,
    ledgerPath,
    cwd,
    handleSignals: false,
  });
  const request = {
    caller: 'steamroller',
    track: 'M',
    milestoneId: 'a',
    candidate_id_or_run_id: haloReview.candidate_id_or_run_id,
    reviewed_diff_digest: haloReview.reviewed_diff_digest,
    acceptance_criteria_digest: haloReview.acceptance_criteria_digest,
    plan_version: haloReview.plan_version,
    evidence_basis: ['checked'],
    acceptance_criteria: ['correct'],
    invokeHalo: () => haloResponse(haloReview),
  };
  return { cwd, ledger, controller, request };
}

test('R13-3: requestHaloReview refuses a bound outer BLOCKED carrying a clean packet', async t => {
  const { cwd, ledger, controller, request } = await controllerWithCandidate(
    t,
    H => ({ ...H, status: 'BLOCKED', blockers: ['blocked'], packet: H })
  );
  await assert.rejects(
    controller.requestHaloReview(request),
    err => err?.failedStatus === 'BLOCKED' || /BLOCKED/.test(err?.message)
  );
  assert.equal(ledger.halo_reviews.a, undefined);
  assert.equal(ledger.current_milestone, null);
  assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, 'BLOCKED');
  assert.throws(() => ledger.acceptMilestone({ cwd }), InvalidTransitionError);
});

test('R13-3: requestHaloReview records outer REVISE, never the nested ACCEPT packet', async t => {
  const { cwd, ledger, controller, request } = await controllerWithCandidate(
    t,
    H => ({ ...H, verdict: 'REVISE', findings: ['needs work'], packet: H })
  );
  const record = await controller.requestHaloReview(request);
  assert.equal(record.verdict, 'REVISE');
  assert.equal(ledger.halo_reviews.a.verdict, 'REVISE');
  assert.equal(ledger.current_milestone, null);
  assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, 'REVISE');
  assert.throws(() => ledger.acceptMilestone({ cwd }), InvalidTransitionError);
});

// ---------------------------------------------------------------------------
// R13-4: an unattended failure must not be charged to an abandoned direct
// session, and recovery must judge the active invocation.

test('R13-4 D1: unattended Halo failure leaves the abandoned direct session untouched', async t => {
  const h = await setupNative(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    track: 'M',
  });
  assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);
  assert.equal((await h.cli('recover', '--evidence', 'owner interrupted')).code, 0);
  const abandoned = h.load().directSession('a');
  assert.equal(abandoned.status, 'ABANDONED');
  assert.equal(abandoned.failed_halo, undefined);

  h.env.FAKE_HALO_MODE = 'blocked';
  const failed = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(failed.code, 2);
  assert.equal(failed.out.status, 'BLOCKED');
  const afterFailure = h.load();
  assert.equal(afterFailure.directSession('a').status, 'ABANDONED');
  assert.equal(afterFailure.directSession('a').failed_halo, undefined);

  h.env.FAKE_HALO_MODE = 'clean';
  const retried = await h.cli('run', '--all', '--piledriver', 'never');
  assert.equal(retried.code, 0);
  assert.deepEqual(h.load().completed_milestones, ['a', 'b']);
  assert.ok(h.bobcatAssignments().filter(a => a.milestone_id === 'a').length >= 2);
});

test('R13-4 D2: recover after an unattended failure keeps the new observation', async t => {
  const h = await setupInjected(t, {
    milestones: [step('a'), step('b', { dependencies: ['a'] })],
    plan: { track: 'M' },
  });
  assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);
  assert.equal((await h.cli('recover', '--evidence', 'owner interrupted')).code, 0);

  let ledger = h.load();
  ledger.delegate('a', { cwd: h.cwd });
  ledger.recordBlockedOrFailure({
    milestoneId: 'a',
    status: 'BLOCKED',
    evidence: { classification: 'OBSERVED', error: 'worker blocked' },
  });
  ledger.save(h.ledger);

  ledger = h.load();
  ledger.delegate('a', { cwd: h.cwd });
  ledger.save(h.ledger);

  const recovered = await h.cli('recover', '--evidence', 'unattended interrupted');
  assert.equal(recovered.code, 0);
  const after = h.load();
  const failures = after.evidence.a.failure_evidence;
  assert.equal(failures.length, 3);
  assert.equal(failures[0].status, 'INVOCATION_FAILURE');
  assert.equal(failures[1].status, 'BLOCKED');
  assert.equal(failures[2].status, 'INVOCATION_FAILURE');
  assert.equal(failures[2].evidence.detail, 'unattended interrupted');
  assert.equal(after.current_milestone, null);
  assert.equal(after.directSession('a').status, 'ABANDONED');
  assert.equal(after.directSession('a').failed_halo, undefined);
  assert.match(after.next_action, /INVOCATION_FAILURE/);
});

// ---------------------------------------------------------------------------
// R13-5: native REVISE/ESCALATE + ok:false + nested ACCEPT is a review
// outcome (exit 2, actual verdict), not INVOCATION_FAILURE.

const R13_5_MODES = [
  ['revise-okfalse-nested-accept', 'REVISE'],
  ['escalate-okfalse-nested-accept', 'ESCALATE'],
  ['revise-okfalse-object-accept', 'REVISE'],
  ['escalate-okfalse-object-accept', 'ESCALATE'],
];

function assertR13_5Outcome(h, verdict) {
  const ledger = h.load();
  assert.equal(ledger.current_milestone, null);
  assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, verdict);
  assert.equal(ledger.halo_reviews.a.verdict, verdict);
  assert.equal(ledger.usage.a.at(-1).status, verdict);
  assert.deepEqual(ledger.completed_milestones, []);
  assert.equal(ledger.final_gate, null);
}

for (const [mode, verdict] of R13_5_MODES) {
  test(`R13-5: direct S ${mode} exits 2 with ${verdict}`, async t => {
    const h = await setupNative(t, { mode });
    assert.equal((await h.cli('begin', '--escalate')).code, 0);
    h.put('a.txt', 'result');
    const result = await h.submit();
    assert.equal(result.code, 2);
    assert.equal(result.out.status, verdict);
    assert.equal(result.out.verified, false);
    assertR13_5Outcome(h, verdict);
    // A non-ACCEPT verdict leaves the historical direct session SUBMITTED;
    // only an explicit failed child status releases it.
    assert.equal(h.load().directSession('a').status, 'SUBMITTED');
    assert.equal(h.load().directSession('a').failed_halo, undefined);
  });
}

for (const [mode, verdict] of R13_5_MODES) {
  test(`R13-5: direct M ${mode} exits 2 with ${verdict}`, async t => {
    const h = await setupNative(t, {
      milestones: [step('a'), step('b', { dependencies: ['a'] })],
      track: 'M',
      mode,
    });
    assert.equal((await h.cli('begin', '--milestone', 'a', '--escalate')).code, 0);
    h.put('a.txt', 'result');
    const result = await h.submit();
    assert.equal(result.code, 2);
    assert.equal(result.out.status, verdict);
    assert.equal(result.out.verified, false);
    assertR13_5Outcome(h, verdict);
  });
}

for (const [mode, verdict] of R13_5_MODES) {
  test(`R13-5: unattended M ${mode} exits 2 with ${verdict}`, async t => {
    const h = await setupNative(t, {
      milestones: [step('a'), step('b', { dependencies: ['a'] })],
      track: 'M',
      mode,
    });
    const result = await h.cli('run', '--all', '--piledriver', 'never');
    assert.equal(result.code, 2);
    assert.equal(result.out.status, verdict);
    assert.equal(result.out.verified, false);
    assertR13_5Outcome(h, verdict);
    assert.equal(h.load().directSession('a'), undefined);
  });
}

test('R13-5: plain ok:false without a decision stays INVOCATION_FAILURE', async t => {
  const h = await setupInjected(t);
  h.deps.invokeSpecialist = () => ({ ok: false, error: 'transport failed' });
  assert.equal((await h.cli('begin', '--escalate')).code, 0);
  h.put('a.txt', 'result');
  await assert.rejects(h.submit(), /transport failed|invocation failed/i);
  const ledger = h.load();
  assert.equal(ledger.current_milestone, null);
  assert.equal(ledger.evidence.a.failure_evidence.at(-1).status, 'INVOCATION_FAILURE');
});

// ---------------------------------------------------------------------------
// R13-6: Track L has one conflict authority; a bound ACCEPT inside an
// identical-ACCEPT SUCCESS envelope completes on both L branches.

function trackLFixture(t, { escalated }) {
  const cwd = tempDir(t, 'ntg-gate14-r13-6-');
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
  test(`R13-6: supplied L ${escalated ? 'escalated' : 'direct'} accepts a bound ACCEPT in a SUCCESS envelope`, async t => {
    const h = trackLFixture(t, { escalated });
    const raw = {
      ...h.bound,
      response: { status: 'SUCCESS', response: JSON.stringify(h.bound) },
    };
    const decision = decideReceiptOutcome(raw);
    assert.equal(decision.outcome, 'accept');
    assert.equal(decision.conflict, false);
    const result = await h.run(raw);
    assert.equal(result.record.status, 'COMPLETED');
    assert.equal(result.assurance_badge, escalated ? 'ZEN_DURABLE' : 'HALO_LIGHTWEIGHT');
    assert.equal(h.zenCalls(), escalated ? 1 : 0);
  });
}

test('R13-6: a genuine transport-only envelope around H still completes on L', async t => {
  const h = trackLFixture(t, { escalated: false });
  const result = await h.run({ ok: true, response: JSON.stringify(h.bound) });
  assert.equal(result.record.status, 'COMPLETED');
  assert.equal(result.assurance_badge, 'HALO_LIGHTWEIGHT');
});

test('R13-6: LightweightLog accepts a transport-only SUCCESS envelope around a bound ACCEPT', t => {
  const cwd = tempDir(t, 'ntg-gate14-r13-6-log-');
  const bound = {
    caller: 'steamroller',
    milestone_id: 'a',
    candidate_id_or_run_id: 'a',
    reviewed_diff_digest: 'sha256:d',
    acceptance_criteria_digest: computeAcceptanceDigest(['correct']),
    plan_version: 'v1',
    evidence_basis: ['seen'],
    verdict: 'ACCEPT',
  };
  const log = new LightweightLog(join(cwd, 'lightweight-runs.jsonl'));
  const record = log.recordRun({
    run_id: 'a',
    track: 'L',
    status: 'COMPLETED',
    plan_version: 'v1',
    reviewed_diff_digest: 'sha256:d',
    acceptance_criteria_digest: computeAcceptanceDigest(['correct']),
    evidence_basis: ['seen'],
    halo_review: { status: 'SUCCESS', response: JSON.stringify(bound) },
  });
  assert.equal(record.status, 'COMPLETED');
  assert.equal(record.assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.equal(log.readAll().length, 1);
});

// D:169's old opaque branch was unreachable: any object that reached it
// already satisfied isTransportWrapper and returned earlier. Pin that the
// shared decision never reports an opaque outcome for ordinary receipts.
test('D:169: decoded receipts never fall into an opaque outcome', () => {
  const H = {
    caller: 'steamroller',
    milestone_id: 'a',
    candidate_id_or_run_id: 'a',
    reviewed_diff_digest: 'sha256:d',
    acceptance_criteria_digest: 'sha256:c',
    plan_version: 'v1',
    evidence_basis: ['checked'],
    verdict: 'ACCEPT',
  };
  const inputs = [
    { response: { ...H } },
    { response: JSON.stringify(H) },
    { response: 'not json' },
    { ok: false, response: JSON.stringify(H) },
    { status: 'BLOCKED', response: JSON.stringify(H) },
    { verdict: 'REVISE', response: JSON.stringify(H) },
    { is_stale: true, response: JSON.stringify(H) },
    { verdict: 'ACCEPT', response: JSON.stringify(H) },
    { foo: 'bar' },
  ];
  for (const input of inputs) {
    assert.notEqual(decideReceiptOutcome(input).outcome, 'opaque');
  }
});